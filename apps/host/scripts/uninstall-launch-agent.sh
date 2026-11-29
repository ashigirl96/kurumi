#!/bin/sh
set -eu

INSTANCE=${1:-}
if ! printf '%s' "$INSTANCE" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$'; then
  echo "usage: $0 <instance name> (lowercase letters, digits and single hyphens)" >&2
  exit 2
fi
LABEL=dev.kurumi.host.$INSTANCE
PLIST=${KURUMI_PLIST_DIR:-$HOME/Library/LaunchAgents}/$LABEL.plist

[ -n "${KURUMI_PLIST_DIR:-}" ] || launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "removed $LABEL"
