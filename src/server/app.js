'use strict';

/**
 * TurboFetch desktop entry point.
 *
 * Starts the local engine + UI server on 127.0.0.1 and opens it in a
 * chrome-less app window (Edge/Chrome `--app`) or the default browser.
 *
 * Single instance: if a server is already running, this just re-opens the
 * window instead of starting a second engine.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const { createServer } = require('./server');
const { dataDir } = require('../engine/manager');

const PID_FILE = path.join(dataDir(), 'server.json');
const DEFAULT_PORT = 7717;

function readMarker() {
  try {
    return JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeMarker(port) {
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }));
  } catch {
    /* non fatal */
  }
}

function clearMarker() {
  try {
    const marker = readMarker();
    if (marker && marker.pid === process.pid) fs.unlinkSync(PID_FILE);
  } catch {
    /* ignore */
  }
}

function healthCheck(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** Open the UI in its own app window, falling back to the default browser. */
function openWindow(url) {
  const candidates = [
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter((p) => p && fs.existsSync(p));

  for (const exe of candidates) {
    try {
      spawn(exe, [`--app=${url}`, '--window-size=1220,820'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      }).unref();
      return 'app';
    } catch {
      /* try the next browser */
    }
  }

  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    console.log(`Open ${url} in your browser.`);
  }
  return 'browser';
}

async function main() {
  const args = process.argv.slice(2);
  const noOpen =
    args.includes('--no-open') ||
    args.includes('--server-only') ||
    process.env.TURBOFETCH_NO_OPEN === '1';

  const existing = readMarker();
  if (existing && existing.pid && (await healthCheck(existing.port))) {
    const url = `http://127.0.0.1:${existing.port}/`;
    console.log(`TurboFetch is already running at ${url}`);
    if (!noOpen) openWindow(url);
    return;
  }

  const desiredPort = Number(process.env.TURBOFETCH_PORT || DEFAULT_PORT);
  const { server, manager } = await createServer();

  const listen = (port) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  let port;
  try {
    port = await listen(desiredPort);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      port = await listen(0); // port taken: take any free loopback port
    } else {
      throw err;
    }
  }

  writeMarker(port);
  const url = `http://127.0.0.1:${port}/`;

  console.log('TurboFetch engine is running');
  console.log(`  UI      ${url}`);
  console.log(`  Saving  ${manager.settings.downloadDir}`);
  console.log('  Close the window or press Ctrl+C to stop.');

  if (!noOpen) openWindow(url);

  let closing = false;
  const stop = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\nStopping (${signal})… progress saved, downloads resume on next start.`);
    clearMarker();
    try {
      await manager.shutdown();
    } catch {
      /* ignore */
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  manager.once('shutdown-request', () => stop('api'));
  process.on('uncaughtException', (err) => {
    console.error('Unexpected error:', err && err.message ? err.message : err);
  });
}

main().catch((err) => {
  console.error('TurboFetch failed to start:', err && err.message ? err.message : err);
  process.exitCode = 1;
});
