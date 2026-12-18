'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RECORD_TARGETS = Object.freeze({
  '@録画開始': 'start',
  '@record_start': 'start',
  '@録画停止': 'stop',
  '@record_stop': 'stop',
  '@録画切替': 'toggle',
  '@record_toggle': 'toggle',
});

const BUILTIN_RECORD_PHRASES = Object.freeze([
  ['録画開始', '@録画開始'],
  ['録画を開始', '@録画開始'],
  ['録画を始めて', '@録画開始'],
  ['録画スタート', '@録画開始'],
  ['録画停止', '@録画停止'],
  ['録画を停止', '@録画停止'],
  ['録画を止めて', '@録画停止'],
  ['録画終了', '@録画停止'],
  ['録画を終了', '@録画停止'],
  ['録画ストップ', '@録画停止'],
]);

function resolveDefaultCsvPath() {
  return path.resolve(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'state',
    'data',
    'obs_scene_commands.csv'
  );
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (i + 1 < text.length && text[i + 1] === '\n') {
        i += 1;
      }
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function normalizeMode(raw, fallback = 'toggle') {
  const m = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (m === 'on' || m === 'off' || m === 'toggle') {
    return m;
  }
  return fallback;
}

function buildActionFromRow(cols) {
  if (!Array.isArray(cols) || cols.length < 2) {
    return null;
  }
  const phrase = String(cols[0] || '').trim();
  if (!phrase || phrase.startsWith('#')) {
    return null;
  }

  const col1 = String(cols[1] || '').trim();
  const kind = col1.toLowerCase();

  if (cols.length >= 5 && kind === 'source') {
    const scene = String(cols[2] || '').trim();
    const target = String(cols[3] || '').trim();
    const mode = normalizeMode(cols[4], 'toggle');
    if (!scene || !target) return null;
    const allScenes = scene === '*' || scene === '全シーン';
    return {
      phrase,
      id: `source:${allScenes ? '*' : scene}:${target}:${mode}`,
      kind: 'source',
      scene: allScenes ? '*' : scene,
      allScenes,
      target,
      mode,
    };
  }

  if (cols.length >= 4 && kind === 'mute') {
    const target = String(cols[2] || '').trim();
    const mode = normalizeMode(cols[3], 'toggle');
    if (!target) return null;
    return {
      phrase,
      id: `mute:${target}:${mode}`,
      kind: 'mute',
      target,
      mode,
    };
  }

  if (cols.length >= 4 && kind === 'signal') {
    const channel = String(cols[2] || '').trim();
    const payload = String(cols[3] || '').trim().toLowerCase();
    if (!channel || !payload) return null;
    return {
      phrase,
      id: `signal:${channel}:${payload}`,
      kind: 'signal',
      target: channel,
      mode: payload,
    };
  }

  if (RECORD_TARGETS[col1]) {
    const action = RECORD_TARGETS[col1];
    return {
      phrase,
      id: `record:${action}`,
      kind: 'record',
      target: col1,
      mode: action,
    };
  }

  if (!col1) return null;
  return {
    phrase,
    id: `scene:${col1}`,
    kind: 'scene',
    target: col1,
    mode: 'switch',
  };
}

function parseObsCommandsText(text) {
  const clean = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
  const rows = parseCsvRows(clean);
  const byId = new Map();
  const seenPhrases = new Set();
  const warnings = [];

  function addEntry(entry) {
    seenPhrases.add(entry.phrase);
    let group = byId.get(entry.id);
    if (!group) {
      group = {
        id: entry.id,
        enabled: true,
        kind: entry.kind,
        scene: entry.scene || '',
        allScenes: Boolean(entry.allScenes),
        target: entry.target,
        mode: entry.mode,
        phrases: [],
      };
      byId.set(entry.id, group);
    }
    if (!group.phrases.includes(entry.phrase)) {
      group.phrases.push(entry.phrase);
    }
  }

  for (let i = 0; i < rows.length; i += 1) {
    const cols = rows[i];
    if (!cols || cols.length === 0) continue;
    const first = String(cols[0] || '').trim();
    if (!first || first.startsWith('#')) continue;
    const entry = buildActionFromRow(cols);
    if (!entry) {
      warnings.push(`row ${i + 1}: ignored`);
      continue;
    }
    addEntry(entry);
  }

  for (const [phrase, target] of BUILTIN_RECORD_PHRASES) {
    if (seenPhrases.has(phrase)) continue;
    const entry = buildActionFromRow([phrase, target]);
    if (entry) {
      addEntry(entry);
    }
  }

  return {
    commands: Array.from(byId.values()),
    warnings,
  };
}

function loadObsCommandsFile(filePath, fsx = fs) {
  const targetPath =
    typeof filePath === 'string' && filePath.trim()
      ? filePath.trim()
      : resolveDefaultCsvPath();

  try {
    if (!fsx.existsSync(targetPath)) {
      return {
        ok: false,
        path: targetPath,
        mtimeMs: 0,
        commands: [],
        warnings: [],
        error: 'csv-not-found',
      };
    }
    const stat = fsx.statSync(targetPath);
    const raw = fsx.readFileSync(targetPath, 'utf8');
    const parsed = parseObsCommandsText(raw);
    return {
      ok: true,
      path: targetPath,
      mtimeMs: Number(stat.mtimeMs || 0),
      commands: parsed.commands,
      warnings: parsed.warnings,
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      path: targetPath,
      mtimeMs: 0,
      commands: [],
      warnings: [],
      error: (err && err.message) || 'csv-read-failed',
    };
  }
}

module.exports = {
  RECORD_TARGETS,
  BUILTIN_RECORD_PHRASES,
  resolveDefaultCsvPath,
  parseCsvRows,
  parseObsCommandsText,
  loadObsCommandsFile,
};
