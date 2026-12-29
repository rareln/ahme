#!/bin/bash
set -euo pipefail

# ==============================================================================
# AHME macOS 初回 1 コマンドインストーラー
# Node.js / Git 不要。GitHub Releases から最新版の AHME.app を取得し、
# SHA-256 検証・quarantine 解除・アドホック署名を行って /Applications へ配置します。
#
# 使い方:
#   curl -fsSL https://raw.githubusercontent.com/rareln/ahme/main/scripts/install-mac.sh | bash
# ==============================================================================

GITHUB_REPO="${AHME_GITHUB_REPO:-rareln/ahme}"
TARGET_APP="${AHME_TARGET_APP:-/Applications/AHME.app}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[ERROR] このインストーラーは macOS 専用です。" >&2
  exit 1
fi

# Apple Silicon (Rosetta 2 経由も含む) / Intel 判定
RAW_ARCH="$(uname -m)"
if [ "$RAW_ARCH" = "arm64" ]; then
  TARGET_ARCH="arm64"
elif [ "$RAW_ARCH" = "x86_64" ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
  TARGET_ARCH="arm64"
else
  TARGET_ARCH="x64"
fi

echo "==> AHME for macOS (${TARGET_ARCH}) の最新リリースを確認しています..."

API_URL="https://api.github.com/repos/${GITHUB_REPO}/releases/latest"
RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: AHME-Installer" "$API_URL")"

# macOS 標準の python3 または osascript を使わず awk/sed/python3 で安全に JSON パース
PARSED_INFO="$(python3 - "$TARGET_ARCH" <<'PYEOF' "$RELEASE_JSON"
import json, sys

target_arch = sys.argv[1]
data = json.loads(sys.argv[2])
tag = data.get("tag_name", "")
assets = data.get("assets", [])

arch_tokens = ["arm64", "aarch64"] if target_arch == "arm64" else ["x64", "x86_64", "intel"]
zip_asset = None
for a in assets:
    name = (a.get("name") or "").lower()
    if name.endswith(".zip") and "blockmap" not in name:
        if any(tok in name for tok in arch_tokens):
            zip_asset = a
            break

if zip_asset is None:
    for a in assets:
        name = (a.get("name") or "").lower()
        if name.endswith(".zip") and "universal" in name:
            zip_asset = a
            break

sums_asset = next((a for a in assets if a.get("name") == "SHA256SUMS.txt"), None)

if zip_asset is None:
    sys.exit(2)

print(tag)
print(zip_asset["name"])
print(zip_asset["browser_download_url"])
print(sums_asset["browser_download_url"] if sums_asset else "")
PYEOF
)" || {
  echo "[ERROR] ${TARGET_ARCH} 向けのリリースアセットが見つかりませんでした。" >&2
  echo "        https://github.com/${GITHUB_REPO}/releases を確認してください。" >&2
  exit 1
}

TAG_NAME="$(printf '%s\n' "$PARSED_INFO" | sed -n '1p')"
ASSET_NAME="$(printf '%s\n' "$PARSED_INFO" | sed -n '2p')"
DOWNLOAD_URL="$(printf '%s\n' "$PARSED_INFO" | sed -n '3p')"
SUMS_URL="$(printf '%s\n' "$PARSED_INFO" | sed -n '4p')"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ahme-install.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

ZIP_PATH="${WORK_DIR}/${ASSET_NAME}"

echo "==> ${TAG_NAME} (${ASSET_NAME}) をダウンロードしています..."
curl -fL --progress-bar -o "$ZIP_PATH" "$DOWNLOAD_URL"

if [ -n "$SUMS_URL" ]; then
  echo "==> SHA-256 チェックサムを検証しています..."
  SUMS_PATH="${WORK_DIR}/SHA256SUMS.txt"
  curl -fsSL -o "$SUMS_PATH" "$SUMS_URL"
  EXPECTED_HASH="$(grep -E "[ *]${ASSET_NAME}$" "$SUMS_PATH" | awk '{print $1}' | head -n 1 | tr '[:upper:]' '[:lower:]')"
  if [ -n "$EXPECTED_HASH" ]; then
    ACTUAL_HASH="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
    if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
      echo "[ERROR] SHA-256 チェックサムが一致しませんでした。" >&2
      exit 1
    fi
    echo "    チェックサム一致 OK"
  fi
fi

echo "==> アーカイブを展開しています..."
EXTRACT_DIR="${WORK_DIR}/extracted"
mkdir -p "$EXTRACT_DIR"
ditto -x -k "$ZIP_PATH" "$EXTRACT_DIR"

NEW_APP="$(find "$EXTRACT_DIR" -maxdepth 3 -name 'AHME.app' -type d | head -n 1)"
if [ -z "$NEW_APP" ] || [ ! -d "$NEW_APP" ]; then
  echo "[ERROR] アーカイブ内に AHME.app が見つかりませんでした。" >&2
  exit 1
fi

xattr -dr com.apple.quarantine "$NEW_APP" 2>/dev/null || true
codesign --force --deep --sign - "$NEW_APP" 2>/dev/null || true

# 起動中の AHME があれば穏やかに終了
if pgrep -x "AHME" >/dev/null 2>&1; then
  echo "==> 起動中の AHME を終了しています..."
  osascript -e 'tell application "AHME" to quit' 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! pgrep -x "AHME" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
fi

echo "==> ${TARGET_APP} へ配置しています..."
TARGET_DIR="$(dirname "$TARGET_APP")"
mkdir -p "$TARGET_DIR"
BACKUP_APP="${TARGET_APP}.backup.$$"

if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if ! mv "$NEW_APP" "$TARGET_APP"; then
  echo "[ERROR] 配置に失敗したためロールバックします。" >&2
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
  exit 1
fi

rm -rf "$BACKUP_APP"
echo "==> インストール完了！ AHME (${TAG_NAME}) を起動します..."
open -n "$TARGET_APP"
