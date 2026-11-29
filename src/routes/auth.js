import { Router } from 'express';
import crypto from 'node:crypto';
import {
  verifyPassword,
  createSession,
  setSessionCookie,
  clearSessionCookie,
  getUser,
  publicUser,
  ensureAdminUser,
} from '../auth.js';
import { getDb } from '../db.js';

const router = Router();

const attempts = new Map();
const WINDOW = 5 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function clientKey(req) {
  return req.socket.remoteAddress || 'unknown';
}

function tooManyAttempts(req) {
  const key = clientKey(req);
  const entry = attempts.get(key);
  if (!entry || Date.now() > entry.resetAt) return false;
  return entry.count >= MAX_ATTEMPTS;
}

function recordAttempt(req) {
  const key = clientKey(req);
  const entry = attempts.get(key);
  if (!entry || Date.now() > entry.resetAt) {
    attempts.set(key, { count: 1, resetAt: Date.now() + WINDOW });
  } else {
    entry.count += 1;
  }
}

router.post('/login', (req, res) => {
  if (tooManyAttempts(req)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again in a few minutes.' });
  }
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }
  const user = getDb().users.find((u) => u.username === username);
  if (!user || !verifyPassword(password, user.password)) {
    recordAttempt(req);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  attempts.delete(clientKey(req));
  setSessionCookie(res, createSession(user.id));
  res.json({ user: publicUser(user) });
});

router.post('/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  res.json({ user: publicUser(user) });
});

router.post('/setup', (req, res) => {
  const user = getUser(req);
  if (user) return res.status(400).json({ error: 'Panel is already set up' });
  const creds = ensureAdminUser();
  if (!creds) return res.status(400).json({ error: 'Panel is already set up' });
  setSessionCookie(res, createSession(getDb().users[0].id));
  res.json({ user: publicUser(getDb().users[0]), credentials: creds });
});

export default router;
