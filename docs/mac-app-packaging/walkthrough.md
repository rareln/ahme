# 完了レポート (Walkthrough): macOS 単体アプリ化 & ハイブリッド自動アップデート

## 実施内容サマリー

### 1. Dock 起動時の `Error: spawn node ENOENT` 根本解決 & Next.js Standalone 化
- **[next.config.ts](../../next.config.ts)**: `output: "standalone"` と `outputFileTracingRoot` を追加し、最小限の本番サーバー構成を `.next/standalone` へ出力するようにした。
- **[scripts/prepare-standalone.js](../../scripts/prepare-standalone.js)**: `.next/standalone`・`.next/static`・`public`（Monaco Editor 含む）・`build-meta.json` を `build/standalone/` へステージングするスクリプトを新規作成（`.env*` 等の機密ファイルは明示除外）。
- **[scripts/next-server-runner.js](../../scripts/next-server-runner.js)**: 従来存在した `delete env.ELECTRON_RUN_AS_NODE;` を撤去し、`ELECTRON_RUN_AS_NODE: '1'` を明示維持。パッケージ済み（`standalone`）時は `server.js` を直接起動、開発/Linux 時は `next start` を起動するデュアルモード対応を実装。
- **[main.js](../../main.js)**: `ensureNextServerRunning()` で外部 `node` ではなく `process.execPath` + `ELECTRON_RUN_AS_NODE: '1'` を使用するように変更（`app.isPackaged` 時に `Contents/Resources/standalone` を使用）。

### 2. 単体 `AHME.app` パッケージング & macOS ネイティブ統合
- **[package.json](../../package.json)**: `electron-builder` の `build` 設定を追加（`appId: com.rareln.ahme`, `productName: AHME`, `mac.icon: icon.png`, `asarUnpack: ["scripts/**"]`, `extraResources` による standalone 同梱、`fileAssociations` 設定、Intel `x64` / Apple Silicon `arm64` 両対応のビルドスクリプト）。
- **[main.js](../../main.js)**:
  - macOS 専用アプリメニュー（`AHME` → `AHME について` / `アップデートを確認...` / `設定...` / `隠す` / `終了`）および `Cmd+Option+I` 開発者ツールショートカットを追加。
  - `app.on('open-file', ...)` を追加し、Finder からのファイル開き・Dock へのドラッグ＆ドロップに対応。

### 3. `.env` 永続化 & 設定ダイアログでの動的編集
- **[lib/runtimeEnv.ts](../../lib/runtimeEnv.ts)**: `AHME_ENV_FILE`（`userData/.env`）の更新時刻（mtime）を監視して動的に読み込む共通モジュールを新規作成。
- **[app/api/chat/route.ts](../../app/api/chat/route.ts)**, **[app/api/models/route.ts](../../app/api/models/route.ts)**, **[app/api/pull-model/route.ts](../../app/api/pull-model/route.ts)**, **[app/api/search/route.ts](../../app/api/search/route.ts)**: 起動時固定参照を廃止し、`lib/runtimeEnv.ts` 経由の動的取得へ移行。
- **[main.js](../../main.js)**, **[preload.js](../../preload.js)**, **[types/electron.d.ts](../../types/electron.d.ts)**: `userData/.env`（パーミッション `0600`）の初期化・初回 `.env.local` 自動引き継ぎ・読込/保存 IPC を実装。

### 4. ハイブリッド・インストール & 1クリックアップデート（案C）
- **[.github/workflows/release-mac.yml](../../.github/workflows/release-mac.yml)**: `v*` タグ push または手動実行で `macos-15`（`arm64`）および `macos-15-intel`（`x64`）の両ランナーにて `.dmg`・`.zip` と `SHA256SUMS.txt` を自動ビルド＆GitHub Releases 公開するワークフローを作成。
- **[scripts/install-mac.sh](../../scripts/install-mac.sh)**: Mac 初回導入用 1 コマンドインストーラー（CPU 自動判定、SHA-256 検証、`ditto` 展開、quarantine 解除、アドホック署名、ロールバック付き配置）。
- **[scripts/update-mac.sh](../../scripts/update-mac.sh)**: ローカルビルド 1 コマンドアップデータ（Dock 起動時向け PATH 自動補完、`git pull --ff-only`、差分時のみ `npm ci`、standalone ビルド、`AHME.app` 生成、アプリ内実行用 `--from-app` 切り離し差し替え・自動再起動）。
- **[components/SettingsDialog.tsx](../../components/SettingsDialog.tsx)** & **[app/page.tsx](../../app/page.tsx)**:
  - 設定ダイアログを「エディタ」「AI・API接続」「アップデート」の 3 タブ構成に拡張。
  - macOS メニューバー `AHME` → `アップデートを確認...` から自動でアップデートタブを開き最新確認を実行。
  - GitHub Releases からの 1 クリック更新と、ローカルリポジトリからの 1 クリックビルド更新（リアルタイムログ表示付き）を両方利用可能にした。

