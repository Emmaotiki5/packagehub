'use strict';

/**
 * Strip ANSI escape sequences and carriage-return progress frames.
 */
function cleanOutput(raw) {
  if (!raw) return '';
  return raw
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '\n');
}

/**
 * Split a winget stdout block into clean, non-spinner lines.
 */
function getWingetLines(raw) {
  return cleanOutput(raw)
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      // Skip spinner/progress lines
      if (/^[-\\|/\s]+$/.test(t) && !/^-{10,}$/.test(t)) return false;
      if (/^[\u2588\u2591\u2592\u2593\s]+(\d+(\.\d+)?\s*(KB|MB|GB|%)?.*)?$/i.test(t)) return false;
      if (t.startsWith('<additional entries truncated')) return false;
      return true;
    });
}

/**
 * Parse a winget fixed-width table into an array of row objects
 * keyed by lower-cased header column names.
 */
function parseWingetTable(raw) {
  const lines = getWingetLines(raw);
  const sepIndex = lines.findIndex((line) => /^-{10,}$/.test(line.trim()));
  if (sepIndex < 1) return [];

  const headerLine = lines[sepIndex - 1];
  const columns = [];
  const headerRegex = /\S+(?:\s+\S+)*/g;
  let match;
  // Detect columns by runs of 2+ spaces in header
  const colRegex = /(?:\S(?:(?!\s{2,}).)*)/g;
  while ((match = colRegex.exec(headerLine)) !== null) {
    columns.push({
      key: match[0].trim().toLowerCase(),
      start: match.index,
      end: headerLine.length,
    });
  }
  if (columns.length === 0) return [];
  for (let i = 0; i < columns.length - 1; i++) {
    columns[i].end = columns[i + 1].start;
  }
  columns[columns.length - 1].end = Infinity;

  const rows = [];
  for (let i = sepIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    // Stop at footer summary lines like "3 upgrades available."
    if (/^\d+\s+upgrades?\s+available/i.test(line.trim())) break;
    if (/^The following packages have/i.test(line.trim())) break;
    if (/^No (installed )?package(s)? found/i.test(line.trim())) break;

    const row = {};
    for (const col of columns) {
      const value =
        col.end === Infinity
          ? line.slice(col.start).trim()
          : line.slice(col.start, col.end).trim();
      row[col.key] = value;
    }
    if (row.id && row.id.includes('.') || (row.name && row.id)) {
      rows.push(row);
    }
  }
  return rows;
}

function parseWingetSearch(raw) {
  return parseWingetTable(raw).map((r) => ({
    source: 'winget',
    name: r.name || r.id,
    id: r.id,
    version: r.version || '',
    available: '',
    match: r.match || '',
    description: '',
  }));
}

function parseWingetList(raw) {
  return parseWingetTable(raw).map((r) => ({
    source: 'winget',
    name: r.name || r.id,
    id: r.id,
    version: r.version || '',
    available: r.available || '',
    hasUpdate: Boolean(r.available && r.available.trim()),
  }));
}

function parseWingetShow(raw) {
  const lines = cleanOutput(raw).split('\n');
  const info = {
    source: 'winget',
    raw: cleanOutput(raw).trim(),
    description: '',
    publisher: '',
    homepage: '',
    license: '',
    version: '',
    name: '',
    tags: [],
    installerUrl: '',
    installerType: '',
    installerSha256: '',
  };

  let inDesc = false;
  let inTags = false;
  const descLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inDesc) descLines.push('');
      continue;
    }

    if (trimmed.startsWith('Found ')) {
      const m = trimmed.match(/^Found\s+(.+?)\s+\[(.+?)\]/);
      if (m) {
        info.name = m[1].trim();
        info.id = m[2].trim();
      }
      continue;
    }

    if (/^(Version|Publisher|Homepage|License|Description|Tags|Author|Publisher Url|License Url|Release Notes|Installer|Installer Type|Installer Url|Installer SHA256):/i.test(trimmed)) {
      inDesc = false;
      inTags = false;
      const idx = trimmed.indexOf(':');
      const key = trimmed.slice(0, idx).trim().toLowerCase();
      const val = trimmed.slice(idx + 1).trim();

      if (key === 'version') info.version = val;
      else if (key === 'publisher' || key === 'author') info.publisher = info.publisher || val;
      else if (key === 'homepage' || key === 'publisher url') info.homepage = info.homepage || val;
      else if (key === 'license') info.license = val;
      else if (key === 'installer type') info.installerType = val.toLowerCase();
      else if (key === 'installer url') info.installerUrl = val;
      else if (key === 'installer sha256') info.installerSha256 = val.toLowerCase();
      else if (key === 'description') {
        inDesc = true;
        if (val) descLines.push(val);
      } else if (key === 'tags') {
        inTags = true;
        if (val) info.tags.push(val);
      }
      continue;
    }

    if (inDesc && /^\s{2,}/.test(line)) {
      descLines.push(trimmed);
    } else if (inTags && /^\s{2,}/.test(line)) {
      info.tags.push(trimmed);
    } else {
      inDesc = false;
      inTags = false;
    }
  }

  info.description = descLines.join('\n').trim();
  return info;
}

