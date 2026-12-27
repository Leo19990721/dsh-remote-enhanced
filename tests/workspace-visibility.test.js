import test from 'node:test';
import assert from 'node:assert/strict';
import { FederatedGateway } from '../federated-gateway.js';
import { StreamQueue } from '../federated-streams.js';
import { UnifiedCatalog } from '../catalog.js';

const step = () => new Promise(resolve => setImmediate(resolve));
const times = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' };
function frame(modern = false) {
  const w = { ...times, title: 'Desktop', path: '/D', sessionIds: ['a', 'b'], workspaceId: 'w' };
  const value = { items: [w], archivedSessionIds: ['b'], pinnedSessionIds: ['a'] };
  if (modern) {
    w.defaultEnvironmentId = 'default';
    value.environments = [{ ...times, environmentId: 'default', resources: [{ kind: 'dir', path: w.path }] }];
  }
  return { type: 'baseline', value };
}
function setup(t) {
  const peer = { principal: { kind: 'owner' }, signal: AbortSignal.timeout(3000) };
  const feeds = { local: new StreamQueue(), pc: new StreamQueue() };
  const calls = [];
  const source = id => ({ open: (_, __, signal) => feeds[id].iterate(signal), async call(endpoint) {
    calls.push([id, endpoint]);
    return { ok: true, value: { items: ['a','b'].map(sessionId => ({ sessionId, running: false })) } };
  } });
  const g = new FederatedGateway({ requireWorkspace: true, lifetime: peer.signal, local: () => source('local'),
    hosts: async () => [{ hostId: 'pc', name: 'Other', online: true }], channels: { retain: async () => source('pc') }, descriptor: () => ({}) });
  const start = () => {
    const stop = new AbortController(), signal = AbortSignal.any([stop.signal, peer.signal]);
    const it = g.open('workspace/follow', { args: {} }, signal, peer)[Symbol.asyncIterator]();
    const close = async () => { stop.abort(); await it.return(); };
    t.after(close);
    return { next: () => it.next().then(result => result.value), close };
  };
  return { ...feeds, peer, calls, g, start, list: async () => (await g.list({ args: { _request: {} } }, peer.signal, peer)).value.items };
}

test('directory and direct additions wait for the write, then replay once; same-view reconnect retains archive membership', async t => {
  const { g, start, local, pc, list, peer } = setup(t);
  const s = start(); local.push(frame(true)); await s.next();
  assert.equal((await list()).length, 2);
  const notification = g.events.notification('pc', { event: 'api-session/added', args: [{ sessionId: 'new' }] });
  assert.deepEqual([...g.events.deliver({ hostId: 'pc', notification }, peer.signal)], []);
  const sent = [];
  g.events.publishCatalog = (_, rows) => sent.push(rows);
  pc.push(frame()); const replace = await s.next();
  assert.equal(replace.value.items.length, 2); assert.equal(g.canList('pc'), false);
  const pending = s.next(); await step(); assert.equal(sent[0].length, 3);
  assert.equal((await list()).length, 4);
  await s.close(); await pending;
  const next = start(); local.push(frame(true)); const baseline = await next.next();
  assert.deepEqual(baseline.value, replace.value);
  pc.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } });
  assert.equal((await next.next()).value.items.length, 1);
  assert.equal(g.catalogs.has('pc'), false);
});

test('terminal workspace error during a blocked write cannot republish or replay the peer', async t => {
  const { g, start, local, pc, list, peer } = setup(t);
  const s = start(); local.push(frame(true)); await s.next(); await list();
  pc.push(frame()); await s.next();
  pc.push({ type: 'pinned', pinnedSessionIds: [] });
  pc.end(Object.assign(new Error('denied'), { code: 'gateway/forbidden', isDSHRemoteError: true }));
  await step();
  for (let i = 0; i < 2; i++) assert.equal((await s.next()).value.items.length, 1);
  assert.equal(g.canList('pc'), false); assert.equal((await list()).length, 2);
  assert.equal(g.streamStates.get('pc').get('workspace/follow').state, 'failed');
  assert.deepEqual([...g.events.deliver({ hostId: 'pc', summaries: [{ sessionId: 'stale' }] }, peer.signal)], []);
});

