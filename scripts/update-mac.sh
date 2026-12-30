#!/bin/bash
set -euo pipefail

# ==============================================================================
# AHME macOS ローカルビルド & 自動アップデートスクリプト
#
# 1コマンドで以下を全自動実行します:
#   1. PATH 自動解決（Homebrew / nvm / fnm / volta / mise / ログインシェル）
#   2. git pull --ff-only
#   3. package-lock.json 変更時（または node_modules 不在時）のみ npm ci
#   4. Next.js standalone 本番ビルド
#   5. 実行中 Mac のアーキテクチャ（arm64 / x64）向け AHME.app 生成
#   6. /Applications/AHME.app への安全な上書き配置（失敗時ロールバック付き）& 自動再起動
#
# 使い方:
#   bash scripts/update-mac.sh
#   bash scripts/update-mac.sh --skip-pull
#   bash scripts/update-mac.sh --from-app <PARENT_PID> --target-app /Applications/AHME.app
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_APP="${AHME_TARGET_APP:-/Applications/AHME.app}"
FROM_APP_PID=""
SKIP_PULL=0
NO_LAUNCH=0

while [ $# -gt 0 ]; do
  case "$1" in
    --from-app)
      FROM_APP_PID="${2:-}"
      shift 2
      ;;
    --target-app)
      TARGET_APP="${2:-/Applications/AHME.app}"
      shift 2
      ;;
    --skip-pull)
      SKIP_PULL=1
      shift
      ;;
    --no-launch)
      NO_LAUNCH=1
      shift
      ;;
    *)
      echo "[WARN] 不明なオプションを無視します: $1" >&2
      shift
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[ERROR] このスクリプトは macOS 専用です。" >&2
  exit 1
fi

# --- 1. Dock / GUI 起動時でも git / node / npm が見つかるよう PATH を自動補完 ---
prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":${PATH}:" in
      *":$1:"*) ;;
      *) export PATH="$1:${PATH}" ;;
    esac
  fi
}

prepend_path_if_dir "/opt/homebrew/bin"
prepend_path_if_dir "/opt/homebrew/sbin"
prepend_path_if_dir "/usr/local/bin"
prepend_path_if_dir "${HOME}/.volta/bin"
prepend_path_if_dir "${HOME}/.local/share/fnm/aliases/default/bin"
prepend_path_if_dir "${HOME}/Library/Application Support/fnm/aliases/default/bin"
prepend_path_if_dir "${HOME}/.local/share/mise/shims"
prepend_path_if_dir "${HOME}/.asdf/shims"

# nvm の最新または default バージョンを探索
if [ -d "${HOME}/.nvm/versions/node" ]; then
  LATEST_NVM_BIN="$(ls -d "${HOME}/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM_BIN" ]; then
    prepend_path_if_dir "$LATEST_NVM_BIN"
  fi
fi

# それでも node/npm が無ければユーザーのログインシェルから PATH を補完
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  USER_SHELL="${SHELL:-/bin/zsh}"
  if [ -x "$USER_SHELL" ]; then
    LOGIN_PATH="$("$USER_SHELL" -lc 'printf "%s" "$PATH"' 2>/dev/null || true)"
    if [ -n "$LOGIN_PATH" ]; then
      export PATH="${LOGIN_PATH}:${PATH}"
    fi
  fi
fi

for cmd in git node npm; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "[ERROR] 必須コマンド '${cmd}' が見つかりませんでした。PATH=${PATH}" >&2
    exit 1
  fi
done

cd "$REPO_DIR"
echo "==> リポジトリ: ${REPO_DIR}"
echo "==> Node.js: $(node -v) / npm: $(npm -v)"

# --- 2. git pull（未コミット変更の安全チェック付き） ---
LOCK_HASH_BEFORE=""
if [ -f "package-lock.json" ]; then
  LOCK_HASH_BEFORE="$(shasum -a 256 package-lock.json | awk '{print $1}')"
fi

if [ "$SKIP_PULL" -eq 0 ]; then
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "[ERROR] リポジトリに未コミットの変更があるため git pull を中断しました。" >&2
    echo "        変更をコミット/退避するか、--skip-pull 付きで実行してください。" >&2
    exit 1
  fi
  echo "==> 最新ソースを取得しています (git pull --ff-only)..."
  git pull --ff-only
else
  echo "==> --skip-pull 指定のため git pull をスキップします。"
fi

# --- 3. 依存関係更新（必要時のみ高速実行） ---
LOCK_HASH_AFTER=""
if [ -f "package-lock.json" ]; then
  LOCK_HASH_AFTER="$(shasum -a 256 package-lock.json | awk '{print $1}')"
fi

if [ ! -d "node_modules" ] || [ "$LOCK_HASH_BEFORE" != "$LOCK_HASH_AFTER" ]; then
  echo "==> 依存関係を更新しています (npm ci)..."
  if [ -f "package-lock.json" ]; then
    npm ci
  else
    npm install
  fi
else
  echo "==> package-lock.json に変更がないため依存関係インストールをスキップします。"
  npm run prepare-monaco
