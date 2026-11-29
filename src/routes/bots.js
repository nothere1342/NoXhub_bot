import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { requireAuth } from '../auth.js';
import { getDb, saveDb } from '../db.js';
import { config } from '../config.js';
import { botManager, RUNTIMES } from '../runner.js';
import { logStore } from '../logs.js';
import { getBotStats } from '../stats.js';
import { createBotRecord, starterTemplate } from '../createbot.js';
import { discordSettings } from '../discordbot.js';
import { tryConsumeCreation } from '../creation-limit.js';
import { botDiskUsage } from '../usage.js';

const router = Router();
router.use(requireAuth);

const MAX_FILE_READ = 512 * 1024;
const RUNTIME_KEYS = Object.keys(RUNTIMES);

function canAccess(req, bot) {
  return req.user.role === 'admin' || bot.ownerId === req.user.id;
}

function findBot(req, res) {
  const bot = getDb().bots.find((b) => b.id === req.params.id);
  if (!bot) {
    res.status(404).json({ error: 'Bot not found' });
    return null;
  }
  if (!canAccess(req, bot)) {
    res.status(403).json({ error: 'You do not have access to this bot' });
    return null;
  }
  return bot;
}

function botDir(bot) {
  return path.join(config.botsDir, bot.id);
}

function safePath(dir, rel) {
  const abs = path.resolve(dir, rel || '.');
  if (abs !== dir && !abs.startsWith(dir + path.sep)) return null;
  return abs;
}

function publicBot(bot, user, diskUsed) {
  const running = botManager.isRunning(bot.id);
  const stats = getBotStats()[bot.id] || null;
  return {
    id: bot.id,
    name: bot.name,
    runtime: bot.runtime,
    entry: bot.entry || RUNTIMES[bot.runtime]?.entry,
    autoRestart: !!bot.autoRestart,
    autoStart: !!bot.autoStart,
    maxMemoryMB: bot.maxMemoryMB || 0,
    cpuPercent: bot.cpuPercent || 0,
    storageMB: bot.storageMB || 0,
    diskUsed: diskUsed ?? null,
    hasEnv: Object.keys(bot.env || {}).length > 0,
    discordApp: bot.discordApp || null,
    ownerId: bot.ownerId,
    createdAt: bot.createdAt,
    status: botManager.status(bot),
    installing: botManager.isInstalling(bot.id),
    stats,
    owned: user ? bot.ownerId === user.id : true,
  };
}

function sanitizeEnv(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    out[k] = String(v);
  }
  return out;
}

router.get('/', async (req, res) => {
  const db = getDb();
  const bots = req.user.role === 'admin' ? db.bots : db.bots.filter((b) => b.ownerId === req.user.id);
  const out = [];
  for (const b of bots) {
    out.push(publicBot(b, req.user, (await botDiskUsage(botDir(b))) || 0));
  }
  res.json({ bots: out });
});

router.get('/plan/summary', (req, res) => {
  const plan = discordSettings().plan;
  const isAdmin = req.user.role === 'admin';
  res.json({ plan, isAdmin });
});

