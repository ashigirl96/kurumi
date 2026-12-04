#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"

rules=packages/connections/src/names.ts
copies=$(sed -n 's/^export const [A-Za-z]* = \(\/.*\/\)$/\1/p' "$rules" | sort -u | while IFS= read -r rule; do
	grep -rnF --include='*.ts' --exclude-dir=node_modules -e "$rule" apps packages | grep -v "^$rules:" || true
done)

if [ -n "$copies" ]; then
	echo "$copies"
	echo "copies of a rule in $rules: import nameRule, hostRule or headerRule from @kurumi/connections/names instead"
	exit 1
fi
