#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/xhqb/ant-server}"
cd "$APP_DIR"

if [ ! -f .env ]; then
  echo "ERROR: $APP_DIR/.env not found. Copy .env.example and fill production secrets first."
  exit 1
fi

git pull --ff-only origin main
npm ci
npx prisma generate
npx prisma db push --skip-generate
npm run build

systemctl restart xhqb-server
systemctl is-active --quiet xhqb-server
echo "Deployed xhqb-server successfully."
