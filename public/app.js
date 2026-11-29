/* BotPanel frontend */
'use strict';

const $app = document.getElementById('app');

const state = {
  user: null,
  bots: [],
  plan: null,
  isAdmin: false,
  brand: 'BotPanel',
  system: null,
  botStats: {},
  ws: null,
  wsAlive: false,
  currentBot: null,
  consoleLines: [],
  currentPath: '.',
  editorFile: null,
  envRows: [],
};

/* ---------------- helpers ---------------- */

async function api(path, opts = {}) {
  const init = {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
  };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await fetch('/api' + path, init);
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)}${units[i]}`;
}

function fmtUptime(s) {
  if (!s) return '—';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById('toasts').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

async function handle(promise, okMsg) {
  try {
    const data = await promise;
    if (okMsg) toast(okMsg, 'success');
    return data;
  } catch (err) {
    toast(err.message, 'error');
    throw err;
  }
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour12: false });
}

/* ---------------- websocket ---------------- */

function connectWs() {
  if (state.ws) { try { state.ws.close(); } catch {} }
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    state.wsAlive = true;
    const ids = state.bots.map((b) => b.id);
    if (ids.length) ws.send(JSON.stringify({ type: 'subscribe', botIds: ids, withHistory: false }));
  };
  ws.onclose = () => {
    state.wsAlive = false;
    if (state.user) setTimeout(connectWs, 3000);
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'stats') {
      state.botStats = msg.bots || {};
      state.system = msg.system || state.system;
      updateLiveStats();
    } else if (msg.type === 'status') {
      const bot = state.bots.find((b) => b.id === msg.botId);
      if (bot) { bot.status = msg.status; updateBotStatusUI(msg.botId); }
      if (state.currentBot && state.currentBot.id === msg.botId) {
        state.currentBot.status = msg.status;
        updateBotStatusUI(msg.botId);
      }
    } else if (msg.type === 'logs' && state.currentBot && msg.botId === state.currentBot.id) {
      for (const line of msg.lines || []) appendConsoleLine(line);
    }
  };
}

function subscribeBot(botId, withHistory) {
  if (state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify({ type: 'subscribe', botIds: [botId], botId, withHistory }));
  }
}

function updateBotStatusUI(botId) {
  const bot = state.bots.find((b) => b.id === botId) || state.currentBot;
  if (!bot) return;
  document.querySelectorAll(`[data-status-dot="${botId}"]`).forEach((el) => { el.className = `dot ${bot.status}`; });
  document.querySelectorAll(`[data-bot-card="${botId}"] .btn[data-action]`).forEach((btn) => {
    if (btn.dataset.action === 'start') btn.disabled = bot.status === 'running';
    if (btn.dataset.action === 'stop') btn.disabled = bot.status !== 'running';
  });
}

function updateLiveStats() {
  for (const bot of state.bots) {
    const st = state.botStats[bot.id];
    const cpu = document.querySelector(`[data-bot-cpu="${bot.id}"]`);
    const mem = document.querySelector(`[data-bot-mem="${bot.id}"]`);
    if (cpu) cpu.textContent = st && bot.status === 'running' ? `${st.cpu}%` : '—';
    if (mem) mem.textContent = st && bot.status === 'running' ? `${st.mem}MB` : '—';
  }
  const cur = state.currentBot;
  if (cur) {
    const st = state.botStats[cur.id];
    const cpuBar = document.getElementById('res-cpu-bar');
    const memBar = document.getElementById('res-mem-bar');
    const diskBar = document.getElementById('res-disk-bar');
    if (cpuBar) {
      const pct = st && cur.status === 'running' ? st.cpu : 0;
      const limit = cur.cpuPercent || 100;
      cpuBar.style.width = `${Math.min(100, (pct / limit) * 100)}%`;
      const cpuText = document.getElementById('res-cpu-text');
      if (cpuText) cpuText.textContent = `${pct}% / ${(limit / 100).toFixed(1)} core`;
    }
    if (memBar) {
      const mem = st && cur.status === 'running' ? st.mem : 0;
      if (cur.maxMemoryMB) memBar.style.width = `${Math.min(100, (mem / cur.maxMemoryMB) * 100)}%`;
      const memText = document.getElementById('res-mem-text');
      if (memText) memText.textContent = `${mem ? mem + 'MB' : '—'} / ${cur.maxMemoryMB || '∞'} MB`;
    }
    if (diskBar && cur.storageMB) {
      diskBar.style.width = `${Math.min(100, ((cur.diskUsed || 0) / (cur.storageMB * 1024 * 1024)) * 100)}%`;
      const diskText = document.getElementById('res-disk-text');
      if (diskText) diskText.textContent = `${fmtBytes(cur.diskUsed || 0)} / ${cur.storageMB} MB`;
    }
  }
  const sys = state.system;
  if (!sys) return;
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  set('sys-cpu', `${sys.cpuPercent ?? 0}%`);
  set('sys-mem', `${fmtBytes(sys.memUsed)} / ${fmtBytes(sys.memTotal)}`);
  set('sys-disk', sys.disk ? `${fmtBytes(sys.disk.total - sys.disk.free)} / ${fmtBytes(sys.disk.total)}` : '—');
  set('sys-uptime', fmtUptime(sys.uptime));
  const memBar = document.getElementById('sys-mem-bar');
  if (memBar && sys.memTotal) memBar.style.width = `${Math.min(100, (sys.memUsed / sys.memTotal) * 100)}%`;
  const cpuBar = document.getElementById('sys-cpu-bar');
  if (cpuBar) cpuBar.style.width = `${Math.min(100, sys.cpuPercent ?? 0)}%`;
}

/* ---------------- router ---------------- */

window.addEventListener('hashchange', route);

async function route() {
  if (!state.user) { renderLogin(); return; }
  const hash = location.hash || '#/';
  const botMatch = hash.match(/^#\/bot\/([a-f0-9-]+)/);

  if (botMatch) {
    const bot = state.bots.find((b) => b.id === botMatch[1]);
    if (!bot) { location.hash = '#/'; return; }
    renderBotPage(bot);
  } else if (hash === '#/admin' && state.user.role === 'admin') {
    renderAdmin();
  } else {
    renderDashboard();
  }
}

/* ---------------- login ---------------- */

function renderLogin(message) {
  $app.innerHTML = `
    <div class="login-wrap"><div class="login-card">
      <div class="panel">
        <h1>🤖 BotPanel</h1>
        <div class="sub">Sign in to manage your bots</div>
        <form id="login-form">
          <label>Username</label>
          <input name="username" autocomplete="username" autofocus />
          <label>Password</label>
          <input name="password" type="password" autocomplete="current-password" />
          <div class="error" id="login-error">${esc(message || '')}</div>
          <button class="btn primary" style="width:100%;margin-top:6px" type="submit">Sign in</button>
        </form>
      </div>
    </div></div>`;
  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const data = await api('/auth/login', { method: 'POST', body: { username: fd.get('username'), password: fd.get('password') } });
      state.user = data.user;
      await loadBots();
      connectWs();
      location.hash = '#/';
      route();
    } catch (err) {
      document.getElementById('login-error').textContent = err.message;
    }
  });
}

/* ---------------- shell ---------------- */

function shell(content) {
  $app.innerHTML = `
    <nav class="nav">
      <a class="logo" href="#/">🤖 ${esc(state.brand)}</a>
      <a class="navlink" href="#/">Dashboard</a>
      ${state.user.role === 'admin' ? '<a class="navlink" href="#/admin">Admin</a>' : ''}
      <div class="spacer"></div>
      <span class="user">${esc(state.user.username)}${state.user.role === 'admin' ? ' · admin' : ''}</span>
      <button class="btn small" id="logout-btn">Log out</button>
    </nav>
    <div class="container">${content}</div>`;

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }
    location.hash = '';
    renderLogin();
  });
}

/* ---------------- dashboard ---------------- */

async function loadBots() {
  const data = await api('/bots');
  state.bots = data.bots;
  try {
    const p = await api('/bots/plan/summary');
    state.plan = p.plan;
    state.isAdmin = p.isAdmin;
  } catch {}
}

async function refreshSystem() {
  try {
    const data = await api('/admin/system');
    state.system = data.system;
    state.botStats = { ...state.botStats, ...data.bots };
    updateLiveStats();
  } catch {}
}

async function renderDashboard() {
  await loadBots().catch(() => {});
  const isAdmin = state.user.role === 'admin';
  const atLimit = !isAdmin && state.plan && state.bots.length >= (state.plan.maxBotsPerUser || 1);
  const cards = state.bots.map(botCard).join('');

  shell(`
    <div class="page-title">
      <h1>Your Bots</h1>
      <div class="spacer" style="flex:1"></div>
      ${atLimit ? `<span class="badge accent">Plan limit reached — ${state.plan?.maxBotsPerUser || 1} server per person</span>` : '<button class="btn primary" id="new-bot-btn">＋ New Bot</button>'}
    </div>
    <div class="sysbar">
      <div class="sysitem"><div class="label">CPU</div><div class="value" id="sys-cpu">—</div><div class="bar"><div id="sys-cpu-bar"></div></div></div>
      <div class="sysitem"><div class="label">Memory</div><div class="value" id="sys-mem">—</div><div class="bar"><div id="sys-mem-bar"></div></div></div>
      <div class="sysitem"><div class="label">Disk</div><div class="value" id="sys-disk">—</div></div>
      <div class="sysitem"><div class="label">Server uptime</div><div class="value" id="sys-uptime">—</div></div>
    </div>
    ${state.bots.length ? `<div class="botgrid">${cards}</div>` : `
      <div class="empty">
        <h3>No bots yet</h3>
        <p>Create your first Discord bot — you'll get a file manager, live console,<br/>one-click dependency install and auto-restart.</p>
        <button class="btn primary mt" id="new-bot-btn2">＋ Create your first bot</button>
      </div>`}
    ${isAdmin ? `<p class="muted" style="margin-top:22px;font-size:13px">Showing all ${state.bots.length} bot(s) on this server (admin view).</p>` : ''}
  `);

  document.getElementById('new-bot-btn')?.addEventListener('click', newBotModal);
  document.getElementById('new-bot-btn2')?.addEventListener('click', newBotModal);
  bindBotActions();
  if (!state.wsAlive) connectWs();
  refreshSystem();
}

function botCard(bot) {
  const st = state.botStats[bot.id];
  const running = bot.status === 'running';
  const diskText = bot.diskUsed != null ? fmtBytes(bot.diskUsed) : '';
  return `
    <div class="botcard" data-bot-card="${bot.id}">
      <div class="head">
        <span class="dot ${bot.status}" data-status-dot="${bot.id}"></span>
        <span class="name" data-goto="${bot.id}">${esc(bot.name)}</span>
        ${bot.discordApp ? `<span class="badge accent" title="Verified Discord bot">@${esc(bot.discordApp.username)}</span>` : ''}
      </div>
      <div class="meta">
        <span class="badge">${esc(bot.runtime === 'python' ? 'Python' : 'Node.js')}</span>
        <span class="badge">${bot.status}</span>
        ${bot.installing ? '<span class="badge">installing…</span>' : ''}
        ${bot.hasEnv ? '<span class="badge" title="Has environment variables">env</span>' : ''}
      </div>
      <div class="stats">
        <span>CPU <b data-bot-cpu="${bot.id}">${running && st ? `${st.cpu}%` : '—'}</b></span>
        <span>RAM <b data-bot-mem="${bot.id}">${running && st ? `${st.mem}MB` : '—'}</b></span>
        <span>Disk <b>${diskText}${bot.storageMB ? ` / ${bot.storageMB}MB` : ''}</b></span>
      </div>
      <div class="actions">
        <button class="btn small green" data-action="start" data-id="${bot.id}" ${running ? 'disabled' : ''}>Start</button>
        <button class="btn small" data-action="stop" data-id="${bot.id}" ${running ? '' : 'disabled'}>Stop</button>
        <button class="btn small" data-action="restart" data-id="${bot.id}">Restart</button>
        <div class="spacer"></div>
        <button class="btn small" data-goto="${bot.id}">Manage →</button>
      </div>
    </div>`;
}

function bindBotActions() {
  $app.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { action, id } = btn.dataset;
      const labels = { start: 'started', stop: 'stopped', restart: 'restarted' };
      try {
        await handle(api(`/bots/${id}/${action}`, { method: 'POST' }), `Bot ${labels[action]} ✓`);
        setTimeout(loadBotsAndRefreshCards, 600);
      } catch {}
    });
  });
  $app.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => { location.hash = `#/bot/${el.dataset.goto}`; });
  });
}

