'use strict';

// K6 C3: 暗号文の置き場を核から割った。置き場に渡る値は暗号文だけ・形式は変わらない・応答しない置き場でも壊れない。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createSecretProvider } = require('../host/core/vault');
const { createFakeBackend } = require('../host/core/vault-backends/fake');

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

const SECRET = 'K6-plain-SHOULD-NOT-LEAK-Zq81-marker';
const real = createCore();

function tempCore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-k6-'));
  return { dir: dir, core: { STATE_DIR: dir, atomicWriteJsonSync: real.atomicWriteJsonSync } };
}

function rimraf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function open(bag, extra) {
  return createSecretProvider(Object.assign({
    core: bag.core,
    backend: createFakeBackend(),
    allowFake: true,
    logger() {}
  }, extra || {}));
}

// 受け取った全引数と返した行を記録するメモリの置き場
function recordingStore(initial) {
  const rows = new Map((initial || []).map((r) => [r.name, r]));
  const seen = [];
  return {
    seen: seen,
    rows: rows,
    id: 'memory',
    list() { seen.push(['list']); return { ok: true, rows: Array.from(rows.values()) }; },
    put(row) { seen.push(['put', row]); rows.set(row.name, row); return { ok: true }; },
    delete(name) { seen.push(['delete', name]); rows.delete(name); return { ok: true }; }
  };
}

function never() {
  return new Promise(() => {});
}

