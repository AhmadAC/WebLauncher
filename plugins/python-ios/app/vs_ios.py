"""
Video Saver engine for the embedded Python in WebLauncher (iOS).

iOS cannot start other programs, so yt-dlp runs here as a library instead of a command.
 - a small HTTP server on 127.0.0.1 gives the Video Saver app the same API as the PC server
 - yt-dlp, yt-dlp-ejs and the WebKit JS-challenge plugin are plain Python packages kept up to date from PyPI
 - separate video and audio streams are merged by Apple's media framework (a native function Swift hands us)
 - files are written to the app's Documents/VideoSaver folder, which shows up in the Files app

Also runs on a normal computer for testing:  VS_DATA=/tmp/vs python3 vs_ios.py
"""
import builtins, collections, ctypes, importlib, json, mimetypes, os, re, secrets, shutil, sys, threading, time
import traceback, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get('VS_DATA') or (HERE.parent / 'data'))
DOWNLOADS = Path(os.environ.get('VS_DOWNLOADS') or (DATA.parent / 'VideoSaver'))
PORT = int(os.environ.get('VS_PORT') or 8765)
ANDROID = os.environ.get('VS_PLATFORM') == 'android'      # same engine, started by plugins/android
QJS = os.environ.get('VS_QJS', '')                         # JavaScript runtime shipped in the Android app
LOGFILE = DATA / 'engine.log'
ALLOWED_ORIGINS = {'http://127.0.0.1:47615', 'http://localhost:47615', 'capacitor://localhost', 'ionic://localhost',
                   f'http://127.0.0.1:{PORT}', f'http://localhost:{PORT}'}
if ANDROID:
    ALLOWED_ORIGINS.add('http://localhost')                # where the Android launcher serves apps from

DATA.mkdir(parents=True, exist_ok=True)
DOWNLOADS.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(HERE))
import vs_pkgs  # noqa: E402

SITE = vs_pkgs.Site(str(DATA / 'site'))
CONFIG_FILE = DATA / 'config.json'
COOKIES_FILE = DATA / 'cookies.txt'
cfg = {'auto_update': True, 'update_hours': 24, 'proxy': ''}
try:
    cfg.update(json.loads(CONFIG_FILE.read_text('utf-8')))
except Exception:
    pass


def save_config():
    CONFIG_FILE.write_text(json.dumps(cfg), 'utf-8')


# ------------------------------------------------------------------ logging (iOS has no console)
_log = collections.deque(maxlen=300)


