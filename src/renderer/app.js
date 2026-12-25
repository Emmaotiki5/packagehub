'use strict';

const state = {
  view: 'discover',
  catalog: { categories: [], apps: [] },
  activeCategory: 'featured',
  discoverSource: 'winget',
  searchSource: 'all',
  searchResults: [],
  installedSource: 'all',
  installedItems: [],
  installedLoaded: false,
  importedPackages: [],
  activeJobId: null,
  settings: { acceleratedWinget: true, connections: 8 },
  downloads: new Map(),
};

const api = window.packageHub;

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------
function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message, type = 'info') {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3800);
}

function setStatus(id, message, type = 'info') {
  const el = $(id);
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.className = `inline-status ${type}`;
  el.textContent = message;
}

function sourceBadge(source) {
  if (source === 'winget') return '<span class="badge badge-winget">WinGet</span>';
  if (source === 'scoop') return '<span class="badge badge-scoop">Scoop</span>';
  if (source === 'msstore') return '<span class="badge badge-msstore">MS Store</span>';
  return '<span class="badge badge-choco">Choco</span>';
}

// ------------------------------------------------------------------
// Navigation
// ------------------------------------------------------------------
function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  if (viewName === 'installed' && !state.installedLoaded) {
    loadInstalled();
  }
}

// ------------------------------------------------------------------
// Environment
// ------------------------------------------------------------------
async function loadEnvironment() {
  try {
    const env = await api.getEnvironment();
    const wg = $('envWinget');
    const ch = $('envChoco');
    const sc = $('envScoop');

    wg.classList.toggle('ok', env.winget.available);
    wg.classList.toggle('missing', !env.winget.available);
    wg.querySelector('.env-version').textContent = env.winget.available ? env.winget.version : 'Missing';

    ch.classList.toggle('ok', env.choco.available);
    ch.classList.toggle('missing', !env.choco.available);
    ch.querySelector('.env-version').textContent = env.choco.available ? `v${env.choco.version}` : 'Missing';

    if (sc && env.scoop) {
      sc.classList.toggle('ok', env.scoop.available);
      sc.classList.toggle('missing', !env.scoop.available);
      sc.querySelector('.env-version').textContent = env.scoop.available ? `v${env.scoop.version}` : 'Not installed';
    }
  } catch (err) {
    showToast(`Failed to detect package managers: ${err.message}`, 'error');
  }
}

// ------------------------------------------------------------------
// Discover Storefront
// ------------------------------------------------------------------
async function loadCatalog() {
  state.catalog = await api.getCatalog();
  renderCategories();
  renderDiscoverGrid();
}

function renderCategories() {
  const wrap = $('categoryPills');
  wrap.innerHTML = state.catalog.categories
    .map(
      (cat) =>
        `<button class="pill ${cat.id === state.activeCategory ? 'active' : ''}" data-cat="${escapeHtml(cat.id)}">${escapeHtml(cat.label)}</button>`
    )
    .join('');

  wrap.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeCategory = btn.dataset.cat;
      renderCategories();
      renderDiscoverGrid();
    });
  });
}

