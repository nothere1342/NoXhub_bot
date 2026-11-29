import WebSocket from 'ws';
import crypto from 'node:crypto';
import { getDb, saveDb, newId } from './db.js';
import { hashPassword } from './auth.js';
import { botManager } from './runner.js';
import { createBotRecord } from './createbot.js';
import { creationLimitStatus, tryConsumeCreation, resetCreationCount } from './creation-limit.js';
import { config } from './config.js';

const API = 'https://discord.com/api/v10';
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json';
const INTENTS = (1 << 12) | (1 << 15);
const STEP_TIMEOUT = 5 * 60 * 1000;
const OWNER_IDS = new Set((Array.isArray(config.ownerDiscordIds) ? config.ownerDiscordIds : []).map(String));

function isOwner(discordId) {
  return OWNER_IDS.has(String(discordId));
}

let conn = null;
let reconnectTimer = null;
const pending = new Map();

export function discordSettings() {
  const db = getDb();
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!db.settings.discord) {
    db.settings.discord = {
      enabled: false,
      token: '',
      applicationId: '',
      panelUrl: 'http://localhost:3000',
      plan: { memoryMB: 512, cpuPercent: 50, storageMB: 2048, maxBotsPerUser: 1, autoRestart: true },
    };
  }
  if (!db.settings.discord.plan) {
    db.settings.discord.plan = { memoryMB: 512, cpuPercent: 50, storageMB: 2048, maxBotsPerUser: 1, autoRestart: true };
  }
  if (db.settings.discord.plan.cpuPercent === undefined) db.settings.discord.plan.cpuPercent = 50;
  if (db.settings.discord.plan.storageMB === undefined) db.settings.discord.plan.storageMB = 2048;
  return db.settings.discord;
}

export function discordStatus() {
  const s = discordSettings();
  if (!s.enabled || !s.token) return 'disabled';
  return conn ? conn.status : 'disconnected';
}

export function discordError() {
  return conn?.error || null;
}

export function publicDiscordSettings() {
  const s = discordSettings();
  return {
    enabled: s.enabled,
    tokenSet: !!s.token,
    applicationId: s.applicationId,
    panelUrl: s.panelUrl,
    plan: s.plan,
    creationLimit: s.creationLimit ?? 0,
    creationWindowHours: s.creationWindowHours ?? 24,
    status: discordStatus(),
    error: discordError(),
    inviteUrl: s.applicationId
      ? `https://discord.com/oauth2/authorize?client_id=${s.applicationId}&scope=bot+applications.commands&permissions=0`
      : null,
  };
}

function setStatus(status, error = null) {
  if (conn) {
    conn.status = status;
    conn.error = error;
  }
}

function scheduleConnect(delay) {
  const s = discordSettings();
  if (!s.enabled || !s.token || reconnectTimer || conn) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

export function startDiscord() {
  scheduleConnect(300);
}

export function restartDiscord() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (conn) {
    const ws = conn.ws;
    conn = null;
    try {
      ws.close();
    } catch {}
  }
  scheduleConnect(500);
}

