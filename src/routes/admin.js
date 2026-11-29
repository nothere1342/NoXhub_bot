import { Router } from 'express';
import { requireAuth, requireAdmin, hashPassword, publicUser } from '../auth.js';
import { getDb, saveDb, newId } from '../db.js';
import { getSystemStats, getBotStats } from '../stats.js';
import { botManager } from '../runner.js';
import { publicDiscordSettings, discordSettings, restartDiscord } from '../discordbot.js';
import { creationLimitStatus, resetCreationCount } from '../creation-limit.js';

const router = Router();
router.use(requireAuth, requireAdmin);

router.get('/settings', (req, res) => {
  res.json({ discord: publicDiscordSettings(), creationUsage: creationLimitStatus() });
});

router.put('/settings', (req, res) => {
  const s = discordSettings();
  const d = req.body?.discord;
  if (d) {
    if (d.enabled !== undefined) s.enabled = !!d.enabled;
    if (typeof d.token === 'string') s.token = d.token.trim();
    if (typeof d.panelUrl === 'string') {
      s.panelUrl = d.panelUrl.trim().replace(/\/+$/, '') || 'http://localhost:3000';
    }
    if (d.plan) {
      const mem = Number(d.plan.memoryMB);
      if (Number.isFinite(mem)) s.plan.memoryMB = Math.max(64, Math.min(8192, Math.floor(mem)));
      const cpu = Number(d.plan.cpuPercent);
      if (Number.isFinite(cpu)) s.plan.cpuPercent = Math.max(10, Math.min(800, Math.floor(cpu)));
      const storage = Number(d.plan.storageMB);
      if (Number.isFinite(storage)) s.plan.storageMB = Math.max(128, Math.min(20480, Math.floor(storage)));
      const maxBots = Number(d.plan.maxBotsPerUser);
      if (Number.isFinite(maxBots)) s.plan.maxBotsPerUser = Math.max(1, Math.min(10, Math.floor(maxBots)));
      if (d.plan.autoRestart !== undefined) s.plan.autoRestart = !!d.plan.autoRestart;
    }
    if (d.creationLimit !== undefined) {
      const n = Number(d.creationLimit);
      if (Number.isFinite(n)) s.creationLimit = Math.max(0, Math.min(10000, Math.floor(n)));
    }
    if (d.creationWindowHours !== undefined) {
      const n = Number(d.creationWindowHours);
      if (Number.isFinite(n)) s.creationWindowHours = Math.max(1, Math.min(720, Math.floor(n)));
    }
    saveDb();
    restartDiscord();
  }
  res.json({ discord: publicDiscordSettings(), creationUsage: creationLimitStatus() });
});

router.post('/reset-creation-limit', (req, res) => {
  resetCreationCount();
  res.json({ creationUsage: creationLimitStatus() });
});

router.get('/users', (req, res) => {
  res.json({ users: getDb().users.map(publicUser) });
});

router.post('/users', (req, res) => {
  const { username, password, role } = req.body || {};
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_.-]{2,32}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 2-32 chars (letters, numbers, _ . -)' });
  }
  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  if (role !== 'admin' && role !== 'user') {
    return res.status(400).json({ error: 'Role must be admin or user' });
  }
  const db = getDb();
  if (db.users.some((u) => u.username === username)) {
    return res.status(400).json({ error: 'Username already taken' });
  }
  const user = { id: newId(), username, password: hashPassword(password), role, createdAt: Date.now() };
  db.users.push(user);
  saveDb();
  res.json({ user: publicUser(user) });
});

router.patch('/users/:id', (req, res) => {
  const db = getDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const { password, role } = req.body || {};
  if (password !== undefined) {
    if (typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    user.password = hashPassword(password);
  }
  if (role !== undefined) {
    if (role !== 'admin' && role !== 'user') return res.status(400).json({ error: 'Invalid role' });
    if (user.id === req.user.id && role !== 'admin') {
      return res.status(400).json({ error: 'You cannot remove your own admin role' });
    }
    user.role = role;
  }
  saveDb();
  res.json({ user: publicUser(user) });
});

router.delete('/users/:id', (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete your own account' });
  }
  const db = getDb();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.users = db.users.filter((u) => u.id !== req.params.id);
  db.bots = db.bots.filter((b) => {
    if (b.ownerId !== req.params.id) return true;
    botManager.destroy(b);
    return false;
  });
  saveDb();
  res.json({ ok: true });
});

router.get('/system', async (req, res) => {
  const system = await getSystemStats();
  res.json({ system, bots: getBotStats() });
});

export default router;
