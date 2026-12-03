'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { DownloadTask } = require('../src/engine/task');
const { DownloadManager } = require('../src/engine/manager');
const { probe } = require('../src/engine/probe');
const { TokenBucket } = require('../src/engine/tokenbucket');

/* -------------------------------------------------------------------------- */
/* test servers                                                               */
/* -------------------------------------------------------------------------- */

function payload(size, seed = 7) {
  const buf = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}

/**
 * Serve `body` over HTTP.
 *   ranges: honour Range requests (206) or ignore them (200, full body)
 *   delayMs: pause between chunks to simulate a slow link
 *   headers: extra response headers
 */
async function serve(body, options = {}) {
  const { ranges = true, delayMs = 0, headers = {}, chunkSize = 16 * 1024, noLength = false, onRequest, respond } = options;

  const server = http.createServer(async (req, res) => {
    res.on('error', () => {}); // clients hang up on purpose in these tests
    if (onRequest) onRequest(req);
    if (respond && respond(req, res, { body })) return; // custom answer (e.g. 429)
    const extra = { ...headers };
    const range = ranges ? req.headers.range : null;

    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] !== '' ? Number(m[1]) : 0;
      let end = m && m[2] !== '' ? Number(m[2]) : body.length - 1;
      start = Math.max(0, Math.min(start, body.length - 1));
      end = Math.max(start, Math.min(end, body.length - 1));

      res.writeHead(206, {
        ...extra,
        'content-type': 'application/octet-stream',
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'accept-ranges': 'bytes',
      });
      await writeChunks(res, body.subarray(start, end + 1), chunkSize, delayMs);
      return;
    }

    const headOnly = req.method === 'HEAD';
    const status = 200;
    const h = { ...extra, 'content-type': 'application/octet-stream', 'accept-ranges': ranges ? 'bytes' : 'none' };
    if (!noLength) h['content-length'] = body.length;
    res.writeHead(status, h);
    if (headOnly) return res.end();
    if (noLength) {
      // chunked transfer, unknown size
      for (let i = 0; i < body.length; i += chunkSize) {
        res.write(body.subarray(i, i + chunkSize));
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      }
      return res.end();
    }
    await writeChunks(res, body, chunkSize, delayMs);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: (p = '/file.bin') => `http://127.0.0.1:${port}${p}`,
    close: () => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
    port,
  };
}

async function writeChunks(res, buf, chunkSize, delayMs) {
  for (let i = 0; i < buf.length; i += chunkSize) {
    if (res.destroyed || res.writableEnded) return;
    res.write(buf.subarray(i, i + chunkSize));
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
  res.end();
}

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `turbofetch-${name}-`));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/* -------------------------------------------------------------------------- */
/* tests                                                                      */
/* -------------------------------------------------------------------------- */

test('probe detects size, range support and filename', async (t) => {
  const body = payload(200 * 1024);
  const srv = await serve(body, {
    headers: { 'content-disposition': 'attachment; filename="Cool Setup 1.2.exe"' },
  });
  t.after(() => srv.close());

  const info = await probe(srv.url('/downloads/ignored'));
  assert.equal(info.size, body.length);
  assert.equal(info.ranges, true);
  assert.equal(info.filename, 'Cool Setup 1.2.exe');
});

test('probe reports no-range servers and still finds the size', async (t) => {
  const body = payload(64 * 1024);
  const srv = await serve(body, { ranges: false });
  t.after(() => srv.close());

  const info = await probe(srv.url('/plain.bin'));
  assert.equal(info.ranges, false);
  assert.equal(info.size, body.length);
  assert.equal(info.filename, 'plain.bin');
});

test('probe surfaces HTTP errors', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  t.after(() => new Promise((r) => server.close(r)));

  await assert.rejects(() => probe(`http://127.0.0.1:${port}/missing`), /HTTP 404/);
});

