'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  planSegments,
  sanitizeFilename,
  parseContentDisposition,
  parseContentRange,
  filenameFromUrl,
  formatBytes,
  parseHeaders,
} = require('../src/engine/util');
const { TokenBucket } = require('../src/engine/tokenbucket');

test('planSegments covers the file exactly once', () => {
  for (const size of [1, 1024, 500 * 1024, 1024 * 1024 + 7, 9 * 1024 * 1024 + 13]) {
    for (const conns of [1, 2, 4, 8, 32]) {
      const segs = planSegments(size, conns);
      assert.ok(segs.length >= 1);
      assert.equal(segs[0].start, 0, 'starts at zero');
      assert.equal(segs.at(-1).end, size - 1, 'ends at last byte');
      let expected = 0;
      for (const seg of segs) {
        assert.equal(seg.start, expected, 'segments are contiguous');
        assert.ok(seg.end >= seg.start, 'segment is non-empty');
        assert.equal(seg.done, 0);
        expected = seg.end + 1;
      }
      assert.equal(expected, size);
    }
  }
});

test('planSegments stays single-connection below the minimum chunk', () => {
  assert.equal(planSegments(64 * 1024, 8).length, 1);
  assert.equal(planSegments(64 * 1024, 8)[0].end, 64 * 1024 - 1);
  assert.equal(planSegments(0, 8).length, 1);
  assert.deepEqual(planSegments(0, 8)[0], { start: 0, end: null, done: 0 });
  assert.deepEqual(planSegments(null, 8)[0], { start: 0, end: null, done: 0 });
});

test('sanitizeFilename strips Windows-illegal characters', () => {
  const cleaned = sanitizeFilename('a<>:"|?*b.txt');
  assert.equal(/[<>:"|?*]/.test(cleaned), false, cleaned);
  assert.ok(cleaned.startsWith('a') && cleaned.endsWith('b.txt'), cleaned);
  assert.equal(sanitizeFilename('  trail.  '), 'trail');
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('lpt1.txt'), '_lpt1.txt');
  assert.equal(sanitizeFilename(''), 'download.bin');
  assert.equal(sanitizeFilename('ümlaut ✓.mkv'), 'ümlaut ✓.mkv');
  assert.ok(sanitizeFilename('x'.repeat(400) + '.bin').length <= 180);
});

test('filenameFromUrl decodes the last path segment', () => {
  assert.equal(filenameFromUrl('https://example.com/files/My%20Report.pdf?sig=1'), 'My Report.pdf');
  assert.equal(filenameFromUrl('https://example.com/'), null);
  assert.equal(filenameFromUrl('https://example.com/a/b/'), 'b');
  assert.equal(filenameFromUrl('not a url'), null);
});

test('parseContentDisposition handles quoted and RFC 5987 forms', () => {
  assert.equal(parseContentDisposition('attachment; filename="setup.exe"'), 'setup.exe');
  assert.equal(parseContentDisposition('attachment; filename=plain.txt'), 'plain.txt');
  assert.equal(parseContentDisposition("attachment; filename*=UTF-8''na%C3%AFve.txt"), 'naïve.txt');
  assert.equal(parseContentDisposition('inline'), null);
  assert.equal(parseContentDisposition(null), null);
});

test('parseContentRange reads start, end and total', () => {
  assert.deepEqual(parseContentRange('bytes 0-0/1234'), { start: 0, end: 0, total: 1234 });
  assert.deepEqual(parseContentRange('bytes 100-199/500'), { start: 100, end: 199, total: 500 });
  assert.deepEqual(parseContentRange('bytes 0-9/*'), { start: 0, end: 9, total: null });
  assert.equal(parseContentRange('nonsense'), null);
});

test('formatBytes is human readable', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536 * 1024), '1.5 MB');
  assert.equal(formatBytes(-1), '—');
});

test('TokenBucket paces consumption and is a no-op when unlimited', async () => {
  const unlimited = new TokenBucket(0);
  const t0 = Date.now();
  await unlimited.take(10 * 1024 * 1024);
  assert.ok(Date.now() - t0 < 50, 'unlimited bucket never waits');

  const limited = new TokenBucket(200 * 1024); // 200 KB/s
  const start = Date.now();
  // Burst allowance is 2s worth, so 400 KB should take roughly 2s.
  await limited.take(100 * 1024);
  await limited.take(100 * 1024);
  await limited.take(100 * 1024);
  await limited.take(100 * 1024);
  const elapsed = (Date.now() - start) / 1000;
  assert.ok(elapsed > 1.4, `expected throttling, got ${elapsed}s`);
  assert.ok(elapsed < 4.5, `throttling too aggressive, got ${elapsed}s`);
});

test('parseHeaders accepts repeated -H values and drops junk', () => {
  assert.deepEqual(parseHeaders(['Referer: https://example.com/page', 'Cookie: a=b; c=d']), {
    referer: 'https://example.com/page',
    cookie: 'a=b; c=d',
  });
  assert.deepEqual(parseHeaders('X-Api-Key:   abc  '), { 'x-api-key': 'abc' });
  assert.deepEqual(parseHeaders([]), {});
  assert.deepEqual(parseHeaders(null), {});
  assert.deepEqual(parseHeaders(['no colon here', ': empty name', 'Bad Name: v']), {});
  assert.deepEqual(parseHeaders(['X-Evil: a\r\nInjected: b']), {}, 'CRLF injection is refused');
  assert.deepEqual(parseHeaders(['Empty:']), {});
});
