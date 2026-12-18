'use strict';

const crypto = require('node:crypto');
const defaultFs = require('node:fs');
const path = require('node:path');

const { stripSpaces } = require('./normalizer');
const {
  parseAppVoiceCsv,
  csvRowsToCommands,
  findDefaultCsvPath,
  makeTargetKey,
} = require('./csv-import');

const ACTION_TYPES = Object.freeze([
  'app_start',
  'app_stop',
  'media_play',
  'media_pause',
  'media_next',
  'media_prev',
]);

const ALLOWED_KINDS_BY_ACTION = Object.freeze({
  app_start: new Set(['exe', 'bat', 'shortcut', 'url', 'store_app']),
  app_stop: new Set(['exe', 'process']),
  media_play: new Set(['media_app']),
  media_pause: new Set(['media_app']),
  media_next: new Set(['media_app']),
  media_prev: new Set(['media_app']),
});

const AUMID_RE = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;
const STORE_VERSION = 1;
const MIN_STOP_WAIT_MS = 500;
const MAX_STOP_WAIT_MS = 15000;
const DEFAULT_STOP_WAIT_MS = 3000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readCleanString(value, fieldName) {
  if (value === undefined || value === null) {
    return { ok: true, value: '' };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: `${fieldName} must be a string` };
  }
  const trimmed = value.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: `Control characters are not allowed in ${fieldName}` };
  }
  return { ok: true, value: trimmed };
}

function validatePhrases(rawPhrases) {
  if (!Array.isArray(rawPhrases)) {
    return { ok: false, error: 'phrases must be an array' };
  }
  const phrases = [];
  const seenStripped = new Set();
  for (let i = 0; i < rawPhrases.length; i += 1) {
    const item = rawPhrases[i];
    if (typeof item !== 'string') {
      return { ok: false, error: `phrases[${i}] must be a string` };
    }
    const trimmed = item.trim();
    if (CONTROL_CHAR_RE.test(trimmed)) {
      return { ok: false, error: `Control characters are not allowed in phrases[${i}]` };
    }
    const stripped = stripSpaces(trimmed);
    if (!stripped) {
      continue;
    }
    if (!seenStripped.has(stripped)) {
      seenStripped.add(stripped);
      phrases.push(trimmed);
    }
  }
  if (phrases.length === 0) {
    return { ok: false, error: 'phrases must contain at least one non-empty phrase' };
  }
  return { ok: true, value: phrases };
}

function validateTarget(actionType, rawTarget) {
  if (!isPlainObject(rawTarget)) {
    return { ok: false, error: 'target must be an object' };
  }
  const kind = typeof rawTarget.kind === 'string' ? rawTarget.kind.trim() : '';
  const allowedKinds = ALLOWED_KINDS_BY_ACTION[actionType];
  if (!allowedKinds || !allowedKinds.has(kind)) {
    return { ok: false, error: `target.kind "${kind}" is not allowed for actionType "${actionType}"` };
  }

  const targetPathRes = readCleanString(rawTarget.path, 'target.path');
  if (!targetPathRes.ok) return targetPathRes;
  const workingDirRes = readCleanString(rawTarget.workingDir, 'target.workingDir');
  if (!workingDirRes.ok) return workingDirRes;
  const processNameRes = readCleanString(rawTarget.processName, 'target.processName');
  if (!processNameRes.ok) return processNameRes;
  const appIdRes = readCleanString(rawTarget.appId, 'target.appId');
  if (!appIdRes.ok) return appIdRes;

  let args = [];
  if (rawTarget.args !== undefined) {
    if (!Array.isArray(rawTarget.args)) {
      return { ok: false, error: 'target.args must be an array' };
    }
    args = [];
    for (let i = 0; i < rawTarget.args.length; i += 1) {
      const arg = rawTarget.args[i];
      if (typeof arg !== 'string') {
        return { ok: false, error: `target.args[${i}] must be a string` };
      }
      if (CONTROL_CHAR_RE.test(arg)) {
        return { ok: false, error: `Control characters are not allowed in target.args[${i}]` };
      }
      args.push(arg);
    }
  }

  const targetPath = targetPathRes.value;
  const workingDir = workingDirRes.value;
  const processName = processNameRes.value;
  const appId = appIdRes.value;

  if (kind === 'url') {
    if (!targetPath) {
      return { ok: false, error: 'target.path is required for url' };
    }
    let parsed;
    try {
      parsed = new URL(targetPath);
    } catch (_) {
      return { ok: false, error: 'target.path must be a valid http/https URL' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: `Disallowed URL protocol "${parsed.protocol}"` };
    }
  } else if (kind === 'store_app') {
    if (!AUMID_RE.test(appId)) {
      return { ok: false, error: 'target.appId must be a valid Store App AUMID' };
    }
  } else if (kind === 'exe' || kind === 'bat' || kind === 'shortcut') {
    if (actionType === 'app_start' && !targetPath) {
      return { ok: false, error: `target.path is required for ${actionType}/${kind}` };
    }
    if (actionType === 'app_stop' && !targetPath && !processName) {
      return { ok: false, error: 'target.path or target.processName is required for app_stop/exe' };
    }
  } else if (kind === 'process') {
    if (!processName) {
      return { ok: false, error: 'target.processName is required for process' };
    }
  } else if (kind === 'media_app') {
    if (!appId && !processName) {
      return { ok: false, error: 'target.appId or target.processName is required for media_app' };
    }
  }

  return {
    ok: true,
    value: {
      kind,
      path: targetPath,
      args,
      workingDir,
      processName,
      appId,
    },
  };
}

