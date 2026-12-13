import Foundation
import Capacitor
import Network

struct LSError: LocalizedError {
    let message: String
    init(_ m: String) { message = m }
    var errorDescription: String? { message }
}

/// JS name: "LocalServer" (Capacitor.Plugins.LocalServer)
///
/// A tiny HTTP server bound to 127.0.0.1 (loopback only, never reachable from the network) that serves
/// imported web apps (zips / folders / WebAssembly) from disk, so they run on a real http:// origin:
/// relative paths, ES modules, Web Workers and WebAssembly streaming all work.
///
/// Flow used by the launcher:
///   start()                       -> { port }
///   getVersion({ id })            -> { version }      (lets the launcher skip re-copying unchanged apps)
///   clearApp({ id })
///   writeFile({ id, path, data, append })   (data = base64 chunk; first chunk append=false)
///   finish({ id, version })
///   then load  http://127.0.0.1:<port>/<id>/<entry>  in the iframe.
@objc(LocalServerPlugin)
public class LocalServerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LocalServerPlugin"
    public let jsName = "LocalServer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getVersion", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearApp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finish", returnType: CAPPluginReturnPromise)
    ]

    /// A web page's saved data (localStorage, IndexedDB) belongs to http://127.0.0.1:<port>, so the port must be the
    /// same on every launch. The later entries are only used if something else already holds the first one.
    private static let fixedPorts: [UInt16] = [47615, 47616, 47617]

    private let stateLock = NSLock()
    private var pendingStarts: [CAPPluginCall] = []
    private var listener: NWListener?
    private var port: UInt16 = 0
    private let serverQueue = DispatchQueue(label: "localserver.net", qos: .userInitiated)
    private let ioQueue = DispatchQueue(label: "localserver.io", qos: .userInitiated, attributes: .concurrent)
    private let versionFile = ".wl_version"

    /// Caches/WebLauncherVFS  (iOS may purge Caches; the launcher just re-copies the app when the version marker is gone)
    private var root: URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return caches.appendingPathComponent("WebLauncherVFS", isDirectory: true)
    }

    // Small script injected into every served HTML page: forwards errors to the launcher's crash log.
    // (The page is cross-origin to the launcher, so window.parent can only be reached through postMessage.)
    private let injectedScript = #"""
    <script>(function(){try{var P=window.parent;if(!P||P===window)return;
    function s(l,m){try{P.postMessage({__weblauncher:1,level:l,msg:String(m)},'*')}catch(e){}}
    function j(a){return Array.prototype.map.call(a,function(x){try{return typeof x==='string'?x:JSON.stringify(x)}catch(e){return String(x)}}).join(' ')}
    var T0=performance.now();function t(){return ((performance.now()-T0)/1000).toFixed(1)+'s'}
    var oe=console.error;console.error=function(){s('APP_ERR',j(arguments).slice(0,600));return oe.apply(console,arguments)};
    var ow=console.warn;console.warn=function(){s('APP_WARN',j(arguments).slice(0,600));return ow.apply(console,arguments)};
    var ol=console.log;console.log=function(){var m=j(arguments);if(/wgpu|webgpu|webgl|adapter|backend|gpu|craft/i.test(m))s('APP_LOG',m.slice(0,300));return ol.apply(console,arguments)};
    function probeImports(){var seen={},n=0;function walk(u,d){if(seen[u]||d>4||n>40)return;seen[u]=1;n++;fetch(u).then(function(r){if(!r.ok){s('APP_PROBE_FAIL',u+' HTTP '+r.status);return}return r.text().then(function(tx){var re=/(?:from\s*|import\s*\(?\s*)(['"])(\.{0,2}\/[^'"\n]+?)\1/g,m,c=0;while((m=re.exec(tx))&&c++<60){try{walk(new URL(m[2],u).href,d+1)}catch(e){}}})}).catch(function(e){s('APP_PROBE_FAIL',u+' '+e)})}
    var sc=document.querySelectorAll('script[type=module]');for(var i=0;i<sc.length;i++){var re2=/(?:from|import)\s*(['"])(\.{0,2}\/[^'"]+)\1/g,m2;while((m2=re2.exec(sc[i].textContent||''))){walk(new URL(m2[2],location.href).href,0)}}setTimeout(function(){s('APP_PROBE_DONE','checked '+n+' files')},4000)}
    var nInfo=0;['info','debug'].forEach(function(k){var o=console[k];console[k]=function(){if(nInfo++<40)s('APP_'+k.toUpperCase(),j(arguments).slice(0,300));return o.apply(console,arguments)}});
    window.addEventListener('error',function(e){var x=e.target;if(x&&x!==window&&(x.src||x.href)){s('APP_RESOURCE_ERR',(x.tagName||'')+' '+(x.src||x.href))}else{s('APP_FATAL',(e.message||'')+' @ '+(e.lineno||0)+' file='+(e.filename||'')+' err='+(e.error&&(e.error.stack||e.error.message)||''));if(!window.__probed){window.__probed=1;probeImports()}}},true);
    window.addEventListener('unhandledrejection',function(e){s('APP_REJECT',(e.reason&&e.reason.message)||e.reason)});
    var g2=null;try{g2=!!document.createElement('canvas').getContext('webgl2')}catch(e){}
    s('APP_ENV',JSON.stringify({secure:window.isSecureContext,webgpu:!!navigator.gpu,webgl2:g2,deviceMemoryGB:navigator.deviceMemory||null,isolated:!!window.crossOriginIsolated,decompress:typeof DecompressionStream!=='undefined',ua:navigator.userAgent}));
    var pend={},pid=0;
    function track(kind,label,p){var id=++pid;pend[id]=kind+' '+label+' @'+t();s('APP_TRACE','start '+kind+' '+label+' @'+t());return p.then(function(r){delete pend[id];s('APP_TRACE','done '+kind+' '+label+' @'+t());return r},function(e){delete pend[id];s('APP_TRACE','FAIL '+kind+' '+label+' '+e+' @'+t());throw e})}
    try{var of=window.fetch;window.fetch=function(a){var u=typeof a==='string'?a:((a&&a.url)||'');var sh=u.replace(location.origin,'').slice(0,90);return track('fetch',sh,of.apply(this,arguments)).then(function(r){s('APP_TRACE','  '+sh+' -> HTTP '+r.status+' '+(r.headers.get('content-type')||'')+' len='+(r.headers.get('content-length')||'?'));return r})}}catch(e){}
    try{['compile','instantiate','compileStreaming','instantiateStreaming'].forEach(function(k){var o=WebAssembly[k];if(!o)return;WebAssembly[k]=function(){return track('wasm',k,o.apply(this,arguments))}})}catch(e){}
    try{var ip=IDBFactory.prototype,oo=ip.open;ip.open=function(n){var q=oo.apply(this,arguments);var id=++pid;pend[id]='idb.open '+n+' @'+t();s('APP_TRACE','start idb.open '+n);q.addEventListener('success',function(){delete pend[id];s('APP_TRACE','done idb.open '+n+' @'+t())});q.addEventListener('error',function(){delete pend[id];s('APP_TRACE','FAIL idb.open '+n+' '+(q.error&&q.error.name))});q.addEventListener('blocked',function(){s('APP_TRACE','BLOCKED idb.open '+n)});return q}}catch(e){}
    try{if(navigator.gpu&&window.GPU){var gp=GPU.prototype,ora=gp.requestAdapter;gp.requestAdapter=function(){return track('gpu','requestAdapter',ora.apply(this,arguments)).then(function(a){try{if(a)s('APP_TRACE','  adapter features='+Array.from(a.features).length+' maxTex2D='+a.limits.maxTextureDimension2D)}catch(e){}return a})};
    if(window.GPUAdapter){var ap=GPUAdapter.prototype,ord=ap.requestDevice;ap.requestDevice=function(d){s('APP_TRACE','requestDevice limits='+JSON.stringify((d&&d.requiredLimits)||{}).slice(0,300)+' features='+JSON.stringify((d&&d.requiredFeatures)||[]));return track('gpu','requestDevice',ord.apply(this,arguments))}}}}catch(e){}
    try{var gc=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(k){var r=gc.apply(this,arguments);s('APP_TRACE','getContext('+k+') -> '+(r?'ok':'null')+' canvas='+this.width+'x'+this.height);return r}}catch(e){}
    var hb=0,last=performance.now();var iv=setInterval(function(){hb++;var now=performance.now(),drift=Math.round(now-last-5000);last=now;var k=Object.keys(pend);s('APP_HEARTBEAT',t()+' drift='+drift+'ms vis='+document.visibilityState+' pending='+(k.length?k.map(function(x){return pend[x]}).join(' | '):'none'));if(hb>=12)clearInterval(iv)},5000);
    }catch(e){}})();</script>
    <script>/* WebLauncher app agent: day/night + keyboard (same code as modules/appAgent.js) */
    (function(W){if(W.__wlAgent)return;var D=W.document,last=null,natural;
    function ed(e){if(!e||e===D.body||e===D.documentElement)return false;var t=(e.tagName||'').toLowerCase();if(t==='textarea')return!e.disabled&&!e.readOnly;if(t==='input'){var y=(e.type||'text').toLowerCase();return['text','search','email','url','tel','password','number'].indexOf(y)>=0&&!e.disabled&&!e.readOnly}return!!e.isContentEditable}
    function vis(e){try{if(!e.getClientRects().length)return false;var s=W.getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none'&&parseFloat(s.opacity||'1')>0.05}catch(x){return false}}
    D.addEventListener('focusin',function(e){if(ed(e.target))last=e.target},true);
    function lum(c){var m=/rgba?\(([^)]+)\)/.exec(c||'');if(!m)return null;var p=m[1].split(/[ ,\/]+/).map(parseFloat);if(p.length>3&&p[3]===0)return null;return(0.2126*p[0]+0.7152*p[1]+0.0722*p[2])/255}
    function sup(){return!!D.querySelector('meta[name="weblauncher-theme"]')}
    function isDark(){if(sup()){var dt=D.documentElement.getAttribute('data-theme');if(dt)return dt==='dark'}var st=D.getElementById('wl-theme-style');if(st)st.disabled=true;try{var a=[D.body,D.documentElement];for(var i=0;i<a.length;i++){if(!a[i])continue;var l=lum(W.getComputedStyle(a[i]).backgroundColor);if(l!==null)return l<0.45}return/dark/.test(W.getComputedStyle(D.documentElement).colorScheme||'')}catch(x){return false}finally{if(st)st.disabled=false}}
    function theme(t){var r=D.documentElement;if(!r)return;if(natural===undefined)natural=isDark();var st=D.getElementById('wl-theme-style');var sp=sup();
    if(!t){if(st)st.parentNode.removeChild(st);r.removeAttribute('data-wl-theme');if(sp){r.removeAttribute('data-theme');r.style.colorScheme=''}return}
    var dark=t==='night';r.setAttribute('data-wl-theme',t);if(sp){r.setAttribute('data-theme',dark?'dark':'light');r.style.colorScheme=dark?'dark':'light'}
    try{W.dispatchEvent(new W.CustomEvent('weblauncher:theme',{detail:{theme:dark?'dark':'light'}}))}catch(x){}
    if(sp||dark===natural){if(st)st.parentNode.removeChild(st);return}
    if(!st){st=D.createElement('style');st.id='wl-theme-style';(D.head||r).appendChild(st)}
    st.textContent='html{filter:invert(1) hue-rotate(180deg)!important;background:'+(natural?'#000':'#fff')+'!important;min-height:100%}img,video,picture,canvas,svg image,iframe,embed,object,[style*="background-image"]{filter:invert(1) hue-rotate(180deg)!important}'}
    function hide(){var a=D.activeElement;if(a&&a!==D.body&&a.blur)a.blur()}
    function focusEd(){var e=(last&&D.contains(last)&&vis(last))?last:null;if(!e){var c=D.querySelectorAll('input,textarea,[contenteditable]');for(var i=0;i<c.length;i++){if(ed(c[i])&&vis(c[i])){e=c[i];break}}}if(!e)return false;try{e.focus({preventScroll:false})}catch(x){e.focus()}return D.activeElement===e}
    var KC={Backspace:8,Tab:9,Enter:13,Escape:27,' ':32,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Delete:46};
    function key(type,k,code){var tg=(D.activeElement&&D.activeElement!==D.body)?D.activeElement:(D.body||D.documentElement);var kc=KC[k]||(k.length===1?k.toUpperCase().charCodeAt(0):0);
    var ev=new W.KeyboardEvent(type,{key:k,code:code||'',bubbles:true,cancelable:true,composed:true,shiftKey:k.length===1&&k!==k.toLowerCase()});
    try{Object.defineProperty(ev,'keyCode',{get:function(){return type==='keypress'&&k.length===1?k.charCodeAt(0):kc}});Object.defineProperty(ev,'which',{get:function(){return type==='keypress'&&k.length===1?k.charCodeAt(0):kc}});Object.defineProperty(ev,'charCode',{get:function(){return type==='keypress'&&k.length===1?k.charCodeAt(0):0}})}catch(x){}
    tg.dispatchEvent(ev)}
    function tap(k,code){key('keydown',k,code);if(k.length===1||k==='Enter')key('keypress',k,code);key('keyup',k,code)}
    W.__wlAgent={theme:theme,supports:sup,isDark:function(){return(sup()||natural===undefined)?isDark():natural},hideKeyboard:hide,focusEditable:focusEd,key:key,tap:tap};
    if(W.parent&&W.parent!==W){W.addEventListener('message',function(e){if(e.source!==W.parent)return;var d=e.data;if(!d||!d.__wlctl)return;
    if(d.op==='theme')theme(d.theme);else if(d.op==='kbd-hide')hide();else if(d.op==='kbd-focus')focusEd();else if(d.op==='key')tap(String(d.key),d.code);else if(d.op==='key-raw')key(d.type,String(d.key),d.code)});
    var rep=function(){try{W.parent.postMessage({__wlagent:1,dark:W.__wlAgent.isDark(),supports:sup()},'*')}catch(x){}};if(D.readyState==='complete')setTimeout(rep,0);else W.addEventListener('load',rep);
    try{var rt=0,lastDt=null;new W.MutationObserver(function(){if(!sup())return;var dt=D.documentElement.getAttribute('data-theme');if(!dt||dt===lastDt)return;lastDt=dt;clearTimeout(rt);rt=setTimeout(rep,30)}).observe(D.documentElement,{attributes:true,attributeFilter:['data-theme']})}catch(x){}}
    })(window);</script>
    """#

    // MARK: - Plugin API

    @objc func start(_ call: CAPPluginCall) {
        stateLock.lock()
        if let l = listener, port != 0, case .ready = l.state {
            let p = port
            stateLock.unlock()
            call.resolve(["port": Int(p)])
            return
        }
        pendingStarts.append(call)
        if pendingStarts.count > 1 {            // a start is already running: it answers this call too
            stateLock.unlock()
            return
        }
        let stale = listener
        listener = nil
        port = 0
        stateLock.unlock()
        stale?.cancel()

        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        } catch {
            finishStart(port: 0, error: error.localizedDescription)
            return
        }
        startListener(LocalServerPlugin.fixedPorts + [0])
    }

    /// Tries the ports in order (0 = any free port).
    private func startListener(_ candidates: [UInt16]) {
        var rest = candidates
        let wanted = rest.removeFirst()
        let tryNext: (String) -> Void = { [weak self] reason in
            guard let self = self else { return }
            if rest.isEmpty { self.finishStart(port: 0, error: reason) }
            else { self.startListener(rest) }
        }
        do {
            let params = NWParameters.tcp
            // Lets the same port be bound again right after the app was closed (old connections in TIME_WAIT).
            params.allowLocalEndpointReuse = true
            let endpointPort: NWEndpoint.Port = wanted == 0 ? .any : (NWEndpoint.Port(rawValue: wanted) ?? .any)
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: endpointPort)
            let l = try NWListener(using: params)
            var settled = false                 // only touched on serverQueue

            stateLock.lock()
            listener = l
            stateLock.unlock()

            l.stateUpdateHandler = { [weak self, weak l] state in
                guard let self = self else { return }
                switch state {
                case .ready:
                    if settled { return }
                    settled = true
                    let p = l?.port?.rawValue ?? 0
                    self.stateLock.lock()
                    self.port = p
                    self.stateLock.unlock()
                    self.finishStart(port: p, error: p == 0 ? "Local server did not get a port" : nil)
                case .waiting(let err):         // "address in use" can show up here instead of .failed
                    if settled { return }
                    settled = true
                    l?.cancel()
                    tryNext("Local server failed: \(err.localizedDescription)")
                case .failed(let err):
                    self.stateLock.lock()
                    if self.listener === l { self.listener = nil; self.port = 0 }
                    self.stateLock.unlock()
                    l?.cancel()
                    if settled { return }
                    settled = true
                    tryNext("Local server failed: \(err.localizedDescription)")
                case .cancelled:
                    self.stateLock.lock()
                    if self.listener === l { self.listener = nil; self.port = 0 }
                    self.stateLock.unlock()
                    if settled { return }       // cancelled by us while moving on to the next port
                    settled = true
                    self.finishStart(port: 0, error: "Local server was stopped")
                default:
                    break
                }
            }
            l.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
            l.start(queue: serverQueue)
        } catch {
            tryNext("Could not start local server: \(error.localizedDescription)")
        }
    }

    private func finishStart(port p: UInt16, error: String?) {
        stateLock.lock()
        let calls = pendingStarts
        pendingStarts = []
        stateLock.unlock()
        for call in calls {
            if let message = error { call.reject(message) }
            else { call.resolve(["port": Int(p)]) }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        stateLock.lock()
        let l = listener
        listener = nil
        port = 0
        stateLock.unlock()
        l?.cancel()
        call.resolve()
    }

    @objc func getVersion(_ call: CAPPluginCall) {
        do {
            let id = try safeId(call.getString("id"))
            let url = root.appendingPathComponent(id, isDirectory: true).appendingPathComponent(versionFile)
            let v = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
            call.resolve(["version": v])
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    @objc func clearApp(_ call: CAPPluginCall) {
        ioQueue.async {
            do {
                let id = try self.safeId(call.getString("id"))
                let dir = self.root.appendingPathComponent(id, isDirectory: true)
                if FileManager.default.fileExists(atPath: dir.path) {
                    try FileManager.default.removeItem(at: dir)
                }
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func writeFile(_ call: CAPPluginCall) {
        ioQueue.async {
            do {
                let id = try self.safeId(call.getString("id"))
                let path = call.getString("path") ?? ""
                guard let b64 = call.getString("data"), let data = Data(base64Encoded: b64) else {
                    throw LSError("Invalid file data")
                }
                let append = call.getBool("append") ?? false
                let url = try self.fileURL(id: id, path: path)
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)

                if append, FileManager.default.fileExists(atPath: url.path) {
                    let fh = try FileHandle(forWritingTo: url)
                    defer { try? fh.close() }
                    try fh.seekToEnd()
                    try fh.write(contentsOf: data)
                } else {
                    try data.write(to: url, options: .atomic)
                }
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func finish(_ call: CAPPluginCall) {
        ioQueue.async {
            do {
                let id = try self.safeId(call.getString("id"))
                let version = call.getString("version") ?? ""
                let dir = self.root.appendingPathComponent(id, isDirectory: true)
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try version.write(to: dir.appendingPathComponent(self.versionFile), atomically: true, encoding: .utf8)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    // MARK: - Paths

    private func isValidId(_ id: String) -> Bool {
        if id.isEmpty || id.count > 80 { return false }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        return id.unicodeScalars.allSatisfy { allowed.contains($0) }
    }

    private func safeId(_ id: String?) throws -> String {
        guard let id = id, isValidId(id) else { throw LSError("Invalid app id") }
        return id
    }

    /// <root>/<id>/<path>, refusing "." and ".." segments.
    private func fileURL(id: String, path: String) throws -> URL {
        var url = root.appendingPathComponent(id, isDirectory: true)
        var added = 0
        for part in path.split(separator: "/", omittingEmptySubsequences: true) {
            let s = String(part)
            if s == "." { continue }
            if s == ".." { throw LSError("Invalid path") }
            url.appendPathComponent(s)
            added += 1
        }
        if added == 0 { throw LSError("Empty file path") }
        return url
    }

    // MARK: - HTTP server

    private func accept(_ conn: NWConnection) {
        conn.stateUpdateHandler = { [weak conn] state in
            if case .failed = state { conn?.cancel() }
        }
        conn.start(queue: serverQueue)
        receiveRequest(conn, buffer: Data())
    }

    private func receiveRequest(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self else { conn.cancel(); return }
            var buf = buffer
            if let d = data { buf.append(d) }
            if let end = buf.range(of: Data("\r\n\r\n".utf8)) {
                let head = buf[buf.startIndex..<end.lowerBound]
                self.ioQueue.async { self.handleRequest(conn, head: Data(head)) }
            } else if error != nil || isComplete || buf.count > 65536 {
                conn.cancel()
            } else {
                self.receiveRequest(conn, buffer: buf)
            }
        }
    }

    private func handleRequest(_ conn: NWConnection, head: Data) {
        let text = String(decoding: head, as: UTF8.self)
        let lines = text.components(separatedBy: "\r\n")
        guard let first = lines.first else { return sendError(conn, 400, "Bad Request") }
        let parts = first.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else { return sendError(conn, 400, "Bad Request") }

        let method = String(parts[0]).uppercased()
        guard method == "GET" || method == "HEAD" else { return sendError(conn, 405, "Method Not Allowed") }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let idx = line.firstIndex(of: ":") else { continue }
            let k = line[line.startIndex..<idx].lowercased()
            let v = line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)
            headers[k] = v
        }

        var target = String(parts[1])
        if let q = target.firstIndex(where: { $0 == "?" || $0 == "#" }) {
            target = String(target[target.startIndex..<q])
        }
        guard let decoded = target.removingPercentEncoding else { return sendError(conn, 400, "Bad Request") }

        let comps = decoded.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard let id = comps.first, isValidId(id) else { return sendError(conn, 404, "Not Found") }
        let rel = Array(comps.dropFirst())
        if rel.contains("..") || rel.contains(".") { return sendError(conn, 400, "Bad Request") }

        let fm = FileManager.default
        let appDir = root.appendingPathComponent(id, isDirectory: true)
        var file = appDir
        for r in rel { file.appendPathComponent(r) }

        var isDir: ObjCBool = false
        let exists = fm.fileExists(atPath: file.path, isDirectory: &isDir)
        if rel.isEmpty || decoded.hasSuffix("/") || (exists && isDir.boolValue) {
            file.appendPathComponent("index.html")
        } else if !exists, !(rel.last ?? "").contains(".") {
            // Single-page-app style fallback for extension-less navigations
            file = appDir.appendingPathComponent("index.html")
        }

        var isDir2: ObjCBool = false
        guard fm.fileExists(atPath: file.path, isDirectory: &isDir2), !isDir2.boolValue else {
            return sendError(conn, 404, "Not Found")
        }

        serve(conn, file: file, head: method == "HEAD", rangeHeader: headers["range"], origin: headers["origin"])
    }

    /// Only the launcher's own origin may read responses with fetch() (used for the launch self-test).
    private func corsFields(_ origin: String?) -> [(String, String)] {
        guard let o = origin, o == "capacitor://localhost" || o == "ionic://localhost" || o == "http://localhost" else { return [] }
        return [("Access-Control-Allow-Origin", o), ("Vary", "Origin")]
    }

    private func serve(_ conn: NWConnection, file: URL, head: Bool, rangeHeader: String?, origin: String? = nil) {
        let ext = file.pathExtension.lowercased()
        let mime = LocalServerPlugin.mimeTypes[ext] ?? "application/octet-stream"

        // HTML: load fully and inject the log-forwarding script
        if ext == "html" || ext == "htm" {
            guard let raw = try? Data(contentsOf: file) else { return sendError(conn, 500, "Read error") }
            var html = String(decoding: raw, as: UTF8.self)
            if let r = html.range(of: "<head[^>]*>", options: [.regularExpression, .caseInsensitive]) {
                html.insert(contentsOf: injectedScript, at: r.upperBound)
            } else {
                html = injectedScript + html
            }
            let body = Data(html.utf8)
            let h = headerData(200, "OK", [("Content-Type", mime), ("Content-Length", String(body.count)), ("Cache-Control", "no-store")] + corsFields(origin))
            conn.send(content: h + (head ? Data() : body), completion: .contentProcessed({ [weak self] _ in self?.finish(conn) }))
            return
        }

        guard let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value else {
            return sendError(conn, 500, "Read error")
        }

        var start: Int64 = 0
        var end: Int64 = size - 1
        var status = 200
        var fields: [(String, String)] = [("Content-Type", mime), ("Accept-Ranges", "bytes"), ("Cache-Control", "no-store")]

        if let rh = rangeHeader, let r = parseRange(rh, size: size) {
            start = r.0
            end = r.1
            status = 206
            fields.append(("Content-Range", "bytes \(start)-\(end)/\(size)"))
        }
        let length = size == 0 ? 0 : (end - start + 1)
        fields.append(("Content-Length", String(length)))
        fields.append(contentsOf: corsFields(origin))

        let h = headerData(status, status == 206 ? "Partial Content" : "OK", fields)
        if head || length == 0 {
            conn.send(content: h, completion: .contentProcessed({ [weak self] _ in self?.finish(conn) }))
            return
        }

        guard let fh = try? FileHandle(forReadingFrom: file) else { return sendError(conn, 500, "Read error") }
        do { try fh.seek(toOffset: UInt64(start)) } catch { try? fh.close(); return sendError(conn, 500, "Read error") }

        conn.send(content: h, completion: .contentProcessed({ [weak self] err in
            if err != nil { try? fh.close(); conn.cancel(); return }
            self?.ioQueue.async { self?.stream(conn, handle: fh, remaining: length) }
        }))
    }

    private func stream(_ conn: NWConnection, handle: FileHandle, remaining: Int64) {
        if remaining <= 0 {
            try? handle.close()
            finish(conn)
            return
        }
        let n = Int(min(remaining, 262_144))
        let chunk: Data
        do {
            chunk = try handle.read(upToCount: n) ?? Data()
        } catch {
            try? handle.close()
            conn.cancel()
            return
        }
        if chunk.isEmpty {
            try? handle.close()
            finish(conn)
            return
        }
        conn.send(content: chunk, completion: .contentProcessed({ [weak self] err in
            if err != nil { try? handle.close(); conn.cancel(); return }
            self?.ioQueue.async { self?.stream(conn, handle: handle, remaining: remaining - Int64(chunk.count)) }
        }))
    }

    private func finish(_ conn: NWConnection) {
        conn.send(content: nil, contentContext: .finalMessage, isComplete: true,
                  completion: .contentProcessed({ _ in conn.cancel() }))
    }

    private func sendError(_ conn: NWConnection, _ status: Int, _ reason: String) {
        let body = Data("\(status) \(reason)".utf8)
        let h = headerData(status, reason, [("Content-Type", "text/plain; charset=utf-8"), ("Content-Length", String(body.count))])
        conn.send(content: h + body, completion: .contentProcessed({ [weak self] _ in self?.finish(conn) }))
    }

    private func headerData(_ status: Int, _ reason: String, _ fields: [(String, String)]) -> Data {
        var s = "HTTP/1.1 \(status) \(reason)\r\n"
        for (k, v) in fields { s += "\(k): \(v)\r\n" }
        s += "Connection: close\r\n\r\n"
        return Data(s.utf8)
    }

    /// "bytes=START-END", "bytes=START-" or "bytes=-SUFFIX". Returns nil if absent / unsatisfiable (-> full response).
    private func parseRange(_ header: String, size: Int64) -> (Int64, Int64)? {
        guard size > 0, header.lowercased().hasPrefix("bytes=") else { return nil }
        let spec = header.dropFirst(6).split(separator: ",").first.map(String.init) ?? ""
        let p = spec.split(separator: "-", omittingEmptySubsequences: false).map { String($0).trimmingCharacters(in: .whitespaces) }
        guard p.count == 2 else { return nil }

        let start: Int64
        var end: Int64
        if p[0].isEmpty {
            guard let n = Int64(p[1]), n > 0 else { return nil }
            start = max(0, size - n)
            end = size - 1
        } else {
            guard let s = Int64(p[0]) else { return nil }
            start = s
            end = p[1].isEmpty ? size - 1 : (Int64(p[1]) ?? size - 1)
        }
        end = min(end, size - 1)
        guard start <= end, start < size else { return nil }
        return (start, end)
    }

    private static let mimeTypes: [String: String] = [
        "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8",
        "css": "text/css; charset=utf-8", "js": "text/javascript; charset=utf-8",
        "mjs": "text/javascript; charset=utf-8", "json": "application/json; charset=utf-8",
        "map": "application/json; charset=utf-8", "wasm": "application/wasm", "mobileconfig": "application/x-apple-aspen-config",
        "svg": "image/svg+xml", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "gif": "image/gif", "webp": "image/webp", "ico": "image/x-icon", "avif": "image/avif",
        "wav": "audio/wav", "mp3": "audio/mpeg", "ogg": "audio/ogg", "m4a": "audio/mp4",
        "mp4": "video/mp4", "webm": "video/webm", "txt": "text/plain; charset=utf-8",
        "md": "text/markdown; charset=utf-8", "xml": "application/xml",
        "woff": "font/woff", "woff2": "font/woff2", "ttf": "font/ttf", "otf": "font/otf",
        "webmanifest": "application/manifest+json", "data": "application/octet-stream", "bin": "application/octet-stream"
    ]
}
