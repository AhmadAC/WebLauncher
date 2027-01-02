// "Check for Updates". Each build workflow publishes its app as a GitHub release (iPhone: build-<number>,
// Android: android-<number>) and stores that number in version.json, so the app can tell when a newer one exists.
// iPhone: Update copies the IPA link and opens LiveContainer. Android: Update downloads the APK to install.
const REPO = 'AhmadAC/WebLauncher';
const android = () => window.Capacitor?.getPlatform?.() === 'android';
const ver = (build) => `1.0.${build}`; // same as the version the build workflow gives the app
const LIVECONTAINER = 'livecontainer://livecontainer-launch?bundle-name=ui';

function make(tag, text, style, parent) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  node.style.cssText = style;
  if (parent) parent.append(node);
  return node;
}
const BUTTON = 'width:100%; padding:12px 16px; border-radius:14px; background:rgba(48,209,88,0.15); border:1px solid rgba(48,209,88,0.4); color:#30D158; font-weight:600; font-size:0.75rem; cursor:pointer;';
const NOTE = 'font-size:0.72rem; line-height:1.45; color:rgba(255,255,255,0.75); white-space:pre-line;';

async function installed() {
  try {
    const v = await (await fetch('version.json', { cache: 'no-store' })).json();
    return { build: Number(v.build) || 0, sha: v.sha || '' };
  } catch (e) { return { build: 0, sha: '' }; }
}

async function github(path, missing) {
  let res;
  try { res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } }); }
  catch (e) { throw new Error('Could not reach GitHub. Check your connection.'); }
  if (res.status === 404) throw new Error(missing || 'Not found on GitHub.');
  if (res.status === 403 || res.status === 429) throw new Error('GitHub is limiting requests. Try again in an hour.');
  if (!res.ok) throw new Error('GitHub answered ' + res.status);
  return res.json();
}

async function latestRelease() {
  if (android()) {
    const list = await github('releases?per_page=30');
    for (const rel of list) {
      const n = Number((/^android-(\d+)$/.exec(rel.tag_name) || [])[1]);
      // 32-bit devices cannot run the Python engine, so they take the lite APK
      const info = await window.Capacitor.Plugins.ApkUpdater?.device?.().catch(() => null);
      const wanted = info && !info.arm64 ? 'WebLauncher-lite.apk' : 'WebLauncher.apk';
      const apk = (rel.assets || []).find(a => a.name === wanted);
      if (n && apk) return { build: n, sha: (String(rel.body || '').match(/[0-9a-f]{40}/) || [''])[0], url: apk.browser_download_url, size: apk.size };
    }
    throw new Error('No Android build has been published yet. (Wait for the GitHub build to finish. If it finished, check its warnings.)');
  }
  const rel = await github('releases/latest', 'No published build was found. Wait for the GitHub build to finish. (The repository must be public.)');
  const ipa = (rel.assets || []).find(a => /\.ipa$/i.test(a.name));
  const build = Number(String(rel.tag_name).replace(/^build-/, ''));
  if (!ipa || !build) throw new Error('The latest release has no IPA.');
  const sha = (String(rel.body || '').match(/[0-9a-f]{40}/) || [''])[0];
  return { build, sha, url: ipa.browser_download_url, size: ipa.size };
}

const latestRun = async () => (await github(`actions/workflows/${android() ? 'build-apk' : 'build-ipa'}.yml/runs?per_page=1`)).workflow_runs?.[0];
const title = (message) => String(message || '').split('\n')[0];
const when = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// The newest run of this platform's build workflow, whether or not it has finished.
function showRun(run, release, parent) {
  if (!run) return;
  const done = run.status === 'completed';
  const state = !done ? 'Still building' : run.conclusion === 'success' ? 'Succeeded' : 'Failed (' + run.conclusion + ')';
  const colour = !done ? '#FFD60A' : run.conclusion === 'success' ? '#30D158' : '#FF6961';
  make('div', `Latest ${android() ? 'Android' : 'iOS'} workflow: #${run.run_number} · ${state}`, NOTE + 'font-weight:700; color:' + colour, parent);
  make('div', `${run.display_title}\n${run.head_sha.slice(0, 7)} · ${when(run.created_at)}`, NOTE, parent);
  if (release && run.run_number > release.build) {
    make('div', done ? `This newer run has no download. Version ${ver(release.build)} below is the last good one and does not include it.`
      : `Wait for it to finish, then check again. Version ${ver(release.build)} below does not include it yet.`, NOTE + 'color:' + colour, parent);
  }
}

