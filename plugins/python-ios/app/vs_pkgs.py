"""
Package manager for the embedded Python: downloads pure-Python wheels from PyPI into a plain folder
and keeps them current. Uses only the standard library, so it runs on the iPhone and on the CI runner.

  python3 vs_pkgs.py seed <folder>      (CI: put the starting set of packages into the app bundle)
"""
import io, json, os, re, shutil, ssl, sys, urllib.request, zipfile

PACKAGES = ['yt-dlp', 'yt-dlp-ejs', 'yt-dlp-apple-webkit-jsi', 'certifi']   # yt-dlp-ejs is pinned by yt-dlp
if os.environ.get('VS_PLATFORM') == 'android':
    PACKAGES.remove('yt-dlp-apple-webkit-jsi')      # Apple only; Android uses the bundled QuickJS
UA = 'VideoSaver/1.0 (+WebLauncher)'


def _ctx():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


def _get(url, timeout=60):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout, context=_ctx()) as r:
        return r.read()


def norm(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def vkey(v):
    return tuple(int(x) if x.isdigit() else 0 for x in re.split(r'[.\-+]', str(v)))


def pypi(name):
    return json.loads(_get(f'https://pypi.org/pypi/{name}/json'))


def wheel_url(meta, version=None):
    files = (meta['releases'][version] if version else meta['urls'])
    for f in files:
        if f.get('packagetype') == 'bdist_wheel' and f['filename'].endswith('none-any.whl'):
            return f['url'], f['filename']
    raise RuntimeError('no pure-Python wheel found')


def _pin_from_text(text):
    m = re.search(r'^Requires-Dist:\s*yt-dlp-ejs\s*==\s*([\w.\-]+)', text, re.M)
    return m.group(1) if m else None


def pinned_ejs(wheel_bytes):
    """yt-dlp states which yt-dlp-ejs it needs, e.g. 'yt-dlp-ejs==0.3.2; extra == "default"'."""
    with zipfile.ZipFile(io.BytesIO(wheel_bytes)) as z:
        meta = next((n for n in z.namelist() if n.endswith('.dist-info/METADATA')), None)
        return _pin_from_text(z.read(meta).decode('utf-8', 'replace')) if meta else None


def pinned_ejs_installed(folder):
    try:
        for d in os.listdir(folder):
            if d.endswith('.dist-info') and os.path.exists(os.path.join(folder, d, 'METADATA')):
                with open(os.path.join(folder, d, 'METADATA'), encoding='utf-8', errors='replace') as f:
                    return _pin_from_text(f.read())
    except Exception:
        pass
    return None


class Site:
    """A folder holding one sub-folder per package: <root>/<name>-<version>/ and versions.json."""

    def __init__(self, root):
        self.root = root
        os.makedirs(root, exist_ok=True)
        self.file = os.path.join(root, 'versions.json')

    def versions(self):
        try:
            with open(self.file) as f:
                return json.load(f)
        except Exception:
            return {}

    def _save(self, v):
        tmp = self.file + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(v, f)
        os.replace(tmp, self.file)

    def dirs(self):
        return [os.path.join(self.root, f'{n}-{v}') for n, v in self.versions().items()
                if os.path.isdir(os.path.join(self.root, f'{n}-{v}'))]

    def install(self, name, version, data):
        name = norm(name)
        dest = os.path.join(self.root, f'{name}-{version}')
        tmp = dest + '.part'
        shutil.rmtree(tmp, ignore_errors=True)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            z.extractall(tmp)
        shutil.rmtree(dest, ignore_errors=True)
        os.replace(tmp, dest)
        v = self.versions()
        old = v.get(name)
        v[name] = version
        self._save(v)
        if old and old != version:
            shutil.rmtree(os.path.join(self.root, f'{name}-{old}'), ignore_errors=True)
        return dest

    def update(self, log=print, force=False):
        """Bring every package to its newest version. Returns the names that changed."""
        changed, have = [], self.versions()
        pin = None
        for pkg in PACKAGES:
            n = norm(pkg)
            try:
                meta = pypi(pkg)
                version = meta['info']['version']
                use_pin = False
                if n == 'yt-dlp-ejs' and pin:
                    version, use_pin = pin, True
                folder = os.path.join(self.root, f'{n}-{version}')
                if have.get(n) == version and not force and os.path.isdir(folder):
                    log(f'{pkg} is up to date ({version})')
                    if n == 'yt-dlp':
                        pin = pinned_ejs_installed(folder)
                    continue
                url, fn = wheel_url(meta, version if use_pin else None)
                log(f'{pkg}: {have.get(n, "not installed")} -> {version}')
                data = _get(url, 120)
                if n == 'yt-dlp':
                    pin = pinned_ejs(data)
                self.install(pkg, version, data)
                changed.append(n)
            except Exception as e:
                log(f'{pkg} failed: {e}')
        return changed

    def seed_from(self, other_root):
        """Copy packages from a bundled folder when they are newer than what is installed."""
        src = Site(other_root)
        mine = self.versions()
        for n, v in src.versions().items():
            if n not in mine or vkey(v) > vkey(mine[n]):
                s = os.path.join(src.root, f'{n}-{v}')
                if os.path.isdir(s):
                    d = os.path.join(self.root, f'{n}-{v}')
                    shutil.rmtree(d, ignore_errors=True)
                    shutil.copytree(s, d)
                    mine[n] = v
        self._save(mine)


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == 'seed':
        site = Site(sys.argv[2])
        site.update(force=True)
        print(site.versions())
    else:
        print(__doc__)