async function loadBotsAndRefreshCards() {
  await loadBots().catch(() => {});
  if (location.hash && location.hash !== '#/' && !location.hash.startsWith('#/bot')) return;
  if (location.hash === '#/' || location.hash === '') {
    const grid = $app.querySelector('.botgrid');
    if (grid) {
      grid.innerHTML = state.bots.map(botCard).join('');
      bindBotActions();
      updateLiveStats();
    }
  }
  const current = state.currentBot;
  if (current) {
    const fresh = state.bots.find((b) => b.id === current.id);
    if (fresh) state.currentBot = { ...current, ...fresh };
  }
}

/* ---------------- new bot modal ---------------- */

function newBotModal() {
  openModal(`
    <h3>Create a new bot</h3>
    <form id="new-bot-form">
      <label>Bot name</label>
      <input name="name" placeholder="My Awesome Bot" required maxlength="64" />
      <div class="form-row">
        <div>
          <label>Runtime</label>
          <select name="runtime">
            <option value="node">Node.js (discord.js, …)</option>
            <option value="python">Python (discord.py, …)</option>
          </select>
        </div>
        <div>
          <label>Entry file (optional)</label>
          <input name="entry" placeholder="auto: index.js / main.py" />
        </div>
      </div>
      ${state.isAdmin ? '<label>Memory limit in MB (0 = unlimited)</label><input name="maxMemoryMB" type="number" min="0" max="8192" value="512" />' : `<div class="badge accent" style="display:inline-block;padding:6px 12px">Your plan: ${state.plan?.memoryMB ?? 512}MB RAM · ${(state.plan?.cpuPercent ?? 50) / 100} core · ${state.plan?.storageMB ?? 2048}MB storage</div>`}
      <label class="checkbox"><input type="checkbox" name="autoRestart" checked /> Auto-restart if it crashes</label>
      <label class="checkbox"><input type="checkbox" name="autoStart" /> Start automatically when the panel boots</label>
      <div class="modal-actions">
        <button type="button" class="btn" id="modal-cancel">Cancel</button>
        <button type="submit" class="btn primary">Create bot</button>
      </div>
    </form>`);

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('new-bot-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const data = await handle(api('/bots', {
        method: 'POST',
        body: {
          name: fd.get('name'),
          runtime: fd.get('runtime'),
          entry: fd.get('entry') || undefined,
          maxMemoryMB: Number(fd.get('maxMemoryMB')) || 0,
          autoRestart: fd.get('autoRestart') === 'on',
          autoStart: fd.get('autoStart') === 'on',
        },
      }), 'Bot created ✓');
      closeModal();
      await loadBots();
      location.hash = `#/bot/${data.bot.id}`;
    } catch {}
  });
}

