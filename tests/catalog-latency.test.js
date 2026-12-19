import assert from 'node:assert/strict';
import test from 'node:test';
import { UnifiedCatalog } from '../catalog.js';
import { FederatedGateway } from '../federated-gateway.js';
import { ListReads } from '../federated-list-read.js';

const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });
const payload = { args: { _request: {} } };
const empty = { ok: true, value: { items: [] } };

test('a blocked remote snapshot never delays local status or a local listing', { timeout: 2000 }, async () => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const client = { status: () => ({}), devices: async () => [{ deviceId: 'r', online: true }] };
  const service = new UnifiedCatalog({ get: () => client, workspaceRegistry: {
    list: () => [], get: () => ({ sessionIds: ['s'] }), archivedSessionIds: [],
  }, sessionController: { list: async () => ({ items: [{ sessionId: 's' }] }) } },
  { readRemote: async () => { entered.resolve(); return gate.promise; } });
  const snapshot = service.run('snapshot');
  try {
    await entered.promise;
    assert.equal((await service.run('status')).current.hostId, 'local');
    assert.equal((await service.run('sessions', { hostId: 'local', workspaceId: 'w' })).sessions.length, 1);
  } finally { gate.resolve({ sessions: [] }); await snapshot; }
});

test('one in-flight local scan per view and owner, without caching results or merging non-default requests', async () => {
  const peer = owner(), other = owner(), gate = Promise.withResolvers();
  let scans = 0;
  const gateway = new FederatedGateway({ hosts: async () => [], local: () => ({
    async call() { scans++; await gate.promise; return empty; },
  }) });
  const reads = Array.from({ length: 16 }, () => gateway.call('session/list', payload, peer.signal, peer));
  const extra = gateway.call('session/list', payload, other.signal, other);
  const custom = gateway.call('session/list', { args: { _request: { page: 2 } } }, peer.signal, peer);
  gate.resolve(); await Promise.all([...reads, extra, custom]);
  assert.equal(scans, 3);
  await gateway.call('session/list', payload, peer.signal, peer);
  assert.equal(scans, 4); assert.ok(gateway.localListMs >= 0);
});

test('individual cancellation leaves a shared scan alive; last cancellation releases it and permits a fresh scan', async () => {
  const reads = new ListReads(), a = new AbortController(), b = new AbortController();
  const old = Promise.withResolvers(), next = Promise.withResolvers();
  let active;
  const one = reads.read('x', a.signal, signal => { active = signal; return old.promise; });
  const two = reads.read('x', b.signal, () => assert.fail('duplicate scan'));
  a.abort(); await assert.rejects(one, { name: 'AbortError' }); assert.equal(active.aborted, false);
  b.abort(); await assert.rejects(two, { name: 'AbortError' }); assert.equal(active.aborted, true);
  const pending = reads.read('x', owner().signal, () => next.promise);
  old.reject(new Error('late stale scan')); await new Promise(resolve => setImmediate(resolve));
  const joined = reads.read('x', owner().signal, () => assert.fail('old cleanup invalidated new read'));
  next.resolve(42); assert.deepEqual(await Promise.all([pending, joined]), [42, 42]);
  await assert.rejects(reads.read('x', owner().signal, () => { throw new Error('temporary'); }), /temporary/);
  assert.equal(await reads.read('x', owner().signal, () => 43), 43);
});

test('remote timings omit content and preserve the last successful refresh on failure', async () => {
  let fail = false;
  const peer = owner();
  const gateway = new FederatedGateway({ channels: { retain: async () => ({ async call() {
    if (fail) throw new Error('private error');
    return { ok: true, value: { items: [{ sessionId: 'private-id', title: 'private title' }] } };
  } }) } });
  assert.equal(await gateway.refreshCatalog('r', payload, peer), true);
  const timing = gateway.catalogTimings.get('r');
  assert.ok(timing.lastSuccessAt > 0 && timing.connectMs >= 0 && timing.listRpcMs >= 0 && timing.applyMs >= 0);
  fail = true;
  assert.equal(await gateway.refreshCatalog('r', payload, peer), false);
  assert.equal(gateway.catalogTimings.get('r').lastSuccessAt, timing.lastSuccessAt);
  assert.doesNotMatch(JSON.stringify([timing, gateway.catalogTimings.get('r')]), /private/);
});
