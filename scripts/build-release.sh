#!/bin/sh
# 构建自包含的 Keel 发行包（含 dist/、dist/console-web/、migrations/、config/、RELEASE_MANIFEST.json
# 与 hoisted 生产依赖）以及确定性归档、.sha256 和不可变外部清单 keel-<tag>.manifest.json。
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

actual_head=$(git rev-parse HEAD)
if [ -n "${GITHUB_SHA:-}" ] && [ "$actual_head" != "$GITHUB_SHA" ]; then
  echo "源提交不一致: HEAD ($actual_head) != GITHUB_SHA ($GITHUB_SHA)" >&2
  exit 1
fi
source_commit="$actual_head"
source_repo="${KEEL_RELEASE_SOURCE_REPO:-github.com/${GITHUB_REPOSITORY:-jionpz/keel}}"
source_branch="${KEEL_RELEASE_SOURCE_BRANCH:-main}"
source_epoch=$(git show -s --format=%ct "$source_commit" 2>/dev/null || echo 1700000000)
built_at=$(node -e "console.log(new Date(Number(process.argv[1]) * 1000).toISOString())" "$source_epoch")

pnpm run build

tmp=$(mktemp -d "${TMPDIR:-/tmp}/keel-release.XXXXXX")
trap 'rm -rf "$tmp"' 0
stage="$tmp/keel"
mkdir -p "$stage"
cp package.json pnpm-lock.yaml README.md "$stage/"
cp -R dist migrations config "$stage/"
printf '%s\n' "$source_commit" > "$stage/SOURCE_COMMIT"
printf '%s\n' "$tag" > "$stage/VERSION"

git rev-list --max-count=200 "$source_commit" > "$tmp/included_shas.txt"
pnpm exec tsx scripts/release-manifest.ts generate-stage "$stage" \
  --tag "$tag" \
  --source-commit "$source_commit" \
  --source-repo "$source_repo" \
  --source-branch "$source_branch" \
  --channel "${KEEL_RELEASE_CHANNEL:-0.x}" \
  --built-at "$built_at" \
  --included-shas-file "$tmp/included_shas.txt"

(
  cd "$stage"
  # 使用 hoisted 模式打包纯运行时依赖，终端用户只需 Node >= 24，无需 pnpm
  pnpm install --prod --frozen-lockfile --ignore-scripts --config.node-linker=hoisted
  test -s dist/cli/index.js
  test -s dist/console-web/index.html
  test -s config/default-route-package.json
  test -s config/opencode-stage/index.js
  test -s RELEASE_MANIFEST.json
  test -x node_modules/.bin/node-pg-migrate
  node dist/cli/index.js --help >/dev/null
  actual_version=$(node dist/cli/index.js --version)
  expected_version="keel $pkg_version"
  if [ "$actual_version" != "$expected_version" ]; then
    echo "版本不匹配: 期望 '$expected_version'，实际 '$actual_version'" >&2
    exit 1
  fi
)

pnpm exec tsx scripts/release-manifest.ts verify-install "$stage" >/dev/null

mkdir -p "$out_dir"
name="keel-$tag.tar.gz"
if tar --version 2>/dev/null | grep -qi 'gnu'; then
  GZIP=-n tar \
    --sort=name \
    --mtime="@${source_epoch}" \
    --owner=0 \
    --group=0 \
    --numeric-owner \
    -C "$tmp" -czf "$out_dir/$name" keel
else
  COPYFILE_DISABLE=1 tar -C "$tmp" -czf "$out_dir/$name" keel
fi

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
)

checks_csv="${KEEL_RELEASE_CHECKS:-}"
if [ -n "${GITHUB_RUN_ID:-}" ] || [ -n "$checks_csv" ]; then
  ci_url=""
  if [ -n "${GITHUB_SERVER_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && [ -n "${GITHUB_RUN_ID:-}" ]; then
    ci_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
  fi
  pnpm exec tsx scripts/release-manifest.ts finalize-archive \
    "$stage" "$out_dir/$name" "$out_dir/keel-$tag.manifest.json" \
    ${GITHUB_RUN_ID:+--ci-run-id "$GITHUB_RUN_ID"} \
    ${ci_url:+--ci-run-url "$ci_url"} \
    ${checks_csv:+--checks "$checks_csv"}
else
  pnpm exec tsx scripts/release-manifest.ts finalize-archive \
    "$stage" "$out_dir/$name" "$out_dir/keel-$tag.manifest.json"
fi

echo "✓ release archive: $out_dir/$name"
cat "$out_dir/$name.sha256"
cat "$out_dir/keel-$tag.manifest.json.sha256"
