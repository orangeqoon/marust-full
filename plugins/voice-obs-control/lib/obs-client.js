'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const OP = {
  Hello: 0,
  Identify: 1,
  Identified: 2,
  Request: 6,
  RequestResponse: 7,
};

function resolveWebSocketCtor(explicit) {
  if (typeof explicit === 'function') return explicit;
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  try {
    return require('ws');
  } catch (_) {}
  try {
    return require(
      path.resolve(__dirname, '..', '..', '..', '..', 'marust', 'node_modules', 'ws')
    );
  } catch (_) {}
  return null;
}

function attachListener(ws, eventName, handler) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(eventName, handler);
  } else if (typeof ws.on === 'function') {
    ws.on(eventName, (arg) => {
      if (eventName === 'message') {
        handler({ data: typeof arg === 'string' ? arg : String(arg || '') });
      } else {
        handler(arg);
      }
    });
  }
}

function authHash(password, salt, challenge) {
  const secret = crypto
    .createHash('sha256')
    .update(String(password) + String(salt), 'utf8')
    .digest('base64');
  return crypto
    .createHash('sha256')
    .update(secret + String(challenge), 'utf8')
    .digest('base64');
}

function normalizeEndpoint(cfg) {
  const host =
    cfg && typeof cfg.host === 'string' && cfg.host.trim()
      ? cfg.host.trim()
      : 'localhost';
  const portNum =
    cfg && Number.isFinite(Number(cfg.port)) ? Number(cfg.port) : 4455;
  const port =
    portNum >= 1 && portNum <= 65535 ? Math.floor(portNum) : 4455;
  const password = cfg && typeof cfg.password === 'string' ? cfg.password : '';
  return { host, port, password };
}

function withObsSession(cfg, taskFn, options = {}) {
  const endpoint = normalizeEndpoint(cfg);
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 6000;
  const WebSocketImpl = resolveWebSocketCtor(options.WebSocket);
  if (!WebSocketImpl) {
    return Promise.resolve({ ok: false, error: 'no-websocket' });
  }

  const url = `ws://${endpoint.host}:${endpoint.port}`;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let reqSeq = 0;
    let ws = null;
    const pending = new Map();

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const entry of pending.values()) {
        entry.reject(
          new Error(result && result.error ? result.error : 'session-closed')
        );
      }
      pending.clear();
      try {
        if (ws && ws.readyState < 2) ws.close();
      } catch (_) {}
      resolve(result);
    }

    function sendRequest(requestType, requestData) {
      if (settled) return Promise.reject(new Error('session-closed'));
      reqSeq += 1;
      const requestId = `voice-obs-ctl-${reqSeq}`;
      const body = {
        op: OP.Request,
        d: { requestType, requestId },
      };
      if (requestData && typeof requestData === 'object') {
        body.d.requestData = requestData;
      }
      return new Promise((res, rej) => {
        pending.set(requestId, { resolve: res, reject: rej });
        try {
          ws.send(JSON.stringify(body));
        } catch (err) {
          pending.delete(requestId);
          rej(err);
        }
      });
    }

    timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      ws = new WebSocketImpl(url);
    } catch (_) {
      finish({ ok: false, error: 'connect-failed' });
      return;
    }

    attachListener(ws, 'error', () => finish({ ok: false, error: 'socket-error' }));
    attachListener(ws, 'close', () => {
      if (!settled) finish({ ok: false, error: 'closed' });
    });

    attachListener(ws, 'message', (ev) => {
      let msg;
      try {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data || '');
        msg = JSON.parse(raw);
      } catch (_) {
        finish({ ok: false, error: 'bad-json' });
        return;
      }

      const op = msg && msg.op;
      const d = msg && msg.d ? msg.d : {};

      if (op === OP.Hello) {
        const identify = {
          op: OP.Identify,
          d: { rpcVersion: 1, eventSubscriptions: 0 },
        };
        if (d.authentication && typeof d.authentication === 'object') {
          identify.d.authentication = authHash(
            endpoint.password,
            d.authentication.salt,
            d.authentication.challenge
          );
        }
        try {
          ws.send(JSON.stringify(identify));
        } catch (_) {
          finish({ ok: false, error: 'identify-failed' });
        }
        return;
      }

      if (op === OP.Identified) {
        Promise.resolve()
          .then(() => taskFn(sendRequest))
          .then((result) => finish(result))
          .catch((err) =>
            finish({ ok: false, error: (err && err.message) || 'task-failed' })
          );
        return;
      }

      if (op === OP.RequestResponse) {
        const entry = pending.get(d.requestId);
        if (!entry) return;
        pending.delete(d.requestId);
        const status = d.requestStatus || {};
        if (status.result !== true) {
          const code =
            status.code != null ? `obs-reject:${status.code}` : 'obs-reject';
          entry.reject(new Error(code));
          return;
        }
        entry.resolve(
          d.responseData && typeof d.responseData === 'object'
            ? d.responseData
            : {}
        );
      }
    });
  });
}

