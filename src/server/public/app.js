'use strict';

const $ = (sel) => document.querySelector(sel);

const els = {
  urlInput: $('#urlInput'),
  addForm: $('#addForm'),
  addBtn: $('#addBtn'),
  taskList: $('#taskList'),
  empty: $('#empty'),
  dirHint: $('#dirHint'),
  engineHint: $('#engineHint'),
  globalSpeed: $('#globalSpeed'),
  activeCount: $('#activeCount'),
  dataTotal: $('#dataTotal'),
  pauseAllBtn: $('#pauseAllBtn'),
  resumeAllBtn: $('#resumeAllBtn'),
  openDirBtn: $('#openDirBtn'),
  settingsBtn: $('#settingsBtn'),
  clearBtn: $('#clearBtn'),
  drawer: $('#settingsDrawer'),
  closeSettings: $('#closeSettings'),
  settingsForm: $('#settingsForm'),
  resetSettings: $('#resetSettings'),
  toasts: $('#toasts'),
  setDir: $('#setDir'),
  setConnections: $('#setConnections'),
  setMaxActive: $('#setMaxActive'),
  setSpeed: $('#setSpeed'),
  setRetries: $('#setRetries'),
  setProxy: $('#setProxy'),
  setAutoResume: $('#setAutoResume'),
  setInsecure: $('#setInsecure'),
  connVal: $('#connVal'),
  maxVal: $('#maxVal'),
};

const state = {
  tasks: [],
  filter: 'all',
  settings: null,
  rows: new Map(),
};

/* -------------------------------------------------------------- formatting */

function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

function fmtSpeed(bps) {
  return bps > 0 ? `${fmtBytes(bps)}/s` : '—';
}

function fmtEta(task) {
  if (task.state === 'completed') return 'done';
  if (!task.size || !task.speed) return '—';
  const left = task.size - task.written;
  if (left <= 0) return '0s';
  const s = left / task.speed;
  if (!Number.isFinite(s) || s <= 0 || s > 86400 * 7) return '—';
  if (s < 60) return `${Math.ceil(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url; }
}

function extOf(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name || '');
  return m ? m[1].toLowerCase() : 'file';
}

/** Last path segment of a URL, decoded — used as a name before probing ends. */
function urlBasename(raw) {
  try {
    const u = new URL(raw);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : hostOf(raw);
  } catch {
    return raw;
  }
}

const STATE_LABEL = {
  queued: 'queued',
  probing: 'probing',
  downloading: 'downloading',
  paused: 'paused',
  completed: 'done',
  error: 'failed',
  canceled: 'canceled',
};

/* ------------------------------------------------------------------ toasts */

function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'error' : ''}`;
  el.textContent = message;
  els.toasts.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease, transform .25s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, kind === 'error' ? 5200 : 2600);
}