function renderDiscoverGrid() {
  const grid = $('discoverGrid');
  const src = state.discoverSource;
  const apps = state.catalog.apps.filter((app) => {
    if (state.activeCategory === 'featured') return app.featured;
    return app.category === state.activeCategory;
  });

  grid.innerHTML = apps
    .map((app) => {
      const id = src === 'winget' ? app.wingetId : src === 'scoop' ? app.scoopId : app.chocoId;
      return `
        <article class="app-card">
          <div class="app-card-top">
            <div class="app-avatar" style="background:${escapeHtml(app.accent)}">${escapeHtml(app.initials)}</div>
            <div class="app-meta">
              <div class="app-title" title="${escapeHtml(app.name)}">${escapeHtml(app.name)}</div>
              <div class="app-publisher">${escapeHtml(app.publisher)}</div>
            </div>
          </div>
          <p class="app-desc">${escapeHtml(app.description)}</p>
          <div class="app-card-footer">
            ${sourceBadge(src)}
            <div class="card-btns">
              <button class="btn btn-ghost btn-sm" data-details="${escapeHtml(id)}" data-src="${src}" data-name="${escapeHtml(app.name)}">Details</button>
              <button class="btn btn-primary btn-sm" data-install="${escapeHtml(id)}" data-src="${src}" data-name="${escapeHtml(app.name)}">Install</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  bindCardActions(grid);
}

function bindCardActions(container) {
  container.querySelectorAll('[data-install]').forEach((btn) => {
    btn.addEventListener('click', () => {
      triggerAction({
        action: 'install',
        source: btn.dataset.src,
        id: btn.dataset.install,
        name: btn.dataset.name,
      });
    });
  });
  container.querySelectorAll('[data-details]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openDetails(btn.dataset.src, btn.dataset.details, btn.dataset.name);
    });
  });
}

// ------------------------------------------------------------------
// Search / Browse
// ------------------------------------------------------------------
async function performSearch(query) {
  const q = (query || '').trim();
  if (!q) return;

  switchView('search');
  $('viewSearchInput').value = q;
  $('globalSearchInput').value = q;
  setStatus('searchStatus', `Searching ${state.searchSource === 'all' ? 'WinGet & Chocolatey' : state.searchSource} for “${q}”…`);
  $('searchResults').innerHTML = '';

  try {
    const res = await api.searchPackages(q, state.searchSource);
    state.searchResults = res.results || [];
    if (res.errors && res.errors.length > 0) {
      setStatus('searchStatus', res.errors.join(' • '), 'error');
    } else {
      setStatus('searchStatus', `Found ${state.searchResults.length} package${state.searchResults.length === 1 ? '' : 's'} for “${q}”.`, 'info');
    }
    renderSearchResults();
  } catch (err) {
    setStatus('searchStatus', `Search error: ${err.message}`, 'error');
  }
}

function renderSearchResults() {
  const container = $('searchResults');
  if (state.searchResults.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>No matching packages found</h3>
        <p>Try a different keyword or switch the source filter above.</p>
      </div>`;
    return;
  }

  container.innerHTML = state.searchResults
    .map(
      (pkg) => `
      <div class="pkg-row">
        <div class="pkg-row-info">
          <div class="pkg-row-title">
            <span>${escapeHtml(pkg.name)}</span>
            ${sourceBadge(pkg.source)}
          </div>
          <div class="pkg-row-id">${escapeHtml(pkg.id)}${pkg.match ? ` • ${escapeHtml(pkg.match)}` : ''}</div>
        </div>
        <div class="pkg-versions">${escapeHtml(pkg.version || 'latest')}</div>
        <div class="pkg-actions">
          <button class="btn btn-ghost btn-sm" data-details="${escapeHtml(pkg.id)}" data-src="${pkg.source}" data-name="${escapeHtml(pkg.name)}">Details</button>
          <button class="btn btn-primary btn-sm" data-install="${escapeHtml(pkg.id)}" data-src="${pkg.source}" data-name="${escapeHtml(pkg.name)}">Install</button>
        </div>
      </div>`
    )
    .join('');

  bindCardActions(container);
}

// ------------------------------------------------------------------
// Installed Packages
// ------------------------------------------------------------------
async function loadInstalled() {
  setStatus('installedStatus', 'Scanning installed packages from WinGet and Chocolatey…');
  try {
    const res = await api.listInstalled('all');
    state.installedItems = res.items || [];
    state.installedLoaded = true;

    const updatesCount = state.installedItems.filter((p) => p.hasUpdate).length;
    const badge = $('updatesBadge');
    badge.textContent = String(updatesCount);
    badge.classList.toggle('hidden', updatesCount === 0);

    $('installedSummary').textContent = `${state.installedItems.length} packages installed • ${updatesCount} update${updatesCount === 1 ? '' : 's'} available`;

    if (res.errors && res.errors.length > 0) {
      setStatus('installedStatus', res.errors.join(' • '), 'error');
    } else {
      setStatus('installedStatus', '');
    }
    renderInstalledList();
  } catch (err) {
    setStatus('installedStatus', `Failed to list installed packages: ${err.message}`, 'error');
  }
}

function renderInstalledList() {
  const container = $('installedList');
  const filterText = $('installedFilterInput').value.trim().toLowerCase();
  const onlyUpdates = $('onlyUpdatesCheckbox').checked;

  const filtered = state.installedItems.filter((p) => {
    if (state.installedSource !== 'all' && p.source !== state.installedSource) return false;
    if (onlyUpdates && !p.hasUpdate) return false;
    if (filterText) {
      return (
        (p.name || '').toLowerCase().includes(filterText) ||
        (p.id || '').toLowerCase().includes(filterText)
      );
    }
    return true;
  });

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>No packages match this filter</h3>
        <p>${onlyUpdates ? 'Everything in this view looks up to date!' : 'Try clearing your filter or refreshing the inventory.'}</p>
      </div>`;
    return;
  }

  container.innerHTML = filtered
    .map(
      (pkg) => `
      <div class="pkg-row">
        <div class="pkg-row-info">
          <div class="pkg-row-title">
            <span>${escapeHtml(pkg.name)}</span>
            ${sourceBadge(pkg.source)}
            ${pkg.hasUpdate ? '<span class="badge badge-update">Update</span>' : ''}
          </div>
          <div class="pkg-row-id">${escapeHtml(pkg.id)}</div>
        </div>
        <div class="pkg-versions">
          <span>${escapeHtml(pkg.version || '—')}</span>
          ${pkg.hasUpdate ? `<span>→</span><strong style="color:var(--accent-success)">${escapeHtml(pkg.available)}</strong>` : ''}
        </div>
        <div class="pkg-actions">
          ${pkg.hasUpdate ? `<button class="btn btn-success btn-sm" data-upgrade="${escapeHtml(pkg.id)}" data-src="${pkg.source}" data-name="${escapeHtml(pkg.name)}">Update</button>` : ''}
          <button class="btn btn-ghost btn-sm" data-details="${escapeHtml(pkg.id)}" data-src="${pkg.source}" data-name="${escapeHtml(pkg.name)}">Info</button>
          <button class="btn btn-danger btn-sm" data-uninstall="${escapeHtml(pkg.id)}" data-src="${pkg.source}" data-name="${escapeHtml(pkg.name)}">Uninstall</button>
        </div>
      </div>`
    )
    .join('');

  container.querySelectorAll('[data-upgrade]').forEach((btn) => {
    btn.addEventListener('click', () =>
      triggerAction({ action: 'upgrade', source: btn.dataset.src, id: btn.dataset.upgrade, name: btn.dataset.name })
    );
  });
  container.querySelectorAll('[data-uninstall]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (confirm(`Uninstall ${btn.dataset.name} (${btn.dataset.uninstall}) via ${btn.dataset.src}?`)) {
        triggerAction({ action: 'uninstall', source: btn.dataset.src, id: btn.dataset.uninstall, name: btn.dataset.name });
      }
    });
  });
  container.querySelectorAll('[data-details]').forEach((btn) => {
    btn.addEventListener('click', () => openDetails(btn.dataset.src, btn.dataset.details, btn.dataset.name));
  });
}

// ------------------------------------------------------------------
// Package Details Drawer
// ------------------------------------------------------------------
async function openDetails(source, id, name) {
  const drawer = $('detailDrawer');
  drawer.classList.remove('hidden');
  $('drawerTitle').textContent = name || id;
  $('drawerBody').innerHTML = '<p class="subtitle">Fetching package details…</p>';
  $('drawerFooter').innerHTML = '';

  try {
    const info = await api.getDetails(source, id);
    const safeUrl = info.homepage && /^https?:\/\//i.test(info.homepage) ? info.homepage : null;

    $('drawerBody').innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;">
        ${sourceBadge(source)}
        <span style="font-family:var(--font-mono);font-size:12px;color:var(--text-muted)">${escapeHtml(id)}</span>
      </div>
      <dl class="meta-kv">
        <dt>Version</dt><dd>${escapeHtml(info.version || '—')}</dd>
        <dt>Publisher</dt><dd>${escapeHtml(info.publisher || '—')}</dd>
        <dt>License</dt><dd>${escapeHtml(info.license || '—')}</dd>
        <dt>Homepage</dt><dd>${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noreferrer">${escapeHtml(safeUrl)}</a>` : '—'}</dd>
      </dl>
      ${info.description ? `<div><h4 style="font-size:12.5px;color:var(--text-muted);margin-bottom:6px;">DESCRIPTION</h4><div class="drawer-desc">${escapeHtml(info.description)}</div></div>` : ''}
      ${info.tags && info.tags.length ? `<div class="tag-row">${info.tags.slice(0, 12).map((t) => `<span class="tag-item">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
    `;

    $('drawerFooter').innerHTML = `
      <button class="btn btn-primary" style="flex:1" id="drawerInstallBtn">Install / Repair</button>
      <button class="btn btn-ghost" id="drawerUpdateBtn">Update</button>
    `;

    $('drawerInstallBtn').addEventListener('click', () => triggerAction({ action: 'install', source, id, name }));
    $('drawerUpdateBtn').addEventListener('click', () => triggerAction({ action: 'upgrade', source, id, name }));
  } catch (err) {
    $('drawerBody').innerHTML = `<div class="inline-status error">Could not load details: ${escapeHtml(err.message)}</div>`;
  }
}

// ------------------------------------------------------------------
// Bundles Export / Import
// ------------------------------------------------------------------
async function handleExportBundle() {
  try {
    if (!state.installedLoaded) {
      setStatus('bundleFeedback', 'Scanning installed packages before exporting…');
      await loadInstalled();
    }
    const res = await api.exportBundle(state.installedItems);
    if (res.canceled) {
      setStatus('bundleFeedback', '');
      return;
    }
    setStatus('bundleFeedback', `Exported ${res.count} packages to ${res.filePath}`, 'success');
    showToast(`Bundle exported (${res.count} packages)`, 'success');
  } catch (err) {
    setStatus('bundleFeedback', `Export failed: ${err.message}`, 'error');
  }
}

async function handleImportBundle() {
  try {
    const res = await api.importBundle();
    if (res.canceled) return;
    state.importedPackages = res.packages;
    $('importedBundlePanel').classList.remove('hidden');
    $('importedBundleTitle').textContent = `Imported Bundle (${res.packages.length} packages)`;
    renderImportedBundle();
    setStatus('bundleFeedback', `Loaded ${res.packages.length} packages from ${res.filePath}`, 'success');
  } catch (err) {
    setStatus('bundleFeedback', `Import failed: ${err.message}`, 'error');
  }
}

function renderImportedBundle() {
  const list = $('importedBundleList');
  list.innerHTML = state.importedPackages
    .map(
      (p, i) => `
      <label class="pkg-row" style="cursor:pointer">
        <input type="checkbox" class="bundle-check" data-index="${i}" checked />
        <div class="pkg-row-info">
          <div class="pkg-row-title">
            <span>${escapeHtml(p.name || p.id)}</span>
            ${sourceBadge(p.source)}
          </div>
          <div class="pkg-row-id">${escapeHtml(p.id)}</div>
        </div>
        <div class="pkg-versions">${escapeHtml(p.version || '')}</div>
      </label>`
    )
    .join('');
}

async function installSelectedBundle() {
  const checks = Array.from(document.querySelectorAll('.bundle-check:checked'));
  if (checks.length === 0) {
    showToast('Select at least one package to install.', 'info');
    return;
  }
  const queue = checks.map((el) => state.importedPackages[Number(el.dataset.index)]);
  showToast(`Installing ${queue.length} package(s) from bundle…`, 'info');
  expandConsole(true);

  for (const pkg of queue) {
    await triggerAction({ action: 'install', source: pkg.source, id: pkg.id, name: pkg.name || pkg.id });
    // Small stagger to wait until active job finishes
    while (state.activeJobId) {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  showToast('Bundle installation queue finished.', 'success');
}

// ------------------------------------------------------------------
// Actions & Live Console
// ------------------------------------------------------------------
function expandConsole(expand) {
  const panel = $('consolePanel');
  const shouldExpand = expand ?? panel.classList.contains('collapsed');
  panel.classList.toggle('collapsed', !shouldExpand);
  document.body.classList.toggle('console-expanded', shouldExpand);
  $('toggleConsoleBtn').textContent = shouldExpand ? 'Collapse' : 'Expand';
}

function appendConsole(text) {
  const out = $('consoleOutput');
  out.textContent += text;
  out.scrollTop = out.scrollHeight;
}

async function triggerAction(payload) {
  if (state.activeJobId) {
    showToast('Another package operation is already running. Wait or cancel it first.', 'info');
    return;
  }
  expandConsole(true);
  try {
    await api.runAction({
      ...payload,
      accelerated: state.settings.acceleratedWinget,
      connections: state.settings.connections,
    });
  } catch (err) {
    showToast(`Action failed: ${err.message}`, 'error');
  }
}

// ------------------------------------------------------------------
// Accelerated Downloads & Turbo Settings
// ------------------------------------------------------------------
function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function fmtSpeed(bps) {
  if (!bps || bps <= 0) return '0 KB/s';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
  return `${(bps / 1024).toFixed(0)} KB/s`;
}

function syncTurboUi() {
  const pill = $('turboTogglePill');
  const label = $('turboToggleLabel');
  const chk = $('accelEnabledCheckbox');
  const sel = $('accelConnectionsSelect');
  const on = Boolean(state.settings.acceleratedWinget);
  const conns = Number(state.settings.connections) || 8;

  if (pill) pill.classList.toggle('active', on);
  if (label) label.textContent = on ? `Turbo: ON (${conns}×)` : 'Turbo: OFF';
  if (chk) chk.checked = on;
  if (sel) sel.value = String(conns);
}

async function loadSettings() {
  try {
    const s = await api.getSettings();
    if (s) state.settings = { ...state.settings, ...s };
  } catch (_) {}
  syncTurboUi();
}

async function updateSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  syncTurboUi();
  try {
    await api.saveSettings(state.settings);
  } catch (_) {}
}

function updateDownloadsBadge() {
  let active = 0;
  for (const d of state.downloads.values()) {
    if (d.status === 'active' || d.status === 'probing' || d.status === 'merging' || d.status === 'verifying') {
      active++;
    }
  }
  const badge = $('downloadsBadge');
  if (!badge) return;
  badge.textContent = String(active);
  badge.classList.toggle('hidden', active === 0);
}

function renderDownloads() {
  const container = $('downloadsList');
  if (!container) return;
  const items = Array.from(state.downloads.values()).reverse();
  if (items.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/>
        </svg>
        <h3>No active or recent downloads</h3>
        <p>Install any WinGet app with Turbo enabled, or paste a direct URL above to start a multi-connection download.</p>
      </div>`;
    return;
  }

  container.innerHTML = items
    .map((d) => {
      const pct = d.totalBytes > 0 ? Math.min(100, Math.round((d.downloadedBytes / d.totalBytes) * 100)) : (d.status === 'done' ? 100 : 0);
      const isActive = ['probing', 'active', 'merging', 'verifying'].includes(d.status);
      const isPaused = d.status === 'paused';
      const isResumable = isPaused || d.status === 'error';
      const modeBadge = d.mode === 'multipart'
        ? `<span class="badge badge-winget">Multi-Part ${d.connections || (d.chunks ? d.chunks.length : 8)}×</span>`
        : `<span class="badge badge-choco">Single-Stream</span>`;
      const fillCls = d.status === 'done' ? 'done' : d.status === 'error' ? 'error' : '';
      const metaText = d.status === 'done'
        ? `Complete • ${fmtBytes(d.totalBytes)}${d.verified ? ' • SHA256 OK' : ''}`
        : isPaused
          ? `Paused • ${fmtBytes(d.downloadedBytes)} / ${d.totalBytes > 0 ? fmtBytes(d.totalBytes) : '?'} (${pct}%)`
          : d.status === 'error'
            ? (d.error || 'Failed')
            : d.status === 'probing' || d.status === 'merging' || d.status === 'verifying'
              ? (d.message || d.status)
              : `${fmtBytes(d.downloadedBytes)} / ${d.totalBytes > 0 ? fmtBytes(d.totalBytes) : '?'} (${pct}%) • ${fmtSpeed(d.speedBps)}${d.etaSec != null ? ` • ETA ${d.etaSec}s` : ''}`;

      const chunksHtml = d.chunks && d.chunks.length > 1
        ? `<div class="chunk-grid">${d.chunks
            .map((c) => {
              const cp = c.expected > 0 ? Math.min(100, Math.round((c.downloaded / c.expected) * 100)) : 0;
              return `<div class="chunk-bar" title="Chunk ${c.index + 1}: ${cp}%"><div class="chunk-fill" style="width:${cp}%"></div></div>`;
            })
            .join('')}</div>`
        : '';

      return `
        <div class="dl-card">
          <div class="dl-card-top">
            <div class="dl-title-row">
              <span>${escapeHtml(d.label || d.id)}</span>
              ${d.mode ? modeBadge : ''}
              ${isPaused ? '<span class="badge" style="background:rgba(251,191,36,0.16);color:#fbbf24;">Paused</span>' : ''}
            </div>
            <div class="pkg-actions">
              ${isActive ? `<button class="btn btn-ghost btn-xs" data-dl-pause="${escapeHtml(d.id)}">Pause</button>` : ''}
              ${isResumable ? `<button class="btn btn-primary btn-xs" data-dl-resume="${escapeHtml(d.id)}">Resume</button>` : ''}
              ${(isActive || isResumable) ? `<button class="btn btn-danger btn-xs" data-dl-cancel="${escapeHtml(d.id)}">Cancel</button>` : ''}
              ${d.status === 'done' && d.destPath ? `<button class="btn btn-ghost btn-xs" data-dl-reveal="${escapeHtml(d.destPath)}">Show File</button>` : ''}
              ${!isActive ? `<button class="btn btn-ghost btn-xs" data-dl-remove="${escapeHtml(d.id)}" title="Remove from list">✕</button>` : ''}
            </div>
          </div>
          <div class="dl-progress-track"><div class="dl-progress-fill ${fillCls}" style="width:${pct}%"></div></div>
          ${chunksHtml}
          <div class="dl-meta">${escapeHtml(metaText)}</div>
        </div>`;
    })
    .join('');

  container.querySelectorAll('[data-dl-pause]').forEach((btn) => {
    btn.addEventListener('click', () => api.pauseDownload(btn.dataset.dlPause));
  });
  container.querySelectorAll('[data-dl-resume]').forEach((btn) => {
    btn.addEventListener('click', () => {
      api.resumeDownload(btn.dataset.dlResume);
      showToast('Resuming download…', 'info');
    });
  });
  container.querySelectorAll('[data-dl-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.cancelDownload(btn.dataset.dlCancel);
      state.downloads.delete(btn.dataset.dlCancel);
      updateDownloadsBadge();
      renderDownloads();
    });
  });
  container.querySelectorAll('[data-dl-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.removeDownload(btn.dataset.dlRemove);
      state.downloads.delete(btn.dataset.dlRemove);
      updateDownloadsBadge();
      renderDownloads();
    });
  });
  container.querySelectorAll('[data-dl-reveal]').forEach((btn) => {
    btn.addEventListener('click', () => api.revealFile(btn.dataset.dlReveal));
  });
}