/**
 * Parse `choco search <query> --limit-output` -> `id|version`
 */
function parseChocoLimitOutput(raw, source = 'choco') {
  const lines = cleanOutput(raw).split('\n');
  const items = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || !t.includes('|')) continue;
    const parts = t.split('|');
    if (parts.length < 2) continue;
    const id = parts[0].trim();
    const version = parts[1].trim();
    if (!id || id.startsWith('Chocolatey ')) continue;
    items.push({
      source,
      name: formatChocoName(id),
      id,
      version,
      available: '',
      hasUpdate: false,
      description: '',
    });
  }
  return items;
}

/**
 * Parse `choco outdated --limit-output` -> `id|current|available|pinned`
 */
function parseChocoOutdated(raw) {
  const map = new Map();
  const lines = cleanOutput(raw).split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (!t || !t.includes('|')) continue;
    const [id, current, available, pinned] = t.split('|').map((s) => (s || '').trim());
    if (!id || !available) continue;
    map.set(id.toLowerCase(), {
      id,
      current,
      available,
      pinned: pinned === 'true',
    });
  }
  return map;
}

function parseChocoInfo(raw) {
  const cleaned = cleanOutput(raw).trim();
  const lines = cleaned.split('\n');
  const info = {
    source: 'choco',
    raw: cleaned,
    name: '',
    version: '',
    publisher: '',
    homepage: '',
    license: '',
    description: '',
    tags: [],
  };

  let inDesc = false;
  const descLines = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;

    if (!info.name && /^(\S+)\s+([\d.]+[\w.-]*)/.test(t) && !t.includes(':')) {
      const m = t.match(/^(\S+)\s+([\d.]+[\w.-]*)/);
      if (m) {
        info.id = m[1];
        info.name = formatChocoName(m[1]);
        info.version = m[2];
      }
      continue;
    }

    const titleMatch = t.match(/^Title:\s*(.+?)(?:\s*\|\s*Published:|$)/i);
    if (titleMatch) {
      info.name = titleMatch[1].trim();
      continue;
    }
    const siteMatch = t.match(/Software Site:\s*(\S+)/i);
    if (siteMatch) {
      info.homepage = siteMatch[1].trim();
      continue;
    }
    const licMatch = t.match(/Software License:\s*(\S+)/i);
    if (licMatch) {
      info.license = licMatch[1].trim();
      continue;
    }
    const tagMatch = t.match(/^Tags:\s*(.+)$/i);
    if (tagMatch) {
      info.tags = tagMatch[1].trim().split(/\s+/).filter(Boolean);
      continue;
    }
    if (/^Summary:/i.test(t) && !info.description) {
      info.description = t.replace(/^Summary:\s*/i, '').trim();
      continue;
    }
    if (/^Description:/i.test(t)) {
      inDesc = true;
      const rest = t.replace(/^Description:\s*/i, '').trim();
      if (rest) descLines.push(rest);
      continue;
    }
    if (inDesc) {
      if (/^(Tags|Release Notes|Software Site|Software License|Package Source|Package Approved|Chocolatey):/i.test(t)) {
        inDesc = false;
      } else {
        descLines.push(t);
      }
    }
  }

  if (descLines.length > 0) {
    info.description = descLines.join('\n').trim();
  }
  return info;
}

