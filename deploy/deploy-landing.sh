#!/bin/sh
# Copy the landing page and the read-only app (with exported runs) to the server. No keys, no backend.
# Usage: HOST=deploy@your-server KEY=~/.ssh/your_key deploy/deploy-landing.sh
# No defaults on purpose: the server address and the key path do not belong in the repo. Use a non-root user that
# can write to $DIR.
set -e
: "${HOST:?Set HOST to user@server (a non-root deploy user is best)}"
: "${KEY:?Set KEY to the path of the SSH private key for that user}"
DIR=${DIR:-/var/www/foureyes.cls9.com}
cd "$(dirname "$0")/.."
node scripts/export-public.mjs
cp eval/summary.json web/eval-summary.json
cd web
ssh -i "$KEY" "$HOST" "mkdir -p $DIR/vendor $DIR/agents $DIR/.well-known"
scp -i "$KEY" -q index.html landing.css landing.js base.css eyes.svg og.png app.html app.css app.js slip.js ens.js state.json eval-summary.json "$HOST:$DIR/"
scp -i "$KEY" -q vendor/ethers.umd.min.js "$HOST:$DIR/vendor/"
scp -i "$KEY" -q agents/trader.json agents/risk.json "$HOST:$DIR/agents/"
scp -i "$KEY" -q .well-known/agent-registration.json "$HOST:$DIR/.well-known/"
echo "deployed to $DIR"
