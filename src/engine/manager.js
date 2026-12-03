'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { DownloadTask } = require('./task');
const { TokenBucket } = require('./tokenbucket');
const { normalizeProxySetting } = require('./proxy');

const DEFAULT_SETTINGS = {
  downloadDir: path.join(os.homedir(), 'Downloads'),
  connections: 8,
  maxActive: 3,
  speedLimitKBps: 0, // 0 = unlimited
  retries: 3,
  insecure: false,
  autoResume: true,
  userAgent: null,
  proxy: 'auto', // 'auto' = environment, 'none' = direct, or an explicit proxy URL
};

function dataDir() {
  // Portable / test mode: keep everything under the folder you choose.
  if (process.env.TURBOFETCH_DATA_DIR) return path.resolve(process.env.TURBOFETCH_DATA_DIR);
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'TurboFetch');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'turbofetch');
}

/**
 * Owns the download queue: decides what starts, enforces the global
 * connection/speed budget, persists the queue and emits change events.
 */
class DownloadManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.dir = options.dataDir || dataDir();
    this.stateFile = path.join(this.dir, 'state.json');
    this.settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
    this.tasks = new Map();
    this.claims = new Map(); // lowercase destination -> task id (names in flight)
    this.bucket = new TokenBucket(this.settings.speedLimitKBps * 1024);
    this.paused = Boolean(options.paused);
    this._saveTimer = null;
    this._tickTimer = null;
    this._lastSample = { at: Date.now(), written: 0 };
    this.globalSpeed = 0;
    this._stopping = false;
  }

  /* ------------------------------------------------------------------ */
  /* lifecycle                                                          */
  /* ------------------------------------------------------------------ */

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.settings.downloadDir, { recursive: true });
    this.restore();
    this.schedule();
    this._tickTimer = setInterval(() => this.tick(), 500);
    if (this._tickTimer.unref) this._tickTimer.unref();
    return this;
  }

  async shutdown() {
    this._stopping = true;
    if (this._tickTimer) clearInterval(this._tickTimer);
    for (const task of this.tasks.values()) {
      if (task.state === 'downloading') task.pause();
    }
    this.saveNow();
  }

  /* ------------------------------------------------------------------ */
  /* queue                                                              */
  /* ------------------------------------------------------------------ */

  add(url, options = {}) {
    let task = null;
    const claim = (desired) => this.claimDest(desired, task ? task.id : null);
    const release = () => {
      if (task && task.dest) this.releaseDest(task.dest);
    };
    task = new DownloadTask({
      url,
      dir: options.dir || this.settings.downloadDir,
      filename: options.filename || null,
      connections: options.connections || this.settings.connections,
      headers: options.headers || {},
      insecure: options.insecure ?? this.settings.insecure,
      retries: this.settings.retries,
      userAgent: this.settings.userAgent || undefined,
      bucket: this.bucket,
      proxy: options.proxy || this.settings.proxy,
      auth: options.auth || null,
      env: this.settings.env || process.env,
      claim,
      releaseClaim: release,
    });
    task.on('update', () => this.onTaskUpdate(task));
    task.on('update', () => this.schedule());
    this.tasks.set(task.id, task);
    this.onTaskUpdate(task);
    this.schedule();
    return task;
  }

  /**
   * Pick a destination that no existing file and no in-flight download uses.
   * Without this, adding the same link twice at once made two tasks share one
   * .tfpart file and corrupt each other.
   */
  claimDest(desired, taskId) {
    const dir = path.dirname(desired);
    const ext = path.extname(desired);
    const stem = path.basename(desired, ext);
    let candidate = desired;
    for (let i = 2; i < 10000; i += 1) {
      if (!this.claims.has(candidate.toLowerCase()) && !fs.existsSync(candidate)) break;
      candidate = path.join(dir, `${stem} (${i})${ext}`);
    }
    this.claims.set(candidate.toLowerCase(), taskId);
    return candidate;
  }

  releaseDest(dest) {
    if (dest) this.claims.delete(dest.toLowerCase());
  }

  get(id) {
    return this.tasks.get(id) || null;
  }

  list() {
    return [...this.tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  activeCount() {
    let n = 0;
    for (const t of this.tasks.values()) {
      if (t.state === 'downloading' || t.state === 'probing') n += 1;
    }
    return n;
  }

  /** Start queued tasks while the concurrency budget allows it. */
  schedule() {
    if (this.paused || this._stopping) return;
    const limit = Math.max(1, Number(this.settings.maxActive) || 1);
    if (this.activeCount() >= limit) return;
    for (const task of this.list()) {
      if (this.activeCount() >= limit) break;
      if (task.state === 'queued') task.start();
    }
  }

  pauseTask(id) {
    const task = this.get(id);
    if (!task) return false;
    task.pause();
    this.schedule();
    return true;
  }

  resumeTask(id) {
    const task = this.get(id);
    if (!task) return false;
    if (task.state === 'error' || task.state === 'canceled') {
      task.state = 'queued';
      task.error = null;
      task.emit('update');
    } else {
      task.resume();
    }
    this.schedule();
    return true;
  }

  removeTask(id) {
    const task = this.get(id);
    if (!task) return false;
    task.remove();
    this.tasks.delete(id);
    this.onTaskUpdate(task);
    this.schedule();
    return true;
  }

  cancelTask(id) {
    const task = this.get(id);
    if (!task) return false;
    task.cancel();
    this.schedule();
    return true;
  }

  retryTask(id) {
    const task = this.get(id);
    if (!task) return false;
    task.state = 'queued';
    task.error = null;
    task.written = 0;
    task.segments = [];
    task.dest = null;
    task.emit('update');
    this.schedule();
    return true;
  }

  /** Pause the whole queue (running downloads keep their progress on disk). */
  pauseAll() {
    this.paused = true;
    for (const t of this.tasks.values()) {
      if (t.state === 'downloading' || t.state === 'probing') t.pause();
      if (t.state === 'queued') t.state = 'paused';
    }
    this.broadcast();
  }

  resumeAll() {
    this.paused = false;
    for (const t of this.tasks.values()) {
      if (t.state === 'paused') t.state = 'queued';
      if (t.state === 'error' && this.settings.autoResume) {
        t.state = 'queued';
        t.error = null;
      }
    }
    this.schedule();
    this.broadcast();
  }

  clearFinished() {
    for (const t of this.list()) {
      if (t.state === 'completed' || t.state === 'canceled') {
        this.tasks.delete(t.id);
      }
    }
    this.broadcast();
  }

  /* ------------------------------------------------------------------ */
  /* settings + persistence                                             */
  /* ------------------------------------------------------------------ */

  updateSettings(patch = {}) {
    const next = { ...this.settings, ...patch };
    next.connections = clampInt(next.connections, 1, 32, 8);
    next.maxActive = clampInt(next.maxActive, 1, 16, 3);
    next.speedLimitKBps = Math.max(0, Number(next.speedLimitKBps) || 0);
    next.retries = clampInt(next.retries, 0, 10, 3);
    next.autoResume = Boolean(next.autoResume);
    next.insecure = Boolean(next.insecure);
    next.proxy = normalizeProxySetting(next.proxy);
    if (typeof next.downloadDir !== 'string' || !next.downloadDir.trim()) {
      next.downloadDir = DEFAULT_SETTINGS.downloadDir;
    }
    next.downloadDir = path.resolve(next.downloadDir);
    this.settings = next;
    this.bucket.setRate(this.settings.speedLimitKBps * 1024);
    try {
      fs.mkdirSync(this.settings.downloadDir, { recursive: true });
    } catch {
      /* keep the previous directory usable */
    }
    this.saveNow();
    this.schedule();
    this.broadcast();
    return this.settings;
  }

  onTaskUpdate(task) {
    this.scheduleSave();
    this.broadcast(task);
  }

  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 600);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  saveNow() {
    const payload = {
      version: 1,
      settings: this.settings,
      savedAt: new Date().toISOString(),
      tasks: this.list().map((t) => ({
        id: t.id,
        url: t.url,
        dir: t.dir,
        filename: t.requestedName || t.filename,
        connections: t.connections,
        headers: t.headers,
        insecure: t.insecure,
        proxy: t.proxy,
        auth: t.auth,
        dest: t.dest,
        size: t.size,
        ranges: t.ranges,
        contentType: t.contentType,
        etag: t.etag,
        lastModified: t.lastModified,
        md5: t.md5,
        sha256: t.sha256,
        segments: t.segments.map((s) => ({ start: s.start, end: s.end, done: s.done })),
        written: t.written,
        // A task that was mid-flight goes back to the queue on restart.
        state: t.state === 'downloading' || t.state === 'probing' ? 'queued' : t.state,
        error: t.error,
        createdAt: t.createdAt,
        completedAt: t.completedAt,
      })),
    };
    try {
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch {
      /* persistence is best-effort */
    }
  }

  restore() {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return;
    }
    if (!payload || !Array.isArray(payload.tasks)) return;
    if (payload.settings) {
      this.settings = { ...DEFAULT_SETTINGS, ...payload.settings };
      this.bucket.setRate(this.settings.speedLimitKBps * 1024);
    }

    for (const saved of payload.tasks) {
      let task = null;
      const claim = (desired) => this.claimDest(desired, task ? task.id : null);
      const release = () => {
        if (task && task.dest) this.releaseDest(task.dest);
      };
      task = new DownloadTask({
        id: saved.id,
        url: saved.url,
        dir: saved.dir,
        filename: saved.filename,
        connections: saved.connections,
        headers: saved.headers,
        insecure: saved.insecure,
        retries: this.settings.retries,
        userAgent: this.settings.userAgent || undefined,
        bucket: this.bucket,
        proxy: saved.proxy || this.settings.proxy,
        auth: saved.auth || null,
        env: this.settings.env || process.env,
        state: saved.state,
        createdAt: saved.createdAt,
        completedAt: saved.completedAt,
        claim,
        releaseClaim: release,
      });
      task.dest = saved.dest || null;
      if (task.dest) {
        task.partPath = `${saved.dest}.tfpart`;
        task.metaPath = `${saved.dest}.tfmeta`;
      }
      task.size = saved.size ?? null;
      task.ranges = Boolean(saved.ranges);
      task.contentType = saved.contentType || null;
      task.etag = saved.etag || null;
      task.lastModified = saved.lastModified || null;
      task.md5 = saved.md5 || null;
      task.sha256 = saved.sha256 || null;
      task.segments = Array.isArray(saved.segments)
        ? saved.segments.map((s) => ({ start: s.start, end: s.end, done: Number(s.done) || 0 }))
        : [];
      task.written = Number(saved.written) || task.totalDone();
      task.error = saved.error || null;

      // A file that vanished should not claim to be complete.
      if (task.state === 'completed' && task.dest && !fs.existsSync(task.dest)) {
        task.state = 'error';
        task.error = 'The downloaded file was moved or deleted';
      }
      if (task.state === 'queued' && !this.settings.autoResume) task.state = 'paused';

      // Keep unfinished names reserved so a new identical link does not land
      // on top of a part file that is still being resumed.
      if (task.dest && ['queued', 'probing', 'downloading', 'paused', 'error'].includes(task.state)) {
        this.claims.set(task.dest.toLowerCase(), task.id);
      }

      task.on('update', () => this.onTaskUpdate(task));
      task.on('update', () => this.schedule());
      this.tasks.set(task.id, task);
    }
    this.broadcast();
  }

  /* ------------------------------------------------------------------ */
  /* stats + events                                                     */
  /* ------------------------------------------------------------------ */

  tick() {
    const now = Date.now();
    let written = 0;
    for (const t of this.tasks.values()) {
      if (t.state === 'downloading') {
        written += t.written;
        if (now - (t._sampleAt || 0) >= 500) {
          const prev = t._sampleWritten ?? t.written;
          t.speed = Math.max(0, ((t.written - prev) / (now - (t._sampleAt || now - 500))) * 1000);
          t._sampleAt = now;
          t._sampleWritten = t.written;
        }
      } else {
        t.speed = 0;
      }
    }
    const dt = (now - this._lastSample.at) / 1000;
    if (dt > 0) this.globalSpeed = Math.max(0, (written - this._lastSample.written) / dt);
    this._lastSample = { at: now, written };
    this.broadcast();
  }

  broadcast() {
    this.emit('state', this.snapshot());
  }

  snapshot() {
    const tasks = this.list().map((t) => t.toJSON());
    const totals = {
      downloading: 0,
      queued: 0,
      paused: 0,
      completed: 0,
      error: 0,
      bytesWritten: 0,
      bytesTotal: 0,
    };
    for (const t of tasks) {
      if (totals[t.state] != null) totals[t.state] += 1;
      totals.bytesWritten += t.written || 0;
      if (t.size) totals.bytesTotal += t.size;
    }
    return {
      paused: this.paused,
      settings: this.settings,
      globalSpeed: this.globalSpeed,
      tasks,
      totals,
      platform: process.platform,
    };
  }
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

module.exports = { DownloadManager, DEFAULT_SETTINGS, dataDir };