function openModal(html) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `<div class="modal">${html}</div>`;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
}

function closeModal() {
  document.querySelectorAll('.modal-overlay').forEach((el) => el.remove());
}

/* ---------------- bot page ---------------- */

function renderBotPage(bot) {
  state.currentBot = bot;
  state.consoleLines = [];
  state.currentPath = '.';
  state.editorFile = null;
  const plan = state.plan || {};

  shell(`
    <div class="page-title">
      <span class="dot ${bot.status}" data-status-dot="${bot.id}" style="width:11px;height:11px"></span>
      <h1>${esc(bot.name)}</h1>
      <span class="badge">${esc(bot.runtime === 'python' ? 'Python' : 'Node.js')}</span>
      <span class="badge" data-status-text="${bot.id}">${bot.status}</span>
      ${bot.discordApp ? `<span class="badge accent">@${esc(bot.discordApp.username)}</span>` : ''}
      <div class="spacer" style="flex:1"></div>
      <button class="btn small green" data-action="start" data-id="${bot.id}">Start</button>
      <button class="btn small" data-action="stop" data-id="${bot.id}">Stop</button>
      <button class="btn small" data-action="restart" data-id="${bot.id}">Restart</button>
      <button class="btn small blue" id="goto-console">Console</button>
      <button class="btn small red" id="reinstall-btn">Reinstall</button>
      <a class="btn small" href="#/">← Back</a>
    </div>

    <div class="panel">
      <h2>Service Information</h2>
      <div class="info-grid">
        <div class="info-item"><div class="ilabel">Service</div><div class="ivalue">Free</div></div>
        <div class="info-item"><div class="ilabel">Server</div><div class="ivalue">${esc(bot.name)}</div></div>
        <div class="info-item"><div class="ilabel">Node</div><div class="ivalue">${esc(bot.runtime === 'python' ? 'Python' : 'Node.js')}</div></div>
        <div class="info-item"><div class="ilabel">Entry file</div><div class="ivalue fmt">${esc(bot.entry)}</div></div>
        <div class="info-item"><div class="ilabel">Created</div><div class="ivalue">${new Date(bot.createdAt).toLocaleDateString()}</div></div>
      </div>
    </div>

    <div class="panel">
      <h2>Resources</h2>
      <div class="res-item"><div class="rline"><span class="rname">CPU</span><span id="res-cpu-text">— / ${((bot.cpuPercent || 100) / 100).toFixed(1)} core</span></div><div class="bar"><div id="res-cpu-bar" style="width:0%"></div></div></div>
      <div class="res-item"><div class="rline"><span class="rname">RAM</span><span id="res-mem-text">— / ${bot.maxMemoryMB || '∞'} MB</span></div><div class="bar"><div id="res-mem-bar" style="width:0%"></div></div></div>
      <div class="res-item"><div class="rline"><span class="rname">Storage</span><span id="res-disk-text">${bot.diskUsed != null ? fmtBytes(bot.diskUsed) : '—'} / ${bot.storageMB || '∞'} MB</span></div><div class="bar"><div id="res-disk-bar" style="width:${bot.storageMB ? Math.min(100, ((bot.diskUsed || 0) / (bot.storageMB * 1024 * 1024)) * 100) : 0}%"></div></div></div>
    </div>

    <div class="tabs">
      <button class="active" data-tab="console">Console</button>
      <button data-tab="files">Files</button>
      <button data-tab="settings">Settings</button>
    </div>
    <div id="tab-content"></div>
  `);

  bindBotActions();
  document.getElementById('goto-console').addEventListener('click', () => {
    $app.querySelectorAll('.tabs button').forEach((b) => b.classList.remove('active'));
    $app.querySelector('[data-tab="console"]').classList.add('active');
    showBotTab('console');
    document.getElementById('tab-content').scrollIntoView({ behavior: 'smooth' });
  });
  document.getElementById('reinstall-btn').addEventListener('click', async () => {
    if (!confirm(`Reinstall "${bot.name}"? ALL files will be wiped and reset to a fresh template.`)) return;
    try {
      await handle(api(`/bots/${bot.id}/reinstall`, { method: 'POST' }), 'Reinstalled ✓');
      route();
    } catch {}
  });
  $app.querySelectorAll('.tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      $app.querySelectorAll('.tabs button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      showBotTab(btn.dataset.tab);
    });
  });
  showBotTab('console');
}

