"""
Python IDE backend for the embedded Python in WebLauncher (iOS).

iOS cannot start other programs, so scripts run INSIDE this process, on a worker thread, and pip is a small
installer written in Python. Everything is exposed through the same loopback HTTP server as Video Saver
(see vs_ios.py, which hands every /api/py/* request to handle()).

  files    workspace folder (Documents/Python, visible in the Files app): tree, read, write, rename, delete, zip
  run      exec a script (or a selection) with live stdout/stderr, input() support and a Stop button
  repl     a persistent interactive session
  pip      install / uninstall / list / show / freeze.  Pure-Python wheels only (py3-none-any):
           iOS cannot load compiled extensions that are downloaded at run time.
"""
import builtins, collections, ctypes, importlib, io, json, linecache, os, platform, queue, re, secrets, shlex
import shutil, sys, threading, time, traceback, types, urllib.parse, zipfile
from pathlib import Path

import vs_pkgs

WS = None          # workspace folder (Path)
SITE = None        # vs_pkgs.Site holding the packages installed with pip
DATA = None
_site_dirs = []
MAX_OUT = 1_500_000
MAX_READ = 3_000_000
SKIP_NAMES = {'__pycache__', '.DS_Store'}
_log = lambda *a: None


class IdeError(Exception):
    def __init__(self, msg, code=400):
        super().__init__(msg)
        self.code = code


# ------------------------------------------------------------------ setup
def init(data_dir, downloads_dir, log=None):
    global WS, SITE, DATA, _log
    DATA = Path(data_dir)
    WS = Path(os.environ.get('VS_WORKSPACE') or (Path(downloads_dir).parent / 'Python'))
    WS.mkdir(parents=True, exist_ok=True)
    SITE = vs_pkgs.Site(str(DATA / 'pysite'))
    if log:
        _log = log
    first = not any(WS.iterdir())
    if first:
        _seed_workspace()
    refresh_paths()
    _install_stdio()
    _log('python IDE ready, workspace', WS)


def _seed_workspace():
    (WS / 'hello.py').write_text(
        '# Welcome to Python on your iPhone.\n'
        '# Tap the Run button (top right) to run this file.\n'
        'import sys, platform\n\n'
        'name = input("What is your name? ")\n'
        'print(f"Hello, {name}!")\n'
        'print("Python", sys.version.split()[0], "on", platform.system())\n\n'
        'for i in range(1, 6):\n'
        '    print(i, "squared is", i * i)\n', 'utf-8')
    (WS / 'web_request.py').write_text(
        '# Needs the "requests" package. Open the Terminal tab and type:  pip install requests\n'
        'import requests\n\n'
        'r = requests.get("https://httpbin.org/get", timeout=15)\n'
        'print(r.status_code)\n'
        'print(r.json()["headers"]["User-Agent"])\n', 'utf-8')


def refresh_paths():
    """Make packages installed with pip importable (added AFTER the standard library, so they can never shadow it)."""
    global _site_dirs
    for d in _site_dirs:
        while d in sys.path:
            sys.path.remove(d)
    _site_dirs = SITE.dirs()
    for d in _site_dirs:
        sys.path.append(d)
    importlib.invalidate_caches()
    try:
        import certifi
        os.environ.setdefault('SSL_CERT_FILE', certifi.where())
        os.environ.setdefault('REQUESTS_CA_BUNDLE', certifi.where())
    except Exception:
        pass


def resolve(rel, must_exist=False):
    rel = urllib.parse.unquote(str(rel or '')).replace('\\', '/').strip('/')
    p = Path(os.path.realpath(os.path.join(str(WS), rel)))
    root = os.path.realpath(str(WS))
    if str(p) != root and not str(p).startswith(root + os.sep):
        raise IdeError('That path is outside the workspace')
    if must_exist and not p.exists():
        raise IdeError('No such file: ' + rel, 404)
    return p


def relpath(p):
    r = os.path.relpath(str(p), str(WS))
    return '' if r == '.' else r.replace(os.sep, '/')


# ------------------------------------------------------------------ runs (scripts, repl, pip) with streamed output
class Run:
    def __init__(self, kind, title):
        self.id = secrets.token_hex(4)
        self.kind, self.title = kind, title
        self.status = 'running'        # running | done | error | stopped
        self.exit = None
        self.waiting = False           # blocked in input()
        self.stopping = False
        self.abandoned = False
        self.chunks = []               # [seq, stream, text]  stream: out | err | in | info
        self.base = 0                  # chunks[i] has seq base+i+1
        self.size = 0
        self.lock = threading.Lock()
        self.stdin = queue.Queue()
        self.thread = None
        self.started = time.time()
        self.ended = None

    @property
    def seq(self):
        return self.base + len(self.chunks)

    def write(self, stream, text):
        if not text or self.abandoned:
            return
        text = str(text)
        with self.lock:
            self.chunks.append([self.base + len(self.chunks) + 1, stream, text])
            self.size += len(text)
            if self.size > MAX_OUT and len(self.chunks) > 2:
                cut = len(self.chunks) // 2
                self.size -= sum(len(c[2]) for c in self.chunks[:cut])
                del self.chunks[:cut]
                self.base += cut

    def since(self, n):
        with self.lock:
            dropped = n < self.base
            start = max(0, n - self.base)
            out, total = [], 0
            for c in self.chunks[start:]:
                out.append(c)
                total += len(c[2])
                if total > 250_000:
                    break
            nxt = out[-1][0] if out else max(n, self.base)
            return out, nxt, dropped

    def finish(self, status, code):
        if self.status != 'running':
            return
        self.status, self.exit, self.ended, self.waiting = status, code, time.time(), False

    def read_line(self):
        self.waiting = True
        try:
            item = self.stdin.get()
        finally:
            self.waiting = False
        if item is _STOP:
            raise KeyboardInterrupt()
        if item is _EOF:
            return ''
        return item

    def public(self, since=0):
        chunks, nxt, dropped = self.since(since)
        return {'id': self.id, 'kind': self.kind, 'title': self.title, 'status': self.status, 'exit': self.exit,
                'waiting': self.waiting, 'stopping': self.stopping, 'chunks': chunks, 'next': nxt, 'seq': self.seq, 'dropped': dropped,
                'started': self.started, 'ended': self.ended}


