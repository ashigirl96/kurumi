#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"

rules=packages/connections/src/names.ts
rule_line='^export const [A-Za-z0-9_$]* = \(/.*/[a-z]*\)$'

unreadable=$(grep -v '^$' "$rules" | grep -v "$rule_line" || true)
# String(regex) writes the flags in the order dgimsuvy whatever order the source used, so put the read flags in that order too.
parsed=$(sed -n "s|$rule_line|\1|p" "$rules" | awk '{
	flags = $0; sub(/.*\//, "", flags); sorted = ""
	for (i = 1; i <= 8; i++) { c = substr("dgimsuvy", i, 1); if (index(flags, c)) sorted = sorted c }
	print substr($0, 1, length($0) - length(flags)) sorted
}' | LC_ALL=C sort)
# A line that the shape above accepts can still hold two rules or a rule and more code, so compare with what the module exports.
exported=$(bun -e "for (const v of Object.values(await import('./$rules'))) console.log(String(v))" | LC_ALL=C sort)
if [ -n "$unreadable" ] || [ "$parsed" != "$exported" ]; then
	printf '%s\n' "$unreadable"
	printf 'parsed:\n%s\nexported:\n%s\n' "$parsed" "$exported"
	echo "$rules: hold only rules, each on one line as export const <name> = /<pattern>/<flags>, or this check cannot read them"
	exit 1
fi

copies=$(printf '%s\n' "$parsed" | sed 's|[a-z]*$||' | sort -u | while IFS= read -r rule; do
	grep -rnF --include='*.ts' --exclude-dir=node_modules -e "$rule" apps packages | grep -v "^$rules:" || true
done)

if [ -n "$copies" ]; then
	echo "$copies"
	echo "copies of a rule in $rules: import nameRule, hostRule or headerRule from @kurumi/connections/names instead"
	exit 1
fi
