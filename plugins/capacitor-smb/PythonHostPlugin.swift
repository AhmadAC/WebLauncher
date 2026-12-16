import Foundation
import Capacitor
import AVFoundation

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

@objc(PythonHostPlugin)
public class PythonHostPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PythonHostPlugin"
    public let jsName = "PythonHost"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise)
    ]

    private static let port = 8765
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
