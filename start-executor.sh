#!/bin/sh
set -eu
umask 077

cd "$(dirname "$0")"
env_file=${1:-${ACCOUNT_EXECUTOR_ENV_FILE:-.env.account}}
entrypoint=src/executor/account-executor.ts
operator_mode=${2:-}
adopt_intc=false
if [ "$operator_mode" = "--operator-adopt-intc" ]; then
  [ "$env_file" = ".env.account.live" ] || { printf 'INTC 편입은 키움 실계좌 프로필 전용입니다.\n' >&2; exit 1; }
  operator_mode=--operator-resume
  adopt_intc=true
fi
if [ "$env_file" = ".env.account.live" ] && [ -z "$operator_mode" ]; then
  operator_mode=--operator-resume
fi
if [ "$operator_mode" = "--operator-first-start" ]; then
  [ "$env_file" = ".env.account.live" ] || { printf '최초 가동 프로필 불일치\n' >&2; exit 1; }
  entrypoint=scripts/kiwoom-live-first-start.ts
fi
if [ "$operator_mode" = "--operator-resume" ]; then
  [ "$env_file" = ".env.account.live" ] || { printf '재개 프로필 불일치\n' >&2; exit 1; }
  entrypoint=scripts/kiwoom-live-first-start.ts
fi
[ -f "$env_file" ] || { printf '계좌 주문 실행기 설정 파일 없음: %s\n' "$env_file" >&2; exit 1; }
lock_name=stock-trading-executor.lock
if [ "$env_file" != ".env.account" ]; then
  env_name=$(basename "$env_file")
  env_name=$(printf '%s' "$env_name" | tr -c 'A-Za-z0-9._-' '_')
  lock_name=stock-trading-executor-${env_name}.lock
fi
lock_file=${TMPDIR:-/tmp}/$lock_name
/usr/bin/shlock -f "$lock_file" -p "$$" || { printf '계좌 주문 실행기가 이미 실행 중입니다.\n'; exit 0; }

. ./scripts/use-project-node.sh
# Independent read-only balances for configured mock/live accounts. Does not change order environments.
if [ "$env_file" = ".env.account" ] && [ "${START_ASSET_READER:-true}" != false ]; then
  mkdir -p .runtime
  sh start-asset-reader.sh >>.runtime/asset-reader.log 2>&1 &
fi
chmod 600 "$env_file"
signal_env=${SIGNAL_ENV_FILE:-.env.signal}
if [ "$entrypoint" = "src/executor/account-executor.ts" ] && [ -f "$signal_env" ] && [ "$signal_env" != "$env_file" ]; then
  chmod 600 "$signal_env"
  exec node scripts/run-service.cjs --import tsx --env-file="$signal_env" --env-file="$env_file" "$entrypoint"
fi

if [ "$entrypoint" = "scripts/kiwoom-live-first-start.ts" ]; then
  # Operator-started live entries stop on exit; no unattended reactivation.
  if [ "$operator_mode" = "--operator-resume" ]; then
    if [ "$adopt_intc" = "true" ]; then
      exec node --import tsx --env-file="$env_file" "$entrypoint" --resume --adopt-intc
    fi
    exec node --import tsx --env-file="$env_file" "$entrypoint" --resume
  fi
  exec node --import tsx --env-file="$env_file" "$entrypoint"
fi
exec node scripts/run-service.cjs --import tsx --env-file="$env_file" "$entrypoint"
