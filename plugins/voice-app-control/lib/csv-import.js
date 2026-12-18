'use strict';

const crypto = require('node:crypto');
const defaultFs = require('node:fs');
const path = require('node:path');

const { stripSpaces } = require('./normalizer');

const CONTROL_CHAR_RE = /[\x00-\x1f]/;
const MAX_ANCESTOR_LEVELS = 6;
const DEFAULT_CSV_REL_PARTS = ['state', 'data', 'app_voice_commands.csv'];

function extractExeProcessName(targetPath) {
  const base = path.win32.basename(String(targetPath || ''));
  return base.replace(/\.exe$/i, '');
}

/**
 * Compute a canonical identity key for merging/deduplicating commands by target.
 * @param {string} actionType
 * @param {{ kind?: string, path?: string, processName?: string, appId?: string }} target
 * @returns {string}
 */
function makeTargetKey(actionType, target) {
  const t = target || {};
  const kind = String(t.kind || '');
  if (kind === 'url') {
    return `${actionType}|${kind}|${String(t.path || '').trim()}`;
  }
  if (kind === 'process') {
    return `${actionType}|${kind}|${String(t.processName || '').trim().toLowerCase()}`;
  }
  if (kind === 'store_app' || kind === 'media_app') {
    return `${actionType}|${kind}|${String(t.appId || '').trim().toLowerCase()}|${String(t.processName || '').trim().toLowerCase()}`;
  }
  const p = String(t.path || '').trim().toLowerCase();
  const proc = String(t.processName || '').trim().toLowerCase();
  return `${actionType}|${kind}|${p || proc}`;
}

function buildCsvCommandId(targetKey, usedIds) {
  const hash = crypto.createHash('sha1').update(targetKey).digest('hex').slice(0, 8);
  const baseId = `cmd-csv-${hash}`;
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let n = 2;
  while (usedIds.has(`${baseId}-${n}`)) {
    n += 1;
  }
  const uniqueId = `${baseId}-${n}`;
  usedIds.add(uniqueId);
  return uniqueId;
}

