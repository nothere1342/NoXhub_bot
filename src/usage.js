import fs from 'node:fs';
import path from 'node:path';

export async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      total += await dirSize(full);
    } else if (e.isFile()) {
      try {
        total += (await fs.promises.stat(full)).size;
      } catch {}
    }
  }
  return total;
}

const cache = new Map();
const CACHE_TTL = 60 * 1000;

export async function botDiskUsage(botDir, { fresh = false } = {}) {
  if (!fresh) {
    const hit = cache.get(botDir);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.size;
  }
  const size = await dirSize(botDir);
  cache.set(botDir, { size, at: Date.now() });
  return size;
}
