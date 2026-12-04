#!/bin/sh
# Keel 一键安装脚本：从 GitHub Releases 下载指定或最新版自包含发行包并安装到本地。
set -eu

KEEL_REPO="${KEEL_REPO:-jionpz/keel}"
KEEL_VERSION="${KEEL_VERSION:-latest}"
KEEL_INSTALL_DIR="${KEEL_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/keel}"
KEEL_BIN_DIR="${KEEL_BIN_DIR:-$HOME/.local/bin}"
KEEL_DOWNLOAD_BASE_URL="${KEEL_DOWNLOAD_BASE_URL:-}"

fail() {
  echo "keel-install: $1" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "缺少依赖命令: $1"
}

escape_single_quotes() {
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

need_cmd curl
need_cmd tar
need_cmd node

node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
case "$node_major" in
  ''|*[!0-9]*) node_major=0 ;;
esac
if [ "$node_major" -lt 24 ]; then
  current_node=$(node --version 2>/dev/null || echo "unknown")
  fail "需要 Node.js >= 24（当前为 $current_node），请先升级 Node.js。"
fi

if command -v sha256sum >/dev/null 2>&1; then
  verify_sha256() {
    sha256sum -c "$1" >/dev/null
  }
elif command -v shasum >/dev/null 2>&1; then
  verify_sha256() {
    shasum -a 256 -c "$1" >/dev/null
  }
else
  fail "缺少 sha256sum 或 shasum，无法校验安装包完整性。"
fi

resolve_version() {
  requested="$1"
  if [ "$requested" = "latest" ]; then
    effective_url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${KEEL_REPO}/releases/latest") \
      || fail "无法查询 ${KEEL_REPO} 最新 Release，请检查网络或通过 KEEL_VERSION 指定版本。"
    resolved="${effective_url##*/}"
    case "$resolved" in
      v[0-9]*) printf '%s' "$resolved" ;;
      *) fail "仓库 ${KEEL_REPO} 尚未发布正式 Release（重定向结果: $effective_url）。" ;;
    esac
    return 0
  fi

  case "$requested" in
    v*) normalized="$requested" ;;
    *) normalized="v$requested" ;;
  esac

  case "$normalized" in
    *..*|*/*) fail "非法版本号: $requested" ;;
  esac

  if ! printf '%s' "$normalized" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$'; then
    fail "非法版本号格式: $requested（期望例如 v0.1.0）"
  fi
  printf '%s' "$normalized"
}

version=$(resolve_version "$KEEL_VERSION")
archive="keel-${version}.tar.gz"
checksum="${archive}.sha256"

if [ -n "$KEEL_DOWNLOAD_BASE_URL" ]; then
  base_url="${KEEL_DOWNLOAD_BASE_URL%/}"
else
  base_url="https://github.com/${KEEL_REPO}/releases/download/${version}"
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/keel-install.XXXXXX")
trap 'rm -rf "$tmp"' 0

echo "正在下载 Keel ${version}..."
curl -fsSL "${base_url}/${archive}" -o "${tmp}/${archive}" \
  || fail "下载安装包失败: ${base_url}/${archive}"
curl -fsSL "${base_url}/${checksum}" -o "${tmp}/${checksum}" \
  || fail "下载校验文件失败: ${base_url}/${checksum}"

(
  cd "$tmp"
  verify_sha256 "$checksum" || fail "SHA-256 校验失败，已中止安装。"
)

mkdir -p "${tmp}/extract"
tar -xzf "${tmp}/${archive}" -C "${tmp}/extract"
[ -s "${tmp}/extract/keel/dist/cli/index.js" ] || fail "安装包结构异常：缺少 dist/cli/index.js"

mkdir -p "${KEEL_INSTALL_DIR}/releases" "${KEEL_BIN_DIR}"
target_dir="${KEEL_INSTALL_DIR}/releases/${version}"
rm -rf "$target_dir"
mv "${tmp}/extract/keel" "$target_dir"
ln -sfn "releases/${version}" "${KEEL_INSTALL_DIR}/current"

escaped_install_dir=$(escape_single_quotes "$KEEL_INSTALL_DIR")

cat > "${KEEL_BIN_DIR}/keel" <<EOF
#!/bin/sh
set -eu
exec node '${escaped_install_dir}/current/dist/cli/index.js' "\$@"
EOF
chmod 0755 "${KEEL_BIN_DIR}/keel"

cat > "${KEEL_BIN_DIR}/keel-migrate" <<EOF
#!/bin/sh
set -eu
export DATABASE_URL="\${KEEL_DATABASE_URL:-\${DATABASE_URL:-postgres://localhost/keel_dev}}"
cd '${escaped_install_dir}/current'
if [ "\$#" -eq 0 ]; then
  exec ./node_modules/.bin/node-pg-migrate up
fi
exec ./node_modules/.bin/node-pg-migrate "\$@"
EOF
chmod 0755 "${KEEL_BIN_DIR}/keel-migrate"

installed_version=$("${KEEL_BIN_DIR}/keel" --version) || fail "安装验证失败: keel --version 执行异常"

echo "✓ 已安装 ${installed_version}"
echo "  安装目录: ${KEEL_INSTALL_DIR}/current -> ${target_dir}"
echo "  命令入口: ${KEEL_BIN_DIR}/keel"
echo "  迁移工具: ${KEEL_BIN_DIR}/keel-migrate"

case ":${PATH}:" in
  *":${KEEL_BIN_DIR}:"*) ;;
  *)
    echo ""
    echo "注意: ${KEEL_BIN_DIR} 尚未加入 PATH，请将下面这行加入你的 shell 配置："
    echo "  export PATH=\"${KEEL_BIN_DIR}:\$PATH\""
    ;;
esac

echo ""
echo "常用命令："
echo "  keel --help"
echo "  keel doctor"
echo "  KEEL_DATABASE_URL=postgres://localhost/keel_dev keel-migrate"
if [ "$(uname -s)" = "Linux" ] && ! command -v bwrap >/dev/null 2>&1; then
  echo ""
  echo "注意：Linux 上 managed 写执行依赖 bubblewrap（bwrap），请安装后使用："
  echo "  sudo apt-get install -y bubblewrap   # 或使用发行版对应包管理器"
fi