test('downloads a multi-megabyte file over several connections', async (t) => {
  const body = payload(3 * 1024 * 1024 + 123);
  const srv = await serve(body);
  const dir = tmpDir('multi');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/big.bin'), dir, connections: 6 });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(task.segments.length, 6);
  assert.equal(fs.statSync(task.dest).size, body.length);
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(fs.existsSync(`${task.dest}.tfpart`), false, 'part file is renamed away');
  assert.equal(fs.existsSync(`${task.dest}.tfmeta`), false, 'checkpoint is cleaned up');
});

test('downloads from a server without range support (single stream)', async (t) => {
  const body = payload(300 * 1024, 11);
  const srv = await serve(body, { ranges: false, delayMs: 1 });
  const dir = tmpDir('norange');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/stream.bin'), dir, connections: 8 });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(task.segments.length, 1, 'falls back to one connection');
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('downloads from a chunked response with unknown size', async (t) => {
  const body = payload(180 * 1024, 3);
  const srv = await serve(body, { noLength: true, delayMs: 1 });
  const dir = tmpDir('chunked');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/chunked.bin'), dir });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('pause keeps partial data and resume finishes the file', async (t) => {
  const body = payload(1024 * 1024, 5);
  const srv = await serve(body, { delayMs: 15, chunkSize: 4 * 1024 });
  const dir = tmpDir('pause');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/resume.bin'), dir, connections: 4 });
  const first = task.start();
  await new Promise((r) => setTimeout(r, 320));
  task.pause();
  await first;

  assert.equal(task.state, 'paused');
  const partial = fs.existsSync(task.partPath) ? fs.statSync(task.partPath).size : 0;
  assert.ok(partial > 0, 'some bytes are on disk');
  assert.ok(task.written < body.length, 'download was interrupted early');
  assert.equal(fs.existsSync(task.dest), false, 'no half-written destination file');
  assert.ok(fs.existsSync(task.metaPath), 'checkpoint written for resume');

  const progressAtPause = task.written;
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.ok(task.written >= progressAtPause);
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('a checkpoint file lets a brand new task resume', async (t) => {
  const body = payload(768 * 1024, 9);
  const srv = await serve(body, { delayMs: 15, chunkSize: 4 * 1024 });
  const dir = tmpDir('restart');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const url = srv.url('/weather.bin');
  const first = new DownloadTask({ url, dir, connections: 4 });
  const run = first.start();
  await new Promise((r) => setTimeout(r, 260));
  first.pause();
  await run;
  const before = first.written;
  assert.ok(before > 0 && before < body.length);

  // Simulate an app restart: a fresh object, same URL and download folder.
  const second = new DownloadTask({ url, dir, connections: 4 });
  await second.start();

  assert.equal(second.state, 'completed', second.error || '');
  assert.equal(sha256(second.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('errors out cleanly on a 404 instead of leaving junk', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const dir = tmpDir('404');
  t.after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: `http://127.0.0.1:${port}/gone.bin`, dir });
  await task.start();

  assert.equal(task.state, 'error');
  assert.match(task.error, /404/);
});

test('speed limit throttles the transfer', async (t) => {
  const body = payload(400 * 1024, 21);
  const srv = await serve(body);
  const dir = tmpDir('limit');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({
    url: srv.url('/limited.bin'),
    dir,
    connections: 4,
    bucket: new TokenBucket(200 * 1024),
  });

  const started = Date.now();
  await task.start();
  const elapsed = (Date.now() - started) / 1000;

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
  assert.ok(elapsed > 1.0, `expected throttling, took ${elapsed}s`);
});

test('a dropped connection is retried instead of failing the download', async (t) => {
  const body = payload(512 * 1024, 31);
  let cuts = 0;
  const server = http.createServer((req, res) => {
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const start = Number(m[1]);
    const end = Number(m[2]);
    const slice = body.subarray(start, end + 1);
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-length': slice.length,
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'accept-ranges': 'bytes',
    });
    if (cuts < 2) {
      // Send a partial segment then kill the socket to force a retry.
      cuts += 1;
      res.write(slice.subarray(0, Math.floor(slice.length / 3)));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.end(slice);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const dir = tmpDir('retry');
  t.after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: `http://127.0.0.1:${port}/flaky.bin`, dir, connections: 2, retries: 4 });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
  assert.ok(cuts > 0, 'the test really did drop connections');
});

test('pausing while the probe is still running does not start the transfer', async (t) => {
  const body = payload(256 * 1024, 41);
  const srv = await serve(body, { delayMs: 5, chunkSize: 8 * 1024 });
  const dir = tmpDir('pause-probe');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/probe-pause.bin'), dir, connections: 2 });
  const run = task.start();
  task.pause(); // state is still 'probing' here
  await run;

  assert.equal(task.state, 'paused');
  assert.equal(fs.existsSync(task.dest), false);

  await task.start();
  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

/* -------------------------------------------------------------------------- */
/* queue safety, range loss and integrity                                     */
/* -------------------------------------------------------------------------- */

function waitFor(fn, timeoutMs = 20000, intervalMs = 50) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = async () => {
      let ok = false;
      try {
        ok = await fn();
      } catch {
        ok = false;
      }
      if (ok) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test('the same link added twice at once gets two separate files', async (t) => {
  const body = payload(400 * 1024, 51);
  const srv = await serve(body, { delayMs: 4 });
  const dataDir = tmpDir('data-dup');
  const out = tmpDir('dup');

  const manager = new DownloadManager({
    dataDir,
    settings: { downloadDir: out, connections: 4, maxActive: 4 },
  });
  await manager.init();
  t.after(async () => {
    await manager.shutdown();
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });

  const url = srv.url('/dup.bin');
  const a = manager.add(url);
  const b = manager.add(url);

  const finished = await waitFor(() => [a, b].every((x) => x.state === 'completed' || x.state === 'error'));
  assert.ok(finished, 'both downloads finish');

  assert.notEqual(a.dest, b.dest, 'each task gets its own destination');
  assert.equal(a.state, 'completed', a.error || '');
  assert.equal(b.state, 'completed', b.error || '');

  const expect = crypto.createHash('sha256').update(body).digest('hex');
  assert.equal(sha256(a.dest), expect);
  assert.equal(sha256(b.dest), expect, 'the second copy is not a mix of both streams');
});

test('falls back to a single stream when the origin drops range support', async (t) => {
  const body = payload(320 * 1024, 61);
  let rangeRequests = 0;

  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      rangeRequests += 1;
      if (rangeRequests <= 2) {
        // Promise a range, deliver a fragment, then hang up.
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = body.subarray(start, end + 1);
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': slice.length,
          'content-range': `bytes ${start}-${end}/${body.length}`,
          'accept-ranges': 'bytes',
          'etag': '"v1"',
        });
        res.write(slice.subarray(0, Math.max(1, Math.floor(slice.length / 4))));
        setTimeout(() => res.destroy(), 15);
        return;
      }
      // From now on the origin claims the body is not rangeable at all.
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': body.length,
      'etag': '"v1"',
    });
    res.end(body);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const dir = tmpDir('rangeloss');
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: `http://127.0.0.1:${port}/flip.bin`, dir, connections: 3, retries: 4 });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.equal(task.ranges, false, 'the task downgraded to one connection');
  assert.equal(task.segments.length, 1);
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
  assert.ok(rangeRequests >= 3);
});

test('verifies the MD5 the origin advertises', async (t) => {
  const body = payload(200 * 1024, 71);
  const md5 = crypto.createHash('md5').update(body).digest('base64');
  const srv = await serve(body, { headers: { 'x-ms-blob-content-md5': md5, etag: '"sum"' } });
  const dir = tmpDir('md5-ok');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/sum.bin'), dir, connections: 4 });
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.ok(task.checksum, 'a checksum was recorded');
  assert.equal(task.checksum.algo, 'md5');
  assert.equal(task.checksum.ok, true);
  assert.equal(task.checksum.expected, crypto.createHash('md5').update(body).digest('hex'));
});

test('a checksum mismatch fails the task and keeps the bad bytes aside', async (t) => {
  const body = payload(200 * 1024, 72);
  const wrong = crypto.createHash('md5').update(Buffer.from('something else')).digest('base64');
  const srv = await serve(body, { headers: { 'x-ms-blob-content-md5': wrong, etag: '"bad"' } });
  const dir = tmpDir('md5-bad');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/badsum.bin'), dir, connections: 2 });
  await task.start();

  assert.equal(task.state, 'error');
  assert.match(task.error, /Checksum mismatch/);
  assert.equal(fs.existsSync(task.dest), false, 'no file is published under the real name');
  assert.ok(fs.existsSync(`${task.dest}.corrupt`), 'the damaged payload is kept for inspection');
  assert.equal(sha256(`${task.dest}.corrupt`), crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(fs.existsSync(task.metaPath), false, 'checkpoint is dropped so a retry starts clean');
});

test('resumed range requests carry If-Range so a changed file restarts', async (t) => {
  const body = payload(1024 * 1024, 81);
  const ifRanges = [];
  const srv = await serve(body, {
    delayMs: 15,
    chunkSize: 4 * 1024,
    headers: { etag: '"rev-1"', 'last-modified': 'Sat, 28 Nov 2026 09:37:43 GMT' },
    onRequest: (req) => {
      if (req.headers['if-range']) ifRanges.push(req.headers['if-range']);
    },
  });
  const dir = tmpDir('ifrange');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/entity.bin'), dir, connections: 4 });
  const run = task.start();
  await new Promise((r) => setTimeout(r, 350));
  task.pause();
  await run;
  await task.start();

  assert.equal(task.state, 'completed', task.error || '');
  assert.ok(ifRanges.length > 0, 'the resumed segment sent If-Range');
  assert.equal(ifRanges[0], '"rev-1"');
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('refuses a compressed response instead of writing a broken file', async (t) => {
  const body = payload(64 * 1024, 91);
  const srv = await serve(body, { headers: { 'content-encoding': 'gzip' } });
  const dir = tmpDir('gzip');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/packed.bin'), dir });
  await task.start();

  assert.equal(task.state, 'error');
  assert.match(task.error, /compressed/i);
  assert.equal(fs.existsSync(task.dest), false);
});

test('waits the retry-after delay on a 429 and then completes', async (t) => {
  const body = payload(160 * 1024, 92);
  let seen = 0;
  const srv = await serve(body, {
    onRequest: () => {
      seen += 1;
    },
    respond: (req, res) => {
      if (seen === 2) {
        res.writeHead(429, { 'retry-after': '1', 'content-type': 'text/plain' });
        res.end('slow down');
        return true;
      }
      return false;
    },
  });

  const dir = tmpDir('429');
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = new DownloadTask({ url: srv.url('/busy.bin'), dir, connections: 2, retries: 3 });
  const started = Date.now();
  await task.start();
  const elapsed = (Date.now() - started) / 1000;

  assert.equal(task.state, 'completed', task.error || '');
  assert.ok(elapsed >= 0.9, `waited for Retry-After (${elapsed}s)`);
  assert.equal(sha256(task.dest), crypto.createHash('sha256').update(body).digest('hex'));
});

test('extra request headers are sent (Referer-protected links)', async (t) => {
  const body = payload(96 * 1024, 95);
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (req.headers.referer !== 'https://example.com/app/') {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('no referer');
      return;
    }
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
      const slice = body.subarray(start, end + 1);
      res.writeHead(206, {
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
  const { port } = server.address();
  const dir = tmpDir('headers');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const denied = new DownloadTask({ url: `http://127.0.0.1:${port}/gated.bin`, dir, connections: 1 });
  await denied.start();
  assert.equal(denied.state, 'error');
  assert.match(denied.error, /403/);

  const okDir = tmpDir('headers-ok');
  t.after(() => fs.rmSync(okDir, { recursive: true, force: true }));
  const allowed = new DownloadTask({
    url: `http://127.0.0.1:${port}/gated.bin`,
    dir: okDir,
    connections: 3,
    headers: { referer: 'https://example.com/app/' },
  });
  await allowed.start();
  assert.equal(allowed.state, 'completed', allowed.error || '');
  assert.equal(sha256(allowed.dest), crypto.createHash('sha256').update(body).digest('hex'));
});
