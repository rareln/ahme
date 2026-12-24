process.env['ELECTRON_DISABLE_SECURITY_WARNINGS'] = 'true';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, screen } = require('electron');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const { fileURLToPath } = require('url');
const { spawn } = require('child_process');
const fs = require('fs').promises;
const fsSync = require('fs');

process.stdout?.on('error', () => {});
process.stderr?.on('error', () => {});

const SERVER_PORT = Number(process.env.AHME_PORT || 3002);
const SERVER_HOST = 'localhost';
const SERVER_URL = `http://${SERVER_HOST}:${SERVER_PORT}`;

const UID = typeof process.getuid === 'function' ? process.getuid() : 'user';
const IPC_SOCKET_PATH = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `ahme-ipc-${UID}.sock`);
const NEXT_LOG_FILE = path.join(app.getPath('userData'), 'next-server.log');

const STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');
const CHAT_HISTORY_FILE = path.join(app.getPath('userData'), 'chat_history.json');

let mainWindow = null;
let isRendererReady = false;
let pendingOpenFiles = [];
let nextServerProcess = null;
let nextServerPromise = null;
let ipcServer = null;
let isShuttingDown = false;

// --- ファイル単位のアトミック直列書き込みユーティリティ ---
const fileWriteQueues = new Map();

function writeFileAtomic(targetPath, content) {
    const prev = fileWriteQueues.get(targetPath) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(async () => {
            const dir = path.dirname(targetPath);
            await fs.mkdir(dir, { recursive: true });
            const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
            await fs.writeFile(tmpPath, content, 'utf8');
            await fs.rename(tmpPath, targetPath);
        });
    fileWriteQueues.set(targetPath, next);
    return next;
}

// --- 外部ファイルパス抽出・正規化 ---
function normalizeCandidatePath(raw, baseDir) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    let resolved = trimmed;
    if (trimmed.startsWith('file://')) {
        try {
            resolved = fileURLToPath(trimmed);
        } catch {
            return null;
        }
    } else if (!path.isAbsolute(trimmed)) {
        resolved = path.resolve(baseDir || process.cwd(), trimmed);
    }

    try {
        if (fsSync.existsSync(resolved) && fsSync.statSync(resolved).isFile()) {
            return resolved;
        }
    } catch {
        // アクセス不可等は無視
    }
    return null;
}

function extractFilePaths(argv, cwd, envFile, additionalData) {
    const results = [];
    const seen = new Set();
    const addCandidate = (raw, baseDir) => {
        const normalized = normalizeCandidatePath(raw, baseDir);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            results.push(normalized);
        }
    };

    const resolvedCwd = additionalData?.cwd || cwd || process.cwd();

    if (additionalData && Array.isArray(additionalData.files)) {
        for (const f of additionalData.files) {
            addCandidate(f, resolvedCwd);
        }
    } else if (additionalData && typeof additionalData.filepath === 'string') {
        addCandidate(additionalData.filepath, resolvedCwd);
    }

    if (envFile && typeof envFile === 'string') {
        addCandidate(envFile, resolvedCwd);
    }

    if (Array.isArray(argv) && argv.length > 0) {
        const dashDashIndex = argv.indexOf('--');
        if (dashDashIndex !== -1) {
            for (const arg of argv.slice(dashDashIndex + 1)) {
                if (arg && !arg.startsWith('-')) {
                    addCandidate(arg, resolvedCwd);
                }
            }
        } else {
            const appDirResolved = path.resolve(__dirname);
            for (let i = 1; i < argv.length; i++) {
                const arg = argv[i];
                if (!arg || arg.startsWith('-')) continue;
                const absArg = path.resolve(resolvedCwd, arg);
                if (absArg === appDirResolved || arg === '.' || arg === './') continue;
                addCandidate(arg, resolvedCwd);
            }
        }
    }

    return results;
}

// --- Next.js ローカルサーバーの疎通確認・起動・停止 ---
function checkServerReady(timeoutMs = 1500) {
    return new Promise((resolve) => {
        const req = http.get(
            {
                hostname: '127.0.0.1',
                port: SERVER_PORT,
                path: '/monaco/vs/loader.js',
                timeout: timeoutMs,
            },
            (res) => {
                res.resume();
                resolve(res.statusCode >= 200 && res.statusCode < 500);
            }
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
            req.destroy();
            resolve(false);
        });
    });
}

async function waitForServer(maxWaitMs = 20000, intervalMs = 120) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        if (isShuttingDown) return false;
        if (await checkServerReady(800)) {
            return true;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    return false;
}

function stopNextServer() {
    if (!nextServerProcess || nextServerProcess.killed) return;
    const proc = nextServerProcess;
    nextServerProcess = null;
    try {
        proc.kill('SIGTERM');
    } catch {
        // ignore
    }
    setTimeout(() => {
        try {
            if (proc.exitCode === null) {
                proc.kill('SIGKILL');
            }
        } catch {
            // ignore
        }
    }, 2000).unref();
}

function openNextLogFd() {
    try {
        fsSync.mkdirSync(path.dirname(NEXT_LOG_FILE), { recursive: true });
        if (fsSync.existsSync(NEXT_LOG_FILE)) {
            const st = fsSync.statSync(NEXT_LOG_FILE);
            if (st.size > 1024 * 1024) {
                fsSync.renameSync(NEXT_LOG_FILE, `${NEXT_LOG_FILE}.old`);
            }
        }
        return fsSync.openSync(NEXT_LOG_FILE, 'a');
    } catch {
        return null;
    }
}

async function ensureNextServerRunning() {
    if (nextServerPromise) {
        return await nextServerPromise;
    }

    nextServerPromise = (async () => {
        if (await checkServerReady(400)) {
            return true;
        }

        const runnerScript = path.join(__dirname, 'scripts', 'next-server-runner.js');
        if (!fsSync.existsSync(runnerScript)) {
            console.error('[AHME] Next.js runner script not found:', runnerScript);
            return false;
        }

        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;

        // ログファイルへ直接リダイレクト（パイプを使わないため親クラッシュ時の EPIPE ハングを根絶）
        // さらに親 PID 監視により異常終了時も Next.js サーバーが自動停止する
        const logFd = openNextLogFd();
        const nodeExec = process.env.AHME_NODE_BIN || 'node';
        try {
            nextServerProcess = spawn(
                nodeExec,
                [runnerScript, String(process.pid), String(SERVER_PORT)],
                {
                    cwd: __dirname,
                    env,
                    stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
                }
            );
        } finally {
            if (logFd !== null) {
                try { fsSync.closeSync(logFd); } catch { /* ignore */ }
            }
        }

        nextServerProcess.on('exit', (code, signal) => {
            console.log(`[AHME] next-server runner exited (code=${code}, signal=${signal})`);
            nextServerProcess = null;
            nextServerPromise = null;
        });

        const ready = await waitForServer(25000, 100);
        if (!ready) {
            nextServerPromise = null;
        }
        return ready;
    })();

    return await nextServerPromise;
}

