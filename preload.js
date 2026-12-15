const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nudge', {
  plan: (text, key) => ipcRenderer.invoke('plan', { text, key }),
  say: (prompt, key) => ipcRenderer.invoke('say', { prompt, key }),
  fetchIcs: (url) => ipcRenderer.invoke('ics', url),
  hide: () => ipcRenderer.send('hide'),
  minimize: () => ipcRenderer.send('minimize'),
  notify: (title, body) => ipcRenderer.send('notify', { title, body }),
  onCapture: (fn) => ipcRenderer.on('capture', fn),
});
