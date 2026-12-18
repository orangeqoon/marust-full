#!/usr/bin/env node
'use strict';

/** Screen-free, read-only diagnostics for chat-kick-translator. */
const fs = require('fs');
const http = require('http');
const path = require('path');
const {execFile} = require('child_process');

const ID = 'chat-kick-translator';
const ACTION = 'plugin.' + ID + '.getStatus';
const BRIDGE_UID = 'dev.orangeqoon.marust';
const DEFAULT_PORT = 18770;
const DEFAULT_ONECOMME_PORT = 11180;
const DEFAULT_TIMEOUT = 3000;
const MAX_BYTES = 128 * 1024;
const MAX_ROWS = 40;
const SITES = ['kick', 'youtube', 'twitch'];
const SAFE_STATES = new Set(['known', 'missing', 'unavailable', 'forbidden', 'unknown', 'connected', 'connecting', 'reconnecting', 'unpaired', 'idle', 'stopped']);
const ACTION_STATES = new Set(['stopped', 'ready', 'translating', 'sending', 'error', 'waiting', 'unknown']);
const BRIDGE_STATES = new Set(['connected', 'connecting', 'reconnecting', 'unpaired', 'idle', 'stopped', 'unknown', 'unavailable']);
const PLUGIN_MODES = new Set(['legacy', 'shadow', 'live']);
const PLUGIN_SOURCES = new Set(['set', 'user', 'community', 'unknown']);
const PLUGIN_STATUS = new Set(['running', 'stopped', 'skip', 'load-failed', 'start-failed', 'listed-not-started', 'accepted', 'data', 'error', 'unknown']);
const AUDIENCES = new Set(['public', 'dev', 'author']);
const STABILITIES = new Set(['stable', 'experimental']);
const TIERS = new Set(['basic', 'standard', 'advanced', 'extra']);
const UI_LEVELS = new Set(['basic', 'standard', 'advanced']);
const DISTRIBUTIONS = new Set(['core', 'full']);
const SAFE_CODES = new Set([
  'down', 'timeout', 'forbidden', 'unknown-id', 'unknown-method', 'empty-response', 'no-client', 'unavailable',
  'invalid-response', 'response-too-large', 'bad-value', 'bad-port', 'missing-value', 'unknown-flag', 'error',
  'eacces', 'enoent', 'etimedout', 'econnrefused', 'econnreset'
]);

function int(value, fallback, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

function text(value, max) {
  const clean = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\r\n]+/g, ' ');
  return /(?:token|secret|password|cookie|authorization|bearer|ghp_|sk-[a-z0-9]|xox[baprs]-)/i.test(clean) ? 'redacted' : clean.slice(0, max);
}

function code(value) {
  const valueText = text(value, 80).toLowerCase();
  if (!valueText) return '';
  if (SAFE_CODES.has(valueText) || /^http-[1-5][0-9][0-9]$/.test(valueText)) return valueText;
  return 'error';
}

function count(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= 1000000000 ? n : null;
}

function state(name, reason) {
  const value = typeof name === 'string' ? name.toLowerCase() : '';
  const out = {state: SAFE_STATES.has(value) ? value : 'unknown'};
  if (reason) out.reason = code(reason);
  return out;
}