// --- 軽量 UNIX ドメインソケット IPC サーバー（2つ目の Electron を起動せずファイルを受信） ---
function stopIpcServer() {
    if (ipcServer) {
        try { ipcServer.close(); } catch { /* ignore */ }
        ipcServer = null;
    }
    try {
        if (fsSync.existsSync(IPC_SOCKET_PATH)) {
            fsSync.unlinkSync(IPC_SOCKET_PATH);
        }
    } catch {
        // ignore
    }
}

function startIpcServer() {
    try {
        if (fsSync.existsSync(IPC_SOCKET_PATH)) {
            fsSync.unlinkSync(IPC_SOCKET_PATH);
        }
    } catch {
        // ignore
    }

    const server = net.createServer((socket) => {
        let buf = '';
        socket.on('data', async (chunk) => {
            buf += chunk.toString('utf8');
            const nlIndex = buf.indexOf('\n');
            if (nlIndex === -1) return;
            const line = buf.slice(0, nlIndex).trim();
            buf = buf.slice(nlIndex + 1);

            try {
                const msg = JSON.parse(line);
                if (msg && msg.action === 'open') {
                    focusMainWindow();
                    const files = extractFilePaths([], msg.cwd, null, {
                        files: Array.isArray(msg.files) ? msg.files : [],
                        cwd: msg.cwd,
                    });
                    if (files.length > 0) {
                        await enqueueOrSendFiles(files);
                    }
                }
                socket.end('{"ok":true}\n');
            } catch {
                socket.end('{"ok":false}\n');
            }
        });
        socket.on('error', () => {});
    });

    server.on('error', (err) => {
        console.error('[AHME] IPC socket server error:', err);
    });

    server.listen(IPC_SOCKET_PATH, () => {
        try {
            fsSync.chmodSync(IPC_SOCKET_PATH, 0o600);
        } catch {
            // ignore
        }
    });

    ipcServer = server;
}

// --- ウィンドウ状態の復元・デバウンス保存 ---
function isBoundsVisibleOnDisplays(bounds) {
    if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return false;
    const displays = screen.getAllDisplays();
    if (!displays || displays.length === 0) return true;
    return displays.some((display) => {
        const wa = display.workArea;
        const overlapX = Math.max(0, Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x));
        const overlapY = Math.max(0, Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y));
        return overlapX >= 80 && overlapY >= 80;
    });
}

async function getWindowState() {
    try {
        const data = await fs.readFile(STATE_FILE, 'utf8');
        const parsed = JSON.parse(data);
        const width = typeof parsed.width === 'number' && parsed.width >= 400 ? parsed.width : 1200;
        const height = typeof parsed.height === 'number' && parsed.height >= 300 ? parsed.height : 800;
        const candidate = { x: parsed.x, y: parsed.y, width, height };
        if (isBoundsVisibleOnDisplays(candidate)) {
            return candidate;
        }
        return { width, height };
    } catch {
        return { width: 1200, height: 800 };
    }
}

let saveWindowStateTimer = null;

function saveWindowStateImmediate(win) {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
    const bounds = win.getBounds();
    writeFileAtomic(STATE_FILE, JSON.stringify(bounds)).catch((err) => {
        console.error('Failed to save window state:', err);
    });
}

function scheduleSaveWindowState(win) {
    if (saveWindowStateTimer) {
        clearTimeout(saveWindowStateTimer);
    }
    saveWindowStateTimer = setTimeout(() => {
        saveWindowStateTimer = null;
        saveWindowStateImmediate(win);
    }, 300);
}

// --- 外部ファイル読み込み・配信 ---
async function loadFileContent(filePath) {
    if (!filePath) return null;
    try {
        const content = await fs.readFile(filePath, 'utf8');
        const fileName = path.basename(filePath);
        return { fileName, content, filePath };
    } catch (e) {
        console.error('File read error:', e);
        return null;
    }
}

async function enqueueOrSendFiles(filePaths) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return;

    if (mainWindow && !mainWindow.isDestroyed() && isRendererReady) {
        for (const fp of filePaths) {
            const data = await loadFileContent(fp);
            if (data && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('open-external-file', data);
            }
        }
    } else {
        for (const fp of filePaths) {
            if (!pendingOpenFiles.includes(fp)) {
                pendingOpenFiles.push(fp);
            }
        }
    }
}

function focusMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    if (typeof mainWindow.moveTop === 'function') {
        mainWindow.moveTop();
    }
    mainWindow.focus();
}

