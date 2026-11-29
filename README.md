# 🤖 BotPanel

Self-hosted panel for hosting **Node.js** and **Python** Discord bots on a VPS.
Think "mini Pterodactyl" — but for Discord bots and 10x simpler.

## Features

- **Multi-bot hosting** — each bot gets its own folder, process, and logs
- **Start / Stop / Restart** from the dashboard, with **auto-restart on crash** (with crash-loop protection)
- **Live console** — streaming logs over WebSocket, log download, ANSI-colored streams
- **File manager** — browse, create, edit, upload, and delete files in the browser (code editor included)
- **One-click dependency install** — `npm install discord.js` or `pip install discord.py` straight from the panel
- **Discord token verification** — validates a bot token against the Discord API and can save it as `DISCORD_TOKEN`
- **Per-bot memory limit** — the panel kills bots that exceed their cap
- **Multi-user** — user accounts with roles; users only see their own bots, admins see everything
- **System stats** — CPU, RAM, disk, and per-bot usage on the dashboard
- **Auto-start on panel boot** per bot
- **Discord hosting bot** — users run `/account create` in your Discord server and
  automatically get a bot server with the same fixed specs, plus panel login
  credentials DM'd to them

## Discord hosting bot (auto-provisioning)

Admin → **Discord hosting bot** panel:

1. Create a Discord application at discord.com/developers, add a **bot**, copy
   the token.
2. Paste the token, set the **plan** (RAM, CPU %, storage, servers per user,
   auto-restart) and your panel URL, hit **Save & connect**.
3. Click the generated **invite link** to add the bot to your Discord server.

Default plan (same for everyone): **512 MB RAM · 0.5 CPU core · 2 GB storage ·
1 server per person**. CPU is enforced by automatic throttling (SIGSTOP/SIGCONT
duty-cycling) and storage by blocking uploads/saves over quota.

### Creation limit (waves)

Limit how many servers can be created per time window (e.g. **100 per 24h** —
after 100 signups the bot says the limit is reached, and the next window allows
100 more). Set it in Admin → Discord hosting bot → *Max new servers per window*,
or live from Discord:

```
/admin limit limit:<n> hours:<h>   set the wave size and window (0 = unlimited)
/admin resetlimit                  reset the counter right now
```

The counter also resets itself automatically when the window expires, and
`/admin stats` shows how many slots are left. Admins/owners are exempt.

Users then get (everything is ephemeral/private):

```
/account create  →  opens a form: Email, Username, Bot name, Runtime
                    → account + server created, password auto-generated
                      (nox.<username>.xxxx) and shown once
/account list    their server + status
/account start|stop|restart
/account delete  their server (permanent)
/account specs   the plan everyone gets
```

### Owner commands (`/admin`)

Discord users listed in `ownerDiscordIds` in `config.json` can use:

```
/admin stats                 panel overview: accounts, servers, plan, uptime
/admin servers               list every bot server + owner + status
/admin users                 list registered accounts
/admin setlimit username:<name> limit:<1-10>
                             let one user create more servers
/admin delete name:<name>    force-delete any bot server
/admin limit limit:<n> hours:<h>
                             max servers created per time window (0 = unlimited)
/admin resetlimit            reset the creation counter now
```

Owners also bypass the 1-server-per-person limit and get the **admin** panel
role when they sign up through the bot.

To set owners, add their Discord user IDs to `config.json`:

```json
"ownerDiscordIds": ["1147178007920914553", "1321312965093232711"]
```

Accounts are linked to the Discord user ID — one account per person, so a VPN
or a different IP changes nothing: a second attempt answers *"You have already
made your server"*. Regular users creating bots in the panel web UI get the
same plan limits; admins are exempt.

## Quick start (VPS)

```bash
git clone <your-repo-url> botpanel
cd botpanel
sudo bash install.sh
```

The installer installs Node.js 20 if missing, sets up a systemd service
(`botpanel`) that survives reboots, and starts the panel on port **3000**.

