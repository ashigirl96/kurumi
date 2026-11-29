#!/bin/sh
# PROTOTYPE launchd job (P2a): read the throwaway keychain item, log only exit code and length.
v=$(/usr/bin/security find-generic-password -s kurumi-proto-p2a -a canary -w 2>/dev/null)
rc=$?
echo "P2A security rc=$rc len=${#v} uid=$(id -u) manager=$(launchctl managername)"
