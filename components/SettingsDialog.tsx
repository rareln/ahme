"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import {
    RefreshCw,
    Download,
    Hammer,
    FolderOpen,
    Eye,
    EyeOff,
    ExternalLink,
    CheckCircle2,
    AlertCircle,
    Loader2,
} from "lucide-react";
import type {
    EnvSettings,
    GithubUpdateCheckResult,
    UpdateStatusEvent,
    UpdaterInfo,
} from "@/types/electron";

/** 設定データの型定義 */
export interface AppSettings {
    fontSize: number;
    wordWrap: "on" | "off" | "wordWrapColumn";
    theme: "vs-dark" | "vs" | "hc-black" | "violet" | "aurora" | "ember" | "sakura";
    tabSize: number;
}

export type SettingsTab = "editor" | "api" | "update";

/** デフォルト設定 */
export const DEFAULT_SETTINGS: AppSettings = {
    fontSize: 14,
    wordWrap: "on",
    theme: "violet",
    tabSize: 4,
};

interface SettingsDialogProps {
    isOpen: boolean;
    initialTab?: SettingsTab;
    autoCheckUpdate?: boolean;
    settings: AppSettings;
    onClose: () => void;
    onSave: (settings: AppSettings) => void;
    onNotify?: (type: "success" | "info" | "error", message: string) => void;
}

const inputClassName =
    "w-full rounded px-3 py-1.5 text-sm border focus:outline-none " +
    "bg-ahme-dialog-input text-ahme-dialog-title border-ahme-dialog-input-border focus:border-ahme-dialog-focus";

/** select要素用スタイル（ドロップダウンの背景色も統一） */
const selectClassName =
    inputClassName +
    " appearance-none [&>option]:bg-ahme-dialog-input [&>option]:text-ahme-dialog-title";

function clampInt(value: number, min: number, max: number, fallback: number): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.round(value)));
}

