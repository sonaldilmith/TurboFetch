'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { openStream } = require('../src/engine/net');
const { DownloadTask } = require('../src/engine/task');
const { DownloadManager } = require('../src/engine/manager');
const { resolveProxy, noProxyMatches, basicAuthHeader, parseProxyValue } = require('../src/engine/proxy');

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

function payload(size, seed = 3) {
  const buf = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `turbofetch-${name}-`));
}

/** Origin server with Range support and optional Basic auth. */
async function origin(body, options = {}) {
  const { ranges = true, auth = null, headers = {} } = options;
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (auth && req.headers.authorization !== `Basic ${Buffer.from(auth).toString('base64')}`) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="turbofetch"' });
      res.end('no');
      return;
    }
    const extra = { 'content-type': 'application/octet-stream', ...headers };
    const range = ranges ? req.headers.range : null;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m && m[1] ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
      const slice = body.subarray(start, end + 1);
      res.writeHead(206, {
        ...extra,
        'content-length': slice.length,
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'accept-ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { ...extra, 'content-length': body.length, 'accept-ranges': ranges ? 'bytes' : 'none' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    port: server.address().port,
    url: (p = '/file.bin') => `http://127.0.0.1:${server.address().port}${p}`,
    close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))),
  };
}

/**
 * A minimal forward proxy: absolute-form GET/POST forwarding plus CONNECT
 * tunnelling. Records what it saw so tests can assert the traffic went via it.
 */
async function forwardProxy() {
  const seen = [];
  const tunnels = new Set(); // CONNECT sockets are detached, so close() must kill them
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('bad request target');
      return;
    }
    seen.push({ kind: 'http', url: req.url, auth: req.headers['proxy-authorization'] || null });
    const upstream = http.request(
      target,
      { method: req.method, headers: { ...req.headers, host: target.host } },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end('upstream failed');
    });
    req.pipe(upstream);
  });

  server.on('connect', (req, clientSocket, head) => {
    tunnels.add(clientSocket);
    clientSocket.on('close', () => tunnels.delete(clientSocket));
    seen.push({ kind: 'connect', url: req.url, auth: req.headers['proxy-authorization'] || null });
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      for (const socket of tunnels) socket.destroy();
      return new Promise((r) => (server.closeAllConnections?.(), server.close(r)));
    },
  };
}

/** Self-signed certificate for the HTTPS-origin tests. Null when openssl is missing. */
function makeCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', key, '-out', cert, '-days', '1',
        '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    );
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* unit                                                                       */
/* -------------------------------------------------------------------------- */

test('resolveProxy prefers an explicit proxy and honours none/direct', () => {
  const target = 'http://example.com/a';
  assert.equal(resolveProxy(target, { proxy: 'http://p:8080', env: {} }).host, 'p:8080');
  assert.equal(resolveProxy(target, { proxy: 'p:8080', env: {} }).host, 'p:8080');
  assert.equal(resolveProxy(target, { proxy: 'none', env: { HTTP_PROXY: 'http://p:8080' } }), null);
  assert.equal(resolveProxy(target, { proxy: 'direct', env: { HTTP_PROXY: 'http://p:8080' } }), null);
});

test('resolveProxy reads the environment per scheme and bypasses loopback', () => {
  const env = {
    HTTP_PROXY: 'http://http-proxy:3128',
    HTTPS_PROXY: 'http://https-proxy:3129',
    ALL_PROXY: 'http://all-proxy:3130',
  };
  assert.equal(resolveProxy('http://example.com/x', { env }).host, 'http-proxy:3128');
  assert.equal(resolveProxy('https://example.com/x', { env }).host, 'https-proxy:3129');
  assert.equal(resolveProxy('https://example.com/x', { env: { ALL_PROXY: 'http://all:1' } }).host, 'all:1');
  assert.equal(resolveProxy('http://127.0.0.1:7801/x', { env }), null, 'loopback is never proxied in auto mode');
  assert.equal(resolveProxy('http://localhost/x', { env }), null);
});

test('NO_PROXY matches hosts, suffixes, ports and wildcards', () => {
  assert.equal(noProxyMatches('example.com', 443, 'example.com'), true);
  assert.equal(noProxyMatches('api.example.com', 443, 'example.com'), true);
  assert.equal(noProxyMatches('api.example.com', 443, '.example.com'), true);
  assert.equal(noProxyMatches('notexample.com', 443, 'example.com'), false);
  assert.equal(noProxyMatches('anything.test', 443, '*'), true);
  assert.equal(noProxyMatches('example.com', 8443, 'example.com:8443'), true);
  assert.equal(noProxyMatches('example.com', 443, 'example.com:8443'), false);
  assert.equal(noProxyMatches('example.com', 443, 'other.com, example.com'), true);
  assert.equal(noProxyMatches('example.com', 443, ''), false);

  const env = { HTTP_PROXY: 'http://p:8080', NO_PROXY: 'internal.example.com,api.test' };
  assert.equal(resolveProxy('http://internal.example.com/x', { env }), null);
  assert.equal(resolveProxy('http://example.com/x', { env }).host, 'p:8080');
});

test('proxy URLs with credentials produce Proxy-Authorization, SOCKS is rejected', () => {
  assert.equal(basicAuthHeader('alice:secret'), `Basic ${Buffer.from('alice:secret').toString('base64')}`);
  assert.equal(basicAuthHeader({ user: 'a', pass: '' }), `Basic ${Buffer.from('a:').toString('base64')}`);
  assert.throws(() => parseProxyValue('socks5://127.0.0.1:1080'), /SOCKS/i);
  assert.throws(() => parseProxyValue('http://bad host:1'), /Invalid proxy URL/);
});

/* -------------------------------------------------------------------------- */
/* integration                                                                */
/* -------------------------------------------------------------------------- */

