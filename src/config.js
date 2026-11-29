import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const defaults = {
  port: 3000,
  host: '0.0.0.0',
  dataDir: path.join(ROOT, 'data'),
  panelName: 'BotPanel',
};

let fileConf = {};
const confPath = path.join(ROOT, 'config.json');
if (fs.existsSync(confPath)) {
  try {
    fileConf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
  } catch {
    console.error('[config] config.json is not valid JSON, using defaults');
  }
}

export const config = { ...defaults, ...fileConf, root: ROOT };
config.dataDir = path.resolve(config.dataDir);
config.botsDir = path.join(config.dataDir, 'bots');
config.logsDir = path.join(config.dataDir, 'logs');
config.dbFile = path.join(config.dataDir, 'db.json');

export function ensureDirs() {
  for (const dir of [config.dataDir, config.botsDir, config.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function getSecret() {
  const file = path.join(config.dataDir, 'secret.key');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  ensureDirs();
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