async function findDirectOrGroupItem(sendRequest, sceneName, sourceName) {
  const res = await sendRequest('GetSceneItemList', { sceneName });
  const items = Array.isArray(res && res.sceneItems) ? res.sceneItems : [];
  for (const item of items) {
    if (item && item.sourceName === sourceName && item.sceneItemId != null) {
      return {
        container: sceneName,
        sceneItemId: item.sceneItemId,
        enabled: Boolean(item.sceneItemEnabled),
      };
    }
  }
  for (const item of items) {
    if (!item || item.isGroup !== true || !item.sourceName) continue;
    const gRes = await sendRequest('GetGroupSceneItemList', {
      sceneName: item.sourceName,
    });
    const subItems = Array.isArray(gRes && gRes.sceneItems)
      ? gRes.sceneItems
      : [];
    for (const sub of subItems) {
      if (sub && sub.sourceName === sourceName && sub.sceneItemId != null) {
        return {
          container: item.sourceName,
          sceneItemId: sub.sceneItemId,
          enabled: Boolean(sub.sceneItemEnabled),
        };
      }
    }
  }
  return null;
}

async function setCurrentProgramScene(cfg, sceneName, options) {
  const target = typeof sceneName === 'string' ? sceneName.trim() : '';
  if (!target) return { ok: false, error: 'bad-scene-name' };
  return withObsSession(
    cfg,
    async (sendRequest) => {
      await sendRequest('SetCurrentProgramScene', { sceneName: target });
      return { ok: true, kind: 'scene', sceneName: target };
    },
    options
  );
}

async function setSourceVisibility(cfg, sceneName, sourceName, mode, options) {
  const scene = typeof sceneName === 'string' ? sceneName.trim() : '';
  const source = typeof sourceName === 'string' ? sourceName.trim() : '';
  if (!scene || !source) return { ok: false, error: 'bad-source-target' };
  return withObsSession(
    cfg,
    async (sendRequest) => {
      const found = await findDirectOrGroupItem(sendRequest, scene, source);
      if (!found) {
        return { ok: false, error: 'source-not-found', scene, source };
      }
      const want = mode === 'toggle' ? !found.enabled : mode === 'on';
      if (want === found.enabled) {
        return {
          ok: true,
          kind: 'source',
          scene,
          source,
          visible: want,
          unchanged: true,
        };
      }
      await sendRequest('SetSceneItemEnabled', {
        sceneName: found.container,
        sceneItemId: found.sceneItemId,
        sceneItemEnabled: want,
      });
      return {
        ok: true,
        kind: 'source',
        scene,
        container: found.container,
        source,
        visible: want,
      };
    },
    options
  );
}

