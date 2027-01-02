import Foundation
import Capacitor
import AVFoundation
import Speech

// Writes down what is said in a downloaded video, with the time of every word, using Apple's speech
// recognition on the iPhone itself: nothing is uploaded. Video Saver uses it to find swear words.
@objc(SpeechScanPlugin)
public class SpeechScanPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SpeechScanPlugin"
    public let jsName = "SpeechScan"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise)
    ]

    private let work = DispatchQueue(label: "speechscan")

    private struct Failure: Error { let text: String }

    @objc func scan(_ call: CAPPluginCall) {
        // Only files served by this phone (the downloader runs on 127.0.0.1)
        guard let text = call.getString("url"), let url = URL(string: text),
              url.scheme == "http", url.host == "127.0.0.1" || url.host == "localhost" else {
            call.reject("Only videos saved on this phone can be scanned.")
            return
        }
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                call.reject("Allow Speech Recognition for WebLauncher in the iPhone Settings app.")
                return
            }
            self.work.async {
                do { call.resolve(["words": try self.words(of: url)]) }
                catch let failure as Failure { call.reject(failure.text) }
                catch { call.reject(error.localizedDescription) }
            }
        }
    }

    private func words(of url: URL) throws -> [[String: Any]] {
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
              recognizer.supportsOnDeviceRecognition else {
            throw Failure(text: "On-device English speech recognition is not available. Turn on Dictation in Settings > General > Keyboard, then try again.")
        }
        recognizer.queue = OperationQueue()

        let video = try download(url)
        defer { try? FileManager.default.removeItem(at: video) }
        let asset = AVURLAsset(url: video)
        let seconds = CMTimeGetSeconds(asset.duration)
        if asset.tracks(withMediaType: .audio).isEmpty || !(seconds > 0) {
            throw Failure(text: "No sound could be read from this video (MP4 works best).")
        }

        // Apple stops listening after about a minute, so go through the sound in overlapping pieces
        var found: [[String: Any]] = []
        var start = 0.0
        while start < seconds {
            let piece = try audio(of: asset, from: start, length: min(45, seconds - start))
            defer { try? FileManager.default.removeItem(at: piece) }
            for var word in try recognize(piece, with: recognizer) {
                let a = (word["a"] as? Double ?? 0) + start
                word["a"] = a
                word["b"] = (word["b"] as? Double ?? 0) + start
                found.append(word)
            }
            if start + 45 >= seconds { break }
            start += 43
        }
        return found
    }

    private func download(_ url: URL) throws -> URL {
        let ext = url.pathExtension.isEmpty ? "mp4" : url.pathExtension
        let target = FileManager.default.temporaryDirectory.appendingPathComponent("scan-\(UUID().uuidString).\(ext)")
        let done = DispatchSemaphore(value: 0)
        var problem: Error?
        URLSession.shared.downloadTask(with: url) { file, response, error in
            if let file = file, (response as? HTTPURLResponse)?.statusCode == 200 {
                do { try FileManager.default.moveItem(at: file, to: target) } catch { problem = error }
            } else {
                problem = error ?? Failure(text: "Could not read the video from the downloader.")
            }
            done.signal()
        }.resume()
        done.wait()
        if let problem = problem { throw problem }
        return target
    }

    private func audio(of asset: AVURLAsset, from: Double, length: Double) throws -> URL {
        let target = FileManager.default.temporaryDirectory.appendingPathComponent("scan-\(UUID().uuidString).m4a")
        guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetAppleM4A) else {
            throw Failure(text: "The sound of this video could not be read.")
        }
        export.outputURL = target
        export.outputFileType = .m4a
        export.timeRange = CMTimeRange(start: CMTime(seconds: from, preferredTimescale: 600),
                                       duration: CMTime(seconds: length, preferredTimescale: 600))
        let done = DispatchSemaphore(value: 0)
        export.exportAsynchronously { done.signal() }
        done.wait()
        if export.status != .completed { throw Failure(text: "The sound of this video could not be read.") }
        return target
    }

    private func recognize(_ file: URL, with recognizer: SFSpeechRecognizer) throws -> [[String: Any]] {
        let request = SFSpeechURLRecognitionRequest(url: file)
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.contextualStrings = ["fuck", "fucking", "fucked", "shit", "shitty", "bullshit"]

        let done = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var words: [String: [String: Any]] = [:]
        var problem: Error?
        var finished = false
        let task = recognizer.recognitionTask(with: request) { result, error in
            lock.lock()
            defer { lock.unlock() }
            if finished { return }
            // Newer iOS hands over one sentence at a time (marked by the metadata), older iOS everything at the end
            var sentenceEnded = false
            if #available(iOS 14.5, *) { sentenceEnded = result?.speechRecognitionMetadata != nil }
            if let result = result, result.isFinal || sentenceEnded {
                for s in result.bestTranscription.segments {
                    words["\(Int(s.timestamp * 10)) \(s.substring)"] = ["w": s.substring, "a": s.timestamp, "b": s.timestamp + s.duration]
                }
            }
            if error != nil || result?.isFinal == true {
                problem = error
                finished = true
                done.signal()
            }
        }
        if done.wait(timeout: .now() + 180) == .timedOut { task.cancel() }
        lock.lock()
        defer { lock.unlock() }
        finished = true
        // "No speech" (music only) is not an error worth reporting
        if let error = problem as NSError?, words.isEmpty, ![1110, 203].contains(error.code) { throw error }
        return Array(words.values)
    }
}