_STOP, _EOF = object(), object()
_runs = collections.OrderedDict()
_active = None                       # the run currently executing user code (one at a time)
_state_lock = threading.Lock()
_local = threading.local()


def _current_run():
    return getattr(_local, 'run', None) or (_active if _active and _active.status == 'running' else None)


class _Out(io.TextIOBase):
    """Replaces sys.stdout / sys.stderr: text printed while a script runs goes to that run."""

    def __init__(self, stream, fallback):
        self.stream, self.fallback = stream, fallback

    encoding = 'utf-8'
    errors = 'replace'

    @property
    def closed(self):
        return False

    def writable(self):
        return True

    def isatty(self):
        return False

    def write(self, s):
        r = _current_run()
        if r is not None:
            r.write(self.stream, s)
        elif self.fallback is not None:
            self.fallback.write(s)
        return len(s)

    def flush(self):
        pass


class _In(io.TextIOBase):
    """Replaces sys.stdin so input() waits for text typed in the app."""
    encoding = 'utf-8'
    errors = 'replace'

    @property
    def closed(self):
        return False

    def readable(self):
        return True

    def isatty(self):
        return False

    def readline(self, size=-1):
        r = _current_run()
        if r is None:
            return ''
        line = r.read_line()
        return line if line.endswith('\n') or line == '' else line + '\n'

    def read(self, size=-1):
        parts = []
        while True:
            line = self.readline()
            if not line:
                break
            parts.append(line)
        return ''.join(parts)

    def readlines(self, hint=-1):
        return list(iter(self.readline, ''))

    def __iter__(self):
        return self

    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line


def _install_stdio():
    if isinstance(sys.stdout, _Out):
        return
    sys.stdout = _Out('out', sys.stdout)
    sys.stderr = _Out('err', sys.stderr)
    sys.stdin = _In()


def _purge_user_modules():
    """Modules imported from the workspace are dropped before each run, so edited files are picked up."""
    root = str(WS) + os.sep
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, '__file__', None)
        if isinstance(f, str) and f.startswith(root):
            sys.modules.pop(name, None)


def _purge_under(folder):
    folder = str(folder) + os.sep
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, '__file__', None)
        if isinstance(f, str) and f.startswith(folder):
            sys.modules.pop(name, None)


def _print_exc(run, e):
    tb = e.__traceback__
    here = os.path.abspath(__file__)
    while tb is not None and os.path.abspath(tb.tb_frame.f_code.co_filename) == here:
        tb = tb.tb_next
    text = ''.join(traceback.format_exception(type(e), e, tb))
    run.write('err', text.replace(str(WS) + os.sep, ''))


def _start_exec(kind, title, runner):
    global _active
    with _state_lock:
        if _active is not None and _active.status == 'running':
            raise IdeError('Something is already running. Stop it first.', 409)
        run = Run(kind, title)
        _active = run
        _runs[run.id] = run
        while len(_runs) > 12:
            _runs.popitem(last=False)

    def main():
        _local.run = run
        try:
            runner(run)
        except BaseException as e:           # runner handles its own errors; this is the last resort
            _print_exc(run, e)
            run.finish('error', 1)
        finally:
            run.finish('done', 0)
            _local.run = None
    t = threading.Thread(target=main, name='py-run', daemon=True)
    run.thread = t
    old = None
    try:
        old = threading.stack_size()
        threading.stack_size(16 * 1024 * 1024)      # deep recursion in user code must not kill the app
    except Exception:
        old = None
    try:
        t.start()
    finally:
        if old is not None:
            try:
                threading.stack_size(old)
            except Exception:
                pass
    return run


def _exec_runner(source, filename, argv, cwd, ns_module=None, mode='exec'):
    def go(run):
        old_cwd, old_argv, old_main = os.getcwd(), sys.argv, sys.modules.get('__main__')
        added = []
        try:
            os.chdir(cwd)
            sys.argv = argv
            for p in (cwd, str(WS)):
                if p not in sys.path:
                    sys.path.insert(0, p)
                    added.append(p)
            if mode == 'exec':
                _purge_user_modules()
            mod = ns_module or types.ModuleType('__main__')
            mod.__file__ = filename if not filename.startswith('<') else None
            sys.modules['__main__'] = mod
            code = compile(source, filename, mode)
            exec(code, mod.__dict__)
            run.finish('done', 0)
        except SystemExit as e:
            c = e.code
            if c is None:
                run.finish('done', 0)
            elif isinstance(c, int):
                run.finish('done' if c == 0 else 'error', c)
            else:
                run.write('err', str(c) + '\n')
                run.finish('error', 1)
        except KeyboardInterrupt:
            run.write('err', '\nKeyboardInterrupt\n' if not run.stopping else '\n[stopped]\n')
            run.finish('stopped', 130)
        except BaseException as e:
            if mode == 'single' and isinstance(e, SyntaxError):
                run.write('err', ''.join(traceback.format_exception_only(type(e), e)))
            else:
                _print_exc(run, e)
            run.finish('error', 1)
        finally:
            if _active is run:
                try:
                    os.chdir(old_cwd)
                except Exception:
                    pass
                sys.argv = old_argv
                if old_main is not None:
                    sys.modules['__main__'] = old_main
                for p in added:
                    while p in sys.path:
                        sys.path.remove(p)
    return go


def start_script(path=None, code=None, args=None):
    args = [str(a) for a in (args or [])]
    if code is not None:
        source, filename, cwd, title = str(code), '<selection>', str(WS), 'selection'
        linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
        argv = ['<selection>'] + args
    else:
        p = resolve(path, must_exist=True)
        if not p.is_file():
            raise IdeError('Not a file: ' + str(path))
        try:
            source = p.read_text('utf-8')
        except UnicodeDecodeError:
            raise IdeError('That file is not a text file')
        filename, cwd, title = str(p), str(p.parent), relpath(p)
        argv = [filename] + args
        linecache.checkcache(filename)
    return _start_exec('run', title, _exec_runner(source, filename, argv, cwd))


_repl_mod = None


def repl_reset():
    global _repl_mod
    _repl_mod = types.ModuleType('__main__')
    _repl_mod.__dict__['__builtins__'] = builtins


