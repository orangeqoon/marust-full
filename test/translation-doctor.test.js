'use strict';

const assert = require('assert');
const path = require('path');
const doctor = require('../cli/translation-doctor');

const ROOT = path.join(__dirname, '..');

function knownClient(overrides) {
  const rows = Object.assign({
    'hub.getState': {
      product: 'marust', mode: 'shadow', devMode: true,
      modeSummary: {live: 0, shadow: 1, legacy: 2, forced: false},
      destinations: {liveCount: 0}, engineStatus: {connected: true},
      plugins: [
        {id: 'chat-kick-translator', name: 'チャット翻訳', source: 'set', version: '0.3.0', kind: 'integration', status: 'running', mode: 'shadow', audience: 'author', stability: 'experimental', tier: 'standard', visible: true, panels: [{name: 'status', title: 'チャット翻訳', file: 'ui/panel.html', menu: {key: 'translation'}}], ui: {menu: [{key: 'translation', title: 'チャット翻訳'}]}, secret: 'must-not-appear'},
        {id: 'chat-inlet', status: 'running', mode: 'live', source: 'set'}
      ]
    },
    'ui.getSettings': {ok: true, uiLevel: 'standard', uiLevelSet: true, showExperimental: true, distribution: 'full'},
    'modes.list': {ok: true, plugins: [{id: 'chat-kick-translator', name: 'チャット翻訳', mode: 'shadow', source: 'setting', stability: 'experimental', visible: true, requiresMet: true}]},
    'plugin.status': {ok: true, id: 'chat-kick-translator', source: 'set', status: 'running', mode: 'shadow', reason: 'ghp_example123'},
    'plugin.chat-kick-translator.getStatus': {ok: true, state: 'ready', running: true, seen: 3, translated: 2, posted: 0, failed: 1, lastError: 'ghp_example123', sites: {kick: {seen: 1, translated: 1}, youtube: {seen: 2, translated: 1}, twitch: {seen: 0}}, config: {token: 'private-token'}, messages: [{text: 'private comment'}]}
  }, overrides || {});
  return {call: async (method) => rows[method]};
}

async function main() {
  const known = await doctor.run({
    repoRoot: ROOT,
    client: knownClient(),
    bridgeProbe: async () => ({connection: {state: 'connected', paired: true, receivedCount: 3, publishAcceptedCount: 0, publishRejectedCount: 1, publishDuplicateCount: 2, publishUnknownCount: 0, lastReceivedAt: '2026-11-10T00:00:00.000Z'}})
  });
  assert.strictEqual(known.runtime.translator.registered, true);
  assert.strictEqual(known.runtime.translator.version, '0.3.0');
  assert.strictEqual(known.catalog.hub.pluginCount, 2);
  assert.strictEqual(known.catalog.hub.translator.panels[0].name, 'status');
  assert.strictEqual(known.gates.translator.observedVisible, true);
  assert.deepStrictEqual(known.action.status.sites.kick, {seen: 1, translated: 1});
  assert.strictEqual(known.bridge.connection.receivedCount, 3);
  assert.strictEqual(known.bridge.connection.lastReceivedAt, '2026-11-10T00:00:00.000Z');
  assert.ok(!JSON.stringify(known).includes('private-token'));
  assert.ok(!JSON.stringify(known).includes('private comment'));
  assert.ok(!JSON.stringify(known).includes('ghp_example123'));

  const unavailable = await doctor.run({
    repoRoot: ROOT,
    client: {call: async () => { const error = new Error('down'); error.code = 'down'; throw error; }},
    bridgeProbe: async () => { const error = new Error('down'); error.code = 'down'; throw error; }
  });
  assert.strictEqual(unavailable.stages.find((row) => row.id === 'runtime').state, 'unavailable');
  assert.strictEqual(unavailable.runtime.translator.registered, null);
  assert.strictEqual(unavailable.catalog.hub.pluginCount, null);
  assert.ok(unavailable.nextActions.some((row) => row.key === 'start-marust'));
  assert.ok(unavailable.nextActions.some((row) => row.key === 'check-onecomme'));

  const forbidden = await doctor.run({
    repoRoot: ROOT,
    client: knownClient({'plugin.status': {ok: false, error: 'forbidden'}}),
    bridgeProbe: async () => ({connection: {state: 'unpaired', paired: false}})
  });
  assert.strictEqual(forbidden.runtime.translator.registered, null);
  assert.strictEqual(forbidden.stages.find((row) => row.id === 'translator-registration').state, 'forbidden');
  assert.notStrictEqual(forbidden.stages.find((row) => row.id === 'translator-registration').state, 'known');
  assert.ok(forbidden.nextActions.some((row) => row.key === 'translator-permission'));
  assert.ok(forbidden.nextActions.some((row) => row.key === 'bridge-pair'));

  const malformed = await doctor.run({
    repoRoot: ROOT,
    client: {call: async (method) => method === 'hub.getState' ? {} : knownClient().call(method)},
    bridgeProbe: async () => ({connection: {state: 'ghp_bridge_secret', paired: true, lastReceivedAt: 'ghp_bridge_secret'}})
  });
  assert.strictEqual(malformed.stages.find((row) => row.id === 'runtime').state, 'unavailable');
  assert.strictEqual(malformed.bridge.state, 'unknown');
  assert.strictEqual(malformed.bridge.connection.state, 'unknown');
  assert.strictEqual(malformed.bridge.connection.lastReceivedAt, undefined);
  assert.ok(!JSON.stringify(malformed).includes('ghp_bridge_secret'));
  assert.ok(malformed.nextActions.some((row) => row.key === 'bridge-unknown'));

  const malformedArray = await doctor.run({
    repoRoot: ROOT,
    client: {call: async (method) => method === 'hub.getState' ? [] : knownClient().call(method)},
    bridgeProbe: async () => ({connection: {state: 'connected', paired: true}})
  });
  assert.strictEqual(malformedArray.stages.find((row) => row.id === 'runtime').state, 'unavailable');
  assert.strictEqual(malformedArray.catalog.hub.pluginCount, null);

  assert.deepStrictEqual(doctor.parseArgs(['--json', '--port', '19001', '--onecomme-port=11181', '--timeout=1000']), {json: true, port: 19001, onecommePort: 11181, timeoutMs: 1000});
  assert.strictEqual(doctor.parseArgs(['--port', '0']).error, 'bad-value');
  const disabled=await doctor.run({repoRoot:ROOT,client:knownClient({'plugin.status':{ok:true,id:doctor.ID,source:'set',status:'running',mode:'legacy'}}),bridgeProbe:async()=>({connection:{state:'connected',paired:true}})});
  assert.ok(disabled.nextActions.some(row=>row.key==='enable-translation'));
  assert.ok(!disabled.nextActions.some(row=>row.key==='continue'));
  const http=require('node:http');
  const slow=http.createServer((_req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});res.write('{');
    const tick=setInterval(()=>res.write(' '),25);res.on('close',()=>clearInterval(tick));
  });
  await new Promise(resolve=>slow.listen(0,'127.0.0.1',resolve));
  try {
    const started=Date.now();
    const limited=await doctor.probeBridge({port:slow.address().port,timeoutMs:250});
    assert.equal(limited.reason,'timeout');assert.ok(Date.now()-started<1500,'dripping body must not extend the absolute deadline');
  } finally {await new Promise(resolve=>slow.close(resolve));}
  console.log('translation doctor tests passed (known/unavailable/forbidden)');
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
