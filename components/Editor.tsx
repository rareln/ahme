"use client";

import React, { useRef, useEffect } from "react";
import Editor, { loader, OnMount } from "@monaco-editor/react";
import type * as MonacoNS from "monaco-editor";
import type { AppSettings } from "./SettingsDialog";
import { useEditorContext } from "./EditorContext";

// オフライン完結＆起動高速化のためローカル配信の Monaco Assets を使用
if (typeof window !== "undefined") {
    loader.config({ paths: { vs: "/monaco/vs" } });
}

type MonacoEditorInstance = MonacoNS.editor.IStandaloneCodeEditor;
type MonacoApi = typeof MonacoNS;

interface EditorProps {
    defaultValue: string;
    language: string;
    settings: AppSettings;
    onChange: (value: string) => void;
    onCursorChange: (line: number, column: number) => void;
    showSearch?: number;
    showReplace?: number;
    initialScrollTop?: number;
    onScrollSave?: (scrollTop: number) => void;
    /** 翻訳ストリーミングなど外部からの追記内容をリアルタイム同期するための値 */
    streamedContent?: string;
    /** 外部同期時に末尾へ自動スクロールするか（ストリーミング時のみ true） */
    autoScrollStream?: boolean;
    /** AI パネルで選択中のモデル名（Ctrl+M AI補完と同期） */
    selectedAiModel?: string;
}

/** AIモデルを取得（gemma3:12b優先） */
async function getDefaultModel(): Promise<string> {
    try {
        const res = await fetch("/api/models", { cache: "no-store" });
        if (!res.ok) return "gemma3:12b";
        const data = await res.json();
        if (data.models && Array.isArray(data.models) && data.models.length > 0) {
            const gemma = (data.models as string[]).find((m) => m.includes("gemma3:12b"));
            return gemma || data.models[0];
        }
    } catch { /* ignore */ }
    return "gemma3:12b";
}

/** AI補完リクエスト（ストリーミングなし） */
async function requestAiCompletion(selectedText: string, model: string): Promise<string> {
    const systemPrompt =
        "あなたはAHMEというエディタのAIアシスタントです。" +
        "以下のテキストの文脈を読み取り、自然な形で続きの文章を執筆してください。" +
        "回答は続きの文章のみを出力してください。余計な説明やマークアップは不要です。" +
        "必ず日本語で回答してください。";

    const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            model,
            stream: false,
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: selectedText },
            ],
        }),
    });

    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`AI API Error: ${res.status} - ${errText.substring(0, 100)}`);
    }

    const data = await res.json();
    if (data.message?.content) return data.message.content;
    if (data.choices?.[0]?.message?.content) return data.choices[0].message.content;
    throw new Error("レスポンスから内容を取得できませんでした");
}

function isFocusedInExternalEditable(): boolean {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName.toLowerCase();
    const isEditable =
        tag === "input" ||
        tag === "textarea" ||
        (active instanceof HTMLElement && active.isContentEditable);
    if (!isEditable) return false;
    // Monaco 内部の入力要素（.monaco-editor .inputarea 等）ではなく、外部入力欄か判定
    // ※ 検索ウィジェット内 input もネイティブ undo が適切なので inputarea 以外を外部扱いとする
    return !active.classList.contains("inputarea");
}

/**
 * AHME 高機能エディタ (Electron版)
 */