def repl_run(code):
    import codeop
    if _repl_mod is None:
        repl_reset()
    text = str(code)
    try:
        if codeop.compile_command(text, '<console>', 'single') is None:       # exactly as typed: a block ends with an empty line
            return None                       # incomplete: the app keeps collecting lines
    except (SyntaxError, ValueError, OverflowError):
        pass                                   # reported when it runs
    if not text.endswith('\n'):
        text += '\n'
    linecache.cache['<console>'] = (len(text), None, text.splitlines(True), '<console>')
    return _start_exec('repl', '>>> ' + text.strip().splitlines()[0][:60], _exec_runner(text, '<console>', [''], str(WS), _repl_mod, 'single'))


def get_run(rid):
    r = _runs.get(rid)
    if not r:
        raise IdeError('No such run', 404)
    return r


def stop_run(run, force=False):
    if run.status != 'running':
        return
    run.stopping = True
    run.stdin.put(_STOP)
    t = run.thread
    if force:
        run.write('err', '\n[force stopped]\n')
        run.finish('stopped', 130)
        run.abandoned = True
        return
    if t is not None and t.is_alive() and t.ident:
        ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(t.ident), ctypes.py_object(KeyboardInterrupt))


# ------------------------------------------------------------------ versions and requirements (no 'packaging' on iOS)
_VER = re.compile(r'^\s*v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d*))?'
                  r'(?:(?:-(\d+))|(?:[-_.]?(post|rev|r)[-_.]?(\d*)))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?\s*$', re.I)
_NEG, _POS = float('-inf'), float('inf')


class Ver:
    def __init__(self, s):
        m = _VER.match(str(s))
        if not m:
            raise ValueError('bad version ' + str(s))
        epoch, rel, pre_l, pre_n, post_n1, post_l, post_n2, dev_l, dev_n, local = m.groups()
        self.text = str(s).strip()
        self.release = tuple(int(x) for x in rel.split('.'))
        self.epoch = int(epoch or 0)
        self.pre = None
        if pre_l:
            self.pre = ({'a': 0, 'alpha': 0, 'b': 1, 'beta': 1}.get(pre_l.lower(), 2), int(pre_n or 0))
        self.post = None
        if post_n1 is not None:
            self.post = int(post_n1)
        elif post_l:
            self.post = int(post_n2 or 0)
        self.dev = int(dev_n or 0) if dev_l else None
        self.local = local
        rel_t = list(self.release)
        while rel_t and rel_t[-1] == 0:
            rel_t.pop()
        pre = self.pre
        if pre is None and self.post is None and self.dev is not None:
            pre = (_NEG, 0)
        elif pre is None:
            pre = (_POS, 0)
        self.key = (self.epoch, tuple(rel_t), pre, self.post if self.post is not None else _NEG,
                    self.dev if self.dev is not None else _POS)

    @property
    def is_pre(self):
        return self.pre is not None or self.dev is not None

    def __repr__(self):
        return self.text


def try_ver(s):
    try:
        return Ver(s)
    except Exception:
        return None


def spec_ok(op, ref, cand):
    """Does version `cand` satisfy `op ref`?"""
    if op == '===':
        return str(cand) == ref
    c = try_ver(cand)
    if c is None:
        return False
    if ref.endswith('.*'):
        b = try_ver(ref[:-2])
        if b is None:
            return False
        hit = c.release[:len(b.release)] == b.release
        return hit if op == '==' else (not hit if op == '!=' else False)
    s = try_ver(ref)
    if s is None:
        return False
    ck, sk = c.key, s.key
    if op == '==':
        return ck == sk
    if op == '!=':
        return ck != sk
    if op == '>=':
        return ck >= sk
    if op == '<=':
        return ck <= sk
    if op == '>':
        if ck <= sk:
            return False
        return not (c.post is not None and s.post is None and ck[:3] == sk[:3])     # >1.0 must not match 1.0.post1
    if op == '<':
        if ck >= sk:
            return False
        return not (c.is_pre and not s.is_pre and ck[:2] == sk[:2])               # <1.0 must not match 1.0rc1
    if op == '~=':
        if len(s.release) < 2:
            return False
        return ck >= sk and c.release[:len(s.release) - 1] == s.release[:-1]
    return False


def parse_specs(text):
    out = []
    text = (text or '').strip().strip('()')
    if not text:
        return out
    for part in text.split(','):
        part = part.strip()
        if not part:
            continue
        m = re.match(r'^(===|==|!=|~=|<=|>=|<|>)\s*([^\s,]+)$', part)
        if not m:
            raise IdeError(f'Could not understand version "{part}"')
        out.append((m.group(1), m.group(2)))
    return out


def norm(name):
    return re.sub(r'[-_.]+', '-', name).lower()


class Req:
    def __init__(self, text):
        t = text.strip()
        if re.search(r'\s@\s|^(https?|git\+|file):', t):
            raise IdeError('Installing from a URL is not supported: ' + t)
        main, _, marker = t.partition(';')
        m = re.match(r'^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[([^\]]*)\])?\s*(.*)$', main.strip())
        if not m:
            raise IdeError('Could not understand requirement: ' + text)
        self.name = norm(m.group(1))
        self.label = m.group(1)
        self.extras = {norm(e) for e in (m.group(2) or '').split(',') if e.strip()}
        self.specs = parse_specs(m.group(3))
        self.marker = marker.strip()

    def __str__(self):
        return self.label + (','.join(o + v for o, v in self.specs) if self.specs else '')


def _env():
    v = sys.version_info
    full = f'{v.major}.{v.minor}.{v.micro}'
    return {'python_version': f'{v.major}.{v.minor}', 'python_full_version': full, 'implementation_version': full,
            'os_name': os.name, 'sys_platform': sys.platform, 'platform_system': platform.system() or 'Darwin',
            'platform_machine': platform.machine() or 'arm64', 'platform_release': platform.release(),
            'platform_version': platform.version(), 'platform_python_implementation': 'CPython',
            'implementation_name': 'cpython'}


