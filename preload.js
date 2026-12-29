const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_RECEIVE_CHANNELS = new Set([
    'menu:new-file',
    'menu:open-file',
    'menu:save-file',
    'menu:save-as-file',
    'menu:export-pdf',
    'menu:undo',
    'menu:redo',
    'menu:search',
    'menu:replace',
    'menu:open-settings',
    'menu:check-updates',
    'open-external-file',
    'updater:status',
]);

// channel -> Map<originalCallback, wrappedListener>
const listenerMap = new Map();

contextBridge.exposeInMainWorld('electronAPI', {
    openFile: () => ipcRenderer.invoke('dialog:openFile'),
    getSavePath: (defaultPath) => ipcRenderer.invoke('dialog:getSavePath', { defaultPath }),
    saveFile: (content, filePath) => ipcRenderer.invoke('dialog:saveFile', { content, filePath }),
    saveAsFile: (content, defaultPath) => ipcRenderer.invoke('dialog:saveAsFile', { content, defaultPath }),
    readFile: (filePath) => ipcRenderer.invoke('fs:readFile', filePath),
    writeFile: (filePath, content) => ipcRenderer.invoke('fs:writeFile', { path: filePath, content }),
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
    showContextMenu: () => ipcRenderer.send('show-context-menu'),
    uiReady: () => ipcRenderer.send('ui-ready'),
    loadChatHistory: () => ipcRenderer.invoke('chat:loadHistory'),
    saveChatHistory: (history) => ipcRenderer.invoke('chat:saveHistory', history),
    exportPdf: (data) => ipcRenderer.invoke('export-pdf', data),
    getEnvSettings: () => ipcRenderer.invoke('env:getSettings'),
    saveEnvSettings: (payload) => ipcRenderer.invoke('env:saveSettings', payload),
    getUpdaterInfo: () => ipcRenderer.invoke('updater:getInfo'),
    setUpdaterRepoPath: (repoPath) => ipcRenderer.invoke('updater:setRepoPath', repoPath),
    browseUpdaterRepoPath: () => ipcRenderer.invoke('updater:browseRepoPath'),
    checkGithubUpdate: () => ipcRenderer.invoke('updater:checkGithub'),
    installGithubUpdate: (payload) => ipcRenderer.invoke('updater:installFromGithub', payload),
    runLocalMacUpdate: (payload) => ipcRenderer.invoke('updater:runLocalBuild', payload),
    on: (channel, callback) => {
        if (!ALLOWED_RECEIVE_CHANNELS.has(channel) || typeof callback !== 'function') {
            return () => {};
        }
        const subscription = (_event, ...args) => callback(...args);
        if (!listenerMap.has(channel)) {
            listenerMap.set(channel, new Map());
        }
        listenerMap.get(channel).set(callback, subscription);
        ipcRenderer.on(channel, subscription);
        return () => {
            ipcRenderer.removeListener(channel, subscription);
            listenerMap.get(channel)?.delete(callback);
        };
    },
    removeListener: (channel, callback) => {
        if (!ALLOWED_RECEIVE_CHANNELS.has(channel)) return;
        const channelListeners = listenerMap.get(channel);
        const subscription = channelListeners?.get(callback);
        if (subscription) {
            ipcRenderer.removeListener(channel, subscription);
            channelListeners.delete(callback);
        }
    },
});