function validateOptions(rawOptions) {
  if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
    return { ok: false, error: 'options must be an object' };
  }
  const src = rawOptions || {};
  let skipIfRunning = true;
  if (src.skipIfRunning !== undefined) {
    if (typeof src.skipIfRunning !== 'boolean') {
      return { ok: false, error: 'options.skipIfRunning must be a boolean' };
    }
    skipIfRunning = src.skipIfRunning;
  }

  let stopWaitMs = DEFAULT_STOP_WAIT_MS;
  if (src.stopWaitMs !== undefined) {
    if (typeof src.stopWaitMs !== 'number' || !Number.isFinite(src.stopWaitMs)) {
      return { ok: false, error: 'options.stopWaitMs must be a finite number' };
    }
    stopWaitMs = Math.min(
      MAX_STOP_WAIT_MS,
      Math.max(MIN_STOP_WAIT_MS, Math.round(src.stopWaitMs))
    );
  }

  return {
    ok: true,
    value: { skipIfRunning, stopWaitMs },
  };
}

/**
 * Validate and normalize a single command entry into a clean canonical shape.
 * @param {unknown} raw
 * @returns {{ ok: true, command: object } | { ok: false, error: string }}
 */
function validateCommand(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Command must be an object' };
  }

  const actionType = typeof raw.actionType === 'string' ? raw.actionType.trim() : '';
  if (!ACTION_TYPES.includes(actionType)) {
    return { ok: false, error: `Invalid actionType "${String(raw.actionType || '')}"` };
  }

  const phrasesRes = validatePhrases(raw.phrases);
  if (!phrasesRes.ok) return phrasesRes;

  const targetRes = validateTarget(actionType, raw.target);
  if (!targetRes.ok) return targetRes;

  const optionsRes = validateOptions(raw.options);
  if (!optionsRes.ok) return optionsRes;

  const idRes = readCleanString(raw.id, 'id');
  if (!idRes.ok) return idRes;
  const id = idRes.value || `cmd-${crypto.randomUUID().slice(0, 8)}`;

  const nameRes = readCleanString(raw.name, 'name');
  if (!nameRes.ok) return nameRes;
  const name = nameRes.value || phrasesRes.value[0];

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      return { ok: false, error: 'enabled must be a boolean' };
    }
    enabled = raw.enabled;
  }

  return {
    ok: true,
    command: {
      id,
      name,
      enabled,
      phrases: phrasesRes.value,
      actionType,
      target: targetRes.value,
      options: optionsRes.value,
    },
  };
}

