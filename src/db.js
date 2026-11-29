import fs from 'node:fs';
import crypto from 'node:crypto';
import { config, ensureDirs } from './config.js';

const EMPTY = { users: [], bots: [], settings: {} };
let db = null;

export function loadDb() {
  ensureDirs();
  db = structuredClone(EMPTY);
  if (fs.existsSync(config.dbFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(config.dbFile, 'utf8'));
      for (const key of Object.keys(EMPTY)) {
        if (Array.isArray(parsed[key])) db[key] = parsed[key];
      }
      if (parsed.settings && typeof parsed.settings === 'object') db.settings = parsed.settings;
    } catch (err) {
      console.error('[db] Failed to read db.json, starting fresh:', err.message);
    }
  }
}

export function saveDb() {
  const tmp = config.dbFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, config.dbFile);
}

export const getDb = () => db;

export const newId = () => crypto.randomUUID();