test('a withdrawn catalog stops mid-batch and an invalid peer cannot poison the local model', async t => {
  const { g, start, local, pc, peer } = setup(t);
  const s = start(); local.push(frame(true)); await s.next();
  pc.push(frame()); await s.next(); const pending = s.next(); await step();
  const batch = g.events.deliver({ hostId: 'pc', epoch: 0, summaries: [{ sessionId: 'one' }, { sessionId: 'two' }] }, peer.signal);
  assert.equal(batch.next().value.event, 'api-session/added');
  const bad = frame(true); delete bad.value.environments[0].updatedAt; pc.push(bad);
  assert.equal((await pending).value.items.length, 1);
  assert.ok(batch.next().done); assert.equal(g.canList('pc'), false);
  assert.equal(g.streamStates.get('pc').get('workspace/follow').code, 'INVALID_WORKSPACE_FRAME');
});

test('remote first still yields local first; legacy browser gets no environment fields', async t => {
  const { start, local, pc } = setup(t);
  const s = start(); const first = s.next(); pc.push(frame(true)); await step(); local.push(frame());
  const { value } = await first;
  assert.deepEqual(value.items.map(row => row.title), ['Desktop', 'Desktop（Other）']);
  assert.equal('environments' in value, false); assert.ok(value.items.every(w => !('defaultEnvironmentId' in w)));
});

test('same path across two Hosts cannot accidentally check the other computer', async t => {
  const { g, start, local, pc, calls, peer } = setup(t);
  const s = start(); local.push(frame(true)); await s.next(); pc.push(frame()); await s.next();
  const done = s.next(); await step();
  const result = await g.call('workspace/checkResources', { args: { request: { resources: [{ kind: 'dir', path: '/D' }] } } }, peer.signal, peer);
  assert.equal(result.ok, false); assert.deepEqual(calls, []); await s.close(); await done;
});

test('registry entities with inherited fields resolve their main directory without exporting internals', () => {
  const row = Object.create({ id: 'w', defaultEnvironmentId: 'e', title: 'Desktop', sessionIds: ['a'] });
  row.privateField = 1;
  const catalog = new UnifiedCatalog({ workspaceRegistry: { list: () => [row], environments: { mainDirectory: id => id === 'e' ? '/project' : null } } });
  assert.deepEqual(catalog.localWorkspaces(), [{ hostId: 'local', backend: 'harness', workspaceId: 'w', title: 'Desktop', path: '/project' }]);
});

test('temporary discovery errors keep the peer; successful withdrawal and explicit revocation clear it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['absent', 'DEVICE_REVOKED', 'AUTHORIZATION_REVOKED']) {
    const { g, start, local, pc } = setup(t);
    const s = start(); local.push(frame(true)); await s.next(); pc.push(frame()); await s.next();
    const next = s.next(); await step(); assert.equal(g.canList('pc'), true);
    g.hosts = async () => { throw new Error('temporary'); };
    t.mock.timers.tick(5000); await step(); assert.equal(g.canList('pc'), true);
    g.hosts = async () => [{ hostId: 'pc', online: false }];
    t.mock.timers.tick(5000); await step(); assert.equal(g.canList('pc'), true);
    g.hosts = async () => { if (mode === 'absent') return []; throw Object.assign(new Error(), { code: mode }); };
    t.mock.timers.tick(5000); await step(); assert.equal(g.canList('pc'), false);
    assert.equal((await next).value.items.length, 1); await s.close();
  }
});

test('resource checks need a known base folder even before a replacement view loads', async t => {
  const { g, calls, peer, start, local } = setup(t);
  const check = path => g.call('workspace/checkResources', { args: { request: { resources: [{ kind: 'dir', path }] } } }, peer.signal, peer);
  assert.equal((await check('/D')).ok, false);
  const s = start(); local.push(frame(true)); await s.next(); const pending = s.next(); await step();
  assert.equal((await check('/unknown')).ok, false); assert.equal((await check('/D')).ok, true);
  assert.deepEqual(calls, [['local', 'workspace/checkResources']]); await s.close(); await pending;
});

test('a direct list reporting revoked access withdraws retained rows even between follow generations', async t => {
  const { g, start, local, pc, list } = setup(t);
  const s = start(); local.push(frame(true)); await s.next(); pc.push(frame()); await s.next();
  const pending = s.next(); await step(); assert.equal((await list()).length, 4);
  await s.close(); await pending; g.status('pc', true);
  g.hosts = async () => { throw Object.assign(new Error(), { code: 'DEVICE_REVOKED' }); };
  assert.equal((await list()).length, 2); assert.equal(g.canList('pc'), false);
  assert.equal(g.catalogs.has('pc'), false);
});
