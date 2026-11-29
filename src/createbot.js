import path from 'node:path';
import fs from 'node:fs';
import { config, ensureDirs } from './config.js';
import { getDb, saveDb, newId } from './db.js';
import { RUNTIMES } from './runner.js';

export function starterTemplate(name, runtime) {
  if (runtime === 'node') {
    return `console.log('${name} bot is starting up...');\n\n// Install a library with the Install button, e.g. discord.js,\n// then write your bot code here.\nsetInterval(() => console.log('still alive'), 60000);\n`;
  }
  return `print('${name} bot is starting up...')\n\n# Install a library with the Install button, e.g. discord.py,\n# then write your bot code here.\n`;
}

export function createBotRecord({ owner, name, runtime, entry, autoRestart, autoStart, maxMemoryMB, cpuPercent, storageMB }) {
  if (!RUNTIMES[runtime]) throw new Error('Runtime must be node or python');
  if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new Error('Invalid bot name');

  ensureDirs();
  const id = newId();
  const dir = path.join(config.botsDir, id);
  fs.mkdirSync(dir, { recursive: true });

  const rt = RUNTIMES[runtime];
  const finalEntry = entry && !entry.includes('..') && !path.isAbsolute(entry) ? entry : rt.entry;
  const entryPath = path.join(dir, finalEntry);
  if (!fs.existsSync(entryPath)) {
    fs.writeFileSync(entryPath, starterTemplate(name.trim(), runtime));
  }

  const bot = {
    id,
    name: name.trim(),
    runtime,
    entry: finalEntry,
    autoRestart: !!autoRestart,
    autoStart: !!autoStart,
    maxMemoryMB: Number(maxMemoryMB) > 0 ? Math.min(8192, Math.floor(Number(maxMemoryMB))) : 0,
    cpuPercent: Number(cpuPercent) > 0 ? Math.min(800, Math.floor(Number(cpuPercent))) : 0,
    storageMB: Number(storageMB) > 0 ? Math.min(20480, Math.floor(Number(storageMB))) : 0,
    env: {},
    discordApp: null,
    crashCount: 0,
    lastStatus: 'stopped',
    ownerId: owner.id,
    createdAt: Date.now(),
  };
  getDb().bots.push(bot);
  saveDb();
  return bot;
}
