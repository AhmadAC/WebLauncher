import Foundation
import Capacitor
import UIKit
import WebKit

// Lets the user sign in to their Google / YouTube account inside the app and hands the login cookies
// (Netscape cookies.txt text) to the Video Saver engine. The sign-in page is a normal WKWebView that
// keeps its cookies in the app's persistent website data store, so they survive restarts and can be re-exported.
@objc(YTLoginPlugin)
public class YTLoginPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "YTLoginPlugin"
    public let jsName = "YTLogin"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "export", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise)
    ]

    private var holder: LoginController?

    static func isGoogleCookie(_ c: HTTPCookie) -> Bool {
        let d = c.domain.lowercased()
        return d.hasSuffix("youtube.com") || d.hasSuffix("google.com") || d.hasSuffix("googleusercontent.com") || d.hasSuffix("ytimg.com")
    }

    static func netscape(_ cookies: [HTTPCookie]) -> [String: Any] {
        var lines = ["# Netscape HTTP Cookie File", "# Exported by WebLauncher Video Saver"]
        var count = 0
        var signedIn = false
        let farFuture = Int(Date().timeIntervalSince1970) + 365 * 24 * 3600
        for c in cookies where isGoogleCookie(c) {
            let name = c.name
            if name == "SAPISID" || name == "__Secure-3PSID" || name == "SID" { signedIn = true }
            let domain = c.domain
            let flag = domain.hasPrefix(".") ? "TRUE" : "FALSE"
            let secure = c.isSecure ? "TRUE" : "FALSE"
            let exp = c.expiresDate.map { Int($0.timeIntervalSince1970) } ?? farFuture
            let prefix = c.isHTTPOnly ? "#HttpOnly_" : ""
            lines.append("\(prefix)\(domain)\t\(flag)\t\(c.path)\t\(secure)\t\(exp)\t\(name)\t\(c.value)")
            count += 1
        }
        return ["text": lines.joined(separator: "\n") + "\n", "count": count, "signedIn": signedIn]
    }

    private func collect(_ done: @escaping ([String: Any]) -> Void) {
        DispatchQueue.main.async {
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
                done(YTLoginPlugin.netscape(cookies))
            }
        }
    }

    @objc func export(_ call: CAPPluginCall) {
        collect { call.resolve($0) }
    }

    @objc func clear(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let store = WKWebsiteDataStore.default()
            store.httpCookieStore.getAllCookies { cookies in
                let mine = cookies.filter { YTLoginPlugin.isGoogleCookie($0) }
                if mine.isEmpty { call.resolve(["removed": 0]); return }
                let group = DispatchGroup()
                for c in mine { group.enter(); store.httpCookieStore.delete(c) { group.leave() } }
                group.notify(queue: .main) { call.resolve(["removed": mine.count]) }
            }
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController else { call.reject("No view controller to present the sign-in page"); return }
            if self.holder != nil { call.reject("Sign-in is already open"); return }
            let vc = LoginController()
            self.holder = vc
            vc.onFinish = { [weak self] finished in
                guard let self = self else { return }
                if !finished {
                    self.holder = nil
                    call.reject("cancelled")
                    return
                }
                self.collect { result in
                    self.holder = nil
                    call.resolve(result)
                }
            }
            let nav = UINavigationController(rootViewController: vc)
            nav.modalPresentationStyle = .fullScreen
            host.present(nav, animated: true)
        }
    }
}

final class LoginController: UIViewController, WKNavigationDelegate {
    var onFinish: ((Bool) -> Void)?
    private var web: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Sign in to YouTube"
        view.backgroundColor = .systemBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Cancel", style: .plain, target: self, action: #selector(cancel))
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Done", style: .done, target: self, action: #selector(done))

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = WKWebsiteDataStore.default()
        web = WKWebView(frame: .zero, configuration: cfg)
        // Google refuses sign-in in web views that do not look like Safari.
        web.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
        web.navigationDelegate = self
        web.allowsBackForwardNavigationGestures = true
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
        let url = URL(string: "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fm.youtube.com%2F")!
        web.load(URLRequest(url: url))
    }

    @objc private func cancel() { finish(false) }
    @objc private func done() { finish(true) }

    private func finish(_ ok: Bool) {
        web?.stopLoading()
        dismiss(animated: true) { [weak self] in self?.onFinish?(ok); self?.onFinish = nil }
    }
}
