#!/usr/bin/env node
'use strict';

/**
 * 既に起動中の AHME の UNIX ドメインソケットへファイルオープン要求を送信する超軽量クライアント。
 * ・送信成功時: exit 0（2つ目の Electron プロセスを起動しないため高速かつ Chromium SIGTRAP を完全回避）
 * ・未起動 / 接続不可時: exit 1（start-ahme.sh 側で通常の Electron 起動へフォールバック）
 */

const net = require('net');
const os = require('os');
const path = require('path');

const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
const runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
const socketPath = path.join(runtimeDir, `ahme-ipc-${uid}.sock`);

const files = process.argv.slice(2);
const payload = JSON.stringify({
    action: 'open',
    files,
    cwd: process.cwd(),
}) + '\n';

let settled = false;
const finish = (code) => {
    if (settled) return;
    settled = true;
    process.exit(code);
};

const timer = setTimeout(() => {
    finish(1);
}, 1500);
timer.unref();

const client = net.createConnection({ path: socketPath }, () => {
    client.write(payload);
});

let responseBuf = '';
client.on('data', (chunk) => {
    responseBuf += chunk.toString('utf8');
    if (responseBuf.includes('\n')) {
        client.end();
        finish(0);
    }
});

client.on('error', () => {
    finish(1);
});

client.on('end', () => {
    finish(responseBuf.includes('"ok":true') ? 0 : 1);
});
