'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const { probe } = require('./probe');
const { openStream } = require('./net');
const { planSegments, uniquePath, sanitizeFilename, sleep, formatBytes, unexpectedEncoding, retryAfterMs } = require('./util');

const META_VERSION = 1;

/**
 * One resumable, multi-connection download.
 *
 * Data is written to `<dest>.tfpart` and the destination file only appears
 * once every byte has arrived (and the checksum, if requested, matches).
 * Progress lives in `<dest>.tfmeta` so a download survives pause, app restart
 * or a crash of the machine.
 */
class DownloadTask extends EventEmitter {
  constructor(options = {}) {
    super();
    this.id = options.id || crypto.randomUUID();
    this.url = options.url;
    this.dir = options.dir;
    this.requestedName = options.filename ? sanitizeFilename(options.filename) : null;
    this.connections = Math.max(1, Math.min(32, Number(options.connections) || 8));
    this.headers = options.headers || {};
    this.insecure = Boolean(options.insecure);
    this.retries = Number.isFinite(options.retries) ? options.retries : 3;
    this.userAgent = options.userAgent;
    this.bucket = options.bucket || null;
    this.proxy = options.proxy ?? 'auto'; // 'auto' | 'none' | explicit URL
    this.auth = options.auth || null; // origin Basic credentials: 'user:pass' or {user, pass}
    this.env = options.env || process.env;
    this.claim = options.claim || null; // (desiredPath) => freePath, shared with the queue
    this.releaseClaim = options.releaseClaim || null;

    this.dest = null;
    this.partPath = null;
    this.metaPath = null;
    this.size = null;
    this.ranges = false;
    this.filename = null;
    this.contentType = null;
    this.etag = null;
    this.lastModified = null;
    this.md5 = null; // digest advertised by the origin, hex
    this.sha256 = null;
    this.checksum = null; // {algo, expected, actual, ok} once verified
    this.segments = [];
    this.written = 0;
    this._restartUsed = false;

    this.state = options.state || 'queued'; // queued|probing|downloading|paused|completed|error|canceled
    this.error = null;
    this.createdAt = options.createdAt || Date.now();
    this.completedAt = options.completedAt || null;
    this.startedAt = options.startedAt || null;

    this.fd = null;
    this.ac = null;
    this.runId = 0;
    this.lastProgressAt = 0;
    this.lastMetaAt = 0;
    this._speedSample = { at: Date.now(), written: 0 };
    this.speed = 0;
  }

  /* ------------------------------------------------------------------ */
  /* public API                                                         */
  /* ------------------------------------------------------------------ */

