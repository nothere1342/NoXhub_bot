#!/usr/bin/env bash
# BotPanel installer for a fresh VPS (Debian/Ubuntu).
# Usage: sudo bash install.sh
set -e

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root: sudo bash install.sh"
  exit 1
fi

echo "==> Checking Node.js..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -e 'console.log(process.versions.node.split(".")[0])')" -lt 18 ]; then
  echo "==> Installing Node.js 20 LTS..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y curl ca-certificates
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  else
    echo "Unsupported package manager. Install Node.js >= 18 manually."
    exit 1
  fi
fi
echo "    Node $(node --version)"

echo "==> Ensuring git..."
if ! command -v git >/dev/null 2>&1; then
  apt-get install -y git 2>/dev/null || dnf install -y git
fi

echo "==> Installing panel dependencies..."
cd "$(dirname "$0")"
npm install --omit=dev --no-audit --no-fund

echo "==> Creating systemd service..."
cat > /etc/systemd/system/botpanel.service <<UNIT
[Unit]
Description=BotPanel - Discord bot hosting panel
After=network.target

[Service]
Type=simple
WorkingDirectory=$(pwd)
ExecStart=$(command -v node) src/index.js
Restart=always
RestartSec=5
# Hardening: panel runs as root here so it can manage bots; remove User line if you create a dedicated user
User=root
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable botpanel
systemctl restart botpanel

sleep 2
echo ""
echo "=============================================="
echo " BotPanel is installed and running!"
echo " URL: http://$(curl -s --max-time 4 ifconfig.me 2>/dev/null || echo YOUR_SERVER_IP):3000"
echo ""
echo " Admin username/password: check"
echo "   $(pwd)/data/admin-credentials.txt"
echo " or the server console: journalctl -u botpanel -n 30"
echo ""
echo " Useful commands:"
echo "   systemctl status botpanel"
echo "   journalctl -u botpanel -f"
echo "   systemctl restart botpanel"
echo "=============================================="
