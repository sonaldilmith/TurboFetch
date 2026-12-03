'use strict';

/**
 * Proxy resolution for the download engine.
 *
 * Rules, in order:
 *   1. An explicit proxy string (`--proxy http://user:pass@host:port`) always wins.
 *   2. `--proxy none` / `direct` forces a direct connection.
 *   3. Otherwise `auto` reads the usual environment variables, honouring
 *      NO_PROXY for the target host and bypassing loopback targets.
 *
 * Only HTTP(S) proxies are supported (HTTPS targets are tunnelled with CONNECT).
 * SOCKS proxies are reported clearly instead of failing somewhere deep.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function parseProxyValue(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^(none|direct|off|no|false)$/i.test(trimmed)) return { direct: true };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`Invalid proxy URL: ${value}`);
  }
  const protocol = url.protocol.replace(':', '').toLowerCase();
  if (protocol === 'socks' || protocol === 'socks4' || protocol === 'socks5' || protocol === 'socks5h') {
    throw new Error(`SOCKS proxies are not supported (got ${url.protocol}); use an http:// proxy`);
  }
  if (protocol !== 'http' && protocol !== 'https') {
    throw new Error(`Unsupported proxy scheme: ${url.protocol}`);
  }
  return { url };
}

/** Does `host`/`port` match any entry of a NO_PROXY style list? */
function noProxyMatches(host, port, noProxy) {
  if (!noProxy) return false;
  const hostname = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) return false;
  for (const rawEntry of String(noProxy).split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;

    let entryHost = entry;
    let entryPort = null;
    const portMatch = /^(.*):(\d+)$/.exec(entry);
    if (portMatch) {
      entryHost = portMatch[1];
      entryPort = Number(portMatch[2]);
    }
    if (entryPort != null && entryPort !== Number(port)) continue;
    entryHost = entryHost.replace(/^\[|\]$/g, '').replace(/^\*?\./, '.');

    if (entryHost.startsWith('.')) {
      if (hostname === entryHost.slice(1) || hostname.endsWith(entryHost)) return true;
      continue;
    }
    if (hostname === entryHost || hostname.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

function envValue(env, names) {
  for (const name of names) {
    const value = env[name];
    if (value) return value;
  }
  return null;
}

/**
 * Pick the proxy for one request.
 * @returns {URL|null} proxy URL, or null for a direct connection.
 */
function resolveProxy(targetUrl, options = {}) {
  const { proxy = 'auto', env = process.env } = options;
  const target = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  const isHttps = target.protocol === 'https:';
  const port = Number(target.port) || (isHttps ? 443 : 80);
  const noProxy = envValue(env, ['NO_PROXY', 'no_proxy']);

  const mode = proxy == null ? 'auto' : String(proxy).trim();
  const wantsAuto = mode === '' || /^(auto|env|environment)$/i.test(mode);

  if (!wantsAuto) {
    const chosen = parseProxyValue(mode);
    if (!chosen || chosen.direct) return null;
    return chosen.url;
  }

  // `auto`: environment, unless excluded.
  const raw = isHttps
    ? envValue(env, ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'])
    : envValue(env, ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']);
  if (!raw) return null;
  if (LOOPBACK.has(target.hostname.toLowerCase())) return null; // never wrap localhost by default
  if (noProxyMatches(target.hostname, port, noProxy)) return null;
  const parsed = parseProxyValue(raw);
  return parsed && parsed.url ? parsed.url : null;
}

/** Normalise a user-supplied proxy setting for the settings file. */
function normalizeProxySetting(value) {
  const mode = value == null ? 'auto' : String(value).trim();
  if (!mode || /^(auto|env|environment)$/i.test(mode)) return 'auto';
  if (/^(none|direct|off|no|false)$/i.test(mode)) return 'none';
  const parsed = parseProxyValue(mode);
  return parsed.url.toString();
}

function basicAuthHeader(credentials) {
  if (!credentials) return null;
  let user = credentials;
  let pass = '';
  if (typeof credentials === 'object') {
    user = credentials.user || '';
    pass = credentials.pass || '';
  } else {
    const text = String(credentials);
    const idx = text.indexOf(':');
    if (idx === -1) {
      user = decodeURIComponent(text);
    } else {
      user = decodeURIComponent(text.slice(0, idx));
      pass = decodeURIComponent(text.slice(idx + 1));
    }
  }
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl || !proxyUrl.username) return null;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

/** Proxy URL without credentials, for logs and the UI. */
function describeProxy(proxyUrl) {
  if (!proxyUrl) return 'direct';
  return `${proxyUrl.protocol}//${proxyUrl.host}`;
}

module.exports = {
  resolveProxy,
  parseProxyValue,
  normalizeProxySetting,
  noProxyMatches,
  basicAuthHeader,
  proxyAuthHeader,
  describeProxy,
};
