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
  var interimTimer = null;
  var pendingInterimText = '';

  var recognizing = false;
  var userStopped = false;
  var lastEventAt = 0;
  var lastResultAt = 0;
  var lastEndedAt = 0;
  var startingSince = 0;
  var speechPendingSince = 0;
  var sessionStartedAt = 0;
  var stoppedSince = 0;
  var consecutiveErrors = 0;
  var pendingBackoffMs = 0;
  var rapidEndCount = 0;
  var recoveryCount = 0;

  var rawTrackEnabled = params.get('rawTrack') !== '0';
  var silenceRefreshParam = parseInt(params.get('silenceRefresh') || '0', 10);
  var SILENCE_REFRESH_MS = Number.isFinite(silenceRefreshParam) && silenceRefreshParam > 0
    ? silenceRefreshParam
    : 0;
  var WATCHDOG_STUCK_STARTING_MS = 8000;
  var WATCHDOG_NO_EVENTS_MS = 90000;
  var WATCHDOG_ALL_STOPPED_MS = 5000;
  var SPEECH_STALL_MS = 20000;
  var FORCE_RESET_DELAY_MS = 300;
  var TRACK_STALL_LIMIT = 2;

  var rawStream = null;
  var rawAudioTrack = null;
  var trackSupported = null; // null=未判定, true=対応, false=非対応(start()へフォールバック)
  var trackStalls = 0;
  var trackOpenPromise = null;
  var activeStartUsedTrack = false;

  var sessionId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  var recognitionEpoch = 0;
  var lastInterimSent = '';
  var lastInterimId = '';
  var pendingInterimId = '';
  var sentFinalIds = new Set();
  var sentFinalIdQueue = [];
  var recognition = null;

  function clearTimer(id) {
    if (id) clearTimeout(id);
    return null;
  }

  function clearPendingInterim() {
    interimTimer = clearTimer(interimTimer);
    pendingInterimText = '';
    pendingInterimId = '';
    lastInterimSent = '';
    lastInterimId = '';
  }

  function clearAllRecognitionTimers() {
    restartTimer = clearTimer(restartTimer);
    deadlockTimer = clearTimer(deadlockTimer);
    clearPendingInterim();
  }

  function rememberSentFinalId(uid) {
    if (!uid || sentFinalIds.has(uid)) return;
    sentFinalIds.add(uid);
    sentFinalIdQueue.push(uid);
    while (sentFinalIdQueue.length > 500) {
      sentFinalIds.delete(sentFinalIdQueue.shift());
    }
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

  function sendDiag(event, extra) {
    var payload = {
      type: 'diag',
      event: event,
      at: new Date().toISOString()
    };
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) {
        payload[k] = extra[k];
      });
    }
    sendWs(payload);
  }

  function closeRawTrack() {
    if (rawStream) {
      try {
        rawStream.getTracks().forEach(function (t) { t.stop(); });
      } catch (_) {}
      rawStream = null;
    }
    rawAudioTrack = null;
  }

  function ensureRawTrack() {
    if (!rawTrackEnabled || trackSupported === false) {
      return Promise.resolve(null);
    }
    if (rawAudioTrack && rawAudioTrack.readyState !== 'ended') {
      return Promise.resolve(rawAudioTrack);
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      trackSupported = false;
      sendDiag('track-fallback', { reason: 'unsupported', detail: 'no-getUserMedia' });
      return Promise.resolve(null);
    }
    if (trackOpenPromise) return trackOpenPromise;

    trackOpenPromise = navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    })
      .then(function (stream) {
        trackOpenPromise = null;
        if (userStopped) {
          try {
            stream.getTracks().forEach(function (t) { t.stop(); });
          } catch (_) {}
          return null;
        }
        closeRawTrack();
        rawStream = stream;
        rawAudioTrack = stream.getAudioTracks()[0] || null;
        if (rawAudioTrack) {
          rawAudioTrack.addEventListener('ended', function () {
            if (rawStream === stream) {
              rawStream = null;
              rawAudioTrack = null;
            }
          });
        }
        return rawAudioTrack;
      })
      .catch(function (err) {
        trackOpenPromise = null;
        throw err;
      });
    return trackOpenPromise;
  }

  function startWithTrack(rec) {
    activeStartUsedTrack = false;
    if (rawTrackEnabled && trackSupported !== false && rawAudioTrack && rawAudioTrack.readyState !== 'ended') {
      try {
        rec.start(rawAudioTrack);
        trackSupported = true;
        activeStartUsedTrack = true;
        return;
      } catch (e) {
        var name = e && e.name ? String(e.name) : '';
        if (!(e instanceof TypeError || name === 'TypeError' || name === 'NotSupportedError')) {
          throw e;
        }
        trackSupported = false;
        closeRawTrack();
        sendDiag('track-fallback', { reason: 'error', detail: name || 'TypeError' });
      }
    }
    rec.start();
  }

  function handleTrackStall() {
    if (!activeStartUsedTrack || !rawTrackEnabled || trackSupported === false) return;
    trackStalls += 1;
    if (trackStalls < TRACK_STALL_LIMIT) return;
    trackStalls = 0;
    trackSupported = false;
    closeRawTrack();
    sendDiag('track-fallback', { reason: 'stalled', count: TRACK_STALL_LIMIT });
  }

  function scheduleInterimSend(text, uid) {
    pendingInterimText = text;
    pendingInterimId = uid || '';
    if (interimTimer) return;
    interimTimer = setTimeout(function () {
      interimTimer = null;
      var t = pendingInterimText;
      var id = pendingInterimId;
      pendingInterimText = '';
      pendingInterimId = '';
      if (!t || (t === lastInterimSent && id === lastInterimId)) return;
      var sent = sendWs({
        type: 'interim',
        text: t,
        sessionId: sessionId,
        utteranceId: id,
        at: new Date().toISOString()
      });
      if (sent) {
        lastInterimSent = t;
        lastInterimId = id;
      }
    }, 100);
  }

  function buildRecognition() {
    var rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = selectedLang;

    function isLive() {
      return rec === recognition;
    }

    function touch() {
      if (isLive()) lastEventAt = Date.now();
    }

    rec.onaudiostart = touch;

    rec.onstart = function () {
      if (!isLive()) return;
      var now = Date.now();
      deadlockTimer = clearTimer(deadlockTimer);
      recognitionEpoch += 1;
      recognizing = true;
      startingSince = 0;
      stoppedSince = 0;
      sessionStartedAt = now;
      lastEventAt = now;
      lastResultAt = now;
      speechPendingSince = 0;
      var gapMs = lastEndedAt ? (now - lastEndedAt) : -1;
      lastEndedAt = 0;
      setDot(micDot, 'on');
      if (interimEl) interimEl.textContent = '聞き取り中...';
      sendStatus('');
      sendDiag('started', {
        rawTrack: activeStartUsedTrack,
        gapMs: gapMs >= 0 ? gapMs : undefined
      });
    };

    rec.onsoundstart = touch;

    rec.onsoundend = touch;

    rec.onspeechstart = function () {
      if (!isLive()) return;
      var now = Date.now();
      lastEventAt = now;
      if (!speechPendingSince) speechPendingSince = now;
    };

    rec.onresult = function (event) {
      if (!isLive()) return;
      var now = Date.now();
      lastEventAt = now;
      lastResultAt = now;
      speechPendingSince = 0;
      trackStalls = 0;
      consecutiveErrors = 0;
      pendingBackoffMs = 0;
      rapidEndCount = 0;

      var interimText = '';
      var interimId = '';
      var interimCount = 0;
      for (var i = event.resultIndex; i < event.results.length; i += 1) {
        var res = event.results[i];
        var transcript = res && res[0] && typeof res[0].transcript === 'string'
          ? res[0].transcript.trim()
          : '';
        if (!transcript) continue;

        var slotUid = sessionId + '-' + recognitionEpoch + '-' + i;
        if (res.isFinal) {
          clearPendingInterim();
          if (!sentFinalIds.has(slotUid)) {
            var sent = sendWs({
              type: 'final',
              text: transcript,
              sessionId: sessionId,
              utteranceId: slotUid,
              at: new Date().toISOString()
            });
            if (sent) {
              rememberSentFinalId(slotUid);
              appendFinalLine(transcript);
            }
          }
        } else {
          interimText += transcript;
          interimCount += 1;
          interimId = interimCount === 1 ? slotUid : '';
        }
      }

      if (interimEl) {
        interimEl.textContent = interimText || '聞き取り中...';
      }
      if (interimText && (interimText !== lastInterimSent || interimId !== lastInterimId)) {
        scheduleInterimSend(interimText, interimId);
      }
    };

    rec.onerror = function (event) {
      if (!isLive()) return;
      lastEventAt = Date.now();
      deadlockTimer = clearTimer(deadlockTimer);
      startingSince = 0;
      speechPendingSince = 0;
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
      if (!isLive()) return;
      var now = Date.now();
      lastEventAt = now;
      lastEndedAt = now;
      startingSince = 0;
      speechPendingSince = 0;
      deadlockTimer = clearTimer(deadlockTimer);
      clearPendingInterim();
      var duration = sessionStartedAt ? now - sessionStartedAt : 0;
      if (duration < 1500) {
        rapidEndCount += 1;
      } else if (duration >= 3000) {
        rapidEndCount = 0;
        consecutiveErrors = 0;
        pendingBackoffMs = 0;
      }

      recognizing = false;
      stoppedSince = now;
      setDot(micDot, '');
      sendStatus('');

      if (!userStopped && ws && ws.readyState === WebSocket.OPEN) {
        var rapidBackoff = rapidEndCount >= 5
          ? Math.min(2000 * Math.pow(2, rapidEndCount - 5), 15000)
          : (rapidEndCount === 0 ? 300 : 800);
        var delay = Math.max(pendingBackoffMs, rapidBackoff);
        pendingBackoffMs = 0;
        restartTimer = clearTimer(restartTimer);
        restartTimer = setTimeout(function () {
          restartTimer = null;
          if (rapidEndCount >= 3) {
            forceResetAndRestart('rapid-end');
          } else {
            startRecognition();
          }
        }, delay);
      }
    };

    return rec;
  }

  function ensureMicAndStart(isAutoStart) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      startRecognition();
      return;
    }
    ensureRawTrack()
      .then(function () {
        if (!userStopped) startRecognition();
      })
      .catch(function (err) {
        var name = err && err.name ? String(err.name) : 'error';
        if (isAutoStart && name !== 'NotAllowedError' && name !== 'PermissionDeniedError') {
          sendDiag('track-fallback', { reason: 'open-error', detail: name });
          if (!userStopped) startRecognition();
          return;
        }
        userStopped = true;
        recognizing = false;
        setDot(micDot, 'warn');
        if (interimEl) {
          interimEl.textContent = 'マイク許可が拒否されたか取得できません (' + name + ')。Chrome のサイト設定でマイクを許可してください。';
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
            ensureMicAndStart(true);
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
          ensureMicAndStart(true);
        });
    } else {
      ensureMicAndStart(true);
    }
  }

  function startRecognition() {
    if (userStopped || recognizing) return;
    try {
      if (!recognition) recognition = buildRecognition();
      startingSince = Date.now();
      stoppedSince = 0;
      deadlockTimer = clearTimer(deadlockTimer);
      deadlockTimer = setTimeout(function () {
        deadlockTimer = null;
        if (!userStopped && !recognizing) {
          forceResetAndRestart('deadlock');
        }
      }, WATCHDOG_STUCK_STARTING_MS);
      startWithTrack(recognition);
    } catch (_) {
      startingSince = 0;
      deadlockTimer = clearTimer(deadlockTimer);
      forceResetAndRestart('start-error');
    }
  }

  function stopRecognition(byUser) {
    if (byUser) userStopped = true;
    clearAllRecognitionTimers();
    resetTimer = clearTimer(resetTimer);
    startingSince = 0;
    speechPendingSince = 0;
    if (recognition) {
      try {
        recognition.stop();
      } catch (_) {}
    }
    if (byUser) closeRawTrack();
    recognizing = false;
    stoppedSince = Date.now();
    setDot(micDot, '');
    if (byUser && interimEl) interimEl.textContent = '停止中（START で再開）';
    sendStatus('');
  }

  function forceResetAndRestart(reason) {
    clearAllRecognitionTimers();
    resetTimer = clearTimer(resetTimer);
    if (recognition) {
      try { recognition.onaudiostart = null; } catch (_) {}
      try { recognition.onstart = null; } catch (_) {}
      try { recognition.onsoundstart = null; } catch (_) {}
      try { recognition.onsoundend = null; } catch (_) {}
      try { recognition.onspeechstart = null; } catch (_) {}
      try { recognition.onend = null; } catch (_) {}
      try { recognition.onerror = null; } catch (_) {}
      try { recognition.onresult = null; } catch (_) {}
      try { recognition.abort(); } catch (_) {}
      recognition = null;
    }
    if (reason && reason !== 'manual' && reason !== 'silence-refresh') {
      recoveryCount += 1;
      sendDiag('recovered', {
        reason: reason,
        count: recoveryCount,
        idleMs: lastEventAt ? Date.now() - lastEventAt : 0,
        rawTrack: activeStartUsedTrack
      });
    }
    recognizing = false;
    startingSince = 0;
    speechPendingSince = 0;
    stoppedSince = Date.now();
    lastEndedAt = stoppedSince;
    setDot(micDot, '');
    resetTimer = setTimeout(function () {
      resetTimer = null;
      if (userStopped) return;
      ensureMicAndStart(true);
    }, FORCE_RESET_DELAY_MS);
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
          ensureMicAndStart(true);
        } else if (msg.type === 'stop') {
          stopRecognition(true);
        } else if (msg.type === 'restart') {
          userStopped = false;
          consecutiveErrors = 0;
          rapidEndCount = 0;
          forceResetAndRestart('manual');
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
      ensureMicAndStart(false);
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
    closeRawTrack();
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.close(); } catch (_) {}
    }
  });

  // イベント駆動ウォッチドッグ（jimakuChan v2 方式：定期45秒リセットを撤廃）
  setInterval(function () {
    if (userStopped || !ws || ws.readyState !== WebSocket.OPEN) {
      stoppedSince = 0;
      return;
    }
    var now = Date.now();
    if (startingSince && now - startingSince > WATCHDOG_STUCK_STARTING_MS) {
      handleTrackStall();
      forceResetAndRestart('stuck-starting');
      return;
    }
    if (recognizing) {
      stoppedSince = 0;
      if (speechPendingSince && now - speechPendingSince > SPEECH_STALL_MS) {
        speechPendingSince = 0;
        handleTrackStall();
        forceResetAndRestart('speech-stall');
        return;
      }
      if (lastEventAt && now - lastEventAt > WATCHDOG_NO_EVENTS_MS) {
        lastEventAt = now;
        forceResetAndRestart('no-events');
        return;
      }
      if (SILENCE_REFRESH_MS > 0 && !speechPendingSince && lastResultAt && now - lastResultAt > SILENCE_REFRESH_MS) {
        lastResultAt = now;
        forceResetAndRestart('silence-refresh');
      }
      return;
    }
    if (!stoppedSince) {
      stoppedSince = now;
      return;
    }
    if (now - stoppedSince > WATCHDOG_ALL_STOPPED_MS) {
      stoppedSince = 0;
      handleTrackStall();
      forceResetAndRestart('all-stopped');
    }
  }, 3000);

  connectWs();
})();
