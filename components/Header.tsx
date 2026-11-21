"use client";

import React, { useState, useRef, useEffect } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
// ★ EditorContext から useEditorContext をインポート
import { useEditorContext } from "./EditorContext";
import type { TranslationDirection } from "@/lib/translator";
import {
  VIDEO_PROMPT_STYLES,
  type VideoPromptStyle,
} from "@/lib/videoPromptGenerator";

interface HeaderProps {
  onOpenFile: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onExportPdf?: () => void;
  onSearch: () => void;
  onReplace: () => void;
  onTranslate?: (direction: TranslationDirection) => void;
  isTranslating?: boolean;
  onGenerateVideoPrompt?: (style: VideoPromptStyle) => void;
  isGeneratingVideoPrompt?: boolean;
  onSettings: () => void;
  fontSize: number;
  onFontSizeChange: (size: number) => void;
  aiEnabled: boolean;
  onToggleAi: () => void;
}

/** アイコン＋テキスト形式メニューバー */
export default function Header({
  onOpenFile,
  onSave,
  onSaveAs,
  onExportPdf,
  onSearch,
  onReplace,
  onTranslate,
  isTranslating = false,
  onGenerateVideoPrompt,
  isGeneratingVideoPrompt = false,
  onSettings,
  fontSize,
  onFontSizeChange,
  aiEnabled,
  onToggleAi,
}: HeaderProps) {
  
  // ★ コンテキストを取得
  const editorContext = useEditorContext();
  const [translateMenuOpen, setTranslateMenuOpen] = useState(false);
  const translateMenuRef = useRef<HTMLDivElement>(null);
  const [videoMenuOpen, setVideoMenuOpen] = useState(false);
  const videoMenuRef = useRef<HTMLDivElement>(null);

  const isAiJobRunning = isTranslating || isGeneratingVideoPrompt;

  useEffect(() => {
    if (!translateMenuOpen && !videoMenuOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        translateMenuOpen &&
        translateMenuRef.current &&
        !translateMenuRef.current.contains(target)
      ) {
        setTranslateMenuOpen(false);
      }
      if (
        videoMenuOpen &&
        videoMenuRef.current &&
        !videoMenuRef.current.contains(target)
      ) {
        setVideoMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setTranslateMenuOpen(false);
        setVideoMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [translateMenuOpen, videoMenuOpen]);

  const handleSelectTranslate = (direction: TranslationDirection) => {
    setTranslateMenuOpen(false);
    if (onTranslate && !isAiJobRunning) {
      onTranslate(direction);
    }
  };

  const handleSelectVideoStyle = (style: VideoPromptStyle) => {
    setVideoMenuOpen(false);
    if (onGenerateVideoPrompt && !isAiJobRunning) {
      onGenerateVideoPrompt(style);
    }
  };

  // --- Undo / Redo 実行関数 ---
  const handleUndo = () => {
    // ★ getEditor() メソッドを使ってエディタ本体を取得する！
    const editor = editorContext.getEditor();
    if (editor) {
      editor.trigger('source', 'undo', null);
      editor.focus();
    }
  };

  const handleRedo = () => {
    // ★ 同様に getEditor() メソッドを使用
    const editor = editorContext.getEditor();
    if (editor) {
      editor.trigger('source', 'redo', null);
      editor.focus();
    }
  };

  return (
    <header className="flex items-center justify-between px-4 py-2 bg-ahme-header border-b border-ahme-border">
      {/* 左: ファイル操作アイコン＋ラベル */}
      <div className="flex items-center gap-1">
        <MenuButton icon="📂" label="開く" onClick={onOpenFile} />
        <MenuButton icon="💾" label="保存" onClick={onSave} />
        <MenuButton icon="📝" label="別名保存" onClick={onSaveAs} />
        {onExportPdf && (
          <MenuButton icon="📄" label="PDF出力" onClick={onExportPdf} />
        )}
        <div className="w-px h-6 bg-ahme-divider mx-1" />
        
        {/* ★ 追加: 検索の左側に 元に戻す / やり直し ボタンを配置 */}
        <MenuButton icon="↩️" label="元に戻す" onClick={handleUndo} />
        <MenuButton icon="↪️" label="やり直し" onClick={handleRedo} />
        <div className="w-px h-6 bg-ahme-divider mx-1" />

        <MenuButton icon="🔍" label="検索" onClick={onSearch} />
        <MenuButton icon="🔄" label="置換" onClick={onReplace} />
        {(onTranslate || onGenerateVideoPrompt) && (
          <div className="w-px h-6 bg-ahme-divider mx-1" />
        )}
        {onTranslate && (
          <div className="relative" ref={translateMenuRef}>
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (!isAiJobRunning) {
                  setVideoMenuOpen(false);
                  setTranslateMenuOpen((prev) => !prev);
                }
              }}
              disabled={isAiJobRunning}
              className={`flex items-center gap-1 px-2 py-1 rounded transition-colors text-sm ${
                isTranslating
                  ? "bg-ahme-primary-muted text-ahme-primary-text cursor-wait"
                  : isAiJobRunning
                    ? "opacity-50 cursor-not-allowed"
                    : translateMenuOpen
                      ? "bg-ahme-surface-hover text-white"
                      : "hover:bg-ahme-surface-hover"
              }`}
              title={
                isTranslating
                  ? "翻訳を実行中です"
                  : isAiJobRunning
                    ? "他のAI処理を実行中です"
                    : "ローカルOllamaでドキュメントを翻訳（新規タブ出力）"
              }
              aria-haspopup="menu"
              aria-expanded={translateMenuOpen}
            >
              {isTranslating ? (
                <Loader2 size={15} className="animate-spin text-ahme-primary-text" />
              ) : (
                <span className="text-base">🌐</span>
              )}
              <span className="text-sm text-ahme-text-primary">
                {isTranslating ? "翻訳中" : "翻訳"}
              </span>
              {!isTranslating && (
                <ChevronDown
                  size={13}
                  className={`text-ahme-text-muted transition-transform ${
                    translateMenuOpen ? "rotate-180" : ""
                  }`}
                />
              )}
            </button>

            {translateMenuOpen && !isAiJobRunning && (
              <div
                role="menu"
                className="absolute left-0 top-full mt-1 w-64 bg-ahme-surface border border-ahme-surface-border rounded-lg shadow-2xl py-1.5 z-50"
              >
                <button
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelectTranslate("ja-to-en")}
                  className="w-full px-3 py-2 text-left hover:bg-ahme-surface-hover transition-colors flex flex-col gap-0.5"
                >
                  <span className="text-sm font-medium text-ahme-text-primary flex items-center gap-2">
                    <span>🇯🇵 → 🇺🇸</span>
                    <span>日本語 → 英語（英訳）</span>
                  </span>
                  <span className="text-[11px] text-ahme-text-muted pl-6">
                    新規タブ [EN] に翻訳結果を出力
                  </span>
                </button>
                <button
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelectTranslate("en-to-ja")}
                  className="w-full px-3 py-2 text-left hover:bg-ahme-surface-hover transition-colors flex flex-col gap-0.5"
                >
                  <span className="text-sm font-medium text-ahme-text-primary flex items-center gap-2">
                    <span>🇺🇸 → 🇯🇵</span>
                    <span>英語 → 日本語（和訳）</span>
                  </span>
                  <span className="text-[11px] text-ahme-text-muted pl-6">
                    新規タブ [JA] に翻訳結果を出力
                  </span>
                </button>
                <div className="border-t border-ahme-surface-border mt-1.5 pt-1.5 px-3 text-[11px] text-ahme-text-faint">
                  選択範囲あり→選択部 / なし→全文（元タブ保護）
                </div>
              </div>
            )}
          </div>
        )}
        {onGenerateVideoPrompt && (
          <div className="relative" ref={videoMenuRef}>
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (!isAiJobRunning) {
                  setTranslateMenuOpen(false);
                  setVideoMenuOpen((prev) => !prev);
                }
              }}
              disabled={isAiJobRunning}
              className={`flex items-center gap-1 px-2 py-1 rounded transition-colors text-sm ${
                isGeneratingVideoPrompt
                  ? "bg-ahme-primary-muted text-ahme-primary-text cursor-wait"
                  : isAiJobRunning
                    ? "opacity-50 cursor-not-allowed"
                    : videoMenuOpen
                      ? "bg-ahme-surface-hover text-white"
                      : "hover:bg-ahme-surface-hover"
              }`}
              title={
                isGeneratingVideoPrompt
                  ? "動画プロンプトを生成中です"
                  : isAiJobRunning
                    ? "他のAI処理を実行中です"
                    : "Minimax / Hailuo AI H3 向け動画プロンプトをローカルOllamaで生成"
              }
              aria-haspopup="menu"
              aria-expanded={videoMenuOpen}
            >
              {isGeneratingVideoPrompt ? (
                <Loader2 size={15} className="animate-spin text-ahme-primary-text" />
              ) : (
                <span className="text-base">🎬</span>
              )}
              <span className="text-sm text-ahme-text-primary">
                {isGeneratingVideoPrompt ? "動画生成中" : "動画プロンプト"}
              </span>
              {!isGeneratingVideoPrompt && (
                <ChevronDown
                  size={13}
                  className={`text-ahme-text-muted transition-transform ${
                    videoMenuOpen ? "rotate-180" : ""
                  }`}
                />
              )}
            </button>

            {videoMenuOpen && !isAiJobRunning && (
              <div
                role="menu"
                className="absolute left-0 top-full mt-1 w-80 bg-ahme-surface border border-ahme-surface-border rounded-lg shadow-2xl py-1.5 z-50"
              >
                {(["cinematic", "concept-viz"] as VideoPromptStyle[]).map(
                  (styleKey) => {
                    const meta = VIDEO_PROMPT_STYLES[styleKey];
                    return (
                      <button
                        key={styleKey}
                        role="menuitem"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => handleSelectVideoStyle(styleKey)}
                        className="w-full px-3 py-2 text-left hover:bg-ahme-surface-hover transition-colors flex flex-col gap-0.5"
                      >
                        <span className="text-sm font-medium text-ahme-text-primary flex items-center gap-2">
                          <span>{meta.icon}</span>
                          <span>{meta.label}</span>
                        </span>
                        <span className="text-[11px] text-ahme-text-muted pl-6 leading-snug">
                          {meta.description}
                        </span>
                      </button>
                    );
                  }
                )}
                <div className="border-t border-ahme-surface-border mt-1.5 pt-1.5 px-3 text-[11px] text-ahme-text-faint">
                  選択範囲あり→選択部 / なし→全文（新規タブ [Minimax] 出力）
                </div>
              </div>
            )}
          </div>
        )}
        <div className="w-px h-6 bg-ahme-divider mx-1" />
        <MenuButton icon="⚙️" label="設定" onClick={onSettings} />
        <div className="w-px h-6 bg-ahme-divider mx-1" />
        <div className="flex items-center gap-0.5 text-sm">
          <button
            onClick={() => onFontSizeChange(Math.max(10, fontSize - 1))}
            className="px-1.5 py-1 rounded hover:bg-ahme-primary-muted transition-colors text-ahme-text-secondary hover:text-white font-bold text-base leading-none"
            title="文字を小さく"
          >
            −
          </button>
          <span className="text-sm font-bold text-ahme-text-primary w-8 text-center select-none tabular-nums">{fontSize}</span>
          <button
            onClick={() => onFontSizeChange(Math.min(32, fontSize + 1))}
            className="px-1.5 py-1 rounded hover:bg-ahme-primary-muted transition-colors text-ahme-text-secondary hover:text-white font-bold text-base leading-none"
            title="文字を大きく"
          >
            ＋
          </button>
        </div>
      </div>

      {/* 右: AI連携トグル */}
      <div className="flex items-center gap-2">
        <span className="text-sm text-ahme-text-secondary">AI連携</span>
        <button
          onClick={onToggleAi}
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${aiEnabled ? "bg-ahme-toggle-on" : "bg-ahme-toggle-off"
            }`}
          title={aiEnabled ? "AI連携 ON" : "AI連携 OFF"}
        >
          <span
            className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${aiEnabled ? "translate-x-5" : "translate-x-0.5"
              }`}
          />
        </button>
        <span className="text-sm w-6 text-center text-ahme-text-secondary">
          {aiEnabled ? "ON" : "OFF"}
        </span>
      </div>
    </header>
  );
}

/** アイコン＋ラベル付きメニューボタン */
function MenuButton({
  icon,
  label,
  onClick,
}: {
  icon: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-1 px-2 py-1 rounded hover:bg-ahme-surface-hover transition-colors text-sm"
      title={label}
    >
      <span className="text-base">{icon}</span>
      <span className="text-sm text-ahme-text-primary">{label}</span>
    </button>
  );
}