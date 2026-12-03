#!/bin/sh
# 构建自包含的 Keel 发行包（含 dist/、dist/console-web/、migrations/、config/ 与 hoisted 生产依赖）
# 以及对应的 .sha256 校验文件。
set -eu
umask 077

pkg_version=$(node -p "JSON.parse(require('node:fs').readFileSync('package.json','utf8')).version")
tag="${1:-v$pkg_version}"
out_dir="${2:-dist-release}"

case "$tag" in
  v*) ;;
  *)
    echo "发行 tag 必须以 v 开头（例如 v0.1.0），当前: $tag" >&2
    exit 1
    ;;
esac

if ! printf '%s' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$'; then
  echo "非法发行 tag 格式: $tag" >&2
  exit 1
fi

if [ "v$pkg_version" != "$tag" ]; then
  echo "版本不一致: package.json 为 v$pkg_version，发行 tag 为 $tag" >&2
  exit 1
fi

pnpm run build

tmp=$(mktemp -d "${TMPDIR:-/tmp}/keel-release.XXXXXX")
trap 'rm -rf "$tmp"' 0
stage="$tmp/keel"
mkdir -p "$stage"
cp package.json pnpm-lock.yaml README.md "$stage/"
cp -R dist migrations config "$stage/"
source_commit="${GITHUB_SHA:-$(git rev-parse HEAD)}"
printf '%s\n' "$source_commit" > "$stage/SOURCE_COMMIT"
printf '%s\n' "$tag" > "$stage/VERSION"

(
  cd "$stage"
  # 使用 hoisted 模式打包纯运行时依赖，终端用户只需 Node >= 24，无需 pnpm
  pnpm install --prod --frozen-lockfile --ignore-scripts --config.node-linker=hoisted
  test -s dist/cli/index.js
  test -s dist/console-web/index.html
  test -s config/jstack-tools.json
  test -x node_modules/.bin/node-pg-migrate
  node dist/cli/index.js --help >/dev/null
  actual_version=$(node dist/cli/index.js --version)
  expected_version="keel $pkg_version"
  if [ "$actual_version" != "$expected_version" ]; then
    echo "版本不匹配: 期望 '$expected_version'，实际 '$actual_version'" >&2
    exit 1
  fi
)

mkdir -p "$out_dir"
name="keel-$tag.tar.gz"
COPYFILE_DISABLE=1 tar -C "$tmp" -czf "$out_dir/$name" keel

(
  cd "$out_dir"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$name" > "$name.sha256"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$name" > "$name.sha256"
  else
    echo "缺少 sha256sum 或 shasum，无法生成校验文件" >&2
    exit 1
  fi
  echo "✓ release archive: $out_dir/$name"
  cat "$name.sha256"
)
