#!/usr/bin/env node
'use strict';

/**
 * Next.js standalone ビルド成果物を build/standalone にステージングする。
 * ・.next/standalone の本体（server.js + 最小 node_modules + .next）
 * ・.next/static → build/standalone/.next/static
 * ・public/（Monaco Editor 含む） → build/standalone/public
 * ・build-meta.json（バージョン・ビルド日時・ローカルビルド時のリポジトリパス）
 *   ※ .env.local 等の機密ファイルは絶対に同梱しない
 */

const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const standaloneSrc = path.join(rootDir, '.next', 'standalone');
const staticSrc = path.join(rootDir, '.next', 'static');
const publicSrc = path.join(rootDir, 'public');
const stageDir = path.join(rootDir, 'build', 'standalone');

const SENSITIVE_BASENAMES = new Set([
    '.env',
    '.env.local',
    '.env.development',
    '.env.development.local',
    '.env.production',
    '.env.production.local',
    '.env.test',
    '.env.test.local',
]);

function copyRecursive(src, dst, filterFn) {
    if (!fs.existsSync(src)) return;
    fs.cpSync(src, dst, {
        recursive: true,
        force: true,
        dereference: false,
        filter: filterFn,
    });
}

function main() {
    const serverJs = path.join(standaloneSrc, 'server.js');
    if (!fs.existsSync(serverJs)) {
        console.error('[prepare-standalone] .next/standalone/server.js が見つかりません。先に `npm run build` を実行してください。');
        process.exit(1);
    }

    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });

    // 1. standalone 本体（機密 .env ファイル・巨大ドキュメント・dist 等を除外）
    copyRecursive(standaloneSrc, stageDir, (srcPath) => {
        const base = path.basename(srcPath);
        if (SENSITIVE_BASENAMES.has(base)) return false;
        return true;
    });

    // 2. .next/static を同梱
    if (fs.existsSync(staticSrc)) {
        const staticDst = path.join(stageDir, '.next', 'static');
        fs.mkdirSync(path.dirname(staticDst), { recursive: true });
        copyRecursive(staticSrc, staticDst);
    } else {
        console.warn('[prepare-standalone] 警告: .next/static が見つかりません');
    }

    // 3. public（Monaco Editor 等）を同梱
    if (fs.existsSync(publicSrc)) {
        const publicDst = path.join(stageDir, 'public');
        copyRecursive(publicSrc, publicDst);
    }

    // 4. build-meta.json を生成（CI ビルドでは repoPath を記録しない）
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const isCI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);
    const meta = {
        name: pkg.name || 'ahme',
        version: pkg.version || '0.0.0',
        builtAt: new Date().toISOString(),
        buildArch: process.env.AHME_BUILD_ARCH || process.arch,
        buildPlatform: process.platform,
        repoPath: isCI ? null : rootDir,
    };
    fs.writeFileSync(path.join(stageDir, 'build-meta.json'), JSON.stringify(meta, null, 2), 'utf8');

    console.log(`[prepare-standalone] 完了: ${stageDir} (v${meta.version})`);
}

main();
