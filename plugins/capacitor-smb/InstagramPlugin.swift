import Foundation
import Capacitor
import UIKit
import WebKit

// Instagram's own website in a full-screen page: you sign in on Instagram, browse your feed and Reels, and
// tap Save on the ones to download. Closing hands the saved links and the login cookies to Video Saver.
// The page is kept alive, so reopening it returns to where you were.
@objc(InstagramPlugin)
public class InstagramPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "InstagramPlugin"
    public let jsName = "Instagram"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "export", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise)
    ]

    private var browser: InstagramController?

    static func isMine(_ c: HTTPCookie) -> Bool {
        let d = c.domain.lowercased()
        return d == "instagram.com" || d.hasSuffix(".instagram.com")
    }

    static func netscape(_ cookies: [HTTPCookie]) -> [String: Any] {
        var lines = ["# Netscape HTTP Cookie File"]
        var signedIn = false
        let farFuture = Int(Date().timeIntervalSince1970) + 365 * 24 * 3600
        for c in cookies where isMine(c) {
            if c.name == "sessionid" && !c.value.isEmpty { signedIn = true }
            let flag = c.domain.hasPrefix(".") ? "TRUE" : "FALSE"
            let secure = c.isSecure ? "TRUE" : "FALSE"
            let exp = c.expiresDate.map { Int($0.timeIntervalSince1970) } ?? farFuture
            let prefix = c.isHTTPOnly ? "#HttpOnly_" : ""
            lines.append("\(prefix)\(c.domain)\t\(flag)\t\(c.path)\t\(secure)\t\(exp)\t\(c.name)\t\(c.value)")
        }
        return ["text": lines.joined(separator: "\n") + "\n", "signedIn": signedIn]
    }

    private func collect(_ done: @escaping ([String: Any]) -> Void) {
        DispatchQueue.main.async {
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { done(InstagramPlugin.netscape($0)) }
        }
    }

    @objc func export(_ call: CAPPluginCall) {
        collect { call.resolve($0) }
    }

    @objc func clear(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.browser = nil
            let store = WKWebsiteDataStore.default()
            store.httpCookieStore.getAllCookies { cookies in
                let group = DispatchGroup()
                for c in cookies where InstagramPlugin.isMine(c) { group.enter(); store.httpCookieStore.delete(c) { group.leave() } }
                group.notify(queue: .main) { call.resolve() }
            }
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        let section = call.getString("section") ?? "feed"
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController else { call.reject("Could not open Instagram"); return }
            if host.presentedViewController != nil { call.reject("Another screen is already open."); return }
            let vc = self.browser ?? InstagramController()
            self.browser = vc
            vc.saved = []
            vc.onClose = { [weak self] urls in
                self?.collect { result in
                    var r = result
                    r["urls"] = urls
                    call.resolve(r)
                }
            }
            let nav = UINavigationController(rootViewController: vc)
            nav.modalPresentationStyle = .fullScreen
            host.present(nav, animated: true)
            vc.show(section)
        }
    }
}

