import Foundation
import Capacitor
import AVFoundation
import UIKit

// Starts the embedded CPython (Python.framework, wired in by the build workflow) and runs the Video Saver
// engine (plugins/python-ios/app/vs_ios.py) on a background thread. The engine is a small HTTP server on
// 127.0.0.1:8765 that the Video Saver app talks to.
//
// Python is loaded with dlopen at run time, so WebLauncher still launches normally when the framework
// is missing from a build.
//
// Also hands Python one native helper: mergeAV(), which joins a video-only and an audio-only MP4/M4A
// into one MP4 with Apple's media framework (iOS has no ffmpeg and cannot start other programs).

private typealias PyInitializeFn = @convention(c) () -> Void
private typealias PyRunSimpleStringFn = @convention(c) (UnsafePointer<CChar>) -> Int32
private typealias MergeFn = @convention(c) (UnsafePointer<CChar>?, UnsafePointer<CChar>?, UnsafePointer<CChar>?) -> Int32

// Global so the pointer handed to Python stays valid for the life of the process.
private let mergeCallback: MergeFn = { video, audio, out in
    guard let video = video, let audio = audio, let out = out else { return 1 }
    return PythonHostPlugin.mergeAV(video: String(cString: video), audio: String(cString: audio), out: String(cString: out))
}

// Keeps the app running in the background while downloads are active, so the engine (which lives inside
// this process) is not frozen when you switch to another app. It watches the engine's job list; while a
// job is queued or running it plays an inaudible looping sound (UIBackgroundModes "audio", mixed with
// other apps so it never interrupts your music) and holds a background task. When all jobs are done it
// stops after a short grace period, so there is no battery cost when idle.
final class BackgroundKeeper {
    static let shared = BackgroundKeeper()

    private let queue = DispatchQueue(label: "vs.background-keeper")
    private var timer: DispatchSourceTimer?
    private var player: AVAudioPlayer?
    private var task: UIBackgroundTaskIdentifier = .invalid
    private var idleTicks = 0
    private var running = false

    func start() {
        queue.async {
            if self.timer != nil { return }
            let t = DispatchSource.makeTimerSource(queue: self.queue)
            t.schedule(deadline: .now() + 2, repeating: 3)
            t.setEventHandler { [weak self] in self?.tick() }
            t.resume()
            self.timer = t
            NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
                self?.queue.async { self?.tick() }
            }
            NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
                guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
                self?.queue.async {
                    guard let self = self, self.running else { return }
                    try? AVAudioSession.sharedInstance().setActive(true)
                    self.player?.play()
                }
            }
        }
    }

    private func tick() {
        if hasActiveJobs() {
            engage()
        } else if running {
            idleTicks += 1
            if idleTicks >= 6 { disengage() }      // ~18 s grace so a queue of several videos is not cut between items
        }
    }

    private func hasActiveJobs() -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(PythonHostPlugin.enginePort)/api/jobs") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        let done = DispatchSemaphore(value: 0)
        var active = false
        URLSession.shared.dataTask(with: request) { data, _, _ in
            if let data = data,
               let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let jobs = object["jobs"] as? [[String: Any]] {
                active = jobs.contains { job in
                    let status = job["status"] as? String
                    return status == "queued" || status == "running"
                }
            }
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + 3)
        return active
    }

    private func engage() {
        idleTicks = 0
        if running {
            if let p = player, !p.isPlaying { p.play() }
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
            let p = try AVAudioPlayer(data: BackgroundKeeper.silence())
            p.numberOfLoops = -1
            p.prepareToPlay()
            p.play()
            player = p
        } catch {
            return
        }
        DispatchQueue.main.async {
            if self.task == .invalid {
                self.task = UIApplication.shared.beginBackgroundTask(withName: "vs-download") { [weak self] in self?.endTask() }
            }
        }
        running = true
    }

    private func disengage() {
        player?.stop()
        player = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        DispatchQueue.main.async { self.endTask() }
        running = false
        idleTicks = 0
    }

    private func endTask() {
        if task != .invalid {
            UIApplication.shared.endBackgroundTask(task)
            task = .invalid
        }
    }

    // One second of silent 8 kHz 16-bit mono PCM as an in-memory WAV file.
    private static func silence() -> Data {
        let rate = 8000
        let samples = rate
        var d = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { d.append(contentsOf: $0) } }
        d.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + samples * 2)); d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(UInt32(samples * 2))
        d.append(Data(count: samples * 2))
        return d
    }
}