/* --------------------------------------------------------------------- api */

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  let body = null;
  try { body = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status})`);
  return body;
}

/* ------------------------------------------------------------------ render */

function rowFor(task) {
  let row = state.rows.get(task.id);
  if (row) return row;

  const el = document.createElement('article');
  el.className = 'task';
  el.dataset.id = task.id;
  el.innerHTML = `
    <div class="task-icon"><span class="ic-ext">file</span></div>
    <div class="task-main">
      <div class="task-title">
        <span class="task-name"></span>
        <span class="task-state"></span>
      </div>
      <div class="task-sub">
        <span class="host"></span>
      </div>
      <div class="bar"><div class="bar-fill"></div></div>
      <div class="task-meta">
        <span class="m-pct"></span>
        <span class="m-size"></span>
        <span class="m-speed"></span>
        <span class="m-eta"></span>
        <span class="m-conn"></span>
        <span class="m-check"></span>
      </div>
    </div>
    <div class="task-actions"></div>`;

  row = {
    el,
    name: el.querySelector('.task-name'),
    stateEl: el.querySelector('.task-state'),
    host: el.querySelector('.host'),
    fill: el.querySelector('.bar-fill'),
    size: el.querySelector('.m-size'),
    pct: el.querySelector('.m-pct'),
    check: el.querySelector('.m-check'),
    speed: el.querySelector('.m-speed'),
    eta: el.querySelector('.m-eta'),
    conn: el.querySelector('.m-conn'),
    actions: el.querySelector('.task-actions'),
    ext: el.querySelector('.ic-ext'),
    last: {},
  };
  state.rows.set(task.id, row);
  return row;
}

function actionsFor(task) {
  const buttons = [];
  if (task.state === 'downloading' || task.state === 'probing' || task.state === 'queued') {
    buttons.push(['pause', 'Pause', iconPause()]);
  }
  if (task.state === 'paused') {
    buttons.push(['resume', 'Resume', iconPlay()]);
  }
  if (task.state === 'error' || task.state === 'canceled') {
    buttons.push(['retry', 'Retry', iconRetry()]);
  }
  if (task.state === 'completed') {
    buttons.push(['open', 'Open file', iconOpen()]);
    buttons.push(['reveal', 'Show in folder', iconFolder()]);
  }
  if (task.state === 'paused' || task.state === 'error') {
    buttons.push(['cancel', 'Remove and delete partial file', iconClose(), true]);
  } else if (task.state !== 'completed') {
    buttons.push(['cancel', 'Cancel', iconClose(), true]);
  } else {
    buttons.push(['remove', 'Remove from list', iconClose(), true]);
  }
  return buttons;
}

const iconPause = () => `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><rect x="7" y="5" width="3.6" height="14" rx="1.2"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.2"/></svg>`;
const iconPlay = () => `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M8 5.6c0-.8.9-1.3 1.6-.9l8 5.9c.6.4.6 1.3 0 1.7l-8 5.9c-.7.5-1.6 0-1.6-.8z"/></svg>`;
const iconRetry = () => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/></svg>`;
const iconClose = () => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>`;
const iconOpen = () => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>`;
const iconFolder = () => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"/></svg>`;

function renderTask(task, visibleIndex) {
  const row = rowFor(task);
  const { el } = row;

  if (row.last.filename !== task.filename) {
    // A failed probe has no name yet: still show something recognisable.
    const fallback = ['error', 'paused', 'canceled'].includes(task.state)
      ? urlBasename(task.url)
      : 'Resolving name…';
    row.name.textContent = task.filename || fallback;
    row.name.title = task.filename || task.url;
    row.ext.textContent = extOf(task.filename || urlBasename(task.url)).slice(0, 4);
    row.last.filename = task.filename;
  }
  if (row.last.url !== task.url) {
    row.host.textContent = hostOf(task.url);
    row.host.title = task.url;
    row.last.url = task.url;
  }

  const label = STATE_LABEL[task.state] || task.state;
  if (row.last.state !== task.state) {
    row.stateEl.textContent = label;
    row.stateEl.className = `task-state ${task.state}`;
    el.classList.toggle('is-done', task.state === 'completed');
    el.classList.toggle('is-error', task.state === 'error');
    row.last.state = task.state;
    row.last.actions = '';
  }

  if (row.last.actions !== task.state) {
    row.actions.innerHTML = '';
    for (const [action, title, svg, danger] of actionsFor(task)) {
      const btn = document.createElement('button');
      btn.className = `ta ${danger ? 'danger' : ''}`;
      btn.dataset.action = action;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.innerHTML = svg;
      row.actions.appendChild(btn);
    }
    row.last.actions = task.state;
  }

  const pct = task.state === 'completed' ? 1 : Math.max(0, Math.min(1, task.progress || 0));
  const indeterminate = task.state === 'probing' || (task.state === 'downloading' && !task.size);
  row.fill.classList.toggle('indeterminate', indeterminate);
  if (!indeterminate) {
    const width = `${(pct * 100).toFixed(2)}%`;
    if (row.last.width !== width) {
      row.fill.style.width = width;
      row.last.width = width;
    }
  }

  const pctText = task.size ? `${(pct * 100).toFixed(1)}%` : '';
  if (row.last.pct !== pctText) {
    row.pct.textContent = pctText;
    row.pct.hidden = !pctText;
    row.last.pct = pctText;
  }

  const sizeText = task.size
    ? `${fmtBytes(task.written)} / ${fmtBytes(task.size)}`
    : `${fmtBytes(task.written)} downloaded`;
  if (row.last.size !== sizeText) { row.size.textContent = sizeText; row.last.size = sizeText; }

  const speedText =
    task.state === 'error' ? task.error || 'failed' : task.state === 'completed' || !task.speed ? '' : fmtSpeed(task.speed);
  if (row.last.speedText !== speedText) {
    row.speed.textContent = speedText;
    row.speed.className = task.state === 'error' ? 'm-speed err' : 'm-speed';
    row.speed.hidden = !speedText;
    row.last.speedText = speedText;
  }

  const eta = fmtEta(task);
  const etaText = task.state === 'completed' || eta === '—' ? '' : `eta ${eta}`;
  if (row.last.eta !== etaText) {
    row.eta.textContent = etaText;
    row.eta.hidden = !etaText;
    row.last.eta = etaText;
  }

  const connText = task.connections > 1 ? `${task.connections} conn` : '1 conn';
  if (row.last.conn !== connText) { row.conn.textContent = connText; row.last.conn = connText; }

  // Origin-advertised digest, checked by the engine after the transfer.
  const check = task.checksum;
  const checkText = check && check.ok ? `✔ ${check.algo}` : '';
  if (row.last.check !== checkText) {
    row.check.textContent = checkText;
    row.check.className = 'm-check ok';
    row.check.hidden = !checkText;
    row.last.check = checkText;
  }

  el.dataset.state = task.state;
  el.style.order = String(visibleIndex);
}

