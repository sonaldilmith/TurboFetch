'use strict';

/**
 * Demo helper: point a running engine at a temporary folder and queue a few
 * downloads so the UI has something to show.
 *
 *   node tools/demo-origin.js                  # a slow 60 MB test origin
 *   node tools/seed-demo.js --port 7717        # queue demo downloads
 */

const http = require('node:http');
const path = require('node:path');
const os = require('node:os');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(arg('port', 7717));
const ORIGIN = arg('origin', 'http://127.0.0.1:7801');
const OUT = arg('dir', path.join(os.tmpdir(), 'turbofetch-demo'));

function call(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: pathname,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(data ? JSON.parse(data) : null);
          } catch {
            resolve(data);
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  const settings = await call('POST', '/api/settings', {
    downloadDir: OUT,
    connections: 8,
    maxActive: 3,
    speedLimitKBps: Number(arg('limit', 700)),
  });
  console.log(`download folder: ${settings.settings.downloadDir}`);

  const added = await call('POST', '/api/downloads', {
    urls: [
      `${ORIGIN}/Windows-11-24H2-x64.iso`,
      `${ORIGIN}/ubuntu-24.04-desktop-amd64.iso`,
      `${ORIGIN}/debian-12-netinst.iso`,
      'http://127.0.0.1:7899/broken-link.bin',
    ],
  });
  console.log(`queued: ${added.added.map((t) => t.filename || t.url).join(', ')}`);
})().catch((err) => {
  console.error(`Could not reach the engine on 127.0.0.1:${PORT} — is TurboFetch running?`, err.message);
  process.exitCode = 1;
});
