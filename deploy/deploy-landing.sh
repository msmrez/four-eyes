#!/bin/sh
# Copy the landing page and the read-only app (with exported runs) to the server. No keys, no backend.
set -e
KEY=${KEY:-$HOME/Desktop/privatekey.pem}
HOST=${HOST:-root@45.136.5.210}
DIR=/var/www/foureyes.cls9.com
cd "$(dirname "$0")/.."
node scripts/export-public.mjs
cp eval/summary.json web/eval-summary.json
cd web
ssh -i "$KEY" "$HOST" "mkdir -p $DIR/vendor $DIR/agents $DIR/.well-known"
scp -i "$KEY" -q index.html landing.css landing.js base.css eyes.svg app.html app.css app.js ens.js state.json eval-summary.json "$HOST:$DIR/"
scp -i "$KEY" -q vendor/ethers.umd.min.js "$HOST:$DIR/vendor/"
scp -i "$KEY" -q agents/trader.json agents/risk.json "$HOST:$DIR/agents/"
scp -i "$KEY" -q .well-known/agent-registration.json "$HOST:$DIR/.well-known/"
echo "deployed to $DIR"
