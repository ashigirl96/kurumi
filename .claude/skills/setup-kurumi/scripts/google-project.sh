#!/bin/sh
# usage: google-project.sh <project number> <name>   e.g. 123456789012 kurumi-dev
# Personal mode creates its own project ("personal-mode-app") and cannot use an existing one.
# This names that project after the environment and enables the Gmail and Calendar APIs, then prints its id.
# One client per Kurumi-only project lets `gcloud projects delete` remove the client with it.
set -eu
[ $# -eq 2 ] || { echo "usage: google-project.sh <project number> <name>" >&2; exit 2; }
id=$(gcloud projects describe "$1" --format='value(projectId)')
gcloud projects update "$id" --name "$2" --quiet >&2
gcloud services enable gmail.googleapis.com calendar-json.googleapis.com --project "$id" --quiet >&2
echo "$id"