def log(*a):
    line = time.strftime('%H:%M:%S ') + ' '.join(str(x) for x in a)
    _log.append(line)
    try:
        with open(LOGFILE, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
        if LOGFILE.stat().st_size > 400_000:
            LOGFILE.write_text('\n'.join(list(_log)) + '\n', 'utf-8')
    except Exception:
        pass


class _Tee:
    def write(self, s):
        for ln in str(s).splitlines():
            if ln.strip():
                log(ln)
        return len(s)

    def flush(self):
        pass


# ------------------------------------------------------------------ cookies
def cookie_lines(text):
    for line in text.splitlines():
        parts = line.split('\t')
        if len(parts) == 7:
            domain = parts[0]
            if domain.startswith('#HttpOnly_'):
                domain = domain[10:]
            yield domain.lstrip('.').lower(), line


def merge_cookies(old, new, drop=()):
    """Replaces the cookies of every site found in `new` (or named in `drop`) and keeps the other sites."""
    def site(domain):
        return '.'.join(domain.split('.')[-2:])
    gone = {site(d) for d, _ in cookie_lines(new)} | {site(str(d).lower()) for d in drop}
    keep = [line for d, line in cookie_lines(old) if site(d) not in gone]
    keep += [line for _, line in cookie_lines(new)]
    return '# Netscape HTTP Cookie File\n' + ''.join(k + '\n' for k in keep) if keep else ''


# ------------------------------------------------------------------ packages
site_dirs = []
engine = {'ok': False, 'error': 'not loaded yet', 'version': None}
TOOL = {'busy': False, 'msg': '', 'log': collections.deque(maxlen=60)}
LATEST = {}
tools_lock = threading.Lock()


def tlog(msg):
    TOOL['msg'] = msg
    TOOL['log'].append(time.strftime('%H:%M:%S ') + msg)
    log('[tools]', msg)


def refresh_paths():
    global site_dirs
    for d in site_dirs:
        while d in sys.path:
            sys.path.remove(d)
    site_dirs = SITE.dirs()
    for d in reversed(site_dirs):
        sys.path.insert(1, d)
    importlib.invalidate_caches()
    try:
        import certifi
        os.environ['SSL_CERT_FILE'] = certifi.where()
        os.environ['REQUESTS_CA_BUNDLE'] = certifi.where()
    except Exception:
        pass


def load_engine(reload=False):
    """(Re)import yt-dlp from the package folders."""
    try:
        if reload:
            for m in [m for m in sys.modules if m.split('.')[0] in ('yt_dlp', 'yt_dlp_ejs', 'yt_dlp_plugins', 'certifi')]:
                del sys.modules[m]
            refresh_paths()
        import yt_dlp
        from yt_dlp.version import __version__
        engine.update(ok=True, error='', version=__version__)
    except Exception as e:
        engine.update(ok=False, error=f'{type(e).__name__}: {e}', version=None)
        log('engine load failed:\n' + traceback.format_exc())


def update_tools(force=False):
    if not tools_lock.acquire(blocking=False):
        return
    TOOL['busy'] = True
    try:
        busy_jobs = any(j['status'] in ('queued', 'running') for j in JOBS.values())
        changed = SITE.update(log=tlog, force=force)
        for n in ('yt-dlp', 'yt-dlp-ejs', 'yt-dlp-apple-webkit-jsi'):
            try:
                LATEST[n] = vs_pkgs.pypi(n)['info']['version'] if n != 'yt-dlp-ejs' else None
            except Exception:
                pass
        if changed:
            if busy_jobs:
                tlog('Updated. The new version loads after current downloads finish (or restart the app).')
            else:
                refresh_paths()
                load_engine(reload=True)
                tlog(f'Loaded yt-dlp {engine["version"]}' if engine['ok'] else f'Engine problem: {engine["error"]}')
    except Exception as e:
        tlog(f'Update failed: {e}')
    finally:
        TOOL['busy'] = False
        tools_lock.release()


def auto_update_loop():
    time.sleep(4)
    while True:
        if cfg['auto_update'] and not any(j['status'] in ('queued', 'running') for j in JOBS.values()):
            update_tools()
        time.sleep(max(1, float(cfg.get('update_hours', 24))) * 3600)


# ------------------------------------------------------------------ downloads
URL_RE = re.compile(r'^https?://[^\s]+$', re.I)
PROXY_RE = re.compile(r'^(https?|socks4a?|socks5h?)://[^\s]+$', re.I)
LANG_RE = re.compile(r'^[A-Za-z0-9_.*,\-]{1,80}$')
JOBS, JOB_ORDER = {}, []
jobs_lock = threading.Lock()
slots = threading.Semaphore(2)


class Cancelled(Exception):
    pass


def clean_url(u):
    u = (u or '').strip()
    if not URL_RE.match(u):
        raise ValueError('Enter a full link starting with http:// or https://')
    return u


def sanitize_proxy(p):
    p = (p or '').strip()
    if p.startswith('http://127.0.0.1') or p.startswith('http://localhost'):
        p = p.replace('http://', 'socks5://', 1)
    return p if PROXY_RE.match(p) else ''


def native_merge(video, audio, out):
    if ANDROID:
        from java import jclass
        return jclass('com.ahmadac.weblauncher.PythonHostPlugin').mergeAV(video, audio, out)
    addr = getattr(builtins, 'VS_MERGE_ADDR', 0)
    if not addr:
        return -1
    fn = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p)(addr)
    return fn(video.encode(), audio.encode(), out.encode())


def can_merge():
    return ANDROID or bool(getattr(builtins, 'VS_MERGE_ADDR', 0))


