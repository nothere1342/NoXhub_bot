import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.js';
import { getDb, saveDb } from './db.js';
import { logStore } from './logs.js';
import { emit, emitAll } from './ws.js';

export const RUNTIMES = {
  node: { cmd: 'node', entry: 'index.js', label: 'Node.js' },
  python: { cmd: 'python3', entry: 'main.py', label: 'Python' },
};

const MAX_CONSECUTIVE_CRASHES = 5;
const CRASH_WINDOW = 60 * 1000;

class BotManager {
  constructor() {
    this.procs = new Map();
    this.restartTimers = new Map();
    this.installs = new Set();
  }

  botDir(bot) {
    return path.join(config.botsDir, bot.id);
  }

  pidFile(bot) {
    return path.join(config.logsDir, `${bot.id}.pid`);
  }

  status(bot) {
    return this.procs.has(bot.id) ? 'running' : bot.lastStatus || 'stopped';
  }

  isRunning(botId) {
    return this.procs.has(botId);
  }

  start(bot) {
    if (this.procs.has(bot.id)) return { ok: false, error: 'Bot is already running' };

    const dir = this.botDir(bot);
    if (!fs.existsSync(dir)) return { ok: false, error: 'Bot directory is missing' };

    const rt = RUNTIMES[bot.runtime] || RUNTIMES.node;
    const entry = path.resolve(dir, bot.entry || rt.entry);
    if (entry !== dir && !entry.startsWith(dir + path.sep)) {
      return { ok: false, error: 'Invalid entry file path' };
    }
    if (!fs.existsSync(entry) || !fs.statSync(entry).isFile()) {
      return { ok: false, error: `Entry file not found: ${bot.entry || rt.entry}` };
    }

    const pending = this.restartTimers.get(bot.id);
    if (pending) {
      clearTimeout(pending);
      this.restartTimers.delete(bot.id);
    }

    const extraEnv = bot.runtime === 'python' ? { PYTHONUNBUFFERED: '1' } : {};
    const child = spawn(rt.cmd, [path.relative(dir, entry)], {
      cwd: dir,
      env: { ...process.env, ...extraEnv, ...bot.env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const info = { child, pid: child.pid, startedAt: Date.now(), stopRequested: false, overLimitCount: 0 };
    this.procs.set(bot.id, info);
    fs.writeFileSync(this.pidFile(bot), String(child.pid));

    const dbBot = getDb().bots.find((b) => b.id === bot.id);
    if (dbBot) {
      dbBot.crashCount = 0;
      dbBot.lastStatus = 'running';
      saveDb();
    }

    logStore.append(bot.id, `Process started (pid ${child.pid}, ${rt.label})`, 'sys');
    emitAll({ type: 'status', botId: bot.id, status: 'running' });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => this.pipe(bot.id, d, 'out'));
    child.stderr.on('data', (d) => this.pipe(bot.id, d, 'err'));
    child.on('error', (err) => logStore.append(bot.id, `Failed to start process: ${err.message}`, 'err'));
    child.on('exit', (code, signal) => this.onExit(bot.id, info, code, signal));

    return { ok: true };
  }

  pipe(botId, data, stream) {
    for (const line of String(data).split(/\r?\n/)) {
      if (line) logStore.append(botId, line, stream);
    }
  }

  onExit(botId, info, code, signal) {
    this.procs.delete(botId);
    try {
      fs.unlinkSync(this.pidFile(botId));
    } catch {}

    const db = getDb();
    const bot = db.bots.find((b) => b.id === botId);
    const uptime = Date.now() - info.startedAt;
    let status = 'stopped';

    if (info.stopRequested) {
      logStore.append(botId, `Process stopped (exit code ${code ?? signal})`, 'sys');
    } else if (!bot) {
      status = 'stopped';
      logStore.append(botId, `Process exited (exit code ${code ?? signal})`, 'sys');
    } else {
      bot.crashCount = uptime < CRASH_WINDOW ? (bot.crashCount || 0) + 1 : 0;

      if (bot.crashCount >= MAX_CONSECUTIVE_CRASHES) {
        status = 'crashed';
        bot.autoRestart = false;
        logStore.append(bot.id, `Crashed ${MAX_CONSECUTIVE_CRASHES} times in a row. Auto-restart disabled — fix the error and start again.`, 'err');
      } else if (bot.autoRestart) {
        const delay = Math.min(30000, 2000 * bot.crashCount);
        status = 'restarting';
        logStore.append(bot.id, `Process exited unexpectedly (code ${code ?? signal}). Restarting in ${delay / 1000}s...`, 'sys');
        this.restartTimers.set(
          botId,
          setTimeout(() => {
            this.restartTimers.delete(botId);
            const current = getDb().bots.find((b) => b.id === botId);
            if (current && current.autoRestart) this.start(current);
          }, delay)
        );
      } else {
        status = code === 0 ? 'stopped' : 'crashed';
        logStore.append(botId, `Process exited (code ${code ?? signal})`, 'sys');
      }

      bot.lastStatus = status;
      saveDb();
    }

    emitAll({ type: 'status', botId, status });
  }

  stop(bot) {
    const pending = this.restartTimers.get(bot.id);
    if (pending) {
      clearTimeout(pending);
      this.restartTimers.delete(bot.id);
      const dbBot = getDb().bots.find((b) => b.id === bot.id);
      if (dbBot) {
        dbBot.lastStatus = 'stopped';
        saveDb();
      }
    }

    const info = this.procs.get(bot.id);
    if (!info) {
      if (pending) {
        logStore.append(bot.id, 'Pending restart cancelled', 'sys');
        emitAll({ type: 'status', botId: bot.id, status: 'stopped' });
        return { ok: true };
      }
      return { ok: false, error: 'Bot is not running' };
    }

    info.stopRequested = true;
    logStore.append(bot.id, 'Stopping process...', 'sys');
    this.killGroup(info.pid, 'SIGTERM');
    setTimeout(() => {
      if (this.procs.get(bot.id) === info) this.killGroup(info.pid, 'SIGKILL');
    }, 5000);
    return { ok: true };
  }

  killGroup(pid, signal) {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  }

  restart(bot) {
    if (this.procs.has(bot.id)) {
      this.stop(bot);
      const timer = setTimeout(() => {
        this.restartTimers.delete(bot.id);
        const current = getDb().bots.find((b) => b.id === bot.id);
        if (current) this.start(current);
      }, 1500);
      this.restartTimers.set(bot.id, timer);
      return { ok: true };
    }
    return this.start(bot);
  }

  install(bot, kind, packages) {
    const tokens = String(packages || '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return { ok: false, error: 'No packages specified' };
    if (tokens.some((t) => t.startsWith('-'))) {
      return { ok: false, error: 'Package names cannot start with "-"' };
    }
    if (this.installs.has(bot.id)) {
      return { ok: false, error: 'An install is already running for this bot' };
    }

    const dir = this.botDir(bot);
    if (!fs.existsSync(dir)) return { ok: false, error: 'Bot directory is missing' };

    const isNpm = kind === 'npm';
    const cmd = isNpm ? 'npm' : 'pip3';
    const args = isNpm
      ? ['install', '--no-audit', '--no-fund', ...tokens]
      : ['install', ...tokens];

    this.installs.add(bot.id);
    logStore.append(bot.id, `Installing packages: ${tokens.join(' ')}`, 'sys');
    emitAll({ type: 'status', botId: bot.id, status: this.status(bot) });

    const child = spawn(cmd, args, { cwd: dir, env: process.env, detached: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => this.pipe(bot.id, d, 'out'));
    child.stderr.on('data', (d) => this.pipe(bot.id, d, 'err'));
    child.on('error', (err) => {
      logStore.append(bot.id, `Install failed: ${err.message}`, 'err');
    });
    child.on('exit', (code) => {
      this.installs.delete(bot.id);
      logStore.append(
        bot.id,
        code === 0 ? 'Install finished successfully.' : `Install failed (exit code ${code}).`,
        code === 0 ? 'sys' : 'err'
      );
    });
    return { ok: true };
  }

  isInstalling(botId) {
    return this.installs.has(botId);
  }

  cleanupStale() {
    for (const bot of getDb().bots) {
      const file = this.pidFile(bot);
      let pid;
      try {
        pid = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
      } catch {
        continue;
      }
      try {
        process.kill(pid, 0);
        this.killGroup(pid, 'SIGKILL');
        logStore.append(bot.id, `Killed stale process ${pid} left over from a previous panel run`, 'sys');
      } catch {}
      try {
        fs.unlinkSync(file);
      } catch {}
    }
  }

  autostartAll() {
    for (const bot of getDb().bots) {
      if (bot.autoStart) {
        const res = this.start(bot);
        if (!res.ok) logStore.append(bot.id, `Auto-start failed: ${res.error}`, 'err');
      }
    }
  }

  destroy(bot) {
    const pending = this.restartTimers.get(bot.id);
    if (pending) {
      clearTimeout(pending);
      this.restartTimers.delete(bot.id);
    }
    if (this.procs.has(bot.id)) {
      const info = this.procs.get(bot.id);
      info.stopRequested = true;
      this.killGroup(info.pid, 'SIGKILL');
      this.procs.delete(bot.id);
    }
    logStore.delete(bot.id);
    try {
      fs.unlinkSync(this.pidFile(bot));
    } catch {}
    fs.rmSync(this.botDir(bot), { recursive: true, force: true });
  }
}

export const botManager = new BotManager();
