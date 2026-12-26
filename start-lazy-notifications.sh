#!/bin/sh
set -eu
cd "$(dirname "$0")"
. ./scripts/use-project-node.sh
mkdir -p .runtime/swift-module-cache
swiftc -module-cache-path .runtime/swift-module-cache scripts/lazy-notification-observer.swift -o .runtime/lazy-notification-observer
# Default collection must never open, navigate, focus or refresh app windows.
exec node scripts/collect-lazy-notifications.cjs --app-list "$@"