def eval_marker(marker, extras):
    """PEP 508 environment markers, just enough for the Requires-Dist lines found on PyPI."""
    toks = re.findall(r'\(|\)|"[^"]*"|\'[^\']*\'|===|==|!=|~=|<=|>=|<|>|[A-Za-z_][A-Za-z0-9_.]*', marker)
    env, pos = _env(), [0]

    def peek():
        return toks[pos[0]] if pos[0] < len(toks) else None

    def take():
        pos[0] += 1
        return toks[pos[0] - 1]

    def value():
        t = take()
        if t[0] in '"\'':
            return ('lit', t[1:-1])
        return ('var', t)

    def compare(l, op, r):
        if l[0] == 'var' and l[1] == 'extra' or r[0] == 'var' and r[1] == 'extra':
            lit = r[1] if l[0] == 'var' and l[1] == 'extra' else l[1]
            hit = norm(lit) in extras
            return hit if op == '==' else (not hit if op == '!=' else False)
        lv = env.get(l[1], '') if l[0] == 'var' else l[1]
        rv = env.get(r[1], '') if r[0] == 'var' else r[1]
        if op in ('in', 'not in'):
            res = lv in rv
            return res if op == 'in' else not res
        if l[1] in ('python_version', 'python_full_version', 'implementation_version') or r[1] in ('python_version', 'python_full_version'):
            if try_ver(lv) is not None and (op in ('==', '!=') and rv.endswith('.*') or try_ver(rv) is not None):
                return spec_ok(op, rv, lv)
        return {'==': lv == rv, '!=': lv != rv, '<': lv < rv, '<=': lv <= rv, '>': lv > rv, '>=': lv >= rv, '~=': lv == rv, '===': lv == rv}.get(op, False)

    def atom():
        if peek() == '(':
            take()
            v = expr()
            if peek() == ')':
                take()
            return v
        l = value()
        op = take()
        if op == 'not':
            take()
            op = 'not in'
        r = value()
        return compare(l, op, r)

    def and_():
        v = atom()
        while peek() == 'and':
            take()
            v = atom() and v
        return v

    def expr():
        v = and_()
        while peek() == 'or':
            take()
            v = and_() or v
        return v
    try:
        return bool(expr())
    except Exception:
        return True


# ------------------------------------------------------------------ pip
NATIVE_GUI = {'pyside6', 'pyside6-essentials', 'pyside6-addons', 'shiboken6', 'pyside2', 'pyqt5', 'pyqt6', 'pyqt6-qt6', 'pyqt5-qt5'}


class PipError(IdeError):
    pass


def _get(url, timeout=60):
    return vs_pkgs._get(url, timeout)


def pure_wheel(f):
    fn = f.get('filename', '')
    if f.get('packagetype') != 'bdist_wheel' or not fn.endswith('none-any.whl') or f.get('yanked'):
        return False
    pytag = fn[:-4].split('-')[-3]
    return 'py3' in pytag or pytag.startswith('cp3')


def python_ok(requires):
    if not requires:
        return True
    v = sys.version_info
    me = f'{v.major}.{v.minor}.{v.micro}'
    try:
        return all(spec_ok(op, ref, me) for op, ref in parse_specs(requires))
    except Exception:
        return True


def human(n):
    n = float(n or 0)
    for u in ('B', 'kB', 'MB', 'GB'):
        if n < 1000 or u == 'GB':
            return f'{n:.0f} {u}' if u == 'B' else f'{n:.1f} {u}'
        n /= 1000