async function setSourceVisibilityAllScenes(cfg, sourceName, mode, options) {
  const source = typeof sourceName === 'string' ? sourceName.trim() : '';
  if (!source) return { ok: false, error: 'bad-source-name' };
  return withObsSession(
    cfg,
    async (sendRequest) => {
      const sceneRes = await sendRequest('GetSceneList', {});
      const scenes = Array.isArray(sceneRes && sceneRes.scenes)
        ? sceneRes.scenes
        : [];
      const seenKeys = new Set();
      const targets = [];

      for (const s of scenes) {
        const scName = s && typeof s.sceneName === 'string' ? s.sceneName : '';
        if (!scName) continue;
        try {
          const found = await findDirectOrGroupItem(sendRequest, scName, source);
          if (!found) continue;
          const key = `${found.container}\0${found.sceneItemId}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          targets.push({ ...found, sceneName: scName });
        } catch (_) {}
      }

      if (targets.length === 0) {
        return { ok: false, error: 'source-not-found', source };
      }

      let want;
      if (mode === 'toggle') {
        let programScene = '';
        try {
          const curRes = await sendRequest('GetCurrentProgramScene', {});
          programScene =
            curRes.currentProgramSceneName || curRes.sceneName || '';
        } catch (_) {}
        const progHit = programScene
          ? targets.find((t) => t.sceneName === programScene)
          : null;
        if (progHit) {
          want = !progHit.enabled;
        } else {
          want = !targets.some((t) => t.enabled);
        }
      } else {
        want = mode === 'on';
      }

      let updatedCount = 0;
      for (const t of targets) {
        if (t.enabled === want) continue;
        await sendRequest('SetSceneItemEnabled', {
          sceneName: t.container,
          sceneItemId: t.sceneItemId,
          sceneItemEnabled: want,
        });
        updatedCount += 1;
      }

      return {
        ok: true,
        kind: 'source',
        source,
        visible: want,
        totalTargets: targets.length,
        updatedCount,
      };
    },
    options
  );
}

async function setInputMute(cfg, inputName, mode, options) {
  const target = typeof inputName === 'string' ? inputName.trim() : '';
  if (!target) return { ok: false, error: 'bad-input-name' };
  return withObsSession(
    cfg,
    async (sendRequest) => {
      const curRes = await sendRequest('GetInputMute', { inputName: target });
      const current = Boolean(curRes && curRes.inputMuted);
      const want = mode === 'toggle' ? !current : mode === 'on';
      if (want === current) {
        return { ok: true, kind: 'mute', inputName: target, muted: want, unchanged: true };
      }
      await sendRequest('SetInputMute', { inputName: target, inputMuted: want });
      return { ok: true, kind: 'mute', inputName: target, muted: want };
    },
    options
  );
}

async function controlRecord(cfg, action, options) {
  return withObsSession(
    cfg,
    async (sendRequest) => {
      const statusRes = await sendRequest('GetRecordStatus', {});
      const active = Boolean(statusRes && statusRes.outputActive);
      const resolved = action === 'toggle' ? (active ? 'stop' : 'start') : action;
      if (resolved === 'start') {
        if (active) {
          return { ok: true, kind: 'record', action: 'start', unchanged: true };
        }
        await sendRequest('StartRecord', {});
        return { ok: true, kind: 'record', action: 'start', active: true };
      }
      if (resolved === 'stop') {
        if (!active) {
          return { ok: true, kind: 'record', action: 'stop', unchanged: true };
        }
        await sendRequest('StopRecord', {});
        return { ok: true, kind: 'record', action: 'stop', active: false };
      }
      return { ok: false, error: 'bad-record-action' };
    },
    options
  );
}

async function walkSource(
  sendRequest,
  rootScene,
  container,
  isGroup,
  chain,
  parentsOk,
  depth,
  maxDepth,
  sourceName,
  found,
  seen
) {
  const res = await sendRequest(
    isGroup ? 'GetGroupSceneItemList' : 'GetSceneItemList',
    { sceneName: container }
  );
  const items = Array.isArray(res && res.sceneItems) ? res.sceneItems : [];
  const nested = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.sourceName === 'string' ? item.sourceName : '';
    const enabled = Boolean(item.sceneItemEnabled);
    if (name === sourceName) {
      found.push({ path: chain, itemEnabled: enabled, parentsEnabled: parentsOk });
    }
    if (item.isGroup === true && name) {
      nested.push({ name, isGroup: true, enabled });
    } else if (item.sourceType === 'OBS_SOURCE_TYPE_SCENE' && name) {
      nested.push({ name, isGroup: false, enabled });
    }
  }

  if (depth >= maxDepth) return;
  for (const child of nested) {
    const key = `${child.isGroup ? 'G' : 'S'}:${child.name}`;
    if (seen.has(key) || (!child.isGroup && child.name === rootScene)) {
      continue;
    }
    seen.add(key);
    const nextChain = [
      ...chain,
      { type: child.isGroup ? 'group' : 'scene', name: child.name },
    ];
    try {
      await walkSource(
        sendRequest,
        rootScene,
        child.name,
        child.isGroup,
        nextChain,
        parentsOk && child.enabled,
        depth + 1,
        maxDepth,
        sourceName,
        found,
        seen
      );
    } catch (_) {}
  }
}

async function inspectProgramSource(cfg, sourceName, maxDepth = 3, options) {
  const target = typeof sourceName === 'string' ? sourceName.trim() : '';
  if (!target) return { ok: false, error: 'bad-source-name' };
  return withObsSession(
    cfg,
    async (sendRequest) => {
      const cur = await sendRequest('GetCurrentProgramScene', {});
      const scene = cur.currentProgramSceneName || cur.sceneName || '';
      if (!scene) return { ok: false, error: 'no-program-scene' };
      const found = [];
      const seen = new Set();
      await walkSource(
        sendRequest,
        scene,
        scene,
        false,
        [],
        true,
        0,
        maxDepth,
        target,
        found,
        seen
      );
      return { ok: true, scene, found };
    },
    options
  );
}

module.exports = {
  normalizeEndpoint,
  withObsSession,
  setCurrentProgramScene,
  setSourceVisibility,
  setSourceVisibilityAllScenes,
  setInputMute,
  controlRecord,
  inspectProgramSource,
};
