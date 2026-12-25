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

  // Also grab effective URL if we appended our marker
  const finalUrl = headers['location'] || null;
  const contentLength = headers['content-length'] ? Number(headers['content-length']) : 0;
  const acceptRanges = /bytes/i.test(headers['accept-ranges'] || '');

  return {
    status,
    headers,
    finalUrl,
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
      resolve({
        ok: actual === expected,
        actual,
        expected,
      });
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
  constructor() {
    this.active = new Map(); // id -> { cancelled, procs: [], pollTimer }
    this.seq = 1;
  }

  nextId(prefix = 'dl') {
    return `${prefix}-${this.seq++}`;
  }

  /**
   * Probe a URL via `curl.exe -sSLI` to inspect Content-Length, Accept-Ranges, and filename.
   */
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
   * Download a file using multi-connection byte ranges (IDM style),
   * automatically falling back to single-stream curl if ranges are unsupported.
   */
  async downloadAccelerated({ id, url, destPath, connections = 8, sha256 = null, label = '' }, onEvent) {
    const dlId = id || this.nextId();
    const numConns = Math.max(1, Math.min(16, Number(connections) || 8));
    const tracker = { cancelled: false, procs: [], pollTimer: null };
    this.active.set(dlId, tracker);

    const emit = (evt) => {
      if (typeof onEvent === 'function') onEvent({ id: dlId, label, ...evt });
    };

    try {
      emit({ type: 'status', status: 'probing', message: 'Probing server for range support…', url });

      const probe = await this.probeUrl(url);
      if (tracker.cancelled) throw new Error('Cancelled by user.');

      const targetUrl = (probe.ok && probe.url) ? probe.url : url;
      const totalBytes = probe.ok ? probe.totalBytes : 0;
      const canMultiPart = probe.ok && probe.acceptRanges && totalBytes >= 1024 * 1024 && numConns > 1;

      const finalDir = path.dirname(destPath);
      fs.mkdirSync(finalDir, { recursive: true });

      const startedAt = Date.now();
      let lastBytes = 0;
      let lastTick = startedAt;

      if (canMultiPart) {
        // Compute byte ranges
        const chunkSize = Math.floor(totalBytes / numConns);
        const chunks = [];
        for (let i = 0; i < numConns; i++) {
          const start = i * chunkSize;
          const end = i === numConns - 1 ? totalBytes - 1 : (i + 1) * chunkSize - 1;
          const partPath = `${destPath}.part${i}`;
          chunks.push({ index: i, start, end, expected: end - start + 1, partPath, downloaded: 0 });
        }

        emit({
          type: 'start',
          mode: 'multipart',
          connections: numConns,
          totalBytes,
          destPath,
          url: targetUrl,
          chunks: chunks.map((c) => ({ index: c.index, expected: c.expected, downloaded: 0 })),
        });

        tracker.pollTimer = setInterval(() => {
          const now = Date.now();
          let totalDownloaded = 0;
          const snap = chunks.map((c) => {
            const sz = getFileSizeSafe(c.partPath);
            c.downloaded = Math.min(sz, c.expected);
            totalDownloaded += c.downloaded;
            return { index: c.index, downloaded: c.downloaded, expected: c.expected };
          });
          const dt = Math.max(0.1, (now - lastTick) / 1000);
          const speedBps = Math.max(0, (totalDownloaded - lastBytes) / dt);
          const etaSec = speedBps > 0 ? Math.max(0, Math.round((totalBytes - totalDownloaded) / speedBps)) : null;
          lastBytes = totalDownloaded;
          lastTick = now;
          emit({
            type: 'progress',
            mode: 'multipart',
            downloadedBytes: totalDownloaded,
            totalBytes,
            speedBps,
            etaSec,
            chunks: snap,
          });
        }, 300);

        const runChunk = (chunk) =>
          new Promise((resolve, reject) => {
            if (tracker.cancelled) return reject(new Error('Cancelled by user.'));
            const args = [
              '-sSL',
              '--fail',
              '--retry', '3',
              '--retry-delay', '2',
              '--connect-timeout', '20',
              '--range', `${chunk.start}-${chunk.end}`,
              '-o', chunk.partPath,
              targetUrl,
            ];
            const child = spawn('curl.exe', args, { windowsHide: true, shell: false });
            tracker.procs.push(child);
            let errText = '';
            child.stderr.on('data', (c) => { errText += c.toString('utf8'); });
            child.on('error', reject);
            child.on('close', (code) => {
              if (tracker.cancelled) return reject(new Error('Cancelled by user.'));
              if (code !== 0) {
                return reject(new Error(`Chunk ${chunk.index + 1} failed (exit ${code})${errText ? `: ${errText.trim()}` : ''}`));
              }
              resolve();
            });
          });

        try {
          await Promise.all(chunks.map(runChunk));
        } finally {
          if (tracker.pollTimer) {
            clearInterval(tracker.pollTimer);
            tracker.pollTimer = null;
          }
        }

        if (tracker.cancelled) throw new Error('Cancelled by user.');

        emit({ type: 'status', status: 'merging', message: `Merging ${numConns} chunks…` });
        await mergeParts(chunks.map((c) => c.partPath), destPath);
        for (const c of chunks) {
          try { fs.unlinkSync(c.partPath); } catch (_) {}
        }
      } else {
        // Fallback: single-stream curl download
        emit({
          type: 'start',
          mode: 'single',
          connections: 1,
          totalBytes,
          destPath,
          url: targetUrl,
          fallbackReason: probe.ok
            ? (probe.acceptRanges ? 'File smaller than 1 MB' : 'Server does not advertise byte-range support')
            : 'Range probe unavailable; using single stream',
          chunks: [{ index: 0, downloaded: 0, expected: totalBytes }],
        });

        tracker.pollTimer = setInterval(() => {
          const now = Date.now();
          const sz = getFileSizeSafe(destPath);
          const dt = Math.max(0.1, (now - lastTick) / 1000);
          const speedBps = Math.max(0, (sz - lastBytes) / dt);
          const etaSec = totalBytes > 0 && speedBps > 0 ? Math.max(0, Math.round((totalBytes - sz) / speedBps)) : null;
          lastBytes = sz;
          lastTick = now;
          emit({
            type: 'progress',
            mode: 'single',
            downloadedBytes: sz,
            totalBytes,
            speedBps,
            etaSec,
            chunks: [{ index: 0, downloaded: sz, expected: totalBytes || sz }],
          });
        }, 300);

        try {
          await new Promise((resolve, reject) => {
            if (tracker.cancelled) return reject(new Error('Cancelled by user.'));
            const args = [
              '-sSL',
              '--fail',
              '--retry', '3',
              '--retry-delay', '2',
              '--connect-timeout', '20',
              '-C', '-',
              '-o', destPath,
              targetUrl,
            ];
            const child = spawn('curl.exe', args, { windowsHide: true, shell: false });
            tracker.procs.push(child);
            let errText = '';
            child.stderr.on('data', (c) => { errText += c.toString('utf8'); });
            child.on('error', reject);
            child.on('close', (code) => {
              if (tracker.cancelled) return reject(new Error('Cancelled by user.'));
              if (code !== 0) {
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

      if (sha256) {
        emit({ type: 'status', status: 'verifying', message: 'Verifying SHA256 checksum…' });
        const check = await verifySha256(destPath, sha256);
        if (!check.ok) {
          throw new Error(`SHA256 mismatch! Expected ${check.expected.slice(0, 12)}…, got ${check.actual.slice(0, 12)}…`);
        }
      }

      const finalSize = getFileSizeSafe(destPath);
      const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
      emit({
        type: 'done',
        success: true,
        destPath,
        totalBytes: finalSize,
        elapsedSec,
        mode: canMultiPart ? 'multipart' : 'single',
        verified: Boolean(sha256),
      });

      return { ok: true, destPath, totalBytes: finalSize, mode: canMultiPart ? 'multipart' : 'single', verified: Boolean(sha256) };
    } catch (err) {
      // Clean up leftover .part files if cancelled
      if (tracker.cancelled) {
        for (let i = 0; i < numConns; i++) {
          try { fs.unlinkSync(`${destPath}.part${i}`); } catch (_) {}
        }
      }
      emit({
        type: 'done',
        success: false,
        cancelled: tracker.cancelled,
        error: err.message,
      });
      return { ok: false, cancelled: tracker.cancelled, error: err.message };
    } finally {
      if (tracker.pollTimer) clearInterval(tracker.pollTimer);
      this.active.delete(dlId);
    }
  }

  cancel(dlId) {
    const tracker = this.active.get(dlId);
    if (!tracker) return false;
    tracker.cancelled = true;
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
