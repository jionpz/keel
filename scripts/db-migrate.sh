#!/bin/sh
# 迁移入口：只读取显式 KEEL_DATABASE_URL，并在目标库通过只读身份预检后调用 node-pg-migrate。
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/.." && pwd)
cd "$repo_root"
if [ -x node_modules/.bin/tsx ]; then
  exec node_modules/.bin/tsx src/cli/migrate.ts "$@"
fi
if [ -f dist/cli/index.js ]; then
  exec node dist/cli/index.js db-migrate "$@"
fi
exec pnpm exec tsx src/cli/migrate.ts "$@"
