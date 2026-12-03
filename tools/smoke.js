'use strict';

/**
 * End-to-end smoke test: boots the real app, drives it through the HTTP API,
 * and verifies the downloaded bytes on disk. Run with `npm run smoke`.
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'turbofetch-smoke-'));
const DATA = path.join(TMP, 'data');
const OUT = path.join(TMP, 'out');
fs.mkdirSync(OUT, { recursive: true });

const BODY = crypto.randomBytes(2 * 1024 * 1024 + 321);
const EXPECTED = crypto.createHash('sha256').update(BODY).digest('hex');

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function startOriginServer() {
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] === '' ? 0 : Number(m[1]);
      const end = m[2] === '' ? BODY.length - 1 : Math.min(Number(m[2]), BODY.length - 1);
      const slice = BODY.subarray(start, end + 1);
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-length': slice.length,
        'content-range': `bytes ${start}-${end}/${BODY.length}`,
        'accept-ranges': 'bytes',
        'content-disposition': 'attachment; filename="smoke:test?.bin"',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': BODY.length,
      'accept-ranges': 'bytes',
      'content-disposition': 'attachment; filename="smoke:test?.bin"',
    });
    res.end(BODY);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function api(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
          } catch {
            resolve({ status: res.statusCode, body: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 20000, intervalMs = 100) {
  const start = Date.now();
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    if (await fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function main() {
  const origin = await startOriginServer();
  const url = `http://127.0.0.1:${origin.port}/files/download.bin`;

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server', 'app.js'), '--no-open'], {
    env: { ...process.env, TURBOFETCH_DATA_DIR: DATA, TURBOFETCH_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });

  const markerPath = path.join(DATA, 'server.json');
  const up = await waitFor(() => fs.existsSync(markerPath));
  check('engine starts and writes its marker file', up);
  if (!up) {
    console.log(logs);
    origin.server.close();
    process.exit(1);
  }

  const { port } = JSON.parse(fs.readFileSync(markerPath, 'utf8'));

  const health = await api(port, 'GET', '/api/health');
  check('GET /api/health answers 200', health.status === 200 && health.body.ok === true);

  const index = await api(port, 'GET', '/');
  check('UI page is served', index.status === 200 && String(index.body).includes('TurboFetch'));

  const settings = await api(port, 'POST', '/api/settings', {
    downloadDir: OUT,
    connections: 6,
    maxActive: 2,
    speedLimitKBps: 0,
  });
  check('settings are accepted', settings.status === 200 && settings.body.settings.downloadDir === OUT);

  const added = await api(port, 'POST', '/api/downloads', { urls: [url] });
  check('download is queued', added.status === 201 && added.body.added.length === 1);
  const id = added.body.added[0].id;

  const done = await waitFor(async () => {
    const state = await api(port, 'GET', '/api/state');
    const task = state.body.tasks.find((t) => t.id === id);
    return task && (task.state === 'completed' || task.state === 'error');
  });
  const state = await api(port, 'GET', '/api/state');
  const task = state.body.tasks.find((t) => t.id === id);
  check('download reaches completed', done && task.state === 'completed', task && task.error);

  check('file lands in the download folder', fs.existsSync(task.dest), task.dest);
  const got = fs.existsSync(task.dest) ? crypto.createHash('sha256').update(fs.readFileSync(task.dest)).digest('hex') : '';
  check('bytes match the origin', got === EXPECTED, `${got.slice(0, 12)}…`);
  check('illegal characters are stripped from the name', !/[<>:"|?*]/.test(path.basename(task.dest)), path.basename(task.dest));
  check('task used several connections', task.connections > 1, `${task.connections} conn`);
  check('leftover part file is gone', !fs.existsSync(`${task.dest}.tfpart`));
  check('leftover checkpoint is gone', !fs.existsSync(`${task.dest}.tfmeta`));

  const hashed = await api(port, 'POST', `/api/downloads/${id}/hash`, {});
  check('sha256 API matches', hashed.status === 200 && hashed.body.sha256 === EXPECTED);

  const removed = await api(port, 'POST', `/api/downloads/${id}/remove`, {});
  check('task can be removed from the list', removed.status === 200 && removed.body.state.tasks.length === 0);
  check('removing from the list keeps the finished file', fs.existsSync(task.dest));

  const events = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { accept: 'text/event-stream' } }, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        if (buf.includes('"tasks"')) {
          res.destroy();
          resolve({ status: res.statusCode, got: true });
        }
      });
      setTimeout(() => {
        res.destroy();
        resolve({ status: res.statusCode, got: false });
      }, 4000);
    });
    req.on('error', () => resolve({ status: 0, got: false }));
  });
  check('live progress stream (SSE) pushes state', events.status === 200 && events.got);

  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 700));
  origin.server.close();

  const stopped = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, () => resolve(false));
    req.on('error', () => resolve(true));
    req.on('timeout', () => { req.destroy(); resolve(true); });
  });
  check('engine shuts down cleanly', stopped);

  fs.rmSync(TMP, { recursive: true, force: true });

  console.log(`\n${failures === 0 ? 'Smoke test passed' : `${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(1);
});
