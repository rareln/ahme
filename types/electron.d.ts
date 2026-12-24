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
    on: (channel: string, callback: (...args: unknown[]) => void) => () => void;
    removeListener: (channel: string, callback: (...args: unknown[]) => void) => void;
}

declare global {
    interface Window {
        electronAPI?: ElectronAPI;
    }
}
