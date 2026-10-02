#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Manual operator entry point; the existing launcher owns the single-instance lock.
exec sh start-executor.sh .env.account.live --operator-first-start