async function loadSavedDownloads() {
  try {
    const items = await api.listDownloads();
    for (const d of (items || [])) {
      state.downloads.set(d.id, d);
    }
    updateDownloadsBadge();
    renderDownloads();
  } catch (_) {}
}

function wireDownloadEvents() {
  api.onDownloadEvent((evt) => {
    const existing = state.downloads.get(evt.id) || {
      id: evt.id,
      label: evt.label || evt.id,
      status: 'probing',
      downloadedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      etaSec: null,
      chunks: [],
    };

    if (evt.type === 'status') {
      existing.status = evt.status;
      existing.message = evt.message;
      if (typeof evt.downloadedBytes === 'number') existing.downloadedBytes = evt.downloadedBytes;
      if (typeof evt.totalBytes === 'number') existing.totalBytes = evt.totalBytes;
      if (Array.isArray(evt.chunks)) existing.chunks = evt.chunks;
    } else if (evt.type === 'start') {
      existing.status = 'active';
      existing.mode = evt.mode;
      existing.connections = evt.connections;
      existing.totalBytes = evt.totalBytes || 0;
      if (typeof evt.downloadedBytes === 'number') existing.downloadedBytes = evt.downloadedBytes;
      existing.destPath = evt.destPath;
      existing.chunks = evt.chunks || [];
    } else if (evt.type === 'progress') {
      existing.status = 'active';
      existing.downloadedBytes = evt.downloadedBytes;
      existing.totalBytes = evt.totalBytes || existing.totalBytes;
      existing.speedBps = evt.speedBps;
      existing.etaSec = evt.etaSec;
      existing.chunks = evt.chunks || existing.chunks;
    } else if (evt.type === 'done') {
      if (evt.cancelled) {
        state.downloads.delete(evt.id);
        updateDownloadsBadge();
        renderDownloads();
        return;
      }
      existing.status = evt.success ? 'done' : 'error';
      existing.destPath = evt.destPath || existing.destPath;
      existing.totalBytes = evt.totalBytes || existing.totalBytes;
      existing.downloadedBytes = evt.success ? existing.totalBytes : existing.downloadedBytes;
      existing.verified = evt.verified;
      existing.error = evt.error;
      if (evt.success) showToast(`Download complete: ${existing.label}`, 'success');
    }

    state.downloads.set(evt.id, existing);
    updateDownloadsBadge();
    renderDownloads();
  });
}