// What the downloadable build contains: everything since the installed build, or else its last commit.
async function showChanges(mine, release, parent) {
  if (!release.sha) return;
  const since = mine.sha && mine.sha !== release.sha && mine.build < release.build;
  let data = null;
  if (since) data = await github(`compare/${mine.sha}...${release.sha}`).catch(() => null);
  const commits = data ? data.commits.slice().reverse() : null;
  if (!data) data = await github(`commits/${release.sha}`);
  const files = data.files || [];
  make('div', commits ? `Changes since your version ${ver(mine.build)}` : `Last change in version ${ver(release.build)}`, NOTE + 'font-weight:700; color:white', parent);
  make('div', (commits ? commits.map(c => c.commit.message) : [data.commit.message]).slice(0, 10).map(m => '• ' + title(m)).join('\n'), NOTE, parent);
  make('div', `${files.length} file${files.length === 1 ? '' : 's'} changed`, NOTE, parent);
  const list = make('div', '', NOTE + 'max-height:150px; overflow-y:auto; overflow-wrap:anywhere; font-family:ui-monospace,monospace; font-size:0.66rem;', parent);
  list.textContent = files.map(f => `${f.filename}  +${f.additions} -${f.deletions}${f.status === 'modified' ? '' : ' (' + f.status + ')'}`).join('\n');
}

const BADGE_KEY = 'weblauncher_latest_build_v1';
const RECHECK_MS = 30 * 60 * 1000;

// A red dot on the backup button (and on Check for Updates) when a newer build is published.
// Silent: no connection or a GitHub limit just means no dot this time.
async function badge(check) {
  const mine = await installed();
  if (!mine.build) return;
  let cache = null;
  try { cache = JSON.parse(localStorage.getItem(BADGE_KEY) || 'null'); } catch (e) { /* check again */ }
  if (!cache || Date.now() - cache.at > RECHECK_MS) {
    try {
      cache = { at: Date.now(), build: (await latestRelease()).build };
      localStorage.setItem(BADGE_KEY, JSON.stringify(cache));
    } catch (e) { if (!cache) return; }
  }
  const newer = cache.build > mine.build;
  for (const node of [document.getElementById('btn-open-backup'), check]) node?.classList.toggle('has-update', newer);
}

function setup() {
  const cap = window.Capacitor;
  const anchor = document.getElementById('btn-export-all');
  if (!anchor || !cap || !cap.getPlatform || !['ios', 'android'].includes(cap.getPlatform())) return;

  const check = make('button', 'Check for Updates', BUTTON);
  const panel = make('div', '', 'display:none; flex-direction:column; gap:8px;');
  anchor.before(check, panel);
  check.type = 'button';
  badge(check).catch(() => {});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) badge(check).catch(() => {}); });

  check.onclick = async () => {
    check.disabled = true; check.textContent = 'Checking...';
    panel.style.display = 'flex'; panel.textContent = '';
    try {
      const [mine, found, run] = await Promise.all([installed(), latestRelease().catch(e => e), latestRun().catch(() => null)]);
      const latest = found instanceof Error ? null : found;
      showRun(run, latest, panel);
      if (!latest) throw found;
      const details = make('div', '', 'display:flex; flex-direction:column; gap:6px;', panel);
      const listing = showChanges(mine, latest, details).catch(e => { make('div', 'Could not list the changes: ' + e.message, NOTE, details); });
      if (mine.build >= latest.build) {
        make('div', `You're up to date (version ${ver(mine.build)}).`, NOTE, panel);
        await listing;
        return;
      }
      make('div', `Version ${ver(latest.build)} is available${mine.build ? ` (you have ${ver(mine.build)})` : ''} · ${(latest.size / 1048576).toFixed(0)} MB`, NOTE, panel);
      await listing;
      const update = make('button', 'Update', BUTTON, panel);
      update.type = 'button';
      const steps = make('div', '', NOTE, panel);
      const link = make('input', '', 'display:none; width:100%; padding:8px; border-radius:8px; background:#000; color:#fff; border:1px solid #444; font-size:0.7rem;', panel);
      link.readOnly = true; link.value = latest.url;
      update.onclick = async () => {
        const installer = android() && window.Capacitor.Plugins.ApkUpdater;
        if (installer) {
          update.disabled = true; steps.textContent = 'Downloading...';
          let listener;
          try {
            listener = await installer.addListener('progress', p => { if (p.percent >= 0) steps.textContent = `Downloading... ${p.percent}%`; });
            await installer.install({ url: latest.url });
            steps.textContent = 'Tap Update in the Android window. Your apps and data stay.';
          } catch (e) { steps.textContent = e.message; }
          listener?.remove();
          update.disabled = false;
          return;
        }
        if (android()) {
          steps.textContent = 'Your browser downloads the update. Open the download and tap Update.\nThe first time, allow installing from that browser. Your apps and data stay.';
          setTimeout(() => { window.location.href = latest.url; }, 1500);
          return;
        }
        let copied = false;
        try { await navigator.clipboard.writeText(latest.url); copied = true; } catch (e) { /* shown below */ }
        link.style.display = 'block';
        steps.textContent = `${copied ? 'Link copied.' : 'Copy the link below.'} In LiveContainer:\n1. Tap +, then Install from URL\n2. Paste and confirm\n3. Choose Replace, so your apps and data stay`;
        // give the message a moment to be read before LiveContainer takes over
        setTimeout(() => { window.location.href = LIVECONTAINER; }, 3500);
      };
    } catch (e) {
      make('div', e.message, NOTE + 'color:#FF6961;', panel);
    } finally {
      check.disabled = false; check.textContent = 'Check for Updates';
    }
  };
}
setup();