function showBotTab(tab) {
  const bot = state.currentBot;
  const content = document.getElementById('tab-content');
  if (!content || !bot) return;
  if (tab === 'console') renderConsoleTab(content, bot);
  else if (tab === 'files') renderFilesTab(content, bot);
  else renderSettingsTab(content, bot);
}

/* ---------- console tab ---------- */

function renderConsoleTab(container, bot) {
  container.innerHTML = `
    <div class="console-toolbar">
      <span class="muted" style="font-size:13px">Live output — starts streaming automatically</span>
      <div class="spacer"></div>
      <button class="btn small" id="clear-logs">Clear</button>
      <a class="btn small" href="/api/bots/${bot.id}/logs/download" target="_blank">Download log</a>
    </div>
    <div class="console" id="console"></div>`;

  document.getElementById('clear-logs').addEventListener('click', async () => {
    await api(`/bots/${bot.id}/logs`, { method: 'DELETE' }).catch(() => {});
    state.consoleLines = [];
    const el = document.getElementById('console');
    if (el) el.innerHTML = '';
  });

  subscribeBot(bot.id, true);
  api(`/bots/${bot.id}/logs`)
    .then((data) => {
      if (state.currentBot?.id !== bot.id) return;
      for (const line of data.lines || []) appendConsoleLine(line);
    })
    .catch(() => {});
}

function appendConsoleLine(line) {
  state.consoleLines.push(line);
  if (state.consoleLines.length > 1000) state.consoleLines.shift();
  const el = document.getElementById('console');
  if (!el) return;
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  const span = document.createElement('span');
  span.className = `line ${line.stream}`;
  span.innerHTML = `<span class="time">${fmtTime(line.t)}</span>${esc(line.line)}\n`;
  el.appendChild(span);
  while (el.childNodes.length > 1000) el.removeChild(el.firstChild);
  if (nearBottom) el.scrollTop = el.scrollHeight;
}

