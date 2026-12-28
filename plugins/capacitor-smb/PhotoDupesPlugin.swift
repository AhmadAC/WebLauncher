import Foundation
import Capacitor
import Photos
import UIKit
import CryptoKit

/// JS name: "PhotoDupes". Finds duplicate photos in the photo library.
/// scan() -> { groups, scanned, skipped, limited }   progress() -> { done, total }   cancel()
/// thumb({ id, px }) -> { data (base64 JPEG) }       remove({ ids }) -> { deleted }
/// remove() always goes through the iOS confirmation sheet, and the photos go to Recently Deleted.
@objc(PhotoDupesPlugin)
public class PhotoDupesPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotoDupesPlugin"
    public let jsName = "PhotoDupes"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "progress", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "thumb", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise)
    ]

    private let scanQueue = DispatchQueue(label: "photo-dupes.scan", qos: .userInitiated)
    private let thumbQueue = DispatchQueue(label: "photo-dupes.thumb", qos: .userInitiated, attributes: .concurrent)
    private let lock = NSLock()
    private var done = 0
    private var total = 0
    private var scanning = false
    private var cancelled = false

    private struct Print {
        let asset: PHAsset
        let gray: [UInt8]     // 32 x 32 grey picture
        let hash: UInt64      // which neighbouring blocks get brighter
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    @objc func progress(_ call: CAPPluginCall) {
        let now = locked { (done, total) }
        call.resolve(["done": now.0, "total": now.1])
    }

    @objc func cancel(_ call: CAPPluginCall) {
        locked { cancelled = true }
        call.resolve()
    }

    @objc func scan(_ call: CAPPluginCall) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
            guard status == .authorized || status == .limited else {
                return call.reject("No access to Photos. Allow it in Settings > Apps > LiveContainer > Photos.")
            }
            let busy = self.locked { () -> Bool in
                if self.scanning { return true }
                self.scanning = true
                self.cancelled = false
                self.done = 0
                self.total = 0
                return false
            }
            if busy { return call.reject("A scan is already running. Try again in a moment.") }
            self.scanQueue.async {
                let result = self.findGroups()
                let stopped = self.locked { () -> Bool in
                    self.scanning = false
                    return self.cancelled
                }
                if stopped { return call.reject("cancelled") }
                var answer = result
                answer["limited"] = status == .limited
                call.resolve(answer)
            }
        }
    }

    private func findGroups() -> [String: Any] {
        let assets = PHAsset.fetchAssets(with: .image, options: nil)
        locked { total = assets.count }
        var buckets: [String: [[Print]]] = [:]     // by pixel size, then groups of look-alikes
        var skipped = 0

        for index in 0..<assets.count {
            if locked({ cancelled }) { break }
            autoreleasepool {
                let asset = assets.object(at: index)
                guard let print = fingerprint(asset) else { skipped += 1; return }
                let key = "\(asset.pixelWidth)x\(asset.pixelHeight)"
                var groups = buckets[key] ?? []
                if let match = groups.firstIndex(where: { alike($0[0], print) }) {
                    groups[match].append(print)
                } else {
                    groups.append([print])
                }
                buckets[key] = groups
            }
            locked { done = index + 1 }
        }

        var out: [[[String: Any]]] = []
        for group in buckets.values.flatMap({ $0 }) where group.count > 1 {
            if locked({ cancelled }) { break }
            // The one to keep comes first: a favourite, else the oldest.
            let ordered = group.map { $0.asset }.sorted { a, b in
                if a.isFavorite != b.isFavorite { return a.isFavorite }
                return (a.creationDate ?? .distantFuture) < (b.creationDate ?? .distantFuture)
            }
            out.append(ordered.map { asset -> [String: Any] in
                var item: [String: Any] = [
                    "id": asset.localIdentifier,
                    "date": (asset.creationDate?.timeIntervalSince1970 ?? 0) * 1000,
                    "width": asset.pixelWidth,
                    "height": asset.pixelHeight,
                    "favorite": asset.isFavorite
                ]
                autoreleasepool {
                    if let exact = contents(asset) {
                        item["signature"] = exact.signature
                        item["bytes"] = exact.bytes
                    }
                }
                return item
            })
        }
        out.sort { (($0.first?["date"] as? Double) ?? 0) > (($1.first?["date"] as? Double) ?? 0) }
        return ["groups": out, "scanned": assets.count, "skipped": skipped]
    }

    private func fingerprint(_ asset: PHAsset) -> Print? {
        let options = PHImageRequestOptions()
        options.isSynchronous = true
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .exact
        options.isNetworkAccessAllowed = false
        var picture: CGImage?
        PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: 64, height: 64), contentMode: .aspectFill, options: options) { image, _ in
            picture = image?.cgImage
        }
        guard let image = picture else { return nil }
        var gray = [UInt8](repeating: 0, count: 32 * 32)
        let drawn = gray.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 32,
                                          space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
            return true
        }
        guard drawn else { return nil }
        var hash: UInt64 = 0
        for row in 0..<8 {
            var cells = [Int](repeating: 0, count: 9)
            for column in 0..<9 {
                for y in (row * 4)..<(row * 4 + 4) {
                    for x in (column * 32 / 9)..<((column + 1) * 32 / 9) { cells[column] += Int(gray[y * 32 + x]) }
                }
                cells[column] /= 4 * ((column + 1) * 32 / 9 - column * 32 / 9)
            }
            for column in 0..<8 where cells[column + 1] > cells[column] { hash |= 1 << UInt64(row * 8 + column) }
        }
        return Print(asset: asset, gray: gray, hash: hash)
    }

    private func alike(_ a: Print, _ b: Print) -> Bool {
        if (a.hash ^ b.hash).nonzeroBitCount > 4 { return false }
        var difference = 0
        for i in 0..<a.gray.count { difference += abs(Int(a.gray[i]) - Int(b.gray[i])) }
        return difference <= a.gray.count * 5 / 2
    }

    // Checksum of the original files (only those stored on this iPhone, nothing is downloaded from iCloud).
    // Two photos with the same signature are byte-for-byte the same.
    private func contents(_ asset: PHAsset) -> (signature: String, bytes: Int)? {
        var parts: [String] = []
        var bytes = 0
        for resource in PHAssetResource.assetResources(for: asset) {
            var hasher = SHA256()
            var failed = false
            let finished = DispatchSemaphore(value: 0)
            let options = PHAssetResourceRequestOptions()
            options.isNetworkAccessAllowed = false
            PHAssetResourceManager.default().requestData(for: resource, options: options, dataReceivedHandler: { data in
                hasher.update(data: data)
                bytes += data.count
            }, completionHandler: { error in
                failed = error != nil
                finished.signal()
            })
            finished.wait()
            if failed { return nil }
            let hex = hasher.finalize().map { String(format: "%02x", $0) }.joined()
            parts.append("\(resource.type.rawValue):\(hex)")
        }
        return parts.isEmpty ? nil : (parts.sorted().joined(separator: "|"), bytes)
    }

    @objc func thumb(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let px = max(64, min(call.getInt("px") ?? 240, 1600))
        thumbQueue.async {
            autoreleasepool {
                guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else {
                    return call.reject("That photo is gone")
                }
                let options = PHImageRequestOptions()
                options.isSynchronous = true
                options.deliveryMode = .highQualityFormat
                options.resizeMode = .fast
                options.isNetworkAccessAllowed = true
                var picture: UIImage?
                PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: px, height: px), contentMode: .aspectFit, options: options) { image, _ in
                    picture = image
                }
                guard let data = picture?.jpegData(compressionQuality: 0.75) else { return call.reject("No preview") }
                call.resolve(["data": data.base64EncodedString()])
            }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        let ids = (call.getArray("ids") ?? []).compactMap { $0 as? String }
        let found = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
        var assets: [PHAsset] = []
        found.enumerateObjects { asset, _, _ in
            if asset.canPerform(.delete) { assets.append(asset) }
        }
        if assets.isEmpty { return call.reject("iOS does not allow these photos to be deleted here") }
        PHPhotoLibrary.shared().performChanges({
            PHAssetChangeRequest.deleteAssets(assets as NSArray)
        }, completionHandler: { success, _ in
            if success {
                call.resolve(["deleted": assets.map { $0.localIdentifier }])
            } else {
                call.reject("Nothing was deleted")
            }
        })
    }
}
