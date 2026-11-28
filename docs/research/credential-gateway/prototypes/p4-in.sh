#!/bin/sh
# PROTOTYPE in-container script for P4. Proxy comes from HTTPS_PROXY (with userinfo); CA trust from AGENT_BROWSER_CA_CERT if set.
export AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
t() { timeout 60 agent-browser "$@" 2>&1 | head -${LINES_MAX:-6} | sed "s/^/  /"; }
echo "HOME=${HOME:-unset} uid=$(id -u) shm=$(df -h /dev/shm | awk 'NR==2{print $2}') ca_env=${AGENT_BROWSER_CA_CERT:-none} args=${AGENT_BROWSER_ARGS:-none}"
echo "open https://example.com/"; t open https://example.com/
echo "title:"; t get title
echo "snapshot:"; LINES_MAX=8 t snapshot
echo "open https://inject.kurumi.test/"; t open https://inject.kurumi.test/
echo "title:"; t get title
echo "chromium sandbox flags: browser procs=$(ps -eo args | grep -c '^/usr/lib/chromium/chromium') with --no-sandbox=$(ps -eo args | grep '^/usr/lib/chromium/chromium' | grep -c -- '--no-sandbox')"
echo "nss db files: $(find /tmp -name cert9.db 2>/dev/null | tr '\n' ' ')"
for db in $(find /tmp -name cert9.db 2>/dev/null); do echo "certutil -L $(dirname "$db"): $(certutil -L -d sql:"$(dirname "$db")" 2>&1 | tail -n +4 | tr -s ' ' | tr '\n' ';')"; done
agent-browser close >/dev/null 2>&1
