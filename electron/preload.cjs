const { contextBridge, ipcRenderer } = require('electron');

// Keep every privileged Electron operation behind this isolated bridge.
// The renderer must never access ipcRenderer or Node.js directly.
const brahmastraAPI = Object.freeze({
  bridgeReady: true,
  ping: () => ipcRenderer.invoke('bridge:ping'),
  minimize: () => ipcRenderer.send('window:minimize'),
  hide: () => ipcRenderer.send('window:close'),
  captureScreen: () => ipcRenderer.invoke('screen:capture'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', String(text ?? '')),
  setCaptureExclusion: (enabled) => ipcRenderer.invoke('window:set-capture-exclusion', Boolean(enabled)),
  onShortcutAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('shortcut:action', listener);
    return () => ipcRenderer.removeListener('shortcut:action', listener);
  }
});

contextBridge.exposeInMainWorld('brahmastra', brahmastraAPI);
