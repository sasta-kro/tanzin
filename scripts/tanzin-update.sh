#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
git pull --ff-only origin main

sudo docker compose -p tanzin --env-file /srv/tanzin/tanzin.env \
    -f compose.prod.yml -f /srv/tanzin/host.compose.yml \
    up -d --build --no-deps --wait api web
