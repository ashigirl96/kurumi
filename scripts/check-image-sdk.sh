#!/bin/sh
# Dockerfile の SDK の版を、root の package.json の catalog に揃える。
set -eu
cd "$(git rev-parse --show-toplevel)"

sdk=$(sed -n 's/.*"@anthropic-ai\/claude-agent-sdk": "\([^"]*\)".*/\1/p' package.json | head -n 1)
dockerfile_sdk=$(grep -o '"@anthropic-ai/claude-agent-sdk":"[^"]*"' packages/agent-runtime/images/agent-sandbox/Dockerfile | cut -d '"' -f 4)

if [ "$dockerfile_sdk" != "$sdk" ]; then
	echo "packages/agent-runtime/images/agent-sandbox/Dockerfile: SDK $dockerfile_sdk, but the catalog in package.json pins $sdk"
	exit 1
fi

# Codemode は Connector Sandbox のイメージの中だけに入れる。版は images/connector-sandbox/package.json の 1 か所で、exact にする。
connector_package=packages/agent-runtime/images/connector-sandbox/package.json
if ! grep -Eq '"@shiftlabs/codemode": "[0-9]+\.[0-9]+\.[0-9]+"' "$connector_package"; then
	echo "$connector_package: @shiftlabs/codemode must be pinned to an exact version"
	exit 1
fi
if grep -l 'shiftlabs/codemode' apps/*/package.json packages/*/package.json bun.lock 2>/dev/null; then
	echo "Codemode must not be a dependency of the Host: only $connector_package may name it"
	exit 1
fi
if grep -rqi 'codemode' packages/agent-runtime/images/agent-sandbox; then
	echo "packages/agent-runtime/images/agent-sandbox: the Agent image must not contain Codemode"
	exit 1
fi