function wirePackageEvents() {
  api.onPackageEvent((evt) => {
    const indicator = $('consoleIndicator');
    const label = $('consoleLabel');
    const cancelBtn = $('cancelJobBtn');

    if (evt.type === 'start') {
      state.activeJobId = evt.jobId;
      indicator.className = 'console-indicator running';
      label.textContent = evt.label;
      cancelBtn.classList.remove('hidden');
      appendConsole(`\n\n> ${evt.command}\n`);
    } else if (evt.type === 'output') {
      appendConsole(evt.text);
    } else if (evt.type === 'done') {
      state.activeJobId = null;
      cancelBtn.classList.add('hidden');
      if (evt.success) {
        indicator.className = 'console-indicator ok';
        label.textContent = 'Completed successfully';
        appendConsole('\n[Done: exit code 0]\n');
        showToast('Package action completed!', 'success');
        if (state.installedLoaded) loadInstalled();
      } else {
        indicator.className = 'console-indicator error';
        label.textContent = `Finished with code ${evt.code}`;
        appendConsole(`\n[Exited with code ${evt.code}${evt.error ? `: ${evt.error}` : ''}]\n`);
        showToast(`Action exited with code ${evt.code}`, 'error');
      }
    }
  });
}

// ------------------------------------------------------------------
// Init & Wiring
// ------------------------------------------------------------------
function bindSourceToggle(containerId, onChange) {
  const wrap = $(containerId);
  wrap.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      wrap.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      onChange(btn.dataset.source);
    });
  });
}