function buildLoadingSplashHtml() {
    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8" />
<title>AHME</title>
<style>
  html, body {
    margin: 0; height: 100%; background: #111827; color: #e5e7eb;
    font-family: "Noto Sans CJK JP", system-ui, -apple-system, sans-serif;
    display: flex; align-items: center; justify-content: center;
  }
  .box { text-align: center; }
  .title { font-size: 20px; font-weight: 700; letter-spacing: 0.08em; margin-bottom: 10px; color: #60a5fa; }
  .sub { font-size: 13px; color: #9ca3af; }
</style>
</head>
<body>
  <div class="box">
    <div class="title">AHME</div>
    <div class="sub">エディタを起動しています...</div>
  </div>
</body>
</html>`;
}

async function loadAppWithRetry(win, maxAttempts = 5) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!win || win.isDestroyed() || isShuttingDown) return;
        try {
            await win.loadURL(SERVER_URL);
            return;
        } catch (err) {
            console.error(`Failed to load URL (attempt ${attempt}/${maxAttempts}):`, err);
            if (attempt < maxAttempts) {
                await new Promise((r) => setTimeout(r, 500));
            } else if (!win.isDestroyed()) {
                const errHtml = `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8" /><title>AHME - 起動エラー</title><style>body{background:#111827;color:#f87171;font-family:sans-serif;padding:40px;}</style></head><body><h2>AHME の読み込みに失敗しました</h2><p>ローカルサーバー (${SERVER_URL}) に接続できませんでした。</p><pre>${escapeHtml(err?.message || String(err))}</pre></body></html>`;
                win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(errHtml)}`).catch(() => {});
            }
        }
    }
}

async function createWindow() {
    const state = await getWindowState();
    isRendererReady = false;

    const iconPath = path.join(__dirname, 'icon.png');
    const win = new BrowserWindow({
        x: state.x,
        y: state.y,
        width: state.width,
        height: state.height,
        backgroundColor: '#111827',
        icon: fsSync.existsSync(iconPath) ? iconPath : undefined,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.js'),
        },
    });

    mainWindow = win;

    // リサイズ・移動時にデバウンス保存、終了時は即時保存
    win.on('resize', () => scheduleSaveWindowState(win));
    win.on('move', () => scheduleSaveWindowState(win));
    win.on('close', () => {
        if (saveWindowStateTimer) {
            clearTimeout(saveWindowStateTimer);
            saveWindowStateTimer = null;
        }
        saveWindowStateImmediate(win);
    });
    win.on('closed', () => {
        if (mainWindow === win) {
            mainWindow = null;
            isRendererReady = false;
        }
    });

    // 外部リンク（target="_blank"）をOSのデフォルトブラウザで開く
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('http://') || url.startsWith('https://')) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    // 開発者ツールをオプションで開く (Ctrl+Shift+I)
    win.webContents.on('before-input-event', (event, input) => {
        if (input.control && input.shift && input.key.toLowerCase() === 'i') {
            win.webContents.openDevTools();
            event.preventDefault();
        }
    });

    const sendMenuEvent = (channel) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(channel);
        }
    };

    // メニューの構築 (日本語化)
    const template = [
        {
            label: 'ファイル',
            submenu: [
                { label: '新規作成', accelerator: 'CmdOrCtrl+N', click: () => sendMenuEvent('menu:new-file') },
                { label: '開く', accelerator: 'CmdOrCtrl+O', click: () => sendMenuEvent('menu:open-file') },
                { type: 'separator' },
                { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => sendMenuEvent('menu:save-file') },
                { label: '名前を付けて保存', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendMenuEvent('menu:save-as-file') },
                { label: 'PDFエクスポート', accelerator: 'CmdOrCtrl+Shift+P', click: () => sendMenuEvent('menu:export-pdf') },
                { type: 'separator' },
                { label: '終了', role: 'quit' }
            ]
        },
        {
            label: '編集',
            submenu: [
                { label: '元に戻す', accelerator: 'CmdOrCtrl+Z', click: () => sendMenuEvent('menu:undo') },
                { label: 'やり直し', accelerator: 'CmdOrCtrl+Y', click: () => sendMenuEvent('menu:redo') },
                { type: 'separator' },
                { label: '切り取り', role: 'cut' },
                { label: 'コピー', role: 'copy' },
                { label: '貼り付け', role: 'paste' },
                { label: 'すべて選択', role: 'selectAll' },
                { type: 'separator' },
                { label: '検索', accelerator: 'CmdOrCtrl+F', click: () => sendMenuEvent('menu:search') },
                { label: '置換', accelerator: 'CmdOrCtrl+H', click: () => sendMenuEvent('menu:replace') }
            ]
        },
        {
            label: '表示',
            submenu: [
                { label: '再読み込み', role: 'reload' },
                { label: '開発者ツール', role: 'toggleDevTools' },
                { type: 'separator' },
                { label: '実際のサイズ', role: 'resetZoom' },
                { label: '拡大', role: 'zoomIn' },
                { label: '縮小', role: 'zoomOut' },
                { type: 'separator' },
                { label: 'フルスクリーン', role: 'togglefullscreen' }
            ]
        }
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);

    // サーバー起動前なら即座に軽量スプラッシュを表示して視覚フィードバックを返す
    const alreadyRunning = await checkServerReady(200);
    if (!alreadyRunning) {
        win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildLoadingSplashHtml())}`).catch(() => {});
        const ready = await ensureNextServerRunning();
        if (!ready) {
            console.error('[AHME] Timed out waiting for Next.js server');
        }
    }

    await loadAppWithRetry(win);
}

// 最後に開いた/保存したディレクトリを記憶
let lastOpenDir = null;
let lastSaveDir = null;

function getParentWindow(event) {
    return BrowserWindow.fromWebContents(event.sender) || mainWindow || undefined;
}

ipcMain.handle('dialog:openFile', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(getParentWindow(event), {
        defaultPath: lastOpenDir || undefined,
        properties: ['openFile'],
        filters: [
            { name: 'テキストファイル', extensions: ['txt', 'md', 'json', 'html', 'css', 'js', 'ts', 'tsx', 'py', 'rs', 'toml', 'yaml', 'yml', 'xml', 'csv'] },
            { name: 'すべてのファイル', extensions: ['*'] }
        ]
    });
    if (canceled || !filePaths || filePaths.length === 0) return null;
    lastOpenDir = path.dirname(filePaths[0]);
    return filePaths[0];
});

ipcMain.handle('dialog:getSavePath', async (event, payload) => {
    const defaultPath = payload?.defaultPath;
    let resolvedDefault = defaultPath;
    if (typeof defaultPath === 'string' && !path.isAbsolute(defaultPath) && lastSaveDir) {
        resolvedDefault = path.join(lastSaveDir, defaultPath);
    }
    const { canceled, filePath } = await dialog.showSaveDialog(getParentWindow(event), {
        defaultPath: resolvedDefault || defaultPath,
        filters: [
            { name: 'テキストファイル', extensions: ['txt', 'md', 'json', 'html', 'css', 'js', 'ts', 'tsx'] },
            { name: 'すべてのファイル', extensions: ['*'] }
        ]
    });
    if (canceled || !filePath) return null;
    lastSaveDir = path.dirname(filePath);
    return filePath;
});

ipcMain.handle('dialog:saveFile', async (event, { content, filePath } = {}) => {
    if (typeof filePath !== 'string' || !filePath.trim() || typeof content !== 'string') {
        throw new Error('無効な保存パラメータです');
    }
    try {
        await fs.writeFile(filePath, content, 'utf8');
        return true;
    } catch (error) {
        console.error('Save error in main process:', error);
        throw error;
    }
});

ipcMain.handle('dialog:saveAsFile', async (event, { content, defaultPath } = {}) => {
    if (typeof content !== 'string') {
        throw new Error('無効な保存内容です');
    }
    let resolvedDefault = defaultPath;
    if (typeof defaultPath === 'string' && !path.isAbsolute(defaultPath) && lastSaveDir) {
        resolvedDefault = path.join(lastSaveDir, defaultPath);
    }
    const { canceled, filePath } = await dialog.showSaveDialog(getParentWindow(event), {
        defaultPath: resolvedDefault || defaultPath,
        filters: [
            { name: 'テキストファイル', extensions: ['txt', 'md', 'json', 'html', 'css', 'js', 'ts', 'tsx'] },
            { name: 'すべてのファイル', extensions: ['*'] }
        ]
    });
    if (canceled || !filePath) return false;

    let finalPath = filePath;
    if (!path.basename(finalPath).includes('.')) {
        finalPath += '.txt';
    }

    try {
        await fs.writeFile(finalPath, content, 'utf8');
        lastSaveDir = path.dirname(finalPath);
        return finalPath;
    } catch (error) {
        console.error('Save As error in main process:', error);
        throw error;
    }
});