function object(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validHub(value) {
  return object(value) && value.product === 'marust' && Array.isArray(value.plugins);
}

function validSettings(value) {
  return object(value) && value.ok === true && typeof value.uiLevel === 'string' && UI_LEVELS.has(value.uiLevel);
}

function validModes(value) {
  return object(value) && value.ok === true && Array.isArray(value.plugins);
}

function validRegistration(value) {
  return object(value) && value.ok === true && value.id === ID && typeof value.status === 'string' && PLUGIN_STATUS.has(value.status) && typeof value.mode === 'string' && PLUGIN_MODES.has(value.mode);
}

function validAction(value) {
  return object(value) && value.ok === true && ((typeof value.state === 'string' && ACTION_STATES.has(value.state)) || typeof value.running === 'boolean');
}

function classify(value, missing, validate) {
  if (!object(value)) return state('unavailable', 'invalid-response');
  if (value.ok !== false && typeof validate === 'function' && !validate(value)) return state('unavailable', 'invalid-response');
  if (value.ok !== false) return state('known');
  const error = code(value.error || value.reason) || 'unavailable';
  if (error === 'forbidden') return state('forbidden', error);
  if ((missing || []).indexOf(error) !== -1) return state('missing', error);
  return state('unavailable', error);
}

async function readCall(client, method, params, missing, validate) {
  try {
    if (!client || typeof client.call !== 'function') return {meta: state('unavailable', 'no-client'), value: null};
    const value = await client.call(method, params || {});
    return {meta: classify(value, missing, validate), value: value};
  } catch (error) {
    const reason = error && typeof error.code === 'string' ? error.code : (error && typeof error.error === 'string' ? error.error : 'down');
    return {meta: state('unavailable', reason), value: null};
  }
}

function jsonFile(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (_) { return null; }
}

function panels(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_ROWS).map((row) => {
    if (!row || typeof row !== 'object') return null;
    const out = {};
    ['name', 'title', 'file'].forEach((key) => { if (typeof row[key] === 'string') out[key] = text(row[key], 160); });
    if (Array.isArray(row.aliases)) out.aliases = row.aliases.filter((x) => typeof x === 'string').slice(0, 10).map((x) => text(x, 80));
    if (row.menu && typeof row.menu === 'object') {
      out.menu = {};
      ['key', 'title', 'desc', 'in'].forEach((key) => { if (typeof row.menu[key] === 'string') out.menu[key] = text(row.menu[key], 120); });
      if (Number.isInteger(row.menu.order)) out.menu.order = row.menu.order;
    }
    if (Array.isArray(row.dock)) out.dock = row.dock.filter((x) => typeof x === 'string').slice(0, 8).map((x) => text(x, 40));
    if (Number.isInteger(row.dockOrder)) out.dockOrder = row.dockOrder;
    return out;
  }).filter(Boolean);
}

function ui(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  ['menu', 'dock', 'popup', 'settings', 'slots', 'relay'].forEach((key) => {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return;
    if (typeof value[key] === 'boolean' || typeof value[key] === 'string') out[key] = typeof value[key] === 'string' ? text(value[key], 100) : value[key];
    else if (Array.isArray(value[key])) out[key] = value[key].slice(0, 10).map((row) => {
      if (typeof row === 'string') return text(row, 100);
      if (!row || typeof row !== 'object') return null;
      const clean = {};
      ['key', 'label', 'title', 'openPanel', 'in', 'where', 'direction'].forEach((name) => { if (typeof row[name] === 'string') clean[name] = text(row[name], 100); });
      if (Number.isInteger(row.order)) clean.order = row.order;
      return clean;
    }).filter(Boolean);
  });
  return Object.keys(out).length ? out : null;
}

function plugin(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  if (typeof value.id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value.id)) out.id = value.id;
  if (typeof value.name === 'string') out.name = text(value.name, 120);
  if (typeof value.kind === 'string') out.kind = text(value.kind, 40);
  if (typeof value.tier === 'string') out.tier = TIERS.has(value.tier) ? value.tier : 'unknown';
  if (typeof value.category === 'string') out.category = text(value.category, 80);
  if (typeof value.source === 'string') out.source = PLUGIN_SOURCES.has(value.source) ? value.source : 'unknown';
  if (typeof value.status === 'string') out.status = PLUGIN_STATUS.has(value.status) ? value.status : 'unknown';
  if (typeof value.reason === 'string' && value.reason) out.reason = code(value.reason);
  if (typeof value.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value.version)) out.version = value.version.slice(0, 80);
  if (typeof value.mode === 'string') out.mode = PLUGIN_MODES.has(value.mode) ? value.mode : 'unknown';
  if (typeof value.audience === 'string') out.audience = AUDIENCES.has(value.audience) ? value.audience : 'unknown';
  if (typeof value.stability === 'string') out.stability = STABILITIES.has(value.stability) ? value.stability : 'unknown';
  if (typeof value.role === 'string') out.role = text(value.role, 40);
  ['visible', 'hidden', 'community'].forEach((key) => { if (typeof value[key] === 'boolean') out[key] = value[key]; });
  if (Array.isArray(value.panels)) out.panels = panels(value.panels);
  if (value.ui && typeof value.ui === 'object') out.ui = ui(value.ui);
  if (Array.isArray(value.for)) out.for = value.for.filter((x) => typeof x === 'string').slice(0, 12).map((x) => text(x, 60));
  if (Array.isArray(value.tags)) out.tags = value.tags.filter((x) => typeof x === 'string').slice(0, 20).map((x) => text(x, 60));
  if (value.feature && typeof value.feature === 'object') out.feature = ui(value.feature);
  return out;
}

