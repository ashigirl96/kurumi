#!/bin/sh
set -eu

LABEL=dev.kurumi.host
PLIST=${KURUMI_PLIST_DIR:-$HOME/Library/LaunchAgents}/$LABEL.plist

[ -n "${KURUMI_PLIST_DIR:-}" ] || launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "removed $LABEL"
