'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Extract a clean filename from Content-Disposition or URL path.
 */
function inferFilename(url, headers = {}) {
  const cd = headers['content-disposition'] || '';
  const utf8Match = cd.match(/filename\*=UTF-8''([^;\r\n]+)/i);
  if (utf8Match) {
    try {
      return sanitizeFilename(decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, '')));
    } catch (_) {}
  }
  const plainMatch = cd.match(/filename=([^;\r\n]+)/i);
  if (plainMatch) {
    return sanitizeFilename(plainMatch[1].trim().replace(/^["']|["']$/g, ''));
  }
  try {
    const parsed = new URL(url);
    const base = path.basename(parsed.pathname);
    if (base && base !== '/') return sanitizeFilename(decodeURIComponent(base));
  } catch (_) {}
  return 'download.bin';
}

function sanitizeFilename(name) {
  return String(name || 'download.bin').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'download.bin';
}

/**
 * Parse the LAST HTTP response block from `curl -sSLI` output.
 */
function parseCurlHeaders(raw) {
  const blocks = String(raw || '')
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter((b) => /^HTTP\//i.test(b));

  const last = blocks[blocks.length - 1] || '';
  const lines = last.split(/\r?\n/);
  const statusLine = lines[0] || '';
  const statusMatch = statusLine.match(/HTTP\/[\d.]+\s+(\d+)/i);
  const status = statusMatch ? Number(statusMatch[1]) : 0;

  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx === -1) continue;
    const k = lines[i].slice(0, idx).trim().toLowerCase();
    const v = lines[i].slice(idx + 1).trim();
    headers[k] = v;
  }

  const contentLength = headers['content-length'] ? Number(headers['content-length']) : 0;
  const acceptRanges = /bytes/i.test(headers['accept-ranges'] || '');

  return {
    status,
    headers,
    totalBytes: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0,
    acceptRanges,
  };
}

function verifySha256(filePath, expectedHex) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => {
      const actual = hash.digest('hex').toLowerCase();
      const expected = String(expectedHex || '').trim().toLowerCase();
      resolve({ ok: actual === expected, actual, expected });
    });
  });
}

function mergeParts(partPaths, destPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    out.on('error', reject);
    let index = 0;
    const pipeNext = () => {
      if (index >= partPaths.length) {
        out.end();
        out.on('finish', resolve);
        return;
      }
      const partPath = partPaths[index++];
      const inp = fs.createReadStream(partPath);
      inp.on('error', reject);
      inp.on('end', pipeNext);
      inp.pipe(out, { end: false });
    };
    pipeNext();
  });
}

function getFileSizeSafe(p) {
  try {
    return fs.statSync(p).size;
  } catch (_) {
    return 0;
  }
}

class CurlDownloader {
  constructor(storePath = null) {
    this.storePath = storePath;
    this.active = new Map(); // id -> { mode: 'active'|'paused'|'cancelled', procs: [], pollTimer }
    this.records = new Map(); // id -> persisted manifest record
    this.seq = 1;
    if (this.storePath) this._loadStore();
  }

  setStorePath(storePath) {
    this.storePath = storePath;
    this._loadStore();
  }

