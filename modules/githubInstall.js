// =========================================================================
// INSTALL FROM GITHUB: a repo, folder, release asset or zip link
// GitHub's zip downloads refuse web-page (CORS) requests, so on the phone they
// go through Capacitor's native HTTP.
// =========================================================================
const NAME = /^[A-Za-z0-9_.-]+$/;

// Returns { url, name, subdir, isHtml } or null.
export function parseLink(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  s = s.replace(/^git@github\.com:/i, 'https://github.com/');
  if (/^(www\.)?github\.com\//i.test(s)) s = 'https://' + s;
  if (!/^[a-z]+:\/\//i.test(s)) {
    const p = s.replace(/\/+$/, '').split('/');
    if (p.length !== 2 || !p.every(x => NAME.test(x))) return null;
    s = 'https://github.com/' + p.join('/');
  }
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  if (u.protocol !== 'https:') return null;
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const last = parts[parts.length - 1] || '';
  const stem = last.replace(/\.(zip|html?)$/i, '') || u.hostname;
  const isHtml = /\.html?$/i.test(last);

  if (u.hostname.replace(/^www\./, '') === 'github.com' && parts.length >= 2) {
    const [owner, rawRepo, kind, ...rest] = parts;
    const repo = rawRepo.replace(/\.git$/i, '');
    if ((kind === 'blob' || kind === 'raw') && rest.length >= 2) {
      return { url: `https://raw.githubusercontent.com/${owner}/${repo}/${rest.map(encodeURIComponent).join('/')}`, name: stem, subdir: '', isHtml };
    }
    if (kind === 'releases' || kind === 'archive') return { url: u.href, name: stem, subdir: '', isHtml };
    if (!kind || kind === 'tree') {
      const ref = kind === 'tree' ? rest.shift() : '';
      const subdir = kind === 'tree' ? rest.join('/') : '';
      return {
        url: `https://api.github.com/repos/${owner}/${repo}/zipball${ref ? '/' + encodeURIComponent(ref) : ''}`,
        name: subdir ? rest[rest.length - 1] : repo, subdir, isHtml: false
      };
    }
    return null;
  }
  return { url: u.href, name: stem, subdir: '', isHtml };
}

function b64Bytes(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function download(url) {
  const cap = window.Capacitor;
  const native = cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform();
  const http = native && cap.Plugins && cap.Plugins.CapacitorHttp;
  let status, bytes;
  if (http) {
    const res = await http.request({ url, method: 'GET', responseType: 'arraybuffer', connectTimeout: 20000, readTimeout: 120000 });
    status = res.status;
    if (status < 400) bytes = b64Bytes(res.data);
  } else {
    const res = await fetch(url);
    status = res.status;
    if (res.ok) bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (status === 404) throw new Error('Not found. Check the link; private repos are not supported.');
  if (status === 403 || status === 429) throw new Error('GitHub refused the request (rate limit). Try again later.');
  if (status >= 400) throw new Error('Download failed (' + status + ').');
  return bytes;
}

// ctx: { zip, askChoice, ingest, normalize, log }
export async function installFromLink(input, ctx) {
  const link = parseLink(input);
  if (!link) throw new Error('Enter owner/repo, a GitHub link, or a .zip link.');
  const bytes = await download(link.url);
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4B;
  ctx.log('GITHUB_INSTALL', `${link.url} (${(bytes.length / 1048576).toFixed(1)} MB)`);

  if (!isZip) {
    if (!link.isHtml) throw new Error('That link is not a zip or HTML file.');
    const html = new TextDecoder().decode(bytes);
    return ctx.ingest([{ name: link.name, files: { 'index.html': { content: html, isBinary: false, type: 'text/html' } } }], link.name);
  }

  let files = ctx.normalize(await ctx.zip.parseZipBuffer(bytes.buffer));
  if (link.subdir) {
    const prefix = link.subdir + '/';
    files = Object.fromEntries(Object.entries(files).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
    if (!Object.keys(files).length) throw new Error(`No folder "${link.subdir}" in that repo.`);
  }
  let name = link.name;

  // A repo that only holds zipped apps: let the user pick one.
  const keys = Object.keys(files);
  if (!keys.some(k => /\.html?$/i.test(k))) {
    const zips = keys.filter(k => /\.zip$/i.test(k)).slice(0, 12);
    if (!zips.length) throw new Error('No HTML page or app zip found there.');
    const pick = zips.length === 1 ? zips[0] : await ctx.askChoice({ title: 'Which app?', choices: zips.map(k => ({ label: k, value: k })) });
    if (!pick) return;
    files = ctx.normalize(await ctx.zip.parseZipBuffer(b64Bytes(files[pick].content).buffer));
    name = pick.split('/').pop().replace(/\.zip$/i, '');
  }
  return ctx.ingest([{ name, files }], name);
}
