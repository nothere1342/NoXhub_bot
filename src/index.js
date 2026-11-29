import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { config, ensureDirs } from './config.js';
import { loadDb } from './db.js';
import { ensureAdminUser, getUser } from './auth.js';
import { botManager } from './runner.js';
import { attachWs } from './ws.js';
import { startSampler } from './stats.js';
import authRouter from './routes/auth.js';
import botsRouter from './routes/bots.js';
import adminRouter from './routes/admin.js';
import { startDiscord } from './discordbot.js';

ensureDirs();
loadDb();

const creds = ensureAdminUser();
if (creds) {
  const credFile = path.join(config.dataDir, 'admin-credentials.txt');
  const text = `BotPanel admin account (created ${new Date().toISOString()})\nUsername: ${creds.username}\nPassword: ${creds.password}\n\nDelete this file after saving the password.\n`;
  fs.writeFileSync(credFile, text, { mode: 0o600 });
  console.log('');
  console.log('==============================================');
  console.log('  First run: created admin account');
  console.log(`  Username: ${creds.username}`);
  console.log(`  Password: ${creds.password}`);
  console.log(`  (also saved to ${credFile})`);
  console.log('  Change the password after first login.');
  console.log('==============================================');
  console.log('');
}

botManager.cleanupStale();
botManager.autostartAll();
startSampler();
startDiscord();

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json({ limit: '30mb' }));

app.get('/api/brand', (req, res) => {
  res.json({ name: config.panelName });
});

app.use('/api/auth', authRouter);
app.use('/api/bots', botsRouter);
app.use('/api/admin', adminRouter);

app.use(express.static(path.join(config.root, 'public')));

const server = http.createServer(app);
attachWs(server);

server.listen(config.port, config.host, () => {
  console.log(`BotPanel running at http://${config.host}:${config.port} (data: ${config.dataDir})`);
});
