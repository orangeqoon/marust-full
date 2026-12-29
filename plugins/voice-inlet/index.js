'use strict';

const fs = require('fs');
const path = require('path');
const { createVoiceServer, DEFAULT_PORT } = require('./lib/server');
const { createGroqClient } = require('./lib/groq-client');
const { createIntentRouter } = require('./lib/intent-router');
const { setSourceVisibilityAllScenes } = require('./lib/obs-source-client');

const MAX_HISTORY = 50;
const OBS_SECRET_NAME = 'obs.websocket';

function createVoiceInlet() {
  let ctx = null;
  let server = null;
  let buffer = [];
  let recentCommands = [];
  let totalCount = 0;
  let lastReceivedAt = null;
  let groqClient = null;
  let intentRouter = null;
  let obsSourceClient = null;
  let fanoutGeneration = 0;
  let retryTimer = null;
  let pendingReauthResend = null;

  async function readObsEndpoint() {
    const fallback = { host: 'localhost', port: 4455, password: '' };
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') {
      return fallback;
    }
    try {
      const got = await ctx.secrets.get(OBS_SECRET_NAME);
      if (!got || got.ok !== true || typeof got.value !== 'string' || !got.value) {
        return fallback;
      }
      const parsed = JSON.parse(got.value);
      if (!parsed || typeof parsed !== 'object') return fallback;
      return {
        host: typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : 'localhost',
        port: Number.isFinite(Number(parsed.port)) ? Number(parsed.port) : 4455,
        password: typeof parsed.password === 'string' ? parsed.password : ''
      };
    } catch (_) {
      return fallback;
    }
  }

  function dispatchObsSourceVisibility(cmdRecord, sourceName, visible) {
    if (!obsSourceClient || typeof obsSourceClient.setSourceVisibilityAllScenes !== 'function') return;
    const publishObsResult = (res, err) => {
      if (ctx && ctx.bus && typeof ctx.bus.publish === 'function') {
        const eventName = (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) || 'plugin.dataChanged';
        ctx.bus.publish(eventName, {
          topic: 'voice.obsSourceResult',
          intent: cmdRecord.intent,
          sourceName,
          visible: Boolean(visible),
          ok: !err && Boolean(res && res.ok),
          result: res || null,
          error: err ? (err.message || String(err)) : (res && res.error ? res.error : null),
          completedAt: new Date().toISOString()
        });
      }
    };

    Promise.resolve()
      .then(() => readObsEndpoint())
      .then((endpoint) => obsSourceClient.setSourceVisibilityAllScenes(endpoint, sourceName, visible))
      .then((res) => {
        cmdRecord.result = res;
        if (res && res.ok) {
          if (ctx && typeof ctx.logger === 'function') {
            ctx.logger('info', `OBSソース「${sourceName}」を${visible ? '表示' : '非表示'}にしました (更新: ${res.updatedCount}/${res.totalScenes}シーン)`);
          }
        } else if (ctx && typeof ctx.logger === 'function') {
          ctx.logger('warn', `OBSソース「${sourceName}」の操作に失敗しました: ${(res && res.error) || 'unknown'}`);
        }
        publishObsResult(res, null);
      })
      .catch((err) => {
        cmdRecord.error = err && err.message;
        if (ctx && typeof ctx.logger === 'function') {
          ctx.logger('warn', `OBSソース「${sourceName}」の操作例外: ${(err && err.message) || String(err)}`);
        }
        publishObsResult(null, err);
      });
  }

  function loadFavoriteCategories() {
    const candidates = [];
    try {
      if (ctx && typeof ctx.dataDir === 'string' && ctx.dataDir) {
        candidates.push(path.resolve(ctx.dataDir, '..', 'bulk-title', 'favorites.json'));
      }
    } catch (_) {}
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, 'marust', 'data', 'marust', 'plugins', 'bulk-title', 'favorites.json'));
      candidates.push(path.join(process.env.APPDATA, 'marust', 'data', 'marust', 'favorites.json'));
    }
    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && Array.isArray(parsed.categories) && parsed.categories.length > 0) {
          return parsed.categories.filter(c => typeof c === 'string' && c.trim());
        }
      } catch (_) {}
    }
    return [];
  }

  async function handleIntent(text) {
    if (!intentRouter || !text) return;
    try {
      const routed = await intentRouter.route(text);
      if (routed && routed.intent && routed.intent !== 'none') {
        const cmdRecord = {
          intent: routed.intent,
          params: routed.params || {},
          matchedBy: routed.matchedBy,
          confidence: routed.confidence,
          sourceText: text,
          receivedAt: new Date().toISOString()
        };

        recentCommands.push(cmdRecord);
        if (recentCommands.length > MAX_HISTORY) {
          recentCommands.shift();
        }

        // 1. まず即時イベント発行（UI / 他プラグインが即座に受付を検知できるようにする）
        if (ctx && ctx.bus && typeof ctx.bus.publish === 'function') {
          const eventName = (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) || 'plugin.dataChanged';
          ctx.bus.publish(eventName, {
            topic: 'voice.command',
            intent: cmdRecord.intent,
            params: cmdRecord.params,
            matchedBy: cmdRecord.matchedBy,
            confidence: cmdRecord.confidence,
            sourceText: cmdRecord.sourceText,
            receivedAt: cmdRecord.receivedAt
          });
        }

        if (ctx && typeof ctx.logger === 'function') {
          ctx.logger('info', '🗣️ コマンド解釈: ' + cmdRecord.intent + ' (' + cmdRecord.matchedBy + ')');
        }

        // 2. サイト反映ディスパッチ（非同期で実行し、完了時にサイト反映結果をログ＆イベント通知）
        const publishFanoutResult = (kind, value, res, err) => {
          if (ctx && ctx.bus && typeof ctx.bus.publish === 'function') {
            const eventName = (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) || 'plugin.dataChanged';
            ctx.bus.publish(eventName, {
              topic: 'voice.fanoutResult',
              intent: cmdRecord.intent,
              kind,
              value,
              ok: !err && !(res && res.ok === false),
              result: res || null,
              error: err ? (err.message || String(err)) : null,
              completedAt: new Date().toISOString()
            });
          }
        };

        const AUTH_ERROR_CODES = new Set([
          'unauthorized', 'refresh-failed', 'refresh-unavailable', 'no-credentials', 'http-401', 'http-403'
        ]);

        const analyzeFanout = (res, err) => {
          if (err) return { ok: false, authSites: [], retryable: true };
          if (!res || typeof res !== 'object') return { ok: false, authSites: [], retryable: true };
          const authSites = [];
          let anyFailed = res.ok === false;
          const entries = Array.isArray(res.results)
            ? res.results
            : (res.results && typeof res.results === 'object'
              ? Object.entries(res.results).map(([site, v]) => Object.assign({ site }, v))
              : []);
          for (const row of entries) {
            if (row && row.ok === false) {
              anyFailed = true;
              const code = String(row.error || row.code || '').toLowerCase();
              if (AUTH_ERROR_CODES.has(code) && row.site) authSites.push(row.site);
            }
          }
          return { ok: !anyFailed, authSites, retryable: anyFailed && authSites.length === 0 };
        };

        const dispatchFanoutWithRecovery = (kind, value, apiPayload, attempt, gen) => {
          if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') return;
          if (gen !== fanoutGeneration) return;
          Promise.resolve(ctx.api.call('hub.fanoutReserved', apiPayload)).then((res) => {
            if (gen !== fanoutGeneration) return;
            cmdRecord.result = res;
            const diag = analyzeFanout(res, null);
            if (diag.ok) {
              if (ctx && typeof ctx.logger === 'function') {
                ctx.logger('info', kind + 'サイト反映完了: 「' + value + '」 -> ' + JSON.stringify(res));
              }
              publishFanoutResult(kind, value, res, null);
              return;
            }
            if (diag.authSites.length > 0) {
              pendingReauthResend = { kind, value, apiPayload, generation: gen };
              if (ctx && typeof ctx.logger === 'function') {
                ctx.logger('warn', kind + 'サイト認証エラー (' + diag.authSites.join(',') + ') -> 再認証を試行します');
              }
              publishFanoutResult(kind, value, Object.assign({ recovery: 'auth-required', authSites: diag.authSites }, res), null);
              try { Promise.resolve(ctx.api.call('auth.reauth', { site: diag.authSites[0] })).catch(() => {}); } catch (_) {}
              return;
            }
            if (diag.retryable && attempt < 2) {
              const delayMs = attempt === 0 ? 5000 : 15000;
              if (ctx && typeof ctx.logger === 'function') {
                ctx.logger('warn', kind + 'サイト反映失敗 -> ' + (delayMs / 1000) + '秒後に自動リトライ (' + (attempt + 1) + '/2)');
              }
              if (retryTimer) clearTimeout(retryTimer);
              retryTimer = setTimeout(() => dispatchFanoutWithRecovery(kind, value, apiPayload, attempt + 1, gen), delayMs);
              if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
              return;
            }
            publishFanoutResult(kind, value, res, null);
          }).catch((e) => {
            if (gen !== fanoutGeneration) return;
            cmdRecord.error = e && e.message;
            if (attempt < 2) {
              const delayMs = attempt === 0 ? 5000 : 15000;
              if (ctx && typeof ctx.logger === 'function') {
                ctx.logger('warn', kind + 'サイト反映例外: ' + (e && e.message) + ' -> ' + (delayMs / 1000) + '秒後に自動リトライ');
              }
              if (retryTimer) clearTimeout(retryTimer);
              retryTimer = setTimeout(() => dispatchFanoutWithRecovery(kind, value, apiPayload, attempt + 1, gen), delayMs);
              if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
              return;
            }
            publishFanoutResult(kind, value, null, e);
          });
        };

        if (cmdRecord.intent === 'set_title' && cmdRecord.params && cmdRecord.params.title) {
          fanoutGeneration += 1;
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          pendingReauthResend = null;
          dispatchFanoutWithRecovery('title', cmdRecord.params.title, { title: cmdRecord.params.title }, 0, fanoutGeneration);
        } else if (cmdRecord.intent === 'set_category' && cmdRecord.params && (cmdRecord.params.rawCategory || cmdRecord.params.category)) {
          const rawCategory = cmdRecord.params.rawCategory || cmdRecord.params.category;
          const favorites = loadFavoriteCategories();
          let resolvedCategory = rawCategory;
          let matchedFrom = 'raw';
          if (groqClient && typeof groqClient.resolveCategory === 'function') {
            const resolved = await groqClient.resolveCategory(rawCategory, favorites);
            if (resolved && resolved.category) {
              resolvedCategory = resolved.category;
              matchedFrom = resolved.matchedFrom || 'fallback';
            }
          }
          cmdRecord.params.category = resolvedCategory;
          cmdRecord.params.matchedFrom = matchedFrom;
          fanoutGeneration += 1;
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          pendingReauthResend = null;
          dispatchFanoutWithRecovery('category', resolvedCategory, { category: resolvedCategory }, 0, fanoutGeneration);
        } else if (cmdRecord.intent === 'set_obs_source_visibility' && cmdRecord.params && cmdRecord.params.sourceName) {
          dispatchObsSourceVisibility(cmdRecord, cmdRecord.params.sourceName, Boolean(cmdRecord.params.visible));
        }
      }
    } catch (err) {
      if (ctx && typeof ctx.logger === 'function') {
        ctx.logger('warn', '意図解釈エラー: ' + (err && err.message));
      }
    }
  }

  function ingestUtterance(data) {
    const isInterim = Boolean(data && data.isInterim);
    const receivedAt = (data && data.receivedAt) || new Date().toISOString();
    const record = {
      text: data.text,
      source: data.source || 'unknown',
      utteranceId: data.utteranceId || '',
      isInterim,
      receivedAt
    };

    if (!isInterim) {
      totalCount += 1;
      lastReceivedAt = receivedAt;
      buffer.push(record);
      if (buffer.length > MAX_HISTORY) {
        buffer.shift();
      }
    }

    if (ctx && ctx.bus && typeof ctx.bus.publish === 'function') {
      const eventName = (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) || 'plugin.dataChanged';
      ctx.bus.publish(eventName, {
        topic: 'voice.utterance',
        text: record.text,
        source: record.source,
        utteranceId: record.utteranceId,
        isInterim: record.isInterim,
        receivedAt: record.receivedAt
      });
    }

    // interim（認識途中）ではタイトル変更や Groq を誤爆させないため final のみ意図解釈する
    if (!isInterim) {
      handleIntent(record.text);
    }
  }

  const plugin = {
    load(context, options) {
      ctx = context;
      const opts = options || {};
      const port = Number.isInteger(opts.port) ? opts.port : DEFAULT_PORT;

      groqClient = opts.groqClient || createGroqClient({
        logger: ctx && typeof ctx.logger === 'function' ? ctx.logger : () => {}
      });

      intentRouter = opts.intentRouter || createIntentRouter({
        groqClient,
        logger: ctx && typeof ctx.logger === 'function' ? ctx.logger : () => {}
      });

      obsSourceClient = opts.obsSourceClient || { setSourceVisibilityAllScenes };

      server = createVoiceServer({
        port,
        onUtterance: ingestUtterance,
        logger: ctx && typeof ctx.logger === 'function' ? ctx.logger : () => {}
      });

      if (ctx && ctx.api && typeof ctx.api.register === 'function') {
        ctx.api.register('voice.recent', () => {
          return { ok: true, utterances: [...buffer], commands: [...recentCommands] };
        }, {
          access: 'read',
          description: '直近の音声認識結果（最大50件）を取得する',
          params: {}
        });

        ctx.api.register('voice.status', () => {
          return {
            ok: true,
            port: server ? server.getPort() : port,
            running: server ? server.isListening() : false,
            count: totalCount,
            lastReceivedAt,
            groqAvailable: groqClient ? groqClient.isAvailable() : false,
            groqModel: groqClient && typeof groqClient.getModel === 'function' ? groqClient.getModel() : null,
            recentCommandsCount: recentCommands.length
          };
        }, {
          access: 'read',
          description: '音声認識受け口の稼働状態を取得する',
          params: {}
        });

        ctx.api.register('voice.submit', (params) => {
          if (!params || typeof params !== 'object') {
            return { ok: false, error: 'invalid-params' };
          }
          const text = typeof params.text === 'string' ? params.text.trim() : '';
          if (!text || text.length > 500) {
            return { ok: false, error: 'invalid-text' };
          }
          ingestUtterance({
            text,
            source: typeof params.source === 'string' ? params.source : 'manual',
            utteranceId: params.utteranceId != null ? String(params.utteranceId) : '',
            isInterim: Boolean(params.isInterim),
            receivedAt: typeof params.receivedAt === 'string' ? params.receivedAt : new Date().toISOString()
          });
          return { ok: true };
        }, {
          access: 'write',
          description: '手動で音声認識結果を投入する',
          params: {
            text: 'string',
            source: 'string?',
            utteranceId: 'string?',
            receivedAt: 'string?'
          }
        });

        ctx.api.register('voice.parse', async (params) => {
          const text = params && typeof params.text === 'string' ? params.text.trim() : '';
          if (!text) {
            return { ok: false, error: 'empty-text' };
          }
          const result = intentRouter ? await intentRouter.route(text) : { intent: 'none', params: {}, matchedBy: 'none' };
          return { ok: true, result };
        }, {
          access: 'read',
          description: '音声テキストから意図を解釈する（正規表現またはGroq）',
          params: {
            text: 'string'
          }
        });
      }
    },

    async start() {
      if (server) {
        await server.start();
      }
    },

    async stop() {
      if (server) {
        await server.stop();
      }
    },

    async destroy() {
      if (server) {
        await server.stop();
        server = null;
      }
      buffer = [];
      recentCommands = [];
      ctx = null;
      groqClient = null;
      intentRouter = null;
      obsSourceClient = null;
    },

    actions: {
      getStatus() {
        return {
          ok: true,
          port: server ? server.getPort() : DEFAULT_PORT,
          running: server ? server.isListening() : false,
          count: totalCount,
          lastReceivedAt,
          groqAvailable: groqClient ? groqClient.isAvailable() : false,
          groqModel: groqClient && typeof groqClient.getModel === 'function' ? groqClient.getModel() : null,
          recentCommandsCount: recentCommands.length
        };
      },
      getRecent() {
        return {
          ok: true,
          utterances: [...buffer],
          commands: [...recentCommands]
        };
      },
      async parse(params) {
        const text = params && typeof params.text === 'string' ? params.text.trim() : '';
        if (!text) return { ok: false, error: 'empty-text' };
        const result = intentRouter ? await intentRouter.route(text) : { intent: 'none' };
        return { ok: true, result };
      },
      submit(params) {
        if (!params || typeof params !== 'object') {
          return { ok: false, error: 'invalid-params' };
        }
        const text = typeof params.text === 'string' ? params.text.trim() : '';
        if (!text || text.length > 500) {
          return { ok: false, error: 'invalid-text' };
        }
        ingestUtterance({
          text,
          source: typeof params.source === 'string' ? params.source : 'manual',
          utteranceId: params.utteranceId != null ? String(params.utteranceId) : '',
          isInterim: Boolean(params.isInterim),
          receivedAt: typeof params.receivedAt === 'string' ? params.receivedAt : new Date().toISOString()
        });
        return { ok: true };
      }
    },

    health() {
      return {
        ok: true,
        running: server ? server.isListening() : false
      };
    }
  };

  return plugin;
}

const defaultInstance = createVoiceInlet();
defaultInstance.createVoiceInlet = createVoiceInlet;

module.exports = defaultInstance;