function parseCsvRecords(rawText) {
  const src = (rawText == null ? '' : String(rawText)).replace(/^\uFEFF/, '');
  const records = [];
  let i = 0;
  let line = 1;
  const len = src.length;

  while (i < len) {
    // Check if the current physical line is blank or a # comment line
    let peek = i;
    while (peek < len && (src[peek] === ' ' || src[peek] === '\t')) {
      peek += 1;
    }
    if (peek >= len) {
      break;
    }
    if (src[peek] === '\r' || src[peek] === '\n') {
      i = peek;
      if (src[i] === '\r' && src[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      line += 1;
      continue;
    }
    if (src[peek] === '#') {
      while (i < len && src[i] !== '\r' && src[i] !== '\n') {
        i += 1;
      }
      if (i < len) {
        if (src[i] === '\r' && src[i + 1] === '\n') {
          i += 2;
        } else {
          i += 1;
        }
        line += 1;
      }
      continue;
    }

    const recordLine = line;
    const fields = [];

    while (true) {
      let value = '';
      if (i < len && src[i] === '"') {
        i += 1;
        while (i < len) {
          const ch = src[i];
          if (ch === '"') {
            if (src[i + 1] === '"') {
              value += '"';
              i += 2;
            } else {
              i += 1;
              break;
            }
          } else {
            if (ch === '\r') {
              if (src[i + 1] === '\n') {
                value += '\n';
                i += 2;
              } else {
                value += '\n';
                i += 1;
              }
              line += 1;
            } else if (ch === '\n') {
              value += '\n';
              i += 1;
              line += 1;
            } else {
              value += ch;
              i += 1;
            }
          }
        }
        while (i < len && src[i] !== ',' && src[i] !== '\r' && src[i] !== '\n') {
          if (src[i] !== ' ' && src[i] !== '\t') {
            value += src[i];
          }
          i += 1;
        }
      } else {
        while (i < len && src[i] !== ',' && src[i] !== '\r' && src[i] !== '\n') {
          value += src[i];
          i += 1;
        }
      }

      fields.push(value);

      if (i < len && src[i] === ',') {
        i += 1;
        continue;
      }
      break;
    }

    if (i < len) {
      if (src[i] === '\r' && src[i + 1] === '\n') {
        i += 2;
      } else if (src[i] === '\r' || src[i] === '\n') {
        i += 1;
      }
      line += 1;
    }

    records.push({ line: recordLine, fields });
  }

  return records;
}

/**
 * Parse 3-column app_voice_commands.csv text (RFC 4180 with BOM/CRLF/# comments).
 * @param {string} text
 * @returns {{ rows: Array<{ phrase: string, kind: 'start'|'stop', target: string, line: number }>, warnings: string[] }}
 */
function parseAppVoiceCsv(text) {
  const records = parseCsvRecords(text);
  const rows = [];
  const warnings = [];

  for (const rec of records) {
    const { line, fields } = rec;
    if (fields.length < 3) {
      warnings.push(`Line ${line}: expected 3 columns, got ${fields.length}`);
      continue;
    }
    if (fields.length > 3 && fields.slice(3).some((extra) => extra.trim() !== '')) {
      warnings.push(`Line ${line}: unexpected extra column values`);
      continue;
    }

    const phrase = fields[0].trim();
    const kind = fields[1].trim().toLowerCase();
    const target = fields[2].trim();

    if (!phrase || !kind || !target) {
      warnings.push(`Line ${line}: empty required column`);
      continue;
    }
    if (kind !== 'start' && kind !== 'stop') {
      warnings.push(`Line ${line}: unsupported kind "${fields[1].trim()}"`);
      continue;
    }
    if (CONTROL_CHAR_RE.test(phrase) || CONTROL_CHAR_RE.test(target)) {
      warnings.push(`Line ${line}: control characters are not allowed`);
      continue;
    }

    rows.push({ phrase, kind, target, line });
  }

  return { rows, warnings };
}

function rowToActionAndTarget(row) {
  const target = row.target;
  if (row.kind === 'start') {
    let kind = 'exe';
    let processName = '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(target)) {
      kind = 'url';
    } else if (/\.(bat|cmd)$/i.test(target)) {
      kind = 'bat';
    } else if (/\.lnk$/i.test(target)) {
      kind = 'shortcut';
    } else {
      processName = extractExeProcessName(target);
    }
    return {
      actionType: 'app_start',
      target: {
        kind,
        path: target,
        args: [],
        workingDir: '',
        processName,
        appId: '',
      },
    };
  }

  const looksLikeExe = /[\\/]/.test(target) || /\.exe$/i.test(target);
  if (looksLikeExe) {
    return {
      actionType: 'app_stop',
      target: {
        kind: 'exe',
        path: target,
        args: [],
        workingDir: '',
        processName: extractExeProcessName(target),
        appId: '',
      },
    };
  }

  return {
    actionType: 'app_stop',
    target: {
      kind: 'process',
      path: '',
      args: [],
      workingDir: '',
      processName: target,
      appId: '',
    },
  };
}

/**
 * Convert parsed CSV rows into normalized CommandEntry objects, merging phrases for identical targets.
 * @param {Array<{ phrase: string, kind: 'start'|'stop', target: string }>} rows
 * @returns {Array<object>}
 */
function csvRowsToCommands(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return [];
  }

  const byKey = new Map();
  const ordered = [];
  const usedIds = new Set();

  for (const row of rows) {
    if (!row || typeof row.phrase !== 'string' || typeof row.target !== 'string') {
      continue;
    }
    const phrase = row.phrase.trim();
    const stripped = stripSpaces(phrase);
    if (!stripped) {
      continue;
    }

    const mapped = rowToActionAndTarget(row);
    const key = makeTargetKey(mapped.actionType, mapped.target);
    let entry = byKey.get(key);

    if (!entry) {
      entry = {
        id: buildCsvCommandId(key, usedIds),
        name: phrase,
        enabled: true,
        phrases: [phrase],
        actionType: mapped.actionType,
        target: mapped.target,
        options: {
          skipIfRunning: true,
          stopWaitMs: 3000,
        },
        _seenStripped: new Set([stripped]),
      };
      byKey.set(key, entry);
      ordered.push(entry);
    } else if (!entry._seenStripped.has(stripped)) {
      entry.phrases.push(phrase);
      entry._seenStripped.add(stripped);
    }
  }

  return ordered.map(({ _seenStripped, ...clean }) => clean);
}

/**
 * Locate state/data/app_voice_commands.csv via SCRIPTS_ROOT or up to 6 ancestor levels from pluginDir.
 * @param {{ pluginDir?: string, env?: Record<string, string | undefined>, fs?: object }} [opts]
 * @returns {string}
 */
function findDefaultCsvPath(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const fsImpl = safeOpts.fs || defaultFs;
  const envObj = safeOpts.env || process.env;

  const scriptsRoot =
    envObj && typeof envObj.SCRIPTS_ROOT === 'string'
      ? envObj.SCRIPTS_ROOT.trim()
      : '';
  if (scriptsRoot) {
    const envCandidate = path.join(path.resolve(scriptsRoot), ...DEFAULT_CSV_REL_PARTS);
    if (fsImpl.existsSync(envCandidate)) {
      return envCandidate;
    }
  }

  if (typeof safeOpts.pluginDir === 'string' && safeOpts.pluginDir.trim()) {
    let current = path.resolve(safeOpts.pluginDir);
    for (let depth = 0; depth <= MAX_ANCESTOR_LEVELS; depth += 1) {
      const candidate = path.join(current, ...DEFAULT_CSV_REL_PARTS);
      if (fsImpl.existsSync(candidate)) {
        return candidate;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  return '';
}

module.exports = {
  parseAppVoiceCsv,
  csvRowsToCommands,
  findDefaultCsvPath,
  makeTargetKey,
};
