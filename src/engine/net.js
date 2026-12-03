'use strict';

const http = require('node:http');
const https = require('node:https');

const DEFAULT_UA =
  'TurboFetch/1.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function transportFor(url) {
  return url.protocol === 'https:' ? https : http;
}

/**
 * Open an HTTP(S) request and resolve once response headers are available.
 *
 * Redirects are followed transparently (max `maxRedirects`). The caller gets
 * the live response stream, the final URL after redirects and the status code.
 * Pass an AbortSignal via `signal` to cancel; the request is destroyed and the
 * promise / stream rejects with an AbortError.
 */
function openStream(rawUrl, opts = {}) {
  const {
    headers = {},
    start = null,
    end = null,
    method = 'GET',
    insecure = false,
    timeoutMs = 30000,
    maxRedirects = 8,
    signal = null,
    userAgent = DEFAULT_UA,
    ifRange = null,
  } = opts;

  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return reject(new Error(`Invalid URL: ${rawUrl}`));
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return reject(new Error(`Unsupported protocol: ${url.protocol}`));
    }

    const requestHeaders = {
      'user-agent': userAgent,
      accept: '*/*',
      'accept-encoding': 'identity',
      ...lowerKeys(headers),
    };
    if (start != null || end != null) {
      requestHeaders.range = `bytes=${start != null ? start : ''}-${end != null ? end : ''}`;
      // Only continue if the origin still has the exact entity we started on.
      if (ifRange) requestHeaders['if-range'] = ifRange;
    }

    let settled = false;
    const transport = transportFor(url);
    const req = transport.request(
      url,
      {
        method,
        headers: requestHeaders,
        rejectUnauthorized: !insecure,
        signal: signal || undefined,
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;

        if (status >= 300 && status < 400 && location) {
          res.resume(); // drain, keep the socket reusable
          if (maxRedirects <= 0) {
            settled = true;
            return reject(new Error('Too many redirects'));
          }
          const next = new URL(location, url).toString();
          return openStream(next, { ...opts, maxRedirects: maxRedirects - 1 }).then(
            (value) => {
              settled = true;
              resolve(value);
            },
            (err) => {
              settled = true;
              reject(err);
            },
          );
        }

        settled = true;
        resolve({ req, res, status, headers: res.headers, finalUrl: url.toString() });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Connection timed out'));
    });
    req.on('error', (err) => {
      if (settled && err.name === 'AbortError') return;
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v != null) out[k.toLowerCase()] = v;
  }
  return out;
}

module.exports = { openStream, DEFAULT_UA };