ipcMain.handle('fs:readFile', async (event, filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('ファイルパスが無効です');
    }
    try {
        return await fs.readFile(filePath, 'utf8');
    } catch (error) {
        console.error('Read file error:', error);
        throw error;
    }
});

ipcMain.handle('fs:writeFile', async (event, { path: filePath, content } = {}) => {
    if (typeof filePath !== 'string' || !filePath.trim() || typeof content !== 'string') {
        throw new Error('無効な書き込みパラメータです');
    }
    try {
        await fs.writeFile(filePath, content, 'utf8');
        return true;
    } catch (error) {
        console.error('Write file error:', error);
        throw error;
    }
});

// 外部URL をOSブラウザで開く IPC ハンドラ（コンテキストメニュー等から使用）
ipcMain.handle('shell:openExternal', async (event, url) => {
    if (typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'))) {
        await shell.openExternal(url);
        return true;
    }
    return false;
});

// --- Markdown → HTML 変換ヘルパー (PDFエクスポート用) ---
function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeHref(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (/^(?:https?:|mailto:|#)/i.test(trimmed)) {
        return trimmed;
    }
    return '#';
}

function sanitizeImgSrc(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (/^(?:https?:|data:image\/|file:)/i.test(trimmed)) {
        return trimmed;
    }
    return '';
}

function renderInlineMarkdown(text) {
    // インライン数式 ($$...$$, $...$) とインラインコード (`...`) を一時退避して Markdown 記号の誤変換を防ぐ
    const placeholders = [];
    const stash = (rawHtml) => {
        const token = `\u0000PH${placeholders.length}\u0000`;
        placeholders.push(rawHtml);
        return token;
    };

    let working = String(text);

    // 1. インラインコード `...` を退避
    working = working.replace(/`([^`]+)`/g, (_, code) => {
        return stash(`<code>${escapeHtml(code)}</code>`);
    });

    // 2. ディスプレイ数式 $$...$$ (同一行内) を退避
    working = working.replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => {
        return stash(`$$${escapeHtml(math)}$$`);
    });

    // 3. インライン数式 $...$ を退避
    working = working.replace(/\$([^\$\n]+?)\$/g, (_, math) => {
        return stash(`$${escapeHtml(math)}$`);
    });

    let out = escapeHtml(working);
    // 画像（安全なスキームのみ許可）
    out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => {
        const safeSrc = sanitizeImgSrc(src);
        if (!safeSrc) return alt;
        return `<img alt="${alt}" src="${safeSrc}" />`;
    });
    // リンク（安全なスキームのみ許可）
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
        const safeHref = sanitizeHref(href);
        return `<a href="${safeHref}">${label}</a>`;
    });
    // 太字 + 斜体
    out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    // 太字（単語内アンダースコアの誤変換を防止）
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(?<![A-Za-z0-9_])__([^_\n]+)__(?![A-Za-z0-9_])/g, '<strong>$1</strong>');
    // 斜体（snake_case_identifier の誤変換を防止）
    out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    out = out.replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '<em>$1</em>');
    // 打ち消し線
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');

    // 退避した要素を復元
    out = out.replace(/\u0000PH(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)]);
    return out;
}

function stripMarkdownInline(text) {
    return String(text)
        .replace(/`([^`]+)`/g, '$1')
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
        .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/(?<![A-Za-z0-9_])__([^_\n]+)__(?![A-Za-z0-9_])/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '$1')
        .replace(/~~([^~]+)~~/g, '$1')
        .trim();
}

/**
 * Markdown先頭から最初の水平線（---）までを表紙用、それ以降を本文用として分割する
 */