function matchesFilter(task) {
  switch (state.filter) {
    case 'active': return ['downloading', 'probing', 'queued', 'paused'].includes(task.state);
    case 'completed': return task.state === 'completed';
    case 'error': return task.state === 'error' || task.state === 'canceled';
    default: return true;
  }
}

function render() {
  const visible = state.tasks.filter(matchesFilter);
  const seen = new Set();

  visible.forEach((task, index) => {
    seen.add(task.id);
    const row = rowFor(task);
    if (row.el.parentNode !== els.taskList) els.taskList.appendChild(row.el);
    renderTask(task, index);
  });

  for (const [id, row] of state.rows) {
    if (!seen.has(id)) {
      row.el.remove();
      state.rows.delete(id);
    }
  }

  els.empty.hidden = state.tasks.length > 0;
  els.taskList.style.display = state.tasks.length ? '' : 'none';
}

function renderStats(snapshot) {
  els.globalSpeed.textContent = fmtSpeed(snapshot.globalSpeed);
  els.activeCount.textContent = String(snapshot.totals.downloading || 0);
  els.dataTotal.textContent = fmtBytes(snapshot.totals.bytesWritten || 0);
  els.pauseAllBtn.disabled = Boolean(snapshot.paused);
  els.resumeAllBtn.disabled = !snapshot.paused && (snapshot.totals.queued + snapshot.totals.paused) === 0;
}

function applySnapshot(snapshot) {
  if (!snapshot) return;
  state.tasks = snapshot.tasks || [];
  state.settings = snapshot.settings;
  renderStats(snapshot);
  render();
  renderSettingsHint();
}

function renderSettingsHint() {
  if (!state.settings) return;
  els.dirHint.textContent = state.settings.downloadDir;
  els.dirHint.title = state.settings.downloadDir;
  const limit = state.settings.speedLimitKBps
    ? ` · limit ${state.settings.speedLimitKBps} KB/s`
    : '';
  els.engineHint.textContent = `${state.settings.connections} connections/file · ${state.settings.maxActive} at once${limit}`;
}

/* ----------------------------------------------------------------- actions */

