#!/usr/bin/env bash
# One-time VPS setup + deploy. Run as root on a fresh Ubuntu/Debian box:
#   bash deploy/deploy.sh
# Assumes: the repo is cloned at the current directory, .env is filled in (DOMAIN, LLM_API_KEY, passwords),
# and the DNS A record for $DOMAIN already points at this server.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null; then
  echo "[deploy] installing docker"
  curl -fsSL https://get.docker.com | sh
fi

if command -v ufw >/dev/null; then
  echo "[deploy] firewall: allow only ssh, http, https"
  ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
fi

[ -f .env ] || { echo "[deploy] .env missing: cp .env.example .env and fill DOMAIN, LLM_API_KEY and the passwords"; exit 1; }
grep -q '^DOMAIN=' .env || { echo "[deploy] add DOMAIN=explorer.example.com to .env"; exit 1; }

echo "[deploy] building and starting"
cd deploy
docker compose -f docker-compose.prod.yml --env-file ../.env up -d --build
docker compose -f docker-compose.prod.yml ps
echo "[deploy] initial load runs in the background; follow it with:"
echo "  docker compose -f deploy/docker-compose.prod.yml logs -f init"
