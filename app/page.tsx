"use client";

import React, { useState, useCallback, useEffect, useRef } from "react";
import Header from "@/components/Header";
import TabBar, { TabData } from "@/components/TabBar";
import MemoEditor from "@/components/Editor";
import StatusBar from "@/components/StatusBar";
import SettingsDialog, {
  AppSettings,
  DEFAULT_SETTINGS,
  type SettingsTab,
} from "@/components/SettingsDialog";
import SaveConfirmDialog from "@/components/SaveConfirmDialog";
import { DownloadProgressWidget } from "@/components/AiAssistantDialog";
import {
  Group as PanelGroup,
  Panel,
  Separator as PanelResizeHandle,
  type GroupImperativeHandle,
  type Layout,
  type PanelImperativeHandle,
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
import type { ExternalOpenFileData } from "@/types/electron";

interface PersistedTabData extends TabData {
  needsDiskReload?: boolean;
}

/** エラーオブジェクトから表示用メッセージを取得 */
function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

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
  tabs: PersistedTabData[];
  activeTabId: string;
  settings: AppSettings;
  tabCounter: number;
  aiEnabled?: boolean;
  scrollPositions?: Record<string, number>;
}

const SESSION_KEY = "ahme-session";
const PANEL_LAYOUT_KEY = "ahme-panel-layout";
const DEFAULT_TWO_PANE_LAYOUT: Layout = { "editor-panel": 65, "ai-panel": 35 };

