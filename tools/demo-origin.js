'use strict';

// Slow local origin used for UI checks: serves a 60 MB file with range support.
const http = require('node:http');
const crypto = require('node:crypto');

const SIZE = 60 * 1024 * 1024;
const BODY = crypto.randomBytes(1024 * 1024).toString('base64').length
  ? Buffer.alloc(SIZE, 0xa5)
  : Buffer.alloc(SIZE, 0xa5);

const server = http.createServer((req, res) => {
  res.on('error', () => {});
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const start = m && m[1] ? Number(m[1]) : 0;
  const end = m && m[2] ? Math.min(Number(m[2]), SIZE - 1) : SIZE - 1;
  const slice = BODY.subarray(start, end + 1);
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': slice.length,
    'accept-ranges': 'bytes',
  };
  if (m) headers['content-range'] = `bytes ${start}-${end}/${SIZE}`;
  res.writeHead(m ? 206 : 200, headers);

  let offset = 0;
  const pump = () => {
    if (res.destroyed) return;
    const chunk = slice.subarray(offset, offset + 32 * 1024);
    offset += chunk.length;
    if (!chunk.length) return res.end();
    res.write(chunk);
    setTimeout(pump, 4);
  };
  pump();
});

server.listen(7801, '127.0.0.1', () => console.log('demo origin on http://127.0.0.1:7801/big-file.bin'));