function init() {
  // Nav buttons
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Hero buttons
  $('heroBrowseBtn').addEventListener('click', () => switchView('search'));
  $('heroInstalledBtn').addEventListener('click', () => switchView('installed'));

  // Global search
  $('globalSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') performSearch(e.target.value);
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      $('globalSearchInput').focus();
      $('globalSearchInput').select();
    } else if (e.key === 'Escape') {
      $('detailDrawer').classList.add('hidden');
    }
  });

  // Search form & quick chips
  $('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    performSearch($('viewSearchInput').value);
  });
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => performSearch(chip.dataset.q));
  });

  // Source toggles
  bindSourceToggle('discoverSourceToggle', (src) => {
    state.discoverSource = src;
    renderDiscoverGrid();
  });
  bindSourceToggle('searchSourceToggle', (src) => {
    state.searchSource = src;
    const q = $('viewSearchInput').value.trim();
    if (q) performSearch(q);
  });
  bindSourceToggle('installedSourceToggle', (src) => {
    state.installedSource = src;
    renderInstalledList();
  });

  // Installed toolbar
  $('installedFilterInput').addEventListener('input', renderInstalledList);
  $('onlyUpdatesCheckbox').addEventListener('change', renderInstalledList);
  $('refreshInstalledBtn').addEventListener('click', loadInstalled);
  $('updateAllWingetBtn').addEventListener('click', () => triggerAction({ action: 'upgradeAll', source: 'winget' }));
  $('updateAllChocoBtn').addEventListener('click', () => triggerAction({ action: 'upgradeAll', source: 'choco' }));
  $('updateAllScoopBtn').addEventListener('click', () => triggerAction({ action: 'upgradeAll', source: 'scoop' }));

  // Bundles
  $('exportBundleBtn').addEventListener('click', handleExportBundle);
  $('importBundleBtn').addEventListener('click', handleImportBundle);
  $('bundleSelectAllBtn').addEventListener('click', () => {
    const checks = Array.from(document.querySelectorAll('.bundle-check'));
    const allChecked = checks.every((c) => c.checked);
    checks.forEach((c) => { c.checked = !allChecked; });
  });
  $('bundleInstallSelectedBtn').addEventListener('click', installSelectedBundle);

  // Drawer
  $('closeDrawerBtn').addEventListener('click', () => $('detailDrawer').classList.add('hidden'));

  // Console
  $('consoleToggleBar').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    expandConsole();
  });
  $('toggleConsoleBtn').addEventListener('click', () => expandConsole());
  $('clearConsoleBtn').addEventListener('click', () => {
    $('consoleOutput').textContent = '';
  });
  $('cancelJobBtn').addEventListener('click', async () => {
    if (state.activeJobId) {
      await api.cancelJob(state.activeJobId);
      showToast('Cancellation requested.', 'info');
    }
  });

  // Turbo toggle & Downloads view
  $('turboTogglePill').addEventListener('click', () => {
    const next = !state.settings.acceleratedWinget;
    updateSettings({ acceleratedWinget: next });
    showToast(
      next
        ? `Turbo multi-connection enabled (${state.settings.connections}× curl)`
        : 'Turbo disabled — using standard single-stream WinGet',
      'info'
    );
  });
  $('accelEnabledCheckbox').addEventListener('change', (e) => {
    updateSettings({ acceleratedWinget: e.target.checked });
  });
  $('accelConnectionsSelect').addEventListener('change', (e) => {
    updateSettings({ connections: Number(e.target.value) });
  });
  $('probeUrlBtn').addEventListener('click', async () => {
    const url = $('directUrlInput').value.trim();
    if (!url) return;
    setStatus('probeStatus', 'Checking URL headers and byte-range support…');
    const info = await api.probeUrl(url);
    if (!info.ok) {
      setStatus('probeStatus', `Could not probe URL: ${info.error}`, 'error');
      return;
    }
    setStatus(
      'probeStatus',
      `${info.filename} • ${info.totalBytes ? fmtBytes(info.totalBytes) : 'Unknown size'} • ${info.acceptRanges ? 'Multi-part supported ✓' : 'Single-stream fallback'}`,
      info.acceptRanges ? 'success' : 'info'
    );
  });
  $('directDownloadForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('directUrlInput').value.trim();
    if (!url) return;
    const res = await api.startDownload({ url, connections: state.settings.connections });
    if (!res.canceled) {
      showToast('Accelerated download started!', 'info');
      $('directUrlInput').value = '';
    }
  });

  wirePackageEvents();
  wireDownloadEvents();
  loadSettings();
  loadSavedDownloads();
  loadEnvironment();
  loadCatalog();
}

document.addEventListener('DOMContentLoaded', init);
