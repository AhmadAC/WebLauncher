import Foundation
import Capacitor
import SwiftUI
import UIKit
import QuickLook
import RealityKit

/// JS name: "LidarScan". isSupported() -> { supported }, scan() -> { name, path }
/// Guided LiDAR capture (Object Capture, iOS 17+) reconstructed on the device into Documents/Scans/*.usdz
@objc(LidarScanPlugin)
public class LidarScanPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LidarScanPlugin"
    public let jsName = "LidarScan"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise)
    ]

    private var busy = false
    private var previewURL: URL?

    @objc func isSupported(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if #available(iOS 17.0, *) {
                call.resolve(["supported": ObjectCaptureSession.isSupported && PhotogrammetrySession.isSupported])
            } else {
                call.resolve(["supported": false])
            }
        }
    }

    @objc func scan(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard #available(iOS 17.0, *), ObjectCaptureSession.isSupported, PhotogrammetrySession.isSupported else {
                return call.reject("LiDAR Object Capture is not available on this device")
            }
            guard !self.busy, let presenter = self.bridge?.viewController else {
                return call.reject("A scan is already open")
            }
            self.busy = true
            let view = LidarScanView { [weak self] result in
                guard let self = self else { return }
                presenter.dismiss(animated: true) {
                    self.busy = false
                    switch result {
                    case .success(let url):
                        call.resolve(["name": url.lastPathComponent, "path": url.path])
                        self.preview(url, from: presenter)
                    case .failure(let error):
                        call.reject(error.localizedDescription)
                    }
                }
            }
            let host = UIHostingController(rootView: view)
            host.modalPresentationStyle = .fullScreen
            presenter.present(host, animated: true)
        }
    }

    /// list() -> { files: [{ name, size, time (ms) }] }, newest first
    @objc func list(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            let fm = FileManager.default
            let scans = fm.urls(for: .documentDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("Scans", isDirectory: true)
            let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey]
            let urls = (try? fm.contentsOfDirectory(at: scans, includingPropertiesForKeys: keys)) ?? []
            let files: [[String: Any]] = urls.filter { $0.pathExtension == "usdz" }
                .sorted { $0.lastPathComponent > $1.lastPathComponent }
                .map { url in
                    let info = try? url.resourceValues(forKeys: Set(keys))
                    return ["name": url.lastPathComponent,
                            "size": info?.fileSize ?? 0,
                            "time": (info?.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000]
                }
            call.resolve(["files": files])
        }
    }

    /// read({ name? }) -> { name, data (base64) }. Without a name, returns the newest scan.
    @objc func read(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            let fm = FileManager.default
            let scans = fm.urls(for: .documentDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("Scans", isDirectory: true)
            // names are scan-<unix time>.usdz, so the last one sorted is the newest
            let names = ((try? fm.contentsOfDirectory(atPath: scans.path)) ?? [])
                .filter { $0.hasSuffix(".usdz") }.sorted()
            let asked = call.getString("name") ?? ""
            guard let name = asked.isEmpty ? names.last : names.first(where: { $0 == asked }),
                  let data = try? Data(contentsOf: scans.appendingPathComponent(name)) else {
                return call.reject("No saved scan found")
            }
            call.resolve(["name": name, "data": data.base64EncodedString()])
        }
    }

    private func preview(_ url: URL, from presenter: UIViewController) {
        previewURL = url
        let ql = QLPreviewController()
        ql.dataSource = self
        presenter.present(ql, animated: true)
    }
}

extension LidarScanPlugin: QLPreviewControllerDataSource {
    public func numberOfPreviewItems(in controller: QLPreviewController) -> Int { previewURL == nil ? 0 : 1 }
    public func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        previewURL! as NSURL
    }
}

private struct LidarScanError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

@available(iOS 17.0, *)
private struct LidarScanView: View {
    let done: (Result<URL, Error>) -> Void