---

## 検証結果

| 検証項目 | 結果 | 詳細 |
|---|---|---|
| シェルスクリプト構文 (`bash -n`) | PASS | `scripts/install-mac.sh`, `scripts/update-mac.sh` エラーなし |
| Node.js 構文チェック (`node --check`) | PASS | `main.js`, `preload.js`, `scripts/next-server-runner.js`, `scripts/prepare-standalone.js` すべて通過 |
| TypeScript 型チェック (`npx tsc --noEmit`) | PASS | 型エラー 0 件 |
| ESLint (`npm run lint`) | PASS | 警告・エラー 0 件 |
| Standalone 本番ビルド (`npm run build:standalone`) | PASS | `build/standalone/{server.js,.next/static,public/monaco/vs,build-meta.json}` 生成確認、`.env*` 混入 0 件 |
| 内蔵 Node 起動テスト（standalone モード・外部 `node` なし環境） | PASS | `env -i PATH="/usr/bin:/bin" ELECTRON_RUN_AS_NODE=1` で起動し `/` (200), `/monaco/vs/loader.js` (200), `/api/search` (AHME_ENV_FILE 読込), `SIGTERM` 終了を確認 |
| 内蔵 Node 起動テスト（通常 `next` モード・外部 `node` なし環境） | PASS | 既存の非パッケージ起動（Ubuntu 等）でも `/` (200) と正常終了を確認 |

> **注記**: 本検証は Ubuntu 環境上で実施したため、`electron-builder --mac` の最終 `.app` / `.dmg` パッケージ生成と `/Applications/AHME.app` への実配置・自動再起動は macOS 実機または GitHub Actions (`release-mac.yml`) にて最終動作確認してください。

---

## v0.1.2 追加修正（macOS 実機起動テストでの発見事項）

1. **`electron-builder` の `extraResources` における `node_modules` 除外仕様への対応**:
   - `electron-builder` の内部フィルタ（`filter.js`）は `extraResources` の `from` 直下にある `relative === "node_modules"` を無条件除外する仕様のため、パッケージ済み `standalone/` 内に `node_modules` が含まれず Next.js サーバーが起動不可（`ERR_CONNECTION_REFUSED`）となっていた。
   - `package.json` の `extraResources` に `{ "from": "build/standalone/node_modules", "to": "standalone/node_modules", "filter": ["**/*"] }` を明示追加し、パッケージ済みバイナリ（`dist/linux-unpacked/ahme` + `ELECTRON_RUN_AS_NODE=1` + 外部 `node` なし環境）から `GET / -> 200` を実測確認した。
2. **接続ホストの `127.0.0.1` 統一 & エラー画面へのサーバーログ表示**:
   - `main.js` の接続先を `http://127.0.0.1:3002` に統一（macOS での `localhost` IPv6 `::1` 解決による接続拒否を防止）し、万一の起動失敗時は `next-server.log` の末尾をエラー画面へ表示するよう改善した。
3. **CI ビルドの安定化**:
   - `electron-builder` に `--publish never` を明示指定し、`.github/workflows/release-mac.yml` を `macos-15-intel` 単一ジョブでの `--x64 --arm64` 同時ビルド構成へ最適化。

---

## v0.1.3 追加修正（macOS Dock `exec` アイコン常駐問題の根本解消）

- **原因**: macOS で `AHME.app/Contents/MacOS/AHME`（`process.execPath`）に `ELECTRON_RUN_AS_NODE=1` を付けて `spawn` すると、LaunchServices が `LSUIElement` のない GUI アプリの起動と認識し、ウィンドウを持たない Next.js サーバープロセスに対して Dock 上に黒い `exec` アイコンが表示され続けていた。
- **対策**: パッケージ済み standalone 起動時は Electron 公式の `utilityProcess.fork()`（macOS では `LSUIElement=true` のバックグラウンドヘルパー `AHME Helper.app` として起動）で `standalone/server.js` を直接実行するように変更。これにより外部 `node` 非依存を維持したまま Dock の `exec` アイコン表示を完全に解消した。


