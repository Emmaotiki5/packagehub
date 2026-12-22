'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('packageHub', {
  getEnvironment: () => ipcRenderer.invoke('env:get'),
  getCatalog: () => ipcRenderer.invoke('catalog:get'),
  searchPackages: (query, source = 'all') => ipcRenderer.invoke('packages:search', { query, source }),
  listInstalled: (source = 'all') => ipcRenderer.invoke('packages:installed', { source }),
  getDetails: (source, id) => ipcRenderer.invoke('packages:details', { source, id }),
  runAction: (payload) => ipcRenderer.invoke('packages:action', payload),
  cancelJob: (jobId) => ipcRenderer.invoke('packages:cancel', jobId),
  exportBundle: (packages) => ipcRenderer.invoke('bundle:export', packages),
  importBundle: () => ipcRenderer.invoke('bundle:import'),
  onPackageEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('packages:event', listener);
    return () => ipcRenderer.removeListener('packages:event', listener);
  },
});
