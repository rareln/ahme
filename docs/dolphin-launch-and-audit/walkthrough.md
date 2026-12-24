# 実装ウォークスルー：AHME Dolphin 起動問題修正 ＆ 総合監査・改善

## 実施概要

[implementation_plan.md](file:///mnt/SSD4TB/projects/ahme/docs/dolphin-launch-and-audit/implementation_plan.md) に基づき、Phase 1〜4 の全修正を一括実装しました。ポート番号は現行の **`3002`** を維持（環境変数 `AHME_PORT` で変更可能）し、`.md` ファイルの既定アプリも AHME へ切り替え済みです。

---

## 主な変更内容

### Phase 1: Dolphin 起動・OS 統合・プロセス管理の抜本修正

- **[start-ahme.sh](file:///mnt/SSD4TB/projects/ahme/start-ahme.sh)**
  - `npm run start:all` / `concurrently` / `wait-on` / `eval "$(fnm env)"` の多重起動オーバーヘッドを完全撤廃し、Electron バイナリを `exec` で直接起動するよう刷新。
  - `%F` による複数ファイル引数を `-- "$@"` で全件引き渡し。
  - ログ出力先を `~/.config/ahme/boot.log` へ変更し、追記モード＋1MB 超ローテーションに変更（他インスタンスのログ切り詰めを防止）。
- **[main.js](file:///mnt/SSD4TB/projects/ahme/main.js)**
  - `app.requestSingleInstanceLock(additionalData)` をサーバー起動・ウィンドウ作成より前に最優先実行。既存インスタンスがある場合はファイル配列を転送して即座に `app.exit(0)`（終了コード 0、ポート 3002 非干渉、`EADDRINUSE` による OS エラー通知を根絶）。
  - 初回起動時は `main.js` 自身がポート `3002`（`AHME_PORT` 対応）の疎通確認を行い、未起動なら即座に暗色スプラッシュ画面を表示しつつ `next start -p 3002` を子プロセス起動。`will-quit` / `SIGINT` / `SIGTERM` で子プロセスを確実に終了し、ゾンビ `next-server` を根絶。
  - `mainWindow` 明示参照、`pendingOpenFiles` キュー＋`isRendererReady` フラグ、`file://` URI デコード＆複数ファイル対応、`focusMainWindow()`（`restore` / `show` / `moveTop` / `focus`）による前面化強化、`loadAppWithRetry` を実装。
  - `NODE_ENV=production` 時に存在しない `out/index.html` を読もうとするバグを修正し、常に `http://localhost:3002`（既存 `localStorage` オリジン維持）を読み込むよう統一。
- **[package.json](file:///mnt/SSD4TB/projects/ahme/package.json)**
  - `prepare-monaco` / `postinstall` / `prebuild` スクリプトを追加し、ローカル Monaco アセットを自動配置。
  - `dev:all` に `--kill-others` を付与し、`start:all` を `electron . --no-sandbox` へ簡素化。
- **デスクトップ統合（`~/.local/share/applications/ahme.desktop` & MIME 設定）**
  - `StartupNotify=false`, `StartupWMClass=ahme`, および `text/markdown;text/x-markdown;` を含む各種テキスト・コード系 `MimeType` を登録。
  - `update-desktop-database` / `xdg-mime default ahme.desktop` / `kbuildsycoca6` を実行し、`text/plain`, `text/markdown`, `text/x-markdown` すべての既定アプリが `ahme.desktop` になったことを確認済み。

### Phase 2: 重大バグ・データ破損リスク・UX 障害の修正

- **[components/AiPanel.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiPanel.tsx) & [main.js](file:///mnt/SSD4TB/projects/ahme/main.js)**
  - ストリーミング中の毎トークン `chat_history.json` 上書き連打を廃止し、ユーザー送信・応答完了・中断（途中出力あり）・タイトル生成・削除の確定タイミングのみで保存するよう変更。`main.js` 側にファイル単位の直列化＋一時ファイル経由アトミック書き込み（`writeFileAtomic`）を実装。
  - タブ切替で過去チャットの `relatedFilePath` が書き換わるバグ、タイトル生成の `currentChatId` クロージャ不整合、モデル一覧更新時の選択リセット、アンマウント時 abort 漏れを修正。
  - `TextDecoder.decode(value, { stream: true })`＋終端フラッシュで日本語マルチバイト文字化けを解消。
  - 「エディタに挿入」ボタンおよび右クリックメニューの表示座標を画面内にクランプ＋`Escape` 閉じ対応。
- **[components/AiAssistantDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiAssistantDialog.tsx)**
  - Ollama `/api/pull` の NDJSON 受信に行バッファ＋`{ stream: true }` デコード＋ストリーム内 `data.error` 検知を追加。
- **[app/api/chat/route.ts](file:///mnt/SSD4TB/projects/ahme/app/api/chat/route.ts) & [app/api/pull-model/route.ts](file:///mnt/SSD4TB/projects/ahme/app/api/pull-model/route.ts)**
  - `req.signal` を Ollama `fetch` へ伝播し、クライアント側のキャンセルでバックエンド推論・ダウンロードも即中断されるよう修正。
  - `ReadableStream` のエラー時二重 `close` 例外を解消、UTF-8 フラッシュ・入力バリデーション・OpenWebUI 互換ペイロード分離を追加。
  - `pull-model` の環境変数を `OLLAMA_API_URL` 優先に統一し、`runtime = "nodejs"` を明示。
- **[app/page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx)**
  - `PanelGroup` の `key` 切替を廃止し、`collapsible` + `PanelImperativeHandle` で AI パネルを開閉する構造へ変更。**AI トグル切替でエディタの Undo 履歴・カーソル・AI チャット画面が消えなくなり、パネル分割比率の保存・復元も正常動作**。
  - `handleAddTab` で新規タブを即アクティブ化。メニュー「開く」・Dolphin 外部オープン両方で重複タブ防止＆未変更タブの最新ディスク内容リロードに対応。
  - `handleSaveAs` のデフォルト名に既存ファイル名優先＋禁止文字サニタイズを導入、ファイル操作エラーをトースト通知化。
  - 翻訳・動画プロンプトのストリーミング更新を `requestAnimationFrame` でスロットリングし、フォールバック使用モデル名を UI と完了通知へ反映。
  - セッション保存を変更時デバウンス（1.2秒）＋終了前フラッシュに変更し、`QuotaExceededError` 時は大容量未変更ファイル本文を省略して次回起動時に自動再読込する保護機構を追加。
- **[components/Header.tsx](file:///mnt/SSD4TB/projects/ahme/components/Header.tsx)**
  - ヘッダーの省スペース化のため、「元に戻す・やり直し・検索・置換・翻訳・動画プロンプト・設定」ボタンをアイコン表示のみに変更（ツールチップ `title` と `aria-label` は維持）。
- **[components/Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx)**
  - 右クリック貼り付け時のカーソル位置を `selection.startLineNumber / startColumn` 基準に修正。
  - `menu:undo` / `menu:redo` 受信時にエディタ外 `<input>`/`<textarea>` フォーカス中であればネイティブ Undo/Redo を実行（AI チャット欄での `Ctrl+Z` 誤爆を解消）。
  - スクロール位置 `0` への復帰も確実に保存、AI 補完（`Ctrl+M`）の `isDisposed` ガードと AI パネル選択モデル同期を追加。

### Phase 3: PDF 出力・オフライン化・ウィンドウ/IPC 堅牢化

- **[main.js](file:///mnt/SSD4TB/projects/ahme/main.js)**
  - PDF 出力を `data:` URL ではなく一時 HTML ファイル経由の `printWin.loadFile()` に変更（約 2MB URL 長制限を解消）＋`finally` で自動削除＋`await fs.writeFile` 非同期化。
  - `_snake_case_` の斜体誤変換を後読み/先読み境界で修正、リンク/画像 URL のプロトコル検証を追加、数式を含まない文書では KaTeX 待機をスキップして高速化。
  - `window-state.json` 保存を 300ms デバウンス＋最小化/最大化除外＋マルチモニタ画面範囲チェック＋アトミック書込へ改善。全ファイルダイアログに親ウィンドウを指定。
- **[preload.js](file:///mnt/SSD4TB/projects/ahme/preload.js) & [types/electron.d.ts](file:///mnt/SSD4TB/projects/ahme/types/electron.d.ts)**
  - 受信 IPC チャンネルをホワイトリスト化し、`removeListener` の不動作バグを修正。グローバル `Window.electronAPI` 型定義を整備。
- **[components/EditorContext.tsx](file:///mnt/SSD4TB/projects/ahme/components/EditorContext.tsx)**
  - 「❌ 破棄」ボタンで固定行番号ではなく Monaco の装飾追従レンジ（`decorationCollectionRef.current.getRange(0)`）を使用し、選択置換前の元テキストも完全復元するよう改善。
- **[components/SettingsDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/SettingsDialog.tsx) & [components/SaveConfirmDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/SaveConfirmDialog.tsx) & [app/globals.css](file:///mnt/SSD4TB/projects/ahme/app/globals.css)**
  - 設定値の数値クランプ・Escape/背景クリック閉じ対応・`setState` in effect 解消、`SaveConfirmDialog` の修飾キー誤爆防止、`.theme-violet` セレクタ整合。
- **完全オフライン化**（[components/Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx), [app/layout.tsx](file:///mnt/SSD4TB/projects/ahme/app/layout.tsx), [app/globals.css](file:///mnt/SSD4TB/projects/ahme/app/globals.css), [.gitignore](file:///mnt/SSD4TB/projects/ahme/.gitignore)）
  - Monaco Editor の読み込み先をローカル `/monaco/vs` に変更し、`cdn.jsdelivr.net` 依存を排除。
  - `next/font/google`（ビルド時外部通信必須）を廃止しローカルシステム/日本語フォントへ移行、`<html lang="ja">` に修正。

### Phase 4: コード品質・静的検証・ビルド確認

| 検証項目 | 結果 |
|---|---|
| `npx tsc --noEmit` | **PASS（エラー 0）** |
| `npm run lint` | **PASS（0 errors, 0 warnings — 修正前: 76 errors, 20 warnings）** |
| `npm run build`（オフライン環境） | **PASS（全 9/9 静的ページ＋全 API ルート生成成功）** |
| `bash -n start-ahme.sh` / `node -c main.js preload.js` | **PASS** |
| `xdg-mime query default`（`text/plain`, `text/markdown`, `text/x-markdown`） | **すべて `ahme.desktop`** |

---

### 追補：OS再起動後の `Loading...` フリーズ ＆ Electron `SIGTRAP` クラッシュの根絶

OS再起動後の実機検証で判明した以下の2つの連鎖障害を特定し、抜本対策を実装しました：

1. **原因①：Electron 40 `ProcessSingleton` の `SIGTRAP` クラッシュ**
   - Dolphin から2回目のファイルオープン時に2つ目の Electron プロセスを起動すると、Linux / KDE Wayland 環境で既存 Electron のバックグラウンドスレッドが `SIGTRAP`（Signal 5）でクラッシュする既知の不安定性が発生していました（`coredumpctl` で再現履歴を確認）。
   - **対策**: [scripts/open-via-ipc.js](file:///mnt/SSD4TB/projects/ahme/scripts/open-via-ipc.js) および [main.js](file:///mnt/SSD4TB/projects/ahme/main.js) の UNIX ドメインソケット IPC（`$XDG_RUNTIME_DIR/ahme-ipc-<uid>.sock`, mode `0600`）を導入。[start-ahme.sh](file:///mnt/SSD4TB/projects/ahme/start-ahme.sh) が既起動 AHME へ約 20ms でファイルパスを直接転送し、**2つ目の Electron プロセスを一切起動しない構成**へ刷新しました。
2. **原因②：Electron 異常終了時の `next-server` `EPIPE` ハング（CPU 80%張り付き → Monaco `Loading...` 固まり）**
   - Electron から `stdio: ['ignore', 'pipe', 'pipe']` で `next-server` を起動していたため、Electron が異常終了すると `next-server` が壊れたパイプと Chromium の `Local Storage/leveldb/LOCK` FD を抱えたまま残留し、API ログ出力時の `EPIPE` でハングして `/monaco/vs/loader.js` を返せなくなっていました。
   - **対策**: [scripts/next-server-runner.js](file:///mnt/SSD4TB/projects/ahme/scripts/next-server-runner.js) を新設し、`app.whenReady()` より前（Chromium のキャッシュ・LevelDB を開く前）にログファイル直書き（非パイプ）で起動。親 Electron PID を 1 秒間隔で監視し、**`SIGKILL` / `SIGTRAP` 等の異常終了時でも 1〜2 秒以内に `next-server` が自動停止する** ことを実機テストで確認済みです。

---

## ご利用開始にあたって（重要）

修正前から起動している **旧 AHME プロセス（および旧 `concurrently` 配下の `next-server`）がバックグラウンドで動いている状態** です。以下の手順で一度クリーン再起動していただくと、今回の全修正が有効になります：

1. 現在開いている AHME ウィンドウを閉じる。
2. 旧 `next-server`（ポート `3002`）がまだ残っている場合は、一度だけ停止する：
   ```bash
   pkill -f "next start -p 3002" || true
   ```
3. Dolphin から `.txt` または `.md` ファイルをダブルクリックして、即座に起動し・連続で別ファイルを開いても OS エラーが出ずにタブ追加されることをご確認ください。
