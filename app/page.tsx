"use client";

import React, { useState, useCallback, useEffect, useRef } from "react";
import Header from "@/components/Header";
import TabBar, { TabData } from "@/components/TabBar";
import MemoEditor from "@/components/Editor";
import StatusBar from "@/components/StatusBar";
import SettingsDialog, { AppSettings, DEFAULT_SETTINGS } from "@/components/SettingsDialog";
import SaveConfirmDialog from "@/components/SaveConfirmDialog";
import { DownloadProgressWidget } from "@/components/AiAssistantDialog";
import {
  Group as PanelGroup,
  Panel,
  Separator as PanelResizeHandle,
  type GroupImperativeHandle,
} from "react-resizable-panels";
import AiPanel from "@/components/AiPanel";
import { EditorProvider, useEditorContext } from "@/components/EditorContext";
import { Loader2, X } from "lucide-react";
import {
  type TranslationDirection,
  fetchAvailableModels,
  getDirectionLabel,
  getTranslationTabTitle,
  joinTranslatedChunks,
  resolveTranslationModel,
  splitIntoTranslationChunks,
  translateChunkWithRepair,
} from "@/lib/translator";
import {
  type VideoPromptStyle,
  generateVideoPromptStream,
  getVideoPromptStyleShortLabel,
  getVideoPromptTabTitle,
  joinVideoScenes,
  resolveVideoPromptModel,
  splitIntoVideoScenes,
} from "@/lib/videoPromptGenerator";

/** ユニークID生成 */
function generateId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 新規タブ作成（連番付き: 無題(1), 無題(2)...） */
function createNewTab(currentTabs: TabData[]): TabData {
  const usedNumbers = currentTabs
    .map((t) => {
      const match = t.title.match(/^無題\((\d+)\)$/);
      return match ? parseInt(match[1], 10) : null;
    })
    .filter((n): n is number => n !== null);

  let nextNumber = 1;
  while (usedNumbers.includes(nextNumber)) {
    nextNumber++;
  }

  return {
    id: generateId(),
    title: `無題(${nextNumber})`,
    content: "",
    language: "markdown",
    isModified: false,
  };
}

/** セッションデータの型 */
interface SessionData {
  tabs: TabData[];
  activeTabId: string;
  settings: AppSettings;
  tabCounter: number;
  aiEnabled?: boolean;
  scrollPositions?: Record<string, number>;
}

const SESSION_KEY = "ahme-session";
const PANEL_LAYOUT_KEY = "ahme-panel-layout";

/** セッションをlocalStorageに保存 */
function saveSession(data: SessionData) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(data));
  } catch (e) {
    console.error("セッション保存に失敗:", e);
  }
}

/** セッションをlocalStorageから復元 */
function loadSession(): SessionData | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SessionData;
  } catch (e) {
    console.error("セッション復元に失敗:", e);
    return null;
  }
}

/** パネルレイアウトをlocalStorageから復元（SSRセーフ） */
function loadPanelLayout(): any | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = localStorage.getItem(PANEL_LAYOUT_KEY);
    if (!raw) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** パネルレイアウトをlocalStorageに保存 */
function savePanelLayout(layout: any) {
  try {
    localStorage.setItem(PANEL_LAYOUT_KEY, JSON.stringify(layout));
  } catch { /* ignore */ }
}

/** ElectronのIPC APIを呼び出す */
async function openFileDialog() {
  return (window as any).electronAPI.openFile();
}

async function saveFileDialog(defaultName?: string) {
  return (window as any).electronAPI.getSavePath(defaultName);
}

async function readTextFile(path: string) {
  return (window as any).electronAPI.readFile(path);
}

async function writeTextFile(path: string, content: string) {
  return (window as any).electronAPI.writeFile(path, content);
}

async function exportPdfFile(data: { markdown: string; title?: string; defaultPath?: string }) {
  return (window as any).electronAPI.exportPdf(data);
}

/** ファイルパスからファイル名を取得 */
function getFileName(filePath: string): string {
  return filePath.split("/").pop() ?? filePath;
}

/** ファイル拡張子から言語モードを推定 */
function getLanguageFromPath(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    md: "markdown", txt: "plaintext",
    js: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript",
    json: "json", html: "html", css: "css",
    py: "python", rs: "rust", toml: "toml",
    yaml: "yaml", yml: "yaml", xml: "xml",
  };
  return map[ext] ?? "plaintext";
}

interface TranslationState {
  targetTabId: string;
  direction: TranslationDirection;
  currentBlock: number;
  totalBlocks: number;
  model: string;
  isSelection: boolean;
  retryStatus?: string | null;
}

interface VideoPromptState {
  targetTabId: string;
  style: VideoPromptStyle;
  currentScene: number;
  totalScenes: number;
  model: string;
  isSelection: boolean;
}

