'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('packageHub', {
  getEnvironment: () => ipcRenderer.invoke('env:get'),
  getCatalog: () => ipcRenderer.invoke('catalog:get'),
  searchPackages: (query, source = 'all') => ipcRenderer.invoke('packages:search', { query, source }),
  listInstalled: (source = 'all') => ipcRenderer.invoke('packages:installed', { source }),
  getDetails: (source, id) => ipcRenderer.invoke('packages:details', { source, id }),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (next) => ipcRenderer.invoke('settings:save', next),
  runAction: (payload) => ipcRenderer.invoke('packages:action', payload),
  cancelJob: (jobId) => ipcRenderer.invoke('packages:cancel', jobId),
  probeUrl: (url) => ipcRenderer.invoke('downloader:probe', url),
  startDownload: (payload) => ipcRenderer.invoke('downloader:start', payload),
  listDownloads: () => ipcRenderer.invoke('downloader:list'),
  pauseDownload: (dlId) => ipcRenderer.invoke('downloader:pause', dlId),
  resumeDownload: (dlId) => ipcRenderer.invoke('downloader:resume', dlId),
  cancelDownload: (dlId) => ipcRenderer.invoke('downloader:cancel', dlId),
  removeDownload: (dlId) => ipcRenderer.invoke('downloader:remove', dlId),
  revealFile: (filePath) => ipcRenderer.invoke('shell:reveal', filePath),
  exportBundle: (packages) => ipcRenderer.invoke('bundle:export', packages),
  importBundle: () => ipcRenderer.invoke('bundle:import'),
  onPackageEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('packages:event', listener);
    return () => ipcRenderer.removeListener('packages:event', listener);
  },
  onDownloadEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('downloader:event', listener);
    return () => ipcRenderer.removeListener('downloader:event', listener);
  },
});