function splitCoverAndBodyMarkdown(markdown) {
    if (!markdown || typeof markdown !== 'string') {
        return { coverMarkdown: '', bodyMarkdown: '' };
    }
    const normalized = markdown.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    let inCodeBlock = false;
    let splitIndex = -1;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^```(\w*)\s*$/.test(line)) {
            inCodeBlock = !inCodeBlock;
            continue;
        }
        if (!inCodeBlock && /^---\s*$/.test(line.trim())) {
            splitIndex = i;
            break;
        }
    }

    if (splitIndex !== -1) {
        return {
            coverMarkdown: lines.slice(0, splitIndex).join('\n').trim(),
            bodyMarkdown: lines.slice(splitIndex + 1).join('\n').trim(),
        };
    }

    return {
        coverMarkdown: '',
        bodyMarkdown: normalized,
    };
}

function convertMarkdownToHtml(markdown, options = {}) {
    const { collectHeadings = false, idPrefix = 'section' } = options;
    if (!markdown || typeof markdown !== 'string') {
        return collectHeadings ? { html: '', headings: [] } : '';
    }
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const html = [];
    const headings = [];
    let headingCounter = 0;
    let inCodeBlock = false;
    let codeLang = '';
    let codeBuffer = [];
    let inMathBlock = false;
    let mathBuffer = [];
    let inUl = false;
    let inOl = false;
    let inBlockquote = false;
    let inTable = false;
    let paragraphBuffer = [];

    const flushParagraph = () => {
        if (paragraphBuffer.length > 0) {
            html.push(`<p>${paragraphBuffer.map(renderInlineMarkdown).join('<br />')}</p>`);
            paragraphBuffer = [];
        }
    };
    const closeLists = () => {
        if (inUl) { html.push('</ul>'); inUl = false; }
        if (inOl) { html.push('</ol>'); inOl = false; }
    };
    const closeBlockquote = () => {
        if (inBlockquote) { html.push('</blockquote>'); inBlockquote = false; }
    };
    const closeTable = () => {
        if (inTable) { html.push('</tbody></table>'); inTable = false; }
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // コードブロック開始/終了
        const fenceMatch = line.match(/^```(\w*)\s*$/);
        if (fenceMatch && !inMathBlock) {
            flushParagraph();
            closeLists();
            closeBlockquote();
            closeTable();
            if (!inCodeBlock) {
                inCodeBlock = true;
                codeLang = fenceMatch[1] || '';
                codeBuffer = [];
            } else {
                const langLabel = codeLang ? `<div class="code-lang">${escapeHtml(codeLang)}</div>` : '';
                html.push(`<div class="code-block">${langLabel}<pre><code>${escapeHtml(codeBuffer.join('\n'))}</code></pre></div>`);
                inCodeBlock = false;
                codeLang = '';
                codeBuffer = [];
            }
            continue;
        }

        if (inCodeBlock) {
            codeBuffer.push(line);
            continue;
        }

        // ブロック数式 ($$ ... $$) の処理
        const trimmedLine = line.trim();
        if (!inMathBlock && trimmedLine.startsWith('$$') && trimmedLine.endsWith('$$') && trimmedLine.length > 4) {
            flushParagraph();
            closeLists();
            closeBlockquote();
            closeTable();
            html.push(`<div class="math-block">${escapeHtml(trimmedLine)}</div>`);
            continue;
        }
        if (trimmedLine === '$$') {
            flushParagraph();
            closeLists();
            closeBlockquote();
            closeTable();
            if (!inMathBlock) {
                inMathBlock = true;
                mathBuffer = [];
            } else {
                html.push(`<div class="math-block">$$\n${escapeHtml(mathBuffer.join('\n'))}\n$$</div>`);
                inMathBlock = false;
                mathBuffer = [];
            }
            continue;
        }
        if (inMathBlock) {
            mathBuffer.push(line);
            continue;
        }

        // 空行
        if (line.trim() === '') {
            flushParagraph();
            closeLists();
            closeBlockquote();
            closeTable();
            continue;
        }

        // 水平線
        if (/^(?:---|\*\*\*|___)\s*$/.test(line.trim())) {
            flushParagraph();
            closeLists();
            closeBlockquote();
            closeTable();
            html.push('<hr />');
            continue;
        }

        // 見出し (# 〜 ######)
        const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
        if (headingMatch) {
            flushParagraph();
            closeLists();
            closeBlockquote();
            closeTable();
            const level = headingMatch[1].length;
            const rawHeadingText = headingMatch[2].trim();
            headingCounter++;
            const headingId = `${idPrefix}-${headingCounter}`;

            if (collectHeadings && (level === 1 || level === 2)) {
                headings.push({
                    id: headingId,
                    level,
                    text: stripMarkdownInline(rawHeadingText),
                    html: renderInlineMarkdown(rawHeadingText),
                });
            }

            html.push(`<h${level} id="${headingId}">${renderInlineMarkdown(rawHeadingText)}</h${level}>`);
            continue;
        }

        // テーブル
        if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
            flushParagraph();
            closeLists();
            closeBlockquote();
            const cells = line.trim().slice(1, -1).split('|').map(c => c.trim());
            // 区切り行 (|---|---|) はスキップ
            if (cells.every(c => /^:?-{2,}:?$/.test(c))) {
                continue;
            }
            if (!inTable) {
                const nextLine = lines[i + 1] ? lines[i + 1].trim() : '';
                const isHeader = nextLine.startsWith('|') && nextLine.endsWith('|') &&
                    nextLine.slice(1, -1).split('|').every(c => /^:?-{2,}:?$/.test(c.trim()));
                html.push('<table>');
                if (isHeader) {
                    html.push('<thead><tr>' + cells.map(c => `<th>${renderInlineMarkdown(c)}</th>`).join('') + '</tr></thead><tbody>');
                    i++; // 区切り行をスキップ
                } else {
                    html.push('<tbody><tr>' + cells.map(c => `<td>${renderInlineMarkdown(c)}</td>`).join('') + '</tr>');
                }
                inTable = true;
            } else {
                html.push('<tr>' + cells.map(c => `<td>${renderInlineMarkdown(c)}</td>`).join('') + '</tr>');
            }
            continue;
        } else if (inTable) {
            closeTable();
        }

        // 引用 (>)
        const quoteMatch = line.match(/^>\s?(.*)$/);
        if (quoteMatch) {
            flushParagraph();
            closeLists();
            if (!inBlockquote) {
                html.push('<blockquote>');
                inBlockquote = true;
            }
            html.push(`<p>${renderInlineMarkdown(quoteMatch[1])}</p>`);
            continue;
        } else if (inBlockquote) {
            closeBlockquote();
        }

        // 箇条書きリスト (- / * / +) & チェックボックス
        const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
        if (ulMatch) {
            flushParagraph();
            if (inOl) { html.push('</ol>'); inOl = false; }
            if (!inUl) { html.push('<ul>'); inUl = true; }
            const itemText = ulMatch[1];
            const taskMatch = itemText.match(/^\[([ xX])\]\s+(.+)$/);
            if (taskMatch) {
                const checked = taskMatch[1].toLowerCase() === 'x';
                html.push(`<li class="task-item"><input type="checkbox" disabled ${checked ? 'checked' : ''} /> ${renderInlineMarkdown(taskMatch[2])}</li>`);
            } else {
                html.push(`<li>${renderInlineMarkdown(itemText)}</li>`);
            }
            continue;
        }

        // 番号付きリスト (1. )
        const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
        if (olMatch) {
            flushParagraph();
            if (inUl) { html.push('</ul>'); inUl = false; }
            if (!inOl) { html.push('<ol>'); inOl = true; }
            html.push(`<li>${renderInlineMarkdown(olMatch[1])}</li>`);
            continue;
        }

        closeLists();
        paragraphBuffer.push(line);
    }

    if (inCodeBlock) {
        html.push(`<div class="code-block"><pre><code>${escapeHtml(codeBuffer.join('\n'))}</code></pre></div>`);
    }
    if (inMathBlock) {
        html.push(`<div class="math-block">$$\n${escapeHtml(mathBuffer.join('\n'))}\n$$</div>`);
    }
    flushParagraph();
    closeLists();
    closeBlockquote();
    closeTable();

    const joined = html.join('\n');
    return collectHeadings ? { html: joined, headings } : joined;
}

function buildBookStructuredHtml(markdown, fallbackTitle) {
    const { coverMarkdown, bodyMarkdown } = splitCoverAndBodyMarkdown(markdown);

    // 1. 表紙セクション (class="cover-page") の生成
    let coverInnerHtml = '';
    if (coverMarkdown) {
        coverInnerHtml = convertMarkdownToHtml(coverMarkdown, { collectHeadings: false, idPrefix: 'cover' });
    } else {
        coverInnerHtml = `<h1 class="cover-title">${escapeHtml(fallbackTitle || '無題')}</h1>`;
    }
    const coverSectionHtml = `<section class="cover-page">\n  <div class="cover-inner">\n${coverInnerHtml}\n  </div>\n</section>`;

    // 2. 本文セクションの変換と h1, h2 の抽出
    const { html: bodyHtml, headings } = convertMarkdownToHtml(bodyMarkdown, {
        collectHeadings: true,
        idPrefix: 'heading',
    });

    // 3. 自動目次 (class="toc-page") の生成
    const tocItemsHtml = headings.length > 0
        ? headings.map(h => (
            `    <li class="toc-item toc-level-${h.level}">` +
            `<a class="toc-link" href="#${h.id}" data-target-id="${h.id}">` +
            `<span class="toc-text">${h.html}</span>` +
            `<span class="toc-leader" aria-hidden="true"></span>` +
            `<span class="toc-page-num"></span>` +
            `</a></li>`
        )).join('\n')
        : `    <li class="toc-empty">目次項目はありません</li>`;

    const tocSectionHtml = `<nav class="toc-page" aria-label="目次">\n  <h2 class="toc-heading">目次</h2>\n  <ul class="toc-list">\n${tocItemsHtml}\n  </ul>\n</nav>`;

    // 4. 本文ラッパー
    const mainSectionHtml = `<main class="document-body">\n${bodyHtml}\n</main>`;

    return `${coverSectionHtml}\n${tocSectionHtml}\n${mainSectionHtml}`;
}