router.post('/', (req, res) => {
  const { name, runtime, entry, autoRestart, autoStart, maxMemoryMB } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 64) {
    return res.status(400).json({ error: 'Name is required (max 64 chars)' });
  }
  if (!RUNTIME_KEYS.includes(runtime)) {
    return res.status(400).json({ error: `Runtime must be one of: ${RUNTIME_KEYS.join(', ')}` });
  }
  if (entry !== undefined && entry !== null && (typeof entry !== 'string' || entry.includes('..') || path.isAbsolute(entry))) {
    return res.status(400).json({ error: 'Invalid entry file' });
  }

  const plan = discordSettings().plan;
  const isAdmin = req.user.role === 'admin';
  if (!isAdmin) {
    const owned = getDb().bots.filter((b) => b.ownerId === req.user.id).length;
    if (owned >= plan.maxBotsPerUser) {
      return res.status(400).json({
        error: `You have already made your server — only ${plan.maxBotsPerUser} per person. Delete it first to create a new one.`,
      });
    }
    const claim = tryConsumeCreation();
    if (!claim.ok) {
      return res.status(429).json({
        error: `Creation limit reached (${claim.limit} per ${claim.windowHours}h) — try again later.`,
      });
    }
  }

  try {
    const bot = createBotRecord({
      owner: req.user,
      name,
      runtime,
      entry,
      autoRestart: isAdmin ? autoRestart : plan.autoRestart,
      autoStart,
      maxMemoryMB: isAdmin ? maxMemoryMB : plan.memoryMB,
      cpuPercent: isAdmin ? req.body.cpuPercent : plan.cpuPercent,
      storageMB: isAdmin ? req.body.storageMB : plan.storageMB,
    });
    res.json({ bot: publicBot(bot, req.user) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const diskUsed = (await botDiskUsage(botDir(bot))) || 0;
  res.json({ bot: publicBot(bot, req.user, diskUsed), env: bot.env || {} });
});

router.patch('/:id', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const { name, entry, autoRestart, autoStart, maxMemoryMB, env } = req.body || {};

  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.length > 64) {
      return res.status(400).json({ error: 'Invalid name' });
    }
    bot.name = name.trim();
  }
  if (entry !== undefined) {
    if (typeof entry !== 'string' || !entry || entry.includes('..') || path.isAbsolute(entry)) {
      return res.status(400).json({ error: 'Invalid entry file' });
    }
    bot.entry = entry;
  }
  if (autoRestart !== undefined) bot.autoRestart = !!autoRestart;
  if (autoStart !== undefined) bot.autoStart = !!autoStart;
  if (maxMemoryMB !== undefined) {
    bot.maxMemoryMB = Number(maxMemoryMB) > 0 ? Math.min(8192, Math.floor(Number(maxMemoryMB))) : 0;
  }
  if (req.user.role === 'admin') {
    if (req.body.cpuPercent !== undefined) {
      bot.cpuPercent = Number(req.body.cpuPercent) > 0 ? Math.min(800, Math.floor(Number(req.body.cpuPercent))) : 0;
    }
    if (req.body.storageMB !== undefined) {
      bot.storageMB = Number(req.body.storageMB) > 0 ? Math.min(20480, Math.floor(Number(req.body.storageMB))) : 0;
    }
  }
  if (env !== undefined) bot.env = sanitizeEnv(env);

  saveDb();
  res.json({ bot: publicBot(bot, req.user), env: bot.env || {} });
});

router.delete('/:id', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const db = getDb();
  db.bots = db.bots.filter((b) => b.id !== bot.id);
  saveDb();
  botManager.destroy(bot);
  res.json({ ok: true });
});

router.post('/:id/start', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const result = botManager.start(bot);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true, bot: publicBot(bot, req.user) });
});

router.post('/:id/stop', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const result = botManager.stop(bot);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true, bot: publicBot(bot, req.user) });
});

router.post('/:id/restart', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const result = botManager.restart(bot);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true, bot: publicBot(bot, req.user) });
});

router.post('/:id/reinstall', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  if (botManager.isRunning(bot.id)) {
    return res.status(400).json({ error: 'Stop the bot before reinstalling' });
  }
  const dir = botDir(bot);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const entry = bot.entry || RUNTIMES[bot.runtime].entry;
  fs.writeFileSync(path.join(dir, entry), starterTemplate(bot.name, bot.runtime));
  logStore.append(bot.id, 'Reinstalled — all files were reset to a fresh template', 'sys');
  res.json({ ok: true });
});

router.post('/:id/install', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const kind = req.body?.kind;
  if (kind !== 'npm' && kind !== 'pip') return res.status(400).json({ error: 'kind must be npm or pip' });
  if (botManager.isRunning(bot.id)) {
    return res.status(400).json({ error: 'Stop the bot before installing packages' });
  }
  const result = botManager.install(bot, kind, req.body?.packages);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true });
});

router.get('/:id/logs', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const after = Number(req.query.after) || 0;
  const lines = logStore.get(bot.id, after, 500);
  res.json({ lines, status: botManager.status(bot) });
});

router.get('/:id/logs/download', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const file = logStore.logFile(bot.id);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${bot.name.replace(/[^\w.-]+/g, '_')}.log"`);
  fs.createReadStream(file).pipe(res).on('error', () => res.end('(no logs)'));
});

router.delete('/:id/logs', (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  logStore.clear(bot.id);
  res.json({ ok: true });
});