final class InstagramController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    var onClose: (([String]) -> Void)?
    var saved: [String] = [] { didSet { saveButton.title = saved.isEmpty ? "Save" : "Save (\(saved.count))" } }
    private var web: WKWebView!
    private lazy var saveButton = UIBarButtonItem(title: "Save", style: .done, target: self, action: #selector(save))

    // The link of the Reel or post on screen ("" when there is none)
    private static let findLink = """
    (function(){var re=/\\/(reel|reels|p|tv)\\/([A-Za-z0-9_-]{5,})/;
    function clean(m){return m&&m[2]!=='audio'?'https://www.instagram.com/'+(m[1]==='p'?'p':'reel')+'/'+m[2]+'/':''}
    var here=clean(location.pathname.match(re));if(here)return here;
    var best='',score=0;document.querySelectorAll('article').forEach(function(a){
    var r=a.getBoundingClientRect(),v=Math.min(r.bottom,innerHeight)-Math.max(r.top,0);if(v<=score)return;
    var links=a.querySelectorAll('a[href]');for(var i=0;i<links.length;i++){var c=clean((links[i].getAttribute('href')||'').match(re));if(c){score=v;best=c;return}}});
    return best})()
    """

    // Instagram draws Reels narrower than the screen, cutting off the side buttons: move those inside the visible area
    private static let fitScreen = """
    (function(){if(window.__wlfit)return;window.__wlfit=1;
    function edge(el){var right=innerWidth;for(var p=el.parentElement;p&&p!==document.body;p=p.parentElement){
    var c=getComputedStyle(p);if(c.overflowX!=='visible'||c.clipPath!=='none'||c.contain.indexOf('paint')>=0)
    right=Math.min(right,p.getBoundingClientRect().right)}return right}
    function fit(){var icons=document.querySelectorAll('svg[aria-label=Like],svg[aria-label=Unlike],svg[aria-label^=Audio]');
    for(var i=0;i<icons.length;i++){var rail=icons[i];
    while(rail.parentElement&&rail.parentElement!==document.body&&rail.parentElement.getBoundingClientRect().width<90)rail=rail.parentElement;
    var r=rail.getBoundingClientRect(),far=r.right,all=rail.querySelectorAll('*');
    for(var j=0;j<all.length;j++){var b=all[j].getBoundingClientRect();if(b.width&&b.right>far)far=b.right}
    if(!r.width||r.left>innerWidth)continue;
    var old=Number(rail.getAttribute('data-wlshift'))||0,next=Math.max(0,Math.round(far+old-edge(rail)+8));
    if(next!==old){rail.setAttribute('data-wlshift',next);rail.style.setProperty('translate',-next+'px 0','important')}}}
    setInterval(fit,300);fit()})()
    """

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Close", style: .plain, target: self, action: #selector(close))
        navigationItem.rightBarButtonItem = saveButton
        let tabs = UISegmentedControl(items: ["Feed", "Reels"])
        tabs.addTarget(self, action: #selector(switchTab(_:)), for: .valueChanged)
        navigationItem.titleView = tabs

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = WKWebsiteDataStore.default()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.addUserScript(WKUserScript(source: InstagramController.fitScreen, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web = WKWebView(frame: .zero, configuration: cfg)
        web.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            web.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
    }

    func show(_ section: String) {
        loadViewIfNeeded()
        let tabs = navigationItem.titleView as? UISegmentedControl
        let index = section == "reels" ? 1 : 0
        let path = web.url?.path ?? ""
        let there = web.url != nil && (index == 1 ? path.hasPrefix("/reels") : tabs?.selectedSegmentIndex == 0)
        tabs?.selectedSegmentIndex = index
        if !there { load(index) }
    }

    private func load(_ index: Int) {
        web.load(URLRequest(url: URL(string: index == 1 ? "https://www.instagram.com/reels/" : "https://www.instagram.com/")!))
    }

    @objc private func switchTab(_ s: UISegmentedControl) { load(s.selectedSegmentIndex) }

    @objc private func save() {
        web.evaluateJavaScript(InstagramController.findLink) { [weak self] value, _ in
            guard let self = self else { return }
            guard let url = value as? String, !url.isEmpty else { self.note("Open a Reel or post first, then tap Save."); return }
            if !self.saved.contains(url) { self.saved.append(url) }
            self.note("Added. It downloads when you close Instagram.")
        }
    }

    private func note(_ text: String) {
        navigationItem.prompt = text
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.navigationItem.prompt = nil }
    }

    @objc private func close() {
        web.evaluateJavaScript("document.querySelectorAll('video').forEach(function(v){v.pause()})", completionHandler: nil)
        let urls = saved
        dismiss(animated: true) { [weak self] in self?.onClose?(urls); self?.onClose = nil }
    }

    // Stay on web pages (no jumping out to the Instagram app), and open "new window" links here
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let scheme = action.request.url?.scheme?.lowercased() ?? ""
        decisionHandler(["http", "https", "about", "blob", "data"].contains(scheme) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil { webView.load(action.request) }
        return nil
    }
}