async function act(id, action) {
  try {
    const res = await api(`/api/downloads/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' });
    if (res && res.state) applySnapshot(res.state);
  } catch (err) {
    toast(err.message, 'error');
  }
}

els.taskList.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.closest('.task').dataset.id;
  act(id, btn.dataset.action);
});

els.addForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const raw = els.urlInput.value.trim();
  if (!raw) return;
  const urls = raw.split(/\s+/).filter((u) => /^https?:\/\//i.test(u));
  if (!urls.length) {
    toast('That does not look like an http(s) link', 'error');
    return;
  }
  els.addBtn.disabled = true;
  try {
    const res = await api('/api/downloads', { method: 'POST', body: JSON.stringify({ urls }) });
    applySnapshot(res.state);
    els.urlInput.value = '';
    toast(urls.length === 1 ? 'Download queued' : `${urls.length} downloads queued`);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    els.addBtn.disabled = false;
    els.urlInput.focus();
  }
});

els.pauseAllBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/queue', { method: 'POST', body: JSON.stringify({ action: 'pauseAll' }) });
    applySnapshot(res.state);
    toast('Queue paused');
  } catch (err) { toast(err.message, 'error'); }
});

els.resumeAllBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/queue', { method: 'POST', body: JSON.stringify({ action: 'resumeAll' }) });
    applySnapshot(res.state);
    toast('Queue resumed');
  } catch (err) { toast(err.message, 'error'); }
});

els.openDirBtn.addEventListener('click', () => {
  api('/api/queue', { method: 'POST', body: JSON.stringify({ action: 'revealDir' }) }).catch(() => {});
});

els.clearBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/queue', { method: 'POST', body: JSON.stringify({ action: 'clearFinished' }) });
    applySnapshot(res.state);
  } catch (err) { toast(err.message, 'error'); }
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c === chip));
    state.filter = chip.dataset.filter;
    render();
  });
});

/* ----------------------------------------------------------------- drawer */

function openSettings() {
  const s = state.settings;
  if (s) {
    els.setDir.value = s.downloadDir;
    els.setConnections.value = s.connections;
    els.setMaxActive.value = s.maxActive;
    els.setSpeed.value = s.speedLimitKBps;
    els.setRetries.value = s.retries;
    els.setProxy.value = s.proxy || 'auto';
    els.setAutoResume.checked = s.autoResume;
    els.setInsecure.checked = s.insecure;
    els.connVal.textContent = s.connections;
    els.maxVal.textContent = s.maxActive;
  }
  els.drawer.hidden = false;
  els.setDir.focus();
}

function closeSettings() { els.drawer.hidden = true; }

els.settingsBtn.addEventListener('click', openSettings);
els.closeSettings.addEventListener('click', closeSettings);
els.drawer.addEventListener('click', (event) => {
  if (event.target === els.drawer) closeSettings();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !els.drawer.hidden) closeSettings();
});

els.setConnections.addEventListener('input', () => { els.connVal.textContent = els.setConnections.value; });
els.setMaxActive.addEventListener('input', () => { els.maxVal.textContent = els.setMaxActive.value; });

els.resetSettings.addEventListener('click', () => {
  els.setConnections.value = 8;
  els.setMaxActive.value = 3;
  els.setSpeed.value = 0;
  els.setRetries.value = 3;
  els.setProxy.value = 'auto';
  els.setAutoResume.checked = true;
  els.setInsecure.checked = false;
  els.connVal.textContent = '8';
  els.maxVal.textContent = '3';
});

els.settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const res = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        downloadDir: els.setDir.value,
        connections: Number(els.setConnections.value),
        maxActive: Number(els.setMaxActive.value),
        speedLimitKBps: Number(els.setSpeed.value) || 0,
        retries: Number(els.setRetries.value),
        proxy: els.setProxy.value || 'auto',
        autoResume: els.setAutoResume.checked,
        insecure: els.setInsecure.checked,
      }),
    });
    applySnapshot(res.state);
    closeSettings();
    toast('Settings saved');
  } catch (err) {
    toast(err.message, 'error');
  }
});

/* ------------------------------------------------------------- live stream */

function connectStream() {
  const source = new EventSource('/api/events');
  source.onmessage = (event) => {
    try {
      applySnapshot(JSON.parse(event.data));
    } catch { /* ignore malformed frame */ }
  };
  source.onerror = () => {
    source.close();
    setTimeout(connectStream, 2000);
  };
}

api('/api/state').then(applySnapshot).catch((err) => toast(err.message, 'error'));
connectStream();
els.urlInput.focus();