async function apiFetch(path, options = {}) {
  const s = discordSettings();
  const res = await fetch(API + path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bot ${s.token}`,
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Discord API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json().catch(() => ({}));
}

const COMMANDS = [
  {
    name: 'account',
    description: 'Manage your free bot hosting',
    options: [
      { name: 'create', description: 'Create your account + bot server (same specs for everyone)', type: 1 },
      { name: 'list', description: 'Show your server and its status', type: 1 },
      { name: 'start', description: 'Start your server', type: 1 },
      { name: 'stop', description: 'Stop your server', type: 1 },
      { name: 'restart', description: 'Restart your server', type: 1 },
      { name: 'delete', description: 'Delete your server (permanent!)', type: 1 },
      { name: 'specs', description: 'Show the specs everyone gets', type: 1 },
    ],
  },
  {
    name: 'admin',
    description: 'Owner only: manage the hosting panel',
    options: [
      { name: 'stats', description: 'Panel overview: users, servers, resources', type: 1 },
      { name: 'servers', description: 'List every bot server on the panel', type: 1 },
      { name: 'users', description: 'List registered accounts', type: 1 },
      {
        name: 'setlimit',
        description: 'Set how many servers one user may create',
        type: 1,
        options: [
          { name: 'username', description: 'Panel username', type: 3, required: true },
          { name: 'limit', description: 'Servers allowed (1-10)', type: 4, required: true },
        ],
      },
      {
        name: 'delete',
        description: 'Force-delete a bot server',
        type: 1,
        options: [{ name: 'name', description: 'Bot server name', type: 3, required: true }],
      },
      {
        name: 'limit',
        description: 'Set how many servers can be created per time window',
        type: 1,
        options: [
          { name: 'limit', description: 'Max creations per window (0 = unlimited)', type: 4, required: true },
          { name: 'hours', description: 'Window length in hours (default 24)', type: 4 },
        ],
      },
      { name: 'resetlimit', description: 'Reset the creation counter now', type: 1 },
    ],
  },
];

async function registerCommands() {
  const s = discordSettings();
  if (!s.applicationId) return;
  await apiFetch(`/applications/${s.applicationId}/commands`, {
    method: 'PUT',
    body: JSON.stringify(COMMANDS),
  });
}

async function openDm(userId) {
  return apiFetch('/users/@me/channels', {
    method: 'POST',
    body: JSON.stringify({ recipient_id: userId }),
  });
}

async function dmSend(userId, content) {
  const ch = await openDm(userId);
  return apiFetch(`/channels/${ch.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
}

async function dmSendRuntimeButtons(userId) {
  const ch = await openDm(userId);
  return apiFetch(`/channels/${ch.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      content: '**Step 4/4 — Runtime**\nChoose what your bot will run on:',
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Node.js', custom_id: 'runtime:node' },
            { type: 2, style: 1, label: 'Python', custom_id: 'runtime:python' },
          ],
        },
      ],
    }),
  });
}

async function respond(interaction, content) {
  const body = JSON.stringify({ type: 4, data: { content: String(content).slice(0, 1900), flags: 64 } });
  const res = await fetch(`${API}/interactions/${interaction.id}/${interaction.token}/callback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Discord API ${res.status}`);
}

function findUserBots(user) {
  return getDb().bots.filter((b) => b.ownerId === user.id);
}

function fmtUptime(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function statusEmoji(status) {
  return { running: '🟢', restarting: '🟠', crashed: '🔴', stopped: '⚪' }[status] || '⚪';
}

function planText(plan) {
  return [
    '**📦 Hosting plan (same for everyone)**',
    '• Runtime: Node.js or Python',
    `• Memory: **${plan.memoryMB} MB**`,
    `• CPU: **${(plan.cpuPercent || 100) / 100} core**`,
    `• Storage: **${plan.storageMB || 2048} MB**`,
    `• Bot servers per person: **${plan.maxBotsPerUser}**`,
    `• Auto-restart on crash: **${plan.autoRestart ? 'yes' : 'no'}**`,
  ].join('\n');
}

async function alreadyHasServer(interaction, user, plan) {
  return respond(
    interaction,
    `❌ **You have already made your server.** Only ${effectiveLimit(user, plan)} per person — it is linked to your Discord account, so a VPN does not change anything. Use \`/account list\` to see it.`
  );
}

function effectiveLimit(user, plan) {
  if (user && isOwner(user.discordId)) return Infinity;
  if (user?.botLimit) return user.botLimit;
  return plan.maxBotsPerUser;
}

async function handleAdminCommand(interaction, discordUser, sub) {
  if (!isOwner(discordUser.id)) {
    return respond(interaction, '❌ This command is only for the panel **owners**.');
  }
  const db = getDb();
  const name = sub?.name || 'stats';

  if (name === 'stats') {
    const bots = db.bots;
    const running = bots.filter((b) => botManager.status(b) === 'running').length;
    const crashed = bots.filter((b) => botManager.status(b) === 'crashed').length;
    const s = discordSettings();
    const st = creationLimitStatus();
    return respond(
      interaction,
      [
        '**📊 Panel stats**',
        `👥 Accounts: **${db.users.length}**`,
        `🗂️ Bot servers: **${bots.length}** (${running} running, ${crashed} crashed)`,
        st.limit > 0
          ? `🧾 Creation limit: **${st.used}/${st.limit}** used this ${st.windowHours}h window (left: **${st.remaining}**)`
          : '🧾 Creation limit: **unlimited**',
        `📦 Plan: ${s.plan.memoryMB} MB RAM · ${(s.plan.cpuPercent || 100) / 100} core · ${s.plan.storageMB} MB storage`,
        `🤖 Discord bot: **${discordStatus()}**${discordError() ? ` — ${discordError()}` : ''}`,
        `⏱️ Panel uptime: ${fmtUptime(process.uptime())}`,
      ].join('\n')
    );
  }

  if (name === 'servers') {
    if (!db.bots.length) return respond(interaction, 'No bot servers exist yet.');
    const lines = db.bots.map((b) => {
      const owner = db.users.find((u) => u.id === b.ownerId);
      return `${statusEmoji(botManager.status(b))} **${b.name}** (${b.runtime}) — owner: ${owner ? owner.username : b.ownerId} — ${botManager.status(b)}`;
    });
    return respond(interaction, ['**All bot servers:**', ...lines].join('\n').slice(0, 1900));
  }

  if (name === 'users') {
    if (!db.users.length) return respond(interaction, 'No accounts registered yet.');
    const lines = db.users.map((u) => {
      const count = db.bots.filter((b) => b.ownerId === u.id).length;
      const lim = u.botLimit ? `limit ${u.botLimit}` : 'default limit';
      return `• **${u.username}**${u.discordUsername ? ` (${u.discordUsername})` : ''} — ${count} server(s), ${lim}${u.role === 'admin' ? ' — admin' : ''}`;
    });
    return respond(interaction, ['**All accounts:**', ...lines].join('\n').slice(0, 1900));
  }

  if (name === 'setlimit') {
    const username = String(sub.options?.find((o) => o.name === 'username')?.value || '').toLowerCase();
    const limit = Number(sub.options?.find((o) => o.name === 'limit')?.value || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
      return respond(interaction, '❌ Limit must be a whole number between 1 and 10.');
    }
    const user = db.users.find((u) => u.username.toLowerCase() === username);
    if (!user) return respond(interaction, `❌ No account named **${username}**.`);
    user.botLimit = limit;
    saveDb();
    return respond(interaction, `✅ **${user.username}** can now create **${limit}** server(s).`);
  }

  if (name === 'delete') {
    const botName = String(sub.options?.find((o) => o.name === 'name')?.value || '').toLowerCase();
    const bot = db.bots.find((b) => b.name.toLowerCase() === botName);
    if (!bot) return respond(interaction, `❌ No bot server named **${botName}**.`);
    db.bots = db.bots.filter((b) => b.id !== bot.id);
    saveDb();
    botManager.destroy(bot);
    return respond(interaction, `🗑️ **${bot.name}** and all its files were deleted.`);
  }

  if (name === 'limit') {
    const limit = Number(sub.options?.find((o) => o.name === 'limit')?.value ?? 0);
    const hours = Number(sub.options?.find((o) => o.name === 'hours')?.value ?? 24);
    if (!Number.isInteger(limit) || limit < 0 || limit > 10000) {
      return respond(interaction, '❌ Limit must be a whole number between 0 and 10000 (0 = unlimited).');
    }
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
      return respond(interaction, '❌ Hours must be between 1 and 720.');
    }
    const s = discordSettings();
    s.creationLimit = limit;
    s.creationWindowHours = Math.floor(hours);
    saveDb();
    const st = creationLimitStatus();
    return respond(
      interaction,
      limit === 0
        ? '✅ Creation limit removed — unlimited signups again.'
        : `✅ Limit set: **${st.limit}** server(s) per **${st.windowHours}h**. Used so far: **${st.used}**, left: **${st.remaining}**.`
    );
  }

  if (name === 'resetlimit') {
    resetCreationCount();
    const st = creationLimitStatus();
    return respond(interaction, `🔄 Creation counter reset. **${st.remaining}** slot(s) available now.`);
  }
}

async function handleInteraction(interaction) {
  const discordUser = interaction.member?.user || interaction.user;
  if (!discordUser) return;

  if (interaction.type === 3) {
    return handleRuntimeButton(interaction, discordUser);
  }

  const option = interaction.data?.options?.[0];
  if (!option) return;

  if (option.name === 'admin') {
    return handleAdminCommand(interaction, discordUser, option.options?.[0]);
  }

  const s = discordSettings();
  const plan = s.plan;

  if (option.name === 'specs') {
    return respond(interaction, planText(plan) + `\n• Panel: ${s.panelUrl}`);
  }

  if (option.name === 'create') {
    const existing = getDb().users.find((u) => u.discordId === discordUser.id);
    if (existing && findUserBots(existing).length >= effectiveLimit(existing, plan)) {
      return alreadyHasServer(interaction, existing, plan);
    }
    if (!isOwner(discordUser.id)) {
      const st = creationLimitStatus();
      if (st.limit > 0 && st.remaining <= 0) {
        const mins = Math.max(1, Math.ceil((st.resetsAt - Date.now()) / 60000));
        return respond(
          interaction,
          `⚠️ **Server limit reached for now.** Only ${st.limit} server(s) per ${st.windowHours}h window — try again in about **${mins} minute(s)**.`
        );
      }
    }
    try {
      const dm = await openDm(discordUser.id);
      await apiFetch(`/channels/${dm.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content: [
            `🎉 **Welcome to ${config.panelName}!**`,
            'I will ask you a few questions to create your account and server.',
            '',
            '**Step 1/4 — Bot name**',
            'What should your bot be called? (type it here, 1-32 characters)',
          ].join('\n'),
        }),
      });
    } catch (err) {
      return respond(interaction, '❌ I could not DM you. Enable **Direct Messages** in your privacy settings and try again.');
    }
    pending.set(discordUser.id, {
      step: 'name',
      data: {},
      expires: Date.now() + STEP_TIMEOUT,
      timer: setTimeout(() => {
        if (pending.get(discordUser.id)) {
          pending.delete(discordUser.id);
          dmSend(discordUser.id, '⌛ Signup expired. Run `/account create` again to start over.').catch(() => {});
        }
      }, STEP_TIMEOUT),
    });
    return respond(interaction, '📬 Check your **DMs** — I sent you the first question!');
  }

  const user = getDb().users.find((u) => u.discordId === discordUser.id);
  if (!user) {
    return respond(interaction, 'You do not have an account yet. Use `/account create` first!');
  }

  if (option.name === 'list') {
    const bots = findUserBots(user);
    if (!bots.length) return respond(interaction, 'You have no bot servers yet. Use `/account create`!');
    const lines = bots.map((b) => `${statusEmoji(botManager.status(b))} **${b.name}** — ${botManager.status(b)} (${b.runtime})`);
    return respond(interaction, ['**Your bot servers:**', ...lines].join('\n'));
  }

  if (['start', 'stop', 'restart', 'delete'].includes(option.name)) {
    const bots = findUserBots(user);
    if (!bots.length) return respond(interaction, 'You have no server. Use `/account create` first!');
    const bot = bots[0];

    if (option.name === 'start') {
      const res = botManager.start(bot);
      if (!res.ok) return respond(interaction, `⚠️ ${res.error}`);
      return respond(interaction, `🟢 **${bot.name}** started!`);
    }
    if (option.name === 'stop') {
      const res = botManager.stop(bot);
      if (!res.ok) return respond(interaction, `⚠️ ${res.error}`);
      return respond(interaction, `⚪ **${bot.name}** stopped.`);
    }
    if (option.name === 'restart') {
      const res = botManager.restart(bot);
      if (!res.ok) return respond(interaction, `⚠️ ${res.error}`);
      return respond(interaction, `🔄 **${bot.name}** restarting...`);
    }
    if (option.name === 'delete') {
      const db = getDb();
      db.bots = db.bots.filter((b) => b.id !== bot.id);
      saveDb();
      botManager.destroy(bot);
      return respond(interaction, `🗑️ **${bot.name}** and all its files were deleted. Run \`/account create\` to make a new one.`);
    }
  }
}

function nextStep(userId, step, text) {
  const q = {
    email: ['**Step 2/4 — Email**', 'What is your email address?'],
    username: ['**Step 3/4 — Username**', 'Choose a username (a-z, 0-9, . _ - , 3-20 chars):'],
  }[step];
  pending.set(userId, { ...pending.get(userId), step, expires: Date.now() + STEP_TIMEOUT });
  return dmSend(userId, q.join('\n')).catch(async (err) => {
    pending.delete(userId);
    throw err;
  });
}

async function handleDmMessage(d) {
  const author = d.author;
  if (!author || author.bot) return;
  const entry = pending.get(author.id);
  if (!entry || Date.now() > entry.expires) {
    pending.delete(author.id);
    return;
  }
  const content = String(d.content || '').trim();
  if (!content) return;
  const db = getDb();

  if (entry.step === 'name') {
    if (content.length > 32) {
      return dmSend(author.id, '❌ Too long! Max 32 characters. Try again:').catch(() => {});
    }
    entry.data.name = content;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (pending.get(author.id)) {
        pending.delete(author.id);
        dmSend(author.id, '⌛ Signup expired. Run `/account create` again to start over.').catch(() => {});
      }
    }, STEP_TIMEOUT);
    pending.set(author.id, entry);
    return nextStep(author.id, 'email');
  }

  if (entry.step === 'email') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(content)) {
      return dmSend(author.id, '❌ That email does not look valid. Try again:').catch(() => {});
    }
    entry.data.email = content;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (pending.get(author.id)) {
        pending.delete(author.id);
        dmSend(author.id, '⌛ Signup expired. Run `/account create` again to start over.').catch(() => {});
      }
    }, STEP_TIMEOUT);
    pending.set(author.id, entry);
    return nextStep(author.id, 'username');
  }

  if (entry.step === 'username') {
    const username = content.toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    if (username.length < 3) {
      return dmSend(author.id, '❌ At least 3 valid characters (a-z, 0-9, . _ -). Try again:').catch(() => {});
    }
    if (db.users.some((u) => u.username === username)) {
      return dmSend(author.id, `❌ Username **${username}** is already taken. Choose another:`).catch(() => {});
    }
    entry.data.username = username;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (pending.get(author.id)) {
        pending.delete(author.id);
        dmSend(author.id, '⌛ Signup expired. Run `/account create` again to start over.').catch(() => {});
      }
    }, STEP_TIMEOUT);
    pending.set(author.id, entry);
    return dmSendRuntimeButtons(author.id).catch(() => {});
  }
}