    @State private var session: ObjectCaptureSession?
    @State private var work: URL?
    @State private var building = false
    @State private var progress = 0.0
    @State private var task: Task<Void, Never>?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let session = session, !building {
                ObjectCaptureView(session: session).ignoresSafeArea()
                controls(session)
                    .onChange(of: session.state) { _, state in
                        if case .completed = state { build() }
                        if case .failed(let error) = state { close(.failure(error)) }
                    }
            }
            if building {
                VStack(spacing: 16) {
                    Text("Building 3D model. Keep the app open.").foregroundColor(.white)
                    ProgressView(value: progress).padding(.horizontal, 40)
                }
            }
            VStack {
                HStack {
                    Button("Cancel") { session?.cancel(); close(.failure(LidarScanError("Scan cancelled"))) }
                        .buttonStyle(.bordered).tint(.white)
                    Spacer()
                }
                Spacer()
            }
            .padding()
        }
        .onAppear(perform: start)
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    @ViewBuilder
    private func controls(_ session: ObjectCaptureSession) -> some View {
        VStack(spacing: 12) {
            Spacer()
            switch session.state {
            case .ready:
                Text("Point at the object").foregroundColor(.white)
                Button("Continue") { _ = session.startDetecting() }.buttonStyle(.borderedProminent)
            case .detecting:
                Text("Fit the box around the object").foregroundColor(.white)
                Text("Box in the wrong place? Tap Re-aim, then point at the object again.")
                    .font(.caption).foregroundColor(.white)
                HStack(spacing: 12) {
                    Button("Re-aim box") { _ = session.resetDetection() }.buttonStyle(.bordered).tint(.white)
                    Button("Start capture") { session.startCapturing() }.buttonStyle(.borderedProminent)
                }
            case .capturing:
                Text(session.userCompletedScanPass ? "Full circle done. Tap Finish." : "Walk slowly around the object")
                    .foregroundColor(.white)
                Text("\(session.numberOfShotsTaken) photos").font(.caption).foregroundColor(.white)
                Button("Finish") { session.finish() }
                    .buttonStyle(.borderedProminent)
                    .disabled(session.numberOfShotsTaken < 10)
            default:
                ProgressView()
            }
        }
        .padding(.bottom, 24)
    }

    private func start() {
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("scan-\(UUID().uuidString)", isDirectory: true)
            let images = dir.appendingPathComponent("Images", isDirectory: true)
            let checkpoints = dir.appendingPathComponent("Checkpoints", isDirectory: true)
            try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true)
            try FileManager.default.createDirectory(at: checkpoints, withIntermediateDirectories: true)
            work = dir
            var config = ObjectCaptureSession.Configuration()
            config.checkpointDirectory = checkpoints
            let s = ObjectCaptureSession()
            s.start(imagesDirectory: images, configuration: config)
            session = s
            UIApplication.shared.isIdleTimerDisabled = true
        } catch {
            close(.failure(error))
        }
    }

    private func build() {
        guard let work = work, !building else { return }
        building = true
        session = nil   // free the camera and its memory before reconstruction
        task = Task { @MainActor in
            do {
                let scans = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
                    .appendingPathComponent("Scans", isDirectory: true)
                try FileManager.default.createDirectory(at: scans, withIntermediateDirectories: true)
                let out = scans.appendingPathComponent("scan-\(Int(Date().timeIntervalSince1970)).usdz")

                var config = PhotogrammetrySession.Configuration()
                config.checkpointDirectory = work.appendingPathComponent("Checkpoints", isDirectory: true)
                let pg = try PhotogrammetrySession(input: work.appendingPathComponent("Images", isDirectory: true),
                                                   configuration: config)
                try pg.process(requests: [.modelFile(url: out)])
                for try await output in pg.outputs {
                    if Task.isCancelled { pg.cancel(); return }
                    switch output {
                    case .requestProgress(_, let fraction): progress = fraction
                    case .requestError(_, let error): throw error
                    case .processingCancelled: throw LidarScanError("Reconstruction cancelled")
                    case .processingComplete:
                        guard FileManager.default.fileExists(atPath: out.path) else {
                            throw LidarScanError("No model was produced. Try more photos in better light.")
                        }
                        close(.success(out))
                        return
                    default: break
                    }
                }
            } catch {
                close(.failure(error))
            }
        }
    }

    private func close(_ result: Result<URL, Error>) {
        task?.cancel()
        session = nil
        if let work = work { try? FileManager.default.removeItem(at: work) }
        self.work = nil
        done(result)
    }
}
