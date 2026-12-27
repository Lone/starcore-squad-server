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

if pm2 describe xhqb-server >/dev/null 2>&1; then
  pm2 reload deploy/ecosystem.config.cjs --update-env
else
  pm2 start deploy/ecosystem.config.cjs
fi

pm2 save
echo "Deployed xhqb-server successfully."
