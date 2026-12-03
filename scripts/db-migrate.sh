#!/bin/sh
# 迁移与运行时使用同一优先级：KEEL_DATABASE_URL > DATABASE_URL > 本地开发库。
set -eu
export DATABASE_URL="${KEEL_DATABASE_URL:-${DATABASE_URL:-postgres://localhost/keel_dev}}"
exec node_modules/.bin/node-pg-migrate "$@"
