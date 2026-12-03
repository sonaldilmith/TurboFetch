'use strict';

const path = require('node:path');

/** Sleep for `ms` milliseconds. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Make a string safe to use as a file name on Windows.
 * Strips path separators, reserved characters, control chars and the
 * trailing dots/spaces that Windows silently trims.
 */
function sanitizeFilename(name, fallback = 'download.bin') {
  let base = String(name == null ? '' : name);
  base = base.split(/[\\/]/).pop();
  base = base.normalize('NFC');
  // eslint-disable-next-line no-control-regex
  base = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_');
  base = base.replace(/\s+/g, ' ').trim();
  base = base.replace(/^\.+/, ''); // no leading dots (hidden / traversal)
  base = base.replace(/[. ]+$/, ''); // Windows trims these
  if (!base) base = fallback;
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  if (WINDOWS_RESERVED.test(stem)) base = `_${base}`;
  if (base.length > 180) {
    const keepExt = ext.length <= 16 ? ext : '';
    base = base.slice(0, 180 - keepExt.length) + keepExt;
  }
  return base;
}

/** Derive a file name from a URL path, decoding percent escapes. */
function filenameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const last = u.pathname.split('/').filter(Boolean).pop();
    if (!last) return null;
    const decoded = decodeURIComponent(last);
    return sanitizeFilename(decoded, null) || null;
  } catch {
    return null;
  }
}

/**
 * Parse the `filename` / `filename*` parameter out of a Content-Disposition
 * header, including RFC 5987 extended encoding.
 */
