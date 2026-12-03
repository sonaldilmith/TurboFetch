'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { DownloadManager } = require('../engine/manager');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Create the local HTTP API + UI server. It only ever listens on 127.0.0.1.
 */
async function createServer(options = {}) {
  const manager = new DownloadManager(options);
  await manager.init();

  const sseClients = new Set();
  manager.on('state', (snapshot) => {
    const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res, manager, sseClients);
    } catch (err) {
      sendJson(res, err && err.status ? err.status : 500, {
        error: err && err.message ? err.message : 'Internal error',
      });
    }
  });

  server.on('connection', (socket) => socket.setNoDelay(true));

  return { server, manager };
}

async function handle(req, res, manager, sseClients) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const { pathname } = url;

  if (!isLocalRequest(req)) {
    return sendJson(res, 403, { error: 'Requests are only accepted from this machine' });
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, app: 'TurboFetch', pid: process.pid });
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, manager.snapshot());
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');
    res.write(`data: ${JSON.stringify(manager.snapshot())}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return undefined;
  }

  if (req.method === 'POST' && pathname === '/api/downloads') {
    const body = await readJson(req);
    const urls = Array.isArray(body.urls) ? body.urls : [body.url];
    const added = [];
    for (const raw of urls) {
      const trimmed = String(raw || '').trim();
      if (!trimmed) continue;
      if (!/^https?:\/\//i.test(trimmed)) {
        return sendJson(res, 400, { error: `Not an http(s) link: ${trimmed}` });
      }
      const task = manager.add(trimmed, {
        dir: body.dir || undefined,
        filename: body.filename || undefined,
        connections: body.connections ? Number(body.connections) : undefined,
        proxy: body.proxy || undefined,
        auth: body.auth || undefined,
      });
      added.push(task.toJSON());
    }
    if (!added.length) return sendJson(res, 400, { error: 'No URL given' });
    manager.broadcast();
    return sendJson(res, 201, { added, state: manager.snapshot() });
  }

  if (req.method === 'POST' && pathname === '/api/shutdown') {
    sendJson(res, 200, { ok: true });
    // Let the response flush before the engine stops.
    setImmediate(() => manager.emit('shutdown-request'));
    return undefined;
  }

  const taskMatch = /^\/api\/downloads\/([^/]+)\/([a-z]+)$/.exec(pathname);
  if (req.method === 'POST' && taskMatch) {
    const id = decodeURIComponent(taskMatch[1]);
    const action = taskMatch[2];
    const task = manager.get(id);
    if (!task) return sendJson(res, 404, { error: 'Unknown download' });

    switch (action) {
      case 'pause':
        manager.pauseTask(id);
        break;
      case 'resume':
        manager.resumeTask(id);
        break;
      case 'cancel':
        manager.cancelTask(id);
        break;
      case 'retry':
        manager.retryTask(id);
        break;
      case 'remove':
        manager.removeTask(id);
        break;
      case 'reveal':
        reveal(task.dest, false);
        break;
      case 'open':
        reveal(task.dest, true);
        break;
      case 'hash': {
        const digest = await task.hash('sha256');
        return sendJson(res, 200, { sha256: digest, state: manager.snapshot() });
      }
      default:
        return sendJson(res, 400, { error: `Unknown action: ${action}` });
    }
    manager.broadcast();
    return sendJson(res, 200, { ok: true, state: manager.snapshot() });
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    const body = await readJson(req);
    const settings = manager.updateSettings(body || {});
    return sendJson(res, 200, { settings, state: manager.snapshot() });
  }

  if (req.method === 'POST' && pathname === '/api/queue') {
    const body = await readJson(req);
    switch (body.action) {
      case 'pauseAll':
        manager.pauseAll();
        break;
      case 'resumeAll':
        manager.resumeAll();
        break;
      case 'clearFinished':
        manager.clearFinished();
        break;
      case 'revealDir':
        reveal(manager.settings.downloadDir, false);
        break;
      default:
        return sendJson(res, 400, { error: `Unknown queue action: ${body.action}` });
    }
    return sendJson(res, 200, { state: manager.snapshot() });
  }

  if (req.method === 'GET') {
    return serveStatic(pathname, res);
  }

  return sendJson(res, 404, { error: 'Not found' });
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') return sendJson(res, 404, { error: 'Not found' });
      return sendJson(res, 500, { error: err.message });
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    res.end(data);
  });
  return undefined;
}

/**
 * Reject requests that did not originate from this machine's UI:
 * the server is loopback-only and must not be reachable via DNS rebinding.
 */
function isLocalRequest(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.split(':')[0];
  const allowedHost = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  if (!allowedHost) return false;

  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(o.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const badRequest = (message) => {
      const err = new Error(message);
      err.status = 400;
      return err;
    };
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(badRequest('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(badRequest('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/** Open Explorer with the file selected, or launch the file itself. */
function reveal(filePath, launch) {
  if (!filePath) return;
  try {
    if (process.platform === 'win32') {
      if (launch) {
        spawn('cmd', ['/c', 'start', '', filePath], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      } else {
        spawn('explorer', ['/select,', filePath], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      }
      return;
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const target = launch ? filePath : path.dirname(filePath);
    spawn(cmd, [target], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* opening a file is a convenience, never fatal */
  }
}

module.exports = { createServer };