def wheel_metadata(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        name = next((n for n in z.namelist() if n.endswith('.dist-info/METADATA') and n.count('/') == 1), None)
        return z.read(name).decode('utf-8', 'replace') if name else ''


def requires_from_metadata(text):
    head = text.split('\n\n', 1)[0]
    return [m.group(1).strip() for m in re.finditer(r'^Requires-Dist:\s*(.+)$', head, re.M)]


def installed_metadata(name):
    v = SITE.versions().get(name)
    if not v:
        return ''
    folder = Path(SITE.root) / f'{name}-{v}'
    for d in folder.glob('*.dist-info'):
        f = d / 'METADATA'
        if f.is_file():
            return f.read_text('utf-8', 'replace')
    return ''


class Installer:
    def __init__(self, run, upgrade=False, pre=False, no_deps=False):
        self.run, self.upgrade, self.pre, self.no_deps = run, upgrade, pre, no_deps
        self.meta_cache = {}
        self.plan = collections.OrderedDict()      # name -> dict
        self.constraints = collections.defaultdict(list)
        self.queue = collections.deque()
        self.top = set()

    def say(self, text):
        self.run.write('out', text + '\n')

    def pypi(self, name):
        if name not in self.meta_cache:
            try:
                self.meta_cache[name] = json.loads(_get(f'https://pypi.org/pypi/{name}/json', 40))
            except Exception as e:
                if 'HTTP Error 404' in str(e):
                    raise PipError(f'ERROR: No matching distribution found for {name} (not on PyPI)')
                raise PipError(f'ERROR: Could not reach PyPI ({e}). Check your internet connection.')
        return self.meta_cache[name]

    def allowed(self, name, version):
        return all(spec_ok(op, ref, version) for op, ref in self.constraints[name])

    def pick(self, name):
        specs = self.constraints[name]
        meta = self.pypi(name)
        allow_pre = self.pre or any((try_ver(ref) is not None and try_ver(ref).is_pre) for _, ref in specs if not ref.endswith('.*'))
        cands, no_wheel = [], False
        for vs, files in meta.get('releases', {}).items():
            v = try_ver(vs)
            if v is None or not files:
                continue
            if v.is_pre and not allow_pre:
                continue
            if not all(spec_ok(op, ref, vs) for op, ref in specs):
                continue
            wheels = [f for f in files if pure_wheel(f) and python_ok(f.get('requires_python'))]
            if wheels:
                wheels.sort(key=lambda f: (0 if f['filename'].split('-')[-3] == 'py3' else 1))
                cands.append((v.key, vs, wheels[0]))
                continue
            # no pure wheel: an sdist can still work when the package has a pure-Python fallback (MarkupSafe, PyYAML, ...)
            sd = [f for f in files if f.get('packagetype') == 'sdist' and not f.get('yanked') and python_ok(f.get('requires_python'))
                  and f['filename'].endswith(('.tar.gz', '.zip'))]
            if sd:
                cands.append((v.key, vs, sd[0]))
            else:
                no_wheel = no_wheel or any(not f.get('yanked') for f in files)
        if not cands:
            if no_wheel:
                raise PipError(f'ERROR: {name} only ships compiled (binary) builds for this version range, which iOS cannot load. '
                               f'(pip on iPhone installs pure-Python packages only.)')
            raise PipError(f'ERROR: No matching distribution found for {name}' + (' (' + ','.join(o + r for o, r in specs) + ')' if specs else ''))
        cands.sort(key=lambda c: c[0], reverse=True)
        return cands[0][1], cands[0][2]

    def local_wheel(self, path):
        p = resolve(path, must_exist=True)
        m = re.match(r'^([A-Za-z0-9_.]+)-([^-]+)-.*\.whl$', p.name)
        if not m or not p.name.endswith('none-any.whl'):
            raise PipError('ERROR: only pure-Python wheels (…-none-any.whl) can be installed')
        name, version = norm(m.group(1)), m.group(2)
        data = p.read_bytes()
        self.say(f'Processing {relpath(p)}')
        self.plan[name] = {'version': version, 'data': data, 'requires': requires_from_metadata(wheel_metadata(data)),
                           'extras': set(), 'seen': set(), 'installed': False, 'file': p.name}
        self.top.add(name)
        self.expand(name)

    def expand(self, name):
        ent = self.plan[name]
        if self.no_deps:
            return
        for line in ent['requires']:
            try:
                r = Req(line)
            except IdeError:
                continue
            key = (line, frozenset(ent['extras']))
            if key in ent['seen']:
                continue
            if r.marker and not eval_marker(r.marker, ent['extras']):
                continue
            ent['seen'].add(key)
            self.queue.append(r)

    def add(self, req):
        name = req.name
        if name == 'pip':
            self.say('pip is built in; nothing to do for "pip".')
            return
        if name in NATIVE_GUI:
            raise PipError(f'ERROR: {name} is a compiled Qt/GUI toolkit and cannot be installed with pip on iPhone. '
                           'PySide6 for iOS (Qt 6.12+) is statically linked into the app binary at build time, '
                           'so it is not a downloadable package here.')
        self.constraints[name].extend(req.specs)
        cur = self.plan.get(name)
        if cur is not None and self.allowed(name, cur['version']):
            if req.extras - cur['extras']:
                cur['extras'] |= req.extras
                self.expand(name)
            return
        have = SITE.versions().get(name)
        is_top = name in self.top
        if cur is None and have and self.allowed(name, have) and not (self.upgrade and is_top):
            self.say(f'Requirement already satisfied: {req.label} ({have})')
            self.plan[name] = {'version': have, 'data': None, 'requires': requires_from_metadata(installed_metadata(name)),
                               'extras': set(req.extras), 'seen': set(), 'installed': True}
            self.expand(name)
            return
        if cur is not None:
            self.say(f'  Re-selecting {name}: {cur["version"]} does not fit all requirements')
        self.say(f'Collecting {req}')
        version, f = self.pick(name)
        self.say(f'  Downloading {f["filename"]} ({human(f.get("size"))})')
        try:
            data = _get(f['url'], 180)
        except Exception as e:
            raise PipError(f'ERROR: Download of {f["filename"]} failed: {e}')
        ent = {'version': version, 'data': data, 'extras': set(req.extras), 'seen': set(), 'installed': False, 'file': f['filename'], 'sdist': None}
        if f.get('packagetype') == 'sdist':
            files = read_sdist(data, f['filename'])
            pkginfo = files.get('PKG-INFO', b'').decode('utf-8', 'replace')
            ent['sdist'] = files
            ent['requires'] = requires_from_metadata(pkginfo)
            ent['pkginfo'] = pkginfo
            native = sum(1 for n in files if n.endswith(NATIVE_EXT))
            self.say('  No pure-Python wheel; using the source package without compiling it' + (f' ({native} native source files are ignored)' if native else ''))
            if not ent['requires'] and not self.no_deps:
                self.say('  (this old source package lists no dependencies; install any missing ones by hand)')
        else:
            ent['requires'] = requires_from_metadata(wheel_metadata(data))
        self.plan[name] = ent
        self.expand(name)

    def install(self, reqs, local=()):
        for r in reqs:
            self.top.add(r.name)
        for p in local:
            self.local_wheel(p)
        self.queue.extend(reqs)
        steps = 0
        while self.queue:
            steps += 1
            if steps > 600:
                raise PipError('ERROR: dependency tree is too large or loops')
            if self.run.stopping:
                raise KeyboardInterrupt()
            self.add(self.queue.popleft())
        todo = [(n, e) for n, e in self.plan.items() if not e['installed']]
        if not todo:
            self.say('Nothing new to install.')
            return
        self.say('Installing collected packages: ' + ', '.join(n for n, _ in todo))
        for n, e in todo:
            old = SITE.versions().get(n)
            if old:
                _purge_under(Path(SITE.root) / f'{n}-{old}')
            if e.get('sdist') is not None:
                dest = install_sdist(SITE, n, e['version'], e['sdist'], e.get('pkginfo', ''))
                e['sdist'] = None
            else:
                dest = SITE.install(n, e['version'], e['data'])
                _fix_data_dirs(dest)
            e['data'] = None
        refresh_paths()
        self.say('Successfully installed ' + ' '.join(f'{n}-{e["version"]}' for n, e in todo))
        for n, e in todo:
            if e.get('file', '').endswith(('.tar.gz', '.zip')):
                bad = smoke_import(Path(SITE.root) / f'{n}-{e["version"]}')
                if bad:
                    self.run.write('err', f'WARNING: {n} was installed from source without compiling, and importing "{bad[0]}" failed: {bad[1]}\n'
                                          f'         It probably needs compiled code, which iOS cannot run. Remove it with: pip uninstall {n}\n')


NATIVE_EXT = ('.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.pyx', '.pxd', '.rs', '.f', '.f90', '.so', '.pyd', '.o')
SKIP_DIRS = {'tests', 'test', 'testing', 'docs', 'doc', 'examples', 'example', 'benchmarks', 'bench', 'tools', 'scripts', 'build', 'ci',
             'dev', 'tasks', '.github', 'requirements', 'licenses', 'man', 'samples', 'demo', 'demos', 'contrib'}
SKIP_MODULES = {'setup.py', 'conftest.py', 'noxfile.py', 'tasks.py', 'fabfile.py', 'versioneer.py', 'tox.py', 'docs.py'}


def read_sdist(data, filename):
    """Source package -> {path without the top folder: bytes}. Big files are skipped; nothing is written to disk."""
    raw = {}
    if filename.endswith('.zip'):
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            for i in z.infolist():
                if not i.is_dir() and i.file_size < 4_000_000:
                    raw[i.filename] = z.read(i)
    else:
        import tarfile
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:*') as t:
            for m in t:
                if m.isfile() and m.size < 4_000_000:
                    f = t.extractfile(m)
                    raw[m.name] = f.read() if f else b''
    tops = {n.split('/')[0] for n in raw}
    prefix = (next(iter(tops)) + '/') if len(tops) == 1 else ''
    out = {}
    for n, b in raw.items():
        n = n[len(prefix):] if prefix and n.startswith(prefix) else n
        if n and not n.startswith('/') and '..' not in n.split('/'):
            out[n] = b
    return out


def sdist_files(files):
    """Which files of a source package belong in site-packages (pure-Python parts only). Returns {dest path: bytes}."""
    def collect(root):
        out = {}
        subs = {n[len(root):].split('/')[0] for n in files if n.startswith(root) and '/' in n[len(root):]}
        for d in subs:
            if d in SKIP_DIRS or d.endswith('.egg-info') or d.startswith('.'):
                continue
            if any(n.startswith(f'{root}{d}/') and n.endswith('.py') for n in files):
                for n, b in files.items():
                    if n.startswith(f'{root}{d}/') and not n.endswith(NATIVE_EXT) and not any(p in SKIP_DIRS for p in n[len(root):].split('/')[1:-1] if p in ('tests', 'test')):
                        out[n[len(root):]] = b
        for n, b in files.items():
            if n.startswith(root) and n.endswith('.py') and '/' not in n[len(root):] and n[len(root):] not in SKIP_MODULES:
                out[n[len(root):]] = b
        return out
    for root in ('src/', 'lib/', 'python/'):
        got = collect(root)
        if any(k.endswith('.py') for k in got):
            return got
    return collect('')


def install_sdist(site, name, version, files, pkginfo):
    picked = sdist_files(files)
    if not any(k.endswith('.py') for k in picked):
        raise PipError(f'ERROR: could not find any Python modules in the source package of {name}')
    dest = Path(site.root) / f'{name}-{version}'
    tmp = Path(str(dest) + '.part')
    shutil.rmtree(tmp, ignore_errors=True)
    for rel, b in picked.items():
        t = tmp / rel
        t.parent.mkdir(parents=True, exist_ok=True)
        t.write_bytes(b)
    di = tmp / f'{name.replace("-", "_")}-{version}.dist-info'
    di.mkdir(parents=True, exist_ok=True)
    (di / 'METADATA').write_text(pkginfo or f'Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n', 'utf-8')
    (di / 'INSTALLER').write_text('vs-sdist\n', 'utf-8')
    shutil.rmtree(dest, ignore_errors=True)
    os.replace(str(tmp), str(dest))
    v = site.versions()
    old = v.get(name)
    v[name] = version
    site._save(v)
    if old and old != version:
        shutil.rmtree(Path(site.root) / f'{name}-{old}', ignore_errors=True)
    return dest


def smoke_import(folder):
    """Import the top-level modules of a package installed from source; returns (module, error) when that fails."""
    folder = Path(folder)
    mods = sorted({p.name for p in folder.iterdir() if p.is_dir() and (p / '__init__.py').exists() and not p.name.endswith('.dist-info')}
                  | {p.stem for p in folder.iterdir() if p.suffix == '.py'})
    for m in mods[:3]:
        try:
            importlib.import_module(m)
        except BaseException as e:           # noqa: BLE001
            for k in [k for k in sys.modules if k == m or k.startswith(m + '.')]:
                sys.modules.pop(k, None)
            return m, f'{type(e).__name__}: {e}'
    return None


def _fix_data_dirs(dest):
    """Wheels may keep modules in <name>.data/purelib: move them next to the other files."""
    for d in Path(dest).glob('*.data'):
        for sub in ('purelib', 'platlib'):
            src = d / sub
            if src.is_dir():
                for item in src.iterdir():
                    target = Path(dest) / item.name
                    if not target.exists():
                        shutil.move(str(item), str(target))


def pip_uninstall(run, names):
    for raw in names:
        n = norm(raw)
        v = SITE.versions()
        if n not in v:
            run.write('err', f'WARNING: Skipping {raw} as it is not installed.\n')
            continue
        folder = Path(SITE.root) / f'{n}-{v[n]}'
        _purge_under(folder)
        shutil.rmtree(folder, ignore_errors=True)
        ver = v.pop(n)
        SITE._save(v)
        run.write('out', f'Successfully uninstalled {n}-{ver}\n')
    refresh_paths()


def _meta_field(text, field):
    m = re.search(r'^' + field + r':\s*(.*)$', text.split('\n\n', 1)[0], re.M)
    return m.group(1).strip() if m else ''


def pip_main(run, argv):
    try:
        if not argv:
            raise PipError('Usage: pip install <package> | uninstall <package> | list | show <package> | freeze')
        cmd, rest = argv[0], argv[1:]
        if cmd in ('--version', '-V', 'version'):
            run.write('out', f'pip (on-device installer) for Python {sys.version.split()[0]} - pure-Python wheels only\n')
        elif cmd in ('install', 'i'):
            upgrade = pre = no_deps = False
            reqs, local, files = [], [], []
            it = iter(rest)
            for a in it:
                if a in ('-U', '--upgrade'):
                    upgrade = True
                elif a == '--pre':
                    pre = True
                elif a == '--no-deps':
                    no_deps = True
                elif a in ('-r', '--requirement'):
                    files.append(next(it, ''))
                elif a.startswith('-'):
                    if a in ('-i', '--index-url', '--extra-index-url', '-t', '--target', '--proxy', '-c', '--constraint'):
                        next(it, None)
                    run.write('info', f'(ignored option {a})\n')
                elif a.endswith('.whl'):
                    local.append(a)
                else:
                    reqs.append(Req(a))
            for f in files:
                p = resolve(f, must_exist=True)
                for line in p.read_text('utf-8').splitlines():
                    line = line.split('#', 1)[0].strip()
                    if line and not line.startswith('-'):
                        reqs.append(Req(line))
            if not reqs and not local:
                raise PipError('ERROR: You must give at least one requirement to install')
            Installer(run, upgrade, pre, no_deps).install(reqs, local)
        elif cmd in ('uninstall', 'remove'):
            names = [a for a in rest if not a.startswith('-')]
            if not names:
                raise PipError('ERROR: You must give at least one requirement to uninstall')
            pip_uninstall(run, names)
        elif cmd in ('list', 'freeze'):
            v = SITE.versions()
            if not v:
                run.write('out', 'No packages installed yet. Try:  pip install requests\n')
            elif cmd == 'freeze':
                run.write('out', ''.join(f'{n}=={ver}\n' for n, ver in sorted(v.items())))
            else:
                w = max(len(n) for n in v) + 2
                run.write('out', 'Package'.ljust(w) + 'Version\n' + '-' * (w + 9) + '\n' + ''.join(n.ljust(w) + ver + '\n' for n, ver in sorted(v.items())))
        elif cmd in ('show', 'info'):
            for raw in [a for a in rest if not a.startswith('-')]:
                n = norm(raw)
                v = SITE.versions().get(n)
                if not v:
                    run.write('err', f'WARNING: Package(s) not found: {raw}\n')
                    continue
                t = installed_metadata(n)
                run.write('out', f'Name: {_meta_field(t, "Name") or n}\nVersion: {v}\nSummary: {_meta_field(t, "Summary")}\n'
                                 f'Home-page: {_meta_field(t, "Home-page")}\nLocation: {Path(SITE.root) / f"{n}-{v}"}\n'
                                 f'Requires: {", ".join(sorted({Req(r).label for r in requires_from_metadata(t) if "extra" not in r}))}\n')
        elif cmd == 'search':
            raise PipError('ERROR: pip search is not available. Look packages up on pypi.org')
        else:
            raise PipError(f'ERROR: unknown command "{cmd}". Try: install, uninstall, list, show, freeze')
        run.finish('done', 0)
    except IdeError as e:
        run.write('err', str(e) + '\n')
        run.finish('error', 1)
    except KeyboardInterrupt:
        run.write('err', '\n[stopped]\n')
        run.finish('stopped', 130)
    except Exception as e:
        run.write('err', 'ERROR: ' + ''.join(traceback.format_exception_only(type(e), e)))
        run.finish('error', 1)


def start_pip(argv):
    run = Run('pip', 'pip ' + ' '.join(argv)[:80])
    _runs[run.id] = run
    while len(_runs) > 12:
        _runs.popitem(last=False)

    def main():
        _local.run = run
        try:
            pip_main(run, argv)
        finally:
            run.finish('done', 0)
            _local.run = None
    t = threading.Thread(target=main, name='py-pip', daemon=True)
    run.thread = t
    t.start()
    return run


def packages():
    return [{'name': n, 'version': v} for n, v in sorted(SITE.versions().items())]


# ------------------------------------------------------------------ files
def tree():
    out, count = [], 0
    for dirpath, dirs, files in os.walk(str(WS)):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_NAMES)
        for d in dirs:
            p = Path(dirpath) / d
            out.append({'path': relpath(p), 'type': 'dir'})
        for f in sorted(files):
            if f in SKIP_NAMES:
                continue
            p = Path(dirpath) / f
            try:
                s = p.stat()
            except OSError:
                continue
            out.append({'path': relpath(p), 'type': 'file', 'size': s.st_size, 'mtime': s.st_mtime})
        count += len(files)
        if count > 6000:
            break
    return out


