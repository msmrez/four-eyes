#!/bin/sh
# Copy the static landing page to the server. Only landing files; the interactive app (app.*) stays local.
set -e
KEY=${KEY:-$HOME/Desktop/privatekey.pem}
HOST=${HOST:-root@45.136.5.210}
DIR=/var/www/foureyes.cls9.com
cd "$(dirname "$0")/../web"
ssh -i "$KEY" "$HOST" "mkdir -p $DIR"
scp -i "$KEY" -q index.html landing.css landing.js base.css eyes.svg "$HOST:$DIR/"
echo "deployed to $DIR"
