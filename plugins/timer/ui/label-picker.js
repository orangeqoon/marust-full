'use strict';

(function () {
  const inputs = {
    title: document.getElementById('title'),
    category: document.getElementById('category')
  };
  const labels = { title: '題名', category: 'カテゴリ' };
  const favoriteKeys = { title: 'titles', category: 'categories' };
  const fields = {};
  const pending = new Map();
  const requestTimeout = 10000;
  let sequence = 0;
  let activeDropdown = null;
  let historyField = null;
  let historyGeneration = 0;
  let historyRequestId = null;
  let favoriteLoadGeneration = 0;
  let favoriteLoadId = null;
  let favoritesLoading = false;
  let favoritesLoaded = false;
  let favoritesFailed = false;

  function normalize(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function uniqueStrings(values) {
    const unique = [];
    (Array.isArray(values) ? values : []).forEach((value) => {
      const normalized = normalize(value);
      if (normalized && !unique.includes(normalized)) unique.push(normalized);
    });
    return unique;
  }

  function isSuccessful(result) {
    return !!result && typeof result === 'object' && !Array.isArray(result) && result.ok !== false;
  }

  function settle(id, result) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    window.clearTimeout(entry.timeout);
    entry.callback(result, id);
  }

  function request(type, method, params, callback) {
    const id = 'label-picker-' + (++sequence);
    const timeout = window.setTimeout(() => {
      settle(id, { ok: false, timeout: true });
    }, requestTimeout);
    pending.set(id, { timeout, callback });
    try {
      window.parent.postMessage({ type, id, method, params }, location.origin);
    } catch (error) {
      window.setTimeout(() => {
        settle(id, { ok: false, error: 'post' });
      }, 0);
    }
    return id;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== location.origin) return;
    const message = event.data;
    if (!message ||
        (message.type !== 'marust:result' && message.type !== 'marust:relay-result') ||
        typeof message.id !== 'string' ||
        !pending.has(message.id)) {
      return;
    }
    event.stopImmediatePropagation();
    settle(message.id, message.result);
  }, true);

  function setInlineStatus(state, text) {
    state.status.textContent = text;
  }

  function setMembership(values, value, adding) {
    const next = values.filter((entry) => entry !== value);
    if (adding) next.unshift(value);
    return next;
  }

  function applyPending(state) {
    let values = state.serverValues.slice();
    state.confirmedMutations.forEach((mutation, value) => {
      values = setMembership(values, value, mutation.adding);
    });
    state.pendingMutations.forEach((mutation) => {
      values = setMembership(values, mutation.value, mutation.adding);
    });
    state.values = uniqueStrings(values);
  }

  function updateStar(state) {
    const value = normalize(state.input.value);
    const selected = Boolean(value) && state.values.includes(value);
    const mutationPending = Boolean(value) && state.pendingMutations.has(value);
    state.star.textContent = selected ? '★' : '☆';
    state.star.disabled = mutationPending;
    state.star.setAttribute('aria-disabled', String(mutationPending));
    state.star.setAttribute('aria-pressed', String(selected));
    state.star.setAttribute('aria-label', selected
      ? labels[state.field] + 'のお気に入りを解除'
      : labels[state.field] + 'をお気に入りに保存');
    state.star.title = selected ? 'お気に入りを解除' : 'お気に入りに保存';
  }

  function appendMenuMessage(state, text, className) {
    const message = document.createElement('p');
    message.className = className || 'label-picker-menu-status';
    message.setAttribute('role', 'status');
    message.textContent = text;
    state.menu.appendChild(message);
  }

  function renderFavoriteMenu(state) {
    state.menu.replaceChildren();
    if (favoritesLoading) appendMenuMessage(state, '読み込み中…');
    if (favoritesFailed) {
      appendMenuMessage(state, '読み込めませんでした。開き直して再試行してください。');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'label-picker-retry';
      retry.textContent = '再試行';
      retry.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        loadFavorites();
      });
      state.menu.appendChild(retry);
    }
    if (!state.values.length && !favoritesLoading && !favoritesFailed) {
      appendMenuMessage(state, 'まだありません。');
    }
    state.values.forEach((value) => {
      const row = document.createElement('div');
      row.className = 'label-picker-favorite-row';
      const choose = document.createElement('button');
      choose.type = 'button';
      choose.className = 'label-picker-favorite-value';
      choose.textContent = value;
      choose.setAttribute('role', 'menuitem');
      choose.addEventListener('click', () => selectValue(state, value));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'label-picker-favorite-remove';
      remove.textContent = '×';
      remove.title = 'お気に入りから削除';
      remove.setAttribute('aria-label', value + 'をお気に入りから削除');
      const mutationPending = state.pendingMutations.has(value);
      remove.disabled = mutationPending;
      remove.setAttribute('aria-disabled', String(mutationPending));
      remove.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        mutateFavorite(state, false, value);
      });
      row.appendChild(choose);
      row.appendChild(remove);
      state.menu.appendChild(row);
    });
  }

  function loadFavorites() {
    if (favoritesLoading) return;
    favoritesLoading = true;
    favoritesFailed = false;
    const generation = ++favoriteLoadGeneration;
    const mutationVersions = {};
    Object.keys(fields).forEach((field) => {
      mutationVersions[field] = fields[field].mutationVersion;
      if (fields[field].menuOpen) renderFavoriteMenu(fields[field]);
    });
    const id = request('marust:call', 'favorites.get', {}, (result, responseId) => {
      if (generation !== favoriteLoadGeneration || responseId !== favoriteLoadId) return;
      favoritesLoading = false;
      if (!isSuccessful(result)) {
        favoritesLoaded = false;
        favoritesFailed = true;
        Object.values(fields).forEach((state) => {
          if (state.menuOpen) renderFavoriteMenu(state);
        });
        return;
      }
      favoritesLoaded = true;
      favoritesFailed = false;
      Object.keys(fields).forEach((field) => {
        const state = fields[field];
        state.serverValues = uniqueStrings(result[favoriteKeys[field]]);
        state.confirmedMutations.forEach((mutation, value) => {
          if (mutation.version > mutationVersions[field]) {
            state.serverValues = setMembership(state.serverValues, value, mutation.adding);
          } else state.confirmedMutations.delete(value);
        });
        applyPending(state);
        updateStar(state);
        if (state.menuOpen) renderFavoriteMenu(state);
      });
    });
    favoriteLoadId = id;
  }

  function mutateFavorite(state, adding, value) {
    const normalized = normalize(value);
    if (!normalized) {
      setInlineStatus(state, '入力してからお気に入りを操作してください。');
      state.input.focus();
      return;
    }
    if (state.pendingMutations.has(normalized)) return;
    if (adding === state.values.includes(normalized)) return;
    const operation = {
      value: normalized,
      adding,
      version: ++state.mutationVersion,
      token: ++state.mutationSequence
    };
    state.pendingMutations.set(normalized, operation);
    applyPending(state);
    updateStar(state);
    if (state.menuOpen) renderFavoriteMenu(state);
    const method = adding ? 'favorites.add' : 'favorites.remove';
    const id = request('marust:relay', method, { kind: state.field, value: normalized }, (result) => {
      const current = state.pendingMutations.get(normalized);
      if (!current || current.token !== operation.token) return;
      state.pendingMutations.delete(normalized);
      if (!isSuccessful(result)) {
        const membership = state.serverValues.includes(normalized);
        state.confirmedMutations.set(normalized, {
          adding: membership,
          version: operation.version
        });
        applyPending(state);
        updateStar(state);
        if (state.menuOpen) renderFavoriteMenu(state);
        if (normalize(state.input.value) === normalized) {
          setInlineStatus(state, '保存できませんでした。');
        }
        return;
      }
      state.serverValues = setMembership(state.serverValues, normalized, adding);
      state.confirmedMutations.set(normalized, {
        adding,
        version: operation.version
      });
      applyPending(state);
      updateStar(state);
      if (state.menuOpen) renderFavoriteMenu(state);
      if (normalize(state.input.value) === normalized) {
        setInlineStatus(state, adding ? 'お気に入りに保存しました。' : 'お気に入りを解除しました。');
      }
    });
    operation.requestId = id;
  }

  function closeDropdown(state) {
    const target = state || activeDropdown;
    if (!target) return;
    target.menuOpen = false;
    target.menu.hidden = true;
    target.menu.setAttribute('aria-hidden', 'true');
    target.toggle.setAttribute('aria-expanded', 'false');
    if (activeDropdown === target) activeDropdown = null;
  }

  function openDropdown(state) {
    if (activeDropdown && activeDropdown !== state) closeDropdown(activeDropdown);
    activeDropdown = state;
    state.menuOpen = true;
    state.menu.hidden = false;
    state.menu.setAttribute('aria-hidden', 'false');
    state.toggle.setAttribute('aria-expanded', 'true');
    renderFavoriteMenu(state);
    loadFavorites();
  }

  function selectValue(state, value) {
    closeDropdown(state);
    state.input.value = value;
    state.input.dispatchEvent(new Event('input', { bubbles: true }));
    state.input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function renderHistory(values, failed) {
    historyList.replaceChildren();
    const unique = uniqueStrings(values);
    if (!unique.length) {
      const message = document.createElement('p');
      message.textContent = failed
        ? '読み込めませんでした。開き直して再試行してください。'
        : 'まだありません。';
      historyList.appendChild(message);
    }
    unique.forEach((value) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'label-picker-history-value';
      button.textContent = value;
      button.addEventListener('click', () => {
        const field = historyField;
        if (!field || !fields[field]) return;
        selectValue(fields[field], value);
        closeHistory();
      });
      historyList.appendChild(button);
    });
  }

  function closeHistory() {
    ++historyGeneration;
    historyRequestId = null;
    historyField = null;
    if (historyDialog.open && typeof historyDialog.close === 'function') {
      historyDialog.close();
    } else {
      historyDialog.open = false;
      historyDialog.removeAttribute('open');
    }
  }

  function openHistory(field) {
    const state = fields[field];
    if (!state) return;
    closeDropdown();
    historyField = field;
    const generation = ++historyGeneration;
    historyStatus.textContent = '読み込み中…';
    historyList.replaceChildren();
    const loading = document.createElement('p');
    loading.textContent = '読み込み中…';
    historyList.appendChild(loading);
    if (!historyDialog.open) {
      if (typeof historyDialog.showModal === 'function') {
        historyDialog.showModal();
      } else {
        historyDialog.open = true;
        historyDialog.setAttribute('open', '');
      }
    }
    const id = request('marust:call', 'plugin.timer.historyList', { offset: 0, limit: 100 }, (result, responseId) => {
      if (generation !== historyGeneration || responseId !== historyRequestId) return;
      if (!isSuccessful(result)) {
        historyStatus.textContent = '履歴を読み込めませんでした。';
        renderHistory([], true);
        return;
      }
      historyStatus.textContent = '選ぶと入力欄に反映します。';
      const rows = Array.isArray(result.rows) ? result.rows : [];
      renderHistory(rows.map((row) => row && row[field]), false);
    });
    historyRequestId = id;
  }

  function handleMenuKeydown(state, event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDropdown(state);
      state.toggle.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    const items = Array.from(state.menu.querySelectorAll('button.label-picker-favorite-value'));
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement);
    let next = current < 0 ? 0 : current;
    if (event.key === 'ArrowDown') next = Math.min(items.length - 1, current + 1);
    if (event.key === 'ArrowUp') next = Math.max(0, current < 0 ? 0 : current - 1);
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = items.length - 1;
    items[next].focus();
  }

  const historyDialog = document.createElement('dialog');
  historyDialog.className = 'label-picker label-picker-history-dialog';
  historyDialog.setAttribute('aria-labelledby', 'label-picker-history-heading');
  const historyHeading = document.createElement('h3');
  historyHeading.id = 'label-picker-history-heading';
  historyDialog.appendChild(historyHeading);
  const historyStatus = document.createElement('p');
  historyStatus.className = 'label-picker-dialog-status';
  historyStatus.setAttribute('role', 'status');
  historyDialog.appendChild(historyStatus);
  const historyList = document.createElement('div');
  historyList.className = 'label-picker-list label-picker-history-list';
  historyDialog.appendChild(historyList);
  const historyClose = document.createElement('button');
  historyClose.type = 'button';
  historyClose.className = 'label-picker-dialog-close';
  historyClose.textContent = '閉じる';
  historyClose.addEventListener('click', (event) => {
    event.preventDefault();
    closeHistory();
  });
  historyDialog.appendChild(historyClose);
  historyDialog.addEventListener('click', (event) => {
    if (event.target === historyDialog) closeHistory();
  });
  historyDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeHistory();
  });
  historyDialog.addEventListener('close', () => {
    ++historyGeneration;
    historyRequestId = null;
    historyField = null;
  });
  document.body.appendChild(historyDialog);

  function setupField(field) {
    const input = inputs[field];
    if (!input || !input.parentNode) return;
    const state = {
      field,
      input,
      values: [],
      serverValues: [],
      pendingMutations: new Map(),
      confirmedMutations: new Map(),
      mutationVersion: 0,
      mutationSequence: 0,
      controls: null,
      star: null,
      toggle: null,
      history: null,
      menu: null,
      status: null,
      menuOpen: false
    };
    fields[field] = state;

    const controls = document.createElement('span');
    controls.className = 'label-picker-controls';
    state.controls = controls;

    const star = document.createElement('button');
    star.type = 'button';
    star.className = 'label-picker-star';
    star.textContent = '☆';
    star.setAttribute('aria-pressed', 'false');
    star.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const value = normalize(input.value);
      mutateFavorite(state, !state.values.includes(value), value);
    });
    state.star = star;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'label-picker-favorites-toggle';
    toggle.textContent = '▾';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', labels[field] + 'のお気に入りを開く');
    toggle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (state.menuOpen) closeDropdown(state);
      else openDropdown(state);
    });
    state.toggle = toggle;

    const history = document.createElement('button');
    history.type = 'button';
    history.className = 'label-picker-history';
    history.textContent = '履歴';
    history.setAttribute('aria-label', labels[field] + 'の履歴を開く');
    history.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openHistory(field);
    });
    state.history = history;

    const status = document.createElement('span');
    status.className = 'label-picker-inline-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    state.status = status;

    const menu = document.createElement('div');
    menu.id = 'label-picker-favorites-menu-' + field;
    menu.className = 'label-picker-favorites-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-hidden', 'true');
    menu.setAttribute('aria-label', labels[field] + 'のお気に入り');
    menu.addEventListener('keydown', (event) => handleMenuKeydown(state, event));
    state.menu = menu;
    toggle.setAttribute('aria-controls', menu.id);

    controls.appendChild(star);
    controls.appendChild(toggle);
    controls.appendChild(history);
    controls.appendChild(status);
    controls.appendChild(menu);
    input.parentNode.appendChild(controls);

    input.addEventListener('input', () => updateStar(state));
    input.addEventListener('change', () => updateStar(state));
    updateStar(state);
  }

  Object.keys(inputs).forEach(setupField);

  document.addEventListener('click', (event) => {
    if (activeDropdown && !activeDropdown.controls.contains(event.target)) {
      closeDropdown(activeDropdown);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (activeDropdown) {
      event.preventDefault();
      const state = activeDropdown;
      closeDropdown(state);
      state.toggle.focus();
    }
    if (historyDialog.open) {
      event.preventDefault();
      closeHistory();
    }
  });

  document.addEventListener('marust:panel-state-restored', () => { Object.values(fields).forEach(updateStar); });
  if (Object.keys(fields).length) loadFavorites();
}());
