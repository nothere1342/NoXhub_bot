import { getDb, saveDb } from './db.js';

export function limitSettings() {
  const s = getDb().settings.discord;
  if (s.creationLimit === undefined) s.creationLimit = 0;
  if (s.creationWindowHours === undefined) s.creationWindowHours = 24;
  if (s.creationCount === undefined) s.creationCount = 0;
  if (s.creationWindowStart === undefined) s.creationWindowStart = Date.now();
  return s;
}

function windowMs(s) {
  return Math.max(1, Math.floor(s.creationWindowHours || 24)) * 3600 * 1000;
}

function expired(s) {
  return s.creationLimit > 0 && Date.now() - s.creationWindowStart >= windowMs(s);
}

export function creationLimitStatus() {
  const s = limitSettings();
  const ms = windowMs(s);
  if (expired(s)) {
    return {
      limit: s.creationLimit,
      windowHours: s.creationWindowHours,
      used: 0,
      remaining: s.creationLimit,
      resetsAt: Date.now() + ms,
    };
  }
  return {
    limit: s.creationLimit,
    windowHours: s.creationWindowHours,
    used: s.creationCount,
    remaining: s.creationLimit > 0 ? Math.max(0, s.creationLimit - s.creationCount) : Infinity,
    resetsAt: s.creationWindowStart + ms,
  };
}

export function resetCreationCount() {
  const s = limitSettings();
  s.creationCount = 0;
  s.creationWindowStart = Date.now();
  saveDb();
}

export function tryConsumeCreation() {
  const s = limitSettings();
  if (s.creationLimit <= 0) return { ok: true };
  if (expired(s)) resetCreationCount();
  if (s.creationCount >= s.creationLimit) {
    return {
      ok: false,
      limit: s.creationLimit,
      windowHours: s.creationWindowHours,
      resetsAt: s.creationWindowStart + windowMs(s),
    };
  }
  s.creationCount += 1;
  saveDb();
  return { ok: true };
}
