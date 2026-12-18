(function () {
  'use strict';

  var params = new URLSearchParams(window.location.search || '');
  var selectedLang = params.get('lang') || 'ja-JP';
  var wsPort = params.get('wsPort') || window.location.port || '18776';
  var wsUrl = 'ws://127.0.0.1:' + wsPort + '/ws';

  var wsDot = document.getElementById('ws-dot');
  var micDot = document.getElementById('mic-dot');
  var langLabel = document.getElementById('lang-label');
  var startBtn = document.getElementById('start-btn');
  var stopBtn = document.getElementById('stop-btn');
  var interimEl = document.getElementById('interim-text');
  var finalListEl = document.getElementById('final-list');

  if (langLabel) langLabel.textContent = selectedLang;

  var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    if (interimEl) interimEl.textContent = 'このブラウザは Web Speech API に対応していません。';
    return;
  }

  var ws = null;
  var reconnectDelay = 2000;
  var reconnectTimer = null;
  var restartTimer = null;
  var resetTimer = null;
  var deadlockTimer = null;
  var soundEndTimer = null;
  var interimTimer = null;
  var pendingInterimText = '';

  var recognizing = false;
  var userStopped = false;
  var lastActivityAt = 0;
  var sessionStartedAt = 0;
  var idleSince = 0;
  var consecutiveErrors = 0;
  var pendingBackoffMs = 0;
  var rapidEndCount = 0;

  var sessionId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  var utteranceSeq = 0;
  var lastInterimSent = '';
  var sentCache = new Map();
  var recognition = null;

  function clearTimer(id) {
    if (id) clearTimeout(id);
    return null;
  }

  function clearAllRecognitionTimers() {
    restartTimer = clearTimer(restartTimer);
    deadlockTimer = clearTimer(deadlockTimer);
    soundEndTimer = clearTimer(soundEndTimer);
  }

  function setDot(el, state) {
    if (!el) return;
    el.classList.remove('on', 'warn');
    if (state === 'on') el.classList.add('on');
    else if (state === 'warn') el.classList.add('warn');
  }

  function appendFinalLine(text) {
    if (!finalListEl) return;
    var row = document.createElement('div');
    row.className = 'final-line';
    row.textContent = text;
    finalListEl.insertBefore(row, finalListEl.firstChild);
    while (finalListEl.children.length > 20) {
      finalListEl.removeChild(finalListEl.lastChild);
    }
  }

  function sendWs(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (_) {
      return false;
    }
  }

  function sendStatus(errCode) {
    sendWs({
      type: 'status',
      recognizing: recognizing,
      lang: selectedLang,
      error: errCode || '',
      at: new Date().toISOString()
    });
  }

  function scheduleInterimSend(text) {
    pendingInterimText = text;
    if (interimTimer) return;
    interimTimer = setTimeout(function () {
      interimTimer = null;
      var t = pendingInterimText;
      pendingInterimText = '';
      if (!t || t === lastInterimSent) return;
      lastInterimSent = t;
      sendWs({
        type: 'interim',
        text: t,
        sessionId: sessionId,
        at: new Date().toISOString()
      });
    }, 100);
  }

  function pruneSentCache() {
    var now = Date.now();
    sentCache.forEach(function (ts, key) {
      if (now - ts > 300000) sentCache.delete(key);
    });
  }

  function buildRecognition() {
    var rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = selectedLang;

    rec.onstart = function () {
      deadlockTimer = clearTimer(deadlockTimer);
      soundEndTimer = clearTimer(soundEndTimer);
      recognizing = true;
      idleSince = 0;
      sessionStartedAt = Date.now();
      lastActivityAt = sessionStartedAt;
      setDot(micDot, 'on');
      if (interimEl) interimEl.textContent = '聞き取り中...';
      sendStatus('');
    };

    rec.onsoundstart = function () {
      soundEndTimer = clearTimer(soundEndTimer);
      lastActivityAt = Date.now();
    };

    rec.onsoundend = function () {
      lastActivityAt = Date.now();
      soundEndTimer = clearTimer(soundEndTimer);
    };

    rec.onresult = function (event) {
      soundEndTimer = clearTimer(soundEndTimer);
      lastActivityAt = Date.now();
      consecutiveErrors = 0;
      pendingBackoffMs = 0;
      rapidEndCount = 0;

      var interimText = '';
      for (var i = event.resultIndex; i < event.results.length; i += 1) {
        var res = event.results[i];
        var transcript = res && res[0] && typeof res[0].transcript === 'string'
          ? res[0].transcript.trim()
          : '';
        if (!transcript) continue;

        if (res.isFinal) {
          pruneSentCache();
          var prevSent = sentCache.get(transcript);
          if (!prevSent || Date.now() - prevSent > 1500) {
            sentCache.set(transcript, Date.now());
            utteranceSeq += 1;
            var uid = sessionId + '-' + utteranceSeq;
            interimTimer = clearTimer(interimTimer);
            pendingInterimText = '';
            sendWs({
              type: 'final',
              text: transcript,
              sessionId: sessionId,
              utteranceId: uid,
              at: new Date().toISOString()
            });
            appendFinalLine(transcript);
          }
          lastInterimSent = '';
        } else {
          interimText += transcript;
        }
      }

      if (interimEl) {
        interimEl.textContent = interimText || '聞き取り中...';
      }
      if (interimText && interimText !== lastInterimSent) {
        scheduleInterimSend(interimText);
      }
    };

    rec.onerror = function (event) {
      deadlockTimer = clearTimer(deadlockTimer);
      soundEndTimer = clearTimer(soundEndTimer);
      var err = event && event.error ? String(event.error) : 'unknown';

      if (err === 'not-allowed' || err === 'service-not-allowed') {
        userStopped = true;
        recognizing = false;
        setDot(micDot, 'warn');
        if (interimEl) interimEl.textContent = 'マイク許可が必要です。ブラウザのアドレス欄付近から許可し、START を押してください。';
        sendStatus(err);
        return;
      }

      if (err === 'audio-capture' || err === 'network') {
        consecutiveErrors += 1;
        pendingBackoffMs = Math.min(2000 * Math.pow(2, consecutiveErrors - 1), 15000);
        setDot(micDot, 'warn');
        if (interimEl) {
          interimEl.textContent = (err === 'audio-capture' ? 'マイク取得エラー' : 'ネットワークエラー') + ' — 再試行待機中...';
        }
      }

      sendStatus(err);
    };

    rec.onend = function () {
      deadlockTimer = clearTimer(deadlockTimer);
      soundEndTimer = clearTimer(soundEndTimer);
      var duration = sessionStartedAt ? Date.now() - sessionStartedAt : 0;
      if (duration < 1500) {
        rapidEndCount += 1;
      } else if (duration >= 3000) {
        rapidEndCount = 0;
        consecutiveErrors = 0;
        pendingBackoffMs = 0;
      }

      recognizing = false;
      setDot(micDot, '');
      sendStatus('');

      if (!userStopped && ws && ws.readyState === WebSocket.OPEN) {
        var rapidBackoff = rapidEndCount >= 5
          ? Math.min(2000 * Math.pow(2, rapidEndCount - 5), 15000)
          : 800;
        var delay = Math.max(pendingBackoffMs, rapidBackoff);
        pendingBackoffMs = 0;
        restartTimer = clearTimer(restartTimer);
        restartTimer = setTimeout(function () {
          restartTimer = null;
          if (rapidEndCount >= 3) {
            forceResetAndRestart();
          } else {
            startRecognition();
          }
        }, delay);
      }
    };

    return rec;
  }

  function ensureMicAndStart() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      startRecognition();
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(function (stream) {
        try {
          stream.getTracks().forEach(function (t) { t.stop(); });
        } catch (_) {}
        startRecognition();
      })
      .catch(function (err) {
        userStopped = true;
        recognizing = false;
        setDot(micDot, 'warn');
        if (interimEl) {
          interimEl.textContent = 'マイク許可が拒否されたか取得できません (' + (err && err.name ? err.name : 'error') + ')。Chrome のサイト設定でマイクを許可してください。';
        }
        sendStatus('not-allowed');
      });
  }

  function autoStartWithPermissionCheck() {
    if (userStopped) return;
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      navigator.permissions.query({ name: 'microphone' })
        .then(function (perm) {
          if (perm && perm.state === 'granted') {
            startRecognition();
          } else if (perm && perm.state === 'denied') {
            setDot(micDot, 'warn');
            if (interimEl) interimEl.textContent = 'マイクがブロックされています。Chrome の設定から 127.0.0.1 のマイクを許可してください。';
            sendStatus('not-allowed');
          } else {
            setDot(micDot, 'warn');
            if (interimEl) interimEl.textContent = '初回のみマイク許可が必要です。「START」ボタンを押して許可してください。';
          }
        })
        .catch(function () {
          startRecognition();
        });
    } else {
      startRecognition();
    }
  }

  function startRecognition() {
    if (userStopped || recognizing) return;
    try {
      if (!recognition) recognition = buildRecognition();
      deadlockTimer = clearTimer(deadlockTimer);
      deadlockTimer = setTimeout(function () {
        deadlockTimer = null;
        if (!userStopped && !recognizing) {
          forceResetAndRestart();
        }
      }, 5000);
      recognition.start();
    } catch (_) {
      deadlockTimer = clearTimer(deadlockTimer);
      forceResetAndRestart();
    }
  }

  function stopRecognition(byUser) {
    if (byUser) userStopped = true;
    clearAllRecognitionTimers();
    resetTimer = clearTimer(resetTimer);
    if (recognition) {
      try {
        recognition.stop();
      } catch (_) {}
    }
    recognizing = false;
    setDot(micDot, '');
    if (byUser && interimEl) interimEl.textContent = '停止中（START で再開）';
    sendStatus('');
  }

  function forceResetAndRestart() {
    clearAllRecognitionTimers();
    resetTimer = clearTimer(resetTimer);
    if (recognition) {
      try { recognition.onstart = null; } catch (_) {}
      try { recognition.onsoundstart = null; } catch (_) {}
      try { recognition.onsoundend = null; } catch (_) {}
      try { recognition.onend = null; } catch (_) {}
      try { recognition.onerror = null; } catch (_) {}
      try { recognition.onresult = null; } catch (_) {}
      try { recognition.abort(); } catch (_) {}
      recognition = null;
    }
    recognizing = false;
    setDot(micDot, '');
    resetTimer = setTimeout(function () {
      resetTimer = null;
      if (!userStopped) startRecognition();
    }, 500);
  }

  function connectWs() {
    reconnectTimer = clearTimer(reconnectTimer);
    try {
      ws = new WebSocket(wsUrl);
    } catch (_) {
      scheduleWsReconnect();
      return;
    }

    ws.onopen = function () {
      reconnectDelay = 2000;
      setDot(wsDot, 'on');
      sendStatus('');
      if (!userStopped) {
        setTimeout(autoStartWithPermissionCheck, 400);
      }
    };

    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'start') {
          userStopped = false;
          consecutiveErrors = 0;
          rapidEndCount = 0;
          startRecognition();
        } else if (msg.type === 'stop') {
          stopRecognition(true);
        } else if (msg.type === 'restart') {
          userStopped = false;
          consecutiveErrors = 0;
          rapidEndCount = 0;
          forceResetAndRestart();
        } else if (msg.type === 'close') {
          stopRecognition(true);
          if (recognition) {
            try { recognition.abort(); } catch (_) {}
          }
          try { window.close(); } catch (_) {}
        }
      } catch (_) {}
    };

    ws.onclose = function () {
      ws = null;
      setDot(wsDot, '');
      scheduleWsReconnect();
    };

    ws.onerror = function () {
      setDot(wsDot, 'warn');
    };
  }

  function scheduleWsReconnect() {
    if (reconnectTimer) return;
    var wait = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connectWs();
    }, wait);
  }

  if (startBtn) {
    startBtn.addEventListener('click', function () {
      userStopped = false;
      consecutiveErrors = 0;
      rapidEndCount = 0;
      ensureMicAndStart();
    });
  }
  if (stopBtn) {
    stopBtn.addEventListener('click', function () {
      stopRecognition(true);
    });
  }

  window.addEventListener('beforeunload', function () {
    userStopped = true;
    clearAllRecognitionTimers();
    resetTimer = clearTimer(resetTimer);
    interimTimer = clearTimer(interimTimer);
    if (recognition) {
      try { recognition.abort(); } catch (_) {}
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.close(); } catch (_) {}
    }
  });

  // 安定化ウォッチドッグ（8秒アイドルでインスタンス再生成再開 + 3分フリーズ強制リセット）
  setInterval(function () {
    if (userStopped || !ws || ws.readyState !== WebSocket.OPEN) {
      idleSince = 0;
      return;
    }
    if (recognizing) {
      idleSince = 0;
      if (lastActivityAt && Date.now() - lastActivityAt > 180000) {
        lastActivityAt = Date.now();
        forceResetAndRestart();
      }
      return;
    }
    if (!idleSince) {
      idleSince = Date.now();
      return;
    }
    if (Date.now() - idleSince > 8000) {
      idleSince = 0;
      forceResetAndRestart();
    }
  }, 2000);

  connectWs();
})();