async function handleRuntimeButton(interaction, discordUser) {
  const customId = interaction.data?.custom_id || '';
  if (!customId.startsWith('runtime:')) return;
  const entry = pending.get(discordUser.id);
  if (!entry || entry.step !== 'username' || Date.now() > entry.expires) {
    return respond(interaction, '❌ This signup session expired. Run `/account create` again.');
  }
  const runtime = customId.endsWith('python') ? 'python' : 'node';
  const s = discordSettings();
  const plan = s.plan;

  const db = getDb();
  if (db.users.some((u) => u.username === entry.data.username)) {
    pending.delete(discordUser.id);
    return respond(interaction, `❌ Username **${entry.data.username}** was taken while you were signing up. Run \`/account create\` again.`);
  }

  clearTimeout(entry.timer);
  pending.delete(discordUser.id);

  if (!isOwner(discordUser.id)) {
    const claim = tryConsumeCreation();
    if (!claim.ok) {
      const mins = Math.max(1, Math.ceil((claim.resetsAt - Date.now()) / 60000));
      return respond(
        interaction,
        `⚠️ **Server limit reached for now.** Only ${claim.limit} server(s) per ${claim.windowHours}h window — try again in about **${mins} minute(s)**.`
      );
    }
  }

  const username = entry.data.username;
  const password = `nox.${username}.${crypto.randomBytes(2).toString('hex')}`;
  const user = {
    id: newId(),
    username,
    password: hashPassword(password),
    role: isOwner(discordUser.id) ? 'admin' : 'user',
    email: entry.data.email,
    discordId: discordUser.id,
    discordUsername: discordUser.username,
    createdAt: Date.now(),
  };
  db.users.push(user);
  saveDb();

  const bot = createBotRecord({
    owner: user,
    name: entry.data.name,
    runtime,
    autoRestart: plan.autoRestart,
    maxMemoryMB: plan.memoryMB,
    cpuPercent: plan.cpuPercent,
    storageMB: plan.storageMB,
  });

  await respond(interaction, '✅ Creating your account + server...');
  const dm = await openDm(discordUser.id);
  await apiFetch(`/channels/${dm.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      content: [
        `🎉 **New account created!**`,
        '',
        `👤 **Username:** \`${username}\``,
        `🔑 **Password:** \`${password}\``,
        '',
        `📦 **Server:** ${bot.name} (${runtime === 'node' ? 'Node.js' : 'Python'})`,
        `⚙️ **Specs:** ${plan.memoryMB} MB RAM · ${(plan.cpuPercent || 100) / 100} core · ${plan.storageMB} MB storage`,
        `🌐 **Panel:** ${s.panelUrl}`,
        '',
        `🔒 **Security notice:** Never share your password with anyone. Nobody from staff will ever ask for it. Log in, upload your code, install packages, and press **Start**. Manage your server anytime with \`/account list|start|stop\`.`,
      ].join('\n'),
    }),
  });
}

