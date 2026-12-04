#!/bin/sh
# Copy the landing page and the read-only app (with exported runs) to the server. No keys, no backend.
set -e
KEY=${KEY:-$HOME/Desktop/privatekey.pem}
HOST=${HOST:-root@45.136.5.210}
DIR=/var/www/foureyes.cls9.com
cd "$(dirname "$0")/.."
node scripts/export-public.mjs
cd web
ssh -i "$KEY" "$HOST" "mkdir -p $DIR"
scp -i "$KEY" -q index.html landing.css landing.js base.css eyes.svg app.html app.css app.js state.json "$HOST:$DIR/"
echo "deployed to $DIR"
