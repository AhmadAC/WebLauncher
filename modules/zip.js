// =========================================================================
// INGESTION ENGINE: MULTI-FILE, FOLDER & OFFLINE ZIP PARSER
// =========================================================================
export function getMimeType(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  const types = {
    'html': 'text/html',
    'htm': 'text/html',
    'css': 'text/css',
    'js': 'application/javascript',
    'mjs': 'application/javascript',
    'json': 'application/json',
    'svg': 'image/svg+xml',
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'wav': 'audio/wav',
    'mp3': 'audio/mpeg',
    'ogg': 'audio/ogg',
    'txt': 'text/plain',
    'md': 'text/markdown',
    'ico': 'image/x-icon',
    'wasm': 'application/wasm'
  };
  return types[ext] || 'application/octet-stream';
}

export function isTextFile(mime) {
  return mime.startsWith('text/') || 
         mime === 'application/javascript' || 
         mime === 'application/json' || 
         mime === 'image/svg+xml';
}

export function normalizeFileTree(files) {
  const keys = Object.keys(files);
  if (keys.length === 0) return files;
  const parts = keys.map(k => k.split('/'));
  if (parts.every(p => p.length > 1 && p[0] === parts[0][0])) {
    const rootDir = parts[0][0] + '/';
    const normalized = {};
    for (const k of keys) {
      normalized[k.slice(rootDir.length)] = files[k];
    }
    return normalized;
  }
  return files;
}

export async function readFileContent(file) {
  return new Promise((resolve) => {
    const mime = getMimeType(file.name);
    const reader = new FileReader();

    if (isTextFile(mime)) {
      reader.onload = (e) => resolve({ content: e.target.result, isBinary: false, type: mime });
      reader.readAsText(file);
    } else {
      reader.onload = (e) => {
        const bytes = new Uint8Array(e.target.result);
        let binaryStr = '';
        const len = bytes.byteLength;
        const chunkSize = 8192;
        for (let i = 0; i < len; i += chunkSize) {
          const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
          binaryStr += String.fromCharCode.apply(null, chunk);
        }
        resolve({ content: btoa(binaryStr), isBinary: true, type: mime });
      };
      reader.readAsArrayBuffer(file);
    }
  });
}

// -------------------------------------------------------------------------
// Binary helpers
// -------------------------------------------------------------------------
export function base64ToBytes(b64) {
  const bin = atob(b64 || '');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes) {
  let binaryStr = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binaryStr += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return btoa(binaryStr);
}

function fileToBytes(fileObj) {
  if (!fileObj) return new Uint8Array(0);
  if (fileObj.isBinary) return base64ToBytes(fileObj.content);
  return new TextEncoder().encode(typeof fileObj.content === 'string' ? fileObj.content : '');
}

// -------------------------------------------------------------------------
// ZIP READER (native DecompressionStream('deflate-raw'), fully offline)
// readZipEntries -> { 'path/in/zip': Uint8Array }
// -------------------------------------------------------------------------
export async function readZipEntries(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const out = {};

  let eocdOffset = -1;
  for (let i = arrayBuffer.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new Error("End of Central Directory not found in ZIP.");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  let cur = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(cur, true) !== 0x02014b50) break;

    const method = view.getUint16(cur + 10, true);
    const compressedSize = view.getUint32(cur + 20, true);
    const uncompressedSize = view.getUint32(cur + 24, true);
    const fnLen = view.getUint16(cur + 28, true);
    const extraLen = view.getUint16(cur + 30, true);
    const commentLen = view.getUint16(cur + 32, true);
    const localOffset = view.getUint32(cur + 42, true);

    const filenameBytes = new Uint8Array(arrayBuffer, cur + 46, fnLen);
    const filename = new TextDecoder().decode(filenameBytes);

    cur += 46 + fnLen + extraLen + commentLen;

    if (filename.endsWith('/') || filename.includes('__MACOSX/') || filename.endsWith('.DS_Store')) {
      continue;
    }

    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localFnLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localFnLen + localExtraLen;

    if (method === 0) {
      out[filename] = new Uint8Array(arrayBuffer, dataOffset, uncompressedSize);
    } else if (method === 8) {
      const compressed = new Uint8Array(arrayBuffer, dataOffset, compressedSize);
      if (typeof DecompressionStream === 'undefined') {
        throw new Error("DecompressionStream is unsupported on this device.");
      }
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(compressed).catch(() => {});
      writer.close().catch(() => {});
      out[filename] = new Uint8Array(await new Response(ds.readable).arrayBuffer());
    }
    // other compression methods are skipped
  }

  return out;
}

