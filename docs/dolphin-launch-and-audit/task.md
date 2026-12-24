# タスクリスト：AHME Dolphin 起動問題修正 ＆ 総合監査・改善

## 調査・監査
- [x] プロジェクト全体構造・設定ファイル・起動スクリプト・デスクトップエントリの調査
- [x] Dolphin 起動遅延・OSエラー通知の根本原因特定（`/tmp/ahme-boot.log`・稼働プロセス・`main.js`・`start-ahme.sh`・`ahme.desktop` の突き合わせ）
- [x] 全ソースコード（Electron / Next.js UI / API Routes / Lib / CSS）の総合監査
- [x] TypeScript 型チェック・ESLint 静的解析の実施
- [x] 設計プラン（`implementation_plan.md`）および修正案の作成・提示

## Phase 1: Dolphin 起動・OS 統合・プロセス管理の抜本修正
- [x] `main.js` に Next.js サーバーのライフサイクル管理（起動・ヘルスチェック・終了時確実停止、ポート 3002 維持 / `AHME_PORT` 対応）を実装
- [x] `main.js` のシングルインスタンスロック先行化・`pendingOpenFiles` キュー・`isRendererReady`・`mainWindow` 明示管理・前面化強化・複数ファイル/`file://` URI 対応
- [x] `main.js` の `NODE_ENV=production` バグ修正
- [x] `start-ahme.sh` の軽量化・`concurrently`/`wait-on` 排除・複数ファイル対応・ログローテーション
- [x] `package.json` の起動スクリプト整理（`--kill-others`、`prepare-monaco` 等）
- [x] `~/.local/share/applications/ahme.desktop` の更新（`StartupNotify=false`, `StartupWMClass=ahme`, `MimeType` 拡張）と `xdg-mime` による `.md` 既定アプリ切替（`kbuildsycoca6` 更新済み）

## Phase 2: 重大バグ・データ破損リスク・UX 障害の修正
- [x] `AiPanel.tsx` / `main.js`: チャット履歴の毎トークン書込廃止・アトミック保存・`relatedFilePath` 誤上書修正
- [x] `AiPanel.tsx` / `AiAssistantDialog.tsx`: UTF-8 ストリームデコード修正・NDJSON 行バッファ＆ストリームエラー検知実装
- [x] `app/api/chat/route.ts` / `app/api/pull-model/route.ts`: キャンセル伝播・ストリーム二重 close 防止・環境変数統一・バリデーション
- [x] `app/page.tsx`: AI トグル時の再マウント廃止＆パネル比率復元・新規タブアクティブ化・重複オープン防止＆外部変更リロード・別名保存改善・エラー通知・翻訳/動画モデル名同期＆rAFスロットリング
- [x] `components/Editor.tsx` / `main.js`: ペーストカーソル計算修正・`Ctrl+Z`/`Ctrl+Y` フォーカス判定・スクロール 0 保存・AI 補完安全化＆モデル同期

## Phase 3: PDF 出力・オフライン化・ウィンドウ/IPC 堅牢化
- [x] `main.js`: PDF 一時ファイル経由ロード・`_snake_case_` 誤変換修正・URL プロトコル検証・非同期書込・数式なし高速化
- [x] `main.js` / `preload.js`: `window-state.json` デバウンス＆画面範囲検証＆アトミック保存・ダイアログ親ウィンドウ指定・IPC ホワイトリスト＆引数検証
- [x] `components/EditorContext.tsx`: 追従レンジによる安全な破棄＋元テキスト復元
- [x] `components/SettingsDialog.tsx` / `SaveConfirmDialog.tsx` / `app/globals.css`: バリデーション・ショートカット誤爆修正・テーマクラス整合
- [x] `components/Editor.tsx` / `app/layout.tsx`: Monaco ローカルバンドル化（オフライン対応＆高速化）・Google Fonts 依存撤去・`lang="ja"`・セッション保存最適化＆容量超過保護

## Phase 4: Lint / 型安全性 ＆ ビルド・総合検証
- [x] `eslint.config.mjs` 整理および ESLint エラー/警告ゼロ化（76エラー/20警告 → 0エラー/0警告）
- [x] `npx tsc --noEmit` / `npm run lint` / `npm run build` の全通過確認
- [x] スクリプト構文チェック・ローカル Monaco アセット生成・主要不変条件チェック完了
- [x] `walkthrough.md` の作成