def read_file(rel):
    p = resolve(rel, must_exist=True)
    if not p.is_file():
        raise IdeError('Not a file')
    size = p.stat().st_size
    if size > MAX_READ:
        return {'path': relpath(p), 'binary': False, 'tooLarge': True, 'size': size}
    data = p.read_bytes()
    if b'\x00' in data[:8192]:
        return {'path': relpath(p), 'binary': True, 'size': size}
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        return {'path': relpath(p), 'binary': True, 'size': size}
    crlf = '\r\n' in text and text.count('\r\n') == text.count('\n')
    if crlf:
        text = text.replace('\r\n', '\n')
    return {'path': relpath(p), 'content': text, 'size': size, 'crlf': crlf, 'mtime': p.stat().st_mtime}


def write_file(b):
    p = resolve(b.get('path'))
    if p == Path(os.path.realpath(str(WS))):
        raise IdeError('Give the file a name')
    if b.get('create') and p.exists():
        raise IdeError('A file with that name already exists', 409)
    if p.is_dir():
        raise IdeError('That name is a folder')
    p.parent.mkdir(parents=True, exist_ok=True)
    if 'b64' in b:
        import base64
        data = base64.b64decode(b['b64'])
    else:
        text = str(b.get('content', ''))
        if b.get('crlf'):
            text = text.replace('\r\n', '\n').replace('\n', '\r\n')
        data = text.encode('utf-8')
    tmp = p.with_name('.' + p.name + '.tmp')
    tmp.write_bytes(data)
    os.replace(str(tmp), str(p))
    return {'ok': True, 'path': relpath(p), 'size': len(data), 'mtime': p.stat().st_mtime}