def base_opts(o, url, logger=None):
    opts = {'quiet': True, 'noprogress': True, 'socket_timeout': 30, 'retries': 30, 'fragment_retries': 30,
            'continuedl': True, 'windowsfilenames': True, 'cachedir': str(DATA / 'cache'),
            'remote_components': ['ejs:github']}
    if logger:
        opts['logger'] = logger
    if QJS:
        opts['js_runtimes'] = {'quickjs': {'path': QJS}}
    px = sanitize_proxy(o.get('proxy') if o.get('proxy') is not None else cfg.get('proxy'))
    if px:
        opts['proxy'] = px
    if COOKIES_FILE.is_file() and COOKIES_FILE.stat().st_size > 0:
        opts['cookiefile'] = str(COOKIES_FILE)
    if re.search(r'bilibili\.com|b23\.tv', url):
        opts['http_headers'] = {'Referer': 'https://www.bilibili.com/'}
        opts['http_chunk_size'] = 1 << 20
    return opts


def select_format(o):
    if o.get('mode') == 'audio':
        return 'ba[ext=m4a]/ba/b'                 # no ffmpeg on iOS: keep the original AAC stream
    h = int(o.get('quality') or 0)
    cap = f'[height<={h}]' if h > 0 else ''
    # H.264 + AAC in MP4 so Apple's media framework can join them without re-encoding
    return f'bv*[vcodec^=avc1]{cap}+ba[ext=m4a]/b[ext=mp4]{cap}/bv*{cap}+ba/b{cap}'


class JobLogger:
    def __init__(self, job):
        self.job = job

    def debug(self, m):
        pass

    def info(self, m):
        pass

    def warning(self, m):
        self.job['log'].append(str(m)[:300])

    def error(self, m):
        self.job['log'].append(str(m)[:300])
        self.job['error'] = str(m)[:400]


def patch_merger():
    """iOS has no ffmpeg: make yt-dlp's merge step use the native AVFoundation merge instead."""
    from yt_dlp.postprocessor.ffmpeg import FFmpegMergerPP
    if getattr(FFmpegMergerPP, '_vs_patched', False):
        return
    from yt_dlp.utils import PostProcessingError

    def run(self, info):
        files = list(info['__files_to_merge'])
        out = info['filepath']
        vid = aud = None
        for f, fmt in zip(files, info.get('requested_formats') or []):
            if fmt.get('vcodec') not in (None, 'none') and vid is None:
                vid = f
            elif fmt.get('acodec') not in (None, 'none') and aud is None:
                aud = f
        if not (vid and aud) and len(files) >= 2:
            vid, aud = files[0], files[1]
        self.to_screen(f'Merging into {out} (native)')
        rc = native_merge(vid, aud, out)
        if rc != 0 or not os.path.exists(out):
            raise PostProcessingError(f'The device could not join video and audio (code {rc}). Try the iPhone-friendly option.')
        return files, info

    FFmpegMergerPP.available = property(lambda self: can_merge())
    FFmpegMergerPP.run = run
    FFmpegMergerPP._vs_patched = True


def merged_name(path):
    p = Path(path)
    stem = re.sub(r'\.f[\w-]+$', '', p.stem)
    out = p.with_name(stem + '.mp4')
    n = 1
    while out.exists():
        out = p.with_name(f'{stem} ({n}).mp4')
        n += 1
    return str(out)