const MemoEditor = React.memo(
    function MemoEditor({
        defaultValue,
        language,
        settings,
        onChange,
        onCursorChange,
        showSearch,
        showReplace,
        initialScrollTop,
        onScrollSave,
        streamedContent,
        autoScrollStream = false,
        selectedAiModel,
    }: EditorProps) {
        const editorRef = useRef<MonacoEditorInstance | null>(null);
        const monacoRef = useRef<MonacoApi | null>(null);
        const isDisposedRef = useRef(false);
        const modelRef = useRef<string>(selectedAiModel || "gemma3:12b");
        const isGeneratingRef = useRef(false);
        const scrollTopRef = useRef<number>(initialScrollTop ?? 0);
        const hasScrolledRef = useRef(false);
        const onScrollSaveRef = useRef(onScrollSave);
        onScrollSaveRef.current = onScrollSave;
        const streamedContentRef = useRef<string | undefined>(streamedContent);
        streamedContentRef.current = streamedContent;
        const autoScrollStreamRef = useRef<boolean>(autoScrollStream);
        autoScrollStreamRef.current = autoScrollStream;
        const isSyncingExternalRef = useRef(false);
        const editorContext = useEditorContext();

        useEffect(() => {
            if (selectedAiModel) {
                modelRef.current = selectedAiModel;
            }
        }, [selectedAiModel]);

        const syncExternalContent = (nextContent: string) => {
            const editor = editorRef.current;
            const monaco = monacoRef.current;
            if (!editor || !monaco || isDisposedRef.current) return;
            const model = editor.getModel();
            if (!model) return;

            const currentValue = model.getValue();
            if (currentValue === nextContent) return;

            isSyncingExternalRef.current = true;
            try {
                if (nextContent.startsWith(currentValue)) {
                    const delta = nextContent.slice(currentValue.length);
                    const lastLine = model.getLineCount();
                    const lastCol = model.getLineMaxColumn(lastLine);
                    model.applyEdits([
                        {
                            range: new monaco.Range(lastLine, lastCol, lastLine, lastCol),
                            text: delta,
                        },
                    ]);
                } else {
                    model.setValue(nextContent);
                }
                if (autoScrollStreamRef.current) {
                    editor.revealLine(model.getLineCount());
                }
            } finally {
                isSyncingExternalRef.current = false;
            }
        };

        useEffect(() => {
            if (streamedContent !== undefined) {
                syncExternalContent(streamedContent);
            }
        }, [streamedContent]);

        useEffect(() => {
            if (!selectedAiModel) {
                getDefaultModel().then((m) => {
                    if (!selectedAiModel) {
                        modelRef.current = m;
                    }
                });
            }
        }, [selectedAiModel]);

        // --- Electron メニューからの Undo / Redo リスナー ---
        useEffect(() => {
            const api = window.electronAPI;
            if (!api || !api.on) return;

            const unsubUndo = api.on("menu:undo", () => {
                if (isFocusedInExternalEditable()) {
                    document.execCommand("undo");
                    return;
                }
                if (editorRef.current && !isDisposedRef.current) {
                    editorRef.current.trigger("source", "undo", null);
                    editorRef.current.focus();
                }
            });

            const unsubRedo = api.on("menu:redo", () => {
                if (isFocusedInExternalEditable()) {
                    document.execCommand("redo");
                    return;
                }
                if (editorRef.current && !isDisposedRef.current) {
                    editorRef.current.trigger("source", "redo", null);
                    editorRef.current.focus();
                }
            });

            return () => {
                unsubUndo();
                unsubRedo();
            };
        }, []);

        useEffect(() => {
            if (editorRef.current && !isDisposedRef.current && showSearch) {
                editorRef.current.getAction("actions.find")?.run();
            }
        }, [showSearch]);

        useEffect(() => {
            if (editorRef.current && !isDisposedRef.current && showReplace) {
                editorRef.current.trigger("keyboard", "editor.action.startFindReplaceAction", {});
            }
        }, [showReplace]);

        const handleEditorDidMount: OnMount = (editor, monaco) => {
            isDisposedRef.current = false;
            editorRef.current = editor;
            monacoRef.current = monaco;

            editor.onDidDispose(() => {
                isDisposedRef.current = true;
            });

            // Context にエディタを登録（CSS注入も含む）
            editorContext.registerEditor(editor, monaco);

            editor.focus();

            // マウント完了前にストリーミングが届いていた場合に最新内容を同期
            if (streamedContentRef.current !== undefined) {
                syncExternalContent(streamedContentRef.current);
            }

            // スクロール位置の復元（レイアウト完了を待ってリトライ）
            if (initialScrollTop && initialScrollTop > 0) {
                let retries = 0;
                const tryRestore = () => {
                    if (isDisposedRef.current) return;
                    const contentHeight = editor.getScrollHeight();
                    if (contentHeight > editor.getLayoutInfo().height && retries < 10) {
                        editor.setScrollTop(initialScrollTop);
                    } else if (retries < 10) {
                        retries++;
                        requestAnimationFrame(tryRestore);
                    }
                };
                setTimeout(tryRestore, 100);
            }

            // スクロール位置の追跡（0 への復帰も正しく記録）
            editor.onDidScrollChange((e) => {
                hasScrolledRef.current = true;
                scrollTopRef.current = e.scrollTop;
            });

            editor.onDidChangeCursorPosition((e) => {
                onCursorChange(e.position.lineNumber, e.position.column);
            });

            // --- Google検索アクション ---
            editor.addAction({
                id: "google-search-action",
                label: "🔍 Google検索",
                contextMenuGroupId: "navigation",
                contextMenuOrder: 1.5,
                run: (ed) => {
                    const selection = ed.getSelection();
                    if (!selection) return;
                    const text = ed.getModel()?.getValueInRange(selection);
                    if (text && text.trim().length > 0) {
                        const url = `https://www.google.com/search?q=${encodeURIComponent(text.trim())}`;
                        const api = window.electronAPI;
                        if (api?.openExternal) {
                            api.openExternal(url);
                        } else {
                            window.open(url, "_blank");
                        }
                    }
                }
            });

            // --- 右クリックペーストの強制アクション ---
            editor.addAction({
                id: "force-paste-action",
                label: "📋 貼り付け",
                contextMenuGroupId: "9_cutcopypaste",
                contextMenuOrder: 1,
                run: async (ed) => {
                    try {
                        const text = await navigator.clipboard.readText();
                        if (!text) return;

                        const selection = ed.getSelection();
                        if (!selection) return;

                        // 選択置換時は startLineNumber / startColumn を基準にカーソル位置を算出
                        const startLine = selection.startLineNumber;
                        const startCol = selection.startColumn;

                        ed.executeEdits("context-paste", [{
                            range: selection,
                            text,
                            forceMoveMarkers: true,
                        }]);

                        const lines = text.split("\n");
                        const newPosition = {
                            lineNumber: startLine + (lines.length - 1),
                            column: lines.length > 1
                                ? lines[lines.length - 1].length + 1
                                : startCol + text.length,
                        };
                        ed.setPosition(newPosition);
                        ed.focus();
                    } catch (err) {
                        console.error("クリップボードの読み取りに失敗しました:", err);
                        ed.trigger("source", "editor.action.clipboardPasteAction", null);
                    }
                }
            });

            // --- AI補完アクション ---
            editor.addAction({
                id: "ai-completion-action",
                label: "✨ AI補完 (続きを執筆)",
                keybindings: [
                    monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyM,
                ],
                contextMenuGroupId: "1_modification",
                contextMenuOrder: 0,
                precondition: undefined,

                run: async (ed) => {
                    if (isGeneratingRef.current || isDisposedRef.current) return;

                    editorContext.cleanupAiUI();

                    const selection = ed.getSelection();
                    if (!selection) return;

                    let selectedText = ed.getModel()?.getValueInRange(selection) ?? "";

                    if (!selectedText.trim()) {
                        const pos = ed.getPosition();
                        if (!pos) return;
                        const lineContent = ed.getModel()?.getLineContent(pos.lineNumber) ?? "";
                        if (!lineContent.trim()) return;
                        selectedText = lineContent;
                    }

                    isGeneratingRef.current = true;

                    const endPos = selection.isEmpty()
                        ? ed.getPosition()
                        : selection.getEndPosition();
                    if (!endPos) {
                        isGeneratingRef.current = false;
                        return;
                    }

                    const placeholderToken = "[✨ AI生成中...]";
                    const placeholder = `\n${placeholderToken}`;
                    const placeholderRange = new monaco.Range(
                        endPos.lineNumber, endPos.column,
                        endPos.lineNumber, endPos.column
                    );

                    ed.executeEdits("ai-completion", [{
                        range: placeholderRange,
                        text: placeholder,
                        forceMoveMarkers: true,
                    }]);

                    try {
                        const result = await requestAiCompletion(selectedText, modelRef.current);
                        if (isDisposedRef.current) return;
                        const resultText = result.trim();

                        const model = ed.getModel();
                        if (model && !model.isDisposed()) {
                            const fullText = model.getValue();
                            const phIdx = fullText.indexOf(placeholderToken);
                            if (phIdx !== -1) {
                                const phPos = model.getPositionAt(phIdx);
                                const phEndPos = model.getPositionAt(phIdx + placeholderToken.length);
                                const phRange = new monaco.Range(
                                    phPos.lineNumber, phPos.column,
                                    phEndPos.lineNumber, phEndPos.column
                                );

                                ed.executeEdits("ai-completion-clear", [{
                                    range: phRange,
                                    text: "",
                                    forceMoveMarkers: true,
                                }]);

                                ed.setPosition({
                                    lineNumber: phPos.lineNumber,
                                    column: phPos.column,
                                });

                                editorContext.insertWithHighlight(resultText);
                            }
                        }
                    } catch (err: unknown) {
                        if (isDisposedRef.current) return;
                        const errMsg = err instanceof Error ? err.message : String(err);
                        const model = ed.getModel();
                        if (model && !model.isDisposed()) {
                            const fullText = model.getValue();
                            const phIdx = fullText.indexOf(placeholderToken);
                            if (phIdx !== -1) {
                                const phPos = model.getPositionAt(phIdx);
                                const phEndPos = model.getPositionAt(phIdx + placeholderToken.length);
                                const phRange = new monaco.Range(
                                    phPos.lineNumber, phPos.column,
                                    phEndPos.lineNumber, phEndPos.column
                                );
                                ed.executeEdits("ai-completion-error", [{
                                    range: phRange,
                                    text: `[AI Error: ${errMsg}]`,
                                    forceMoveMarkers: true,
                                }]);
                            }
                        }
                        console.error("[AI Completion] Error:", err);
                    } finally {
                        isGeneratingRef.current = false;
                    }
                },
            });
        };

        // アンマウント時にスクロール位置を保存（0への復帰も含めて反映）
        useEffect(() => {
            return () => {
                if (hasScrolledRef.current && onScrollSaveRef.current) {
                    onScrollSaveRef.current(scrollTopRef.current);
                }
            };
        }, []);

        const handleEditorChange = (value: string | undefined) => {
            if (isSyncingExternalRef.current) return;
            if (value !== undefined) onChange(value);
        };

        const monacoTheme = (() => {
            switch (settings.theme) {
                case "vs": return "vs";
                case "hc-black": return "hc-black";
                default: return "vs-dark";
            }
        })();

        return (
            <div className="h-full w-full bg-transparent relative editor-container">
                <Editor
                    height="100%"
                    width="100%"
                    language={language}
                    defaultValue={defaultValue}
                    theme={monacoTheme}
                    onChange={handleEditorChange}
                    onMount={handleEditorDidMount}
                    options={{
                        fontSize: settings.fontSize,
                        tabSize: settings.tabSize,
                        wordWrap: settings.wordWrap,
                        minimap: { enabled: false },
                        scrollBeyondLastLine: false,
                        automaticLayout: true,
                        accessibilitySupport: "on",
                        cursorBlinking: "smooth",
                        fixedOverflowWidgets: true,
                        renderLineHighlight: "line",
                        renderLineHighlightOnlyWhenFocus: false,
                        lineNumbersMinChars: 3,
                        glyphMargin: false,
                        folding: false,
                        scrollbar: {
                            vertical: "visible",
                            horizontal: "visible",
                        },
                        selectionHighlight: false,
                        occurrencesHighlight: "off",
                        overviewRulerBorder: false,
                        hideCursorInOverviewRuler: true,
                        stickyScroll: { enabled: false },
                    }}
                />
            </div>
        );
    },
    (prevProps, nextProps) => {
        return (
            prevProps.defaultValue === nextProps.defaultValue &&
            prevProps.language === nextProps.language &&
            prevProps.showSearch === nextProps.showSearch &&
            prevProps.showReplace === nextProps.showReplace &&
            prevProps.settings.fontSize === nextProps.settings.fontSize &&
            prevProps.settings.wordWrap === nextProps.settings.wordWrap &&
            prevProps.settings.tabSize === nextProps.settings.tabSize &&
            prevProps.settings.theme === nextProps.settings.theme &&
            prevProps.initialScrollTop === nextProps.initialScrollTop &&
            prevProps.streamedContent === nextProps.streamedContent &&
            prevProps.autoScrollStream === nextProps.autoScrollStream &&
            prevProps.selectedAiModel === nextProps.selectedAiModel
        );
    }
);

export default MemoEditor;