def delete_path(rel):
    p = resolve(rel, must_exist=True)
    if p == Path(os.path.realpath(str(WS))):
        raise IdeError('Cannot delete the workspace')
    shutil.rmtree(p) if p.is_dir() else p.unlink()
    return {'ok': True}


def rename_path(src, dst):
    a, b = resolve(src, must_exist=True), resolve(dst)
    if b.exists():
        raise IdeError('Something with that name already exists', 409)
    b.parent.mkdir(parents=True, exist_ok=True)
    os.rename(str(a), str(b))
    return {'ok': True, 'path': relpath(b)}


def copy_path(src, dst):
    a, b = resolve(src, must_exist=True), resolve(dst)
    if b.exists():
        raise IdeError('Something with that name already exists', 409)
    b.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(str(a), str(b)) if a.is_dir() else shutil.copy2(str(a), str(b))
    return {'ok': True, 'path': relpath(b)}


def unzip_into(rel, data):
    base = resolve(rel)
    base.mkdir(parents=True, exist_ok=True)
    n = 0
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for i in z.infolist():
            if i.is_dir() or '__MACOSX/' in i.filename:
                continue
            if i.filename.startswith(('/', '\\')) or '..' in i.filename.replace('\\', '/').split('/'):
                raise IdeError('That zip contains unsafe file paths')
            target = resolve(os.path.join(relpath(base), i.filename))       # refuses paths that leave the workspace
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(z.read(i))
            n += 1
    return {'ok': True, 'files': n}


