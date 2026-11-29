#!/bin/sh
# launchd から外し、plist を消す。KURUMI_PLIST_DIR を指定すると、plist を消すだけで bootout しない。
set -eu

LABEL=dev.kurumi.host
PLIST=${KURUMI_PLIST_DIR:-$HOME/Library/LaunchAgents}/$LABEL.plist

[ -n "${KURUMI_PLIST_DIR:-}" ] || launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "removed $LABEL"