/**
 * Validate and normalize the full store data structure.
 * @param {unknown} raw
 * @returns {{ ok: true, data: object } | { ok: false, error: string }}
 */
function validateStoreData(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Store data must be an object' };
  }

  if (raw.version !== undefined && raw.version !== STORE_VERSION) {
    return { ok: false, error: `Unsupported store version "${String(raw.version)}"` };
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      return { ok: false, error: 'enabled must be a boolean' };
    }
    enabled = raw.enabled;
  }

  let dedupeSec = 3.0;
  if (raw.dedupeSec !== undefined) {
    if (typeof raw.dedupeSec !== 'number' || !Number.isFinite(raw.dedupeSec) || raw.dedupeSec < 0) {
      return { ok: false, error: 'dedupeSec must be a non-negative finite number' };
    }
    dedupeSec = raw.dedupeSec;
  }

  let maxUtteranceAgeSec = 30;
  if (raw.maxUtteranceAgeSec !== undefined) {
    if (
      typeof raw.maxUtteranceAgeSec !== 'number' ||
      !Number.isFinite(raw.maxUtteranceAgeSec) ||
      raw.maxUtteranceAgeSec < 0
    ) {
      return { ok: false, error: 'maxUtteranceAgeSec must be a non-negative finite number' };
    }
    maxUtteranceAgeSec = raw.maxUtteranceAgeSec;
  }

  let importedCsvPaths = [];
  if (raw.importedCsvPaths !== undefined) {
    if (!Array.isArray(raw.importedCsvPaths)) {
      return { ok: false, error: 'importedCsvPaths must be an array' };
    }
    for (let i = 0; i < raw.importedCsvPaths.length; i += 1) {
      const p = raw.importedCsvPaths[i];
      if (typeof p !== 'string' || CONTROL_CHAR_RE.test(p)) {
        return { ok: false, error: `importedCsvPaths[${i}] must be a clean string` };
      }
      if (p.trim()) {
        importedCsvPaths.push(p.trim());
      }
    }
  }

  if (!Array.isArray(raw.commands)) {
    return { ok: false, error: 'commands must be an array' };
  }

  const commands = [];
  const seenIds = new Set();
  for (let i = 0; i < raw.commands.length; i += 1) {
    const res = validateCommand(raw.commands[i]);
    if (!res.ok) {
      return { ok: false, error: `commands[${i}]: ${res.error}` };
    }
    if (seenIds.has(res.command.id)) {
      return { ok: false, error: `Duplicate command id "${res.command.id}"` };
    }
    seenIds.add(res.command.id);
    commands.push(res.command);
  }

  return {
    ok: true,
    data: {
      version: STORE_VERSION,
      enabled,
      dedupeSec,
      maxUtteranceAgeSec,
      importedCsvPaths,
      commands,
    },
  };
}

function createEmptyStoreData() {
  return {
    version: STORE_VERSION,
    enabled: true,
    dedupeSec: 3.0,
    maxUtteranceAgeSec: 30,
    importedCsvPaths: [],
    commands: [],
  };
}

function cloneData(data) {
  return structuredClone(data);
}

function formatCorruptTimestamp(nowFn) {
  try {
    const raw = nowFn();
    if (raw instanceof Date && Number.isFinite(raw.getTime())) {
      return String(Math.floor(raw.getTime()));
    }
    const n = Number(raw);
    if (Number.isFinite(n)) {
      return String(Math.floor(n));
    }
  } catch (_) {
    // Fall back to Date.now() below
  }
  return String(Date.now());
}

function backupCorruptFile(fsImpl, sourcePath, corruptPath) {
  try {
    fsImpl.renameSync(sourcePath, corruptPath);
    return;
  } catch (_) {
    // Fallback for cross-device or limited fs mocks
  }
  fsImpl.copyFileSync(sourcePath, corruptPath);
  if (typeof fsImpl.unlinkSync === 'function') {
    fsImpl.unlinkSync(sourcePath);
  }
}

/**
 * Create a persistent validated command store backed by <dataDir>/commands.json.
 * @param {{ dataDir: string, pluginDir?: string, env?: Record<string, string | undefined>, fs?: object, now?: () => number | Date }} opts
 */