function hasMathSyntax(text) {
    return typeof text === 'string' && /(?:\$[^\$\n]+\$|\$\$|\\\(|\\\[)/.test(text);
}

function buildPrintHtmlDocument({ bodyHtml, title, enableMath = false }) {
    const katexHead = enableMath
        ? `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css" crossorigin="anonymous" />
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js" crossorigin="anonymous"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js" crossorigin="anonymous"></script>`
        : '';

    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(title || 'Document')}</title>
${katexHead}
<style>
  @page {
    size: A4;
  }
  @page :first {
    margin-top: 0;
    margin-bottom: 0;
  }
  * {
    box-sizing: border-box;
  }
  html, body {
    margin: 0 auto;
    padding: 0;
    max-width: 174mm;
    background: #ffffff;
    color: #1f2937;
    font-family: "Noto Sans CJK JP", "Noto Sans JP", "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic", "Meiryo", system-ui, -apple-system, sans-serif;
    font-size: 10.5pt;
    line-height: 1.8;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  @media print {
    html, body {
      max-width: none;
      margin: 0;
    }
  }

  /* ── 1. 表紙 (Cover Page) ── */
  .cover-page {
    min-height: 240mm;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    text-align: center;
    padding: 25mm 15mm 45mm 15mm;
    break-after: page;
    page-break-after: always;
  }
  .cover-page .cover-inner {
    width: 100%;
    max-width: 150mm;
    margin: auto 0;
  }
  .cover-page h1 {
    font-size: 26pt;
    font-weight: 700;
    color: #111827;
    line-height: 1.35;
    margin: 0 0 0.6em 0;
    padding-bottom: 0.4em;
    border-bottom: 2px solid #1f2937;
    break-before: auto;
    page-break-before: auto;
    break-after: avoid;
    page-break-after: avoid;
  }
  .cover-page h2 {
    font-size: 15pt;
    font-weight: 500;
    color: #4b5563;
    line-height: 1.5;
    margin: 0.4em 0 1.2em 0;
    border-bottom: none;
    padding-bottom: 0;
    break-after: avoid;
    page-break-after: avoid;
  }
  .cover-page h3,
  .cover-page p {
    font-size: 11.5pt;
    color: #4b5563;
    margin: 0.5em 0;
    line-height: 1.6;
  }

  /* ── 2. 目次 (Table of Contents) ── */
  .toc-page {
    padding: 10mm 4mm 20mm 4mm;
    break-after: page;
    page-break-after: always;
  }
  .toc-page .toc-heading {
    font-size: 18pt;
    font-weight: 700;
    color: #111827;
    text-align: center;
    letter-spacing: 0.15em;
    margin: 0 0 1.6em 0;
    padding-bottom: 0.4em;
    border-bottom: 2px solid #1f2937;
    break-before: auto;
    page-break-before: auto;
    break-after: avoid;
    page-break-after: avoid;
  }
  .toc-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .toc-item {
    margin: 0;
    padding: 0;
    line-height: 1.95;
  }
  .toc-item.toc-level-1 {
    font-size: 11pt;
    font-weight: 700;
    margin-top: 0.65em;
  }
  .toc-item.toc-level-2 {
    font-size: 10pt;
    font-weight: 400;
    padding-left: 1.5em;
    color: #374151;
  }
  .toc-link {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    color: inherit;
    text-decoration: none;
    width: 100%;
    gap: 4px;
  }
  .toc-text {
    flex: 0 1 auto;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .toc-leader {
    flex: 1 1 auto;
    min-width: 16px;
    border-bottom: 1px dotted #9ca3af;
    margin: 0 6px;
    height: 1px;
    transform: translateY(-3px);
  }
  .toc-page-num {
    flex: 0 0 auto;
    min-width: 2.2em;
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: #374151;
    font-weight: 600;
    white-space: nowrap;
  }
  .toc-empty {
    color: #6b7280;
    text-align: center;
    padding: 2em 0;
    font-style: italic;
  }

  /* ── 3. 本文・見出し・改ページ制御 ── */
  h1, h2, h3, h4, h5, h6 {
    color: #111827;
    font-weight: 700;
    line-height: 1.35;
    margin-top: 1.4em;
    margin-bottom: 0.6em;
  }
  h1, h2, h3, h4 {
    break-after: avoid;
    page-break-after: avoid;
  }
  .document-body h1 {
    font-size: 20pt;
    border-bottom: 2px solid #e5e7eb;
    padding-bottom: 0.3em;
    margin-top: 0;
    break-before: page;
    page-break-before: always;
  }
  .document-body > h1:first-child {
    break-before: auto;
    page-break-before: auto;
  }
  .document-body h2 {
    font-size: 15.5pt;
    border-bottom: 1px solid #e5e7eb;
    padding-bottom: 0.25em;
  }
  .document-body h3 { font-size: 13pt; }
  .document-body h4 { font-size: 11.5pt; }
  .document-body h5,
  .document-body h6 { font-size: 10.5pt; color: #4b5563; }

  p {
    margin: 0 0 0.9em 0;
  }
  ul, ol {
    margin: 0 0 0.9em 0;
    padding-left: 1.8em;
  }
  li {
    margin-bottom: 0.25em;
  }
  li.task-item {
    list-style: none;
    margin-left: -1.4em;
  }

  /* 分割禁止要素 (pre, table, blockquote, math-block) */
  pre,
  table,
  blockquote,
  .code-block,
  .math-block {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .math-block {
    margin: 1em 0;
    overflow-x: auto;
  }

  blockquote {
    margin: 0 0 1em 0;
    padding: 0.5em 1em;
    border-left: 4px solid #6366f1;
    background-color: #f8fafc;
    color: #374151;
    border-radius: 0 4px 4px 0;
  }
  blockquote p:last-child {
    margin-bottom: 0;
  }
  code {
    font-family: "Noto Sans Mono CJK JP", "JetBrains Mono", "Fira Code", "Source Code Pro", monospace;
    font-size: 9.2pt;
    background-color: #f3f4f6;
    color: #db2777;
    padding: 0.15em 0.35em;
    border-radius: 4px;
  }
  .code-block {
    margin: 0 0 1em 0;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
    background-color: #f9fafb;
    overflow: hidden;
  }
  .code-lang {
    background-color: #f3f4f6;
    border-bottom: 1px solid #e5e7eb;
    padding: 4px 12px;
    font-size: 8pt;
    font-family: monospace;
    color: #6b7280;
    text-transform: uppercase;
  }
  pre {
    margin: 0;
    padding: 10px 14px;
    white-space: pre-wrap;
    word-break: break-all;
  }
  pre code {
    background: transparent;
    color: #1f2937;
    padding: 0;
    font-size: 9pt;
    line-height: 1.55;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 0 0 1.1em 0;
    font-size: 9.5pt;
  }
  th, td {
    border: 1px solid #d1d5db;
    padding: 6px 10px;
    text-align: left;
  }
  th {
    background-color: #f3f4f6;
    font-weight: 700;
  }
  tr:nth-child(even) td {
    background-color: #f9fafb;
  }
  hr {
    border: none;
    border-top: 1px solid #d1d5db;
    margin: 1.5em 0;
  }
  a {
    color: #2563eb;
    text-decoration: underline;
  }
  .toc-link {
    color: inherit;
    text-decoration: none;
  }
  img {
    max-width: 100%;
    height: auto;
  }
</style>
<script>
  const ENABLE_MATH = ${enableMath ? 'true' : 'false'};

  function computeAndFillTocPageNumbers() {
    const MM_TO_PX = 96 / 25.4;
    const PRINTABLE_PAGE_HEIGHT_PX = (297 - 20 - 22) * MM_TO_PX;

    const coverEl = document.querySelector('.cover-page');
    const tocEl = document.querySelector('.toc-page');
    const bodyEl = document.querySelector('.document-body');

    const coverPages = coverEl ? 1 : 0;
    const tocHeight = tocEl ? tocEl.getBoundingClientRect().height : 0;
    const tocPages = tocEl ? Math.max(1, Math.ceil(tocHeight / PRINTABLE_PAGE_HEIGHT_PX)) : 0;
    let currentPage = coverPages + tocPages + 1;

    if (!bodyEl) return;

    const children = Array.from(bodyEl.children);
    const headingPageMap = {};

    let chapterStartTop = null;
    let pageOffsetInChapter = 0;
    let currentPageTopY = null;

    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      const tag = el.tagName ? el.tagName.toUpperCase() : '';
      const rect = el.getBoundingClientRect();
      const elTop = el.offsetTop;
      const elHeight = rect.height;

      if (tag === 'H1') {
        if (chapterStartTop !== null) {
          currentPage += pageOffsetInChapter + 1;
        }
        chapterStartTop = elTop;
        pageOffsetInChapter = 0;
        currentPageTopY = elTop;
      } else {
        if (chapterStartTop === null) {
          chapterStartTop = elTop;
          currentPageTopY = elTop;
        }
        const distFromPageTop = elTop - currentPageTopY;
        const isAvoidBreakInside =
          tag === 'PRE' ||
          tag === 'TABLE' ||
          tag === 'BLOCKQUOTE' ||
          el.classList.contains('code-block') ||
          el.classList.contains('math-block');

        if (distFromPageTop >= PRINTABLE_PAGE_HEIGHT_PX) {
          const pagesAdvanced = Math.floor(distFromPageTop / PRINTABLE_PAGE_HEIGHT_PX);
          pageOffsetInChapter += pagesAdvanced;
          currentPageTopY += pagesAdvanced * PRINTABLE_PAGE_HEIGHT_PX;
        } else if (
          isAvoidBreakInside &&
          distFromPageTop + elHeight > PRINTABLE_PAGE_HEIGHT_PX &&
          elHeight <= PRINTABLE_PAGE_HEIGHT_PX
        ) {
          pageOffsetInChapter += 1;
          currentPageTopY = elTop;
        }
      }

      if ((tag === 'H1' || tag === 'H2') && el.id) {
        headingPageMap[el.id] = currentPage + pageOffsetInChapter;
      }

      const bottomY = elTop + elHeight;
      if (bottomY - currentPageTopY > PRINTABLE_PAGE_HEIGHT_PX) {
        const extraPages = Math.floor((bottomY - currentPageTopY) / PRINTABLE_PAGE_HEIGHT_PX);
        pageOffsetInChapter += extraPages;
        currentPageTopY += extraPages * PRINTABLE_PAGE_HEIGHT_PX;
      }
    }

    const tocLinks = document.querySelectorAll('.toc-link');
    tocLinks.forEach((link) => {
      const targetId = link.getAttribute('data-target-id') || (link.getAttribute('href') || '').replace(/^#/, '');
      const pageNumEl = link.querySelector('.toc-page-num');
      if (pageNumEl && targetId && headingPageMap[targetId] != null) {
        pageNumEl.textContent = String(headingPageMap[targetId]);
      }
    });
  }

  function initializePrintDocument() {
    if (window.__pdfRenderReady) return;
    try {
      if (ENABLE_MATH && typeof renderMathInElement === 'function') {
        renderMathInElement(document.body, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
            { left: '\\\\(', right: '\\\\)', display: false },
            { left: '\\\\[', right: '\\\\]', display: true }
          ],
          throwOnError: false
        });
      }
    } catch (e) {
      console.error('KaTeX render error:', e);
    }

    computeAndFillTocPageNumbers();
    window.__pdfRenderReady = true;
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!ENABLE_MATH || typeof renderMathInElement === 'function') {
      initializePrintDocument();
    } else {
      window.addEventListener('load', initializePrintDocument, { once: true });
      setTimeout(initializePrintDocument, 1500);
    }
  });
</script>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

// --- PDFエクスポート IPC ---
ipcMain.handle('export-pdf', async (event, data) => {
    const rawInput = typeof data === 'string' ? { markdown: data } : (data || {});
    const markdown = rawInput.markdown ?? rawInput.content ?? '';
    const providedHtml = rawInput.html;
    const title = rawInput.title || '無題';
    const rawDefaultPath = rawInput.defaultPath || `${title.replace(/\.(md|txt)$/i, '')}.pdf`;

    let resolvedDefault = rawDefaultPath;
    if (rawDefaultPath && !path.isAbsolute(rawDefaultPath) && lastSaveDir) {
        resolvedDefault = path.join(lastSaveDir, rawDefaultPath);
    }

    const parentWin = getParentWindow(event);
    const { canceled, filePath } = await dialog.showSaveDialog(parentWin, {
        title: 'PDFとしてエクスポート',
        defaultPath: resolvedDefault,
        filters: [
            { name: 'PDFファイル', extensions: ['pdf'] },
            { name: 'すべてのファイル', extensions: ['*'] }
        ]
    });

    if (canceled || !filePath) {
        return { success: false, canceled: true };
    }

    let finalPath = filePath;
    if (!finalPath.toLowerCase().endsWith('.pdf')) {
        finalPath += '.pdf';
    }

    let printWin = null;
    let tempHtmlPath = null;
    try {
        const bodyHtml = providedHtml || buildBookStructuredHtml(markdown, title);
        const enableMath = hasMathSyntax(providedHtml || markdown);
        const fullHtml = buildPrintHtmlDocument({ bodyHtml, title, enableMath });

        // data: URL 約2MB制限を回避するため一時 HTML ファイル経由で読み込む
        tempHtmlPath = path.join(os.tmpdir(), `ahme-pdf-${process.pid}-${Date.now()}.html`);
        await fs.writeFile(tempHtmlPath, fullHtml, 'utf8');

        printWin = new BrowserWindow({
            show: false,
            width: 658,
            height: 964,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
            },
        });

        await printWin.loadFile(tempHtmlPath);

        // KaTeX の数式レンダリングと目次ページ番号計算が完了するまで待機
        await printWin.webContents.executeJavaScript(`
            new Promise((resolve) => {
                const check = () => {
                    if (window.__pdfRenderReady) {
                        if (document.fonts && document.fonts.ready) {
                            document.fonts.ready.then(() => setTimeout(resolve, 80));
                        } else {
                            setTimeout(resolve, 80);
                        }
                    } else {
                        setTimeout(check, 40);
                    }
                };
                check();
                setTimeout(resolve, 3000);
            });
        `);

        const pdfBuffer = await printWin.webContents.printToPDF({
            pageSize: 'A4',
            printBackground: true,
            displayHeaderFooter: true,
            headerTemplate: '<div></div>',
            footerTemplate: `
              <style>
                #footer {
                  overflow: hidden !important;
                }
                #footer[style*="height: 0px"],
                #footer[style*="height: 0px"] .footer-container {
                  visibility: hidden !important;
                  display: none !important;
                }
                .footer-container {
                  font-size: 9pt;
                  width: 100%;
                  text-align: center;
                  color: #777;
                }
                .page-1 .footer-container,
                [data-page-number="1"] {
                  visibility: hidden;
                  display: none !important;
                }
              </style>
              <div class="footer-container">
                <span class="pageNumber"></span> / <span class="totalPages"></span>
              </div>
            `,
            margins: {
                top: 0.79,
                bottom: 0.87,
                left: 0.71,
                right: 0.71,
            },
        });

        await fs.writeFile(finalPath, pdfBuffer);
        lastSaveDir = path.dirname(finalPath);

        return { success: true, filePath: finalPath };
    } catch (error) {
        console.error('PDF export error in main process:', error);
        return { success: false, error: error.message || 'PDF出力に失敗しました。' };
    } finally {
        if (printWin && !printWin.isDestroyed()) {
            printWin.close();
        }
        if (tempHtmlPath) {
            fs.unlink(tempHtmlPath).catch(() => {});
        }
    }
});

// --- Chat History IPC ---
ipcMain.handle('chat:loadHistory', async () => {
    try {
        const data = await fs.readFile(CHAT_HISTORY_FILE, 'utf8');
        const parsed = JSON.parse(data);
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }
        console.error('Failed to load chat history:', error);
        return [];
    }
});