def run_job(job, o):
    with slots:
        if job['status'] == 'canceled':
            return
        job['status'], job['text'] = 'running', 'Starting...'
        parts = []
        try:
            import yt_dlp
            if can_merge():
                try:
                    patch_merger()
                except Exception as e:
                    log('native merge patch skipped:', e)
            url = clean_url(o.get('url'))

            def hook(d):
                if job['status'] == 'canceled':
                    raise Cancelled()
                info = d.get('info_dict') or {}
                if d.get('status') == 'downloading':
                    tot = d.get('total_bytes') or d.get('total_bytes_estimate')
                    if tot:
                        job['percent'] = round(min(100.0, (d.get('downloaded_bytes') or 0) * 100 / tot), 1)
                    job['speed'], job['eta'] = d.get('speed'), d.get('eta')
                    isv, isa = info.get('vcodec') not in (None, 'none'), info.get('acodec') not in (None, 'none')
                    job['text'] = 'Downloading video' if isv and not isa else 'Downloading audio' if isa and not isv else 'Downloading'
                elif d.get('status') == 'finished':
                    parts.append({'file': d.get('filename'), 'id': info.get('id'),
                                  'v': info.get('vcodec') not in (None, 'none'), 'a': info.get('acodec') not in (None, 'none')})
                    job['percent'] = 100.0

            opts = base_opts(o, url, JobLogger(job))
            opts.update(format=select_format(o), merge_output_format='mp4', progress_hooks=[hook], noplaylist=not o.get('playlist'),
                        outtmpl=str(DOWNLOADS / ('%(playlist_index)s - %(title).150B.%(ext)s' if o.get('playlist') else '%(title).180B.%(ext)s')))
            if o.get('subs') and o.get('mode') != 'audio':
                langs = o.get('sub_langs') or 'en.*'
                if not LANG_RE.match(langs):
                    raise ValueError('Subtitle languages look wrong (example: en.*,zh.*)')
                opts.update(writesubtitles=True, writeautomaticsub=True, subtitleslangs=langs.split(','))
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([url])
            if job['status'] == 'canceled':
                return

            files = [p['file'] for p in parts if p['file']]
            by_id = collections.defaultdict(list)
            for p in parts:
                by_id[p['id']].append(p)
            for group in by_id.values():
                vid = next((p for p in group if p['v'] and not p['a']), None)
                aud = next((p for p in group if p['a'] and not p['v']), None)
                if vid and aud and os.path.exists(vid['file']) and os.path.exists(aud['file']):
                    out = merged_name(vid['file'])
                    job['text'], job['speed'], job['eta'] = 'Merging video and audio...', None, None
                    rc = native_merge(vid['file'], aud['file'], out)
                    if rc == 0 and os.path.exists(out):
                        for p in (vid, aud):
                            files.remove(p['file'])
                            try:
                                os.remove(p['file'])
                            except OSError:
                                pass
                        files.append(out)
                    else:
                        job['log'].append(f'Could not merge automatically (code {rc}); the video and audio files were kept.')
            job['files'] = [os.path.relpath(f, DOWNLOADS) for f in files if os.path.exists(f)]
            job['status'], job['percent'], job['text'] = 'done', 100.0, 'Done'
            job['speed'] = job['eta'] = None
            job['error'] = ''
        except Cancelled:
            job['status'], job['text'] = 'canceled', 'Canceled'
        except Exception as e:
            if job['status'] != 'canceled':
                job['status'] = 'error'
                msg = str(e)
                job['error'] = (job['error'] or msg)[:500]
                log('job failed:', msg)


def public_job(j):
    return {k: v for k, v in j.items() if not k.startswith('_') and k != 'log'} | {'log': list(j['log'])[-12:]}


def start_job(o):
    clean_url(o.get('url'))
    if not engine['ok']:
        raise RuntimeError('The download engine is not ready: ' + (engine['error'] or 'loading'))
    jid = secrets.token_hex(4)
    job = {'id': jid, 'url': o['url'].strip(), 'title': str(o.get('title') or '')[:200], 'mode': o.get('mode', 'video'),
           'status': 'queued', 'percent': 0.0, 'speed': None, 'eta': None, 'text': 'Waiting...', 'files': [],
           'error': '', 'log': collections.deque(maxlen=60), 'created': time.time()}
    with jobs_lock:
        JOBS[jid] = job
        JOB_ORDER.append(jid)
    threading.Thread(target=run_job, args=(job, o), daemon=True).start()
    return job


def fetch_info(o):
    if not engine['ok']:
        raise RuntimeError('The download engine is not ready: ' + (engine['error'] or 'loading'))
    import yt_dlp
    url = clean_url(o.get('url'))
    errs = []

    class L(JobLogger):
        def __init__(self):
            self.job = {'log': errs, 'error': ''}

        def error(self, m):
            errs.append(str(m))
    opts = base_opts(o, url, L())
    opts.update(skip_download=True, noplaylist=not o.get('playlist'))
    if o.get('playlist'):
        opts['extract_flat'] = 'in_playlist'
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.sanitize_info(ydl.extract_info(url, download=False))
    except Exception as e:
        raise RuntimeError(re.sub(r'^ERROR:\s*', '', str(e))[:400])
    entries = [e for e in (info.get('entries') or []) if e]
    out = {'title': info.get('title') or 'Untitled', 'uploader': info.get('uploader') or info.get('channel') or '',
           'duration': info.get('duration'), 'thumbnail': info.get('thumbnail') or '',
           'is_playlist': info.get('_type') == 'playlist', 'count': len(entries), 'url': info.get('webpage_url') or url}
    if out['is_playlist'] and entries and not out['thumbnail']:
        out['thumbnail'] = entries[0].get('thumbnail') or ''
    out['heights'] = sorted({int(f['height']) for f in (info.get('formats') or []) if f.get('height') and f.get('vcodec') != 'none'}, reverse=True)
    return out


