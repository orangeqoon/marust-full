'use strict';

/**
 * 最小の OBS WebSocket 5 クライアント（番組シーン名・シーン一覧）。
 * 依存なし（Node の crypto + グローバル WebSocket）。
 * パスワードは呼び出し側が渡し、ここでもログに出さない。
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
  const port = cfg && Number.isFinite(Number(cfg.port)) ? Number(cfg.port) : 4455;
  const password = cfg && typeof cfg.password === 'string' ? cfg.password : '';
  return { host: host, port: port, password: password };
}

/**
 * OBS へ 1 リクエスト。
 * @returns {Promise<{ ok: true, data: object } | { ok: false, error: string }>}
 */
function requestObs(cfg, requestType, requestData, options) {
  const opts = options || {};
  const endpoint = normalizeEndpoint(cfg);
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000;
  const WebSocketImpl = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
  if (!WebSocketImpl) return Promise.resolve({ ok: false, error: 'no-websocket' });
  if (typeof requestType !== 'string' || !requestType) {
    return Promise.resolve({ ok: false, error: 'bad-request' });
  }

  const url = 'ws://' + endpoint.host + ':' + endpoint.port;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let reqId = 0;
    let ws = null;

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (ws && ws.readyState < 2) ws.close(); } catch (_) { /* ignore */ }
      resolve(result);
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
        try { ws.send(JSON.stringify(identify)); } catch (_) { finish({ ok: false, error: 'identify-failed' }); }
        return;
      }
      if (op === OP.Identified) {
        reqId += 1;
        const id = 'req-' + reqId;
        const body = {
          op: OP.Request,
          d: { requestType: requestType, requestId: id }
        };
        if (requestData && typeof requestData === 'object') body.d.requestData = requestData;
        try {
          ws.send(JSON.stringify(body));
        } catch (_) {
          finish({ ok: false, error: 'request-failed' });
        }
        return;
      }
      if (op === OP.RequestResponse) {
        const status = d.requestStatus || {};
        if (status.result !== true) {
          finish({ ok: false, error: 'obs-reject' });
          return;
        }
        finish({ ok: true, data: d.responseData && typeof d.responseData === 'object' ? d.responseData : {} });
      }
    });
  });
}

function fetchProgramScene(cfg, options) {
  return requestObs(cfg, 'GetCurrentProgramScene', null, options).then((got) => {
    if (!got || got.ok !== true) return got;
    const data = got.data || {};
    const sceneName = data.sceneName != null ? data.sceneName : data.currentProgramSceneName;
    if (sceneName == null || sceneName === '') return { ok: false, error: 'empty-scene' };
    return { ok: true, sceneName: String(sceneName) };
  });
}

function fetchSceneList(cfg, options) {
  return requestObs(cfg, 'GetSceneList', null, options).then((got) => {
    if (!got || got.ok !== true) return got;
    const data = got.data || {};
    const scenes = Array.isArray(data.scenes) ? data.scenes : [];
    const names = [];
    for (let i = 0; i < scenes.length; i += 1) {
      const s = scenes[i];
      const name = s && s.sceneName != null ? String(s.sceneName) : '';
      if (name) names.push(name);
    }
    const current = data.currentProgramSceneName != null
      ? String(data.currentProgramSceneName)
      : (data.currentSceneName != null ? String(data.currentSceneName) : '');
    return { ok: true, scenes: names, currentProgramSceneName: current };
  });
}

module.exports = {
  requestObs,
  fetchProgramScene,
  fetchSceneList,
  authHash,
  normalizeEndpoint
};