function find(rows, id) {
  return Array.isArray(rows) ? (rows.find((row) => row && row.id === id) || null) : null;
}

function bridgeConnection(value) {
  if (!object(value)) return null;
  const out = {};
  if (typeof value.state === 'string') {
    const candidate = value.state.toLowerCase();
    out.state = BRIDGE_STATES.has(candidate) ? candidate : 'unknown';
  }
  if (typeof value.paired === 'boolean') out.paired = value.paired;
  ['forwardCount', 'missCount', 'publishCount', 'publishDropCount', 'receivedCount', 'publishAcceptedCount', 'publishRejectedCount', 'publishDuplicateCount', 'publishUnknownCount'].forEach((key) => { const n = count(value[key]); if (n != null) out[key] = n; });
  ['lastForwardAt', 'lastPublishAt', 'lastReceivedAt', 'lastAcceptedAt'].forEach((key) => {
    const at = isoDate(value[key]);
    if (at) out[key] = at;
  });
  if (typeof value.error === 'string' && value.error) out.error = code(value.error);
  return Object.keys(out).length ? out : null;
}

function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function normalizeBridge(value) {
  if (!value || typeof value !== 'object') return state('unavailable', 'empty-response');
  value = value.body || value.response || value;
  if (value.state && !value.connection) return state(value.state, value.reason);
  if (value.state && value.connection) {
    const supplied = bridgeConnection(value.connection);
    if (!supplied) return state('unavailable', 'invalid-response');
    if (!supplied.state || supplied.state === 'unknown') return Object.assign(state('unknown', 'invalid-response'), {connection: supplied});
    return Object.assign({}, state(value.state, value.reason), {connection: supplied});
  }
  if (value.ok === false) return state(value.error === 'forbidden' ? 'forbidden' : 'unavailable', value.error || 'unavailable');
  const connection = bridgeConnection(value.connection || value);
  if (!connection) return state('unavailable', 'invalid-response');
  if (!connection.state || connection.state === 'unknown') return Object.assign(state('unknown', 'invalid-response'), {connection: connection});
  return Object.assign(state('known'), {connection: connection});
}

function probeBridge(options) {
  const opts = options || {};
  const port = int(opts.port, DEFAULT_ONECOMME_PORT, 1, 65535);
  const timeout = int(opts.timeoutMs, DEFAULT_TIMEOUT, 250, 10000);
  return new Promise((resolve) => {
    let finished = false;
    let deadline = null;
    let bytes = 0;
    const chunks = [];
    const finish = (value) => { if (!finished) { finished = true; if (deadline) clearTimeout(deadline); resolve(value); } };
    const req = http.request({host: '127.0.0.1', port: port, path: '/api/plugins/' + BRIDGE_UID, method: 'GET', headers: {Accept: 'application/json'}}, (res) => {
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { try { req.destroy(); } catch (_) {} finish(state('unavailable', 'response-too-large')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (finished) return;
        if (res.statusCode !== 200) return finish(state('unavailable', 'http-' + String(res.statusCode || 0)));
        try { finish(normalizeBridge(JSON.parse(Buffer.concat(chunks).toString('utf8')))); }
        catch (_) { finish(state('unavailable', 'invalid-response')); }
      });
      res.on('error', () => finish(state('unavailable', 'down')));
    });
    deadline = setTimeout(() => { try { req.destroy(); } catch (_) {} finish(state('unavailable', 'timeout')); }, timeout);
    req.on('error', (error) => finish(state('unavailable', error && error.code || 'down')));
    req.end();
  });
}

