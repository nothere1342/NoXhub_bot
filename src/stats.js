import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { getDb } from './db.js';
import { botDiskUsage } from './usage.js';
import { botManager } from './runner.js';
import { logStore } from './logs.js';
import { emitAll } from './ws.js';

const SAMPLE_MS = 3000;
const CLOCK_TICKS = 100;
const OVER_LIMIT_SAMPLES = 5;

const cpuHistory = new Map();
const throttled = new Set();
const diskWarned = new Set();
let lastCpuTicks = new Map();
let lastCpus = os.cpus();
let lastSampleAt = Date.now();
let lastBotStats = {};
let lastSystem = null;

function cpuTime(cpus) {
  return cpus.reduce((acc, c) => acc + c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq, 0);
}

function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(parts[11]) + Number(parts[12]);
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rss = /VmRSS:\s+(\d+)/.exec(status);
    return { ticks, rssKB: rss ? Number(rss[1]) : 0 };
  } catch {
    return null;
  }
}

export function getBotStats() {
  return lastBotStats;
}

export async function getSystemStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  let disk = null;
  try {
    const st = await fs.promises.statfs(config.dataDir);
    disk = { total: st.blocks * st.bsize, free: st.bfree * st.bsize };
  } catch {}
  return {
    cpuCount: os.cpus().length,
    loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
    cpuPercent: lastSystem?.cpuPercent ?? 0,
    memTotal: totalMem,
    memFree: freeMem,
    memUsed: totalMem - freeMem,
    disk,
    platform: `${os.type()} ${os.arch()}`,
    uptime: os.uptime(),
  };
}

function sampleSystem(now) {
  const cpus = os.cpus();
  const totalNow = cpuTime(cpus);
  const totalPrev = cpuTime(lastCpus);
  const idleNow = cpus.reduce((acc, c) => acc + c.times.idle, 0);
  const idlePrev = lastCpus.reduce((acc, c) => acc + c.times.idle, 0);
  const cpuPercent = totalNow > totalPrev ? Math.round((1 - (idleNow - idlePrev) / (totalNow - totalPrev)) * 1000) / 10 : 0;
  lastCpus = cpus;
  return { cpuPercent, at: now };
}

function enforceMemoryLimit(bot, info, memMB) {
  if (!bot.maxMemoryMB || bot.maxMemoryMB <= 0) return;
  if (memMB <= bot.maxMemoryMB) {
    info.overLimitCount = 0;
    return;
  }
  info.overLimitCount += 1;
  if (info.overLimitCount === 1) {
    logStore.append(bot.id, `Memory usage ${Math.round(memMB)}MB exceeds the ${bot.maxMemoryMB}MB limit`, 'err');
  }
  if (info.overLimitCount >= OVER_LIMIT_SAMPLES) {
    logStore.append(bot.id, `Killing process: over memory limit for ${OVER_LIMIT_SAMPLES * SAMPLE_MS / 1000}s`, 'err');
    info.stopRequested = false;
    botManager.killGroup(info.pid, 'SIGKILL');
    info.overLimitCount = 0;
  }
}

export function startSampler() {
  setInterval(() => {
    const now = Date.now();
    const elapsed = (now - lastSampleAt) / 1000;
    lastSampleAt = now;

    const botStats = {};
    const nextCpuTicks = new Map();
    for (const [botId, info] of botManager.procs) {
      const sample = readProc(info.pid);
      if (!sample) continue;
      nextCpuTicks.set(info.pid, sample.ticks);
      const prev = lastCpuTicks.get(info.pid);
      const cpuPercent = prev !== undefined ? Math.max(0, ((sample.ticks - prev) / elapsed / CLOCK_TICKS) * 100) : 0;
      const memMB = sample.rssKB / 1024;
      botStats[botId] = { cpu: Math.round(cpuPercent * 10) / 10, mem: Math.round(memMB * 10) / 10, pid: info.pid };

      const bot = getBot(botId);
      if (bot) {
        enforceMemoryLimit(bot, info, memMB);
        enforceCpuLimit(bot, info, botStats[botId].cpu);
      }
    }
    for (const botId of [...cpuHistory.keys()]) {
      if (!botManager.procs.has(botId)) cpuHistory.delete(botId);
    }
    lastCpuTicks = nextCpuTicks;
    lastBotStats = botStats;
    for (const bot of getDb().bots) checkStorageLimit(bot).catch(() => {});

    lastSystem = sampleSystem(now);
    getSystemStats().then((system) => {
      emitAll({ type: 'stats', bots: botStats, system });
    });
  }, SAMPLE_MS);
  lastSystem = { cpuPercent: 0 };
}

function enforceCpuLimit(bot, info, cpuPercent) {
  const limit = bot.cpuPercent || 0;
  if (!limit || !info.child) return;
  let hist = cpuHistory.get(bot.id) || [];
  hist.push(cpuPercent);
  if (hist.length > 10) hist.shift();
  cpuHistory.set(bot.id, hist);
  if (hist.length < 10) return;
  const avg = hist.reduce((a, b) => a + b, 0) / hist.length;
  if (avg > limit && !throttled.has(bot.id)) {
    throttled.add(bot.id);
    logStore.append(bot.id, `CPU averaging ${Math.round(avg)}% (limit ${limit}% of one core) — throttling`, 'err');
    botManager.killGroup(info.pid, 'SIGSTOP');
    setTimeout(() => {
      throttled.delete(bot.id);
      try {
        process.kill(-info.pid, 'SIGCONT');
      } catch {
        try {
          process.kill(info.pid, 'SIGCONT');
        } catch {}
      }
    }, 1500);
  }
}

async function checkStorageLimit(bot) {
  if (!bot.storageMB || bot.storageMB <= 0) return;
  const usedMB = (await botDiskUsage(botManager.botDir(bot))) / (1024 * 1024);
  if (usedMB > bot.storageMB && !diskWarned.has(bot.id)) {
    diskWarned.add(bot.id);
    logStore.append(bot.id, `Storage quota exceeded: ${Math.round(usedMB)}MB used of ${bot.storageMB}MB — uploads and file saves are blocked until you free space`, 'err');
  } else if (usedMB <= bot.storageMB) {
    diskWarned.delete(bot.id);
  }
}

function getBot(botId) {
  return getDb().bots.find((b) => b.id === botId) || null;
}