def make_zip(rel):
    base = resolve(rel, must_exist=True)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        if base.is_file():
            z.write(str(base), base.name)
        else:
            for dirpath, dirs, files in os.walk(str(base)):
                dirs[:] = [d for d in dirs if d not in SKIP_NAMES]
                for f in files:
                    if f in SKIP_NAMES:
                        continue
                    full = Path(dirpath) / f
                    z.write(str(full), os.path.relpath(str(full), str(base)))
    return buf.getvalue(), (base.name if base != Path(os.path.realpath(str(WS))) else 'Python') + ('' if base.is_file() else '.zip')


# ------------------------------------------------------------------ http glue
def _body(h, limit=80_000_000):
    n = int(h.headers.get('Content-Length') or 0)
    if n > limit:
        raise IdeError('That is too large to upload', 413)
    if not n:
        return {}
    data = h.rfile.read(n)
    h._body_cache = data            # marks the body as read, so the engine does not swallow the next request
    try:
        return json.loads(data or b'{}')
    except ValueError:
        raise IdeError('Bad request body')


def status():
    a = _active
    return {'ok': True, 'python': sys.version.split()[0], 'platform': sys.platform, 'workspace': str(WS),
            'workspace_hint': ('Android/data/com.ahmadac.weblauncher/files > VideoSaver' if os.environ.get('VS_PLATFORM') == 'android'
                           else 'Files app > On My iPhone > WebLauncher > Python'),
            'packages': len(SITE.versions()), 'active': a.id if a and a.status == 'running' else None,
            'machine': platform.machine(), 'api': 1}


def _send_bytes(h, data, ctype, name=None):
    h.send_response(200)
    h.send_header('Content-Type', ctype)
    h.send_header('Content-Length', str(len(data)))
    h.send_header('Cache-Control', 'no-store')
    if name:
        h.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + urllib.parse.quote(name))
    h.cors()
    h.end_headers()
    h.wfile.write(data)


def handle(h, method, path):
    """Called by vs_ios.Handler for every /api/py/* request."""
    import mimetypes
    parts = urllib.parse.urlsplit(h.path)
    q = {k: v[0] for k, v in urllib.parse.parse_qs(parts.query).items()}
    try:
        if WS is None:
            raise IdeError('The Python IDE is not ready yet', 503)
        route = path[len('/api/py/'):]
        if method == 'GET':
            if route == 'status':
                return h.send_json(status())
            if route == 'tree':
                return h.send_json({'root': str(WS), 'items': tree()})
            if route == 'file':
                return h.send_json(read_file(q.get('path')))
            if route == 'packages':
                return h.send_json({'packages': packages()})
            if route == 'raw':
                p = resolve(q.get('path'), must_exist=True)
                if not p.is_file():
                    raise IdeError('Not a file')
                return _send_bytes(h, p.read_bytes(), mimetypes.guess_type(p.name)[0] or 'application/octet-stream', p.name if q.get('dl') else None)
            if route == 'zip':
                data, name = make_zip(q.get('path') or '')
                return _send_bytes(h, data, 'application/zip', name)
            m = re.match(r'^run/([0-9a-f]+)$', route)
            if m:
                return h.send_json(get_run(m.group(1)).public(int(q.get('since') or 0)))
            if route == 'runs':
                return h.send_json({'runs': [{'id': r.id, 'kind': r.kind, 'title': r.title, 'status': r.status} for r in _runs.values()]})
        elif method == 'POST':
            b = _body(h, 80_000_000 if route in ('file', 'unzip') else 1_000_000)
            if route == 'file':
                return h.send_json(write_file(b))
            if route == 'unzip':
                import base64
                return h.send_json(unzip_into(b.get('path') or '', base64.b64decode(b.get('b64', ''))))
            if route == 'mkdir':
                resolve(b.get('path')).mkdir(parents=True, exist_ok=True)
                return h.send_json({'ok': True})
            if route == 'delete':
                return h.send_json(delete_path(b.get('path')))
            if route == 'rename':
                return h.send_json(rename_path(b.get('from'), b.get('to')))
            if route == 'copy':
                return h.send_json(copy_path(b.get('from'), b.get('to')))
            if route == 'run':
                r = start_script(b.get('path'), b.get('code'), b.get('args'))
                return h.send_json({'id': r.id})
            if route == 'repl':
                r = repl_run(b.get('code', ''))
                return h.send_json({'incomplete': True} if r is None else {'id': r.id})
            if route == 'repl/reset':
                repl_reset()
                return h.send_json({'ok': True})
            if route == 'pip':
                argv = b.get('args')
                if argv is None:
                    argv = shlex.split(str(b.get('command', '')))
                    while argv and argv[0] in ('pip', 'pip3', 'python', 'python3', '-m'):
                        argv.pop(0)
                return h.send_json({'id': start_pip([str(a) for a in argv]).id})
            m = re.match(r'^run/([0-9a-f]+)/(stdin|stop)$', route)
            if m:
                run = get_run(m.group(1))
                if m.group(2) == 'stop':
                    stop_run(run, bool(b.get('force')))
                else:
                    if b.get('eof'):
                        run.stdin.put(_EOF)
                    else:
                        line = str(b.get('text', ''))
                        run.write('in', line + '\n')
                        run.stdin.put(line + '\n')
                return h.send_json({'ok': True})
        return h.send_json({'error': 'Not found'}, 404)
    except IdeError as e:
        return h.send_json({'error': str(e)}, e.code)