On first run an admin account is created automatically — the password is
printed to the console and saved to `data/admin-credentials.txt`
(**delete that file after saving the password**).

Then open `http://YOUR_VPS_IP:3000`.

> Open the port if needed: `sudo ufw allow 3000/tcp`
> The panel is plain HTTP by default — see *Security notes* below.

## Manual start (no systemd)

```bash
npm install
npm start
```

## Hosting your first Discord bot

1. **Dashboard → New Bot**, pick Node.js or Python.
2. Open the bot → **Files** tab → write your code (or upload a `.zip`'s contents / files).
3. **Settings → Install packages**: e.g. `discord.js` or `discord.py`.
4. **Settings → Discord token**: paste your bot token, hit *Verify*, keep
   *Save as DISCORD_TOKEN* checked.
5. **Console** tab → press **Start**. Logs stream live.

Minimal Node.js example (`index.js`):

```js
const { Client, GatewayIntentBits } = require('discord.js');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.once('ready', () => console.log('Logged in as', client.user.tag));
client.login(process.env.DISCORD_TOKEN);
```

Minimal Python example (`main.py`):

```python
import discord
from discord.ext import commands

intents = discord.Intents.default()
bot = commands.Bot(command_prefix='!', intents=intents)

@bot.event
async def on_ready():
    print('Logged in as', bot.user)

bot.run(os.environ['DISCORD_TOKEN'])
```

> Tip: set the entry file in **Settings** if your main file isn't `index.js` / `main.py`.

## Configuration

Optional `config.json` in the project root:

```json
{ "port": 3000, "host": "0.0.0.0", "dataDir": "/var/lib/botpanel" }
```

Everything else (users, bots, logs, uploaded files) lives in `data/` — back that
folder up and you've backed up the whole panel.

## Security notes (read this)

**How bots are isolated:** each bot runs as a normal OS process launched by the
panel — the same Linux user as the panel itself. This keeps setup trivial, but
it means:

- Only give panel accounts to people you trust. A user with file-manager
  access can run arbitrary code with the panel user's permissions.
- The memory limit is enforced by the panel (killing over-limit processes), not
  by the kernel. CPU is not capped per bot.
- For hard isolation you can later run the panel in Docker or give each bot its
  own Linux user — both are possible upgrades on top of this codebase.

**Recommended hardening:**

1. Put the panel behind a reverse proxy with HTTPS (Caddy does this in ~3 lines
   of config with automatic Let's Encrypt certificates).
2. Use a strong admin password and delete `data/admin-credentials.txt`.
3. Keep the VPS firewall tight: only ports 22/80/443 (and 3000 if not proxied).
4. Don't paste bot tokens anywhere except the panel's token field (they're
   stored in `data/db.json` — keep `data/` private, it already is).

## API

Everything the UI does is a REST call — handy for scripting:

```
POST /api/auth/login          {username, password}
GET  /api/bots                list bots
POST /api/bots                create bot
POST /api/bots/:id/start|stop|restart
GET  /api/bots/:id/logs?after=N
GET  /api/bots/:id/files?path=...
PUT  /api/bots/:id/files/raw  {path, content}
POST /api/bots/:id/install    {kind: npm|pip, packages}
POST /api/bots/:id/verify-token {token, save}
GET  /api/admin/system        system stats (admin)
```

Logs also stream live over WebSocket at `/ws` (session cookie required).

## Project layout

```
src/
  index.js    server entry: express + ws + boot sequence
  runner.js   process manager (spawn/stop/restart/crash-loop/memory kill)
  stats.js    per-bot CPU/RAM sampler + system stats
  logs.js     log ring buffer + log files
  auth.js     scrypt passwords, signed session cookies
  db.js       JSON data store (data/db.json)
  routes/     auth, bots (+file manager), admin
public/       single-page frontend (vanilla JS, no build step)
```
