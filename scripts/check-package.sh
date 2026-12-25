#!/bin/sh
# Candidate contract: compiled CLI + migrations + prod-only deps must work.
# Never call a model, GitHub API, user database or production deployment here.
set -eu
umask 077

actual_head=$(git rev-parse HEAD)
if [ -n "${GITHUB_SHA:-}" ] && [ "$actual_head" != "$GITHUB_SHA" ]; then
  echo "源提交不一致: HEAD ($actual_head) != GITHUB_SHA ($GITHUB_SHA)" >&2
  exit 1
fi
source_commit="$actual_head"
source_epoch=$(git show -s --format=%ct "$source_commit" 2>/dev/null || echo 1700000000)
built_at=$(node -e "console.log(new Date(Number(process.argv[1]) * 1000).toISOString())" "$source_epoch")
short_sha=$(printf '%s' "$source_commit" | cut -c 1-12)
candidate_tag="candidate-${short_sha}"

pnpm run build

tmp=$(mktemp -d "${TMPDIR:-/tmp}/keel-package.XXXXXX")
trap 'rm -rf "$tmp"' 0
stage="$tmp/keel"
mkdir -p "$stage"
cp package.json pnpm-lock.yaml README.md "$stage/"
cp -R dist migrations config "$stage/"
printf '%s\n' "$source_commit" > "$stage/SOURCE_COMMIT"
printf '%s\n' "$candidate_tag" > "$stage/VERSION"

git rev-list --max-count=100 "$source_commit" > "$tmp/included_shas.txt"
pnpm exec tsx scripts/release-manifest.ts generate-stage "$stage" \
  --tag "$candidate_tag" \
  --source-commit "$source_commit" \
  --source-repo "${KEEL_RELEASE_SOURCE_REPO:-github.com/${GITHUB_REPOSITORY:-jionpz/keel}}" \
  --source-branch "${GITHUB_REF_NAME:-main}" \
  --channel "candidate" \
  --built-at "$built_at" \
  --included-shas-file "$tmp/included_shas.txt"

(
  cd "$stage"
  # A development install would hide missing runtime dependencies.
  pnpm install --prod --frozen-lockfile --ignore-scripts
  test -s dist/cli/index.js
  test -s dist/console-web/index.html
  test -s config/default-route-package.json
  test -s config/opencode-stage/index.js
  test -s RELEASE_MANIFEST.json
  test -x node_modules/.bin/node-pg-migrate
  node dist/cli/index.js --help >/dev/null
  node dist/cli/index.js --version >/dev/null
  node dist/cli/index.js db-migrate --help >/dev/null
  if env -u KEEL_DATABASE_URL DATABASE_URL="postgres://localhost/business_db" node dist/cli/index.js db-migrate up >/dev/null 2>&1; then
    echo "✗ 安装包在缺少 KEEL_DATABASE_URL 时未拒绝 DATABASE_URL 回退" >&2
    exit 1
  fi
)
echo "✓ candidate: production dependencies, migrations and compiled CLI verified"

# Optional CI delivery archive; local `pnpm run check:package` stays check-only.
if [ -n "${KEEL_CANDIDATE_DIR:-}" ]; then
  mkdir -p "$KEEL_CANDIDATE_DIR"
  rm -rf "$stage/node_modules"
  name="keel-$short_sha.tar.gz"
  if tar --version 2>/dev/null | grep -qi 'gnu'; then
    GZIP=-n tar \
      --sort=name \
      --mtime="@${source_epoch}" \
      --owner=0 \
      --group=0 \
      --numeric-owner \
      -C "$tmp" -czf "$KEEL_CANDIDATE_DIR/$name" keel
  else
    COPYFILE_DISABLE=1 tar -C "$tmp" -czf "$KEEL_CANDIDATE_DIR/$name" keel
  fi
  (
    cd "$KEEL_CANDIDATE_DIR"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$name" > "$name.sha256"
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 "$name" > "$name.sha256"
    else
      echo "缺少 sha256sum 或 shasum，无法生成候选校验文件" >&2
      exit 1
    fi
  )
  pnpm exec tsx scripts/release-manifest.ts finalize-archive \
    "$stage" "$KEEL_CANDIDATE_DIR/$name" "$KEEL_CANDIDATE_DIR/keel-$short_sha.manifest.json" \
    --checks "check,git-234-regression,package"
  echo "✓ SHA-256 candidate archive & manifest: $KEEL_CANDIDATE_DIR/$name"
fi
