export interface ExternalOpenFileData {
    fileName: string;
    content: string;
    filePath: string;
}

export interface PdfExportPayload {
    markdown?: string;
    content?: string;
    html?: string;
    title?: string;
    defaultPath?: string;
}

export interface PdfExportResult {
    success: boolean;
    canceled?: boolean;
    filePath?: string;
    error?: string;
}

export interface EnvSettings {
    envFilePath: string;
    ollamaApiUrl: string;
    tavilyApiKey: string;
    openWebUiUrl: string;
    openWebUiApiKey: string;
}

export interface EnvSaveResult {
    success: boolean;
    envFilePath: string;
}

export interface UpdaterInfo {
    version: string;
    platform: string;
    arch: string;
    isPackaged: boolean;
    githubRepo: string;
    installAppPath: string | null;
    repoPath: string | null;
    hasLocalUpdateScript: boolean;
}

export interface GithubUpdateAsset {
    name: string;
    downloadUrl: string;
    size: number;
}

export interface GithubUpdateCheckResult {
    success: boolean;
    hasRelease?: boolean;
    hasUpdate?: boolean;
    currentVersion: string;
    latestVersion?: string;
    latestTag?: string;
    publishedAt?: string | null;
    releaseUrl?: string;
    releaseNotes?: string;
    asset?: GithubUpdateAsset | null;
    checksumUrl?: string | null;
    message?: string;
    error?: string;
}

export interface UpdateActionResult {
    success: boolean;
    restarting?: boolean;
    error?: string;
    log?: string;
}

export interface UpdateStatusEvent {
    mode: 'github' | 'local';
    phase: 'downloading' | 'verifying' | 'building' | 'restarting' | 'error';
    progress?: number | null;
    message: string;
    log?: string;
}

export interface ElectronAPI {
    openFile: () => Promise<string | null>;
    getSavePath: (defaultPath?: string) => Promise<string | null>;
    saveFile: (content: string, filePath: string) => Promise<boolean>;
    saveAsFile: (content: string, defaultPath?: string) => Promise<string | false>;
    readFile: (path: string) => Promise<string>;
    writeFile: (path: string, content: string) => Promise<boolean>;
    openExternal: (url: string) => Promise<boolean>;
    showContextMenu: () => void;
    uiReady: () => void;
    loadChatHistory: () => Promise<unknown[]>;
    saveChatHistory: (history: unknown[]) => Promise<boolean>;
    exportPdf: (data: PdfExportPayload) => Promise<PdfExportResult>;
    getEnvSettings: () => Promise<EnvSettings>;
    saveEnvSettings: (payload: Partial<Omit<EnvSettings, 'envFilePath'>>) => Promise<EnvSaveResult>;
    getUpdaterInfo: () => Promise<UpdaterInfo>;
    setUpdaterRepoPath: (repoPath: string | null) => Promise<{ success: boolean; repoPath?: string | null; hasLocalUpdateScript?: boolean; error?: string }>;
    browseUpdaterRepoPath: () => Promise<string | null>;
    checkGithubUpdate: () => Promise<GithubUpdateCheckResult>;
    installGithubUpdate: (payload: { downloadUrl: string; assetName: string; checksumUrl?: string | null }) => Promise<UpdateActionResult>;
    runLocalMacUpdate: (payload?: { repoPath?: string | null }) => Promise<UpdateActionResult>;
    on: (channel: string, callback: (...args: unknown[]) => void) => () => void;
    removeListener: (channel: string, callback: (...args: unknown[]) => void) => void;
}

declare global {
    interface Window {
        electronAPI?: ElectronAPI;
    }
}
