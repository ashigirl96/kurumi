#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"

rules=packages/connections/src/names.ts
rule_line='^export const [A-Za-z0-9_$]* = \(/.*/\)[a-z]*$'

unreadable=$(grep '^export const ' "$rules" | grep -v "$rule_line" || true)
if [ -n "$unreadable" ]; then
	echo "$unreadable"
	echo "$rules: write each rule on one line as export const <name> = /<pattern>/<flags>, or this check cannot read it"
	exit 1
fi

copies=$(sed -n "s|$rule_line|\1|p" "$rules" | sort -u | while IFS= read -r rule; do
	grep -rnF --include='*.ts' --exclude-dir=node_modules -e "$rule" apps packages | grep -v "^$rules:" || true
done)

if [ -n "$copies" ]; then
	echo "$copies"
	echo "copies of a rule in $rules: import nameRule, hostRule or headerRule from @kurumi/connections/names instead"
	exit 1
fi
