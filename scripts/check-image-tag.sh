#!/bin/sh
# イメージのタグと SDK の版を、root の package.json の catalog と stack.ts の agentImage に揃える。
set -eu
cd "$(git rev-parse --show-toplevel)"

sdk=$(sed -n 's/.*"@anthropic-ai\/claude-agent-sdk": "\([^"]*\)".*/\1/p' package.json | head -n 1)
image=$(sed -n "s/^export const agentImage = '\(.*\)'$/\1/p" packages/agent-runtime/src/real/stack.ts)
dockerfile_sdk=$(grep -o '"@anthropic-ai/claude-agent-sdk":"[^"]*"' packages/agent-runtime/container/Dockerfile | cut -d '"' -f 4)
status=0

if [ "$dockerfile_sdk" != "$sdk" ]; then
	echo "packages/agent-runtime/container/Dockerfile: SDK $dockerfile_sdk, but the catalog in package.json pins $sdk"
	status=1
fi
case "$image" in
"kurumi-agent:sdk-$sdk" | "kurumi-agent:sdk-$sdk-r"[0-9]*) ;;
*)
	echo "packages/agent-runtime/src/real/stack.ts: agentImage $image does not start with kurumi-agent:sdk-$sdk"
	status=1
	;;
esac

stale=$(git grep -n -o -E 'kurumi-agent:sdk-[0-9.]*[0-9](-r[0-9]+)?' -- ':!docs/research' | grep -v ":$image\$" || true)
if [ -n "$stale" ]; then
	echo "$stale"
	echo "these tags differ from agentImage ($image) in packages/agent-runtime/src/real/stack.ts"
	status=1
fi
exit $status