function createTransport(options) {
  const opts = options || {};
  const root = opts.root || path.resolve(__dirname, '..');
  const cli = opts.cli || path.join(root, 'cli', 'marust.js');
  const port = int(opts.port, DEFAULT_PORT, 1, 65535);
  const timeout = int(opts.timeoutMs, DEFAULT_TIMEOUT, 250, 10000);
  return {call(method, params) {
    return new Promise((resolve, reject) => {
      const args = [cli, 'call', method, '--json', '--port', String(port)];
      if (params && Object.keys(params).length) args.push(JSON.stringify(params));
      let stdout = '';
      const child = execFile(process.execPath, args, {cwd: root, env: Object.assign({}, process.env), timeout: timeout, maxBuffer: MAX_BYTES, windowsHide: true}, (error, out) => {
        stdout = String(out || stdout);
        const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try { resolve(JSON.parse(lines[i])); return; } catch (_) {}
        }
        const failure = new Error('unavailable');
        failure.code = error && (error.killed || error.signal === 'SIGTERM') ? 'timeout' : (error && error.code) || 'down';
        reject(failure);
      });
      child.stdout && child.stdout.on('data', (chunk) => { if (stdout.length < MAX_BYTES) stdout += chunk.toString().slice(0, MAX_BYTES - stdout.length); });
    });
  }};
}

function localManifest(root) {
  const value = jsonFile(path.join(root, 'plugins-author', ID, 'manifest.json'));
  if (!value) return {available: false, reason: 'unavailable'};
  return {
    available: true, source: 'plugins-author', id: ID, name: text(value.name, 100), version: text(value.version, 40),
    runtime: text(value.runtime, 40), kind: text(value.kind, 40), audience: text(value.audience, 40),
    stability: text(value.stability, 40), tier: typeof value.tier === 'string' ? text(value.tier, 40) : null,
    category: text(value.category, 40), panels: panels(value.panels), ui: ui(value.ui),
    actions: value.actions && typeof value.actions === 'object' ? Object.keys(value.actions).slice(0, 20).reduce((out, key) => {
      if (/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(key) && (value.actions[key] === 'read' || value.actions[key] === 'write')) out[key] = value.actions[key];
      return out;
    }, {}) : {}
  };
}

function action(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  if (typeof value.state === 'string') out.state = ACTION_STATES.has(value.state) ? value.state : 'unknown';
  if (typeof value.running === 'boolean') out.running = value.running;
  ['seen', 'translated', 'posted', 'failed'].forEach((key) => { const n = count(value[key]); if (n != null) out[key] = n; });
  if (typeof value.lastError === 'string' && value.lastError) out.lastError = code(value.lastError);
  if (value.sites && typeof value.sites === 'object' && !Array.isArray(value.sites)) {
    const sites = {};
    SITES.forEach((site) => {
      const source = value.sites[site];
      if (!source || typeof source !== 'object') return;
      const row = {};
      ['seen', 'translated', 'posted', 'failed', 'queued'].forEach((key) => { const n = count(source[key]); if (n != null) row[key] = n; });
      if (Object.keys(row).length) sites[site] = row;
    });
    if (Object.keys(sites).length) out.sites = sites;
  }
  return out;
}

function uiSettings(value, hub) {
  const source = value && typeof value === 'object' ? value : {};
  const out = {};
  if (typeof source.uiLevel === 'string') out.uiLevel = UI_LEVELS.has(source.uiLevel) ? source.uiLevel : 'unknown';
  if (typeof source.distribution === 'string') out.distribution = DISTRIBUTIONS.has(source.distribution) ? source.distribution : 'unknown';
  ['showExperimental', 'uiLevelSet', 'readable'].forEach((key) => { if (typeof source[key] === 'boolean') out[key] = source[key]; });
  if (hub && typeof hub.devMode === 'boolean') out.devMode = hub.devMode;
  return Object.keys(out).length ? out : null;
}

function modeSummary(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  ['live', 'shadow', 'legacy', 'forced'].forEach((key) => {
    if (typeof value[key] === 'boolean') out[key] = value[key];
    else if (count(value[key]) != null) out[key] = count(value[key]);
  });
  if (Array.isArray(value.liveIds)) out.liveIds = value.liveIds.filter((x) => typeof x === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(x)).slice(0, MAX_ROWS);
  return Object.keys(out).length ? out : null;
}

function runtimeMode(value) {
  if (typeof value !== 'string') return null;
  return /^live [0-9]{1,10} \/ shadow [0-9]{1,10} \/ legacy [0-9]{1,10}$/.test(value) ? value : null;
}

