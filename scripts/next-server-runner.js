#!/usr/bin/env node
'use strict';

/**
 * Next.js サーバーの監視付きランナー。
 * ・Electron からパイプ経由ではなくログファイル直書きで起動されるため EPIPE で固まらない。
 * ・親 Electron PID の生存を定期監視し、親がクラッシュ（SIGTRAP/SIGKILL等）しても確実に Next.js を終了する。
 */

const { spawn } = require('child_process');
const path = require('path');

process.stdout?.on('error', () => {});
process.stderr?.on('error', () => {});

const parentPid = Number(process.argv[2]);
const port = String(process.argv[3] || 3002);
const appDir = path.resolve(__dirname, '..');
const nextBin = path.join(appDir, 'node_modules', 'next', 'dist', 'bin', 'next');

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

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

child = spawn(process.execPath, [nextBin, 'start', '-p', port], {
    cwd: appDir,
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