fi

# --- 4. Next.js standalone ビルド & AHME.app 生成 ---
RAW_ARCH="$(uname -m)"
if [ "$RAW_ARCH" = "arm64" ]; then
  BUILD_ARCH="arm64"
  BUILDER_ARCH_FLAG="--arm64"
elif [ "$RAW_ARCH" = "x86_64" ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
  BUILD_ARCH="arm64"
  BUILDER_ARCH_FLAG="--arm64"
else
  BUILD_ARCH="x64"
  BUILDER_ARCH_FLAG="--x64"
fi

echo "==> Next.js standalone 本番ビルドを実行しています..."
AHME_BUILD_ARCH="$BUILD_ARCH" npm run build:standalone

echo "==> AHME.app (${BUILD_ARCH}) をパッケージングしています..."
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dir "$BUILDER_ARCH_FLAG" --publish never

BUILT_APP=""
for candidate in \
  "${REPO_DIR}/dist/mac-${BUILD_ARCH}/AHME.app" \
  "${REPO_DIR}/dist/mac/AHME.app"; do
  if [ -d "$candidate" ]; then
    BUILT_APP="$candidate"
    break
  fi
done

if [ -z "$BUILT_APP" ]; then
  BUILT_APP="$(find "${REPO_DIR}/dist" -maxdepth 3 -name 'AHME.app' -type d | head -n 1 || true)"
fi

if [ -z "$BUILT_APP" ] || [ ! -d "$BUILT_APP" ]; then
  echo "[ERROR] ビルド済みの AHME.app が dist/ 配下に見つかりませんでした。" >&2
  exit 1
fi

echo "==> 生成完了: ${BUILT_APP}"

# 差し替え用の一時ステージングへ退避し、quarantine 解除＆アドホック署名
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ahme-local-install.XXXXXX")"
STAGED_APP="${STAGE_DIR}/AHME.app"
ditto "$BUILT_APP" "$STAGED_APP"
xattr -dr com.apple.quarantine "$STAGED_APP" 2>/dev/null || true
codesign --force --deep --sign - "$STAGED_APP" 2>/dev/null || true

# --- 5. アプリ内実行モード（--from-app）: 差し替え＆再起動を独立プロセスへ切り離す ---
if [ -n "$FROM_APP_PID" ]; then
  APPLY_SCRIPT="${STAGE_DIR}/apply-local-update.sh"
  LOG_DIR="${HOME}/Library/Application Support/AHME"
  mkdir -p "$LOG_DIR"
  APPLY_LOG="${LOG_DIR}/mac-updater.log"

  cat > "$APPLY_SCRIPT" <<'APPLYEOF'
#!/bin/bash
set -euo pipefail
PARENT_PID="$1"
STAGED_APP="$2"
STAGE_DIR="$3"
TARGET_APP="$4"
LOG_FILE="$5"
NO_LAUNCH="$6"

exec >> "$LOG_FILE" 2>&1
echo "=== AHME Local Update Apply ($(date)) ==="

for _ in $(seq 1 60); do
  if ! kill -0 "$PARENT_PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

TARGET_DIR="$(dirname "$TARGET_APP")"
mkdir -p "$TARGET_DIR"
BACKUP_APP="${TARGET_APP}.backup.$$"

if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if ! mv "$STAGED_APP" "$TARGET_APP"; then
  echo "[ERROR] 配置に失敗したためロールバックします"
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
  rm -rf "$STAGE_DIR"
  exit 1
fi

rm -rf "$BACKUP_APP" "$STAGE_DIR"
echo "[OK] ${TARGET_APP} を更新しました。"
if [ "$NO_LAUNCH" -eq 0 ]; then
  open -n "$TARGET_APP"
fi
APPLYEOF

  chmod 700 "$APPLY_SCRIPT"
  nohup /bin/bash "$APPLY_SCRIPT" "$FROM_APP_PID" "$STAGED_APP" "$STAGE_DIR" "$TARGET_APP" "$APPLY_LOG" "$NO_LAUNCH" >/dev/null 2>&1 </dev/null &
  echo "AHME_READY_TO_RESTART"
  exit 0
fi

# --- 6. ターミナル直接実行モード: 起動中の AHME を終了して差し替え＆起動 ---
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

echo "==> ${TARGET_APP} を上書き更新しています..."
TARGET_DIR="$(dirname "$TARGET_APP")"
mkdir -p "$TARGET_DIR"
BACKUP_APP="${TARGET_APP}.backup.$$"

if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if ! mv "$STAGED_APP" "$TARGET_APP"; then
  echo "[ERROR] 配置に失敗したためロールバックします。" >&2
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
  rm -rf "$STAGE_DIR"
  exit 1
fi

rm -rf "$BACKUP_APP" "$STAGE_DIR"
echo "==> 更新が完了しました: ${TARGET_APP}"

if [ "$NO_LAUNCH" -eq 0 ]; then
  echo "==> AHME を起動します..."
  open -n "$TARGET_APP"
fi
