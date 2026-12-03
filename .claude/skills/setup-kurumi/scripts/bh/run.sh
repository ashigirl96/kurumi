#!/bin/sh
# usage: [ENV=...] sh run.sh <script.py> — runs one browser-harness script as owner setup-kurumi.
# browser-harness reads the script from stdin, so SCRIPT tells it where it lives.
. ~/.browser-harness/env.sh
export BH_OWNER=setup-kurumi SCRIPT="$1"
browser-harness < "$1"