def search_videos(o):
    """YouTube search for the app's Browse tab. Flat extraction: one request, no per-video loading."""
    if not engine['ok']:
        raise RuntimeError('The download engine is not ready: ' + (engine['error'] or 'loading'))
    import yt_dlp
    q = str(o.get('q') or '').strip()[:200]
    if not q:
        raise ValueError('Empty search')
    limit = max(1, min(int(o.get('limit') or 20), 50))
    offset = max(0, int(o.get('offset') or 0))
    url = 'https://www.youtube.com/results'
    opts = base_opts(o, url)
    opts.update(skip_download=True, extract_flat=True, playlistend=offset + limit, ignoreerrors=True)
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.sanitize_info(ydl.extract_info(f'ytsearch{offset + limit}:{q}', download=False))
    except Exception as e:
        raise RuntimeError(re.sub(r'^ERROR:\s*', '', str(e))[:400])
    items = []
    for e in (info.get('entries') or [])[offset:]:
        if not e or not e.get('id'):
            continue
        items.append({'id': e.get('id'), 'title': e.get('title') or '',
                      'channel': e.get('channel') or e.get('uploader') or '',
                      'view_count': e.get('view_count'), 'duration': e.get('duration'),
                      'timestamp': e.get('timestamp'), 'upload_date': e.get('upload_date'),
                      'is_live': bool(e.get('live_status') == 'is_live' or e.get('is_live'))})
    return {'items': items}


# ------------------------------------------------------------------ files
SKIP_EXT = ('.part', '.ytdl', '.temp', '.tmp')


def list_files():
    out = []
    for p in DOWNLOADS.iterdir():
        if p.is_file() and not p.name.startswith('.') and not p.name.endswith(SKIP_EXT):
            s = p.stat()
            out.append({'name': p.name, 'size': s.st_size, 'mtime': s.st_mtime})
    return sorted(out, key=lambda f: -f['mtime'])


def safe_file(name):
    name = os.path.basename(urllib.parse.unquote(name or ''))
    p = DOWNLOADS / name
    return p if name and p.is_file() else None


# ------------------------------------------------------------------ http
def pkg_row(key, label):
    v = SITE.versions()
    ver = engine['version'] if key == 'yt-dlp' and engine['ok'] else v.get(key)
    return {'label': label, 'version': ver, 'latest': LATEST.get(key), 'installed': bool(v.get(key)), 'source': 'app', 'supported': True}