/** 設定ダイアログ本体（開くたびにマウントされ初期値を同期） */
function SettingsDialogModal({
    initialTab = "editor",
    autoCheckUpdate = false,
    settings,
    onClose,
    onSave,
    onNotify,
}: Omit<SettingsDialogProps, "isOpen">) {
    const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
    const [localSettings, setLocalSettings] = useState<AppSettings>(settings);

    useEffect(() => {
        setActiveTab(initialTab);
    }, [initialTab]);

    // --- AI・API 接続設定 (.env) ---
    const [envLoaded, setEnvLoaded] = useState(false);
    const [envSettings, setEnvSettings] = useState<EnvSettings>({
        envFilePath: "",
        ollamaApiUrl: "http://localhost:11434",
        tavilyApiKey: "",
        openWebUiUrl: "",
        openWebUiApiKey: "",
    });
    const [showTavilyKey, setShowTavilyKey] = useState(false);
    const [showOpenWebUiKey, setShowOpenWebUiKey] = useState(false);
    const [isSaving, setIsSaving] = useState(false);

    // --- アップデート関連 ---
    const [updaterInfo, setUpdaterInfo] = useState<UpdaterInfo | null>(null);
    const [repoPathInput, setRepoPathInput] = useState("");
    const [repoPathStatus, setRepoPathStatus] = useState<{ type: "ok" | "error"; text: string } | null>(null);
    const [isCheckingGithub, setIsCheckingGithub] = useState(false);
    const [githubCheck, setGithubCheck] = useState<GithubUpdateCheckResult | null>(null);
    const [isUpdating, setIsUpdating] = useState(false);
    const [updateStatus, setUpdateStatus] = useState<UpdateStatusEvent | null>(null);
    const [updateLogs, setUpdateLogs] = useState("");
    const logBoxRef = useRef<HTMLPreElement | null>(null);

    const handleCheckGithub = useCallback(async () => {
        const api = window.electronAPI;
        if (!api?.checkGithubUpdate) return;
        setIsCheckingGithub(true);
        try {
            const res = await api.checkGithubUpdate();
            setGithubCheck(res);
        } catch (err) {
            setGithubCheck({
                success: false,
                currentVersion: updaterInfo?.version ?? "0.0.0",
                error: err instanceof Error ? err.message : String(err),
            });
        } finally {
            setIsCheckingGithub(false);
        }
    }, [updaterInfo?.version]);

    // 初期データ読み込み
    useEffect(() => {
        const api = window.electronAPI;
        if (!api) return;

        if (api.getEnvSettings) {
            api.getEnvSettings()
                .then((data) => {
                    setEnvSettings(data);
                    setEnvLoaded(true);
                })
                .catch((err) => console.error("Failed to load env settings:", err));
        }

        if (api.getUpdaterInfo) {
            api.getUpdaterInfo()
                .then((info) => {
                    setUpdaterInfo(info);
                    setRepoPathInput(info.repoPath || "");
                })
                .catch((err) => console.error("Failed to load updater info:", err));
        }
    }, []);

    // メニュー「アップデートを確認...」から開かれた場合は自動で最新チェックを実行
    useEffect(() => {
        if (autoCheckUpdate && activeTab === "update") {
            void handleCheckGithub();
        }
    }, [autoCheckUpdate, activeTab, handleCheckGithub]);

    // メインプロセスからのアップデート進捗イベント購読
    useEffect(() => {
        const api = window.electronAPI;
        if (!api?.on) return;

        const unsub = api.on("updater:status", (raw) => {
            const evt = raw as UpdateStatusEvent;
            if (!evt) return;
            setUpdateStatus(evt);
            if (evt.log) {
                setUpdateLogs((prev) => (prev + evt.log).slice(-12000));
            }
            if (evt.phase === "error") {
                setIsUpdating(false);
            }
        });

        return () => {
            unsub();
        };
    }, []);

    useEffect(() => {
        if (logBoxRef.current) {
            logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
        }
    }, [updateLogs]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape" && !isUpdating) {
                e.preventDefault();
                onClose();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [onClose, isUpdating]);

    const handleSave = async () => {
        setIsSaving(true);
        try {
            onSave({
                ...localSettings,
                fontSize: clampInt(localSettings.fontSize, 10, 32, DEFAULT_SETTINGS.fontSize),
                tabSize: clampInt(localSettings.tabSize, 2, 8, DEFAULT_SETTINGS.tabSize),
            });

            if (envLoaded && window.electronAPI?.saveEnvSettings) {
                await window.electronAPI.saveEnvSettings({
                    ollamaApiUrl: envSettings.ollamaApiUrl,
                    tavilyApiKey: envSettings.tavilyApiKey,
                    openWebUiUrl: envSettings.openWebUiUrl,
                    openWebUiApiKey: envSettings.openWebUiApiKey,
                });
            }

            onNotify?.("success", "設定を保存しました（AI・API接続設定は即時反映されます）");
            onClose();
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            onNotify?.("error", `設定の保存に失敗しました: ${msg}`);
        } finally {
            setIsSaving(false);
        }
    };

    const handleSaveRepoPath = async (overridePath?: string) => {
        const api = window.electronAPI;
        if (!api?.setUpdaterRepoPath) return;
        const target = typeof overridePath === "string" ? overridePath : repoPathInput;
        const res = await api.setUpdaterRepoPath(target);
        if (res.success) {
            setRepoPathStatus({
                type: "ok",
                text: res.repoPath ? "ローカルリポジトリパスを保存しました" : "パス設定をクリアしました",
            });
            setUpdaterInfo((prev) =>
                prev
                    ? {
                          ...prev,
                          repoPath: res.repoPath ?? null,
                          hasLocalUpdateScript: Boolean(res.hasLocalUpdateScript),
                      }
                    : prev
            );
        } else {
            setRepoPathStatus({
                type: "error",
                text: res.error || "パスの保存に失敗しました",
            });
        }
    };

    const handleBrowseRepo = async () => {
        const api = window.electronAPI;
        if (!api?.browseUpdaterRepoPath) return;
        const picked = await api.browseUpdaterRepoPath();
        if (picked) {
            setRepoPathInput(picked);
            await handleSaveRepoPath(picked);
        }
    };

    const handleInstallFromGithub = async () => {
        const api = window.electronAPI;
        if (!api?.installGithubUpdate || !githubCheck?.asset) return;
        setIsUpdating(true);
        setUpdateLogs("");
        setUpdateStatus({
            mode: "github",
            phase: "downloading",
            progress: 0,
            message: "アップデートを開始しています...",
        });
        const res = await api.installGithubUpdate({
            downloadUrl: githubCheck.asset.downloadUrl,
            assetName: githubCheck.asset.name,
            checksumUrl: githubCheck.checksumUrl,
        });
        if (!res.success) {
            setIsUpdating(false);
            setUpdateStatus({
                mode: "github",
                phase: "error",
                message: res.error || "アップデートに失敗しました",
            });
        }
    };

    const handleRunLocalBuild = async () => {
        const api = window.electronAPI;
        if (!api?.runLocalMacUpdate) return;
        setIsUpdating(true);
        setUpdateLogs("");
        setUpdateStatus({
            mode: "local",
            phase: "building",
            message: "ローカルリポジトリからビルド＆更新を実行しています...",
        });
        const res = await api.runLocalMacUpdate({ repoPath: repoPathInput || updaterInfo?.repoPath });
        if (!res.success) {
            setIsUpdating(false);
            setUpdateStatus({
                mode: "local",
                phase: "error",
                message: res.error || "ローカルビルド更新に失敗しました",
            });
        }
    };

    const isMac = updaterInfo?.platform === "darwin";

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
            onClick={() => {
                if (!isUpdating) onClose();
            }}
        >
            <div
                className="bg-ahme-dialog border border-ahme-dialog-border rounded-lg shadow-2xl w-[560px] max-w-full max-h-[88vh] flex flex-col overflow-hidden"
                onClick={(e) => e.stopPropagation()}
            >
                {/* ヘッダー＆タブ */}
                <div className="px-6 pt-5 pb-3 border-b border-ahme-dialog-border">
                    <h2 className="text-lg font-bold text-ahme-dialog-title mb-3">⚙️ 設定</h2>
                    <div className="flex gap-1.5">
                        {(
                            [
                                { id: "editor", label: "エディタ" },
                                { id: "api", label: "AI・API接続" },
                                { id: "update", label: "アップデート" },
                            ] as { id: SettingsTab; label: string }[]
                        ).map((tab) => (
                            <button
                                key={tab.id}
                                onClick={() => setActiveTab(tab.id)}
                                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                                    activeTab === tab.id
                                        ? "bg-ahme-dialog-btn text-white"
                                        : "text-ahme-text-secondary hover:text-white hover:bg-ahme-dialog-btn-muted"
                                }`}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </div>
                </div>

                {/* コンテンツエリア */}
                <div className="px-6 py-4 overflow-y-auto flex-1">
                    {activeTab === "editor" && (
                        <div>
                            <div className="mb-4">
                                <label className="block text-sm text-ahme-text-secondary mb-1">
                                    フォントサイズ (10〜32)
                                </label>
                                <input
                                    type="number"
                                    min={10}
                                    max={32}
                                    value={localSettings.fontSize}
                                    onChange={(e) =>
                                        setLocalSettings({
                                            ...localSettings,
                                            fontSize: Number(e.target.value),
                                        })
                                    }
                                    className={inputClassName}
                                />
                            </div>

                            <div className="mb-4">
                                <label className="block text-sm text-ahme-text-secondary mb-1">テーマ</label>
                                <select
                                    value={localSettings.theme}
                                    onChange={(e) =>
                                        setLocalSettings({
                                            ...localSettings,
                                            theme: e.target.value as AppSettings["theme"],
                                        })
                                    }
                                    className={selectClassName}
                                >
                                    <option value="violet">AHME</option>
                                    <option value="aurora">🌌 ミッドナイトオーロラ</option>
                                    <option value="ember">🔥 ウォームエンバー</option>
                                    <option value="sakura">🌸 桜夜</option>
                                    <option value="vs-dark">ダーク</option>
                                    <option value="vs">ライト</option>
                                    <option value="hc-black">ハイコントラスト</option>
                                </select>
                            </div>

                            <div className="mb-4">
                                <label className="block text-sm text-ahme-text-secondary mb-1">行の折り返し</label>
                                <select
                                    value={localSettings.wordWrap}
                                    onChange={(e) =>
                                        setLocalSettings({
                                            ...localSettings,
                                            wordWrap: e.target.value as AppSettings["wordWrap"],
                                        })
                                    }
                                    className={selectClassName}
                                >
                                    <option value="on">する</option>
                                    <option value="off">しない</option>
                                </select>
                            </div>

                            <div className="mb-2">
                                <label className="block text-sm text-ahme-text-secondary mb-1">
                                    タブサイズ (2〜8)
                                </label>
                                <input
                                    type="number"
                                    min={2}
                                    max={8}
                                    value={localSettings.tabSize}
                                    onChange={(e) =>
                                        setLocalSettings({
                                            ...localSettings,
                                            tabSize: Number(e.target.value),
                                        })
                                    }
                                    className={inputClassName}
                                />
                            </div>
                        </div>
                    )}

                    {activeTab === "api" && (
                        <div className="space-y-4">
                            <p className="text-xs text-ahme-text-muted leading-relaxed">
                                単体アプリ（AHME.app）でも設定が引き継がれるよう、ユーザーデータフォルダ内の{" "}
                                <code className="px-1 py-0.5 rounded bg-ahme-surface text-ahme-text-primary">.env</code>{" "}
                                に安全に保存され、再起動なしで即座に反映されます。
                            </p>

                            <div>
                                <label className="block text-sm text-ahme-text-secondary mb-1">
                                    Ollama API URL
                                </label>
                                <input
                                    type="text"
                                    value={envSettings.ollamaApiUrl}
                                    onChange={(e) =>
                                        setEnvSettings({ ...envSettings, ollamaApiUrl: e.target.value })
                                    }
                                    placeholder="http://localhost:11434"
                                    className={inputClassName}
                                />
                            </div>

                            <div>
                                <label className="block text-sm text-ahme-text-secondary mb-1">
                                    Tavily API キー（Web検索用・任意）
                                </label>
                                <div className="relative">
                                    <input
                                        type={showTavilyKey ? "text" : "password"}
                                        value={envSettings.tavilyApiKey}
                                        onChange={(e) =>
                                            setEnvSettings({ ...envSettings, tavilyApiKey: e.target.value })
                                        }
                                        placeholder="tvly-..."
                                        className={`${inputClassName} pr-9`}
                                    />
                                    <button
                                        type="button"
                                        onClick={() => setShowTavilyKey((v) => !v)}
                                        className="absolute right-2 top-1/2 -translate-y-1/2 text-ahme-text-muted hover:text-white p-1"
                                        title={showTavilyKey ? "隠す" : "表示"}
                                    >
                                        {showTavilyKey ? <EyeOff size={15} /> : <Eye size={15} />}
                                    </button>
                                </div>
                            </div>

                            <div className="pt-2 border-t border-ahme-dialog-border/60 space-y-3">
                                <div className="text-xs font-semibold text-ahme-text-muted">
                                    Open WebUI 連携（任意）
                                </div>
                                <div>
                                    <label className="block text-xs text-ahme-text-secondary mb-1">
                                        Open WebUI URL
                                    </label>
                                    <input
                                        type="text"
                                        value={envSettings.openWebUiUrl}
                                        onChange={(e) =>
                                            setEnvSettings({ ...envSettings, openWebUiUrl: e.target.value })
                                        }
                                        placeholder="http://localhost:3000/api"
                                        className={inputClassName}
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs text-ahme-text-secondary mb-1">
                                        Open WebUI API キー
                                    </label>
                                    <div className="relative">
                                        <input
                                            type={showOpenWebUiKey ? "text" : "password"}
                                            value={envSettings.openWebUiApiKey}
                                            onChange={(e) =>
                                                setEnvSettings({
                                                    ...envSettings,
                                                    openWebUiApiKey: e.target.value,
                                                })
                                            }
                                            placeholder="sk-..."
                                            className={`${inputClassName} pr-9`}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => setShowOpenWebUiKey((v) => !v)}
                                            className="absolute right-2 top-1/2 -translate-y-1/2 text-ahme-text-muted hover:text-white p-1"
                                            title={showOpenWebUiKey ? "隠す" : "表示"}
                                        >
                                            {showOpenWebUiKey ? <EyeOff size={15} /> : <Eye size={15} />}
                                        </button>
                                    </div>
                                </div>
                            </div>

                            {envSettings.envFilePath && (
                                <div className="text-[11px] text-ahme-text-faint break-all">
                                    保存先: {envSettings.envFilePath}
                                </div>
                            )}
                        </div>
                    )}

                    {activeTab === "update" && (
                        <div className="space-y-4">
                            {/* バージョン情報 */}
                            <div className="p-3 rounded-md bg-ahme-surface/70 border border-ahme-dialog-border flex items-center justify-between text-xs">
                                <div>
                                    <div className="font-semibold text-ahme-dialog-title">
                                        AHME v{updaterInfo?.version ?? "0.1.0"}
                                    </div>
                                    <div className="text-ahme-text-muted mt-0.5">
                                        環境: {updaterInfo?.platform ?? "-"} / {updaterInfo?.arch ?? "-"}{" "}
                                        {updaterInfo?.isPackaged ? "（単体アプリ）" : "（開発モード）"}
                                    </div>
                                    {updaterInfo?.installAppPath && (
                                        <div className="text-[11px] text-ahme-text-faint mt-0.5">
                                            更新先: {updaterInfo.installAppPath}
                                        </div>
                                    )}
                                </div>
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (updaterInfo?.githubRepo && window.electronAPI?.openExternal) {
                                            void window.electronAPI.openExternal(
                                                `https://github.com/${updaterInfo.githubRepo}/releases`
                                            );
                                        }
                                    }}
                                    className="flex items-center gap-1 px-2.5 py-1.5 rounded text-ahme-text-secondary hover:text-white hover:bg-ahme-dialog-btn-muted transition-colors"
                                >
                                    <span>Releases</span>
                                    <ExternalLink size={12} />
                                </button>
                            </div>

                            {/* 方法1: GitHub Releases から更新 */}
                            <div className="p-3.5 rounded-md border border-ahme-dialog-border space-y-2.5">
                                <div className="flex items-center justify-between gap-2">
                                    <div>
                                        <div className="text-sm font-semibold text-ahme-dialog-title">
                                            GitHub Releases から更新（推奨・数秒）
                                        </div>
                                        <div className="text-[11px] text-ahme-text-muted">
                                            ビルド済みアプリを取得して自動差し替え・再起動します
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        disabled={isCheckingGithub || isUpdating}
                                        onClick={() => {
                                            void handleCheckGithub();
                                        }}
                                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-ahme-dialog-btn hover:bg-ahme-dialog-btn-hover disabled:opacity-50 text-white transition-colors shrink-0"
                                    >
                                        <RefreshCw
                                            size={13}
                                            className={isCheckingGithub ? "animate-spin" : ""}
                                        />
                                        <span>{isCheckingGithub ? "確認中..." : "最新を確認"}</span>
                                    </button>
                                </div>

                                {githubCheck && (
                                    <div className="text-xs rounded p-2.5 bg-ahme-surface/60 border border-ahme-dialog-border/70 space-y-2">
                                        {!githubCheck.success ? (
                                            <div className="flex items-start gap-2 text-red-300">
                                                <AlertCircle size={14} className="shrink-0 mt-0.5" />
                                                <span>{githubCheck.error || "確認に失敗しました"}</span>
                                            </div>
                                        ) : !githubCheck.hasRelease ? (
                                            <div className="text-ahme-text-secondary">
                                                {githubCheck.message}
                                            </div>
                                        ) : (
                                            <>
                                                <div className="flex items-center justify-between gap-2">
                                                    <div className="flex items-center gap-1.5">
                                                        <CheckCircle2
                                                            size={14}
                                                            className={
                                                                githubCheck.hasUpdate
                                                                    ? "text-ahme-primary-text"
                                                                    : "text-emerald-400"
                                                            }
                                                        />
                                                        <span className="font-semibold text-ahme-dialog-title">
                                                            {githubCheck.hasUpdate
                                                                ? `新しいバージョン ${githubCheck.latestTag} が利用可能です`
                                                                : `最新バージョン (${githubCheck.latestTag}) を使用中です`}
                                                        </span>
                                                    </div>
                                                </div>

                                                {githubCheck.asset ? (
                                                    <div className="flex items-center justify-between gap-2 pt-1">
                                                        <span className="text-[11px] text-ahme-text-muted truncate">
                                                            {githubCheck.asset.name} (
                                                            {(githubCheck.asset.size / 1048576).toFixed(1)} MB)
                                                        </span>
                                                        <button
                                                            type="button"
                                                            disabled={!isMac || isUpdating}
                                                            onClick={() => {
                                                                void handleInstallFromGithub();
                                                            }}
                                                            title={
                                                                isMac
                                                                    ? "ダウンロードして自動更新・再起動します"
                                                                    : "1クリック自動適用は macOS 専用です"
                                                            }
                                                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white transition-colors shrink-0"
                                                        >
                                                            <Download size={13} />
                                                            <span>
                                                                {githubCheck.hasUpdate
                                                                    ? "1クリックで更新"
                                                                    : "再インストール"}
                                                            </span>
                                                        </button>
                                                    </div>
                                                ) : (
                                                    <div className="text-[11px] text-amber-300">
                                                        現在の CPU ({updaterInfo?.arch}) に対応する Mac 用 ZIP アセットが見つかりませんでした。
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* 方法2: ローカルリポジトリからビルド＆更新 */}
                            <div className="p-3.5 rounded-md border border-ahme-dialog-border space-y-2.5">
                                <div>
                                    <div className="text-sm font-semibold text-ahme-dialog-title">
                                        ローカルリポジトリからビルド＆更新（開発者向け）
                                    </div>
                                    <div className="text-[11px] text-ahme-text-muted">
                                        <code className="px-1 rounded bg-ahme-surface">scripts/update-mac.sh</code>{" "}
                                        を実行し、git pull → ビルド → /Applications/AHME.app 更新まで全自動で行います
                                    </div>
                                </div>

                                <div className="flex gap-1.5">
                                    <input
                                        type="text"
                                        value={repoPathInput}
                                        onChange={(e) => setRepoPathInput(e.target.value)}
                                        placeholder="/Users/.../ahme"
                                        className={`${inputClassName} text-xs`}
                                    />
                                    <button
                                        type="button"
                                        disabled={isUpdating}
                                        onClick={() => {
                                            void handleBrowseRepo();
                                        }}
                                        className="px-2.5 py-1.5 rounded border border-ahme-dialog-input-border text-ahme-text-secondary hover:text-white hover:bg-ahme-dialog-btn-muted transition-colors shrink-0"
                                        title="リポジトリフォルダを選択"
                                    >
                                        <FolderOpen size={15} />
                                    </button>
                                    <button
                                        type="button"
                                        disabled={isUpdating}
                                        onClick={() => {
                                            void handleSaveRepoPath();
                                        }}
                                        className="px-2.5 py-1.5 text-xs rounded bg-ahme-dialog-btn-muted hover:bg-ahme-dialog-btn text-white transition-colors shrink-0"
                                    >
                                        設定
                                    </button>
                                </div>

                                {repoPathStatus && (
                                    <div
                                        className={`text-[11px] ${
                                            repoPathStatus.type === "ok"
                                                ? "text-emerald-400"
                                                : "text-red-300"
                                        }`}
                                    >
                                        {repoPathStatus.text}
                                    </div>
                                )}

                                <div className="flex items-center justify-between gap-2 pt-1">
                                    {!isMac ? (
                                        <span className="text-[11px] text-ahme-text-faint">
                                            ※ このボタンは macOS 環境でのみ有効です
                                        </span>
                                    ) : (
                                        <span className="text-[11px] text-ahme-text-faint">
                                            最新コミットを即座にビルド反映
                                        </span>
                                    )}
                                    <button
                                        type="button"
                                        disabled={!isMac || isUpdating || !repoPathInput.trim()}
                                        onClick={() => {
                                            void handleRunLocalBuild();
                                        }}
                                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded bg-ahme-dialog-btn hover:bg-ahme-dialog-btn-hover disabled:opacity-50 text-white transition-colors shrink-0"
                                    >
                                        {isUpdating && updateStatus?.mode === "local" ? (
                                            <Loader2 size={13} className="animate-spin" />
                                        ) : (
                                            <Hammer size={13} />
                                        )}
                                        <span>ローカルからビルド＆更新</span>
                                    </button>
                                </div>
                            </div>

                            {/* 進捗ステータス・ビルドログ */}
                            {updateStatus && (
                                <div className="p-3 rounded-md bg-ahme-surface/80 border border-ahme-dialog-border space-y-2 text-xs">
                                    <div className="flex items-center gap-2">
                                        {updateStatus.phase === "error" ? (
                                            <AlertCircle size={14} className="text-red-400 shrink-0" />
                                        ) : (
                                            <Loader2
                                                size={14}
                                                className="animate-spin text-ahme-primary-text shrink-0"
                                            />
                                        )}
                                        <span
                                            className={
                                                updateStatus.phase === "error"
                                                    ? "text-red-300 font-medium"
                                                    : "text-ahme-dialog-title font-medium"
                                            }
                                        >
                                            {updateStatus.message}
                                        </span>
                                    </div>

                                    {typeof updateStatus.progress === "number" && (
                                        <div className="w-full h-1.5 bg-ahme-dialog rounded-full overflow-hidden">
                                            <div
                                                className="h-full bg-ahme-primary transition-all duration-200"
                                                style={{ width: `${updateStatus.progress}%` }}
                                            />
                                        </div>
                                    )}

                                    {updateLogs && (
                                        <pre
                                            ref={logBoxRef}
                                            className="max-h-36 overflow-auto p-2 rounded bg-black/40 text-[11px] text-ahme-text-secondary font-mono whitespace-pre-wrap break-all"
                                        >
                                            {updateLogs}
                                        </pre>
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* フッターボタン */}
                <div className="px-6 py-3.5 border-t border-ahme-dialog-border flex justify-end gap-2">
                    <button
                        type="button"
                        disabled={isUpdating}
                        onClick={onClose}
                        className="px-4 py-1.5 text-sm text-ahme-text-secondary hover:text-white rounded hover:bg-ahme-dialog-btn-muted disabled:opacity-50 transition-colors"
                    >
                        {activeTab === "update" ? "閉じる" : "キャンセル"}
                    </button>
                    {activeTab !== "update" && (
                        <button
                            type="button"
                            disabled={isSaving || isUpdating}
                            onClick={() => {
                                void handleSave();
                            }}
                            className="px-4 py-1.5 text-sm bg-ahme-dialog-btn hover:bg-ahme-dialog-btn-hover disabled:opacity-50 text-white rounded transition-colors"
                        >
                            {isSaving ? "保存中..." : "保存"}
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}

/** 設定ダイアログ（全ラベル日本語） */
export default function SettingsDialog({
    isOpen,
    initialTab = "editor",
    autoCheckUpdate = false,
    settings,
    onClose,
    onSave,
    onNotify,
}: SettingsDialogProps) {
    if (!isOpen) return null;
    return (
        <SettingsDialogModal
            initialTab={initialTab}
            autoCheckUpdate={autoCheckUpdate}
            settings={settings}
            onClose={onClose}
            onSave={onSave}
            onNotify={onNotify}
        />
    );
}
