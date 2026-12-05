#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"

baseline=scripts/test-sleep-baseline.txt
actual=$(find apps packages -path '*/node_modules' -prune -o -type f \( -name '*.test.ts' -o -path 'packages/*/src/testing.ts' -o -path 'packages/*/src/testing/*.ts' -o -path 'apps/host/src/fixtures/*.ts' -o -path apps/host/src/host-test-kit.ts -o -path apps/host/src/cli-harness.ts -o -path apps/host/src/test-support.ts \) -exec grep -cHE 'Bun\.sleep|Effect\.sleep|setTimeout\(' {} + | grep -v ':0$' | LC_ALL=C sort)

if ! diff=$(printf '%s\n' "$actual" | diff "$baseline" -); then
	echo "$diff"
	cat <<EOF
the sleeps in test files and test helpers (file:count, > is now) do not match $baseline.
more: do not sleep before reading state. Wait for the state itself with until (apps/host/src/host-test-kit.ts)
  or eventually / deliveredRows (packages/agent-runtime/src/testing/harness.ts). To order a fake, hold it on a Deferred gate.
fewer: lower the count in $baseline, and delete the line when it reaches 0.
Raise a count only for a sleep that proves something does not happen, and say why in the PR body for the operator to approve.
EOF
	exit 1
fi
