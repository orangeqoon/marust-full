'use strict';
// OBS 再接続が止まったままにならないことの試験（2026-10-18 の不具合）。
// 止まる connect、止まる onConnected、止まっている最中の reconnect。
const assert = require('assert');
const { createObsConnection } = require('../host/core/engine/obs-connection');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const core = { SERVICES_DIR: '' };
const getStored = async () => ({ host: 'h', port: 4455, password: 'secret-pass-XYZ' });

async function main() {
  // 1. connect が決着しない: 期限で失敗扱い → 切って再試行の予約。次の試みで復帰する
  {
    const calls = [];
    const logs = [];
    let hang = true;
    class Hang {
      on() {}
      async connect() { calls.push('connect'); if (hang) await new Promise(() => {}); }
      async disconnect() { calls.push('disconnect'); }
    }
    let fire = null;
    const conn = createObsConnection({
      core, getStored, client: new Hang(), connectTimeoutMs: 30,
      logger(l, m) { logs.push(String(m)); },
      setTimeoutFn(fn) { fire = fn; return { unref() {} }; }
    });
    const st = await conn.start();
    assert.strictEqual(st.connected, false);
    assert.ok(calls.includes('disconnect'), '期限切れで切る');
    assert.ok(fire, '再試行が予約される');
    assert.ok(!logs.join('\n').includes('secret-pass-XYZ'));
    hang = false;
    fire();
    await wait(20);
    assert.strictEqual(conn.getStatus().connected, true, '次の試みでつながる');
    conn.stop();
  }

  // 2. onConnected が決着しない: 期限で抜け、接続の状態機械は止まらない
  {
    let timers = 0;
    class Ok { on() {} async connect() {} async disconnect() {} }
    const conn = createObsConnection({
      core, getStored, client: new Ok(), syncTimeoutMs: 30, logger() {},
      setTimeoutFn(fn) { timers += 1; return { unref() {} }; },
      onConnected: () => new Promise(() => {})
    });
    const t0 = Date.now();
    await conn.start();
    assert.ok(Date.now() - t0 < 1000, 'start が戻る');
    assert.strictEqual(conn.getStatus().connected, true, '同期が時間切れでも接続中のまま');
    assert.strictEqual(conn.getStatus().detail, '接続中');
    assert.strictEqual(timers, 0, '再接続は予約されない');
    // inflight が残っていない: 切って reconnect しても再びつながる
    await conn.reconnect();
    conn.stop();
  }

  // 3. connect が止まっている最中の reconnect: 待たずに新しい設定でつなぐ
  {
    const dials = [];
    class First {
      on() {}
      async connect(url) {
        dials.push(url);
        if (dials.length === 1) await new Promise(() => {});
      }
      async disconnect() {}
    }
    let current = { host: 'old', port: 1, password: 'a' };
    const conn = createObsConnection({
      core, client: new First(), connectTimeoutMs: 60000, logger() {},
      getStored: async () => current
    });
    conn.start();
    await wait(20);
    current = { host: 'new', port: 2, password: 'b' };
    const st = await Promise.race([conn.reconnect(), wait(1000).then(() => 'stuck')]);
    assert.notStrictEqual(st, 'stuck', 'reconnect が古い試みを待ち続けない');
    assert.deepStrictEqual(dials, ['ws://old:1', 'ws://new:2']);
    assert.strictEqual(conn.getStatus().connected, true);
    conn.stop();
  }

  console.log('ok obs-connection-stall');
}

main().catch((err) => { console.error(err); process.exit(1); });
