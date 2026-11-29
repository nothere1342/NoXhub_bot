import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const MAX_BUFFER = 1000;
const MAX_LOG_FILE = 5 * 1024 * 1024;

class LogStore {
  constructor() {
    this.buffers = new Map();
    this.seq = 0;
  }

  bufferFor(botId) {
    let buf = this.buffers.get(botId);
    if (!buf) {
      buf = [];
      this.buffers.set(botId, buf);
    }
    return buf;
  }

  append(botId, line, stream = 'out') {
    this.seq += 1;
    const entry = { seq: this.seq, t: Date.now(), stream, line: String(line) };
    const buf = this.bufferFor(botId);
    buf.push(entry);
    if (buf.length > MAX_BUFFER) buf.splice(0, buf.length - MAX_BUFFER);
    this.appendFile(botId, `[${new Date(entry.t).toISOString()}] [${stream}] ${entry.line}\n`);
    return entry;
  }

  get(botId, afterSeq = 0, count = 500) {
    const buf = this.buffers.get(botId) || [];
    const filtered = afterSeq > 0 ? buf.filter((e) => e.seq > afterSeq) : buf;
    return filtered.slice(-count);
  }

  clear(botId) {
    this.buffers.set(botId, []);
    fs.promises.writeFile(this.logFile(botId), '').catch(() => {});
  }

  delete(botId) {
    this.buffers.delete(botId);
    for (const suffix of ['.log', '.log.old']) {
      fs.promises.rm(path.join(config.logsDir, botId + suffix), { force: true }).catch(() => {});
    }
  }

  logFile(botId) {
    return path.join(config.logsDir, `${botId}.log`);
  }

  appendFile(botId, text) {
    const file = this.logFile(botId);
    fs.stat(file, (err, st) => {
      if (!err && st.size > MAX_LOG_FILE) {
        fs.rename(file, file + '.old', () => fs.appendFile(file, text, () => {}));
      } else {
        fs.appendFile(file, text, () => {});
      }
    });
  }
}

export const logStore = new LogStore();
