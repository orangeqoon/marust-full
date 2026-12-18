'use strict';

/**
 * OBS WebSocket v5 client for toggling a source's visibility across all scenes.
 * Uses only Node's built-in crypto and global WebSocket (no external dependencies).
 * Passwords are never logged.
 */

const crypto = require('crypto');

const OP = {
  Hello: 0,
  Identify: 1,
  Identified: 2,
  Request: 6,
  RequestResponse: 7
};

function authHash(password, salt, challenge) {
  const secret = crypto.createHash('sha256').update(String(password) + String(salt), 'utf8').digest('base64');
  return crypto.createHash('sha256').update(secret + String(challenge), 'utf8').digest('base64');
}

function normalizeEndpoint(cfg) {
  const host = cfg && typeof cfg.host === 'string' && cfg.host.trim() ? cfg.host.trim() : 'localhost';
  const portNum = cfg && Number.isFinite(Number(cfg.port)) ? Number(cfg.port) : 4455;
  const port = portNum >= 1 && portNum <= 65535 ? Math.floor(portNum) : 4455;
  const password = cfg && typeof cfg.password === 'string' ? cfg.password : '';
  return { host, port, password };
}

function withObsSession(cfg, taskFn, options) {
  const opts = options || {};
  const endpoint = normalizeEndpoint(cfg);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 6000;
  const WebSocketImpl = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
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
        entry.reject(new Error(result && result.error ? result.error : 'session-closed'));
      }
      pending.clear();
      try {
        if (ws && ws.readyState < 2) ws.close();
      } catch (_) {
        // ignore close error
      }
      resolve(result);
    }

    function sendRequest(requestType, requestData) {
      if (settled) return Promise.reject(new Error('session-closed'));
      reqSeq += 1;
      const requestId = `voice-obs-${reqSeq}`;
      const body = {
        op: OP.Request,
        d: { requestType, requestId }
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

    try {
      ws = new WebSocketImpl(url);
    } catch (_) {
      finish({ ok: false, error: 'connect-failed' });
      return;
    }

    ws.addEventListener('error', () => finish({ ok: false, error: 'socket-error' }));
    ws.addEventListener('close', () => {
      if (!settled) finish({ ok: false, error: 'closed' });
    });

    ws.addEventListener('message', (ev) => {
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
        const identify = { op: OP.Identify, d: { rpcVersion: 1, eventSubscriptions: 0 } };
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
          .catch((err) => finish({ ok: false, error: (err && err.message) || 'task-failed' }));
        return;
      }

      if (op === OP.RequestResponse) {
        const requestId = d.requestId;
        const entry = pending.get(requestId);
        if (!entry) return;
        pending.delete(requestId);
        const status = d.requestStatus || {};
        if (status.result !== true) {
          const code = status.code != null ? `obs-reject:${status.code}` : 'obs-reject';
          entry.reject(new Error(code));
          return;
        }
        entry.resolve(d.responseData && typeof d.responseData === 'object' ? d.responseData : {});
      }
    });
  });
}

function isMatchingSourceName(candidate, target) {
  if (typeof candidate !== 'string' || typeof target !== 'string') return false;
  const c = candidate.trim();
  const t = target.trim();
  if (c === t) return true;
  if (c.toLowerCase() === t.toLowerCase()) return true;
  if (/^(?:antigravity|アンチ[\s・]?グラビティ)$/i.test(c) && /^(?:antigravity|アンチ[\s・]?グラビティ)$/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * Set visibility of all scene items matching `sourceName` across every OBS scene (and nested groups).
 * @param {{ host?: string, port?: number, password?: string }} cfg
 * @param {string} sourceName
 * @param {boolean} visible
 * @param {{ timeoutMs?: number, WebSocket?: typeof WebSocket }} [options]
 */
async function setSourceVisibilityAllScenes(cfg, sourceName, visible, options) {
  const targetName = typeof sourceName === 'string' ? sourceName.trim() : '';
  if (!targetName) {
    return { ok: false, error: 'bad-source-name' };
  }
  const desired = Boolean(visible);

  return withObsSession(cfg, async (sendRequest) => {
    const sceneListRes = await sendRequest('GetSceneList', {});
    const scenes = Array.isArray(sceneListRes && sceneListRes.scenes) ? sceneListRes.scenes : [];
    const seenKeys = new Set();
    const targets = [];
    const groupsToScan = new Set();

    for (const scene of scenes) {
      const sceneName = scene && typeof scene.sceneName === 'string' ? scene.sceneName : '';
      if (!sceneName) continue;
      const itemListRes = await sendRequest('GetSceneItemList', { sceneName });
      const items = Array.isArray(itemListRes && itemListRes.sceneItems) ? itemListRes.sceneItems : [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.isGroup === true && typeof item.sourceName === 'string' && item.sourceName) {
          groupsToScan.add(item.sourceName);
        }
        if (isMatchingSourceName(item.sourceName, targetName) && item.sceneItemId != null) {
          const key = `${sceneName}\0${item.sceneItemId}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            targets.push({ sceneName, sceneItemId: item.sceneItemId });
          }
        }
      }
    }

    for (const groupName of groupsToScan) {
      try {
        const groupListRes = await sendRequest('GetGroupSceneItemList', { sceneName: groupName });
        const items = Array.isArray(groupListRes && groupListRes.sceneItems) ? groupListRes.sceneItems : [];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          if (isMatchingSourceName(item.sourceName, targetName) && item.sceneItemId != null) {
            const key = `${groupName}\0${item.sceneItemId}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              targets.push({ sceneName: groupName, sceneItemId: item.sceneItemId });
            }
          }
        }
      } catch (_) {
        // Ignore group inspection failure and continue updating scene items
      }
    }

    const updatedItems = [];
    for (const target of targets) {
      await sendRequest('SetSceneItemEnabled', {
        sceneName: target.sceneName,
        sceneItemId: target.sceneItemId,
        sceneItemEnabled: desired
      });
      updatedItems.push({
        sceneName: target.sceneName,
        sceneItemId: target.sceneItemId,
        sceneItemEnabled: desired
      });
    }

    return {
      ok: true,
      sourceName: targetName,
      visible: desired,
      totalScenes: scenes.length,
      updatedCount: updatedItems.length,
      updatedItems
    };
  }, options);
}

module.exports = {
  normalizeEndpoint,
  isMatchingSourceName,
  setSourceVisibilityAllScenes
};
