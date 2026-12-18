'use strict';
const assert = require('assert');
const { createApi } = require('../host/layer1/api');
const { createClients } = require('../host/layer1/clients');
async function main() {
  const events = [];
  const api = createApi({ audit: { write() {} }, bus: { publish: (name, payload) => events.push({ name, payload }) } });
  let writes = 0;
  api.registerPluginAction('test', 'update', 'write', () => { writes++; return { ok: true }; });
  const result = await api.call('plugin.test.update', { hiddenValue: 'must-not-be-published' },
    { clientId: 'test-native', kind: 'native', permissions: ['read', 'write'], requiresApproval: true });
  assert.strictEqual(result.pending, true);
  assert.strictEqual(writes, 0);
  assert.deepStrictEqual(events, [{ name: 'approval.requested', payload: {} }]);
  let document = null, changes = 0;
  const clients = createClients({ core: { STATE_DIR: __dirname },
    fs: { existsSync: () => !!document, readFileSync: () => JSON.stringify(document) },
    writeJson: (_path, value) => { document = value; }, onChanged: () => { changes++; } });
  const issued = clients.issueNative({ name: 'test', permissions: ['read'] });
  assert.strictEqual(issued.ok, true); assert.strictEqual(changes, 1);
  clients.authenticate(issued.token); assert.strictEqual(changes, 1, 'authentication heartbeat must not create change storms');
  assert.strictEqual(clients.revoke(issued.client.id).ok, true); assert.strictEqual(changes, 2);
  console.log('refresh events: pending without write/empty payload/client change/no auth storm PASS');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
