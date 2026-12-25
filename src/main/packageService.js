'use strict';

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const { CurlDownloader, inferFilename } = require('./downloader');
const {
  cleanOutput,
  parseWingetSearch,
  parseWingetList,
  parseWingetShow,
  parseChocoLimitOutput,
  parseChocoOutdated,
  parseChocoInfo,
  parseScoopSearch,
  parseScoopList,
  parseScoopStatus,
  parseScoopInfo,
} = require('./parsers');

class PackageService {
  constructor() {
    this.activeJobs = new Map();
    this.jobSeq = 1;
    this.downloader = new CurlDownloader();
    this.downloadDir = path.join(os.tmpdir(), 'packagehub-downloads');
  }

  /**
   * Run a CLI command and capture stdout/stderr.
   */
  runCapture(command, args, timeoutMs = 45000) {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let finished = false;

      let child;
      try {
        child = spawn(command, args, {
          windowsHide: true,
          shell: process.platform === 'win32' && command.toLowerCase().endsWith('.cmd'),
          env: { ...process.env, NO_COLOR: '1' },
        });
      } catch (err) {
        finished = true;
        resolve({ code: -1, stdout, stderr: err.message });
        return;
      }

      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          try { child.kill(); } catch (_) {}
          resolve({ code: -1, stdout, stderr: stderr + '\nCommand timed out.' });
        }
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve({ code: -1, stdout, stderr: err.message });
        }
      });
      child.on('close', (code) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve({ code: code ?? 0, stdout, stderr });
        }
      });
    });
  }

  /**
   * Detect available package managers and their versions.
   */
  async getEnvironment() {
    const [wg, ch, sc] = await Promise.all([
      this.runCapture('winget', ['--version'], 10000),
      this.runCapture('choco', ['--version'], 10000),
      this.runCapture('scoop.cmd', ['--version'], 10000),
    ]);

    let scoopVersion = null;
    if (sc.code === 0) {
      const m = cleanOutput(sc.stdout).match(/v?(\d+\.\d+\.\d+)/i);
      scoopVersion = m ? m[1] : 'installed';
    }

    return {
      winget: {
        available: wg.code === 0,
        version: wg.code === 0 ? cleanOutput(wg.stdout).trim() : null,
      },
      choco: {
        available: ch.code === 0,
        version: ch.code === 0 ? cleanOutput(ch.stdout).trim().split('\n')[0] : null,
      },
      scoop: {
        available: sc.code === 0,
        version: scoopVersion,
      },
    };
  }

  /**
   * Search across winget, choco, scoop, msstore, or all.
   */
  async search(query, source = 'all') {
    const q = (query || '').trim();
    if (!q) return { results: [], errors: [] };

    const tasks = [];
    const errors = [];

    if (source === 'all' || source === 'winget') {
      tasks.push(
        this.runCapture(
          'winget',
          ['search', '--source', 'winget', '--accept-source-agreements', '--count', '30', q],
          30000
        ).then((res) => {
          if (res.code !== 0 && !res.stdout.includes('---')) {
            if (!/No package found/i.test(res.stdout + res.stderr)) {
              errors.push(`WinGet search issue: ${cleanOutput(res.stderr || res.stdout).trim().slice(0, 180)}`);
            }
            return [];
          }
          return parseWingetSearch(res.stdout);
        })
      );
    }

    if (source === 'msstore') {
      tasks.push(
        this.runCapture(
          'winget',
          ['search', '--source', 'msstore', '--accept-source-agreements', '--count', '25', q],
          30000
        ).then((res) => {
          if (res.code !== 0 && !res.stdout.includes('---')) {
            if (!/No package found/i.test(res.stdout + res.stderr)) {
              errors.push(`MS Store search issue: ${cleanOutput(res.stderr || res.stdout).trim().slice(0, 180)}`);
            }
            return [];
          }
          return parseWingetSearch(res.stdout).map((r) => ({ ...r, source: 'msstore' }));
        })
      );
    }

    if (source === 'all' || source === 'choco') {
      tasks.push(
        this.runCapture(
          'choco',
          ['search', q, '--limit-output', '--page-size', '30'],
          30000
        ).then((res) => {
          if (res.code !== 0 && !res.stdout.includes('|')) {
            errors.push(`Chocolatey search issue: ${cleanOutput(res.stderr || res.stdout).trim().slice(0, 180)}`);
            return [];
          }
          return parseChocoLimitOutput(res.stdout, 'choco');
        })
      );
    }

    if (source === 'all' || source === 'scoop') {
      tasks.push(
        this.runCapture('scoop.cmd', ['search', q], 30000).then((res) => {
          if (res.code !== 0) {
            if (source === 'scoop' && !/ENOENT/i.test(res.stderr)) {
              errors.push(`Scoop search issue: ${cleanOutput(res.stderr || res.stdout).trim().slice(0, 180)}`);
            } else if (source === 'scoop') {
              errors.push('Scoop is not installed on this machine.');
            }
            return [];
          }
          return parseScoopSearch(res.stdout);
        })
      );
    }

    const arrays = await Promise.all(tasks);
    const results = arrays.flat();
    return { results, errors };
  }

  /**
   * List installed packages from winget and chocolatey (including available updates).
   */
  async listInstalled(source = 'all') {
    const tasks = [];
    const errors = [];

    if (source === 'all' || source === 'winget') {
      tasks.push(
        this.runCapture(
          'winget',
          ['list', '--source', 'winget', '--accept-source-agreements'],
          45000
        ).then((res) => {
          if (res.code !== 0 && !res.stdout.includes('---')) {
            errors.push(`WinGet list issue: ${cleanOutput(res.stderr || res.stdout).trim().slice(0, 180)}`);
            return [];
          }
          return parseWingetList(res.stdout);
        })
      );
    }

    if (source === 'all' || source === 'choco') {
      tasks.push(
        Promise.all([
          this.runCapture('choco', ['list', '--limit-output'], 30000),
          this.runCapture('choco', ['outdated', '--limit-output'], 45000),
        ]).then(([listRes, outdatedRes]) => {
          if (listRes.code !== 0 && !listRes.stdout.includes('|')) {
            errors.push(`Chocolatey list issue: ${cleanOutput(listRes.stderr || listRes.stdout).trim().slice(0, 180)}`);
            return [];
          }
          const items = parseChocoLimitOutput(listRes.stdout, 'choco');
          const outdated = parseChocoOutdated(outdatedRes.stdout);
          return items.map((item) => {
            const upd = outdated.get(item.id.toLowerCase());
            if (upd) {
              return {
                ...item,
                available: upd.available,
                hasUpdate: true,
                pinned: upd.pinned,
              };
            }
            return item;
          });
        })
      );
    }

    if (source === 'all' || source === 'scoop') {
      tasks.push(
        Promise.all([
          this.runCapture('scoop.cmd', ['list'], 25000),
          this.runCapture('scoop.cmd', ['status'], 25000),
        ]).then(([listRes, statusRes]) => {
          if (listRes.code !== 0) return [];
          const items = parseScoopList(listRes.stdout);
          const updates = parseScoopStatus(statusRes.stdout);
          return items.map((item) => {
            const upd = updates.get(item.id.toLowerCase());
            if (upd) {
              return { ...item, available: upd.available, hasUpdate: true };
            }
            return item;
          });
        })
      );
    }

    const arrays = await Promise.all(tasks);
    const items = arrays.flat();
    items.sort((a, b) => {
      if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
      return (a.name || a.id).localeCompare(b.name || b.id);
    });
    return { items, errors };
  }

  /**
   * Fetch detailed info for a single package.
   */
  async getDetails(source, id) {
    if (source === 'winget' || source === 'msstore') {
      const res = await this.runCapture(
        'winget',
        ['show', '--id', id, '--exact', '--source', source, '--accept-source-agreements'],
        25000
      );
      return { ...parseWingetShow(res.stdout || res.stderr), source };
    }
    if (source === 'scoop') {
      const res = await this.runCapture('scoop.cmd', ['info', id], 25000);
      return parseScoopInfo(res.stdout || res.stderr);
    }
    const res = await this.runCapture('choco', ['info', id], 25000);
    return parseChocoInfo(res.stdout || res.stderr);
  }

  /**
   * Execute an install / upgrade / uninstall / upgradeAll command with live log streaming.
   * For WinGet install/upgrade with `accelerated` enabled (default), attempts multi-connection
   * curl download + SHA256 verification first, falling back cleanly to standard winget CLI.
   */
  startJob({ action, source, id, name, accelerated = true, connections = 8 }, onEvent, onDownloadEvent) {
    const jobId = `job-${this.jobSeq++}`;

    // Accelerated WinGet path (default for single-package install / upgrade)
    if (
      source === 'winget' &&
      (action === 'install' || action === 'upgrade') &&
      id &&
      accelerated !== false
    ) {
      const label = `${action === 'upgrade' ? 'Updating' : 'Installing'} ${name || id} (WinGet Turbo)`;
      const state = { cancelled: false, dlId: null, child: null };
      this.activeJobs.set(jobId, state);

      (async () => {
        onEvent({
          type: 'start',
          jobId,
          label,
          action,
          source,
          id,
          command: `[Turbo ${connections}x] Resolving direct Installer Url for ${id}…`,
          timestamp: Date.now(),
        });

        try {
          const details = await this.getDetails('winget', id);
          if (state.cancelled) {
            onEvent({ type: 'done', jobId, code: -1, success: false, error: 'Cancelled by user.', timestamp: Date.now() });
            this.activeJobs.delete(jobId);
            return;
          }

          const url = details && details.installerUrl;
          const type = (details && details.installerType) || '';
          const sha256 = (details && details.installerSha256) || null;
          const isDirectInstaller =
            url &&
            /^https?:\/\//i.test(url) &&
            !/(msix|appx|zip|portable)/i.test(type) &&
            !/\.(zip|msix|appx|msixbundle)$/i.test(url.split('?')[0]);

          if (!isDirectInstaller) {
            onEvent({
              type: 'output',
              jobId,
              stream: 'stdout',
              text: `[Turbo] No direct EXE/MSI Installer Url available${type ? ` (type: ${type})` : ''}. Falling back to standard WinGet…\n`,
              timestamp: Date.now(),
            });
            this._spawnStandardJob(jobId, { action, source, id, name }, onEvent);
            return;
          }

          const filename = inferFilename(url);
          const destPath = path.join(this.downloadDir, filename);
          onEvent({
            type: 'output',
            jobId,
            stream: 'stdout',
            text: `[Turbo] Found Installer Url: ${url}\n[Turbo] Destination: ${destPath}\n`,
            timestamp: Date.now(),
          });

          const dlId = this.downloader.nextId('wg');
          state.dlId = dlId;

          const dlRes = await this.downloader.downloadAccelerated(
            { id: dlId, url, destPath, connections, sha256, label: `${name || id} installer` },
            (evt) => {
              if (typeof onDownloadEvent === 'function') onDownloadEvent(evt);
              if (evt.type === 'start') {
                onEvent({
                  type: 'output',
                  jobId,
                  stream: 'stdout',
                  text: evt.mode === 'multipart'
                    ? `[Turbo] Downloading with ${evt.connections} parallel curl connections (${(evt.totalBytes / (1024 * 1024)).toFixed(1)} MB)…\n`
                    : `[Turbo] Single-stream fallback (${evt.fallbackReason || 'range unsupported'})…\n`,
                  timestamp: Date.now(),
                });
              } else if (evt.type === 'status') {
                onEvent({ type: 'output', jobId, stream: 'stdout', text: `[Turbo] ${evt.message}\n`, timestamp: Date.now() });
              }
            }
          );

          state.dlId = null;

          if (state.cancelled || dlRes.cancelled) {
            onEvent({ type: 'done', jobId, code: -1, success: false, error: 'Cancelled by user.', timestamp: Date.now() });
            this.activeJobs.delete(jobId);
            return;
          }

          if (!dlRes.ok) {
            onEvent({
              type: 'output',
              jobId,
              stream: 'stderr',
              text: `[Turbo] Accelerated download failed (${dlRes.error}). Falling back to standard WinGet…\n`,
              timestamp: Date.now(),
            });
            this._spawnStandardJob(jobId, { action, source, id, name }, onEvent);
            return;
          }

          onEvent({
            type: 'output',
            jobId,
            stream: 'stdout',
            text: `[Turbo] Download complete${dlRes.verified ? ' & SHA256 verified' : ''}. Launching installer…\n`,
            timestamp: Date.now(),
          });

          const isMsi = /\.msi$/i.test(destPath) || type === 'msi' || type === 'wix';
          const instCmd = isMsi ? 'msiexec.exe' : destPath;
          const instArgs = isMsi ? ['/i', destPath, '/passive', '/norestart'] : [];

          const child = spawn(instCmd, instArgs, { windowsHide: false, shell: false });
          state.child = child;
          child.on('error', (err) => {
            this.activeJobs.delete(jobId);
            onEvent({
              type: 'done',
              jobId,
              code: -1,
              success: false,
              error: `Failed to launch installer: ${err.message}`,
              timestamp: Date.now(),
            });
          });
          child.on('close', (code) => {
            this.activeJobs.delete(jobId);
            onEvent({
              type: 'done',
              jobId,
              code: code ?? 0,
              success: code === 0,
              timestamp: Date.now(),
            });
          });
        } catch (err) {
          if (state.cancelled) {
            onEvent({ type: 'done', jobId, code: -1, success: false, error: 'Cancelled by user.', timestamp: Date.now() });
            this.activeJobs.delete(jobId);
            return;
          }
          onEvent({
            type: 'output',
            jobId,
            stream: 'stderr',
            text: `[Turbo] Error (${err.message}). Falling back to standard WinGet…\n`,
            timestamp: Date.now(),
          });
          this._spawnStandardJob(jobId, { action, source, id, name }, onEvent);
        }
      })();

      return { jobId, label };
    }

    return this._spawnStandardJob(jobId, { action, source, id, name }, onEvent, true);
  }

  _spawnStandardJob(jobId, { action, source, id, name }, onEvent, emitStart = false) {
    let command = '';
    let args = [];
    let label = '';

    if (source === 'winget' || source === 'msstore') {
      command = 'winget';
      const srcLabel = source === 'msstore' ? 'MS Store' : 'WinGet';
      if (action === 'install') {
        args = ['install', '--id', id, '--exact', '--source', source, '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'];
        label = `Installing ${name || id} (${srcLabel})`;
      } else if (action === 'upgrade') {
        args = ['upgrade', '--id', id, '--exact', '--source', source, '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'];
        label = `Updating ${name || id} (${srcLabel})`;
      } else if (action === 'uninstall') {
        args = ['uninstall', '--id', id, '--exact', '--source', source, '--accept-source-agreements', '--disable-interactivity'];
        label = `Uninstalling ${name || id} (${srcLabel})`;
      } else if (action === 'upgradeAll') {
        args = ['upgrade', '--all', '--source', source, '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'];
        label = `Updating all ${srcLabel} packages`;
      }
    } else if (source === 'choco') {
      command = 'choco';
      if (action === 'install') {
        args = ['install', id, '-y', '--no-progress'];
        label = `Installing ${name || id} (Chocolatey)`;
      } else if (action === 'upgrade') {
        args = ['upgrade', id, '-y', '--no-progress'];
        label = `Updating ${name || id} (Chocolatey)`;
      } else if (action === 'uninstall') {
        args = ['uninstall', id, '-y'];
        label = `Uninstalling ${name || id} (Chocolatey)`;
      } else if (action === 'upgradeAll') {
        args = ['upgrade', 'all', '-y', '--no-progress'];
        label = 'Updating all Chocolatey packages';
      }
    } else if (source === 'scoop') {
      command = 'scoop.cmd';
      if (action === 'install') {
        args = ['install', id];
        label = `Installing ${name || id} (Scoop)`;
      } else if (action === 'upgrade') {
        args = ['update', id];
        label = `Updating ${name || id} (Scoop)`;
      } else if (action === 'uninstall') {
        args = ['uninstall', id];
        label = `Uninstalling ${name || id} (Scoop)`;
      } else if (action === 'upgradeAll') {
        args = ['update', '*'];
        label = 'Updating all Scoop packages';
      }
    }

    if (!command || args.length === 0) {
      throw new Error(`Unsupported action: ${action} on ${source}`);
    }

    if (emitStart) {
      onEvent({
        type: 'start',
        jobId,
        label,
        action,
        source,
        id: id || 'all',
        command: `${command} ${args.join(' ')}`,
        timestamp: Date.now(),
      });
    } else {
      onEvent({
        type: 'output',
        jobId,
        stream: 'stdout',
        text: `> ${command} ${args.join(' ')}\n`,
        timestamp: Date.now(),
      });
    }

    const child = spawn(command, args, {
      windowsHide: true,
      shell: process.platform === 'win32' && command.toLowerCase().endsWith('.cmd'),
      env: { ...process.env, NO_COLOR: '1' },
    });

    this.activeJobs.set(jobId, child);

    const handleChunk = (chunk, stream) => {
      const text = cleanOutput(chunk.toString('utf8'));
      if (text) {
        onEvent({ type: 'output', jobId, stream, text, timestamp: Date.now() });
      }
    };

    child.stdout.on('data', (c) => handleChunk(c, 'stdout'));
    child.stderr.on('data', (c) => handleChunk(c, 'stderr'));

    child.on('error', (err) => {
      this.activeJobs.delete(jobId);
      onEvent({
        type: 'done',
        jobId,
        code: -1,
        success: false,
        error: err.message,
        timestamp: Date.now(),
      });
    });

    child.on('close', (code) => {
      this.activeJobs.delete(jobId);
      onEvent({
        type: 'done',
        jobId,
        code: code ?? 0,
        success: code === 0,
        timestamp: Date.now(),
      });
    });

    return { jobId, label };
  }

  cancelJob(jobId) {
    const entry = this.activeJobs.get(jobId);
    if (!entry) return false;
    try {
      if (typeof entry.kill === 'function') {
        entry.kill();
      } else {
        entry.cancelled = true;
        if (entry.dlId) this.downloader.cancel(entry.dlId);
        if (entry.child) entry.child.kill();
      }
      this.activeJobs.delete(jobId);
      return true;
    } catch (_) {
      return false;
    }
  }
}

module.exports = { PackageService };
