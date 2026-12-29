# 実装計画: macOS 単体アプリ化 & ハイブリッド自動アップデート

## 目的
テキストエディタ **AHME** を macOS（Intel `x64` / Apple Silicon `arm64` 両対応）において、一般的な Mac アプリと同様に「簡単にビルド・インストール・1クリックアップデート」できる構成へ根本的に改修する。同時に既存の Ubuntu 環境での開発・起動フロー（`start-ahme.sh` / `npm run dev:all`）を一切破壊しない互換性を維持する。

## アーキテクチャ設計

### 1. Dock 起動時の `Error: spawn node ENOENT` 根絶
- `main.js` から `scripts/next-server-runner.js` を起動する際、`process.execPath`（Electron 内蔵バイナリ）に `ELECTRON_RUN_AS_NODE: '1'` を付与して `spawn` する。
- `scripts/next-server-runner.js` 内に存在した `delete env.ELECTRON_RUN_AS_NODE;` を除去し、子プロセスへも `ELECTRON_RUN_AS_NODE: '1'` を明示的に引き継ぐ（standalone モードでは `server.js` を直接起動）。
- これにより外部の `node` コマンドへの依存を完全に排除し、Dock アイコン二重表示も防止する。

### 2. Next.js Standalone 化 & `electron-builder` パッケージング
- `next.config.ts` に `output: 'standalone'` を設定する。
- `scripts/prepare-standalone.js` が以下を自動組み立てする：
  - `.next/standalone` に `.next/static` と `public`（Monaco Editor 含む）をコピー
  - ローカルビルド時のリポジトリパスやビルド時刻を記録した `build-meta.json` を生成（GitHub Actions ビルド時は `repoPath: null`）
- `package.json` の `build`（`electron-builder`）設定：
  - `extraResources` で組み立て済み standalone を `Contents/Resources/standalone` へ非 asar 配置
  - `mac.icon: "icon.png"` により `AHME.app` にアイコンを自動適用
  - `files` はメインプロセス周辺（`main.js`, `preload.js`, `scripts/`, `icon.png`）のみに最小化
- `main.js` の起動分岐：
  - `app.isPackaged === true`: `process.resourcesPath/standalone/server.js` を起動
  - `app.isPackaged === false`: 従来どおりプロジェクト直下の `next start` を起動

### 3. `.env` 永続化 & 設定ダイアログ編集
- 保存先: `path.join(app.getPath('userData'), '.env')`（macOS: `~/Library/Application Support/AHME/.env`、パーミッション `0600`）。
- 初回起動時に `userData/.env` が存在せず、開発リポジトリ側に `.env.local` がある場合は自動でコピーして引き継ぐ。
- `main.js` は Next.js 子プロセスへ `AHME_ENV_FILE=<userData/.env>` および読み込み済み環境変数を渡す。
- 新規 `lib/runtimeEnv.ts` を各 API ルート（`chat`, `models`, `pull-model`, `search`）で使用し、`AHME_ENV_FILE` の更新時刻（mtime）変化を検知して再読み込みすることで、設定ダイアログでの変更が**アプリ再起動なしで即座に反映**されるようにする。

### 4. ハイブリッド・インストール & アップデート基盤（案C）
1. **GitHub Actions 自動リリース（`.github/workflows/release-mac.yml`）**
   - `v*` タグ push または手動実行（`workflow_dispatch`）で macOS ランナー（Apple Silicon / Intel）にて `x64`・`arm64` 両方の `.dmg`・`.zip` と `SHA256SUMS.txt` を生成し GitHub Releases に公開。
2. **初回 1 コマンドインストーラー（`scripts/install-mac.sh`）**
   - CPU アーキテクチャ自動判定 → 最新 GitHub Release ZIP ダウンロード → SHA-256 検証 → `xattr -dr com.apple.quarantine` & アドホック署名 → `/Applications/AHME.app` 配置。
3. **ローカルビルド 1 コマンドアップデータ（`scripts/update-mac.sh`）**
   - Homebrew / nvm / fnm / volta / mise の PATH を自動補完 → `git pull --ff-only` → `package-lock.json` 変更時のみ `npm ci` → `npm run build:standalone` → `npm run dist:mac` → 既存 `/Applications/AHME.app` の安全差し替え（一時退避・失敗時ロールバック） → 自動再起動。
4. **アプリ内 1 クリック更新（macOS メニューバー + 設定ダイアログ）**
   - メニューバー `AHME` → `アップデートを確認...` および `SettingsDialog` 内「アップデート」セクションから操作可能。
   - **GitHub から更新**: 最新 Release 確認 → アーキテクチャ別 ZIP & `SHA256SUMS.txt` ダウンロード → SHA-256 検証 → 完全に切り離した独立プロセス（`detached: true`）のシェルスクリプトへ引き継ぎ → AHME 終了待ち → 展開・quarantine 解除・アドホック署名・差し替え・自動再起動。
   - **ローカルリポジトリからビルド＆更新**: 記録済み（またはユーザー設定）のリポジトリにある `scripts/update-mac.sh` を切り離しプロセス経由で起動し、リアルタイムにログ・進捗を表示。

## 検証計画
- `npm run build:standalone` が正常終了し、`.next/standalone` に `server.js`・`.next/static`・`public/monaco`・`build-meta.json` が揃うこと。
- `ELECTRON_RUN_AS_NODE=1` を付与した Electron バイナリで `scripts/next-server-runner.js`（standalone / 通常モード双方）を起動し、HTTP 疎通および `/api/models` の応答を確認すること。
- TypeScript 型チェック（`npx tsc --noEmit`）および ESLint（`npm run lint`）がエラーゼロで通ること。
- `scripts/install-mac.sh` / `scripts/update-mac.sh` の構文チェック（`bash -n`）が通ること。
