const { contextBridge, ipcRenderer, webUtils } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');

contextBridge.exposeInMainWorld('api', {
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  readFile: async (p) => {
    const b = await fs.promises.readFile(p);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
  loadPlaylist: () => ipcRenderer.invoke('playlist:load'),
  savePlaylist: (data) => ipcRenderer.invoke('playlist:save', data),
  fileExists: (p) => ipcRenderer.invoke('file:exists', p),
  fileURL: (p) => pathToFileURL(p).href,
  libraryManifest: () => ipcRenderer.invoke('library:manifest'),
  downloadOfficial: (url, filename) => ipcRenderer.invoke('library:downloadOfficial', { url, filename }),
  joinPath: (...parts) => path.join(...parts),
  pathForFile: (file) => webUtils.getPathForFile(file),
  basename: (p) => path.basename(p),
});
