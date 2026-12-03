'use strict';

const { openStream } = require('./net');
const { sleep } = require('./util');
const {
  parseContentDisposition,
  parseContentRange,
  parseChecksums,
  filenameFromUrl,
  sanitizeFilename,
  unexpectedEncoding,
  retryAfterMs,
} = require('./util');

/**
 * Inspect a remote resource before downloading it.
 *
 * Strategy: issue a one-byte ranged GET (`bytes=0-0`). A 206 answer tells us
 * the exact size, that byte ranges work (so the file can be split across
 * connections and resumed), and gives us the headers we need. If the server
 * ignores Range and returns 200 we fall back to Content-Length only.
 */
async function probe(rawUrl, opts = {}) {
  const { timeoutMs = 30000, signal = null, headers = {} } = opts;
  const info = {
    url: rawUrl,
    finalUrl: rawUrl,
    size: null,
    ranges: false,
    filename: null,
    contentType: null,
    etag: null,
    lastModified: null,
    md5: null,
    sha256: null,
  };

  let res;
  let status;
  let finalUrl;
  // A flaky first connection should not fail the whole download: retry once.
  for (let attempt = 0; ; attempt += 1) {
    try {
      const opened = await openStream(rawUrl, { ...opts, start: 0, end: 0, timeoutMs, signal });
      res = opened.res;
      status = opened.status;
      finalUrl = opened.finalUrl;
      break;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (attempt >= 1) throw new Error(`Could not reach the server: ${err.message}`);
      await sleep(400);
    }
  }

  const h = res.headers || {};
  info.finalUrl = finalUrl;
  info.contentType = h['content-type'] || null;
  info.etag = h.etag || null;
  info.lastModified = h['last-modified'] || null;

  const encoding = unexpectedEncoding(h);
  if (encoding) {
    res.destroy();
    throw new Error(
      `The origin compressed the response (content-encoding: ${encoding}). ` +
        'TurboFetch needs an uncompressed stream for segmented, resumable downloads.',
    );
  }

  const range = parseContentRange(h['content-range']);
  const dispositionName = parseContentDisposition(h['content-disposition']);
  const digests = parseChecksums(h);
  info.md5 = digests.md5;
  info.sha256 = digests.sha256;
  info.filename = sanitizeFilename(
    dispositionName || filenameFromUrl(finalUrl) || 'download.bin',
    'download.bin',
  );

  if (status === 206 && range) {
    info.ranges = true;
    info.size = range.total;
  } else if (status === 200) {
    // Range was ignored: single connection, poll until EOF.
    info.ranges = false;
    const len = Number(h['content-length']);
    info.size = Number.isFinite(len) ? len : null;
  } else if (status === 416) {
    info.ranges = true;
    info.size = 0;
  } else if (status === 429 || status === 503) {
    res.destroy();
    const wait = retryAfterMs(h);
    throw new Error(
      `Server is busy (HTTP ${status})` + (wait != null ? `, asked to retry in ${Math.round(wait / 1000)}s` : ''),
    );
  } else if (status >= 400) {
    res.destroy();
    throw new Error(`Server responded with HTTP ${status}${status === 403 || status === 401 ? ' (access denied)' : ''}`);
  } else {
    res.destroy();
    throw new Error(`Unexpected HTTP status ${status}`);
  }

  // Discard the probe body (at most one byte, or the whole stream if the
  // server ignored Range — destroying it stops further transfer).
  res.on('error', () => {});
  res.destroy();

  return info;
}

module.exports = { probe };