def status_payload():
    try:
        free = shutil.disk_usage(DOWNLOADS).free
    except Exception:
        free = None
    tools = {'yt-dlp': pkg_row('yt-dlp', 'yt-dlp'), 'yt-dlp-ejs': pkg_row('yt-dlp-ejs', 'YouTube challenge scripts')}
    if not ANDROID:
        tools['yt-dlp-apple-webkit-jsi'] = pkg_row('yt-dlp-apple-webkit-jsi', 'YouTube challenge solver (WebKit)')
    return {'tools': tools,
            'busy': TOOL['busy'], 'msg': TOOL['msg'], 'log': list(TOOL['log'])[-15:],
            'config': {'auto_update': cfg['auto_update'], 'update_hours': cfg['update_hours'], 'proxy': cfg['proxy'], 'cookies_browser': ''},
            'has_cookies': COOKIES_FILE.is_file() and COOKIES_FILE.stat().st_size > 0,
            'download_dir': 'inside WebLauncher (Move saves to Download/VideoSaver)' if ANDROID else 'Files app > On My iPhone > WebLauncher > VideoSaver', 'free': free,
            'platform': ('Android' if ANDROID else 'iPhone') + ' (on-device engine)', 'engine': engine, 'caps': {'ios': True, 'android': ANDROID, 'ffmpeg': False, 'merge': can_merge()},
            'python': sys.version.split()[0],
            'running': sum(1 for j in JOBS.values() if j['status'] in ('queued', 'running'))}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'VideoSaverEngine/1.0'

    def log_message(self, *a):
        pass

    def origin_ok(self):
        o = self.headers.get('Origin')
        return o is None or o in ALLOWED_ORIGINS

    def cors(self):
        o = self.headers.get('Origin')
        if o in ALLOWED_ORIGINS:
            self.send_header('Access-Control-Allow-Origin', o)
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges')

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.cors()
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        if getattr(self, '_body_cache', None) is not None:
            return self._body_cache
        n = int(self.headers.get('Content-Length') or 0)
        if n > 2_000_000:
            raise ValueError('Request too large')
        self._body_cache = json.loads(self.rfile.read(n) or b'{}') if n else {}
        return self._body_cache

    def route(self, method):
        path = urllib.parse.urlsplit(self.path).path
        self._body_cache = None
        if not self.origin_ok():
            return self.send_json({'error': 'Blocked: this page is not allowed to use the engine'}, 403)
        if method == 'GET' and path in ('/', '/index.html'):
            f = HERE / 'index.html'
            data = f.read_bytes() if f.is_file() else b'<h1>Video Saver engine is running</h1>'
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            return self.wfile.write(data)
        if path.startswith('/api/py/'):      # Python IDE app: files, run, REPL, pip (see vs_ide.py)
            try:
                import vs_ide
            except Exception as e:
                return self.send_json({'error': f'Python IDE module failed to load: {e}'}, 500)
            return vs_ide.handle(self, method, path)
        if path == '/api/ping':
            return self.send_json({'ok': True, 'app': 'video-saver', 'authed': True, 'noauth': True, 'engine': 'android' if ANDROID else 'ios', 'ready': engine['ok'], 'ide': True})
        if method == 'GET' and path == '/api/status':
            return self.send_json(status_payload())
        if method == 'GET' and path == '/api/log':
            return self.send_json({'log': list(_log)[-120:]})
        if method == 'GET' and path == '/api/jobs':
            with jobs_lock:
                return self.send_json({'jobs': [public_job(JOBS[i]) for i in reversed(JOB_ORDER)]})
        if method == 'GET' and path == '/api/files':
            return self.send_json({'files': list_files()})
        if method == 'POST' and path == '/api/info':
            try:
                return self.send_json(fetch_info(self.body()))
            except (ValueError, RuntimeError) as e:
                return self.send_json({'error': str(e)}, 400)
        if method == 'POST' and path == '/api/search':
            try:
                return self.send_json(search_videos(self.body()))
            except (ValueError, RuntimeError) as e:
                return self.send_json({'error': str(e)}, 400)
        if method == 'POST' and path == '/api/download':
            try:
                return self.send_json(public_job(start_job(self.body())))
            except (ValueError, RuntimeError) as e:
                return self.send_json({'error': str(e)}, 400)
        m = re.match(r'^/api/jobs/([0-9a-f]+)/(cancel|remove)$', path)
        if method == 'POST' and m:
            j = JOBS.get(m.group(1))
            if not j:
                return self.send_json({'error': 'No such job'}, 404)
            if m.group(2) == 'cancel' and j['status'] in ('queued', 'running'):
                j['status'], j['text'] = 'canceled', 'Canceled'
            elif m.group(2) == 'remove' and j['status'] not in ('queued', 'running'):
                with jobs_lock:
                    JOBS.pop(j['id'], None)
                    JOB_ORDER.remove(j['id'])
            return self.send_json({'ok': True})
        if method == 'POST' and path == '/api/tools/update':
            if TOOL['busy']:
                return self.send_json({'error': 'An update is already running'}, 409)
            threading.Thread(target=update_tools, args=(bool(self.body().get('force')),), daemon=True).start()
            return self.send_json({'ok': True})
        if method == 'POST' and path == '/api/config':
            b = self.body()
            if 'auto_update' in b:
                cfg['auto_update'] = bool(b['auto_update'])
            if 'update_hours' in b:
                cfg['update_hours'] = min(168, max(1, int(b['update_hours'])))
            if 'proxy' in b:
                p = str(b['proxy']).strip()
                if p and not sanitize_proxy(p):
                    return self.send_json({'error': 'Proxy must look like http://host:port or socks5://host:port'}, 400)
                cfg['proxy'] = p
            save_config()
            return self.send_json({'ok': True})
        if method == 'POST' and path == '/api/cookies':
            b = self.body()
            text = str(b.get('text', ''))
            if b.get('merge') or b.get('drop'):      # one site signs in or out, the others stay
                old = COOKIES_FILE.read_text('utf-8') if COOKIES_FILE.is_file() else ''
                text = merge_cookies(old, text, b.get('drop') or ())
            if text.strip():
                COOKIES_FILE.write_text(text, 'utf-8')
            elif COOKIES_FILE.exists():
                COOKIES_FILE.unlink()
            return self.send_json({'ok': True})
        m = re.match(r'^/api/files/(.+)$', path)
        if method == 'DELETE' and m:
            f = safe_file(m.group(1))
            if not f:
                return self.send_json({'error': 'No such file'}, 404)
            f.unlink()
            return self.send_json({'ok': True})
        m = re.match(r'^/files/(.+)$', path)
        if method == 'GET' and m:
            return self.serve_file(safe_file(m.group(1)))
        return self.send_json({'error': 'Not found'}, 404)

    def serve_file(self, f):
        if not f:
            return self.send_json({'error': 'No such file'}, 404)
        size = f.stat().st_size
        start, end, code = 0, size - 1, 200
        rng = re.match(r'bytes=(\d*)-(\d*)$', self.headers.get('Range') or '')
        if rng and (rng.group(1) or rng.group(2)):
            if rng.group(1):
                start = int(rng.group(1))
                end = int(rng.group(2)) if rng.group(2) else size - 1
            else:
                start = max(0, size - int(rng.group(2)))
            end = min(end, size - 1)
            if start > end:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{size}')
                self.send_header('Content-Length', '0')
                self.cors()
                return self.end_headers()
            code = 206
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        self.send_response(code)
        self.send_header('Content-Type', mimetypes.guess_type(f.name)[0] or 'application/octet-stream')
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        if code == 206:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        if q.get('dl'):
            self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + urllib.parse.quote(f.name))
        self.cors()
        self.end_headers()
        try:
            with open(f, 'rb') as fh:
                fh.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = fh.read(min(1 << 18, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def handle_any(self, method):
        try:
            self._body_cache = None
            self._body_len = int(self.headers.get('Content-Length') or 0)
            try:
                self.route(method)
            finally:
                # unread body bytes would be parsed as the next request on this keep-alive connection
                if getattr(self, '_body_cache', None) is None and self._body_len and self._body_len <= 2_000_000:
                    try:
                        self.rfile.read(self._body_len)
                    except Exception:
                        pass
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            log('http error:', traceback.format_exc())
            try:
                self.send_json({'error': f'Engine error: {e}'}, 500)
            except Exception:
                pass

    def do_GET(self): self.handle_any('GET')
    def do_POST(self): self.handle_any('POST')
    def do_DELETE(self): self.handle_any('DELETE')

    def do_OPTIONS(self):
        if not self.origin_ok():
            self.send_response(403)
            self.send_header('Content-Length', '0')
            return self.end_headers()
        self.send_response(204)
        self.cors()
        self.send_header('Access-Control-Max-Age', '600')
        self.send_header('Content-Length', '0')
        self.end_headers()


def main():
    sys.stdout = sys.stderr = _Tee()
    log('Video Saver engine starting, Python', sys.version.split()[0], 'data in', DATA)
    SITE.seed_from(os.environ.get('VS_SEED') or str(HERE / 'seed'))              # packages shipped inside the app
    refresh_paths()
    try:                                                       # Python IDE app (workspace, run, pip)
        import vs_ide
        vs_ide.init(DATA, DOWNLOADS, log)
    except Exception:
        log('Python IDE module failed to start:\n' + traceback.format_exc())
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)    # up first so the app can connect while yt-dlp loads
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log('listening on 127.0.0.1:%d' % PORT)
    load_engine()
    log('engine:', engine)
    threading.Thread(target=auto_update_loop, daemon=True).start()
    while True:
        time.sleep(3600)


if __name__ == '__main__':
    main()