ipcMain.handle('chat:saveHistory', async (event, history) => {
    if (!Array.isArray(history)) return false;
    try {
        await writeFileAtomic(CHAT_HISTORY_FILE, JSON.stringify(history));
        return true;
    } catch (error) {
        console.error('Failed to save chat history:', error);
        return false;
    }
});

// --- UI準備完了通知を受け取り、待機中の外部ファイルをすべて送信 ---
ipcMain.on('ui-ready', async (event) => {
    isRendererReady = true;
    if (pendingOpenFiles.length > 0) {
        const filesToOpen = [...pendingOpenFiles];
        pendingOpenFiles = [];
        for (const fp of filesToOpen) {
            const data = await loadFileContent(fp);
            if (data && !event.sender.isDestroyed()) {
                event.sender.send('open-external-file', data);
            }
        }
    }
});

// --- シングルインスタンスロック（サーバー起動前に最優先実行） ---
const initialLaunchFiles = extractFilePaths(
    process.argv,
    process.cwd(),
    process.env.AHME_OPEN_FILE,
    null
);
const additionalData = {
    files: initialLaunchFiles,
    filepath: initialLaunchFiles[0] || process.env.AHME_OPEN_FILE || null,
    cwd: process.cwd(),
};
const gotTheLock = app.requestSingleInstanceLock(additionalData);