function addAction(list, key, message) {
  if (!list.some((item) => item.key === key)) list.push({key: key, message: message});
}

function suggestions(report, meta) {
  const out = [];
  if (meta.hub.state === 'unavailable') addAction(out, 'start-marust', '丸ストを起動し、ペアリング後に再実行してください。');
  if (meta.registration.state === 'missing') addAction(out, 'load-translator', '配信中でない安全なタイミングで作者版 Marust を再起動し、プラグイン読込後に再実行してください。');
  if (meta.registration.state === 'forbidden' || meta.action.state === 'forbidden') addAction(out, 'translator-permission', 'この読み取り口は権限で拒否されました。作者版の許可された診断経路で再確認してください。');
  if (meta.registration.state === 'unavailable') addAction(out, 'translator-registration', 'プラグイン登録状態を確認できません。安全なタイミングで作者版 Marust を再起動して再実行してください。');
  if (meta.action.state === 'missing' || meta.action.state === 'unavailable') addAction(out, 'translator-action', 'プラグインが読み込まれた状態で、翻訳パネルの状態取得を再確認してください。');
  if (meta.bridge.state === 'unavailable') addAction(out, 'check-onecomme', 'わんコメ側の marust 連携プラグインと localhost の接続状態を確認してください（投稿は行いません）。');
  if (meta.bridge.state === 'forbidden') addAction(out, 'bridge-permission', 'わんコメ橋の状態取得が権限で拒否されました。橋側の状態画面で確認してください。');
  if (report.runtime && report.runtime.translator && report.runtime.translator.mode === 'legacy') addAction(out, 'enable-translation', '丸ストの「ツール→機能→チャット翻訳」を有効にしてください。投稿は初期状態でオフです。');
  const connection = report.bridge && report.bridge.connection;
  if (meta.bridge.state === 'unknown' || (meta.bridge.state === 'known' && !connection)) addAction(out, 'bridge-unknown', 'わんコメ橋の接続状態を確認できません。わんコメ側の状態画面を確認してください。');
  if (meta.bridge.state === 'known' && connection && connection.paired !== true) addAction(out, 'bridge-pair', '丸ストの「ツール→わんコメ連携→接続する」を押してください。コード入力は不要です。');
  if (meta.bridge.state === 'known' && connection && connection.paired === true && connection.state !== 'connected') addAction(out, 'bridge-reconnect', 'わんコメ橋は接続中ではありません。わんコメ側の連携プラグインを確認し、再接続後に再実行してください。');
  const gate = report.gates.translator;
  const showExperimental = report.gates.ui && report.gates.ui.showExperimental;
  if (gate.observedStability === 'experimental' && showExperimental === false) addAction(out, 'experimental-gate', '試験中プラグインの表示がオフです。現在の UI 設定で表示条件を確認してください。');
  if (meta.action.state === 'known' && report.action.status && report.action.status.running === false) addAction(out, 'translator-stopped', '翻訳は停止中です。投稿OFFのままパネルで受信設定を確認してください。');
  const requiredKnown = [meta.hub, meta.settings, meta.modes, meta.registration, meta.action].every((row) => row && row.state === 'known');
  const bridgeReady = meta.bridge.state === 'known' && connection && connection.paired === true && connection.state === 'connected';
  if (!out.length && requiredKnown && bridgeReady && report.action.status && report.action.status.running === true) addAction(out, 'continue', '必要な読み取り段階と橋の接続を確認しました。投稿OFFの受信確認へ進めます。');
  if (!out.length) addAction(out, 'incomplete', '必要な段階が未確認です。上記の状態と次の対処を確認してから進めてください。');
  return out;
}

