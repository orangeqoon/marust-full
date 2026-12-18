'use strict';

const http = require('http');

const DEFAULT_PORT = 18775;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 4096;

function createVoiceServer(options) {
  const opts = options || {};
  const port = Number.isInteger(opts.port) ? opts.port : DEFAULT_PORT;
  const host = opts.host || DEFAULT_HOST;
  const onUtterance = typeof opts.onUtterance === 'function' ? opts.onUtterance : () => {};
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};

  let server = null;
  let listening = false;

  function validatePayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'invalid-json' };
    }
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text || text.length > 500) {
      return { ok: false, error: 'invalid-text' };
    }
    const source = typeof payload.source === 'string' && payload.source.length <= 64 ? payload.source : 'unknown';
    const utteranceId = payload.utteranceId != null ? String(payload.utteranceId).slice(0, 64) : '';
    const receivedAt = typeof payload.receivedAt === 'string' && payload.receivedAt.length <= 64 ? payload.receivedAt : new Date().toISOString();
    const isInterim = Boolean(payload.isInterim);

    return {
      ok: true,
      data: {
        text,
        source,
        utteranceId,
        isInterim,
        receivedAt
      }
    };
  }

  function handleRequest(req, res) {
    const remoteIp = req.socket.remoteAddress;
    if (remoteIp !== '127.0.0.1' && remoteIp !== '::ffff:127.0.0.1' && remoteIp !== '::1') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
      return;
    }

    const parsedUrl = new URL(req.url, `http://${host}:${port}`);
    if (req.method !== 'POST' || parsedUrl.pathname !== '/voice') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not-found' }));
      return;
    }

    let body = '';
    let bytesReceived = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      bytesReceived += chunk.length;
      if (bytesReceived > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'payload-too-large' }));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });

    req.on('end', () => {
      if (aborted) return;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bad-json' }));
        return;
      }

      const valid = validatePayload(parsed);
      if (!valid.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: valid.error }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));

      try {
        onUtterance(valid.data);
      } catch (err) {
        logger('warn', `onUtterance error: ${err && err.message}`);
      }
    });

    req.on('error', (err) => {
      logger('warn', `request error: ${err && err.message}`);
    });
  }

  async function start() {
    if (listening && server) return;
    return new Promise((resolve, reject) => {
      server = http.createServer(handleRequest);
      server.once('error', (err) => {
        listening = false;
        reject(err);
      });
      server.listen(port, host, () => {
        listening = true;
        resolve({ port, host });
      });
    });
  }

  async function stop() {
    if (!server) return;
    const s = server;
    server = null;
    listening = false;
    if (typeof s.closeAllConnections === 'function') {
      try { s.closeAllConnections(); } catch (_) {}
    }
    await new Promise((resolve) => {
      s.close(() => resolve());
    });
  }

  return {
    start,
    stop,
    isListening: () => listening,
    getPort: () => port,
    getHost: () => host
  };
}

module.exports = {
  createVoiceServer,
  DEFAULT_PORT,
  DEFAULT_HOST
};
