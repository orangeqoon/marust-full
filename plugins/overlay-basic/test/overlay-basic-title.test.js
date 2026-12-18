'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createOverlayBasic } = require(path.join(__dirname, '..'));

let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function harness(options) {
  const opt = options || {};
  const overlays = [];
  let active = !!opt.active;
  let sessionTitle = typeof opt.sessionTitle === 'string' ? opt.sessionTitle : '';
  const ctx = {
    id: 'overlay-basic',
    sessions: {
      view() {
        if (!active) return { active: false, title: '', state: 'none', elapsedMs: 0 };
        return { active: true, title: sessionTitle, state: 'running', elapsedMs: 1 };
      }
    },
    destinations: {
      list() {
        return { ok: true, destinations: Array.isArray(opt.destinations) ? opt.destinations : [] };
      }
    },
    overlay: {
      publish(name, values) {
        overlays.push({ name: name, values: Object.assign({}, values) });
        return { ok: true, values: values };
      }
    }
  };
  const plugin = createOverlayBasic();
  plugin.load(ctx);
  return {
    ctx: ctx,
    plugin: plugin,
    overlays: overlays,
    setActive(next, title) {
      active = !!next;
      if (typeof title === 'string') sessionTitle = title;
    },
    lastTitle() {
      const rows = overlays.filter((row) => row.name === 'title');
      return rows.length ? rows[rows.length - 1].values.title : undefined;
    }
  };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));

  await test('manifest subscribes to metadata and menu min standard', async () => {
    assert.strictEqual(manifest.id, 'overlay-basic');
    assert.match(manifest.version, /^0\.\d+\.\d+$/);
    assert.ok(manifest.subscribes.indexOf('stream.metadata.changed') >= 0);
    assert.ok(manifest.subscribes.indexOf('session.*') >= 0);
    assert.strictEqual(manifest.panels[0].menu.min, 'standard');
    assert.strictEqual(manifest.panels[0].menu.title, 'ブラウザソース');
  });

  await test('stream.metadata.changed publishes title while session inactive', async () => {
    const h = harness({ active: false });
    assert.strictEqual(h.lastTitle(), '');
    h.plugin.onEvent('stream.metadata.changed', { title: '月報書く', category: '雑談' });
    assert.strictEqual(h.lastTitle(), '月報書く');
    h.plugin.destroy();
  });

  await test('keeps last title when session ends or stays inactive', async () => {
    const h = harness({ active: true, sessionTitle: '配信中の題名' });
    assert.strictEqual(h.lastTitle(), '配信中の題名');
    h.setActive(false);
    h.plugin.onEvent('session.ended', { title: '配信中の題名' });
    assert.strictEqual(h.lastTitle(), '配信中の題名');
    h.plugin.onEvent('session.retitled', { title: '無視されず残る前の題名' });
    // inactive: payload.title wins
    assert.strictEqual(h.lastTitle(), '無視されず残る前の題名');
    h.plugin.onEvent('stream.metadata.changed', { title: 'bulk 後の題名' });
    assert.strictEqual(h.lastTitle(), 'bulk 後の題名');
    // no payload, inactive -> keep last
    h.plugin.onEvent('session.paused', {});
    assert.strictEqual(h.lastTitle(), 'bulk 後の題名');
    h.plugin.destroy();
  });

  await test('active session title wins over stale metadata payload', async () => {
    const h = harness({ active: true, sessionTitle: 'セッション題名' });
    h.plugin.onEvent('stream.metadata.changed', { title: '古い metadata' });
    assert.strictEqual(h.lastTitle(), 'セッション題名');
    h.plugin.destroy();
  });

  await test('clips long titles to 200 chars', async () => {
    const h = harness({ active: false });
    const long = 'あ'.repeat(250);
    h.plugin.onEvent('stream.metadata.changed', { title: long });
    assert.strictEqual(h.lastTitle().length, 200);
    h.plugin.destroy();
  });


    await test('title.html is OBS-ready: transparent, cache, reconnect', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'overlay', 'title.html'), 'utf8');
    assert.ok(html.includes('background: transparent'), 'transparent background');
    assert.ok(html.includes('localStorage'), 'initial title from cache');
    assert.ok(html.includes('EventSource'), 'SSE');
    assert.ok(html.includes('onerror'), 'reconnect on error');
    assert.ok(html.includes('data.title'), 'reads title field');
    assert.ok(html.indexOf('#111318') === -1, 'no dark opaque page background');
  });

  await test('panel lists title overlay as 題名', async () => {
    const panel = fs.readFileSync(path.join(__dirname, '..', 'ui', 'panel.js'), 'utf8');
    assert.ok(panel.includes('function overlayCaption'), 'caption helper');
    assert.ok(panel.includes("return '題名'"), '題名 label');
    assert.ok(manifest.overlays.some((o) => o.name === 'title' && o.file === 'overlay/title.html'), 'title overlay declared');
  });

  if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
  }
  console.log('all ok');
}

main();