@objc(PythonHostPlugin)
public class PythonHostPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "PythonHostPlugin"
    public let jsName = "PythonHost"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportFiles", returnType: CAPPluginReturnPromise)
    ]

    private static let port = 8765
    static var enginePort: Int { port }
    private static let lock = NSLock()
    private static var started = false
    private static var lastError = ""

    private static func frameworkBinary() -> String? {
        guard let dir = Bundle.main.privateFrameworksPath else { return nil }
        let p = dir + "/Python.framework/Python"
        return FileManager.default.fileExists(atPath: p) ? p : nil
    }

    private static var dataDir: String {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("VideoSaver", isDirectory: true).path
    }

    private static var downloadsDir: String {
        let base = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("VideoSaver", isDirectory: true).path
    }

    private func result() -> [String: Any] {
        PythonHostPlugin.lock.lock()
        defer { PythonHostPlugin.lock.unlock() }
        var crash = ""
        if let text = try? String(contentsOfFile: PythonHostPlugin.dataDir + "/crash.txt", encoding: .utf8) { crash = text }
        return [
            "available": PythonHostPlugin.frameworkBinary() != nil,
            "started": PythonHostPlugin.started,
            "port": PythonHostPlugin.port,
            "error": PythonHostPlugin.lastError,
            "crash": String(crash.suffix(1500))
        ]
    }

    @objc func status(_ call: CAPPluginCall) {
        call.resolve(result())
    }

    @objc func start(_ call: CAPPluginCall) {
        BackgroundKeeper.shared.start()
        PythonHostPlugin.lock.lock()
        if PythonHostPlugin.started {
            PythonHostPlugin.lock.unlock()
            call.resolve(result())
            return
        }
        guard let binary = PythonHostPlugin.frameworkBinary() else {
            PythonHostPlugin.lastError = "Python is not included in this build of WebLauncher."
            PythonHostPlugin.lock.unlock()
            call.resolve(result())
            return
        }
        PythonHostPlugin.started = true
        PythonHostPlugin.lastError = ""
        PythonHostPlugin.lock.unlock()

        let thread = Thread { PythonHostPlugin.runPython(binary) }
        thread.name = "python-engine"
        thread.stackSize = 16 * 1024 * 1024
        thread.start()
        call.resolve(result())
    }

    // Hands downloaded files to the iOS "save to" screen, so they can go anywhere the Files app can reach
    // (for example On My iPhone, outside LiveContainer). iOS copies or moves the file itself, so size does
    // not matter: nothing is loaded into the web view.
    private var exportCall: CAPPluginCall?

    @objc func exportFiles(_ call: CAPPluginCall) {
        let names = call.getArray("names", String.self) ?? []
        let move = call.getBool("move") ?? false
        let folder = URL(fileURLWithPath: PythonHostPlugin.downloadsDir, isDirectory: true)
        let urls: [URL] = names.compactMap { name in
            // plain file names from the downloads folder only
            guard !name.isEmpty, !name.hasPrefix("."), name == (name as NSString).lastPathComponent else { return nil }
            let url = folder.appendingPathComponent(name)
            return FileManager.default.fileExists(atPath: url.path) ? url : nil
        }
        if urls.isEmpty {
            call.reject("Those files are no longer there.")
            return
        }
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController else {
                call.reject("Could not open the Files screen.")
                return
            }
            if self.exportCall != nil || host.presentedViewController != nil {
                call.reject("Another screen is already open.")
                return
            }
            let picker = UIDocumentPickerViewController(forExporting: urls, asCopy: !move)
            picker.delegate = self
            self.exportCall = call
            host.present(picker, animated: true)
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        exportCall?.resolve(["done": true, "count": urls.count])
        exportCall = nil
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        exportCall?.resolve(["done": false, "count": 0])
        exportCall = nil
    }

    private static func fail(_ message: String) {
        lock.lock()
        lastError = message
        started = false
        lock.unlock()
    }

    private static func runPython(_ binary: String) {
        guard let handle = dlopen(binary, RTLD_NOW | RTLD_GLOBAL) else {
            fail("Could not load Python: " + (dlerror().map { String(cString: $0) } ?? "unknown error"))
            return
        }
        guard let initSym = dlsym(handle, "Py_Initialize"), let runSym = dlsym(handle, "PyRun_SimpleString") else {
            fail("Python.framework is missing Py_Initialize or PyRun_SimpleString")
            return
        }
        let initialize = unsafeBitCast(initSym, to: PyInitializeFn.self)
        let runString = unsafeBitCast(runSym, to: PyRunSimpleStringFn.self)

        let resources = Bundle.main.resourcePath ?? Bundle.main.bundlePath
        try? FileManager.default.createDirectory(atPath: dataDir, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(atPath: downloadsDir, withIntermediateDirectories: true)
        try? FileManager.default.removeItem(atPath: dataDir + "/crash.txt")

        setenv("PYTHONHOME", resources + "/python", 1)
        setenv("PYTHONPATH", resources + "/pyapp", 1)
        setenv("PYTHONUTF8", "1", 1)
        setenv("PYTHONDONTWRITEBYTECODE", "1", 1)
        setenv("PYTHONUNBUFFERED", "1", 1)
        setenv("VS_DATA", dataDir, 1)
        setenv("VS_DOWNLOADS", downloadsDir, 1)
        setenv("VS_PORT", String(port), 1)

        initialize()
        let address = unsafeBitCast(mergeCallback, to: Int.self)
        let boot = """
        import builtins, os, sys, traceback
        builtins.VS_MERGE_ADDR = \(address)
        try:
            import vs_ios
            vs_ios.main()
        except BaseException:
            with open(os.path.join(os.environ["VS_DATA"], "crash.txt"), "w") as f:
                f.write(sys.version + "\\n" + traceback.format_exc())
        """
        _ = runString(boot)          // blocks for as long as the engine runs
        fail("The download engine stopped.")
    }

    // Joins a video-only and an audio-only file into one MP4 without re-encoding. 0 = success.
    static func mergeAV(video: String, audio: String, out: String) -> Int32 {
        let videoAsset = AVURLAsset(url: URL(fileURLWithPath: video))
        let audioAsset = AVURLAsset(url: URL(fileURLWithPath: audio))
        guard let videoTrack = videoAsset.tracks(withMediaType: .video).first,
              let audioTrack = audioAsset.tracks(withMediaType: .audio).first else { return 2 }
        let composition = AVMutableComposition()
        guard let compVideo = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid),
              let compAudio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else { return 3 }
        let duration = min(videoAsset.duration, audioAsset.duration)
        do {
            try compVideo.insertTimeRange(CMTimeRange(start: CMTime.zero, duration: duration), of: videoTrack, at: CMTime.zero)
            try compAudio.insertTimeRange(CMTimeRange(start: CMTime.zero, duration: duration), of: audioTrack, at: CMTime.zero)
        } catch {
            return 4
        }
        compVideo.preferredTransform = videoTrack.preferredTransform
        try? FileManager.default.removeItem(atPath: out)
        guard let export = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough) else { return 5 }
        export.outputURL = URL(fileURLWithPath: out)
        export.outputFileType = AVFileType.mp4
        export.shouldOptimizeForNetworkUse = true
        let done = DispatchSemaphore(value: 0)
        export.exportAsynchronously { done.signal() }
        done.wait()
        return export.status == AVAssetExportSession.Status.completed ? 0 : 6
    }
}
