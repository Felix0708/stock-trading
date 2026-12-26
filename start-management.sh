#!/bin/sh
set -eu
cd "$(dirname "$0")"
. ./scripts/use-project-node.sh
exec node scripts/start-management-iterm.cjs "$@"
