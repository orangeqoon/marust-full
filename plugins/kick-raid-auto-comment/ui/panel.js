'use strict';

(function () {
  const PLUGIN_ID = 'kick-raid-auto-comment';
  let seq = 0;
  const pending = new Map();

  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'marust:result' && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) resolve(msg.value);
      else reject(new Error(msg.error || 'call failed'));
      return;
    }
    if (msg.type === 'marust:event' && msg.event === 'stateChanged' && msg.data) {
      render(msg.data);
    }
  });

  function callPlugin(action, input) {
    return new Promise((resolve, reject) => {
      const id = `kick-raid-${++seq}`;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({
        type: 'marust:call',
        id,
        plugin: PLUGIN_ID,
        action,
        input: input || {},
      }, window.location.origin);
    });
  }

  const els = {
    rtBadge: document.getElementById('rt-badge'),
    reconnectBtn: document.getElementById('reconnect-btn'),
    enabled: document.getElementById('enabled'),
    useAi: document.getElementById('use-ai'),
    aiBadge: document.getElementById('ai-badge'),
    channelSlug: document.getElementById('channel-slug'),
    template: document.getElementById('template'),
    minViewers: document.getElementById('min-viewers'),
    cooldownSec: document.getElementById('cooldown-sec'),
    saveBtn: document.getElementById('save-btn'),
    saveMsg: document.getElementById('save-msg'),
    testLogin: document.getElementById('test-login'),
    testName: document.getElementById('test-name'),
    testViewers: document.getElementById('test-viewers'),
    dryrunBtn: document.getElementById('dryrun-btn'),
    liveTestBtn: document.getElementById('live-test-btn'),
    testOutput: document.getElementById('test-output'),
    historyList: document.getElementById('history-list'),
  };

  let hydrated = false;

  function render(state) {
    if (!state || typeof state !== 'object') return;
    const rt = state.realtime || {};
    const labels = {
      connected: `接続中 (${rt.channelSlug || 'Kick'})`,
      connecting: '接続中…',
      reconnecting: '再接続中…',
      'no-credentials': '未設定',
      error: `エラー: ${rt.lastError || ''}`,
      disconnected: '未接続',
    };
    els.rtBadge.textContent = labels[rt.state] || rt.state || '未接続';
    els.rtBadge.dataset.state = rt.state || 'disconnected';

    els.aiBadge.textContent = state.aiConfigured ? '(Groq API 準備OK)' : '(GROQ_API_KEY 未検出)';

    if (!hydrated && state.settings) {
      els.enabled.checked = Boolean(state.settings.enabled);
      els.useAi.checked = Boolean(state.settings.useAi);
      els.channelSlug.value = state.settings.channelSlug || '';
      els.template.value = state.settings.template || '';
      els.minViewers.value = String(state.settings.minViewers ?? 1);
      els.cooldownSec.value = String(state.settings.cooldownSec ?? 15);
      hydrated = true;
    }

    els.historyList.innerHTML = '';
    const list = Array.isArray(state.history) ? state.history : [];
    if (!list.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'まだ履歴はありません。';
      els.historyList.appendChild(li);
    } else {
      for (const item of list) {
        const li = document.createElement('li');
        const tag = item.dryRun ? '[試]' : (item.ok ? '[済]' : `[失敗:${item.error || ''}]`);
        li.textContent = `${tag} ${item.fromName} (${item.viewers}人) → ${item.text}`;
        els.historyList.appendChild(li);
      }
    }
  }

  els.saveBtn.addEventListener('click', async () => {
    els.saveMsg.textContent = '保存中…';
    try {
      const next = await callPlugin('saveSettings', {
        enabled: els.enabled.checked,
        useAi: els.useAi.checked,
        channelSlug: els.channelSlug.value,
        template: els.template.value,
        minViewers: Number(els.minViewers.value),
        cooldownSec: Number(els.cooldownSec.value),
      });
      hydrated = false;
      render(next);
      els.saveMsg.textContent = '保存しました';
    } catch (err) {
      els.saveMsg.textContent = `失敗: ${err.message}`;
    }
  });

  els.reconnectBtn.addEventListener('click', async () => {
    try {
      render(await callPlugin('reconnect', {}));
    } catch (err) {
      els.saveMsg.textContent = `再接続失敗: ${err.message}`;
    }
  });

  async function runTest(dryRun) {
    els.testOutput.textContent = '生成中…';
    try {
      const res = await callPlugin('testHostComment', {
        login: els.testLogin.value,
        name: els.testName.value,
        viewers: Number(els.testViewers.value),
        dryRun,
      });
      if (res.ok) {
        els.testOutput.textContent = `${res.dryRun ? '[プレビュー]' : '[投稿済み]'} ${res.usedAi ? '(AI)' : '(テンプレート)'}: ${res.text}`;
      } else {
        els.testOutput.textContent = `失敗: ${res.error || 'unknown'}`;
      }
    } catch (err) {
      els.testOutput.textContent = `失敗: ${err.message}`;
    }
  }

  els.dryrunBtn.addEventListener('click', () => runTest(true));
  els.liveTestBtn.addEventListener('click', () => runTest(false));

  callPlugin('getState', {}).then(render).catch((err) => {
    els.rtBadge.textContent = `読込失敗: ${err.message}`;
  });
})();