// Pure Offline ZIP Parser -> launcher file objects { content, type, isBinary }
export async function parseZipBuffer(arrayBuffer) {
  const raw = await readZipEntries(arrayBuffer);
  const files = {};
  for (const [filename, bytes] of Object.entries(raw)) {
    const mime = getMimeType(filename);
    if (isTextFile(mime)) {
      files[filename] = { content: new TextDecoder().decode(bytes), type: mime, isBinary: false };
    } else {
      files[filename] = { content: bytesToBase64(bytes), type: mime, isBinary: true };
    }
  }
  return files;
}

// -------------------------------------------------------------------------
// ZIP WRITER (used by Export + Backup)
// buildZip([{ name, data: Uint8Array }]) -> Blob (application/zip)
// Compresses with CompressionStream('deflate-raw') when available, otherwise stores.
// -------------------------------------------------------------------------
let _crcTable = null;
function crc32(bytes) {
  if (!_crcTable) {
    _crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      _crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = _crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

const ALREADY_COMPRESSED = /\.(zip|png|jpe?g|gif|webp|mp3|ogg|m4a|mp4|mov|webm|woff2?|gz|br|7z|rar|pdf)$/i;

export function safeZipPath(name) {
  const parts = String(name || '').replace(/\\/g, '/').split('/').filter(seg => seg && seg !== '.' && seg !== '..');
  return parts.join('/');
}

export async function buildZip(entries, options = {}) {
  const compress = options.compress !== false && typeof CompressionStream !== 'undefined';
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = (((Math.max(now.getFullYear(), 1980) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate());

  for (const entry of entries) {
    const name = safeZipPath(entry.name);
    if (!name) continue;
    const nameBytes = enc.encode(name);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data || 0);
    const crc = crc32(data);

    let method = 0;
    let body = data;
    if (compress && data.length > 64 && !ALREADY_COMPRESSED.test(name) && entry.compress !== false) {
      try {
        const packed = await deflateRaw(data);
        if (packed.length < data.length) { method = 8; body = packed; }
      } catch (_) { /* fall back to stored */ }
    }
    if (body.length > 0xFFFFFFFE || offset > 0xFFFFFFFE) throw new Error('ZIP too large (over 4 GB).');

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);          // UTF-8 file names
    local.setUint16(8, method, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, nameBytes, body);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, method, true);
    cd.setUint16(12, dosTime, true);
    cd.setUint16(14, dosDate, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, body.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd.buffer, nameBytes);

    offset += 30 + nameBytes.length + body.length;
  }

  const count = central.length / 2;
  if (count > 0xFFFF) throw new Error('Too many files for ZIP.');
  const cdSize = central.reduce((n, p) => n + (p.byteLength !== undefined ? p.byteLength : p.length), 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, count, true);
  end.setUint16(10, count, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// -------------------------------------------------------------------------
// APP PACKAGING
// -------------------------------------------------------------------------
export function isMultiFileApp(app) {
  return !!(app && app.files && Object.keys(app.files).length > 1);
}

// Every file of an app, with its original paths, as a ZIP (re-importable as-is).
export async function buildAppZip(app) {
  const entries = [];
  const seen = new Set();
  for (const [path, fileObj] of Object.entries(app.files || {})) {
    const name = safeZipPath(path);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push({ name, data: fileToBytes(fileObj) });
  }
  return buildZip(entries);
}

export function safeFileBase(name, fallback = 'app') {
  return String(name || '').replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase() || fallback;
}