if (!gotTheLock) {
    // 既存インスタンスへファイル情報を渡した直後に正常終了（exit code 0）
    app.exit(0);
} else {
    // Chromium が LevelDB/GPUCache 等の FD を開く前（app.whenReady より前）に
    // UNIX ソケット IPC と監視付き Next.js サーバーの起動を先行開始する
    startIpcServer();
    void ensureNextServerRunning();

    app.on('second-instance', async (_event, commandLine, workingDirectory, receivedData) => {
        focusMainWindow();
        const files = extractFilePaths(commandLine, workingDirectory, null, receivedData);
        if (files.length > 0) {
            await enqueueOrSendFiles(files);
        }
    });

    app.whenReady().then(async () => {
        if (initialLaunchFiles.length > 0) {
            pendingOpenFiles.push(...initialLaunchFiles);
        }

        await createWindow();

        app.on('activate', () => {
            if (!mainWindow || mainWindow.isDestroyed()) {
                createWindow();
            } else {
                focusMainWindow();
            }
        });
    });

    app.on('will-quit', () => {
        isShuttingDown = true;
        stopIpcServer();
        stopNextServer();
    });

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') {
            app.quit();
        }
    });

    const handleSignal = () => {
        isShuttingDown = true;
        stopIpcServer();
        stopNextServer();
        app.quit();
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
}

// --- 右クリックメニューの制御 ---
ipcMain.on('show-context-menu', (event) => {
    const template = [
        { role: 'cut', label: '切り取り' },
        { role: 'copy', label: 'コピー' },
        { role: 'paste', label: '貼り付け' },
        { type: 'separator' },
        { role: 'selectAll', label: 'すべて選択' }
    ];
    const menu = Menu.buildFromTemplate(template);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
        menu.popup({ window: win });
    }
});