/** セッションをlocalStorageに保存（容量超過時は未変更の大容量ディスクタブ本文を省いて再保存） */
function saveSession(data: SessionData) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(data));
  } catch (e) {
    // QuotaExceededError 時は未変更のファイル紐付け済みタブ本文を省略して設定・未保存タブを保護
    try {
      const compacted: SessionData = {
        ...data,
        tabs: data.tabs.map((t) =>
          !t.isModified && t.filePath && t.content.length > 50_000
            ? { ...t, content: "", needsDiskReload: true }
            : t
        ),
      };
      localStorage.setItem(SESSION_KEY, JSON.stringify(compacted));
    } catch (fallbackErr) {
      console.error("セッション保存に失敗:", e, fallbackErr);
    }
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

function isValidTwoPaneLayout(value: unknown): value is Layout {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  const editorSize = rec["editor-panel"];
  const aiSize = rec["ai-panel"];
  return (
    typeof editorSize === "number" &&
    typeof aiSize === "number" &&
    Number.isFinite(editorSize) &&
    Number.isFinite(aiSize) &&
    editorSize >= 20 &&
    aiSize >= 15 &&
    aiSize <= 80
  );
}

/** パネルレイアウトをlocalStorageから復元（SSRセーフ） */
function loadPanelLayout(): Layout | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = localStorage.getItem(PANEL_LAYOUT_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return isValidTwoPaneLayout(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** パネルレイアウトをlocalStorageに保存（2ペイン有効時のみ保存） */
function savePanelLayout(layout: Layout) {
  if (!isValidTwoPaneLayout(layout)) return;
  try {
    localStorage.setItem(PANEL_LAYOUT_KEY, JSON.stringify(layout));
  } catch { /* ignore */ }
}

/** ElectronのIPC APIを呼び出す */
async function openFileDialog(): Promise<string | null> {
  if (!window.electronAPI?.openFile) {
    throw new Error("Electron API が利用できません");
  }
  return window.electronAPI.openFile();
}

async function saveFileDialog(defaultName?: string): Promise<string | null> {
  if (!window.electronAPI?.getSavePath) {
    throw new Error("Electron API が利用できません");
  }
  return window.electronAPI.getSavePath(defaultName);
}

async function readTextFile(path: string): Promise<string> {
  if (!window.electronAPI?.readFile) {
    throw new Error("Electron API が利用できません");
  }
  return window.electronAPI.readFile(path);
}

async function writeTextFile(path: string, content: string): Promise<boolean> {
  if (!window.electronAPI?.writeFile) {
    throw new Error("Electron API が利用できません");
  }
  return window.electronAPI.writeFile(path, content);
}

async function exportPdfFile(data: { markdown: string; title?: string; defaultPath?: string }) {
  if (!window.electronAPI?.exportPdf) {
    throw new Error("Electron API が利用できません");
  }
  return window.electronAPI.exportPdf(data);
}

/** ファイルパスからファイル名を取得 */
function getFileName(filePath: string): string {
  return filePath.split("/").pop() ?? filePath;
}

/** ファイル名に使えない文字を除去 */
function sanitizeFileName(raw: string): string {
  return raw
    .replace(/^#+\s*/, "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/** ファイル拡張子から言語モードを推定 */
function getLanguageFromPath(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    md: "markdown", markdown: "markdown", txt: "plaintext",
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

function getInitialSessionState(): {
  tabs: PersistedTabData[];
  activeTabId: string;
  settings: AppSettings;
  aiEnabled: boolean;
  scrollPositions: Record<string, number>;
} {
  if (typeof window === "undefined") {
    const initialTab = createNewTab([]);
    return {
      tabs: [initialTab],
      activeTabId: initialTab.id,
      settings: DEFAULT_SETTINGS,
      aiEnabled: true,
      scrollPositions: {},
    };
  }
  const session = loadSession();
  const tabs = session?.tabs?.length ? session.tabs : [createNewTab([])];
  const activeTabId =
    session?.activeTabId && tabs.some((t) => t.id === session.activeTabId)
      ? session.activeTabId
      : tabs[0].id;
  return {
    tabs,
    activeTabId,
    settings: session?.settings ?? DEFAULT_SETTINGS,
    aiEnabled: session?.aiEnabled ?? true,
    scrollPositions: session?.scrollPositions ?? {},
  };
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

  // --- セッション復元（タブと activeTabId を整合的に初期化） ---
  const initialRef = useRef<ReturnType<typeof getInitialSessionState> | null>(null);
  if (!initialRef.current) {
    initialRef.current = getInitialSessionState();
  }

  const [tabs, setTabs] = useState<PersistedTabData[]>(() => initialRef.current!.tabs);
  const [activeTabId, setActiveTabId] = useState<string>(() => initialRef.current!.activeTabId);
  const [settings, setSettings] = useState<AppSettings>(() => initialRef.current!.settings);
  const [aiEnabled, setAiEnabled] = useState<boolean>(() => initialRef.current!.aiEnabled);
  const [scrollPositions, setScrollPositions] = useState<Record<string, number>>(
    () => initialRef.current!.scrollPositions
  );

  // 大容量保護のため本文を省略した未変更タブをディスクから自動再読込
  useEffect(() => {
    const tabsToReload = initialRef.current?.tabs.filter((t) => t.needsDiskReload && t.filePath) ?? [];
    if (tabsToReload.length === 0) return;

    let cancelled = false;
    (async () => {
      for (const tab of tabsToReload) {
        if (cancelled || !tab.filePath) break;
        try {
          const content = await readTextFile(tab.filePath);
          if (cancelled) break;
          setTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id ? { ...t, content, needsDiskReload: false } : t
            )
          );
        } catch (err) {
          console.error("[Session] Failed to reload compacted tab:", tab.filePath, err);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // --- UI状態 ---
  const [cursorLine, setCursorLine] = useState(1);
  const [cursorColumn, setCursorColumn] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("editor");
  const [settingsAutoCheckUpdate, setSettingsAutoCheckUpdate] = useState(false);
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
  const [selectedAiModel, setSelectedAiModel] = useState<string>("");
  const selectedAiModelRef = useRef<string>("");
  const handleSelectedModelChange = useCallback((model: string) => {
    selectedAiModelRef.current = model;
    setSelectedAiModel(model);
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

  const scrollPositionsRef = useRef(scrollPositions);
  scrollPositionsRef.current = scrollPositions;

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  // --- パネル比率の保存・復元（AIトグル時にエディタ・AIパネルを再マウントしない） ---
  const panelGroupRef = useRef<GroupImperativeHandle | null>(null);
  const aiPanelRef = useRef<PanelImperativeHandle | null>(null);
  const savedTwoPaneLayoutRef = useRef<Layout>(DEFAULT_TWO_PANE_LAYOUT);
  const [initialPanelLayout, setInitialPanelLayout] = useState<Layout | undefined>(undefined);
  const [panelsMounted, setPanelsMounted] = useState(false);

  useEffect(() => {
    const saved = loadPanelLayout() ?? DEFAULT_TWO_PANE_LAYOUT;
    savedTwoPaneLayoutRef.current = saved;
    setInitialPanelLayout(
      initialRef.current?.aiEnabled === false
        ? { "editor-panel": 100, "ai-panel": 0 }
        : saved
    );
    setPanelsMounted(true);
  }, []);

  const handlePanelLayoutChanged = useCallback((nextLayout: Layout) => {
    if (isValidTwoPaneLayout(nextLayout)) {
      savedTwoPaneLayoutRef.current = nextLayout;
      savePanelLayout(nextLayout);
    }
  }, []);

  const handleToggleAi = useCallback(() => {
    setAiEnabled((prev) => {
      const next = !prev;
      const aiPanel = aiPanelRef.current;
      if (aiPanel) {
        if (next) {
          const targetAiSize = savedTwoPaneLayoutRef.current["ai-panel"] ?? 35;
          aiPanel.resize(`${targetAiSize}%`);
        } else {
          aiPanel.collapse();
        }
      }
      return next;
    });
  }, []);

  // --- セッション自動保存（変更時デバウンス + 終了前フラッシュ） ---
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  const settingsRef = useRef(settings);
  const aiEnabledRef = useRef(aiEnabled);
  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;
  settingsRef.current = settings;
  aiEnabledRef.current = aiEnabled;

  const persistCurrentSession = useCallback(() => {
    saveSession({
      tabs: tabsRef.current,
      activeTabId: activeTabIdRef.current,
      settings: settingsRef.current,
      tabCounter: 0,
      aiEnabled: aiEnabledRef.current,
      scrollPositions: scrollPositionsRef.current,
    });
  }, []);

  useEffect(() => {
    if (!isMounted) return;
    const timer = setTimeout(persistCurrentSession, 1200);
    return () => clearTimeout(timer);
  }, [isMounted, tabs, activeTabId, settings, aiEnabled, scrollPositions, persistCurrentSession]);

  useEffect(() => {
    const handleBeforeUnload = () => persistCurrentSession();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        persistCurrentSession();
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [persistCurrentSession]);

  // --- タブ操作 ---
  const handleAddTab = useCallback(() => {
    const newTab = createNewTab(tabsRef.current);
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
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
        const isEmptyUntitled = !t.filePath && newContent.trim().length === 0;

        if (isUntitled) {
          if (newContent.trim().length > 0) {
            const firstLine = newContent.split("\n")[0].trim();
            if (firstLine.length > 0) {
              newTitle = firstLine.slice(0, 20);
            }
          }
        } else if (
          isEmptyUntitled &&
          !t.title.startsWith("[EN] ") &&
          !t.title.startsWith("[JA] ") &&
          !t.title.startsWith("[Minimax] ")
        ) {
          newTitle = "無題";
        }

        return {
          ...t,
          content: newContent,
          title: newTitle,
          isModified: !isEmptyUntitled,
        };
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

      const existing = tabsRef.current.find((t) => t.filePath === filePath);
      if (existing) {
        if (!existing.isModified) {
          const freshContent = await readTextFile(filePath);
          setTabs((prev) =>
            prev.map((t) =>
              t.id === existing.id
                ? { ...t, content: freshContent, needsDiskReload: false }
                : t
            )
          );
        } else {
          showNotice("info", `すでに開いているタブへ移動しました（未保存の変更を保持）: ${existing.title}`, 3500);
        }
        setActiveTabId(existing.id);
        return;
      }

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
    } catch (e: unknown) {
      console.error("ファイルを開く際にエラー:", e);
      showNotice("error", `ファイルを開けませんでした: ${getErrorMessage(e)}`, 5000);
    }
  }, [showNotice]);

  const handleSaveAs = useCallback(async (tabId?: string) => {
    const id = tabId || activeTabIdRef.current;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return false;

    try {
      let defaultName: string;
      if (tab.filePath) {
        defaultName = getFileName(tab.filePath);
      } else {
        const firstLine = tab.content.split("\n")[0].trim();
        const sanitized = sanitizeFileName(firstLine);
        defaultName = `${sanitized || "無題"}.txt`;
      }
      const dirPath = tab.filePath ? tab.filePath.split("/").slice(0, -1).join("/") : undefined;
      const defaultPath = dirPath ? `${dirPath}/${defaultName}` : defaultName;
      const filePath = await saveFileDialog(defaultPath);
      if (!filePath) return false;

      await writeTextFile(filePath, tab.content);
      const fileName = getFileName(filePath);
      const lang = getLanguageFromPath(filePath);

      setTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, title: fileName, filePath, language: lang, isModified: false, needsDiskReload: false }
            : t
        )
      );
      showNotice("success", `保存しました: ${fileName}`, 2500);
      return true;
    } catch (e: unknown) {
      console.error("別名保存エラー:", e);
      showNotice("error", `保存に失敗しました: ${getErrorMessage(e)}`, 5000);
      return false;
    }
  }, [showNotice]);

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
        showNotice("error", "ファイルの保存に失敗しました。", 4500);
        return false;
      } catch (e: unknown) {
        console.error("保存エラー:", e);
        showNotice("error", `保存エラー: ${getErrorMessage(e)}`, 5000);
        return false;
      }
    } else {
      return await handleSaveAs(id);
    }
  }, [handleSaveAs, showNotice]);

  const handleExportPdf = useCallback(async () => {
    const id = activeTabIdRef.current;
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;

    try {
      const firstLine = tab.content.split("\n")[0].replace(/^#+\s*/, "").trim();
      const baseName = tab.filePath
        ? getFileName(tab.filePath).replace(/\.(md|txt|markdown)$/i, "")
        : sanitizeFileName(firstLine) || tab.title || "無題";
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
    } catch (e: unknown) {
      console.error("PDFエクスポートエラー:", e);
      showNotice("error", `PDF出力エラー: ${getErrorMessage(e) || "不明なエラー"}`, 5000);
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
      } catch (err: unknown) {
        isTranslatingRef.current = false;
        translationAbortRef.current = null;
        showNotice(
          "error",
          `翻訳エラー: ${getErrorMessage(err) || "翻訳モデルを取得できませんでした"}`,
          6000
        );
        return;
      }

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
      let lastUsedModel = model;
      let rafId: number | null = null;
      let pendingContent: string | null = null;

      const flushPendingContent = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (pendingContent !== null) {
          const contentToApply = pendingContent;
          pendingContent = null;
          setTabs((prev) =>
            prev.map((t) =>
              t.id === targetTabId
                ? { ...t, content: contentToApply, isModified: true }
                : t
            )
          );
        }
      };

      const scheduleLiveContent = (nextContent: string) => {
        pendingContent = nextContent;
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            if (pendingContent !== null) {
              const contentToApply = pendingContent;
              pendingContent = null;
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === targetTabId
                    ? { ...t, content: contentToApply, isModified: true }
                    : t
                )
              );
            }
          });
        }
      };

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
              scheduleLiveContent(joinTranslatedChunks(completedPrefix, liveSanitized));
            },
            onRetryStatus: (retryStatus) => {
              setTranslationState((prev) =>
                prev ? { ...prev, retryStatus } : null
              );
            },
          });

          flushPendingContent();
          lastUsedModel = repairedResult.usedModel;
          if (repairedResult.usedFallbackModel) {
            setTranslationState((prev) =>
              prev ? { ...prev, model: repairedResult.usedModel } : null
            );
          }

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

        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve())
        );

        showNotice(
          "success",
          `翻訳が完了しました (${getDirectionLabel(direction)} / モデル: ${lastUsedModel})`,
          4500
        );
      } catch (err: unknown) {
        flushPendingContent();
        const isAbort = (err instanceof Error && err.name === "AbortError") || abortController.signal.aborted;
        if (isAbort) {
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
            `翻訳エラー: ${getErrorMessage(err) || "不明なエラー"}`,
            6000
          );
        }
      } finally {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
        }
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
      } catch (err: unknown) {
        isGeneratingVideoPromptRef.current = false;
        videoPromptAbortRef.current = null;
        showNotice(
          "error",
          `動画プロンプト生成エラー: ${getErrorMessage(err) || "モデルを取得できませんでした"}`,
          6000
        );
        return;
      }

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
      let rafId: number | null = null;
      let pendingContent: string | null = null;

      const flushPendingContent = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (pendingContent !== null) {
          const contentToApply = pendingContent;
          pendingContent = null;
          setTabs((prev) =>
            prev.map((t) =>
              t.id === targetTabId
                ? { ...t, content: contentToApply, isModified: true }
                : t
            )
          );
        }
      };

      const scheduleLiveContent = (nextContent: string) => {
        pendingContent = nextContent;
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            if (pendingContent !== null) {
              const contentToApply = pendingContent;
              pendingContent = null;
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === targetTabId
                    ? { ...t, content: contentToApply, isModified: true }
                    : t
                )
              );
            }
          });
        }
      };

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
              scheduleLiveContent(joinVideoScenes(completedPrefix, liveFormatted));
            },
          });

          flushPendingContent();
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

        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve())
        );

        showNotice(
          "success",
          `動画プロンプトを生成しました (${scenes.length}シーン / ${getVideoPromptStyleShortLabel(style)} / モデル: ${model})`,
          4500
        );
      } catch (err: unknown) {
        flushPendingContent();
        const isAbort = (err instanceof Error && err.name === "AbortError") || abortController.signal.aborted;
        if (isAbort) {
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
            `動画プロンプト生成エラー: ${getErrorMessage(err) || "不明なエラー"}`,
            6000
          );
        }
      } finally {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
        }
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

  // --- メインプロセスからのメニュー・外部ファイルイベント監視 ---
  useEffect(() => {
    if (typeof window === "undefined") return;
    const electronAPI = window.electronAPI;
    if (!electronAPI || !electronAPI.on) return;

    const unsubNew = electronAPI.on("menu:new-file", handleAddTab);
    const unsubOpen = electronAPI.on("menu:open-file", handleOpenFile);
    const unsubSave = electronAPI.on("menu:save-file", () => { void handleSave(); });
    const unsubSaveAs = electronAPI.on("menu:save-as-file", () => { void handleSaveAs(); });
    const unsubExportPdf = electronAPI.on("menu:export-pdf", handleExportPdf);
    const unsubSearch = electronAPI.on("menu:search", handleSearch);
    const unsubReplace = electronAPI.on("menu:replace", handleReplace);
    const unsubOpenSettings = electronAPI.on("menu:open-settings", () => {
      setSettingsInitialTab("editor");
      setSettingsAutoCheckUpdate(false);
      setSettingsOpen(true);
    });
    const unsubCheckUpdates = electronAPI.on("menu:check-updates", () => {
      setSettingsInitialTab("update");
      setSettingsAutoCheckUpdate(true);
      setSettingsOpen(true);
    });

    const handleOpenExternal = (rawData: unknown) => {
      const data = rawData as ExternalOpenFileData;
      if (!data || !data.filePath) return;

      let targetTabId: string | null = null;
      let keptModifiedTitle: string | null = null;

      setTabs((prev) => {
        const existing = prev.find((t) => t.filePath === data.filePath);
        if (existing) {
          targetTabId = existing.id;
          if (!existing.isModified) {
            return prev.map((t) =>
              t.id === existing.id
                ? {
                    ...t,
                    title: data.fileName,
                    content: data.content,
                    language: getLanguageFromPath(data.filePath),
                    needsDiskReload: false,
                  }
                : t
            );
          }
          keptModifiedTitle = existing.title;
          return prev;
        }

        const newId = generateId();
        targetTabId = newId;
        const newTab: PersistedTabData = {
          id: newId,
          title: data.fileName,
          content: data.content,
          language: getLanguageFromPath(data.filePath),
          filePath: data.filePath,
          isModified: false,
        };
        return [...prev, newTab];
      });

      if (targetTabId) {
        setActiveTabId(targetTabId);
      }
      if (keptModifiedTitle) {
        showNotice("info", `すでに開いているタブへ移動しました（未保存の変更を保持）: ${keptModifiedTitle}`, 3500);
      }
    };

    const unsubExternal = electronAPI.on("open-external-file", handleOpenExternal);

    if (electronAPI.uiReady) electronAPI.uiReady();

    return () => {
      unsubNew();
      unsubOpen();
      unsubSave();
      unsubSaveAs();
      unsubExportPdf();
      unsubSearch();
      unsubReplace();
      unsubOpenSettings();
      unsubCheckUpdates();
      unsubExternal();
    };
  }, [handleAddTab, handleOpenFile, handleSave, handleSaveAs, handleExportPdf, handleSearch, handleReplace, showNotice]);

  // --- ウィンドウタイトルの動的更新 ---
  useEffect(() => {
    const current = tabs.find((t) => t.id === activeTabId);
    if (current) {
      document.title = `${current.title} - AHME`;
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

  if (!isMounted) return null;

  return (
    <div className="flex flex-col h-screen bg-ahme-bg text-white">
      <Header
        onOpenFile={handleOpenFile}
        onSave={() => { void handleSave(); }}
        onSaveAs={() => { void handleSaveAs(); }}
        onExportPdf={handleExportPdf}
        onSearch={handleSearch}
        onReplace={handleReplace}
        onTranslate={handleTranslate}
        isTranslating={translationState !== null}
        onGenerateVideoPrompt={handleGenerateVideoPrompt}
        isGeneratingVideoPrompt={videoPromptState !== null}
        onSettings={() => {
          setSettingsInitialTab("editor");
          setSettingsAutoCheckUpdate(false);
          setSettingsOpen(true);
        }}
        fontSize={settings.fontSize}
        onFontSizeChange={(size) => setSettings((prev) => ({ ...prev, fontSize: size }))}
        aiEnabled={aiEnabled}
        onToggleAi={handleToggleAi}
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

      {/* メインコンテンツ: エディタ + AIパネル (2ペイン・非破壊開閉) */}
      <main className="flex-1 overflow-hidden relative">
        {!panelsMounted ? null : (
          <PanelGroup
            groupRef={panelGroupRef}
            defaultLayout={initialPanelLayout}
            orientation="horizontal"
            id="main-layout"
            onLayoutChanged={handlePanelLayoutChanged}
          >
            <Panel defaultSize="65%" minSize="20%" id="editor-panel">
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
                        setScrollPositions((prev) => ({ ...prev, [activeTab.id]: scrollTop }));
                      }}
                      streamedContent={
                        translationState?.targetTabId === activeTab.id ||
                        videoPromptState?.targetTabId === activeTab.id ||
                        (!activeTab.isModified && activeTab.filePath)
                          ? activeTab.content
                          : undefined
                      }
                      autoScrollStream={
                        translationState?.targetTabId === activeTab.id ||
                        videoPromptState?.targetTabId === activeTab.id
                      }
                      selectedAiModel={selectedAiModel}
                    />
                  )}
                </div>
              </div>
            </Panel>

            <PanelResizeHandle
              id="main-resizer"
              disabled={!aiEnabled}
              className={
                aiEnabled
                  ? "w-1.5 bg-ahme-resizer hover:bg-ahme-resizer-hover transition-colors cursor-col-resize flex items-center justify-center relative z-10"
                  : "w-0 overflow-hidden pointer-events-none"
              }
            >
              {aiEnabled && <div className="h-8 w-px bg-ahme-resizer-handle" />}
            </PanelResizeHandle>

            <Panel
              panelRef={aiPanelRef}
              defaultSize="35%"
              minSize="15%"
              maxSize="80%"
              collapsible
              collapsedSize="0%"
              id="ai-panel"
            >
              <div className={`relative w-full h-full min-w-0 overflow-hidden ${aiEnabled ? "" : "hidden"}`}>
                <div className="absolute inset-0">
                  <AiPanel
                    editorContent={activeTab?.content || ""}
                    currentFilePath={activeTab?.filePath || null}
                    onSelectedModelChange={handleSelectedModelChange}
                  />
                </div>
              </div>
            </Panel>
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
        initialTab={settingsInitialTab}
        autoCheckUpdate={settingsAutoCheckUpdate}
        settings={settings}
        onClose={() => {
          setSettingsOpen(false);
          setSettingsAutoCheckUpdate(false);
        }}
        onSave={setSettings}
        onNotify={showNotice}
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