function connect() {
  const s = discordSettings();
  if (!s.enabled || !s.token) return;

  conn = { ws: null, status: 'connecting', error: null };
  let heartbeat = null;
  let lastSeq = null;
  let commandsRegistered = false;

  const ws = new WebSocket(GATEWAY);
  conn.ws = ws;

  ws.on('message', async (raw) => {
    let p;
    try {
      p = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (p.op === 10) {
      ws.send(
        JSON.stringify({
          op: 2,
          d: { token: s.token, intents: INTENTS, properties: { os: 'linux', browser: 'botpanel', device: 'botpanel' } },
        })
      );
      heartbeat = setInterval(() => {
        try {
          ws.send(JSON.stringify({ op: 1, d: lastSeq }));
        } catch {}
      }, Math.max(5000, p.d.heartbeat_interval - 1000));
    } else if (p.op === 11) {
      setStatus('connected');
    } else if (p.op === 0) {
      if (p.s) lastSeq = p.s;
      if (p.t === 'READY') {
        const s2 = discordSettings();
        if (s2.applicationId !== p.d.application.id) {
          s2.applicationId = p.d.application.id;
          saveDb();
        }
        setStatus('connected');
        if (!commandsRegistered) {
          commandsRegistered = true;
          registerCommands().catch((err) => console.error('[discord] Command registration failed:', err.message));
          for (const guild of p.d.guilds || []) {
            apiFetch(`/applications/${p.d.application.id}/guilds/${guild.id}/commands`, {
              method: 'PUT',
              body: JSON.stringify(COMMANDS),
            }).catch(() => {});
          }
        }
      } else if (p.t === 'INTERACTION_CREATE') {
        handleInteraction(p.d).catch((err) => {
          console.error('[discord] interaction error:', err.message);
          respond(p.d, `⚠️ ${err.message}`).catch(() => {});
        });
      } else if (p.t === 'MESSAGE_CREATE' && !p.d.guild_id) {
        handleDmMessage(p.d).catch((err) => console.error('[discord] dm error:', err.message));
      }
    } else if (p.op === 7 || p.op === 9) {
      try {
        ws.close();
      } catch {}
    }
  });

  ws.on('close', (code) => {
    clearInterval(heartbeat);
    if (code === 4014) {
      setStatus('error', 'Disallowed intents — enable "MESSAGE CONTENT INTENT" in the Discord Developer Portal (Bot settings), then Save & connect again.');
    } else if (code === 4010 || code === 4011) {
      setStatus('error', `Authentication failed (code ${code}) — check the bot token.`);
    }
    if (conn && conn.ws === ws) conn = null;
    scheduleConnect(5000);
  });

  ws.on('error', (err) => {
    setStatus('error', err.message);
  });
}
