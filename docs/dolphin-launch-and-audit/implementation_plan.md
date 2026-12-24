# AHME 総合監査レポート ＆ 修正設計プラン

## 1. 最重要課題：Dolphin からファイルを開いた際の起動遅延・OSエラー通知の原因特定

実機プロセス・起動ログ（`/tmp/ahme-boot.log`）・デスクトップエントリ（`~/.local/share/applications/ahme.desktop`）・起動スクリプト（`start-ahme.sh`）・Electron メインプロセス（`main.js`）を突き合わせて調査した結果、以下の **複数の欠陥が連鎖** して本事象を引き起こしていることを特定しました。

### 根本原因のメカニズム（再現フロー）

1. **ゾンビサーバー化（`concurrently` に `--kill-others` がない）**
   - [package.json](file:///mnt/SSD4TB/projects/ahme/package.json#L14) の `start:all` は `concurrently "npm run start" "wait-on http://localhost:3002 && npm run electron"` となっています。
   - AHME のウィンドウを閉じて Electron が終了しても、`next start -p 3002`（`next-server`）が終了されず、バックグラウンドで **ポート 3002 を占有し続けるゾンビプロセス** として残留します。
2. **2重起動・ファイル開く操作での `EADDRINUSE` → 終了コード 1 → KDE/Dolphin の OS エラー通知**
   - [start-ahme.sh](file:///mnt/SSD4TB/projects/ahme/start-ahme.sh#L17) は、AHME が既に起動中（またはゾンビ `next-server` が残存中）であっても毎回 `npm run start:all` を実行します。
   - その結果、`[0] next start -p 3002` が `Error: listen EADDRINUSE: address already in use :::3002` で **終了コード 1** で即座にクラッシュします（`/tmp/ahme-boot.log` で実ログを確認済み）。
   - 一方で `[1] wait-on http://localhost:3002 && npm run electron` は成功（終了コード 0）し、2つ目の Electron インスタンスが `requestSingleInstanceLock` 経由で既存インスタンスにファイルパスを渡して終了します。
   - しかし `concurrently` は子プロセス `[0]` がコード 1 で落ちているため **全体の終了コード 1 を返します**。これを受けた KDE Plasma / Dolphin（KIO）が **OS エラー通知を表示し、その直後に既存 Electron がファイルを開く** という現象が発生します。
3. **初回起動時の極端な遅延（無反応に見える原因）**
   - Dolphin から開くたびに `bash` → `eval "$(fnm env --shell bash)"` → `npm` → `concurrently` → `npm` → `next start` / `wait-on` → `npm` → `electron` → Next.js HTTP 読込 → **CDN（`cdn.jsdelivr.net`）からの Monaco ロード** → React マウント、と 7 層以上のプロセス起動と外部通信が発生します。
   - `ahme.desktop` に `StartupNotify=false` の指定がなく、起動完了まで OS 側で待機状態・タイムアウトが起きやすい状態です。
4. **`main.js` の `second-instance` と `ui-ready` の競合（ファイル取りこぼし）**
   - [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L1232-L1297) では、`pendingOpenData` が単一変数であり、`second-instance` 発火時に「まだ `createWindow()` 完了前（`wins.length === 0`）」または「レンダラーから `ui-ready` が届く前」の場合、`win.webContents.send('open-external-file', data)` が破棄されてファイルが開きません。
   - また `BrowserWindow.getAllWindows()[0]` を参照しており、非表示の PDF 出力用ウィンドウ（`printWin`）と取り違えるリスクがあります。
   - さらに Linux（KDE / Wayland / X11）では `win.focus()` だけでは背面ウィンドウが前面に上がらないケースがあり、`win.show()` / `win.moveTop()` 等が不足しています。
5. **デスクトップ統合・引数処理の不備**
   - `ahme.desktop` の `MimeType=` が `text/plain;` のみで `text/markdown;text/x-markdown;` が未登録です（現在 `text/markdown` のデフォルトは `org.kde.kate.desktop`）。
   - `ahme.desktop` は `%F`（複数ファイル）を渡しますが、[start-ahme.sh](file:///mnt/SSD4TB/projects/ahme/start-ahme.sh#L13) は `AHME_OPEN_FILE="$1"` で先頭 1 ファイルしか受け取っていません。
   - [start-ahme.sh](file:///mnt/SSD4TB/projects/ahme/start-ahme.sh#L4) の `exec > /tmp/ahme-boot.log 2>&1` が起動のたびに既存稼働中インスタンスのログファイルを切り詰めています。

### 抜本的なアーキテクチャ改善案（Phase 1）

**「Electron メインプロセスが Next.js サーバーのライフサイクルを直接管理する」方式へ移行します。**

```text
[Dolphin / OS]
  └─> start-ahme.sh "%F" (fnm の default/bin を直接 PATH に追加、npm/concurrently/wait-on を完全排除)
        └─> electron /mnt/SSD4TB/projects/ahme --no-sandbox -- "$@"
              ├─ 既存インスタンスあり (!gotTheLock):
              │    additionalData (複数ファイル配列) を 1st インスタンスへ送信 → 即座に app.exit(0)
              │    ★ ポート衝突ゼロ / 終了コード 0 / 200ms 未満で即オープン / OSエラー完全消滅
              │
              └─ 初回起動 (gotTheLock):
                   1. ポート疎通確認（外部 dev サーバー利用時はそのまま接続）
                   2. 未起動なら main.js が child_process.spawn で next start を直接起動＆ヘルスチェック待機
                   3. スプラッシュまたは即座に BrowserWindow を表示し、準備完了後にロード
                   4. pendingOpenFiles キュー + isRendererReady フラグで全ファイル取りこぼしゼロ
                   5. app.on('will-quit') / SIGTERM / SIGINT で子プロセス next-server を確実に終了（ゾンビ根絶）
```

- **`ahme.desktop` の改善**:
  - `StartupNotify=false` と `StartupWMClass=ahme` を追加。
  - `MimeType=text/plain;text/markdown;text/x-markdown;application/json;text/javascript;text/html;text/css;text/csv;application/xml;text/x-python;application/x-yaml;` 等を追加し、`update-desktop-database` で反映。
- **`main.js` の堅牢化**:
  - `mainWindow` を明示的な参照で保持（`printWin` との混同防止）。
  - `file://` URI デコード、相対パス解決、複数ファイル同時オープン対応。
  - `second-instance` で `isRendererReady` が `false` または `mainWindow` 生成前なら `pendingOpenFiles` キューに積み、`ui-ready` 受信時にまとめて送信。
  - ウィンドウ前面化強化（`if (win.isMinimized()) win.restore(); win.show(); win.moveTop(); win.focus();`）。
  - `win.loadURL` 失敗時のリトライ処理とエラーフォールバック。
  - `NODE_ENV=production` で存在しない `out/index.html` を読もうとするバグ（[main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L50-L53)）を修正し、常にローカル Next.js サーバー URL を使用。

---

## 2. 総合監査で発見された潜在的バグ・不具合一覧

全ソースコードの精査および TypeScript / ESLint チェックにより、以下の問題を特定しました。

### 🔴 優先度：高（データ破損・機能不全・深刻な UX 障害）

| # | 対象ファイル | 問題の内容と影響 | 修正案 |
|---|---|---|---|
| **H-1** | [AiPanel.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiPanel.tsx#L461-L485), [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L1195-L1203) | **ストリーミング中の毎トークン・ディスク上書き連打 ＆ 履歴破損リスク**: 1トークン届くたびに `useEffect([messages, currentChatId, currentFilePath])` が発火し、`chat_history.json` 全履歴を並列 `fs.writeFile` で数百〜数千回上書きしている。書き込み競合で JSON が破損すると履歴が全消失する。またエディタのタブを切り替えただけで過去チャットの `relatedFilePath` と `updatedAt` が別ファイルに書き換わる。 | ストリーミング完了時・ユーザー送信時・削除時・タイトル更新時のみ保存（またはデバウンス）に変更。`relatedFilePath` はチャット作成時/送信時のみ紐付け。`main.js` 側で書き込み直列化＋一時ファイル経由のアトミック書き込み（`writeFile` → `rename`）を実装。 |
| **H-2** | [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L301-L312), [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L1129-L1192) | **AI トグル切替でエディタの Undo 履歴・チャット画面が消失 ＆ パネル比率保存が機能していない**: `PanelGroup` に `key={aiEnabled ? "ai-on" : "ai-off"}` があるため、AI パネルを開閉するたびに `MemoEditor` と `AiPanel` が丸ごと破棄・再マウントされる。さらに `defaultLayout={undefined}` がハードコードされ `layout` 状態が未使用のため、分割比率の復元が完全に壊れている。 | `PanelGroup` の `key` を廃止し、エディタ側ツリーを維持。`aiEnabled` が true の 2 ペイン状態のレイアウトのみ保存・復元し、`AiPanel` の状態も保持する設計に変更。 |
| **H-3** | [AiPanel.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiPanel.tsx#L903), [AiAssistantDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiAssistantDialog.tsx#L284-L300) | **UTF-8 マルチバイト文字化け ＆ NDJSON 行分断バグ**: `decoder.decode(value)` に `{ stream: true }` がなく、日本語文字が TCP チャンク境界で分割されると `` に文字化けする。さらにモデルダウンロードの NDJSON パースに行バッファがなく、チャンク分断で進捗・完了 JSON を取りこぼす。 | 両箇所に `{ stream: true }` + ループ後の `decoder.decode()` フラッシュを追加。`AiAssistantDialog` に行バッファを実装。 |
| **H-4** | [route.ts (chat)](file:///mnt/SSD4TB/projects/ahme/app/api/chat/route.ts#L14-L169) | **チャット API のエラー時二次例外 ＆ キャンセル未伝播 ＆ 入力検証不足**: `catch` で `streamController.error(error)` を呼んだ後に `finally` で `streamController.close()` を呼んでおり二次例外が発生する。またクライアント側の Abort（翻訳・動画プロンプト・チャット中断）が `req.signal` 経由で Ollama へ伝播せず、裏で GPU 推論が走り続けて次リクエストが詰まる。`messages` 非配列時のクラッシュもある。 | `req.signal` とタイムアウトを `AbortSignal.any` 等で連結して Ollama へ伝播。`finally` の二重 close 防止、`decoder.decode()` フラッシュ、`messages` 配列バリデーション、OpenWebUI 接続時のペイロード分離を実装。 |
| **H-5** | [route.ts (pull-model)](file:///mnt/SSD4TB/projects/ahme/app/api/pull-model/route.ts#L3-L47) | **環境変数名の不一致（`NEXT_PUBLIC_OLLAMA_HOST` vs `OLLAMA_API_URL`）＆ キャンセル未伝播**: 他 API と参照する環境変数が異なり、`.env.local` の `OLLAMA_API_URL` が反映されない。また `runtime = "nodejs"` 未指定、Abort 伝播なし、エラー時二重 close バグがある。 | `process.env.OLLAMA_API_URL \|\| process.env.NEXT_PUBLIC_OLLAMA_HOST \|\| "http://localhost:11434"` に統一し、`runtime = "nodejs"`・`request.signal` 伝播・ストリーム終了制御を修正。 |
| **H-6** | [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L346-L351), [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L426-L503), [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L923-L947) | **タブ・ファイル操作の複数バグ**: (1) `handleAddTab`（`+` / `Ctrl+N`）で新規タブを作ってもアクティブにならない。(2) `handleOpenFile` に重複オープン防止がなく、同一ファイルを複数タブで開いて上書き事故が起きる。(3) Dolphin から既開ファイルを再オープンした際、未変更タブでもディスク上の最新内容に更新されない。(4) `handleSaveAs` が既存ファイル名ではなく本文1行目＋`.txt` を使い、本文に `/` が含まれるとパスが壊れる。(5) 読込/保存失敗時に UI 通知がなく無言失敗する。 | `handleAddTab` で即アクティブ化。ファイルパス正規化による重複検知＆未変更タブのリロード対応。`handleSaveAs` のデフォルト名を既存ファイル名優先＋ファイル名禁止文字サニタイズ。全ファイル操作エラーを `showNotice` で通知。 |
| **H-7** | [Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx#L256-L263) | **右クリック貼り付け時のカーソル位置計算バグ**: 選択範囲を置換して貼り付ける際、`selection.startLineNumber/startColumn` ではなく `selection.endLineNumber/endColumn` を基準に計算しているため、複数行選択置換時にカーソルが関係ない後方へ飛ぶ。 | `selection.startLineNumber` / `selection.startColumn` 基準に修正。 |
| **H-8** | [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L93-L94), [Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx#L140-L152) | **`Ctrl+Z` / `Ctrl+Y` が AI チャット入力欄や検索欄で誤爆**: メニューのグローバルショートカットが強制的に `menu:undo` / `menu:redo` をエディタへ送り `editor.focus()` するため、AI チャット入力中に `Ctrl+Z` を押すとエディタ本文が巻き戻りフォーカスが奪われる。 | レンダラー側で `document.activeElement` がエディタ外の `<textarea>` / `<input>` かを判定し、そちらがフォーカス中ならネイティブの Undo/Redo を実行するよう分岐。 |
| **H-9** | [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L265-L275), [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L1103-L1166) | **PDF 出力の URL サイズ上限クラッシュ・`_snake_case_` 誤変換・XSS リスク**: (1) `data:text/html;...` 形式は Chromium の約 2MB 制限を超えると長文ドキュメントで失敗する。(2) `_([^_]+)_` 正規表現が `integrated_multimodal_description` 等のスネークケース変数名をイタリックに破壊する。(3) リンク/画像 URL のプロトコル検証がない。(4) `fsSync.writeFileSync` がメインプロセスをブロックする。 | 一時 HTML ファイルを `os.tmpdir()` に書き出して `printWin.loadFile()` 読み込み＋`finally` で削除。強調/斜体の正規表現に単語境界を導入。`http:`/`https:`/`mailto:`/`#` のみ許可（画像は安全スキームのみ）。`await fs.writeFile` 化。数式がない文書では KaTeX 待機をスキップし高速化。 |

---

### 🟡 優先度：中（潜在不具合・安定性・オフライン対応・セキュリティ）

| # | 対象ファイル | 問題の内容と影響 | 修正案 |
|---|---|---|---|
| **M-1** | [Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx#L285-L377) | **AI 補完（`Ctrl+M`）のタブ切替競合・モデル未同期・スクロール 0 復帰漏れ**: (1) 生成中に別タブへ切り替えると破棄済みエディタへアクセスする恐れ。(2) AI パネルで選択中のモデルと同期せず、起動時1回きりの取得＋`gemma3:12b` ハードコード。(3) `scrollTopRef.current > 0` の条件により、先頭（0）へ戻しても保存されず次回また元位置へジャンプする。 | `isDisposed` チェック＋選択モデル共有（props/ref）。スクロール保存条件から `> 0` 制限を撤廃し `onScrollSave` を ref 経由で安全呼び出し。 |
| **M-2** | [EditorContext.tsx](file:///mnt/SSD4TB/projects/ahme/components/EditorContext.tsx#L262-L279) | **「❌ 破棄」ボタンによる他テキスト誤削除リスク**: 挿入後にユーザーが行を追加/削除してから「破棄」を押すと、古い固定行番号（`insertedRangeRef`）で無関係な文章を削除してしまう。また選択範囲置換前の元テキストも復元されない。 | `decorationCollectionRef.current.getRange(0)` で Monaco が自動追従した現在レンジを取得し、かつ置換前の元テキストを保持して完全復元する。 |
| **M-3** | [AiPanel.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiPanel.tsx#L487-L596), [AiPanel.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiPanel.tsx#L249-L341) | **AI パネルの細かい不具合群**: (1) モデル更新（⟳）を押すとユーザー選択モデルが `gemma3:12b` に強制リセットされる。(2) `generateTitleBackground` が `currentChatId` をクロージャ参照しており切替時に誤ったチャットへタイトル付与する恐れ。(3) アンマウント時に進行中リクエストを abort していない。(4) 「エディタに挿入」ボタンや右クリックメニューが画面端で見切れる。 | 選択中モデルが存在すれば維持。`targetChatId` 引数渡し。unmount cleanup で abort。ポップアップ座標を `window.innerWidth/innerHeight` 内にクランプ。 |
| **M-4** | [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L19-L47), [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L128-L157) | **ウィンドウ状態保存の過剰 I/O・画面外座標・ダイアログ非モーダル**: (1) `resize`/`move` 毎フレーム非同期書込で `window-state.json` 破損リスク。(2) 最小化/最大化時の座標保存、外部モニタ切断後の画面外復元。(3) `showOpenDialog`/`showSaveDialog` に親ウィンドウ指定がなく背面に隠れる場合がある。(4) 未保存変更があるままウィンドウを閉じても確認が出ない。 | 300ms デバウンス＋`isMinimized()`/`isMaximized()` ガード＋`screen.getAllDisplays()` 範囲チェック＋アトミック書込。ダイアログへ `parentWin` 指定。ウィンドウ終了前に未保存タブ確認（または明確なセッション自動復元保証）。 |
| **M-5** | [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L82-L100), [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L324-L343) | **5秒毎の無条件 `localStorage` 全文シリアライズ ＆ 5MB 上限問題**: 変更がなくても5秒ごとに全タブ全文を `JSON.stringify` し同期書込。大容量ファイルを開くと `QuotaExceededError` で設定・セッション全体が保存失敗する。 | Dirty フラグによる変更時のみ保存＋デバウンス。将来的な安全策として大容量未変更ファイルは本文を保存せず `filePath` から再読込（または保存容量チェック＆フォールバック）。 |
| **M-6** | [Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx), [layout.tsx](file:///mnt/SSD4TB/projects/ahme/app/layout.tsx#L26-L33) | **Monaco Editor の CDN 依存（完全オフラインで起動不能）**: `monaco-editor` が既にインストール済みにもかかわらず `@monaco-editor/react` が `cdn.jsdelivr.net` からロードしているため、オフライン環境でエディタが永久に `Loading...` になる。また `<html lang="en">` になっている。 | `monaco-editor` をローカルから供給（または `loader.config` でローカル `public/monaco` / バンドルを使用）し完全オフライン化＋起動高速化。`<html lang="ja">` に修正。 |
| **M-7** | [preload.js](file:///mnt/SSD4TB/projects/ahme/preload.js#L16-L21), [main.js](file:///mnt/SSD4TB/projects/ahme/main.js#L199-L216) | **IPC セキュリティ ＆ `removeListener` 不動作バグ**: `preload.js` の `on` がチャンネル無制限で、`removeListener` はラッパー関数の違いにより機能していない。`main.js` の `fs:readFile`/`fs:writeFile` に引数型チェックがない。 | 許可チャンネルのホワイトリスト定義、壊れた `removeListener` の修正/廃止、IPC 引数バリデーション追加。 |
| **M-8** | [SettingsDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/SettingsDialog.tsx#L47-L132), [SaveConfirmDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/SaveConfirmDialog.tsx#L28-L40), [globals.css](file:///mnt/SSD4TB/projects/ahme/app/globals.css#L8-L9) | **ダイアログ・テーマの細かな不備**: (1) `SettingsDialog` で `fontSize`/`tabSize` の範囲外・`NaN` 値が保存可能、Escape で閉じられない、`setState` in effect エラー。(2) `SaveConfirmDialog` が `Ctrl+S` 等の修飾キー付き入力でも発火。(3) `globals.css` の `.theme-AHME` と `page.tsx` の `theme-violet` のクラス名不一致。 | 数値クランプ＋Escape/背景クリック閉じ＋props 連動設計に修正。修飾キーチェック追加。`.theme-violet, .theme-AHME` を整合。 |
| **M-9** | [page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx#L632-L698) | **翻訳・動画プロンプトの細かな改善**: 翻訳で上位モデルへ自動フォールバックしても進捗バーと完了通知が初期モデル名のまま。また毎トークンで React state と Monaco 全文同期が走るため長文時に負荷が高い。 | 実際に使用されたモデル名を `usedModel` で反映。ストリーミング更新を `requestAnimationFrame` 等でスロットリング。 |

---

### 🟢 優先度：低（コード品質・保守性・Lint）

| # | 対象ファイル | 問題の内容 | 修正案 |
|---|---|---|---|
| **L-1** | [eslint.config.mjs](file:///mnt/SSD4TB/projects/ahme/eslint.config.mjs) および全体 | `npm run lint` が **76 エラー / 20 警告** で失敗する状態（`src-tauri.bak/**` や `dist/**` が除外されていない、`main.js`/`preload.js` の CommonJS `require` エラー、React 19 コンパイラ警告、未使用変数、`any` 多用）。 | `eslint.config.mjs` で `dist/**`, `src-tauri.bak/**` を除外し、`*.js` の CJS ルールを適切に設定。合わせて React Hooks 警告・`prefer-const`・未使用インポート・主要な型定義を解消し `npm run lint` をクリーン化。 |
| **L-2** | [route.ts (parse)](file:///mnt/SSD4TB/projects/ahme/app/api/parse/route.ts#L12) | `export const runtime = "nodejs";` が未明示。 | 明示的に追加。 |

---

## 3. 段階的実装プラン（フェーズ構成）

安全かつ検証しやすいよう、以下の 4 フェーズで段階的に実施する計画を提案します。

### Phase 1: Dolphin 起動・OS 統合・プロセス管理の抜本修正【最優先】
- [start-ahme.sh](file:///mnt/SSD4TB/projects/ahme/start-ahme.sh) の刷新（`fnm` 直接 PATH 解決、`concurrently`/`wait-on`/`npm` 排除、複数ファイル引数 `"$@"` 引き渡し、ログ追記＆ローテーション）
- [main.js](file:///mnt/SSD4TB/projects/ahme/main.js) に Next.js サーバーのライフサイクル管理（起動・ヘルスチェック・終了時確実 kill）を組み込み
- [main.js](file:///mnt/SSD4TB/projects/ahme/main.js) の `requestSingleInstanceLock` 即時実行、`mainWindow` 明示管理、`pendingOpenFiles` キュー＋`isRendererReady` による競合解消、ウィンドウ前面化強化、`file://` URI・複数ファイル対応、`NODE_ENV=production` バグ修正
- [package.json](file:///mnt/SSD4TB/projects/ahme/package.json) のスクリプト整理（`dev:all` に `--kill-others` 付与等）
- `~/.local/share/applications/ahme.desktop` の更新（`StartupNotify=false`, `StartupWMClass=ahme`, `text/markdown;text/x-markdown;` 追加）と `update-desktop-database` 実行

### Phase 2: 重大バグ・データ破損リスク・UX 障害の修正
- [AiPanel.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiPanel.tsx) & [main.js](file:///mnt/SSD4TB/projects/ahme/main.js): 履歴の毎トークン書込廃止＋アトミック保存、`relatedFilePath` 誤上書修正、UTF-8 ストリームデコード修正、モデル更新時リセット修正、タイトル生成 `targetChatId` 固定、アンマウント時 abort、ポップアップ画面端クランプ
- [AiAssistantDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/AiAssistantDialog.tsx): NDJSON 行バッファ＋UTF-8 ストリームデコード修正
- [app/api/chat/route.ts](file:///mnt/SSD4TB/projects/ahme/app/api/chat/route.ts) & [app/api/pull-model/route.ts](file:///mnt/SSD4TB/projects/ahme/app/api/pull-model/route.ts): `req.signal` キャンセル伝播、ストリーム二重 close 防止、環境変数 `OLLAMA_API_URL` 統一、入力バリデーション
- [app/page.tsx](file:///mnt/SSD4TB/projects/ahme/app/page.tsx): AI トグル時の再マウント廃止＆パネル比率の正しい復元、`handleAddTab` アクティブ化、重複オープン防止＆外部変更リロード、`handleSaveAs` ファイル名修正、エラー通知追加、翻訳/動画プロンプトのモデル名同期＆スロットリング
- [components/Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx) & [main.js](file:///mnt/SSD4TB/projects/ahme/main.js): 貼り付けカーソル計算修正、`Ctrl+Z`/`Ctrl+Y` フォーカス判定、スクロール位置 0 保存対応、AI 補完の安全化＆モデル同期

### Phase 3: PDF 出力・オフライン化・ウィンドウ/IPC 堅牢化
- [main.js](file:///mnt/SSD4TB/projects/ahme/main.js): PDF 一時ファイル経由ロード（2MB 制限撤廃）、`_snake_case_` 誤変換修正、URL プロトコル検証、非同期書込、数式なし高速化
- [main.js](file:///mnt/SSD4TB/projects/ahme/main.js) & [preload.js](file:///mnt/SSD4TB/projects/ahme/preload.js): `window-state.json` デバウンス＆画面範囲検証＆アトミック保存、ダイアログ親ウィンドウ指定、IPC チャンネルホワイトリスト＆引数検証
- [components/EditorContext.tsx](file:///mnt/SSD4TB/projects/ahme/components/EditorContext.tsx): 装飾追従レンジによる安全な「破棄」＋元テキスト復元
- [components/SettingsDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/SettingsDialog.tsx) & [components/SaveConfirmDialog.tsx](file:///mnt/SSD4TB/projects/ahme/components/SaveConfirmDialog.tsx) & [app/globals.css](file:///mnt/SSD4TB/projects/ahme/app/globals.css): バリデーション・ショートカット誤爆修正・テーマクラス整合
- [components/Editor.tsx](file:///mnt/SSD4TB/projects/ahme/components/Editor.tsx) & [app/layout.tsx](file:///mnt/SSD4TB/projects/ahme/app/layout.tsx): Monaco Editor のローカル化（完全オフライン対応＆起動高速化）、`lang="ja"` 修正、セッション保存の Dirty 判定＆大容量保護

### Phase 4: Lint / 型安全性クリーンアップ ＆ ビルド・総合検証
- [eslint.config.mjs](file:///mnt/SSD4TB/projects/ahme/eslint.config.mjs) の整備およびエラー/警告の解消
- `npx tsc --noEmit`、`npm run lint`、`npm run build` の全通過確認
- 実環境での起動・Dolphin 連携（初回起動 / 2回目連続オープン / 複数ファイル同時オープン / `.md` オープン / 終了後ゾンビゼロ確認）・全機能回帰テスト

---

## 4. 実装前に確認したい事項（ご判断ポイント）

1. **ポート番号（`3002` vs `3001`）**:
   - 現在の AHME は `3002` を使用しています（同じ環境下に `ahme-generate` が存在するため競合回避の目的と推測されます）。
   - プロジェクト運営ルールでは開発サーバーは `3001` 指定ですが、AHME は現行どおり **`3002` 維持（環境変数 `AHME_PORT` で変更可能）** とするか、**`3001` へ変更** するかご指示ください。
2. **実施範囲**:
   - **Phase 1〜4 すべてを一括実施**してよいか、それとも **Phase 1〜2 を先行実施**して動作確認後に Phase 3〜4 へ進むかご希望をお聞かせください。
3. **`.md` ファイルのデフォルト関連付け**:
   - `ahme.desktop` の `MimeType` に `text/markdown;text/x-markdown;` を追加するだけでなく、`xdg-mime default ahme.desktop text/markdown` で `.md` の既定アプリも Kate から AHME へ変更してよいでしょうか？（あるいは `ahme.desktop` の登録のみに留めるか）