  async start() {
    if (this.state === 'downloading' || this.state === 'probing') return;
    if (this.state === 'completed') return;

    this.state = 'probing';
    this.error = null;
    this.emit('update');

    try {
      if (!this.dest) await this.prepare();
      else this.openFile();

      // The user may have paused while we were still probing.
      if (this.state === 'paused' || this.state === 'canceled') {
        this.closeFile();
        return;
      }

      this.state = 'downloading';
      this.startedAt = this.startedAt || Date.now();
      this._restartUsed = false;
      this.emit('update');

      for (;;) {
        this.ac = new AbortController();
        this.runId += 1;
        const runId = this.runId;
        this._speedSample = { at: Date.now(), written: this.written };

        try {
          await Promise.all(this.segments.map((seg) => this.runSegment(seg, runId)));
          if (this.state !== 'downloading' || this.runId !== runId) return; // paused / canceled
          await this.finish();
          return;
        } catch (err) {
          if (this.state !== 'downloading' || this.runId !== runId) return;
          if (err && err.name === 'AbortError') return;
          // The origin answered a partial request with the whole file. Mixing
          // that into the existing bytes would corrupt the download, so redo
          // the file on a single connection instead.
          if (err && err.restart && !this._restartUsed) {
            this._restartUsed = true;
            this.ac.abort(); // stop sibling segments
            this.runId += 1; // invalidate their loops
            this.downgradeToSingleStream();
            this.emit('update');
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      if (this.state === 'paused' || this.state === 'canceled') return;
      if (err && err.name === 'AbortError' && this.state !== 'downloading') return;
      this.fail(err);
    }
  }

  pause() {
    if (this.state === 'completed' || this.state === 'canceled') return;
    if (this.state !== 'paused') {
      this.state = 'paused';
      if (this.ac) this.ac.abort();
      this.closeFile();
      this.saveMeta(true);
      this.emit('update');
    }
  }

  resume() {
    if (this.state === 'paused') {
      this.state = 'queued';
      this.emit('update');
    }
  }

  cancel() {
    if (this.state === 'completed') return;
    this.state = 'canceled';
    if (this.ac) this.ac.abort();
    this.closeFile();
    this.cleanupFiles(new Set(['part', 'meta']));
    this.releaseName();
    this.emit('update');
  }

  /** Delete a finished/errored task and every file it left behind. */
  remove() {
    this.state = 'canceled';
    if (this.ac) this.ac.abort();
    this.closeFile();
    this.cleanupFiles(new Set(['part', 'meta']));
    this.releaseName();
    this.emit('update');
  }

  toJSON() {
    const total = this.size;
    const progress = total ? Math.min(1, this.written / total) : this.state === 'completed' ? 1 : 0;
    return {
      id: this.id,
      url: this.url,
      dest: this.dest,
      filename: this.filename || this.requestedName || null,
      size: total,
      written: this.written,
      progress,
      speed: this.speed,
      state: this.state,
      error: this.error,
      checksum: this.checksum,
      md5: this.md5,
      sha256: this.sha256,
      connections: this.segments.length || 1,
      ranges: this.ranges,
      contentType: this.contentType,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
    };
  }

  /* ------------------------------------------------------------------ */
  /* preparation / resume                                               */
  /* ------------------------------------------------------------------ */

  async prepare() {
    const info = await probe(this.url, {
      headers: this.headers,
      insecure: this.insecure,
      timeoutMs: 30000,
      userAgent: this.userAgent,
      proxy: this.proxy,
      auth: this.auth,
      env: this.env,
    });

    this.size = info.size;
    this.ranges = info.ranges;
    this.contentType = info.contentType;
    this.etag = info.etag;
    this.lastModified = info.lastModified;
    this.md5 = info.md5 || null;
    this.sha256 = info.sha256 || null;
    this.filename = this.requestedName || info.filename || 'download.bin';

    // Reserve a name across the whole queue so two files added at the same
    // time can never write into the same .tfpart file.
    const desired = path.join(this.dir || process.cwd(), this.filename);
    this.dest = this.claim ? this.claim(desired) : uniquePath(desired, fs);
    this.partPath = `${this.dest}.tfpart`;
    this.metaPath = `${this.dest}.tfmeta`;

    const saved = this.loadMeta();
    if (this.canResume(saved)) {
      this.segments = saved.segments.map((s) => ({
        start: s.start,
        end: s.end,
        done: Math.max(0, Math.min(Number(s.done) || 0, (s.end != null ? s.end - s.start + 1 : Infinity))),
      }));
      this.written = this.segments.reduce((sum, s) => sum + s.done, 0);
    } else {
      if (saved) this.cleanupFiles(new Set(['part', 'meta']));
      this.segments = this.ranges
        ? planSegments(this.size, this.connections)
        : [{ start: 0, end: this.size != null ? this.size - 1 : null, done: 0 }];
      this.written = 0;
    }

    this.checkDiskSpace(this.size);
    this.openFile();
    this.saveMeta(true);
    this.emit('update');
  }

  /** Fail fast instead of discovering a full disk halfway through a 4 GB file. */
  checkDiskSpace(needed) {
    if (!this.partPath || !Number.isFinite(needed) || needed <= 0) return;
    let free;
    try {
      const st = fs.statfsSync(path.dirname(this.partPath));
      free = Number(st.bavail) * Number(st.bsize);
    } catch {
      return; // statfs is not available everywhere; the write will report ENOSPC
    }
    if (!Number.isFinite(free)) return;
    const reserve = 8 * 1024 * 1024; // leave room for the meta file and the rename
    if (free < needed + reserve) {
      throw new Error(
        `Not enough free disk space in ${path.dirname(this.partPath)}: ` +
          `${formatBytes(needed)} needed, ${formatBytes(free)} available`,
      );
    }
  }

  canResume(saved) {
    if (!saved || !Array.isArray(saved.segments) || !saved.segments.length) return false;
    if (!this.ranges) return false; // no byte ranges means no safe resume point
    if (saved.url !== this.url) return false;
    if ((saved.size ?? null) !== (this.size ?? null)) return false;
    if (saved.ranges !== this.ranges) return false;
    if (saved.etag && this.etag && saved.etag !== this.etag) return false;
    if (saved.lastModified && this.lastModified && saved.lastModified !== this.lastModified) return false;
    if (!fs.existsSync(this.partPath)) return false;
    const already = saved.segments.reduce((sum, s) => sum + (Number(s.done) || 0), 0);
    if (saved.size != null && already > saved.size) return false;
    if (saved.size != null && already === saved.size) return false; // completed already, don't resume
    return true;
  }

  loadMeta() {
    try {
      const raw = fs.readFileSync(this.metaPath, 'utf8');
      const meta = JSON.parse(raw);
      if (meta.version !== META_VERSION) return null;
      return meta;
    } catch {
      return null;
    }
  }

  saveMeta(force = false) {
    if (!this.metaPath) return;
    const now = Date.now();
    if (!force && now - this.lastMetaAt < 1000) return;
    this.lastMetaAt = now;
    const meta = {
      version: META_VERSION,
      url: this.url,
      finalUrl: this.url,
      size: this.size,
      ranges: this.ranges,
      etag: this.etag,
      lastModified: this.lastModified,
      md5: this.md5,
      sha256: this.sha256,
      filename: this.filename,
      segments: this.segments.map((s) => ({ start: s.start, end: s.end, done: s.done })),
      savedAt: now,
    };
    try {
      fs.writeFileSync(this.metaPath, JSON.stringify(meta));
    } catch {
      /* a failed checkpoint should never abort a download */
    }
  }

  openFile() {
    if (this.fd != null) return;
    if (!this.partPath) throw new Error('Task is not prepared yet');
    fs.mkdirSync(path.dirname(this.partPath), { recursive: true });
    if (fs.existsSync(this.partPath)) {
      this.fd = fs.openSync(this.partPath, 'r+');
    } else {
      this.fd = fs.openSync(this.partPath, 'w+');
    }
    if (this.size != null) {
      try {
        const stat = fs.fstatSync(this.fd);
        if (stat.size !== this.size) fs.ftruncateSync(this.fd, this.size);
      } catch {
        /* ignore */
      }
    }
  }

  closeFile() {
    if (this.fd != null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
    }
  }

  cleanupFiles(which) {
    if (which.has('part') && this.partPath) safeUnlink(this.partPath);
    if (which.has('meta') && this.metaPath) safeUnlink(this.metaPath);
  }

  /* ------------------------------------------------------------------ */
  /* transfer                                                           */
  /* ------------------------------------------------------------------ */

  async runSegment(seg, runId) {
    const alive = () => this.runId === runId && this.state === 'downloading';
    let attempt = 0;
    const expected = seg.end != null ? seg.end - seg.start + 1 : null;

    while (alive()) {
      if (expected != null && seg.done >= expected) return;

      const from = seg.end != null ? seg.start + seg.done : null;
      const to = seg.end != null ? seg.end : null;

      try {
        const { res, status } = await openStream(this.url, {
          headers: this.headers,
          insecure: this.insecure,
          start: from,
          end: to,
          timeoutMs: 30000,
          signal: this.ac ? this.ac.signal : null,
          userAgent: this.userAgent,
          proxy: this.proxy,
          auth: this.auth,
          env: this.env,
          // Ask the origin to send the whole body (200) if the entity changed,
          // instead of bytes that belong to a different revision of the file.
          ifRange: seg.done > 0 ? this.etag || this.lastModified : null,
        });

        if (status === 200 && (this.segments.length > 1 || seg.done > 0)) {
          res.destroy();
          const err = new Error('Server stopped honouring range requests');
          err.restart = true;
          throw err;
        }

        if (status === 416 && expected != null) {
          seg.done = expected;
          this.written = this.totalDone();
          return;
        }

        // Honour 429/503 back-off hints instead of hammering a busy origin.
        if (status === 429 || status === 503) {
          res.destroy();
          attempt += 1;
          if (attempt > this.retries) throw new Error(`HTTP ${status} (origin is rate limiting)`);
          const wait = retryAfterMs(res.headers, 60000);
          this.emit('update');
          await sleep(wait != null ? Math.max(wait, 500) : Math.min(15000, 500 * 2 ** (attempt - 1)));
          continue;
        }

        if (status !== 200 && status !== 206) {
          res.destroy();
          throw new Error(`HTTP ${status} while downloading`);
        }

        const encoding = unexpectedEncoding(res.headers);
        if (encoding) {
          res.destroy();
          const err = new Error(
            `The origin compressed the response (content-encoding: ${encoding}). ` +
              'TurboFetch needs an uncompressed stream for segmented, resumable downloads.',
          );
          err.fatal = true; // retrying will not change the answer
          throw err;
        }

        const writeBase = seg.end != null ? seg.start : 0;
        for await (const chunk of res) {
          if (!alive()) {
            res.destroy();
            return;
          }
          if (this.bucket) await this.bucket.take(chunk.length);
          const offset = seg.end != null ? writeBase + seg.done : this.written;
          if (chunk.length && this.fd != null) {
            fs.writeSync(this.fd, chunk, 0, chunk.length, offset);
            seg.done += chunk.length;
            this.written += chunk.length;
          }
          this.tickProgress();
        }
        return; // stream ended cleanly
      } catch (err) {
        if (!alive()) return;
        if (err && err.name === 'AbortError') return;
        if (err && (err.restart || err.fatal)) throw err; // retrying cannot help
        attempt += 1;
        if (attempt > this.retries) throw err;
        const backoff = Math.min(15000, 500 * 2 ** (attempt - 1));
        this.emit('update');
        await sleep(backoff);
      }
    }
  }

  /** Restart the file as one plain stream after a range-support failure. */
  downgradeToSingleStream() {
    this.ranges = false;
    this.segments = [{ start: 0, end: this.size != null ? this.size - 1 : null, done: 0 }];
    this.written = 0;
    this.openFile();
    if (this.fd != null) {
      try {
        fs.ftruncateSync(this.fd, this.size != null ? this.size : 0);
      } catch {
        /* ignore */
      }
    }
    this.saveMeta(true);
  }

  totalDone() {
    return this.segments.reduce((sum, s) => sum + s.done, 0);
  }

  tickProgress() {
    const now = Date.now();
    if (now - this.lastProgressAt < 200) return;
    this.lastProgressAt = now;

    const dt = (now - this._speedSample.at) / 1000;
    if (dt >= 0.3) {
      this.speed = Math.max(0, (this.written - this._speedSample.written) / dt);
      this._speedSample = { at: now, written: this.written };
    }
    this.saveMeta();
    this.emit('update');
  }

  async finish() {
    this.closeFile();

    if (this.size != null && this.written !== this.size) {
      throw new Error(`Incomplete download (${this.written} of ${this.size} bytes)`);
    }
    const stat = fs.existsSync(this.partPath) ? fs.statSync(this.partPath) : null;
    if (!stat) throw new Error('Downloaded data is missing');

    const check = await this.verifyChecksum();
    if (check && !check.ok) {
      const corrupt = `${this.dest}.corrupt`;
      safeUnlink(corrupt);
      try {
        fs.renameSync(this.partPath, corrupt);
      } catch {
        /* keep the original error */
      }
      safeUnlink(this.metaPath);
      this.releaseName();
      throw new Error(
        `Checksum mismatch (${check.algo}): expected ${check.expected}, got ${check.actual}. ` +
          `The damaged file was kept as ${path.basename(corrupt)}.`,
      );
    }

    this.speed = 0;
    safeUnlink(this.dest);
    fs.renameSync(this.partPath, this.dest);
    safeUnlink(this.metaPath);
    this.releaseName();
    this.state = 'completed';
    this.completedAt = Date.now();
    this.written = this.size != null ? this.size : stat.size;
    this.emit('update');
  }

  /** Compare the payload against any digest the origin advertised. */
  async verifyChecksum() {
    const wanted = this.sha256
      ? { algo: 'sha256', expected: this.sha256 }
      : this.md5
        ? { algo: 'md5', expected: this.md5 }
        : null;
    if (!wanted) return null;
    const actual = await this.hash(wanted.algo);
    this.checksum = { algo: wanted.algo, expected: wanted.expected, actual, ok: actual === wanted.expected };
    return this.checksum;
  }

  /** Hand the reserved file name back to the queue. */
  releaseName() {
    if (this.releaseClaim) {
      try {
        this.releaseClaim();
      } catch {
        /* ignore */
      }
      this.releaseClaim = null;
    }
  }

  fail(err) {
    this.closeFile();
    this.state = 'error';
    this.error = err && err.message ? err.message : String(err);
    // A checkpoint is only useful while partial bytes are still on disk.
    if (this.partPath && fs.existsSync(this.partPath)) this.saveMeta(true);
    this.emit('update');
  }

  /** Stream the part file through a hash algorithm and return the hex digest. */
  async hash(algorithm = 'sha256') {
    const target = this.state === 'completed' ? this.dest : this.partPath;
    if (!target || !fs.existsSync(target)) throw new Error('No downloaded data to hash');
    return new Promise((resolve, reject) => {
      const h = crypto.createHash(algorithm);
      fs.createReadStream(target)
        .on('data', (c) => h.update(c))
        .on('end', () => resolve(h.digest('hex')))
        .on('error', reject);
    });
  }
}

function safeUnlink(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}

module.exports = { DownloadTask };
