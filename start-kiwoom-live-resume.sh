#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Manual terminal command; preflight checks run without an extra phrase prompt.
exec sh start-executor.sh .env.account.live --operator-resume
