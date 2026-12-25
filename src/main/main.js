'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { PackageService } = require('./packageService');
const { CATEGORIES, CURATED_APPS } = require('./catalog');

let mainWindow = null;
const packageService = new PackageService();

const DEFAULT_SETTINGS = {
  acceleratedWinget: true,
  connections: 8,
};

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch (_) {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(next) {
  const merged = { ...loadSettings(), ...next };
  fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
  fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#111318',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#111318',
      symbolColor: '#e4e7ee',
      height: 40,
    },
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpc() {
  ipcMain.handle('env:get', async () => packageService.getEnvironment());

  ipcMain.handle('catalog:get', () => ({
    categories: CATEGORIES,
    apps: CURATED_APPS,
  }));

  ipcMain.handle('packages:search', async (_event, { query, source }) => {
    return packageService.search(query, source);
  });

  ipcMain.handle('packages:installed', async (_event, { source }) => {
    return packageService.listInstalled(source);
  });

  ipcMain.handle('packages:details', async (_event, { source, id }) => {
    return packageService.getDetails(source, id);
  });

  ipcMain.handle('settings:get', () => loadSettings());
  ipcMain.handle('settings:save', (_event, next) => saveSettings(next));

  ipcMain.handle('packages:action', async (_event, payload) => {
    const settings = loadSettings();
    const send = (channel, evt) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, evt);
      }
    };
    return packageService.startJob(
      {
        ...payload,
        accelerated: payload.accelerated ?? settings.acceleratedWinget,
        connections: payload.connections ?? settings.connections,
      },
      (evt) => send('packages:event', evt),
      (evt) => send('downloader:event', evt)
    );
  });

  ipcMain.handle('packages:cancel', async (_event, jobId) => {
    return packageService.cancelJob(jobId);
  });

  ipcMain.handle('downloader:probe', async (_event, url) => {
    return packageService.downloader.probeUrl(url);
  });

  ipcMain.handle('downloader:start', async (_event, { url, connections }) => {
    const settings = loadSettings();
    const probe = await packageService.downloader.probeUrl(url);
    const defaultName = (probe.ok && probe.filename) ? probe.filename : 'download.bin';
    const save = await dialog.showSaveDialog(mainWindow, {
      title: 'Save Accelerated Download',
      defaultPath: path.join(app.getPath('downloads'), defaultName),
    });
    if (save.canceled || !save.filePath) return { canceled: true };

    const dlId = packageService.downloader.nextId('dl');
    const send = (evt) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('downloader:event', evt);
      }
    };

    // Run asynchronously so UI receives live events immediately
    packageService.downloader.downloadAccelerated(
      {
        id: dlId,
        url,
        destPath: save.filePath,
        connections: connections ?? settings.connections,
        label: path.basename(save.filePath),
      },
      send
    );
    return { canceled: false, id: dlId, destPath: save.filePath };
  });

  ipcMain.handle('downloader:list', () => {
    return packageService.downloader.listDownloads();
  });

  ipcMain.handle('downloader:pause', (_event, dlId) => {
    return packageService.downloader.pause(dlId);
  });

  ipcMain.handle('downloader:resume', (_event, dlId) => {
    const send = (evt) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('downloader:event', evt);
      }
    };
    packageService.downloader.resume(dlId, send);
    return { started: true };
  });

  ipcMain.handle('downloader:cancel', (_event, dlId) => {
    return packageService.downloader.cancel(dlId);
  });

  ipcMain.handle('downloader:remove', (_event, dlId) => {
    return packageService.downloader.removeDownload(dlId);
  });

  ipcMain.handle('shell:reveal', (_event, filePath) => {
    if (filePath) shell.showItemInFolder(filePath);
  });

  ipcMain.handle('bundle:export', async (_event, packages) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Export PackageHub Bundle',
      defaultPath: `packagehub-bundle-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'PackageHub Bundle (JSON)', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };

    const bundle = {
      app: 'PackageHub',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      count: Array.isArray(packages) ? packages.length : 0,
      packages: (packages || []).map((p) => ({
        source: p.source,
        id: p.id,
        name: p.name || p.id,
        version: p.version || '',
      })),
    };

    fs.writeFileSync(res.filePath, JSON.stringify(bundle, null, 2), 'utf8');
    return { canceled: false, filePath: res.filePath, count: bundle.count };
  });

  ipcMain.handle('bundle:import', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Import PackageHub Bundle',
      properties: ['openFile'],
      filters: [{ name: 'PackageHub Bundle (JSON)', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { canceled: true };
    }
    const raw = fs.readFileSync(res.filePaths[0], 'utf8');
    const parsed = JSON.parse(raw);
    const packages = Array.isArray(parsed) ? parsed : parsed.packages;
    if (!Array.isArray(packages)) {
      throw new Error('Invalid bundle format: expected a "packages" array.');
    }
    return {
      canceled: false,
      filePath: res.filePaths[0],
      packages: packages.filter((p) => p && ['winget', 'choco', 'scoop', 'msstore'].includes(p.source) && p.id),
    };
  });
}

app.whenReady().then(() => {
  packageService.downloader.setStorePath(path.join(app.getPath('userData'), 'downloads.json'));
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  packageService.downloader.pauseAllActive();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