function parseContentDisposition(value) {
  if (!value) return null;
  const extended = /filename\*\s*=\s*([^;]+)/i.exec(value);
  if (extended) {
    let raw = extended[1].trim().replace(/^["']|["']$/g, '');
    const parts = raw.split("''");
    if (parts.length === 2) {
      try {
        return decodeURIComponent(parts[1]);
      } catch {
        raw = parts[1];
      }
    }
    if (raw) return raw;
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
  if (plain) {
    const raw = (plain[2] != null ? plain[2] : plain[1]).trim().replace(/^["']|["']$/g, '');
    if (raw) return raw;
  }
  return null;
}

/** Parse `bytes start-end/total` (total may be `*`). */
function parseContentRange(value) {
  if (!value) return null;
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(value);
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === '*' ? null : Number(m[3]),
  };
}

/**
 * Split a known file size into `count` contiguous segments.
 * Very small files collapse to a single segment to avoid overhead.
 */
function planSegments(size, count) {
  const wanted = Math.max(1, Math.floor(count) || 1);
  if (!Number.isFinite(size) || size <= 0) {
    return [{ start: 0, end: null, done: 0 }];
  }
  const MIN_CHUNK = 128 * 1024;
  let n = Math.min(wanted, Math.max(1, Math.floor(size / MIN_CHUNK)) || 1);
  if (size < MIN_CHUNK) n = 1;
  const base = Math.floor(size / n);
  const segments = [];
  for (let i = 0; i < n; i += 1) {
    const start = i * base;
    const end = i === n - 1 ? size - 1 : start + base - 1;
    segments.push({ start, end, done: 0 });
  }
  return segments;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[i]}`;
}

function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  return `${formatBytes(bytesPerSecond)}/s`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Pick a destination path that does not overwrite an existing file. */
function uniquePath(destPath, fs) {
  if (!fs.existsSync(destPath)) return destPath;
  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const stem = path.basename(destPath, ext);
  for (let i = 2; i < 10000; i += 1) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

/**
 * Turn repeated `-H "Name: value"` arguments into a header object. Malformed
 * entries are ignored rather than injected, so a stray quote cannot break a
 * request or smuggle a second header.
 */
function parseHeaders(input) {
  const list = Array.isArray(input) ? input : input ? [input] : [];
  const out = {};
  for (const raw of list) {
    if (!raw) continue;
    const text = String(raw);
    const idx = text.indexOf(':');
    if (idx <= 0) continue;
    const name = text.slice(0, idx).trim().toLowerCase();
    const value = text.slice(idx + 1).trim();
    if (!/^[a-z0-9!#$%&'*+^_`|~.-]+$/.test(name)) continue;
    if (!value || /[\r\n]/.test(value)) continue;
    out[name] = value;
  }
  return out;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Returns the response content-encoding when the origin compressed a body we
 * asked to be uncompressed. Segmented downloads cannot work with a compressed
 * stream: byte offsets and Content-Length would no longer describe the file.
 */
function unexpectedEncoding(headers = {}) {
  const enc = String(headers['content-encoding'] || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return null;
  return enc;
}

/**
 * Parse Retry-After (delta-seconds or HTTP-date) into milliseconds.
 * Used for 429/503 so we wait as long as the origin asked, within limits.
 */
function retryAfterMs(headers = {}, maxMs = 60000) {
  const raw = headers['retry-after'];
  if (!raw) return null;
  const value = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(value)) {
    return clamp(Math.round(Number(value) * 1000), 0, maxMs);
  }
  const at = Date.parse(value);
  if (Number.isFinite(at)) return clamp(at - Date.now(), 0, maxMs);
  return null;
}

/**
 * Turn a base64 digest header value into lowercase hex.
 * Azure sends `x-ms-blob-content-md5`, S3 sends `x-amz-checksum-*`,
 * GCS sends `x-goog-hash: md5=...`, RFC 9530 uses `sha-256=:...:`.
 */
function b64DigestToHex(value, bytes) {
  if (!value) return null;
  const cleaned = String(value).trim().replace(/^:+|:+$/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  const buf = Buffer.from(cleaned, 'base64');
  if (!buf.length || buf.length !== bytes) return null;
  return buf.toString('hex');
}

/**
 * Pick up any integrity digest the origin advertises so the engine can verify
 * the file itself after the transfer, without the user pasting anything.
 */
function parseChecksums(headers = {}) {
  const get = (name) => headers[name] || null;
  const out = { md5: null, sha256: null };

  out.md5 =
    b64DigestToHex(get('content-md5'), 16) ||
    b64DigestToHex(get('x-ms-blob-content-md5'), 16) ||
    b64DigestToHex(get('x-amz-checksum-md5'), 16);

  out.sha256 =
    b64DigestToHex(get('x-amz-checksum-sha256'), 32) || b64DigestToHex(get('x-ms-content-sha256'), 32);

  // x-goog-hash: crc32c=abc==,md5=abc==
  const goog = get('x-goog-hash');
  if (goog) {
    for (const part of String(goog).split(',')) {
      const [name, value] = part.split('=');
      if (!out.md5 && String(name).trim().toLowerCase() === 'md5') out.md5 = b64DigestToHex(value, 16);
    }
  }

  // content-digest / digest: sha-256=:base64: , md5=:base64:
  for (const name of ['content-digest', 'digest', 'repr-digest']) {
    const raw = get(name);
    if (!raw) continue;
    const m = /(sha-256|md5)\s*=\s*:?([A-Za-z0-9+/=]+):?/gi;
    let match = m.exec(String(raw));
    while (match) {
      const algo = match[1].toLowerCase();
      if (algo === 'md5' && !out.md5) out.md5 = b64DigestToHex(match[2], 16);
      if (algo === 'sha-256' && !out.sha256) out.sha256 = b64DigestToHex(match[2], 32);
      match = m.exec(String(raw));
    }
  }

  if (out.sha256) out.md5 = out.md5 || null; // prefer sha256 when both exist
  return out;
}

module.exports = {
  sleep,
  sanitizeFilename,
  filenameFromUrl,
  parseContentDisposition,
  parseContentRange,
  planSegments,
  parseChecksums,
  b64DigestToHex,
  parseHeaders,
  unexpectedEncoding,
  retryAfterMs,
  formatBytes,
  formatSpeed,
  formatEta,
  uniquePath,
  clamp,
};
