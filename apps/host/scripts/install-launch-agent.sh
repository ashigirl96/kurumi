#!/bin/sh
set -eu

INSTANCE=${1:-}
if ! printf '%s' "$INSTANCE" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$'; then
  echo "usage: $0 <instance name> (lowercase letters, digits and single hyphens)" >&2
  exit 2
fi
LABEL=dev.kurumi.host.$INSTANCE
HERE=$(cd "$(dirname "$0")" && pwd)
MAIN=$(cd "$HERE/../src" && pwd)/main.ts
KURUMI_HOME=${KURUMI_HOME:-$HOME/.kurumi}
[ -d "$KURUMI_HOME/instances/$INSTANCE" ] || { echo "no instance named $INSTANCE; run: bun run kurumi instance create $INSTANCE" >&2; exit 1; }
BUN=$(command -v bun) || { echo "bun not found in PATH" >&2; exit 1; }
BUN=$(cd "$(dirname "$BUN")" && pwd)/$(basename "$BUN")

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

DIR=${KURUMI_PLIST_DIR:-$HOME/Library/LaunchAgents}
PLIST=$DIR/$LABEL.plist
LOG=$KURUMI_HOME/instances/$INSTANCE/logs/host.log
mkdir -p "$DIR" "$(dirname "$LOG")"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$(xml "$BUN")</string><string>$(xml "$MAIN")</string><string>--instance</string><string>$(xml "$INSTANCE")</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>KURUMI_HOME</key><string>$(xml "$KURUMI_HOME")</string>
  </dict>
</dict></plist>
PLIST_EOF
plutil -lint "$PLIST" >/dev/null

if [ -n "${KURUMI_PLIST_DIR:-}" ]; then
  echo "wrote $PLIST (not registered)"
  exit 0
fi

DOMAIN=gui/$(id -u)
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "registered $LABEL; log: $LOG"
