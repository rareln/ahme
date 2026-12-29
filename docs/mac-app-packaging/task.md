# タスク管理: macOS 単体アプリ化 & ハイブリッド自動アップデート

## 1. ドキュメント作成と事前確認
- [x] 現状コードベース調査（`main.js`, `scripts/next-server-runner.js`, `package.json`, `next.config.ts`, `SettingsDialog.tsx`, `app/page.tsx`, `app/api/*`）
- [x] 設計合意（ハイブリッド案C、Publicリポジトリ/未署名対応、メニューバー＋設定ダイアログUI、`userData/.env`＋設定ダイアログ編集）
- [x] `docs/mac-app-packaging/task.md` および `implementation_plan.md` 作成

## 2. 内蔵 Node.js 起動と Next.js Standalone 化
- [x] `next.config.ts` に `output: 'standalone'` を設定
- [x] `scripts/prepare-standalone.js` を作成（`.next/static`, `public`, `build-meta.json` の配置）
- [x] `scripts/next-server-runner.js` を `ELECTRON_RUN_AS_NODE=1` 維持＆standalone直接起動対応へ改修
- [x] `main.js` の `ensureNextServerRunning()` を内蔵 Node.js 起動＆パッケージ版 standalone 分岐へ改修

## 3. macOS パッケージング設定とネイティブ統合
- [x] `package.json` に `electron-builder` の `build` 設定および Mac ビルド・更新スクリプトを追加
- [x] `main.js` に macOS アプリメニュー（`AHME` メニュー、`アップデートを確認...`、`設定...` 等）を追加
- [x] `main.js` に `app.on('open-file', ...)` 対応を追加

## 4. `.env` 永続化・API 設定編集とハイブリッドアップデータ実装
- [x] `lib/runtimeEnv.ts` を作成し、`app/api/{chat,models,pull-model,search}/route.ts` で動的参照に対応
- [x] `main.js` に `userData/.env` 管理 IPC（読込・保存・初回 `.env.local` 引き継ぎ）を実装
- [x] `main.js` にハイブリッドアップデータ IPC を実装（GitHub Releases チェック・SHA-256 検証付き 1 クリック更新、ローカル `scripts/update-mac.sh` 1 クリック実行、進捗通知）
- [x] `preload.js` および `types/electron.d.ts` に IPC 型・API を追加
- [x] `components/SettingsDialog.tsx` に「AI・API 接続設定」および「アップデート」UI を追加
- [x] `app/page.tsx` にメニューイベント（`menu:open-settings`, `menu:check-updates`）連携を追加

## 5. GitHub Actions・Mac スクリプト整備
- [x] `scripts/install-mac.sh`（初回 1 コマンドインストーラー）作成
- [x] `scripts/update-mac.sh`（ローカルビルド 1 コマンドアップデータ）作成
- [x] `.github/workflows/release-mac.yml`（Intel / Apple Silicon 両対応自動リリース）作成

## 6. 検証とドキュメント完了
- [x] `npm run build:standalone`、TypeScript 型チェック、ESLint 検証
- [x] `ELECTRON_RUN_AS_NODE=1` による Next.js standalone / next モード起動・API疎通テスト
- [x] `bash -n` によるシェルスクリプト構文チェックおよび全スクリプト構文確認
- [x] `docs/mac-app-packaging/walkthrough.md` 作成と `task.md` 完了更新