/* ---------- files tab ---------- */

async function renderFilesTab(container, bot) {
  container.innerHTML = `
    <div class="filebar">
      <span class="crumb" id="crumb"></span>
      <div class="spacer" style="flex:1"></div>
      <button class="btn small" id="new-file-btn">＋ File</button>
      <button class="btn small" id="new-dir-btn">＋ Folder</button>
      <button class="btn small" id="upload-btn">⬆ Upload</button>
      <input type="file" id="upload-input" style="display:none" />
    </div>
    <div class="filelist" id="filelist"><div class="filerow muted">Loading…</div></div>
    <div class="editor" id="editor" style="display:none">
      <div class="editbar">
        <span class="fname" id="editor-name"></span>
        <button class="btn small primary" id="editor-save">Save</button>
        <button class="btn small" id="editor-close">Close</button>
      </div>
      <textarea id="editor-area" spellcheck="false"></textarea>
    </div>`;

  document.getElementById('new-file-btn').addEventListener('click', () => createFilePrompt(bot, false));
  document.getElementById('new-dir-btn').addEventListener('click', () => createFilePrompt(bot, true));
  document.getElementById('upload-btn').addEventListener('click', () => document.getElementById('upload-input').click());
  document.getElementById('upload-input').addEventListener('change', (e) => uploadFile(bot, e.target.files[0]));
  document.getElementById('editor-save').addEventListener('click', () => saveEditor(bot));
  document.getElementById('editor-close').addEventListener('click', closeEditor);

  await loadFileList(bot);
}

async function loadFileList(bot) {
  const crumbEl = document.getElementById('crumb');
  const listEl = document.getElementById('filelist');
  if (!listEl) return;

  const parts = state.currentPath === '.' ? [] : state.currentPath.split('/');
  let crumbHtml = `<a data-path=".">${esc(bot.name)}</a>`;
  let acc = [];
  for (const p of parts) {
    acc.push(p);
    crumbHtml += ` / <a data-path="${esc(acc.join('/'))}">${esc(p)}</a>`;
  }
  if (crumbEl) {
    crumbEl.innerHTML = crumbHtml;
    crumbEl.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => {
      state.currentPath = a.dataset.path;
      closeEditor();
      loadFileList(bot);
    }));
  }

  try {
    const data = await api(`/bots/${bot.id}/files?path=${encodeURIComponent(state.currentPath)}`);
    if (!listEl.isConnected) return;
    if (!data.files.length) {
      listEl.innerHTML = '<div class="filerow muted" style="cursor:default">Empty folder — upload a file or create one above</div>';
      return;
    }
    listEl.innerHTML = data.files.map((f) => `
      <div class="filerow" data-fname="${esc(f.name)}" data-ftype="${f.type}">
        <span class="icon">${f.type === 'dir' ? '📁' : '📄'}</span>
        <span class="fname">${esc(f.name)}</span>
        <span class="fsize">${f.type === 'file' ? fmtBytes(f.size) : ''}</span>
        <button class="btn small red fdel" data-del="${esc(f.name)}">✕</button>
      </div>`).join('');

    listEl.querySelectorAll('.filerow').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.dataset.del) return;
        const name = row.dataset.fname;
        const nextPath = state.currentPath === '.' ? name : `${state.currentPath}/${name}`;
        if (row.dataset.ftype === 'dir') {
          state.currentPath = nextPath;
          closeEditor();
          loadFileList(bot);
        } else {
          openEditor(bot, nextPath);
        }
      });
    });
    listEl.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete "${btn.dataset.del}"? This cannot be undone.`)) return;
        const p = state.currentPath === '.' ? btn.dataset.del : `${state.currentPath}/${btn.dataset.del}`;
        await handle(api(`/bots/${bot.id}/files?path=${encodeURIComponent(p)}`, { method: 'DELETE' }), 'Deleted ✓');
        loadFileList(bot);
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="filerow muted" style="cursor:default">${esc(err.message)}</div>`;
  }
}

async function openEditor(bot, filePath) {
  try {
    const data = await api(`/bots/${bot.id}/files/raw?path=${encodeURIComponent(filePath)}`);
    const editor = document.getElementById('editor');
    if (!editor) return;
    state.editorFile = filePath;
    editor.style.display = 'block';
    document.getElementById('editor-name').textContent = filePath;
    const area = document.getElementById('editor-area');
    area.value = data.content;
    area.classList.remove('dirty');
    area.oninput = () => area.classList.add('dirty');
    editor.scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    toast(err.message, 'error');
  }
}

function closeEditor() {
  state.editorFile = null;
  const editor = document.getElementById('editor');
  if (editor) editor.style.display = 'none';
}

async function saveEditor(bot) {
  if (!state.editorFile) return;
  const area = document.getElementById('editor-area');
  await handle(api(`/bots/${bot.id}/files/raw`, {
    method: 'PUT',
    body: { path: state.editorFile, content: area.value },
  }), 'File saved ✓');
  area.classList.remove('dirty');
}

function createFilePrompt(bot, isDir) {
  const name = prompt(isDir ? 'New folder name:' : 'New file name:');
  if (!name) return;
  const p = state.currentPath === '.' ? name : `${state.currentPath}/${name}`;
  if (isDir) {
    handle(api(`/bots/${bot.id}/files/mkdir`, { method: 'POST', body: { path: p } }), 'Folder created ✓').then(() => loadFileList(bot));
  } else {
    handle(api(`/bots/${bot.id}/files/raw`, { method: 'PUT', body: { path: p, content: '' } }), 'File created ✓').then(() => loadFileList(bot));
  }
}

