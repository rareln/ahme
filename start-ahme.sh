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

# 2. 既に AHME が起動中なら軽量 UNIX ソケット IPC でファイル転送して即終了（exit 0）
#    ※ 2つ目の Electron プロセスを起動しないため高速かつ Electron 40 の SIGTRAP を回避
if command -v node >/dev/null 2>&1; then
    if node "${APP_DIR}/scripts/open-via-ipc.js" "$@" 2>/dev/null; then
        exit 0
    fi
fi

cd "$APP_DIR"

# 3. 初回起動時のみ Electron を直接起動
#    ※ main.js が UNIX ソケット IPC と監視付き Next.js サーバーを起動・終了時に確実停止
ELECTRON_BIN="${APP_DIR}/node_modules/electron/dist/electron"
if [ -x "$ELECTRON_BIN" ]; then
    exec "$ELECTRON_BIN" "$APP_DIR" --no-sandbox -- "$@" >> "$LOG_FILE" 2>&1
else
    exec "${APP_DIR}/node_modules/.bin/electron" "$APP_DIR" --no-sandbox -- "$@" >> "$LOG_FILE" 2>&1
fi
