#!/usr/bin/env node
'use strict';

/**
 * Next.js サーバーの監視付きランナー。
 * ・Electron 内蔵 Node.js（process.execPath + ELECTRON_RUN_AS_NODE=1）で動作し、
 *   外部の `node` コマンドに一切依存しない（macOS Dock 起動時の ENOENT を根絶）。
 * ・ログファイル直書きで起動されるため EPIPE で固まらない。
 * ・親 Electron PID の生存を定期監視し、親が異常終了（SIGTRAP/SIGKILL 等）しても確実に自動停止する。
 * ・パッケージ済み（standalone）と開発モード（next start）の両方をシームレスにサポート。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

process.stdout?.on('error', () => {});
process.stderr?.on('error', () => {});

const parentPid = Number(process.argv[2]);
const port = String(process.argv[3] || 3002);
const mode = process.argv[4] || 'auto'; // 'standalone' | 'next' | 'auto'
const baseDir = process.argv[5]
    ? path.resolve(process.argv[5])
    : path.resolve(__dirname, '..');

let child = null;
let shuttingDown = false;

function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;

    if (child && child.exitCode === null && !child.killed) {
        try {
            child.kill('SIGTERM');
        } catch {
            // ignore
        }
        setTimeout(() => {
            try {
                if (child && child.exitCode === null) {
                    child.kill('SIGKILL');
                }
            } catch {
                // ignore
            }
            process.exit(exitCode);
        }, 1500).unref();
    } else {
        process.exit(exitCode);
    }
}

const standaloneServer = path.join(baseDir, 'server.js');
const useStandalone =
    mode === 'standalone' || (mode === 'auto' && fs.existsSync(standaloneServer));

// Electron バイナリを Node.js として実行するフラグを確実に維持する
// （削除すると macOS で子プロセスが GUI Electron として起動し Dock アイコン二重表示になる）
const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    PORT: port,
    HOSTNAME: '127.0.0.1',
};

let spawnArgs;
if (useStandalone) {
    if (!fs.existsSync(standaloneServer)) {
        console.error('[next-runner] standalone server.js not found:', standaloneServer);
        process.exit(1);
    }
    spawnArgs = [standaloneServer];
} else {
    const nextBin = path.join(baseDir, 'node_modules', 'next', 'dist', 'bin', 'next');
    if (!fs.existsSync(nextBin)) {
        console.error('[next-runner] next binary not found:', nextBin);
        process.exit(1);
    }
    spawnArgs = [nextBin, 'start', '-p', port, '-H', '127.0.0.1'];
}

child = spawn(process.execPath, spawnArgs, {
    cwd: baseDir,
    env,
    stdio: 'inherit',
});

child.on('exit', (code) => {
    if (!shuttingDown) {
        process.exit(code ?? 0);
    }
});

child.on('error', (err) => {
    console.error('[next-runner] Failed to start Next.js:', err);
    process.exit(1);
});

// 親 Electron プロセスが異常終了（SIGKILL / SIGTRAP 等）した場合に 1 秒以内に自動停止
if (Number.isInteger(parentPid) && parentPid > 1) {
    const watchdog = setInterval(() => {
        if (!isProcessAlive(parentPid)) {
            clearInterval(watchdog);
            shutdown(0);
        }
    }, 1000);
    watchdog.unref();
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
