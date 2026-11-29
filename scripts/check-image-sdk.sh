#!/bin/sh
# Dockerfile の SDK の版を、root の package.json の catalog に揃える。
set -eu
cd "$(git rev-parse --show-toplevel)"

sdk=$(sed -n 's/.*"@anthropic-ai\/claude-agent-sdk": "\([^"]*\)".*/\1/p' package.json | head -n 1)
dockerfile_sdk=$(grep -o '"@anthropic-ai/claude-agent-sdk":"[^"]*"' packages/agent-runtime/container/Dockerfile | cut -d '"' -f 4)

if [ "$dockerfile_sdk" != "$sdk" ]; then
	echo "packages/agent-runtime/container/Dockerfile: SDK $dockerfile_sdk, but the catalog in package.json pins $sdk"
	exit 1
fi