async function uploadFile(bot, file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const base64 = reader.result.split(',')[1];
    await handle(api(`/bots/${bot.id}/files/upload`, {
      method: 'POST',
      body: { path: state.currentPath, name: file.name, content: base64 },
    }), `Uploaded ${file.name} ✓`);
    loadFileList(bot);
  };
  reader.readAsDataURL(file);
}

/* ---------- settings tab ---------- */

function renderSettingsTab(container, bot) {
  api(`/bots/${bot.id}`)
    .then((data) => {
      if (state.currentBot?.id !== bot.id || !container.isConnected) return;
      Object.assign(bot, data.bot);
      const env = data.env || {};
      state.envRows = Object.entries(env);

      container.innerHTML = `
        <div class="panel">
          <h2>General</h2>
          <form id="settings-form">
            <label>Bot name</label>
            <input name="name" value="${esc(bot.name)}" maxlength="64" />
            <div class="form-row">
              <div>
                <label>Entry file</label>
                <input name="entry" value="${esc(bot.entry)}" class="fmt" />
              </div>
              <div>
                <label>Memory limit MB (0 = unlimited)</label>
                <input name="maxMemoryMB" type="number" min="0" max="8192" value="${bot.maxMemoryMB || 0}" />
              </div>
            </div>
            <label class="checkbox"><input type="checkbox" name="autoRestart" ${bot.autoRestart ? 'checked' : ''} /> Auto-restart on crash</label>
            <label class="checkbox"><input type="checkbox" name="autoStart" ${bot.autoStart ? 'checked' : ''} /> Start on panel boot</label>
            <div class="modal-actions" style="justify-content:flex-start">
              <button type="submit" class="btn primary">Save settings</button>
            </div>
          </form>
        </div>

        <div class="panel">
          <h2>Install packages</h2>
          <p class="muted" style="font-size:13px;margin-bottom:10px">Output goes to the Console tab. Stop the bot first.</p>
          <div class="form-row">
            <div>
              <label>npm (Node.js)</label>
              <div class="envrow"><input id="npm-pkgs" placeholder="discord.js" /><button class="btn small" id="npm-install">Install</button></div>
            </div>
            <div>
              <label>pip (Python)</label>
              <div class="envrow"><input id="pip-pkgs" placeholder="discord.py" /><button class="btn small" id="pip-install">Install</button></div>
            </div>
          </div>
        </div>

        <div class="panel">
          <h2>Environment variables</h2>
          <p class="muted" style="font-size:13px;margin-bottom:10px">Injected into the bot process. Use <span class="fmt">process.env.NAME</span> (Node) or <span class="fmt">os.environ["NAME"]</span> (Python).</p>
          <div id="env-rows"></div>
          <button class="btn small" id="env-add">＋ Add variable</button>
        </div>

        <div class="panel">
          <h2>Discord token</h2>
          <p class="muted" style="font-size:13px;margin-bottom:10px">Verify a bot token against the Discord API. Optionally save it as the <span class="fmt">DISCORD_TOKEN</span> env variable.</p>
          <div class="envrow"><input id="token-input" type="password" placeholder="Paste bot token" /><button class="btn small primary" id="token-verify">Verify</button></div>
          <label class="checkbox"><input type="checkbox" id="token-save" checked /> Save as DISCORD_TOKEN environment variable</label>
          <div id="token-result" class="mt"></div>
        </div>

        <div class="danger-box">
          <h2 style="color:var(--red);font-size:15px;margin-bottom:8px">Danger zone</h2>
          <p class="muted" style="font-size:13px;margin-bottom:12px">Deletes the bot, all of its files and logs. Cannot be undone.</p>
          <button class="btn red" id="delete-bot">Delete this bot</button>
        </div>
      `;

      renderEnvRows();

      document.getElementById('settings-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        await handle(api(`/bots/${bot.id}`, {
          method: 'PATCH',
          body: {
            name: fd.get('name'),
            entry: fd.get('entry'),
            maxMemoryMB: Number(fd.get('maxMemoryMB')) || 0,
            autoRestart: fd.get('autoRestart') === 'on',
            autoStart: fd.get('autoStart') === 'on',
            env: Object.fromEntries(state.envRows.filter(([k]) => k)),
          },
        }), 'Settings saved ✓');
      });

      document.getElementById('npm-install').addEventListener('click', () => installPkgs(bot, 'npm', 'npm-pkgs'));
      document.getElementById('pip-install').addEventListener('click', () => installPkgs(bot, 'pip', 'pip-pkgs'));

      document.getElementById('env-add').addEventListener('click', () => {
        state.envRows.push(['', '']);
        renderEnvRows();
      });

      document.getElementById('token-verify').addEventListener('click', async () => {
        const token = document.getElementById('token-input').value.trim();
        const save = document.getElementById('token-save').checked;
        const result = document.getElementById('token-result');
        if (!token) { toast('Paste a token first', 'error'); return; }
        result.innerHTML = '<span class="muted">Checking with Discord…</span>';
        try {
          const data = await api(`/bots/${bot.id}/verify-token`, { method: 'POST', body: { token, save } });
          result.innerHTML = `<span style="color:var(--green)">✓ Valid token — bot: <b>@${esc(data.app.username)}</b> (ID ${esc(data.app.id)})${data.saved ? ' — saved as DISCORD_TOKEN' : ''}</span>`;
          bot.discordApp = data.app;
        } catch (err) {
          result.innerHTML = `<span style="color:var(--red)">✗ ${esc(err.message)}</span>`;
        }
      });

      document.getElementById('delete-bot').addEventListener('click', async () => {
        if (!confirm(`Really delete "${bot.name}" and ALL of its files? This cannot be undone.`)) return;
        if (prompt(`Type the bot name to confirm deletion:`) !== bot.name) { toast('Name did not match', 'error'); return; }
        await handle(api(`/bots/${bot.id}`, { method: 'DELETE' }), 'Bot deleted');
        await loadBots();
        location.hash = '#/';
      });
    })
    .catch(() => {});
}

