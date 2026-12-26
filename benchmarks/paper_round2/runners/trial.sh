#!/bin/bash
set -euo pipefail
cd /opt/morphz-paper-r2/run-b613
umask 077
export DOCKER_CONFIG="$PWD/../tools/docker"
export PATH="$PWD/../tools/harbor/bin:$PATH"
export PYTHONPATH="$PWD:$PWD/src"
export R2_LABEL=$1
export HARBOR_DISABLE_TELEMETRY=1
export DO_NOT_TRACK=1
test ! -e "trials/$1"
test -e "tasks/$3/task.toml"
test ! -e "receipts/$1.jsonl"
sha256sum -c bin.sha256
date -u
exec harbor trials start --path "$PWD/tasks/$3" --trials-dir "$PWD/trials" --trial-name "$1" --agent "paired_agent:$2" --model "openai/gpt-6.3-astra"
