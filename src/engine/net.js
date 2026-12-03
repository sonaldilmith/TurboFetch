'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const { resolveProxy, proxyAuthHeader, basicAuthHeader } = require('./proxy');

const DEFAULT_UA =
  'TurboFetch/1.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function transportFor(url) {
  return url.protocol === 'https:' ? https : http;
}

/**
 * Open an HTTP(S) request and resolve once response headers are available.
 *
 * Resolves with `{ req, status, headers, finalUrl }`. Redirects are followed
 * transparently (max `maxRedirects`) and the proxy decision is re-made for
 * every hop, so a redirect off a NO_PROXY domain goes through the proxy again.
 *
 * - `proxy`: 'auto' (environment), 'none', or an explicit proxy URL.
 * - `auth`:  'user:pass' / {user, pass} sent as origin Basic credentials.
 * - `insecure`: accept invalid TLS certificates (self-signed intranet hosts).
 * - `signal`: AbortSignal; the request is destroyed and the promise rejects.
 */
async function openStream(rawUrl, opts = {}) {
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
    proxy = 'auto',
    env = process.env,
    auth = null,
  } = opts;

  let current = String(rawUrl);
  for (let hop = 0; ; hop += 1) {
    let url;
    try {
      url = new URL(current);
    } catch {
      throw new Error(`Invalid URL: ${current}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Unsupported protocol: ${url.protocol}`);
    }

    const requestHeaders = {
      'user-agent': userAgent,
      accept: '*/*',
      'accept-encoding': 'identity',
      ...lowerKeys(headers),
    };
    if (auth) requestHeaders.authorization = basicAuthHeader(auth);
    if (start != null || end != null) {
      requestHeaders.range = `bytes=${start != null ? start : ''}-${end != null ? end : ''}`;
      // Only continue if the origin still has the exact entity we started on.
      if (ifRange) requestHeaders['if-range'] = ifRange;
    }

    const proxyUrl = resolveProxy(url, { proxy, env });
    const result = await once(url, proxyUrl, requestHeaders, {
      method,
      insecure,
      timeoutMs,
      signal,
    });

    if (result.redirect) {
      if (hop >= maxRedirects) throw new Error('Too many redirects');
      current = result.redirect;
      continue;
    }
    return result;
  }
  // eslint-disable-next-line no-unreachable
  throw new Error('unreachable');
}

/** One request/response exchange, without redirect following. */
function once(url, proxyUrl, requestHeaders, options) {
  const { method, insecure, timeoutMs, signal } = options;
  const isHttps = url.protocol === 'https:';

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const handleResponse = (req) => (res) => {
      const status = res.statusCode || 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.resume(); // drain, keep the socket reusable
        settle(resolve, { redirect: new URL(location, url).toString() });
        return;
      }
      settle(resolve, { req, res, status, headers: res.headers, finalUrl: url.toString() });
    };

    const build = async () => {
      if (!proxyUrl) {
        return transportFor(url).request(url, {
          method,
          headers: requestHeaders,
          rejectUnauthorized: !insecure,
          signal: signal || undefined,
        });
      }

      if (!isHttps) {
        // Plain HTTP through an HTTP proxy: absolute-form request line.
        if (proxyUrl.protocol !== 'http:') {
          throw new Error('https:// proxies can only tunnel HTTPS targets; use an http:// proxy');
        }
        const proxyAuth = proxyAuthHeader(proxyUrl);
        const proxyHeaders = { ...requestHeaders, host: url.host };
        if (proxyAuth) proxyHeaders['proxy-authorization'] = proxyAuth;
        return http.request({
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port) || 80,
          method,
          path: url.href,
          headers: proxyHeaders,
          signal: signal || undefined,
        });
      }

      // HTTPS through a proxy: CONNECT, then TLS over the tunnel.
      const socket = await connectTunnel(proxyUrl, url, { signal, timeoutMs });
      return https.request(url, {
        method,
        headers: requestHeaders,
        signal: signal || undefined,
        createConnection: () =>
          tls.connect({
            socket,
            servername: url.hostname,
            rejectUnauthorized: !insecure,
          }),
      });
    };

    build()
      .then((req) => {
        req.on('response', handleResponse(req));
        req.setTimeout(timeoutMs, () => {
          req.destroy(new Error('Connection timed out'));
        });
        req.on('error', (err) => {
          if (settled && err.name === 'AbortError') return;
          settle(reject, err);
        });
        req.end();
      })
      .catch((err) => settle(reject, err));
  });
}

/**
 * Ask the proxy for a tunnel (HTTP CONNECT) to `target` and hand back the raw
 * socket once the proxy says 200. Answers other than 200 are surfaced with the
 * proxy's status so a bad proxy or missing auth is obvious.
 */
function connectTunnel(proxyUrl, target, { signal = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const host = proxyUrl.hostname;
    const port = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
    const targetHost = target.hostname;
    const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);

    if (proxyUrl.protocol === 'https:') {
      return reject(new Error('TLS to the proxy itself is not supported yet; use an http:// proxy URL'));
    }

    const socket = net.connect({ host, port });
    let done = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      socket.removeListener('data', onData);
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    const timer = setTimeout(() => fail(new Error('Proxy CONNECT timed out')), timeoutMs);
    if (signal) {
      if (signal.aborted) return fail(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    socket.once('error', (err) => fail(err));
    socket.once('connect', () => {
      const auth = proxyAuthHeader(proxyUrl);
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: keep-alive',
      ];
      if (auth) lines.push(`Proxy-Authorization: ${auth}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });

    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 64 * 1024) return fail(new Error('Proxy CONNECT response too large'));
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return undefined;
      socket.removeListener('data', onData);
      cleanup();
      if (done) return undefined;
      done = true;

      const head = buffer.subarray(0, end).toString('latin1');
      const rest = buffer.subarray(end + 4);
      const status = Number((/^HTTP\/\d\.\d\s+(\d{3})/.exec(head) || [])[1] || 0);
      if (status !== 200) {
        socket.destroy();
        return reject(new Error(`Proxy refused CONNECT for ${targetHost}:${targetPort} with HTTP ${status}`));
      }
      if (rest.length) socket.unshift(rest);
      socket.removeListener('error', fail);
      return resolve(socket);
    };
    socket.on('data', onData);
    return undefined;
  });
}

function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v != null) out[k.toLowerCase()] = v;
  }
  return out;
}

module.exports = { openStream, connectTunnel, DEFAULT_UA };