  _loadStore() {
    if (!this.storePath) return;
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      for (const rec of arr) {
        if (!rec || !rec.id) continue;
        // Any download that was mid-flight when the app closed becomes resumable (paused)
        if (['active', 'probing', 'merging', 'verifying'].includes(rec.status)) {
          rec.status = 'paused';
          rec.message = 'Paused when PackageHub closed — click Resume to continue.';
        }
        // Re-sync exact on-disk progress
        if (rec.status === 'paused' || rec.status === 'error') {
          this._refreshDiskProgress(rec);
        }
        this.records.set(rec.id, rec);
        const m = String(rec.id).match(/-(\d+)$/);
        if (m) this.seq = Math.max(this.seq, Number(m[1]) + 1);
      }
    } catch (_) {}
  }

  _saveStore() {
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const data = Array.from(this.records.values());
      fs.writeFileSync(this.storePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (_) {}
  }

  _refreshDiskProgress(rec) {
    if (!rec) return;
    if (rec.mode === 'multipart' && Array.isArray(rec.chunks) && rec.chunks.length > 0) {
      let sum = 0;
      for (const c of rec.chunks) {
        const sz = getFileSizeSafe(c.partPath);
        c.downloaded = c.expected > 0 ? Math.min(sz, c.expected) : sz;
        sum += c.downloaded;
      }
      rec.downloadedBytes = sum;
    } else if (rec.destPath) {
      rec.downloadedBytes = getFileSizeSafe(rec.destPath);
    }
  }

  listDownloads() {
    const out = [];
    for (const rec of this.records.values()) {
      if (!this.active.has(rec.id) && (rec.status === 'paused' || rec.status === 'error')) {
        this._refreshDiskProgress(rec);
      }
      out.push({ ...rec, chunks: rec.chunks ? rec.chunks.map((c) => ({ ...c })) : [] });
    }
    return out;
  }

  removeDownload(dlId) {
    if (this.active.has(dlId)) this.cancel(dlId);
    const existed = this.records.delete(dlId);
    this._saveStore();
    return existed;
  }

  pauseAllActive() {
    for (const dlId of Array.from(this.active.keys())) {
      this.pause(dlId);
    }
    this._saveStore();
  }

  nextId(prefix = 'dl') {
    return `${prefix}-${this.seq++}`;
  }

  probeUrl(url, timeoutMs = 20000) {
    return new Promise((resolve) => {
      const marker = '__EFFURL__:';
      let stdout = '';
      let stderr = '';
      let done = false;

      const args = ['-sSLI', '--max-time', '15', '-w', `\n${marker}%{url_effective}`, url];
      let child;
      try {
        child = spawn('curl.exe', args, { windowsHide: true, shell: false });
      } catch (err) {
        resolve({ ok: false, error: err.message, url });
        return;
      }

      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try { child.kill(); } catch (_) {}
          resolve({ ok: false, error: 'Probe timed out.', url });
        }
      }, timeoutMs);

      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({ ok: false, error: err.message, url });
        }
      });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);

        const idx = stdout.lastIndexOf(marker);
        const headerPart = idx >= 0 ? stdout.slice(0, idx) : stdout;
        const effectiveUrl = idx >= 0 ? stdout.slice(idx + marker.length).trim() : url;
        const parsed = parseCurlHeaders(headerPart);

        if (code !== 0 || parsed.status >= 400 || parsed.status === 0) {
          resolve({
            ok: false,
            error: stderr.trim() || `HTTP ${parsed.status || 'error'}`,
            url: effectiveUrl || url,
            status: parsed.status,
          });
          return;
        }

        resolve({
          ok: true,
          url: effectiveUrl || url,
          status: parsed.status,
          totalBytes: parsed.totalBytes,
          acceptRanges: parsed.acceptRanges,
          filename: inferFilename(effectiveUrl || url, parsed.headers),
          headers: parsed.headers,
        });
      });
    });
  }

  /**
   * Download (or start fresh) using multi-connection byte ranges (IDM style),
   * falling back automatically to single-stream curl if ranges are unsupported.
   */
  async downloadAccelerated({ id, url, destPath, connections = 8, sha256 = null, label = '' }, onEvent) {
    const dlId = id || this.nextId();
    const numConns = Math.max(1, Math.min(16, Number(connections) || 8));

    const rec = {
      id: dlId,
      label: label || path.basename(destPath),
      url,
      destPath,
      connections: numConns,
      sha256: sha256 || null,
      mode: null,
      totalBytes: 0,
      downloadedBytes: 0,
      status: 'probing',
      message: 'Probing server for range support…',
      chunks: [],
      verified: false,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.records.set(dlId, rec);
    this._saveStore();

    return this._runRecord(rec, onEvent, false);
  }

  /**
   * Resume a paused or failed download from its exact on-disk byte offsets.
   */
  async resume(dlId, onEvent) {
    const rec = this.records.get(dlId);
    if (!rec) return { ok: false, error: 'Download record not found.' };
    if (this.active.has(dlId)) return { ok: false, error: 'Download is already active.' };
    rec.error = null;
    rec.message = 'Resuming download…';
    this._refreshDiskProgress(rec);
    return this._runRecord(rec, onEvent, true);
  }

  async _runRecord(rec, onEvent, isResume) {
    const dlId = rec.id;
    const tracker = { stopReason: null, procs: [], pollTimer: null };
    this.active.set(dlId, tracker);

    const emit = (evt) => {
      if (typeof onEvent === 'function') {
        onEvent({ id: dlId, label: rec.label, ...evt });
      }
    };

    try {
      // Only probe on fresh start (or if we don't yet know mode/totalBytes)
      if (!isResume || !rec.mode) {
        emit({ type: 'status', status: 'probing', message: 'Probing server for range support…', url: rec.url });
        const probe = await this.probeUrl(rec.url);
        if (tracker.stopReason) throw new Error(tracker.stopReason === 'paused' ? 'Paused by user.' : 'Cancelled by user.');

        if (probe.ok && probe.url) rec.url = probe.url;
        rec.totalBytes = probe.ok ? probe.totalBytes : 0;
        const canMultiPart = probe.ok && probe.acceptRanges && rec.totalBytes >= 1024 * 1024 && rec.connections > 1;
        rec.mode = canMultiPart ? 'multipart' : 'single';

        if (canMultiPart) {
          const chunkSize = Math.floor(rec.totalBytes / rec.connections);
          const chunks = [];
          for (let i = 0; i < rec.connections; i++) {
            const start = i * chunkSize;
            const end = i === rec.connections - 1 ? rec.totalBytes - 1 : (i + 1) * chunkSize - 1;
            chunks.push({
              index: i,
              start,
              end,
              expected: end - start + 1,
              partPath: `${rec.destPath}.part${i}`,
              downloaded: 0,
            });
          }
          rec.chunks = chunks;
        } else {
          rec.chunks = [{ index: 0, start: 0, end: Math.max(0, rec.totalBytes - 1), expected: rec.totalBytes, partPath: rec.destPath, downloaded: 0 }];
        }
      }

      fs.mkdirSync(path.dirname(rec.destPath), { recursive: true });
      rec.status = 'active';
      rec.updatedAt = Date.now();
      this._saveStore();

      const startedAt = Date.now();
      this._refreshDiskProgress(rec);
      let lastBytes = rec.downloadedBytes || 0;
      let lastTick = startedAt;

      emit({
        type: 'start',
        mode: rec.mode,
        connections: rec.mode === 'multipart' ? rec.chunks.length : 1,
        totalBytes: rec.totalBytes,
        downloadedBytes: lastBytes,
        destPath: rec.destPath,
        url: rec.url,
        resumed: isResume,
        chunks: rec.chunks.map((c) => ({ index: c.index, expected: c.expected, downloaded: c.downloaded || 0 })),
      });

      const pollOnce = () => {
        const now = Date.now();
        this._refreshDiskProgress(rec);
        const dt = Math.max(0.1, (now - lastTick) / 1000);
        const speedBps = Math.max(0, (rec.downloadedBytes - lastBytes) / dt);
        const etaSec = rec.totalBytes > 0 && speedBps > 0
          ? Math.max(0, Math.round((rec.totalBytes - rec.downloadedBytes) / speedBps))
          : null;
        lastBytes = rec.downloadedBytes;
        lastTick = now;
        rec.updatedAt = now;
        emit({
          type: 'progress',
          mode: rec.mode,
          downloadedBytes: rec.downloadedBytes,
          totalBytes: rec.totalBytes,
          speedBps,
          etaSec,
          chunks: rec.chunks.map((c) => ({ index: c.index, downloaded: c.downloaded, expected: c.expected })),
        });
      };

      tracker.pollTimer = setInterval(pollOnce, 300);

      if (rec.mode === 'multipart') {
        const runChunk = (chunk) =>
          new Promise((resolve, reject) => {
            if (tracker.stopReason) {
              return reject(new Error(tracker.stopReason === 'paused' ? 'Paused by user.' : 'Cancelled by user.'));
            }
            const existingSize = getFileSizeSafe(chunk.partPath);
            // Already complete!
            if (existingSize >= chunk.expected) {
              chunk.downloaded = chunk.expected;
              return resolve();
            }

            const rangeStart = chunk.start + existingSize;
            const args = [
              '-sSL',
              '--fail',
              '--retry', '3',
              '--retry-delay', '2',
              '--connect-timeout', '20',
              '--range', `${rangeStart}-${chunk.end}`,
              rec.url,
            ];

            const flags = existingSize > 0 ? 'a' : 'w';
            const outStream = fs.createWriteStream(chunk.partPath, { flags });
            const child = spawn('curl.exe', args, { windowsHide: true, shell: false });
            tracker.procs.push(child);

            let errText = '';
            child.stdout.pipe(outStream);
            child.stderr.on('data', (c) => { errText += c.toString('utf8'); });
            outStream.on('error', (err) => {
              try { child.kill(); } catch (_) {}
              reject(err);
            });
            child.on('error', (err) => {
              outStream.end();
              reject(err);
            });
            child.on('close', (code) => {
              outStream.end(() => {
                if (tracker.stopReason) {
                  return reject(new Error(tracker.stopReason === 'paused' ? 'Paused by user.' : 'Cancelled by user.'));
                }
                if (code !== 0) {
                  return reject(new Error(`Chunk ${chunk.index + 1} failed (exit ${code})${errText ? `: ${errText.trim()}` : ''}`));
                }
                resolve();
              });
            });
          });

        try {
          await Promise.all(rec.chunks.map(runChunk));
        } finally {
          if (tracker.pollTimer) {
            clearInterval(tracker.pollTimer);
            tracker.pollTimer = null;
          }
        }

        if (tracker.stopReason) throw new Error(tracker.stopReason === 'paused' ? 'Paused by user.' : 'Cancelled by user.');

        rec.status = 'merging';
        rec.message = `Merging ${rec.chunks.length} chunks…`;
        this._saveStore();
        emit({ type: 'status', status: 'merging', message: rec.message });

        await mergeParts(rec.chunks.map((c) => c.partPath), rec.destPath);
        for (const c of rec.chunks) {
          try { fs.unlinkSync(c.partPath); } catch (_) {}
        }
      } else {
        // Single-stream with -C - resume
        try {
          await new Promise((resolve, reject) => {
            if (tracker.stopReason) {
              return reject(new Error(tracker.stopReason === 'paused' ? 'Paused by user.' : 'Cancelled by user.'));
            }
            const args = [
              '-sSL',
              '--fail',
              '--retry', '3',
              '--retry-delay', '2',
              '--connect-timeout', '20',
              '-C', '-',
              '-o', rec.destPath,
              rec.url,
            ];
            const child = spawn('curl.exe', args, { windowsHide: true, shell: false });
            tracker.procs.push(child);
            let errText = '';
            child.stderr.on('data', (c) => { errText += c.toString('utf8'); });
            child.on('error', reject);
            child.on('close', (code) => {
              if (tracker.stopReason) {
                return reject(new Error(tracker.stopReason === 'paused' ? 'Paused by user.' : 'Cancelled by user.'));
              }
              // Exit 33 = range not satisfiable (already complete on disk)
              if (code !== 0 && code !== 33) {
                return reject(new Error(`Single-stream download failed (exit ${code})${errText ? `: ${errText.trim()}` : ''}`));
              }
              resolve();
            });
          });
        } finally {
          if (tracker.pollTimer) {
            clearInterval(tracker.pollTimer);
            tracker.pollTimer = null;
          }
        }
      }

      if (rec.sha256) {
        rec.status = 'verifying';
        rec.message = 'Verifying SHA256 checksum…';
        this._saveStore();
        emit({ type: 'status', status: 'verifying', message: rec.message });
        const check = await verifySha256(rec.destPath, rec.sha256);
        if (!check.ok) {
          throw new Error(`SHA256 mismatch! Expected ${check.expected.slice(0, 12)}…, got ${check.actual.slice(0, 12)}…`);
        }
        rec.verified = true;
      }

      const finalSize = getFileSizeSafe(rec.destPath);
      rec.totalBytes = finalSize;
      rec.downloadedBytes = finalSize;
      rec.status = 'done';
      rec.message = '';
      rec.error = null;
      rec.updatedAt = Date.now();
      this._saveStore();

      emit({
        type: 'done',
        success: true,
        destPath: rec.destPath,
        totalBytes: finalSize,
        elapsedSec: Math.max(0.1, (Date.now() - startedAt) / 1000),
        mode: rec.mode,
        verified: rec.verified,
      });

      return { ok: true, destPath: rec.destPath, totalBytes: finalSize, mode: rec.mode, verified: rec.verified };
    } catch (err) {
      if (tracker.pollTimer) {
        clearInterval(tracker.pollTimer);
        tracker.pollTimer = null;
      }

      if (tracker.stopReason === 'paused') {
        this._refreshDiskProgress(rec);
        rec.status = 'paused';
        rec.message = 'Paused — click Resume to continue.';
        rec.error = null;
        rec.updatedAt = Date.now();
        this._saveStore();
        emit({
          type: 'status',
          status: 'paused',
          message: rec.message,
          downloadedBytes: rec.downloadedBytes,
          totalBytes: rec.totalBytes,
          chunks: rec.chunks.map((c) => ({ index: c.index, downloaded: c.downloaded, expected: c.expected })),
        });
        return { ok: false, paused: true, error: 'Paused by user.' };
      }

      if (tracker.stopReason === 'cancelled') {
        if (rec.mode === 'multipart') {
          for (const c of rec.chunks) {
            try { fs.unlinkSync(c.partPath); } catch (_) {}
          }
        }
        this.records.delete(dlId);
        this._saveStore();
        emit({ type: 'done', success: false, cancelled: true, error: 'Cancelled by user.' });
        return { ok: false, cancelled: true, error: 'Cancelled by user.' };
      }

      this._refreshDiskProgress(rec);
      rec.status = 'error';
      rec.error = err.message;
      rec.updatedAt = Date.now();
      this._saveStore();
      emit({
        type: 'done',
        success: false,
        cancelled: false,
        error: err.message,
        downloadedBytes: rec.downloadedBytes,
        totalBytes: rec.totalBytes,
      });
      return { ok: false, error: err.message };
    } finally {
      if (tracker.pollTimer) clearInterval(tracker.pollTimer);
      this.active.delete(dlId);
    }
  }

  pause(dlId) {
    const tracker = this.active.get(dlId);
    if (!tracker) return false;
    tracker.stopReason = 'paused';
    if (tracker.pollTimer) {
      clearInterval(tracker.pollTimer);
      tracker.pollTimer = null;
    }
    for (const p of tracker.procs) {
      try { p.kill(); } catch (_) {}
    }
    return true;
  }

  cancel(dlId) {
    const tracker = this.active.get(dlId);
    if (!tracker) {
      // Allow deleting leftover paused/error record + .part files
      const rec = this.records.get(dlId);
      if (rec) {
        if (rec.mode === 'multipart' && Array.isArray(rec.chunks)) {
          for (const c of rec.chunks) {
            try { fs.unlinkSync(c.partPath); } catch (_) {}
          }
        }
        this.records.delete(dlId);
        this._saveStore();
        return true;
      }
      return false;
    }
    tracker.stopReason = 'cancelled';
    if (tracker.pollTimer) {
      clearInterval(tracker.pollTimer);
      tracker.pollTimer = null;
    }
    for (const p of tracker.procs) {
      try { p.kill(); } catch (_) {}
    }
    return true;
  }
}

module.exports = {
  CurlDownloader,
  parseCurlHeaders,
  inferFilename,
  sanitizeFilename,
  verifySha256,
};
