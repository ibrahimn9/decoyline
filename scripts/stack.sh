#!/bin/sh
# The dev stack, behind `pnpm stack:up`, `pnpm stack:down` and `pnpm stack:reset`.
set -eu
cd "$(dirname "$0")/../infra/compose"

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created infra/compose/.env from .env.example"
fi

case "${1:-}" in
  up) docker compose up -d --wait ;;
  # Our database and the copies are kept. The sample source lives in memory and starts fresh.
  down) docker compose down ;;
  # Also deletes the dev stack's own two volumes.
  reset) docker compose down --volumes ;;
  *)
    echo "usage: stack.sh up|down|reset" >&2
    exit 2
    ;;
esac
