const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (cb) => ipcRenderer.on(channel, (_e, ...args) => cb(...args));

contextBridge.exposeInMainWorld('folio', {
  createPty: (opts) => ipcRenderer.invoke('pty:create', opts),
  write: (id, data) => ipcRenderer.send('pty:write', id, data),
  ack: (id, chars) => ipcRenderer.send('pty:ack', id, chars),
  resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  closeTabs: (ids) => ipcRenderer.invoke('pty:close', ids),
  info: (ids, withCwd) => ipcRenderer.invoke('pty:info', ids, withCwd),
  saveLayout: (layout) => ipcRenderer.send('session:layout', layout),
  takeRestore: () => ipcRenderer.invoke('session:take-restore'),

  openExternal: (url) => ipcRenderer.send('open-external', url),
  openPreview: (id, uri) => ipcRenderer.invoke('preview:open', id, uri),
  closePreview: (id) => ipcRenderer.send('preview:close', id),
  closeWindow: () => ipcRenderer.send('window:close'),
  bell: () => ipcRenderer.send('bell'),
  contextMenu: (kind, tabId) => ipcRenderer.send('context-menu', kind, tabId),
  pathForFile: (file) => webUtils.getPathForFile(file), // '' for data with no file behind it

  onData: on('pty:data'),
  onExit: on('pty:exit'),
  onMenu: on('menu'),
  onTheme: on('theme'),
});