function renderEnvRows() {
  const wrap = document.getElementById('env-rows');
  if (!wrap) return;
  wrap.innerHTML = state.envRows.map(([k, v], i) => `
    <div class="envrow">
      <input style="max-width:200px" placeholder="NAME" value="${esc(k)}" data-env-k="${i}" />
      <span class="eq">=</span>
      <input placeholder="value" value="${esc(v)}" data-env-v="${i}" />
      <button class="del" data-env-del="${i}" title="Remove">✕</button>
    </div>`).join('');

  wrap.querySelectorAll('[data-env-k]').forEach((el) => el.addEventListener('input', () => { state.envRows[+el.dataset.envK][0] = el.value; }));
  wrap.querySelectorAll('[data-env-v]').forEach((el) => el.addEventListener('input', () => { state.envRows[+el.dataset.envV][1] = el.value; }));
  wrap.querySelectorAll('[data-env-del]').forEach((el) => el.addEventListener('click', () => {
    state.envRows.splice(+el.dataset.envDel, 1);
    renderEnvRows();
  }));
}

async function installPkgs(bot, kind, inputId) {
  const packages = document.getElementById(inputId).value.trim();
  if (!packages) { toast('Type at least one package name', 'error'); return; }
  try {
    await handle(api(`/bots/${bot.id}/install`, { method: 'POST', body: { kind, packages } }), 'Install started — check the Console tab');
  } catch {}
}

/* ---------------- admin ---------------- */

async function renderAdmin() {
  shell(`
    <div class="page-title"><h1>Admin</h1></div>
    <div class="panel" id="discord-panel">
      <h2>Discord hosting bot</h2>
      <div id="discord-body" class="muted">Loading…</div>
    </div>
    <div class="panel">
      <h2>Users</h2>
      <table id="users-table"><tr><td class="muted">Loading…</td></tr></table>
      <h2 class="mt" style="margin-top:22px">Create user</h2>
      <form id="new-user-form">
        <div class="form-row">
          <div><label>Username</label><input name="username" required /></div>
          <div><label>Password</label><input name="password" type="password" required minlength="6" /></div>
          <div><label>Role</label>
            <select name="role"><option value="user">User</option><option value="admin">Admin</option></select>
          </div>
        </div>
        <button class="btn primary mt" type="submit">Create user</button>
      </form>
      <p class="muted mt" style="font-size:13px">Users can only see and control their own bots. Admins see everything.</p>
    </div>
  `);

  const loadUsers = async () => {
    try {
      const data = await api('/admin/users');
      const table = document.getElementById('users-table');
      if (!table || !table.isConnected) return;
      table.innerHTML = `
        <tr><th>Username</th><th>Role</th><th>Created</th><th></th></tr>
        ${data.users.map((u) => `
          <tr>
            <td>${esc(u.username)}${u.id === state.user.id ? ' <span class="muted">(you)</span>' : ''}</td>
            <td><span class="badge ${u.role === 'admin' ? 'accent' : ''}">${esc(u.role)}</span></td>
            <td class="muted">${new Date(u.createdAt).toLocaleDateString()}</td>
            <td>
              ${u.id !== state.user.id ? `
                <button class="btn small" data-reset-pw="${u.id}">Reset password</button>
                <button class="btn small red" data-del-user="${u.id}">Delete</button>` : ''}
            </td>
          </tr>`).join('')}`;

      table.querySelectorAll('[data-del-user]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('Delete this user and all of their bots?')) return;
          await handle(api(`/admin/users/${btn.dataset.delUser}`, { method: 'DELETE' }), 'User deleted ✓');
          loadUsers();
        });
      });
      table.querySelectorAll('[data-reset-pw]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pw = prompt('New password (min 6 chars):');
          if (!pw) return;
          await handle(api(`/admin/users/${btn.dataset.resetPw}`, { method: 'PATCH', body: { password: pw } }), 'Password updated ✓');
        });
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  document.getElementById('new-user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await handle(api('/admin/users', {
        method: 'POST',
        body: { username: fd.get('username'), password: fd.get('password'), role: fd.get('role') },
      }), 'User created ✓');
      e.target.reset();
      loadUsers();
    } catch {}
  });

  loadUsers();
  refreshSystem();
  loadDiscordSettings();
}

function statusDot(status) {
  const color = { connected: 'var(--green)', connecting: 'var(--orange)', disconnected: 'var(--red)', disabled: 'var(--gray)' }[status] || 'var(--orange)';
  return `<span class="dot" style="background:${color}"></span> <span style="font-size:13px">${esc(status)}${status === 'error' ? ' — check the token' : ''}</span>`;
}