function formatChocoName(id) {
  return id
    .replace(/[-_.]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Parse `scoop search <query>` output.
 * Handles both table format (Name | Version | Source | Binaries) and "'bucket' bucket:" list format.
 */
function parseScoopSearch(raw) {
  const lines = cleanOutput(raw).split('\n').map((l) => l.trim()).filter(Boolean);
  const items = [];
  const seen = new Set();

  for (const line of lines) {
    if (/^Results from/i.test(line)) continue;
    if (/^Name\s+Version/i.test(line)) continue;
    if (/^-{3,}/.test(line)) continue;
    if (/^'[^']+'\s+bucket:/i.test(line)) continue;
    if (/^WARN/i.test(line)) continue;

    // Table format: name   version   bucket   [binaries]
    const parts = line.split(/\s{2,}/);
    if (parts.length >= 2 && /^[a-z0-9][a-z0-9._-]*$/i.test(parts[0]) && /^[\d][\w.+-]*$/.test(parts[1])) {
      const id = parts[0];
      if (!seen.has(id.toLowerCase())) {
        seen.add(id.toLowerCase());
        items.push({
          source: 'scoop',
          name: formatChocoName(id),
          id,
          version: parts[1],
          available: '',
          match: parts[2] ? `Bucket: ${parts[2]}` : '',
          description: '',
        });
      }
      continue;
    }

    // Legacy format: appname (version)
    const legacy = line.match(/^([a-z0-9][a-z0-9._-]*)\s+\(([^)]+)\)/i);
    if (legacy && !seen.has(legacy[1].toLowerCase())) {
      seen.add(legacy[1].toLowerCase());
      items.push({
        source: 'scoop',
        name: formatChocoName(legacy[1]),
        id: legacy[1],
        version: legacy[2],
        available: '',
        match: '',
        description: '',
      });
    }
  }
  return items;
}

/**
 * Parse `scoop list` output -> Name | Version | Source | Updated | Info
 */
function parseScoopList(raw) {
  const lines = cleanOutput(raw).split('\n').map((l) => l.trim()).filter(Boolean);
  const items = [];
  let inTable = false;

  for (const line of lines) {
    if (/^-{3,}/.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (/^There aren't any apps/i.test(line)) break;

    const parts = line.split(/\s{2,}/);
    if (parts.length >= 2 && parts[0]) {
      items.push({
        source: 'scoop',
        name: formatChocoName(parts[0]),
        id: parts[0],
        version: parts[1] || '',
        available: '',
        hasUpdate: false,
      });
    }
  }
  return items;
}

/**
 * Parse `scoop status` output -> Name | Installed Version | Latest Version
 */
function parseScoopStatus(raw) {
  const map = new Map();
  const lines = cleanOutput(raw).split('\n').map((l) => l.trim()).filter(Boolean);
  let inTable = false;

  for (const line of lines) {
    if (/^-{3,}/.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    const parts = line.split(/\s{2,}/);
    if (parts.length >= 3 && parts[0] && parts[2]) {
      map.set(parts[0].toLowerCase(), {
        id: parts[0],
        current: parts[1],
        available: parts[2],
      });
    }
  }
  return map;
}

function parseScoopInfo(raw) {
  const cleaned = cleanOutput(raw).trim();
  const info = {
    source: 'scoop',
    raw: cleaned,
    name: '',
    version: '',
    publisher: '',
    homepage: '',
    license: '',
    description: '',
    tags: [],
  };

  for (const line of cleaned.split('\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!val) continue;

    if (key === 'name') {
      info.id = val;
      info.name = formatChocoName(val);
    } else if (key === 'version') info.version = val;
    else if (key === 'description') info.description = val;
    else if (key === 'website' || key === 'homepage') info.homepage = val;
    else if (key === 'license') info.license = val;
    else if (key === 'bucket') info.publisher = `Scoop (${val})`;
    else if (key === 'binaries') info.tags = val.split(/\s+/).filter(Boolean).slice(0, 8);
  }
  return info;
}

module.exports = {
  cleanOutput,
  parseWingetTable,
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
  formatChocoName,
};
