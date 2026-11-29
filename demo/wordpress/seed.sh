#!/usr/bin/env bash
# Install and seed the demo WordPress, then save a DB snapshot used by reset.sh.
set -euo pipefail
cd "$(dirname "$0")"
# Git Bash on Windows rewrites container paths like /var/www/html into C:/Program Files/Git/...
export MSYS_NO_PATHCONV=1

URL="http://localhost:8080"
wp() { docker compose run --rm -T cli "$@"; }

docker compose up -d db wordpress

echo "waiting for WordPress files ..."
for _ in $(seq 1 60); do
  if docker compose exec -T wordpress test -f /var/www/html/wp-config.php 2>/dev/null; then break; fi
  sleep 2
done

if ! wp core is-installed >/dev/null 2>&1; then
  wp core install --url="$URL" --title="PageRail Demo" \
    --admin_user=admin --admin_password=pagerail-demo --admin_email=admin@example.test --skip-email
fi

# English admin UI (rails match English labels) and the Classic Editor
wp site switch-language en_US >/dev/null 2>&1 || true
wp user update admin --locale=en_US
wp plugin install classic-editor --activate
wp option update classic-editor-replace classic
wp option update classic-editor-allow-users disallow

# A second administrator with a Chinese admin UI, for trying PageRail on a Chinese interface.
# The site language and `admin` stay English, so the demo rails keep matching.
wp language core install zh_CN
wp language plugin install classic-editor zh_CN || true
if ! wp user get zh_admin >/dev/null 2>&1; then
  wp user create zh_admin zh_admin@example.test --role=administrator --user_pass=pagerail-demo
fi
wp user update zh_admin --locale=zh_CN

# Remove default content, then add known seed posts
wp post delete $(wp post list --post_type=post,page --format=ids) --force >/dev/null 2>&1 || true
wp post create --post_type=post --post_status=publish --post_title="Hello PageRail" --post_content="Seed post one."
wp post create --post_type=post --post_status=publish --post_title="Quarterly report" --post_content="Seed post two."
wp post create --post_type=post --post_status=draft --post_title="Draft idea" --post_content="Seed draft."

wp db export /var/www/html/pagerail-seed.sql
echo "seeded; snapshot saved to the wp volume as pagerail-seed.sql"
wp post list --post_type=post --fields=ID,post_title,post_status