async function loadDiscordSettings() {
  const body = document.getElementById('discord-body');
  if (!body || !body.isConnected) return;
  let data;
  try {
    data = await api('/admin/settings');
  } catch (err) {
    if (body.isConnected) body.innerHTML = `<span style="color:var(--red)">${esc(err.message)}</span>`;
    return;
  }
  if (!body.isConnected) return;
  const d = data.discord;
  const u = data.creationUsage || {};

  body.innerHTML = `
    <p class="muted" style="font-size:13px;margin-bottom:12px">Users run <span class="fmt">/account create</span> on Discord and automatically get a bot server with the same specs (plan below), plus panel login credentials.</p>
    <div class="form-row">
      <div>
        <label>Status</label>
        <div class="mt" style="margin:6px 0 0">${statusDot(d.status)}${d.error ? `<div class="muted fmt" style="margin-top:6px">${esc(d.error)}</div>` : ''}</div>
      </div>
      <div>
        <label>Invite link</label>
        <div style="margin:6px 0 0">${d.inviteUrl ? `<a href="${esc(d.inviteUrl)}" target="_blank" rel="noopener">➕ Add the bot to your Discord server</a>` : '<span class="muted">Save a token first</span>'}</div>
      </div>
    </div>
    <label>Bot token</label>
    <input type="password" id="discord-token" placeholder="${d.tokenSet ? '•••••• saved — leave blank to keep it' : 'Paste your Discord application bot token'}" />
    <label>Panel URL (sent to users in DMs)</label>
    <input id="discord-url" placeholder="http://YOUR_VPS_IP:3000" value="${esc(d.panelUrl || '')}" />
    <div class="form-row mt">
      <div><label>RAM per bot (MB)</label><input id="plan-mem" type="number" min="64" max="8192" value="${d.plan?.memoryMB ?? 512}" /></div>
      <div><label>CPU per bot (% of 1 core)</label><input id="plan-cpu" type="number" min="10" max="800" value="${d.plan?.cpuPercent ?? 50}" /></div>
      <div><label>Storage per bot (MB)</label><input id="plan-disk" type="number" min="128" max="20480" value="${d.plan?.storageMB ?? 2048}" /></div>
      <div><label>Bots per user</label><input id="plan-bots" type="number" min="1" max="10" value="${d.plan?.maxBotsPerUser ?? 1}" /></div>
      <div><label>Auto-restart</label><select id="plan-restart"><option value="yes" ${d.plan?.autoRestart ? 'selected' : ''}>On</option><option value="no" ${d.plan?.autoRestart ? '' : 'selected'}>Off</option></select></div>
    </div>
    <div class="form-row mt">
      <div><label>Max new servers per window (0 = unlimited)</label><input id="create-limit" type="number" min="0" max="10000" value="${d.creationLimit ?? 0}" /></div>
      <div><label>Window length (hours)</label><input id="create-window" type="number" min="1" max="720" value="${d.creationWindowHours ?? 24}" /></div>
      <div><label>Used this window</label><div style="margin:6px 0 0">${u.limit > 0 ? `${u.used ?? 0} / ${u.limit} used — <b>${u.remaining ?? 0} left</b>` : '<span class="muted">Unlimited</span>'}</div></div>
    </div>
    <label class="checkbox"><input type="checkbox" id="discord-enabled" ${d.enabled ? 'checked' : ''} /> Enabled (connect to Discord)</label>
    <div class="modal-actions" style="justify-content:flex-start">
      <button class="btn primary" id="discord-save">Save & connect</button>
      <button class="btn" id="discord-refresh">Refresh status</button>
      <button class="btn" id="discord-reset-limit">Reset creation counter</button>
    </div>`;

  document.getElementById('discord-refresh').addEventListener('click', loadDiscordSettings);
  document.getElementById('discord-reset-limit').addEventListener('click', async () => {
    await handle(api('/admin/reset-creation-limit', { method: 'POST', body: {} }), 'Creation counter reset');
    loadDiscordSettings();
  });
  document.getElementById('discord-save').addEventListener('click', async () => {
    const token = document.getElementById('discord-token').value;
    const payload = {
      discord: {
        enabled: document.getElementById('discord-enabled').checked,
        panelUrl: document.getElementById('discord-url').value,
        plan: {
          memoryMB: Number(document.getElementById('plan-mem').value) || 512,
          cpuPercent: Number(document.getElementById('plan-cpu').value) || 50,
          storageMB: Number(document.getElementById('plan-disk').value) || 2048,
          maxBotsPerUser: Number(document.getElementById('plan-bots').value) || 1,
          autoRestart: document.getElementById('plan-restart').value === 'yes',
        },
        creationLimit: Number(document.getElementById('create-limit').value) || 0,
        creationWindowHours: Number(document.getElementById('create-window').value) || 24,
      },
    };
    if (token.trim()) payload.discord.token = token.trim();
    await handle(api('/admin/settings', { method: 'PUT', body: payload }), 'Saved — bot is connecting…');
    setTimeout(loadDiscordSettings, 2500);
  });
}

/* ---------------- boot ---------------- */

(async function boot() {
  try {
    const brand = await api('/brand');
    state.brand = brand.name || 'BotPanel';
    document.title = state.brand;
  } catch {}
  try {
    const data = await api('/auth/me');
    state.user = data.user;
    await loadBots();
    connectWs();
    route();
  } catch {
    renderLogin();
  }
})();