async function main() {
  await test('(a) 置き場に渡る全引数に、平文・平文の base64・16 進が一度も現れない', async () => {
    const bag = tempCore();
    try {
      const store = recordingStore();
      const vault = open(bag, { store: store });
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: true });
      assert.deepStrictEqual(await vault.set('cookies.niconico-main', SECRET + '-2', 'local-window'), { ok: true });
      assert.deepStrictEqual(await vault.remove('cookies.niconico-main', 'local-window'), { ok: true });
      const text = JSON.stringify(store.seen);
      assert.ok(text.includes('google.oauth'), '記録が空');
      const utf8 = Buffer.from(SECRET, 'utf8');
      const needles = [SECRET, utf8.toString('hex')];
      for (let shift = 0; shift < 3; shift += 1) needles.push(Buffer.concat([Buffer.alloc(shift), utf8]).toString('base64').slice(4, 24));
      for (const needle of needles) assert.ok(!text.includes(needle), '漏れ: ' + needle.slice(0, 8));
      // 渡る欄は 5 つだけ（値の欄は無い）
      for (const call of store.seen) {
        if (call[0] === 'put') assert.deepStrictEqual(Object.keys(call[1]).sort(), ['backend', 'ciphertext', 'name', 'size', 'updatedAt']);
      }
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(b-lite) 別の置き場（メモリ）でも set したものが読める・書き込みは行ごと', async () => {
    const bag = tempCore();
    try {
      const store = recordingStore();
      const vault = open(bag, { store: store });
      await vault.set('google.oauth', SECRET, 'local-window');
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('google.oauth'), { ok: true, value: SECRET });
      assert.deepStrictEqual(store.seen.map((c) => c[0]), ['list', 'put']);
      assert.strictEqual(fs.existsSync(path.join(bag.dir, 'services', 'marust-vault.json')), false, '既定のファイルを触らない');
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(c) 置き場が value の欄つきの行を返したら全体を拒む（store-bad-row）', async () => {
    const bag = tempCore();
    try {
      const good = open(bag, { store: recordingStore() });
      await good.set('google.oauth', SECRET, 'local-window');
      const rows = [
        { name: 'google.oauth', ciphertext: 'QUJD', backend: 'fake', updatedAt: '', size: 3 },
        { name: 'cookies.x', ciphertext: 'QUJD', backend: 'fake', updatedAt: '', size: 3, value: 'plain' }
      ];
      const vault = open(bag, { store: recordingStore(rows) });
      const body = await vault.health();
      assert.strictEqual(body.usable, false);
      assert.strictEqual(body.reason, 'store-bad-row');
      assert.strictEqual(body.total, 0);
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('google.oauth'), { ok: false, error: 'unavailable' });
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(c2) 形の悪い行は数えて捨てる（ほかの行は読める）', async () => {
    const bag = tempCore();
    try {
      const seed = recordingStore();
      const a = open(bag, { store: seed });
      await a.set('google.oauth', SECRET, 'local-window');
      const rows = Array.from(seed.rows.values()).concat([{ name: 'BAD NAME', ciphertext: 'QUJD', backend: 'fake', updatedAt: '', size: 3 }, 42, null]);
      const odd = recordingStore();
      odd.list = () => ({ ok: true, rows: rows });
      const vault = open(bag, { store: odd });
      assert.strictEqual((await vault.health()).total, 1);
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('google.oauth'), { ok: true, value: SECRET });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(d) 起動で list が返らない置き場は store-timeout（usable:false）', async () => {
    const bag = tempCore();
    try {
      const store = { list: never, put: never, delete: never };
      const vault = open(bag, { store: store, storeTimeoutMs: 30 });
      const body = await vault.health();
      assert.strictEqual(body.usable, false);
      assert.strictEqual(body.reason, 'store-timeout');
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(d) put が返らない置き場: unavailable・控えを前の値に戻す・埋め合わせも返らなければ store-dirty', async () => {
    const bag = tempCore();
    try {
      const base = recordingStore();
      let hang = false;
      const store = {
        list: () => base.list(),
        put: (row) => (hang ? never() : base.put(row)),
        delete: (name) => (hang ? never() : base.delete(name))
      };
      const vault = open(bag, { store: store, storeTimeoutMs: 30 });
      const reader = vault.coreReader('t', () => true);
      assert.deepStrictEqual(await vault.set('google.oauth', 'first-value-0001', 'local-window'), { ok: true });
      hang = true;
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' });
      assert.deepStrictEqual(await reader.get('google.oauth'), { ok: true, value: 'first-value-0001' }, '前の値に戻っている');
      const body = await vault.health();
      assert.strictEqual(body.reason, 'store-dirty');
      assert.strictEqual(body.usable, true, '読みは控えから答える');
      hang = false;
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' }, '起動し直すまで書き込みは止まる');
      assert.deepStrictEqual(await vault.remove('google.oauth', 'local-window'), { ok: false, error: 'unavailable' });
      assert.deepStrictEqual(await reader.get('google.oauth'), { ok: true, value: 'first-value-0001' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(d) put だけ失敗して埋め合わせは通るなら store-dirty にならない', async () => {
    const bag = tempCore();
    try {
      const base = recordingStore();
      let calls = 0;
      const store = {
        list: () => base.list(),
        put: (row) => { calls += 1; return calls === 2 ? { ok: false, error: 'unavailable' } : base.put(row); },
        delete: (name) => base.delete(name)
      };
      const vault = open(bag, { store: store, storeTimeoutMs: 30 });
      assert.deepStrictEqual(await vault.set('google.oauth', 'first-value-0001', 'local-window'), { ok: true });
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' });
      assert.strictEqual((await vault.health()).reason, '');
      assert.strictEqual(calls, 2, 'ok:false なら埋め合わせは送らない');
      assert.strictEqual(base.rows.size, 1);
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('google.oauth'), { ok: true, value: 'first-value-0001' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(f) K5 までの形のファイル（test/fixtures/vault-k5-format.json）が同じ件数・同じ値で読め、形式を変えて書き戻さない', async () => {
    const bag = tempCore();
    try {
      const file = path.join(bag.dir, 'services', 'marust-vault.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'vault-k5-format.json'), 'utf8');
      fs.writeFileSync(file, fixture);
      const vault = open(bag);
      const reader = vault.coreReader('t', () => true);
      assert.strictEqual((await vault.health()).total, 2);
      assert.deepStrictEqual(await reader.get('google.oauth'), { ok: true, value: 'fixture-google-value-0001' });
      assert.deepStrictEqual(await reader.get('cookies.niconico-main'), { ok: true, value: 'fixture-cookie-value-0002' });
      assert.strictEqual(fs.readFileSync(file, 'utf8'), fixture, '読むだけでファイルは変わらない');
      assert.deepStrictEqual(await vault.set('extra.name', 'another-value-0003', 'local-window'), { ok: true });
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(disk.schemaVersion, 1);
      assert.deepStrictEqual(disk.entries.map((r) => r.name), ['cookies.niconico-main', 'extra.name', 'google.oauth']);
      assert.deepStrictEqual(Object.keys(disk.entries[0]).sort(), ['backend', 'ciphertext', 'name', 'size', 'updatedAt']);
      assert.deepStrictEqual(disk.entries.filter((r) => r.name !== 'extra.name'), JSON.parse(fixture).entries, '前の行はそのまま');
    } finally {
      rimraf(bag.dir);
    }
  });

  const SEL = (bag) => path.join(bag.dir, 'services', 'marust-vault-store.json');
  const VAULT_FILE = (bag) => path.join(bag.dir, 'services', 'marust-vault.json');
  function select(bag, store) {
    fs.mkdirSync(path.join(bag.dir, 'services'), { recursive: true });
    fs.writeFileSync(SEL(bag), JSON.stringify({ schemaVersion: 1, store: store }));
  }

  await test('(b) 選んだ置き場（プラグイン）に差し替えても、同じように set・get できる。ファイルは触らない', async () => {
    const bag = tempCore();
    try {
      select(bag, 'vault-mem');
      const mem = recordingStore();
      const vault = open(bag);
      vault.attachStore(() => ({ id: 'vault-mem', port: mem }));
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: true });
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('google.oauth'), { ok: true, value: SECRET });
      const body = await vault.health();
      assert.strictEqual(body.store, 'vault-mem');
      assert.strictEqual(body.reason, '');
      assert.strictEqual(fs.existsSync(VAULT_FILE(bag)), false);
      // 起動し直しても（同じ置き場が見つかれば）読める
      const again = open(bag);
      again.attachStore(() => ({ id: 'vault-mem', port: mem }));
      assert.deepStrictEqual(await again.coreReader('t', () => true).get('google.oauth'), { ok: true, value: SECRET });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('(j) 選んだ置き場が見つからない間は store-missing。ファイルへの書き込みは 0 回。口が現れたら使える', async () => {
    const bag = tempCore();
    try {
      select(bag, 'vault-mem');
      const vault = open(bag);
      let port = null;
      vault.attachStore(() => port);
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' });
      const body = await vault.health();
      assert.deepStrictEqual([body.usable, body.reason], [false, 'store-missing']);
      assert.strictEqual(fs.existsSync(VAULT_FILE(bag)), false, 'ファイルには戻らない');
      // 別の id の置き場は選んだ置き場ではない
      port = { id: 'someone-else', port: recordingStore() };
      assert.strictEqual((await vault.health()).reason, 'store-missing');
      port = { id: 'vault-mem', port: recordingStore() };
      assert.strictEqual((await vault.health()).reason, '', '口が現れた直後の health は古い答えを返さない');
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: true });
      assert.strictEqual((await vault.health()).reason, '');
      assert.strictEqual(fs.existsSync(VAULT_FILE(bag)), false);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('選択ファイルが壊れていると、どの置き場も使わない（store-missing・ファイルに書かない）', async () => {
    const bag = tempCore();
    try {
      fs.mkdirSync(path.join(bag.dir, 'services'), { recursive: true });
      fs.writeFileSync(SEL(bag), '{broken');
      const vault = open(bag);
      assert.strictEqual((await vault.health()).reason, 'store-missing');
      assert.deepStrictEqual(await vault.set('google.oauth', SECRET, 'local-window'), { ok: false, error: 'unavailable' });
      assert.strictEqual(fs.existsSync(VAULT_FILE(bag)), false);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('migrateStore: ファイル → 別の置き場。全部一致してから選択を書き換え、古い側は残す。答えは件数だけ', async () => {
    const bag = tempCore();
    try {
      const vault = open(bag);
      await vault.set('google.oauth', SECRET, 'local-window');
      await vault.set('twitch.oauth', SECRET + '-2', 'local-window');
      const fileBefore = fs.readFileSync(VAULT_FILE(bag), 'utf8');
      const mem = recordingStore();
      vault.attachStore(() => ({ id: 'vault-mem', port: mem }));
      const done = await vault.migrateStore('vault-mem');
      assert.deepStrictEqual(done, { ok: true, moved: 2, unreadable: 0 });
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(SEL(bag), 'utf8')), { schemaVersion: 1, store: 'vault-mem' });
      assert.strictEqual(fs.readFileSync(VAULT_FILE(bag), 'utf8'), fileBefore, '古い側は消さない');
      assert.strictEqual((await vault.health()).store, 'vault-mem');
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('twitch.oauth'), { ok: true, value: SECRET + '-2' });
      await vault.set('new.name', 'after-move-value-01', 'local-window');
      assert.ok(mem.rows.has('new.name'));
      assert.strictEqual(fs.readFileSync(VAULT_FILE(bag), 'utf8'), fileBefore, '移したあとはファイルに書かない');
      assert.ok(!JSON.stringify(mem.seen).includes(SECRET));
      assert.deepStrictEqual(await vault.migrateStore('vault-mem'), { ok: false, error: 'same-store' });
      assert.deepStrictEqual(await vault.migrateStore('Bad Id'), { ok: false, error: 'bad-store' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('migrateStore: 途中で失敗したら新しい側の行を消し、古い側と選択は残す', async () => {
    const bag = tempCore();
    try {
      const vault = open(bag);
      await vault.set('a.one', 'value-one-0001', 'local-window');
      await vault.set('b.two', 'value-two-0002', 'local-window');
      await vault.set('c.three', 'value-three-0003', 'local-window');
      const mem = recordingStore();
      let puts = 0;
      const flaky = {
        list: () => mem.list(),
        put: (row) => { puts += 1; return puts === 2 ? { ok: false, error: 'unavailable' } : mem.put(row); },
        delete: (name) => mem.delete(name)
      };
      vault.attachStore(() => ({ id: 'vault-mem', port: flaky }));
      assert.deepStrictEqual(await vault.migrateStore('vault-mem'), { ok: false, error: 'unavailable' });
      assert.strictEqual(mem.rows.size, 0, '入れた行は消した');
      assert.strictEqual(fs.existsSync(SEL(bag)), false, '選択は書き換えない');
      assert.strictEqual((await vault.health()).store, 'file');
      assert.deepStrictEqual(await vault.coreReader('t', () => true).get('b.two'), { ok: true, value: 'value-two-0002' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('migrateStore: 新しい側が空でないとき・口が無いときは何もしない。backend の違う行は暗号文のまま移り、件数だけ答える', async () => {
    const bag = tempCore();
    try {
      const vault = open(bag);
      await vault.set('a.one', 'value-one-0001', 'local-window');
      const full = recordingStore([{ name: 'x.old', ciphertext: 'QUJD', backend: 'fake', updatedAt: '', size: 3 }]);
      vault.attachStore(() => ({ id: 'vault-mem', port: full }));
      assert.deepStrictEqual(await vault.migrateStore('vault-mem'), { ok: false, error: 'target-not-empty' });
      assert.deepStrictEqual(await vault.migrateStore('vault-none'), { ok: false, error: 'store-missing' });
      assert.strictEqual(fs.existsSync(SEL(bag)), false);
      // 古い暗号化手段の行（backend が違う）
      const seed = recordingStore();
      const old = open(bag, { store: seed });
      await old.set('b.old', 'value-old-0002', 'local-window');
      const row = Array.from(seed.rows.values())[0];
      row.backend = 'powershell-dpapi';
      const second = tempCore();
      try {
        const other = open(second, { store: undefined });
        fs.mkdirSync(path.join(second.dir, 'services'), { recursive: true });
        fs.writeFileSync(path.join(second.dir, 'services', 'marust-vault.json'), JSON.stringify({ schemaVersion: 1, entries: [row] }));
        const v2 = open(second);
        const mem = recordingStore();
        v2.attachStore(() => ({ id: 'vault-mem', port: mem }));
        assert.deepStrictEqual(await v2.migrateStore('vault-mem'), { ok: true, moved: 1, unreadable: 1 });
        assert.strictEqual(mem.rows.get('b.old').ciphertext, row.ciphertext);
        assert.ok(other);
      } finally {
        rimraf(second.dir);
      }
    } finally {
      rimraf(bag.dir);
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
}).then(() => {
  if (failed) {
    console.error('[marust] k6 vault store tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] k6 vault store tests passed');
});
