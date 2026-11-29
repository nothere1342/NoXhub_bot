import { WebSocketServer } from 'ws';
import { getUser } from './auth.js';
import { getDb } from './db.js';
import { logStore } from './logs.js';

const clients = new Set();
const subs = new Map();

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

export function emit(botId, obj) {
  for (const ws of clients) {
    if (subs.get(ws)?.has(botId)) send(ws, obj);
  }
}

export function emitAll(obj) {
  for (const ws of clients) send(ws, obj);
}

function canAccess(user, botId) {
  const bot = getDb().bots.find((b) => b.id === botId);
  if (!bot) return null;
  if (user.role === 'admin' || bot.ownerId === user.id) return bot;
  return null;
}

export function attachWs(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') {
      socket.destroy();
      return;
    }
    const user = getUser(req);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      subs.set(ws, new Set());
      ws.on('close', () => {
        clients.delete(ws);
        subs.delete(ws);
      });
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg.type !== 'subscribe') return;
        const ids = Array.isArray(msg.botIds) ? msg.botIds : msg.botId ? [msg.botId] : [];
        for (const botId of ids) {
          if (!canAccess(user, botId)) continue;
          subs.get(ws).add(botId);
          if (msg.withHistory !== false && msg.botId === botId) {
            send(ws, { type: 'logs', botId, lines: logStore.get(botId) });
          }
        }
      });
    });
  });
}