router.post('/:id/verify-token', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const token = req.body?.token;
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ error: 'Token is required' });
  }
  try {
    const resp = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${token.trim()}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      return res.status(400).json({
        error:
          resp.status === 401
            ? 'Discord rejected this token (401). Double-check you copied the full bot token.'
            : `Discord API error (HTTP ${resp.status})`,
      });
    }
    const app = await resp.json();
    bot.discordApp = { id: app.id, username: app.username, globalName: app.global_name || null, avatar: app.avatar || null };
    if (req.body.save) {
      bot.env = { ...sanitizeEnv(bot.env), DISCORD_TOKEN: token.trim() };
    }
    saveDb();
    res.json({ ok: true, app: bot.discordApp, saved: !!req.body.save });
  } catch (err) {
    res.status(500).json({ error: `Could not reach Discord API: ${err.message}` });
  }
});

// ---------- File manager ----------

router.get('/:id/files', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const dir = botDir(bot);
  const abs = safePath(dir, req.query.path || '.');
  if (!abs) return res.status(400).json({ error: 'Invalid path' });

  try {
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    const files = [];
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '__pycache__' || e.name.startsWith('.')) continue;
      let size = 0;
      let mtime = 0;
      try {
        const st = await fsp.stat(path.join(abs, e.name));
        size = st.size;
        mtime = st.mtimeMs;
      } catch {}
      files.push({ name: e.name, type: e.isDirectory() ? 'dir' : 'file', size, mtime });
    }
    files.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    res.json({ path: req.query.path || '.', files });
  } catch {
    res.status(400).json({ error: 'Could not read directory' });
  }
});

router.get('/:id/files/raw', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const abs = safePath(botDir(bot), req.query.path);
  if (!abs) return res.status(400).json({ error: 'Invalid path' });
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) return res.status(400).json({ error: 'Not a file' });
    if (st.size > MAX_FILE_READ) return res.status(400).json({ error: 'File too large to edit in the browser (512KB max)' });
    const content = await fsp.readFile(abs, 'utf8');
    res.json({ path: req.query.path, content });
  } catch {
    res.status(404).json({ error: 'File not found' });
  }
});

router.put('/:id/files/raw', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const abs = safePath(botDir(bot), req.body?.path);
  if (!abs) return res.status(400).json({ error: 'Invalid path' });
  if (typeof req.body?.content !== 'string') return res.status(400).json({ error: 'content is required' });
  if (bot.storageMB > 0) {
    const usage = await botDiskUsage(botDir(bot), { fresh: true });
    if (usage + Buffer.byteLength(req.body.content) > bot.storageMB * 1024 * 1024) {
      return res.status(400).json({ error: `Storage quota exceeded (${bot.storageMB}MB). Delete some files first.` });
    }
  }
  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, req.body.content);
    await botDiskUsage(botDir(bot), { fresh: true });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Could not save file' });
  }
});

router.post('/:id/files/upload', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const { path: rel, name, content } = req.body || {};
  const abs = safePath(botDir(bot), rel);
  if (!abs) return res.status(400).json({ error: 'Invalid path' });
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('..')) {
    return res.status(400).json({ error: 'Invalid file name' });
  }
  if (typeof content !== 'string') return res.status(400).json({ error: 'content (base64) is required' });
  try {
    const buf = Buffer.from(content, 'base64');
    if (buf.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'Max upload size is 20MB' });
    if (bot.storageMB > 0) {
      const usage = await botDiskUsage(botDir(bot), { fresh: true });
      if (usage + buf.length > bot.storageMB * 1024 * 1024) {
        return res.status(400).json({ error: `Storage quota exceeded (${bot.storageMB}MB). Delete some files first.` });
      }
    }
    await fsp.mkdir(abs, { recursive: true });
    await fsp.writeFile(path.join(abs, name), buf);
    await botDiskUsage(botDir(bot), { fresh: true });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Upload failed' });
  }
});

router.post('/:id/files/mkdir', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const abs = safePath(botDir(bot), req.body?.path);
  if (!abs) return res.status(400).json({ error: 'Invalid path' });
  try {
    await fsp.mkdir(abs, { recursive: true });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Could not create folder' });
  }
});

router.delete('/:id/files', async (req, res) => {
  const bot = findBot(req, res);
  if (!bot) return;
  const dir = botDir(bot);
  const abs = safePath(dir, req.query.path);
  if (!abs || abs === dir) return res.status(400).json({ error: 'Invalid path' });
  try {
    await fsp.rm(abs, { recursive: true, force: true });
    await botDiskUsage(botDir(bot), { fresh: true });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Could not delete' });
  }
});

export default router;
