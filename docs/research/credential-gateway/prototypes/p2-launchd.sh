#!/bin/sh
# PROTOTYPE P2: can a LaunchAgent read the login keychain (and run op) with no GUI prompt?
#   sh p2-launchd.sh a|b > out/p2-<a|b>.txt
# a: throwaway keychain item (created and deleted here). b: the user's kurumi/op-service-account item (read only).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
WHICH=${1:?a or b}
LABEL=dev.kurumi.proto.p2$WHICH
PLIST=$HOME/Library/LaunchAgents/$LABEL.plist
LOG=$HERE/out/run/p2$WHICH.log
DOMAIN=gui/$(id -u)
mkdir -p "$HERE/out/run"
: > "$LOG"

cleanup() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
  rm -f "$PLIST"
  if [ "$WHICH" = a ]; then
    security delete-generic-password -s kurumi-proto-p2a -a canary >/dev/null 2>&1
    echo "cleanup: throwaway item present after delete? $(security find-generic-password -s kurumi-proto-p2a -a canary >/dev/null 2>&1 && echo yes || echo no)"
  fi
  echo "cleanup: plist exists? $([ -e "$PLIST" ] && echo yes || echo no); job loaded? $(launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 && echo yes || echo no)"
}
trap cleanup EXIT

if [ "$WHICH" = a ]; then
  # tty/stdin entry to add-generic-password -w truncates at 128 bytes, so a long value goes through `security -i`.
  v=$(openssl rand -hex 410 | cut -c1-819)
  printf 'add-generic-password -U -s kurumi-proto-p2a -a canary -w %s\n' "$v" | security -i
  echo "created throwaway item, value len=${#v}; read back in this shell len=$(security find-generic-password -s kurumi-proto-p2a -a canary -w | tr -d '\n' | wc -c | tr -d ' ')"
  unset v
else
  security find-generic-password -s kurumi -a op-service-account >/dev/null 2>&1 || { echo "PENDING P2b: keychain item kurumi/op-service-account absent"; exit 0; }
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$HERE/p2-job-$WHICH.sh</string></array>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
EOF
launchctl bootstrap "$DOMAIN" "$PLIST"; echo "bootstrap rc=$?"
start=$(date +%s)
launchctl kickstart "$DOMAIN/$LABEL"; echo "kickstart rc=$?"
done_line=""
for _ in $(seq 1 60); do
  done_line=$(grep -E '^P2A|op item list|abort' "$LOG" 2>/dev/null)
  [ -n "$done_line" ] && break
  sleep 0.5
done
echo "waited $(( $(date +%s) - start ))s"
echo "--- job log"
cat "$LOG"
echo "--- launchctl print"
launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E '^\s*(state|last exit code|runs) ='
if [ -z "$done_line" ]; then
  echo "FAIL P2$WHICH job did not finish within 30s (a keychain GUI prompt would hang it here)"
elif grep -qE 'P2A security rc=0 len=819|op item list rc=0 count=[0-9]+' "$LOG"; then
  echo "PASS P2$WHICH launchd job read the secret non-interactively :: $(grep -E '^P2' "$LOG" | tr '\n' ' ')"
else
  echo "FAIL P2$WHICH :: $(grep -E '^P2' "$LOG" | tr '\n' ' ')"
fi