test('downloads plain HTTP through a forward proxy', async (t) => {
  const body = payload(512 * 1024, 5);
  const src = await origin(body);
  const proxy = await forwardProxy();
  const dir = tmpDir('proxy-http');
  t.after(async () => {
    await proxy.close();
    await src.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: src.url('/via-proxy.bin'), dir, connections: 4, proxy: proxy.url });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(sha256File(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
  assert.ok(proxy.seen.length >= 2, 'the file travelled through the proxy');
  assert.ok(proxy.seen.every((s) => s.kind === 'http'));
  assert.match(proxy.seen[0].url, /^http:\/\/127\.0\.0\.1:\d+\/via-proxy\.bin$/);
});

test('proxies HTTPS with CONNECT and keeps segmented ranges working', async (t) => {
  const dir = tmpDir('proxy-tls');
  const cert = makeCert(dir);
  if (!cert) {
    t.skip('openssl is not available to mint a test certificate');
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }

  const body = payload(768 * 1024, 7);
  const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    res.on('error', () => {});
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
      const slice = body.subarray(start, end + 1);
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-length': slice.length,
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'accept-ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'content-length': body.length, 'accept-ranges': 'bytes' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tlsPort = server.address().port;

  const proxy = await forwardProxy();
  t.after(async () => {
    await proxy.close();
    await new Promise((r) => (server.closeAllConnections?.(), server.close(r)));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({
    url: `https://127.0.0.1:${tlsPort}/secure.bin`,
    dir,
    connections: 4,
    insecure: true, // the test certificate is self-signed
    proxy: proxy.url,
  });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(sha256File(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(task.segments.length, 4, 'ranges still work inside the tunnel');
  assert.ok(proxy.seen.length >= 1);
  assert.equal(proxy.seen[0].kind, 'connect');
  assert.match(proxy.seen[0].url, /^127\.0\.0\.1:\d+$/);
});

test('sends origin Basic auth only when asked', async (t) => {
  const body = payload(128 * 1024, 11);
  const src = await origin(body, { auth: 'alice:s3cret' });
  const dir = tmpDir('auth');
  t.after(async () => {
    await src.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const denied = new DownloadTask({ url: src.url('/private.bin'), dir, connections: 2 });
  await denied.start();
  assert.equal(denied.state, 'error');
  assert.match(denied.error, /401/);

  const allowedDir = tmpDir('auth-ok');
  t.after(() => fs.rmSync(allowedDir, { recursive: true, force: true }));
  const allowed = new DownloadTask({
    url: src.url('/private.bin'),
    dir: allowedDir,
    connections: 2,
    auth: 'alice:s3cret',
  });
  await allowed.start();

  assert.equal(allowed.state, 'completed', allowed.error || '');
  assert.equal(sha256File(allowed.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('proxy credentials are forwarded in Proxy-Authorization', async (t) => {
  const body = payload(64 * 1024, 13);
  const src = await origin(body);
  const proxy = await forwardProxy();
  const dir = tmpDir('proxy-auth');
  t.after(async () => {
    await proxy.close();
    await src.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const withCreds = proxy.url.replace('http://', 'http://bob:pw@');
  const res = await openStream(src.url('/x.bin'), { proxy: withCreds, env: {} });
  res.res.destroy();

  assert.equal(proxy.seen[0].auth, `Basic ${Buffer.from('bob:pw').toString('base64')}`);
});

test('a proxy that refuses CONNECT produces a clear error', async (t) => {
  const refusing = http.createServer();
  refusing.on('connect', (req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise((r) => refusing.listen(0, '127.0.0.1', r));
  const proxyUrl = `http://127.0.0.1:${refusing.address().port}`;
  t.after(() => new Promise((r) => (refusing.closeAllConnections?.(), refusing.close(r))));

  await assert.rejects(
    () => openStream('https://example.com/x', { proxy: proxyUrl, timeoutMs: 4000 }),
    /refused CONNECT.*403/,
  );
});

test('auto mode bypasses a dead proxy when NO_PROXY covers the host', async (t) => {
  const body = payload(64 * 1024, 17);
  const src = await origin(body);
  const dir = tmpDir('noproxy');
  t.after(async () => {
    await src.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 127.0.0.1 is loopback, so auto mode skips the bogus proxy either way;
  // use an explicit dead proxy for the negative case and prove the positive.
  const task = new DownloadTask({
    url: src.url('/bypass.bin'),
    dir,
    connections: 2,
    proxy: 'auto',
    env: { HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' },
  });
  await task.start();
  assert.equal(task.state, 'completed', task.error || '');

  const broken = new DownloadTask({
    url: src.url('/bypass.bin'),
    dir: tmpDir('noproxy-fail'),
    connections: 1,
    proxy: 'http://127.0.0.1:1',
    retries: 0,
  });
  await broken.start();
  assert.equal(broken.state, 'error');
});

test('proxy setting is normalised and survives a restart', async (t) => {
  const dataDir = tmpDir('proxy-settings');
  const out = tmpDir('proxy-settings-out');
  const manager = new DownloadManager({ dataDir, settings: { downloadDir: out } });
  await manager.init();
  t.after(async () => {
    await manager.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });

  assert.equal(manager.settings.proxy, 'auto');
  assert.equal(manager.updateSettings({ proxy: 'proxy.corp:8080' }).proxy, 'http://proxy.corp:8080/');
  assert.throws(() => manager.updateSettings({ proxy: 'socks5://x:1' }), /SOCKS/);
  manager.saveNow();

  const restarted = new DownloadManager({ dataDir, settings: { downloadDir: out } });
  await restarted.init();
  assert.equal(restarted.settings.proxy, 'http://proxy.corp:8080/', 'proxy survives a restart');
  await restarted.shutdown();
});