function createStore(opts) {
  if (!opts || typeof opts.dataDir !== 'string' || !opts.dataDir.trim()) {
    throw new Error('createStore requires a non-empty dataDir');
  }
  const dataDir = opts.dataDir;
  const pluginDir = typeof opts.pluginDir === 'string' ? opts.pluginDir : '';
  const envObj = opts.env || process.env;
  const fsImpl = opts.fs || defaultFs;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const commandsPath = path.join(dataDir, 'commands.json');
  const tmpPath = path.join(dataDir, 'commands.json.tmp');

  let state = createEmptyStoreData();
  let loadError = '';

  function getData() {
    return cloneData(state);
  }

  function getLoadError() {
    return loadError;
  }

  function save(nextData) {
    const validated = validateStoreData(nextData);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    try {
      fsImpl.mkdirSync(dataDir, { recursive: true });
      fsImpl.writeFileSync(tmpPath, JSON.stringify(validated.data, null, 2) + '\n', 'utf8');
      fsImpl.renameSync(tmpPath, commandsPath);
      state = validated.data;
      loadError = '';
      return { ok: true, data: getData() };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  function mergeCsvTextIntoState(text, sourceTag) {
    const { rows, warnings } = parseAppVoiceCsv(text);
    const incoming = csvRowsToCommands(rows);

    const next = cloneData(state);
    const byTargetKey = new Map();
    const usedIds = new Set();
    for (const cmd of next.commands) {
      byTargetKey.set(makeTargetKey(cmd.actionType, cmd.target), cmd);
      usedIds.add(cmd.id);
    }

    let addedCommands = 0;
    let addedPhrases = 0;
    let skippedDuplicates = 0;

    for (const candidate of incoming) {
      const checked = validateCommand(candidate);
      if (!checked.ok) {
        warnings.push(`Skipped invalid CSV command: ${checked.error}`);
        continue;
      }
      const validCmd = checked.command;
      const key = makeTargetKey(validCmd.actionType, validCmd.target);
      const existing = byTargetKey.get(key);

      if (existing) {
        const existingStripped = new Set(existing.phrases.map((p) => stripSpaces(p)));
        for (const phrase of validCmd.phrases) {
          const sp = stripSpaces(phrase);
          if (!existingStripped.has(sp)) {
            existing.phrases.push(phrase);
            existingStripped.add(sp);
            addedPhrases += 1;
          } else {
            skippedDuplicates += 1;
          }
        }
      } else {
        let uniqueId = validCmd.id;
        let suffix = 2;
        while (usedIds.has(uniqueId)) {
          uniqueId = `${validCmd.id}-${suffix}`;
          suffix += 1;
        }
        validCmd.id = uniqueId;
        usedIds.add(uniqueId);
        next.commands.push(validCmd);
        byTargetKey.set(key, validCmd);
        addedCommands += 1;
      }
    }

    if (typeof sourceTag === 'string' && sourceTag.trim()) {
      const tag = sourceTag.trim();
      if (!next.importedCsvPaths.includes(tag)) {
        next.importedCsvPaths.push(tag);
      }
    }

    return {
      next,
      addedCommands,
      addedPhrases,
      skippedDuplicates,
      warnings,
    };
  }

  function importFromCsvText(text, sourceTag) {
    const merged = mergeCsvTextIntoState(text, sourceTag);
    const saveRes = save(merged.next);
    if (!saveRes.ok) {
      return saveRes;
    }
    return {
      ok: true,
      addedCommands: merged.addedCommands,
      addedPhrases: merged.addedPhrases,
      skippedDuplicates: merged.skippedDuplicates,
      warnings: merged.warnings,
      data: saveRes.data,
    };
  }

  function importFromCsvFile(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { ok: false, error: 'CSV file path is required' };
    }
    const resolved = path.resolve(filePath);
    if (!fsImpl.existsSync(resolved)) {
      return { ok: false, error: `CSV file not found: ${resolved}` };
    }
    try {
      const content = fsImpl.readFileSync(resolved, 'utf8');
      return importFromCsvText(content, resolved);
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  function load() {
    loadError = '';
    if (fsImpl.existsSync(commandsPath)) {
      let parsed;
      try {
        const raw = fsImpl.readFileSync(commandsPath, 'utf8').replace(/^\uFEFF/, '');
        parsed = JSON.parse(raw);
      } catch (err) {
        const ts = formatCorruptTimestamp(nowFn);
        const corruptPath = path.join(dataDir, `commands.json.corrupt-${ts}`);
        backupCorruptFile(fsImpl, commandsPath, corruptPath);
        state = createEmptyStoreData();
        loadError = `Corrupt commands.json backed up to ${path.basename(corruptPath)}: ${err && err.message ? err.message : String(err)}`;
        return { ok: false, error: loadError, data: getData(), corruptBackupPath: corruptPath };
      }

      const validated = validateStoreData(parsed);
      if (!validated.ok) {
        const ts = formatCorruptTimestamp(nowFn);
        const corruptPath = path.join(dataDir, `commands.json.corrupt-${ts}`);
        backupCorruptFile(fsImpl, commandsPath, corruptPath);
        state = createEmptyStoreData();
        loadError = `Invalid commands.json schema backed up to ${path.basename(corruptPath)}: ${validated.error}`;
        return { ok: false, error: loadError, data: getData(), corruptBackupPath: corruptPath };
      }

      state = validated.data;
      return { ok: true, data: getData(), autoImported: false };
    }

    state = createEmptyStoreData();
    const defaultCsvPath = findDefaultCsvPath({ pluginDir, env: envObj, fs: fsImpl });
    if (defaultCsvPath) {
      try {
        const csvText = fsImpl.readFileSync(defaultCsvPath, 'utf8');
        const res = importFromCsvText(csvText, defaultCsvPath);
        if (!res.ok) {
          loadError = res.error;
          return { ok: false, error: loadError, data: getData(), autoImported: false };
        }
        return {
          ok: true,
          data: res.data,
          autoImported: true,
          csvPath: defaultCsvPath,
          warnings: res.warnings,
        };
      } catch (err) {
        loadError = `Failed to auto-import CSV ${defaultCsvPath}: ${err && err.message ? err.message : String(err)}`;
        return { ok: false, error: loadError, data: getData(), autoImported: false };
      }
    }

    const initSave = save(state);
    if (!initSave.ok) {
      loadError = initSave.error;
      return { ok: false, error: loadError, data: getData(), autoImported: false };
    }
    return { ok: true, data: initSave.data, autoImported: false };
  }

  function upsert(rawCmd) {
    const validated = validateCommand(rawCmd);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const next = cloneData(state);
    const idx = next.commands.findIndex((c) => c.id === validated.command.id);
    if (idx >= 0) {
      next.commands[idx] = validated.command;
    } else {
      next.commands.push(validated.command);
    }
    const saveRes = save(next);
    if (!saveRes.ok) {
      return saveRes;
    }
    return { ok: true, command: validated.command, data: saveRes.data };
  }

  function remove(id) {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, error: 'Command id is required' };
    }
    const next = cloneData(state);
    const idx = next.commands.findIndex((c) => c.id === id);
    if (idx < 0) {
      return { ok: false, error: `Command "${id}" not found` };
    }
    next.commands.splice(idx, 1);
    const saveRes = save(next);
    if (!saveRes.ok) {
      return saveRes;
    }
    return { ok: true, removedId: id, data: saveRes.data };
  }

  function toggleEnabled(enabled) {
    const next = cloneData(state);
    next.enabled = Boolean(enabled);
    const saveRes = save(next);
    if (!saveRes.ok) {
      return saveRes;
    }
    return { ok: true, enabled: next.enabled, data: saveRes.data };
  }

  return {
    load,
    save,
    upsert,
    remove,
    toggleEnabled,
    importFromCsvText,
    importFromCsvFile,
    getData,
    getLoadError,
  };
}

module.exports = {
  ACTION_TYPES,
  validateCommand,
  validateStoreData,
  createStore,
};