export default function Home() {
  return (
    <EditorProvider>
      <HomeContent />
    </EditorProvider>
  );
}

function HomeContent() {
  const editorContext = useEditorContext();

  // ★ ハイドレーションエラー対策：マウント状態の管理
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => { setIsMounted(true); }, []);

  // --- セッション復元 ---
  const [tabs, setTabs] = useState<TabData[]>(() => {
    if (typeof window === "undefined") return [createNewTab([])];
    const session = loadSession();
    if (session?.tabs?.length) {
      return session.tabs;
    }
    return [createNewTab([])];
  });

  const [activeTabId, setActiveTabId] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    const session = loadSession();
    if (session?.activeTabId && session.tabs.some((t) => t.id === session.activeTabId)) {
      return session.activeTabId;
    }
    return "";
  });

  const [settings, setSettings] = useState<AppSettings>(() => {
    if (typeof window === "undefined") return DEFAULT_SETTINGS;
    const session = loadSession();
    return session?.settings ?? DEFAULT_SETTINGS;
  });

  useEffect(() => {
    if (!activeTabId || !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[0]?.id ?? "");
    }
  }, []);

  // --- UI状態 ---
  const [cursorLine, setCursorLine] = useState(1);
  const [cursorColumn, setCursorColumn] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aiEnabled, setAiEnabled] = useState(() => {
    if (typeof window === "undefined") return true;
    const session = loadSession();
    return session?.aiEnabled ?? true;
  });
  const [searchTrigger, setSearchTrigger] = useState(0);
  const [replaceTrigger, setReplaceTrigger] = useState(0);
  const [closingTabId, setClosingTabId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: "success" | "info" | "error"; message: string } | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNotice = useCallback(
    (type: "success" | "info" | "error", message: string, durationMs = 4500) => {
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
      setNotice({ type, message });
      noticeTimerRef.current = setTimeout(() => {
        setNotice(null);
        noticeTimerRef.current = null;
      }, durationMs);
    },
    []
  );

  // --- 翻訳状態・AIモデル参照 ---
  const selectedAiModelRef = useRef<string>("");
  const handleSelectedModelChange = useCallback((model: string) => {
    selectedAiModelRef.current = model;
  }, []);

  const [translationState, setTranslationState] = useState<TranslationState | null>(null);
  const translationStateRef = useRef<TranslationState | null>(null);
  translationStateRef.current = translationState;
  const translationAbortRef = useRef<AbortController | null>(null);
  const isTranslatingRef = useRef(false);

  // --- 動画プロンプト生成状態 ---
  const [videoPromptState, setVideoPromptState] = useState<VideoPromptState | null>(null);
  const videoPromptStateRef = useRef<VideoPromptState | null>(null);
  videoPromptStateRef.current = videoPromptState;
  const videoPromptAbortRef = useRef<AbortController | null>(null);
  const isGeneratingVideoPromptRef = useRef(false);

  useEffect(() => {
    return () => {
      if (translationAbortRef.current) {
        translationAbortRef.current.abort();
      }
      if (videoPromptAbortRef.current) {
        videoPromptAbortRef.current.abort();
      }
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  // --- スクロール位置の管理 ---
  const [scrollPositions, setScrollPositions] = useState<Record<string, number>>(() => {
    if (typeof window === "undefined") return {};
    const session = loadSession();
    return session?.scrollPositions ?? {};
  });
  const scrollPositionsRef = useRef(scrollPositions);
  scrollPositionsRef.current = scrollPositions;

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  // --- パネル比率の保存・復元 ---
  const panelGroupRef = useRef<any>(null);
  const [layout, setLayout] = useState<any | undefined>(undefined);
  const [panelsMounted, setPanelsMounted] = useState(false);

  useEffect(() => {
    const saved = loadPanelLayout();
    if (saved) setLayout(saved);
    setPanelsMounted(true);
  }, []);

  const handlePanelLayoutChanged = useCallback((layout: any) => {
    savePanelLayout(layout);
  }, []);

  // --- セッション自動保存 ---
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  const settingsRef = useRef(settings);
  const aiEnabledRef = useRef(aiEnabled);
  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;
  settingsRef.current = settings;
  aiEnabledRef.current = aiEnabled;

  useEffect(() => {
    const doSave = () => {
      saveSession({
        tabs: tabsRef.current,
        activeTabId: activeTabIdRef.current,
        settings: settingsRef.current,
        tabCounter: 0,
        aiEnabled: aiEnabledRef.current,
        scrollPositions: scrollPositionsRef.current,
      });
    };

    window.addEventListener("beforeunload", doSave);
    const interval = setInterval(doSave, 5000);

    return () => {
      window.removeEventListener("beforeunload", doSave);
      clearInterval(interval);
    };
  }, []);

  // --- タブ操作 ---
  const handleAddTab = useCallback(() => {
    setTabs((prev) => {
      const newTab = createNewTab(prev);
      return [...prev, newTab];
    });
  }, []);

  const doCloseTab = useCallback((id: string) => {
    if (translationStateRef.current?.targetTabId === id && translationAbortRef.current) {
      translationAbortRef.current.abort();
    }
    if (videoPromptStateRef.current?.targetTabId === id && videoPromptAbortRef.current) {
      videoPromptAbortRef.current.abort();
    }
    setTabs((prev) => {
      if (prev.length <= 1) {
        const newTab = createNewTab([]);
        setActiveTabId(newTab.id);
        return [newTab];
      }
      const idx = prev.findIndex((t) => t.id === id);
      const next = prev.filter((t) => t.id !== id);
      if (id === activeTabIdRef.current) {
        const newIdx = Math.min(idx, next.length - 1);
        setActiveTabId(next[newIdx].id);
      }
      return next;
    });
    setClosingTabId(null);
  }, []);

  const handleCloseTab = useCallback((id: string) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (tab?.isModified) {
      setClosingTabId(id);
    } else {
      doCloseTab(id);
    }
  }, [doCloseTab]);

  const handleReorderTabs = useCallback((newTabs: TabData[]) => {
    setTabs(newTabs);
  }, []);

  const handleContentChange = useCallback((newContent: string) => {
    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== activeTabIdRef.current) return t;

        let newTitle = t.title;
        const isUntitled = /^無題\(\d+\)$/.test(t.title) || t.title === "無題";

        if (isUntitled) {
          if (newContent.trim().length > 0) {
            const firstLine = newContent.split("\n")[0].trim();
            if (firstLine.length > 0) {
              newTitle = firstLine.slice(0, 20);
            }
          }
        } else if (
          newContent.trim().length === 0 &&
          !t.filePath &&
          !t.title.startsWith("[EN] ") &&
          !t.title.startsWith("[JA] ") &&
          !t.title.startsWith("[Minimax] ")
        ) {
          newTitle = "無題";
        }

        return { ...t, content: newContent, title: newTitle, isModified: true };
      })
    );
  }, []);

  const handleCursorChange = useCallback((line: number, column: number) => {
    setCursorLine(line);
    setCursorColumn(column);
  }, []);

  // --- ファイル操作 ---
  const handleOpenFile = useCallback(async () => {
    try {
      const filePath = await openFileDialog();
      if (!filePath) return;
      const content = await readTextFile(filePath);
      const fileName = getFileName(filePath);
      const lang = getLanguageFromPath(filePath);
      const newTab: TabData = {
        id: generateId(),
        title: fileName,
        content,
        language: lang,
        filePath,
        isModified: false,
      };
      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(newTab.id);
    } catch (e) {
      console.error("ファイルを開く際にエラー:", e);
    }
  }, []);

  const handleSave = useCallback(async (tabId?: string) => {
    const id = tabId || activeTabIdRef.current;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return false;

    if (tab.filePath) {
      try {
        const success = await writeTextFile(tab.filePath, tab.content);
        if (success) {
          setTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id ? { ...t, isModified: false } : t
            )
          );
          return true;
        }
        return false;
      } catch (e) {
        console.error("保存エラー:", e);
        return false;
      }
    } else {
      return await handleSaveAs(id);
    }
  }, []);

  const handleSaveAs = useCallback(async (tabId?: string) => {
    const id = tabId || activeTabIdRef.current;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return false;

    try {
      const firstLine = tab.content.split("\n")[0].trim();
      const defaultName = (firstLine.length > 0 ? firstLine.slice(0, 20) : "無題") + ".txt";
      const dirPath = tab.filePath ? tab.filePath.split('/').slice(0, -1).join('/') : undefined;
      const defaultPath = dirPath ? `${dirPath}/${defaultName}` : defaultName;
      const filePath = await saveFileDialog(defaultPath);
      if (!filePath) return false;

      await writeTextFile(filePath, tab.content);
      const fileName = getFileName(filePath);
      const lang = getLanguageFromPath(filePath);

      setTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, title: fileName, filePath, language: lang, isModified: false }
            : t
        )
      );
      return true;
    } catch (e) {
      console.error("別名保存エラー:", e);
      return false;
    }
  }, []);

  const handleExportPdf = useCallback(async () => {
    const id = activeTabIdRef.current;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;

    try {
      const firstLine = tab.content.split("\n")[0].replace(/^#+\s*/, "").trim();
      const baseName = tab.filePath
        ? getFileName(tab.filePath).replace(/\.(md|txt|markdown)$/i, "")
        : firstLine.length > 0
          ? firstLine.slice(0, 20)
          : tab.title || "無題";
      const defaultName = `${baseName}.pdf`;
      const dirPath = tab.filePath ? tab.filePath.split("/").slice(0, -1).join("/") : undefined;
      const defaultPath = dirPath ? `${dirPath}/${defaultName}` : defaultName;

      const result = await exportPdfFile({
        markdown: tab.content,
        title: baseName,
        defaultPath,
      });

      if (!result || result.canceled) return;

      if (result.success) {
        const savedName = result.filePath ? getFileName(result.filePath) : defaultName;
        showNotice("success", `PDFをエクスポートしました: ${savedName}`, 4000);
      } else {
        showNotice("error", `PDF出力エラー: ${result.error || "不明なエラー"}`, 5000);
      }
    } catch (e: any) {
      console.error("PDFエクスポートエラー:", e);
      showNotice("error", `PDF出力エラー: ${e?.message || "不明なエラー"}`, 5000);
    }
  }, [showNotice]);

  // --- 完全オフライン翻訳（非破壊・新規タブへストリーミング追記） ---
  const handleCancelTranslation = useCallback(() => {
    if (translationAbortRef.current) {
      translationAbortRef.current.abort();
    }
  }, []);

  const handleTranslate = useCallback(
    async (direction: TranslationDirection) => {
      if (isTranslatingRef.current || isGeneratingVideoPromptRef.current) return;

      const sourceTabId = activeTabIdRef.current;
      const sourceTab = tabsRef.current.find((t) => t.id === sourceTabId);
      if (!sourceTab) return;

      // 現在のタブに選択範囲があれば選択テキスト、なければドキュメント全文を対象とする
      const editor = editorContext.getEditor();
      let selectedText = "";
      if (editor) {
        const selection = editor.getSelection();
        if (selection && !selection.isEmpty()) {
          selectedText = editor.getModel()?.getValueInRange(selection) ?? "";
        }
      }

      const hasSelection = selectedText.trim().length > 0;
      const sourceText = hasSelection
        ? selectedText
        : (editor?.getModel()?.getValue() ?? sourceTab.content);

      if (!sourceText.trim()) {
        showNotice("info", "翻訳するテキストがありません。");
        return;
      }

      const chunks = splitIntoTranslationChunks(sourceText);
      if (chunks.length === 0) {
        showNotice("info", "翻訳するテキストがありません。");
        return;
      }

      isTranslatingRef.current = true;
      const abortController = new AbortController();
      translationAbortRef.current = abortController;

      let availableModels: string[] = [];
      let model = "";
      try {
        availableModels = await fetchAvailableModels();
        model = await resolveTranslationModel(
          selectedAiModelRef.current,
          availableModels
        );
      } catch (err: any) {
        isTranslatingRef.current = false;
        translationAbortRef.current = null;
        showNotice(
          "error",
          `翻訳エラー: ${err?.message || "翻訳モデルを取得できませんでした"}`,
          6000
        );
        return;
      }

      // 非破壊処理：元のタブには一切触れず、新しいタブを作成してアクティブ化
      const targetTabId = generateId();
      const newTab: TabData = {
        id: targetTabId,
        title: getTranslationTabTitle(sourceTab.title, direction),
        content: "",
        language: sourceTab.language || "markdown",
        isModified: true,
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(targetTabId);

      setTranslationState({
        targetTabId,
        direction,
        currentBlock: 1,
        totalBlocks: chunks.length,
        model,
        isSelection: hasSelection,
        retryStatus: null,
      });

      let completedPrefix = "";
      let completedBlocks = 0;

      try {
        for (let i = 0; i < chunks.length; i++) {
          if (abortController.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          setTranslationState((prev) =>
            prev
              ? {
                  ...prev,
                  currentBlock: i + 1,
                  totalBlocks: chunks.length,
                  retryStatus: null,
                }
              : null
          );

          const repairedResult = await translateChunkWithRepair({
            chunk: chunks[i],
            direction,
            model,
            availableModels,
            signal: abortController.signal,
            onSanitizedUpdate: (liveSanitized) => {
              const nextContent = joinTranslatedChunks(
                completedPrefix,
                liveSanitized
              );
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === targetTabId
                    ? { ...t, content: nextContent, isModified: true }
                    : t
                )
              );
            },
            onRetryStatus: (retryStatus) => {
              setTranslationState((prev) =>
                prev ? { ...prev, retryStatus } : null
              );
            },
          });

          completedPrefix = joinTranslatedChunks(
            completedPrefix,
            repairedResult.text
          );
          completedBlocks = i + 1;

          setTabs((prev) =>
            prev.map((t) =>
              t.id === targetTabId
                ? { ...t, content: completedPrefix, isModified: true }
                : t
            )
          );
        }

        // 最終チャンクの DOM / Monaco 反映を1フレーム待機してから状態を完了へ
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve())
        );

        showNotice(
          "success",
          `翻訳が完了しました (${getDirectionLabel(direction)} / モデル: ${model})`,
          4500
        );
      } catch (err: any) {
        if (err?.name === "AbortError" || abortController.signal.aborted) {
          showNotice(
            "info",
            completedBlocks > 0
              ? `翻訳を中断しました（${completedBlocks}/${chunks.length} ブロックまで出力済み）`
              : "翻訳を中断しました。",
            4500
          );
        } else {
          console.error("[Translation] Error:", err);
          showNotice(
            "error",
            `翻訳エラー: ${err?.message || "不明なエラー"}`,
            6000
          );
        }
      } finally {
        isTranslatingRef.current = false;
        translationAbortRef.current = null;
        setTranslationState(null);
      }
    },
    [editorContext, showNotice]
  );

  // --- Minimax / Hailuo AI H3 動画プロンプト自動生成（非破壊・新規タブへストリーミング追記） ---
  const handleCancelVideoPrompt = useCallback(() => {
    if (videoPromptAbortRef.current) {
      videoPromptAbortRef.current.abort();
    }
  }, []);

  const handleGenerateVideoPrompt = useCallback(
    async (style: VideoPromptStyle) => {
      if (isTranslatingRef.current || isGeneratingVideoPromptRef.current) return;

      const sourceTabId = activeTabIdRef.current;
      const sourceTab = tabsRef.current.find((t) => t.id === sourceTabId);
      if (!sourceTab) return;

      // 現在のタブに選択範囲があれば選択テキスト、なければドキュメント全文を対象とする
      const editor = editorContext.getEditor();
      let selectedText = "";
      if (editor) {
        const selection = editor.getSelection();
        if (selection && !selection.isEmpty()) {
          selectedText = editor.getModel()?.getValueInRange(selection) ?? "";
        }
      }

      const hasSelection = selectedText.trim().length > 0;
      const sourceText = hasSelection
        ? selectedText
        : (editor?.getModel()?.getValue() ?? sourceTab.content);

      if (!sourceText.trim()) {
        showNotice("info", "動画プロンプトを生成するテキストがありません。");
        return;
      }

      const scenes = splitIntoVideoScenes(sourceText);
      if (scenes.length === 0) {
        showNotice("info", "動画プロンプトを生成するテキストがありません。");
        return;
      }

      isGeneratingVideoPromptRef.current = true;
      const abortController = new AbortController();
      videoPromptAbortRef.current = abortController;

      let model = "";
      try {
        const availableModels = await fetchAvailableModels();
        model = await resolveVideoPromptModel(
          selectedAiModelRef.current,
          availableModels
        );
      } catch (err: any) {
        isGeneratingVideoPromptRef.current = false;
        videoPromptAbortRef.current = null;
        showNotice(
          "error",
          `動画プロンプト生成エラー: ${err?.message || "モデルを取得できませんでした"}`,
          6000
        );
        return;
      }

      // 非破壊処理：元のタブには一切触れず、新しい未保存タブ [Minimax] を作成してアクティブ化
      const targetTabId = generateId();
      const newTab: TabData = {
        id: targetTabId,
        title: getVideoPromptTabTitle(sourceTab.title),
        content: "",
        language: "markdown",
        isModified: true,
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(targetTabId);

      setVideoPromptState({
        targetTabId,
        style,
        currentScene: 1,
        totalScenes: scenes.length,
        model,
        isSelection: hasSelection,
      });

      let completedPrefix = "";
      let completedScenes = 0;

      try {
        for (let i = 0; i < scenes.length; i++) {
          if (abortController.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          setVideoPromptState((prev) =>
            prev
              ? { ...prev, currentScene: i + 1, totalScenes: scenes.length }
              : null
          );

          const formattedScene = await generateVideoPromptStream({
            sceneIndex: i,
            sceneText: scenes[i],
            style,
            model,
            signal: abortController.signal,
            onFormattedUpdate: (liveFormatted) => {
              const nextContent = joinVideoScenes(
                completedPrefix,
                liveFormatted
              );
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === targetTabId
                    ? { ...t, content: nextContent, isModified: true }
                    : t
                )
              );
            },
          });

          completedPrefix = joinVideoScenes(completedPrefix, formattedScene);
          completedScenes = i + 1;

          setTabs((prev) =>
            prev.map((t) =>
              t.id === targetTabId
                ? { ...t, content: completedPrefix, isModified: true }
                : t
            )
          );
        }

        // 最終シーンの DOM / Monaco 反映を1フレーム待機してから状態を完了へ
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve())
        );

        showNotice(
          "success",
          `動画プロンプトを生成しました (${scenes.length}シーン / ${getVideoPromptStyleShortLabel(style)} / モデル: ${model})`,
          4500
        );
      } catch (err: any) {
        if (err?.name === "AbortError" || abortController.signal.aborted) {
          showNotice(
            "info",
            completedScenes > 0
              ? `動画プロンプト生成を中断しました（${completedScenes}/${scenes.length} シーンまで出力済み）`
              : "動画プロンプト生成を中断しました。",
            4500
          );
        } else {
          console.error("[VideoPrompt] Error:", err);
          showNotice(
            "error",
            `動画プロンプト生成エラー: ${err?.message || "不明なエラー"}`,
            6000
          );
        }
      } finally {
        isGeneratingVideoPromptRef.current = false;
        videoPromptAbortRef.current = null;
        setVideoPromptState(null);
      }
    },
    [editorContext, showNotice]
  );

  const handleSearch = useCallback(() => {
    setSearchTrigger((p) => p + 1);
  }, []);

  const handleReplace = useCallback(() => {
    setReplaceTrigger((p) => p + 1);
  }, []);

  // --- メインプロセスからのメニューイベント監視 ---
  useEffect(() => {
    if (typeof window === "undefined") return;
    const { electronAPI } = (window as any);
    if (!electronAPI || !electronAPI.on) return;

    const setupListener = (channel: string, handler: (...args: any[]) => void) => {
      if (electronAPI.on) {
        return electronAPI.on(channel, handler);
      }
      return () => { };
    };

    const unsubNew = setupListener('menu:new-file', handleAddTab);
    const unsubOpen = setupListener('menu:open-file', handleOpenFile);
    const unsubSave = setupListener('menu:save-file', () => handleSave());
    const unsubSaveAs = setupListener('menu:save-as-file', () => handleSaveAs());
    const unsubExportPdf = setupListener('menu:export-pdf', handleExportPdf);
    const unsubSearch = setupListener('menu:search', handleSearch);
    const unsubReplace = setupListener('menu:replace', handleReplace);

    const handleOpenExternal = (data: { fileName: string, content: string, filePath: string }) => {
      const currentTabs = tabsRef.current;
      const existing = currentTabs.find(t => t.filePath === data.filePath);

      if (existing) {
        setActiveTabId(existing.id);
        return;
      }

      const newId = generateId();
      const newTab: TabData = {
        id: newId,
        title: data.fileName,
        content: data.content,
        language: getLanguageFromPath(data.filePath),
        filePath: data.filePath,
        isModified: false,
      };

      setTabs(prev => {
        if (prev.some(t => t.filePath === data.filePath)) return prev;
        return [...prev, newTab];
      });
      setActiveTabId(newId);
    };

    const unsubExternal = setupListener('open-external-file', handleOpenExternal);

    if (electronAPI.uiReady) electronAPI.uiReady();

    return () => {
      unsubNew();
      unsubOpen();
      unsubSave();
      unsubSaveAs();
      unsubExportPdf();
      unsubSearch();
      unsubReplace();
      unsubExternal();
    };
  }, [handleAddTab, handleOpenFile, handleSave, handleSaveAs, handleExportPdf, handleSearch, handleReplace]);

  // --- ウィンドウタイトルの動的更新 ---
  useEffect(() => {
    const activeTab = tabs.find((t) => t.id === activeTabId);
    if (activeTab) {
      document.title = `${activeTab.title} - AHME`;
    } else {
      document.title = "AHME";
    }
  }, [tabs, activeTabId]);

  // --- テーマ反映 ---
  useEffect(() => {
    document.body.classList.remove("theme-violet", "theme-dark", "theme-light", "theme-hc", "theme-aurora", "theme-ember", "theme-sakura");

    let themeClass = "theme-violet";
    if (settings.theme === "vs-dark") themeClass = "theme-dark";
    if (settings.theme === "vs") themeClass = "theme-light";
    if (settings.theme === "hc-black") themeClass = "theme-hc";
    if (settings.theme === "aurora") themeClass = "theme-aurora";
    if (settings.theme === "ember") themeClass = "theme-ember";
    if (settings.theme === "sakura") themeClass = "theme-sakura";

    document.body.classList.add(themeClass);
  }, [settings.theme]);

  // --- 保存確認ダイアログのハンドラ ---
  const handleConfirmSave = useCallback(async () => {
    if (!closingTabId) return;
    const success = await handleSave(closingTabId);
    if (success) {
      doCloseTab(closingTabId);
    }
  }, [closingTabId, handleSave, doCloseTab]);

  const handleConfirmDiscard = useCallback(() => {
    if (closingTabId) {
      doCloseTab(closingTabId);
    }
  }, [closingTabId, doCloseTab]);

  const handleConfirmCancel = useCallback(() => {
    setClosingTabId(null);
  }, []);

  // ★ 追加：マウントされるまでは何も描画しない（ハイドレーションエラー防止）
  if (!isMounted) return null;

  return (
    <div className="flex flex-col h-screen bg-ahme-bg text-white">
      <Header
        onOpenFile={handleOpenFile}
        onSave={() => handleSave()}
        onSaveAs={() => handleSaveAs()}
        onExportPdf={handleExportPdf}
        onSearch={handleSearch}
        onReplace={handleReplace}
        onTranslate={handleTranslate}
        isTranslating={translationState !== null}
        onGenerateVideoPrompt={handleGenerateVideoPrompt}
        isGeneratingVideoPrompt={videoPromptState !== null}
        onSettings={() => setSettingsOpen(true)}
        fontSize={settings.fontSize}
        onFontSizeChange={(size) => setSettings(prev => ({ ...prev, fontSize: size }))}
        aiEnabled={aiEnabled}
        onToggleAi={() => setAiEnabled(!aiEnabled)}
      />

      <TabBar
        tabs={tabs}
        activeTabId={activeTabId}
        onSelectTab={setActiveTabId}
        onAddTab={handleAddTab}
        onCloseTab={handleCloseTab}
        onReorderTabs={handleReorderTabs}
      />

      {/* 翻訳進捗インジケータ・キャンセルバー */}
      {translationState && (
        <div className="flex items-center justify-between gap-4 px-4 py-2 bg-ahme-primary-muted/40 border-b border-ahme-primary-ring/40 text-xs">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <Loader2 size={14} className="animate-spin text-ahme-primary-text shrink-0" />
            <span className="font-semibold text-ahme-text-primary whitespace-nowrap">
              翻訳中... ({translationState.currentBlock}/{translationState.totalBlocks} ブロック)
            </span>
            <span className="px-1.5 py-0.5 rounded bg-ahme-surface/80 border border-ahme-surface-border text-ahme-text-secondary whitespace-nowrap">
              {getDirectionLabel(translationState.direction)}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-ahme-surface/80 border border-ahme-surface-border text-ahme-text-muted whitespace-nowrap">
              {translationState.isSelection ? "選択範囲" : "全文"}
            </span>
            <span
              className="text-ahme-text-muted truncate"
              title={`使用モデル: ${translationState.model}`}
            >
              モデル: {translationState.model}
            </span>
            {translationState.retryStatus && (
              <span className="px-1.5 py-0.5 rounded bg-ahme-warning-muted border border-ahme-warning-border text-ahme-warning-text whitespace-nowrap">
                {translationState.retryStatus}
              </span>
            )}
            <div className="hidden sm:block w-32 h-1.5 bg-ahme-surface rounded-full overflow-hidden shrink-0">
              <div
                className="h-full bg-ahme-primary transition-all duration-300"
                style={{
                  width: `${Math.round((translationState.currentBlock / translationState.totalBlocks) * 100)}%`,
                }}
              />
            </div>
          </div>
          <button
            onClick={handleCancelTranslation}
            className="flex items-center gap-1 px-2.5 py-1 rounded bg-ahme-error-muted hover:bg-ahme-error border border-ahme-error-border text-ahme-error-text hover:text-white font-medium transition-colors shrink-0 cursor-pointer"
            title="翻訳を途中で中断する"
          >
            <X size={12} />
            <span>キャンセル</span>
          </button>
        </div>
      )}

      {/* 動画プロンプト生成進捗インジケータ・キャンセルバー */}
      {videoPromptState && (
        <div className="flex items-center justify-between gap-4 px-4 py-2 bg-ahme-primary-muted/40 border-b border-ahme-primary-ring/40 text-xs">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <Loader2 size={14} className="animate-spin text-ahme-primary-text shrink-0" />
            <span className="font-semibold text-ahme-text-primary whitespace-nowrap">
              動画プロンプト生成中... ({videoPromptState.currentScene}/{videoPromptState.totalScenes} シーン)
            </span>
            <span className="px-1.5 py-0.5 rounded bg-ahme-surface/80 border border-ahme-surface-border text-ahme-text-secondary whitespace-nowrap">
              {getVideoPromptStyleShortLabel(videoPromptState.style)}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-ahme-surface/80 border border-ahme-surface-border text-ahme-text-muted whitespace-nowrap">
              {videoPromptState.isSelection ? "選択範囲" : "全文"}
            </span>
            <span
              className="text-ahme-text-muted truncate"
              title={`使用モデル: ${videoPromptState.model}`}
            >
              モデル: {videoPromptState.model}
            </span>
            <div className="hidden sm:block w-32 h-1.5 bg-ahme-surface rounded-full overflow-hidden shrink-0">
              <div
                className="h-full bg-ahme-primary transition-all duration-300"
                style={{
                  width: `${Math.round((videoPromptState.currentScene / videoPromptState.totalScenes) * 100)}%`,
                }}
              />
            </div>
          </div>
          <button
            onClick={handleCancelVideoPrompt}
            className="flex items-center gap-1 px-2.5 py-1 rounded bg-ahme-error-muted hover:bg-ahme-error border border-ahme-error-border text-ahme-error-text hover:text-white font-medium transition-colors shrink-0 cursor-pointer"
            title="動画プロンプト生成を途中で中断する"
          >
            <X size={12} />
            <span>キャンセル</span>
          </button>
        </div>
      )}

      {/* メインコンテンツ: エディタ + AIパネル (2ペイン) */}
      <main className="flex-1 overflow-hidden relative">
        {!panelsMounted ? null : (
          <PanelGroup
            groupRef={panelGroupRef}
            // ★ TSエラーを回避し、下の「65」と「35」を強制的に読み込ませる
            defaultLayout={undefined}
            // ★ ライブラリの正しい指定に戻す
            orientation="horizontal"
            id="main-layout"
            onLayoutChanged={handlePanelLayoutChanged}
            // ★ AIのON/OFF時に骨組みごと再構築する
            key={aiEnabled ? "ai-on" : "ai-off"}
          >
            {/* ★ ライブラリが計算不能にならないよう、サイズを「文字列」に戻す */}
            <Panel defaultSize="65" minSize="20" id="editor-panel">
              <div className="relative w-full h-full min-w-0 overflow-hidden">
                <div className="absolute inset-0">
                  {activeTab && (
                    <MemoEditor
                      key={activeTab.id}
                      defaultValue={activeTab.content}
                      language={activeTab.language}
                      settings={settings}
                      onChange={handleContentChange}
                      onCursorChange={handleCursorChange}
                      showSearch={searchTrigger}
                      showReplace={replaceTrigger}
                      initialScrollTop={scrollPositions[activeTab.id] ?? 0}
                      onScrollSave={(scrollTop) => {
                        setScrollPositions(prev => ({ ...prev, [activeTab.id]: scrollTop }));
                      }}
                      streamedContent={
                        translationState?.targetTabId === activeTab.id ||
                        videoPromptState?.targetTabId === activeTab.id
                          ? activeTab.content
                          : undefined
                      }
                    />
                  )}
                </div>
              </div>
            </Panel>

            {aiEnabled && (
              <>
                <PanelResizeHandle
                  id="main-resizer"
                  className="w-1.5 bg-ahme-resizer hover:bg-ahme-resizer-hover transition-colors cursor-col-resize flex items-center justify-center relative z-10"
                >
                  <div className="h-8 w-px bg-ahme-resizer-handle" />
                </PanelResizeHandle>
                {/* ★ こちらもサイズを「文字列」に戻す */}
                <Panel defaultSize="35" minSize="15" maxSize="80" id="ai-panel">
                  <div className="relative w-full h-full min-w-0 overflow-hidden">
                    <div className="absolute inset-0">
                      <AiPanel
                        editorContent={activeTab?.content || ""}
                        currentFilePath={activeTab?.filePath || null}
                        onSelectedModelChange={handleSelectedModelChange}
                      />
                    </div>
                  </div>
                </Panel>
              </>
            )}
          </PanelGroup>
        )}
      </main>

      <StatusBar
        line={cursorLine}
        column={cursorColumn}
        language={activeTab?.language ?? "text"}
      />

      <SettingsDialog
        isOpen={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={setSettings}
      />

      <SaveConfirmDialog
        isOpen={closingTabId !== null}
        fileName={tabs.find((t) => t.id === closingTabId)?.title ?? ""}
        onSave={handleConfirmSave}
        onDiscard={handleConfirmDiscard}
        onCancel={handleConfirmCancel}
      />

      <DownloadProgressWidget />

      {notice && (
        <div
          className={`fixed bottom-8 right-6 z-50 flex items-center gap-2.5 px-4 py-2.5 rounded-lg shadow-lg border text-sm font-medium transition-all ${
            notice.type === "success"
              ? "bg-ahme-surface border-ahme-confirm-border text-ahme-confirm-text"
              : notice.type === "info"
                ? "bg-ahme-surface border-ahme-primary-ring/60 text-ahme-primary-text"
                : "bg-ahme-surface border-red-500/60 text-red-300"
          }`}
        >
          <span>
            {notice.type === "success" ? "✅" : notice.type === "info" ? "ℹ️" : "⚠️"}
          </span>
          <span>{notice.message}</span>
          <button
            onClick={() => setNotice(null)}
            className="ml-2 text-ahme-text-faint hover:text-white text-xs"
            title="閉じる"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