async function run(options) {
  const opts = options || {};
  const root = opts.repoRoot || path.resolve(__dirname, '..');
  const client = opts.client || opts.transport || createTransport({root: root, port: opts.port, timeoutMs: opts.timeoutMs});
  const manifest = opts.manifest || localManifest(root);
  const hub = await readCall(client, 'hub.getState', {}, [], validHub);
  const settings = await readCall(client, 'ui.getSettings', {}, [], validSettings);
  const modes = await readCall(client, 'modes.list', {}, [], validModes);
  const registration = await readCall(client, 'plugin.status', {id: ID}, ['unknown-id'], validRegistration);
  const actionResult = await readCall(client, ACTION, {}, [], validAction);
  let bridgeResult;
  try { bridgeResult = normalizeBridge(await (opts.bridgeProbe || (() => probeBridge({port: opts.onecommePort, timeoutMs: opts.timeoutMs})))()); }
  catch (error) { bridgeResult = state('unavailable', error && error.code || 'down'); }

  const hubBody = hub.value && typeof hub.value === 'object' ? hub.value : {};
  const settingsBody = settings.value && typeof settings.value === 'object' ? settings.value : null;
  const modeRows = modes.value && Array.isArray(modes.value.plugins) ? modes.value.plugins : [];
  const hubRows = Array.isArray(hubBody.plugins) ? hubBody.plugins : [];
  const hubPlugin = plugin(find(hubRows, ID));
  const modePlugin = plugin(find(modeRows, ID));
  const receiver = plugin(find(hubRows, 'chat-inlet'));
  const status = registration.meta.state === 'known' && registration.value && typeof registration.value === 'object' ? registration.value : {};
  const translator = {
    source: typeof status.source === 'string' && PLUGIN_SOURCES.has(status.source) ? status.source : hubPlugin && hubPlugin.source || null,
    version: hubPlugin && hubPlugin.version || null,
    mode: typeof status.mode === 'string' && PLUGIN_MODES.has(status.mode) ? status.mode : hubPlugin && hubPlugin.mode || modePlugin && modePlugin.mode || null,
    status: typeof status.status === 'string' && PLUGIN_STATUS.has(status.status) ? status.status : hubPlugin && hubPlugin.status || null,
    reason: typeof status.reason === 'string' ? code(status.reason) : hubPlugin && hubPlugin.reason || null,
    registered: registration.meta.state === 'known' ? true : registration.meta.state === 'missing' ? false : null
  };
  const bridgeState = bridgeResult.state === 'known' ? 'known' : bridgeResult.state;
  const report = {
    schemaVersion: 1, id: ID, local: manifest,
    runtime: {
      product: typeof hubBody.product === 'string' ? text(hubBody.product, 60) : null,
      mode: runtimeMode(hubBody.mode),
      modeSummary: modeSummary(hubBody.modeSummary),
      liveCount: count(hubBody.destinations && hubBody.destinations.liveCount),
      engineConnected: hubBody.engineStatus && typeof hubBody.engineStatus.connected === 'boolean' ? hubBody.engineStatus.connected : null,
      translator: translator, receiver: receiver
    },
    gates: {
      ui: uiSettings(settingsBody, hubBody),
      translator: {
        declaredTier: manifest && manifest.tier || null,
        observedTier: hubPlugin && hubPlugin.tier || modePlugin && modePlugin.tier || null,
        declaredStability: manifest && manifest.stability || null,
        observedStability: hubPlugin && hubPlugin.stability || modePlugin && modePlugin.stability || null,
        observedVisible: hubPlugin && typeof hubPlugin.visible === 'boolean' ? hubPlugin.visible : modePlugin && typeof modePlugin.visible === 'boolean' ? modePlugin.visible : null
      }
    },
    catalog: {
      hub: {state: hub.meta.state, pluginCount: hub.meta.state === 'known' ? hubRows.length : null, translator: hubPlugin},
      modes: {state: modes.meta.state, reason: modes.meta.reason || '', translator: modePlugin}
    },
    action: {state: actionResult.meta.state, reason: actionResult.meta.reason || '', status: actionResult.meta.state === 'known' ? action(actionResult.value) : null},
    bridge: {state: bridgeState, reason: bridgeResult.reason || '', endpoint: 'loopback', connection: bridgeConnection(bridgeResult.connection), receiver: receiver ? {state: receiver.status || 'unknown', mode: receiver.mode || null} : null},
    stages: [
      Object.assign({id: 'runtime'}, hub.meta), Object.assign({id: 'ui-gates'}, settings.meta),
      Object.assign({id: 'translator-registration'}, registration.meta), Object.assign({id: 'translator-action'}, actionResult.meta),
      Object.assign({id: 'hub-catalog'}, hub.meta), Object.assign({id: 'modes-catalog'}, modes.meta),
      Object.assign({id: 'bridge'}, {state: bridgeState, reason: bridgeResult.reason || ''})
    ]
  };
  report.nextActions = suggestions(report, {hub: hub.meta, settings: settings.meta, modes: modes.meta, registration: registration.meta, action: actionResult.meta, bridge: {state: bridgeState}});
  return report;
}

