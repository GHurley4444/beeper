#!/usr/bin/env bash
# Deploys Beeper to the GPD (headcrab) over SSH:
#   1. the web app into ~/beeper-web, swapped in one step so the phone never sees a
#      half-copied version (Tailscale serves it at https://headcrab.tail8aa062.ts.net/beeper/)
#   2. the notifier into ~/beeper-push, run by the beeper-push user service on
#      127.0.0.1:4175 (Tailscale serves it at .../beeper-api/)
# Uses the `gpd` host from ~/.ssh/config (key-based; Tailscale SSH is off on the GPD).
# One-time setup on the GPD (sudo), see web/README.md:
#   sudo tailscale serve --bg --https=443 --set-path=/beeper /home/g5/beeper-web
#   sudo tailscale serve --bg --https=443 --set-path=/beeper-api http://127.0.0.1:4175
#
#   bash tools/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
HOST="${BEEPER_HOST:-gpd}"

node --test test/*.test.js >/dev/null || { echo "app tests failed; not deploying" >&2; exit 1; }
(cd ../push && node --test test/*.test.mjs >/dev/null) || { echo "notifier tests failed; not deploying" >&2; exit 1; }

# package.json marks the folder as ES modules, so the notifier can load js/engine.js.
tar -czf - index.html styles.css manifest.webmanifest sw.js data.js package.json js img fonts |
  ssh -o BatchMode=yes "$HOST" 'set -e
    rm -rf ~/beeper-web.new && mkdir ~/beeper-web.new
    tar -xzf - -C ~/beeper-web.new
    chmod -R a+rX ~/beeper-web.new
    if [ -d ~/beeper-web ]; then mv ~/beeper-web ~/beeper-web.old; fi
    mv ~/beeper-web.new ~/beeper-web
    rm -rf ~/beeper-web.old
    echo "app: $(find ~/beeper-web -type f | wc -l) files, $(grep -o "beeper-[0-9]*" ~/beeper-web/sw.js | head -1)"'

tar -czf - -C ../push server.mjs package.json package-lock.json beeper-push.service |
  ssh -o BatchMode=yes "$HOST" 'set -e
    mkdir -p ~/beeper-push ~/.config/systemd/user
    tar -xzf - -C ~/beeper-push
    cd ~/beeper-push && npm ci --omit=dev --no-audit --no-fund --silent
    cp beeper-push.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable beeper-push --quiet
    systemctl --user restart beeper-push
    sleep 1
    printf "notifier: "; node -e "fetch(\"http://127.0.0.1:4175/health\").then(r => r.text()).then(console.log)"'
