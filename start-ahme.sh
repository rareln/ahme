#!/bin/bash
set -euo pipefail

APP_DIR="/mnt/SSD4TB/projects/ahme"
LOG_DIR="${HOME}/.config/ahme"
LOG_FILE="${LOG_DIR}/boot.log"

mkdir -p "$LOG_DIR"

# ログ肥大化防止（1MB 超でローテーション）
if [ -f "$LOG_FILE" ] && [ "$(stat -c%s "$LOG_FILE" 2>/dev/null || echo 0)" -gt 1048576 ]; then
    mv -f "$LOG_FILE" "${LOG_FILE}.old" 2>/dev/null || true
fi

# 1. Node.js (fnm default alias) を直接 PATH に追加（fnm env のオーバーヘッドを回避）
if [ -d "${HOME}/.local/share/fnm/aliases/default/bin" ]; then
    export PATH="${HOME}/.local/share/fnm/aliases/default/bin:${PATH}"
elif [ -d "${HOME}/.local/share/fnm" ]; then
    export PATH="${HOME}/.local/share/fnm:${PATH}"
    eval "$(fnm env --shell bash)"
fi

cd "$APP_DIR"

# 2. Electron を直接起動（npm / concurrently / wait-on を排除）
#    - 既存インスタンス起動中: requestSingleInstanceLock 経由でファイル転送し即 exit 0
#    - 初回起動時: main.js が Next.js サーバーを起動・監視・終了時に確実停止
ELECTRON_BIN="${APP_DIR}/node_modules/electron/dist/electron"
if [ -x "$ELECTRON_BIN" ]; then
    exec "$ELECTRON_BIN" "$APP_DIR" --no-sandbox -- "$@" >> "$LOG_FILE" 2>&1
else
    exec "${APP_DIR}/node_modules/.bin/electron" "$APP_DIR" --no-sandbox -- "$@" >> "$LOG_FILE" 2>&1
fi