function parseArgs(argv) {
  const out = {json: false, port: DEFAULT_PORT, onecommePort: DEFAULT_ONECOMME_PORT, timeoutMs: DEFAULT_TIMEOUT};
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--port' || arg === '--onecomme-port' || arg === '--timeout') {
      if (i + 1 >= args.length) return {error: 'missing-value'};
      const value = Number(args[++i]);
      if (arg === '--port') out.port = int(value, NaN, 1, 65535);
      else if (arg === '--onecomme-port') out.onecommePort = int(value, NaN, 1, 65535);
      else out.timeoutMs = int(value, NaN, 250, 10000);
    } else if (arg.indexOf('--port=') === 0) out.port = int(arg.slice(7), NaN, 1, 65535);
    else if (arg.indexOf('--onecomme-port=') === 0) out.onecommePort = int(arg.slice(16), NaN, 1, 65535);
    else if (arg.indexOf('--timeout=') === 0) out.timeoutMs = int(arg.slice(10), NaN, 250, 10000);
    else return {error: 'unknown-flag'};
  }
  if (!Number.isInteger(out.port) || !Number.isInteger(out.onecommePort) || !Number.isInteger(out.timeoutMs)) return {error: 'bad-value'};
  return out;
}

function human(report) {
  const lines = ['翻訳診断: ' + report.id];
  const local = report.local || {};
  lines.push('ローカル: ' + (local.source || 'unknown') + ' / v' + (local.version || 'unknown'));
  lines.push('段階:');
  (report.stages || []).forEach((row) => lines.push('  ' + (row.state === 'known' ? '✓' : row.state === 'missing' ? '!' : '?') + ' ' + row.id + ' ' + row.state + (row.reason ? ' (' + row.reason + ')' : '')));
  const runtime = report.runtime && report.runtime.translator || {};
  lines.push('実行時: source=' + (runtime.source || 'unknown') + ' version=' + (runtime.version || 'unknown') + ' mode=' + (runtime.mode || 'unknown') + ' status=' + (runtime.status || 'unknown'));
  const actionResult = report.action && report.action.status;
  if (actionResult) lines.push('翻訳状態: ' + (actionResult.state || 'unknown') + ' running=' + (actionResult.running == null ? 'unknown' : actionResult.running) + ' seen=' + (actionResult.seen == null ? 'unknown' : actionResult.seen) + ' translated=' + (actionResult.translated == null ? 'unknown' : actionResult.translated) + ' failed=' + (actionResult.failed == null ? 'unknown' : actionResult.failed));
  const bridge = report.bridge || {};
  lines.push('わんコメ橋: ' + bridge.state + (bridge.reason ? ' (' + bridge.reason + ')' : '') + (bridge.connection && bridge.connection.state ? ' / ' + bridge.connection.state : ''));
  lines.push('次の対処:');
  (report.nextActions || []).forEach((row) => lines.push('  - ' + row.message));
  return lines.join('\n');
}

function usage() {
  return '使い方: node cli/translation-doctor.js [--json] [--port N] [--onecomme-port N] [--timeout N]';
}

async function main(argv) {
  const parsed = parseArgs(argv == null ? process.argv.slice(2) : argv);
  if (parsed.help) { console.log(usage()); return 0; }
  if (parsed.error) { console.error(usage()); return 2; }
  const report = await run(parsed);
  console.log(parsed.json ? JSON.stringify(report) : human(report));
  return report.stages.some((row) => row.id === 'runtime' && row.state !== 'known') ? 1 : 0;
}

if (require.main === module) main().then((codeValue) => { process.exitCode = codeValue; }).catch(() => { console.error('翻訳診断を完了できませんでした'); process.exitCode = 1; });

module.exports = {ID, ACTION, parseArgs, human, localManifest, createTransport, probeBridge, run, action, bridgeConnection};
