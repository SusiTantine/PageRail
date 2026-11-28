#!/usr/bin/env bash
# Restore the demo WordPress database to the snapshot taken by seed.sh.
set -euo pipefail
cd "$(dirname "$0")"
# Git Bash on Windows rewrites container paths like /var/www/html into C:/Program Files/Git/...
export MSYS_NO_PATHCONV=1
docker compose run --rm -T cli db import /var/www/html/pagerail-seed.sql
docker compose run --rm -T cli cache flush >/dev/null 2>&1 || true
