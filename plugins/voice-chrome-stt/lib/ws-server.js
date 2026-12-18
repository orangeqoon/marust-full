'use strict';

const crypto = require('node:crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB safety cap for local text frames

function isLoopbackAddress(addr) {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Minimal RFC 6455 WebSocket server attached to an existing node:http Server.
 * Accepts loopback connections only.
 */
function createWsServer(options = {}) {
  const pathPrefix = typeof options.path === 'string' && options.path ? options.path : '/ws';
  const onConnection = typeof options.onConnection === 'function' ? options.onConnection : () => {};
  const onMessage = typeof options.onMessage === 'function' ? options.onMessage : () => {};
  const onClose = typeof options.onClose === 'function' ? options.onClose : () => {};
  const logger = typeof options.logger === 'function' ? options.logger : () => {};

  const clients = new Set();

  function sendText(socket, text) {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
      return true;
    } catch (_) {
      return false;
    }
  }

  function broadcast(text) {
    let sent = 0;
    for (const client of clients) {
      if (sendText(client, text)) sent += 1;
    }
    return sent;
  }

  function closeAll() {
    for (const socket of Array.from(clients)) {
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeFrame(0x8, Buffer.alloc(0)));
        }
        socket.destroy();
      } catch (_) {}
      clients.delete(socket);
    }
  }

  function handleUpgrade(req, socket, head) {
    const remoteIp = req && req.socket ? req.socket.remoteAddress : '';
    if (!isLoopbackAddress(remoteIp)) {
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      } catch (_) {}
      socket.destroy();
      return;
    }

    let reqPath = '/';
    try {
      reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch (_) {
      reqPath = '/';
    }

    if (reqPath !== pathPrefix) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      } catch (_) {}
      socket.destroy();
      return;
    }

    const key = req.headers && req.headers['sec-websocket-key'];
    const upgradeHeader = String((req.headers && req.headers.upgrade) || '').toLowerCase();
    if (!key || upgradeHeader !== 'websocket') {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } catch (_) {}
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(String(key).trim() + WS_GUID)
      .digest('base64');

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      ''
    ].join('\r\n');

    socket.write(responseHeaders);
    if (typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }

    clients.add(socket);
    let rxBuffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentedChunks = [];
    let fragmentedBytes = 0;
    let fragmentedOpcode = 0;

    function cleanup() {
      if (!clients.has(socket)) return;
      clients.delete(socket);
      try {
        onClose(socket);
      } catch (_) {}
    }

    function processFrames() {
      while (rxBuffer.length >= 2) {
        const b0 = rxBuffer[0];
        const b1 = rxBuffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuffer.length < 4) return;
          payloadLen = rxBuffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuffer.length < 10) return;
          const bigLen = rxBuffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }

        const maskLen = masked ? 4 : 0;
        const totalLen = offset + maskLen + payloadLen;
        if (rxBuffer.length < totalLen) return;

        let payload = rxBuffer.subarray(offset + maskLen, totalLen);
        if (masked) {
          const maskKey = rxBuffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        rxBuffer = rxBuffer.subarray(totalLen);

        if (opcode === 0x8) {
          // Close
          try {
            if (socket.writable) socket.write(encodeFrame(0x8, Buffer.alloc(0)));
          } catch (_) {}
          cleanup();
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          // Ping -> Pong
          try {
            if (socket.writable) socket.write(encodeFrame(0xA, payload));
          } catch (_) {}
          continue;
        }
        if (opcode === 0xA) {
          // Pong
          continue;
        }

        if (opcode === 0x0) {
          // Continuation
          fragmentedBytes += payload.length;
          if (fragmentedBytes > MAX_FRAME_BYTES) {
            fragmentedChunks = [];
            fragmentedBytes = 0;
            fragmentedOpcode = 0;
            socket.destroy();
            return;
          }
          fragmentedChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragmentedChunks);
            const op = fragmentedOpcode;
            fragmentedChunks = [];
            fragmentedBytes = 0;
            fragmentedOpcode = 0;
            if (op === 0x1) {
              try {
                onMessage(full.toString('utf8'), socket);
              } catch (err) {
                logger('warn', `ws onMessage error: ${err && err.message}`);
              }
            }
          }
          continue;
        }

        if (opcode === 0x1) {
          if (!fin) {
            fragmentedOpcode = opcode;
            fragmentedChunks = [payload];
            fragmentedBytes = payload.length;
          } else {
            try {
              onMessage(payload.toString('utf8'), socket);
            } catch (err) {
              logger('warn', `ws onMessage error: ${err && err.message}`);
            }
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      rxBuffer = rxBuffer.length ? Buffer.concat([rxBuffer, chunk]) : Buffer.from(chunk);
      processFrames();
    });

    socket.on('close', cleanup);
    socket.on('error', () => {
      cleanup();
    });

    try {
      onConnection(socket);
    } catch (err) {
      logger('warn', `ws onConnection error: ${err && err.message}`);
    }

    if (rxBuffer.length > 0) {
      processFrames();
    }
  }

  return {
    handleUpgrade,
    broadcast,
    sendText,
    closeAll,
    clientCount: () => clients.size
  };
}

module.exports = {
  createWsServer,
  isLoopbackAddress,
  encodeFrame
};
