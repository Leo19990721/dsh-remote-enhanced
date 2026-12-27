// Run scripts/installed-workspaces.ps1 in DSH Desktop. Only synthetic Hosts are connected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { FederatedGateway } from '../federated-gateway.js';
import { StreamQueue } from '../federated-streams.js';

const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const resolve = name => pathToFileURL(installed.resolve(`@deepseek-ai/${name}`)).href;
const { default: workspace } = await import(resolve('dsh-api-workspace-controller/remote'));
const descriptor = endpoint => workspace.descriptors.find(d => `${d.namespace}/${d.method}` === endpoint);
const codec = descriptor('workspace/follow').result.create();
const update = descriptor('workspace/updateEnvironment');
const updateRequest = update.parameters[0].codec.create();
const updateResponse = update.result.create();
console.log(`Installed DSH ${installed('@deepseek-ai/dsh/package.json').version}`);

// The shipped browser entry is a ModuleLoader factory; only its store notification
// bridge needs a stand-in. Use the installed model, not a recreation of its fold.
async function workspaceClient() {
  let entry;
  globalThis.window = { __ModuleLoader__: { load(value) { entry = value; } } };
  try { await import(resolve('dsh-api-workspace-controller/client')); }
  finally { delete globalThis.window; }
  return entry.factory(id => id === '@deepseek-ai/dsh-client-store'
    ? { notifySubscribers(listeners) { for (const notify of listeners) notify(); } } : installed(id));
}
const { ClientWorkspaceModel } = await workspaceClient();

// Node normally refuses TS under node_modules. Strip types only for this one
// published pure module so the actual sidebar, including its archive filter, decides visibility.
const treeUrl = resolve('dsh-client-ui-workspace/src/client/tree.ts');
const hooks = registerHooks({ load(url, context, next) {
  if (url !== treeUrl) return next(url, context);
  // `import { type Foo }` otherwise survives as `import { }` and runs unrelated UI entry points.
  const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')).replace(/^import\s*\{\s*\}\s*from\s*['"][^'"]+['"];?/gm, '');
  return { format: 'module', shortCircuit: true, source };
} });
const { deriveGroups, UNGROUPED_KEY } = await import(treeUrl).finally(() => hooks.deregister());

const dates = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
const row = (path, sessionIds, id = 'w') => ({ ...dates, workspaceId: id, title: id, path, sessionIds, defaultEnvironmentId: `env-${id}` });
const environment = w => ({ ...dates, environmentId: w.defaultEnvironmentId, resources: [{ kind: 'dir', path: w.path }] });
const baseline = w => ({ type: 'baseline', value: { items: [w], environments: [environment(w)], archivedSessionIds: [], pinnedSessionIds: [] } });

test('installed workspace contract: a missing environment collection or default reference is invalid', () => {
  const frame = baseline(row('/fixture', ['s0']));
  const model = new ClientWorkspaceModel({});
  model.replaceBaseline(codec.parse(frame).value);
  assert.deepEqual(model.getEnvironments(), frame.value.environments);
  for (const drop of [value => delete value.environments, value => delete value.items[0].defaultEnvironmentId]) {
    const broken = structuredClone(frame);
    drop(broken.value);
    assert.equal(codec.safeParse(broken).success, false);
  }
});

function fixture(t, remoteIds) {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]);
  const peer = { principal: { kind: 'owner' }, signal };
  const queues = { local: new StreamQueue(), remote: new StreamQueue() };
  const writes = [];
  const host = id => ({
    open(endpoint, payload, active) {
      assert.equal(endpoint, 'workspace/follow');
      assert.deepEqual(payload, { args: {} });
      return queues[id].iterate(active);
    },
    async call(endpoint, payload) {
      if (endpoint === 'workspace/updateEnvironment') {
        const request = updateRequest.parse(payload.args.request);
        writes.push({ host: id, request });
        return { ok: true, value: updateResponse.parse({ environment: { ...dates, ...request } }) };
      }
      assert.equal(endpoint, 'session/list');
      const items = (id === 'local' ? ['s0'] : remoteIds).map((sessionId, i) => ({
        sessionId, title: `${id}-${i}`, blank: false, running: false, agentAvailable: true, updatedAt: i,
      }));
      return { ok: true, value: { items } };
    },
  });
  const gateway = new FederatedGateway({ local: () => host('local'), descriptor, lifetime: signal, requireWorkspace: true,
    hosts: async () => [{ hostId: 'remote', name: 'Remote', online: true }], channels: { retain: async id => host(id) } });
  const frames = gateway.open('workspace/follow', { args: {} }, signal, peer)[Symbol.asyncIterator]();
  let pending;
  t.after(async () => { stop.abort(); await frames.return(); await pending; });
  const model = new ClientWorkspaceModel({ async updateEnvironment(input) {
    const args = { [update.parameters[0].wire]: updateRequest.parse(input) };
    const result = await gateway.call('workspace/updateEnvironment', { args }, signal, peer);
    assert.equal(result.ok, true);
    return { ok: true, value: updateResponse.parse(result.value) };
  } });
  let opening = true;
  async function receive() {
    const { value, done } = await (pending ?? frames.next());
    assert.equal(done, false, 'workspace/follow terminated or timed out before the expected frame');
    const checked = codec.safeParse(value);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const detail = issue.errors?.find(branch => branch.every(x => x.path[0] !== 'type'))?.[0] ?? issue;
      assert.fail(`Invalid ${value?.type} at ${detail.path.join('.')}: ${detail.message}`);
    }
    const frame = checked.data;
    assert.equal(frame.type, opening ? 'baseline' : 'replace');
    opening = false;
    model.replaceBaseline(frame.value);
    assert.equal(model.getSnapshot().phase, 'ready');
    assert.deepEqual(model.getEnvironments().map(env => env.environmentId), frame.value.items.map(w => w.defaultEnvironmentId));
    // The transport acknowledges a delivered frame by pulling again after the client accepted it.
    pending = frames.next();
    pending.catch(() => {}); // Failure is observed by the next receive or by teardown.
    return model.getSnapshot();
  }
  const encode = (kind, id) => gateway.identities.encode('remote', kind, id);
  return { ...queues, model, receive, encode, writes, async groups(archivedFilter = 'default') {
    const result = await gateway.call('session/list', { args: { _request: {} } }, signal, peer);
    assert.equal(result.ok, true);
    const byId = Object.fromEntries(result.value.items.map(s => [s.sessionId, { ...s, id: s.sessionId, retainedBy: {} }]));
    const list = { byId, ids: Object.keys(byId), projectionsBySession: {} };
    const snapshot = model.getSnapshot();
    return deriveGroups(list, snapshot.items, { ...snapshot, archivedFilter }, new Map(),
      { expandedGroups: [...snapshot.items.map(w => w.workspaceId), UNGROUPED_KEY] });
  } };
}

test('installed 0.4 client + late 0.3 peer: 76 roots, 68 archived, 8 visible, pinned first, no loose rows', async t => {
  const ids = Array.from({ length: 76 }, (_, i) => `s${i}`);
  const f = fixture(t, ids);
  f.local.push(baseline(row('/local', ['s0'])));
  assert.equal((await f.receive()).items.length, 1);
  const beforeJoin = await f.groups('show');
  assert.deepEqual(beforeJoin.map(group => [group.key, group.sessions.map(s => s.id)]), [['w', ['s0']]],
    'remote roots must not leak into Ungrouped before the remote workspace baseline is delivered');
  const { defaultEnvironmentId, ...legacy } = row('/remote', ids);
  f.remote.push({ type: 'baseline', value: { items: [legacy], archivedSessionIds: ids.slice(0, 68), pinnedSessionIds: ['s70'] } });
  const snapshot = await f.receive();
  const remote = snapshot.items.find(w => w.workspaceId === f.encode('workspace', 'w'));
  const session = id => f.encode('session', id);
  assert.deepEqual(remote.sessionIds, ids.map(session));
  assert.deepEqual(snapshot.archivedSessionIds, ids.slice(0, 68).map(session));
  assert.deepEqual(snapshot.pinnedSessionIds, [session('s70')]);
  assert.equal(f.model.getEnvironments().find(env => env.environmentId === remote.defaultEnvironmentId)?.resources[0].path, legacy.path);
  await assert.rejects(f.model.updateEnvironment({ environmentId: remote.defaultEnvironmentId, resources: [{ kind: 'dir', path: '/new' }] }),
    { code: 'workspace/environment-readonly' });
  assert.deepEqual(f.writes, [], 'a legacy display environment must never be sent for mutation');
  const groups = await f.groups();
  assert.equal(groups.some(group => group.key === UNGROUPED_KEY), false);
  assert.deepEqual(groups.find(group => group.workspaceId === 'w').sessions.map(s => s.id), ['s0']);
  const shown = groups.find(group => group.workspaceId === remote.workspaceId).sessions;
  assert.equal(shown.length, 8);
  assert.deepEqual(new Set(shown.map(s => s.id)), new Set(ids.slice(68).map(session)));
  assert.equal(shown[0].id, session('s70'));
  assert.equal(shown[0].pinned, true);
  const all = (await f.groups('show')).find(group => group.workspaceId === remote.workspaceId);
  assert.equal(all.sessions.length, 76);
  assert.equal(all.sessions.filter(s => s.archived).length, 68);
  f.remote.push({ type: 'archived', archivedSessionIds: ids.slice(1, 68) });
  await f.receive();
  const restored = (await f.groups()).find(group => group.workspaceId === remote.workspaceId);
  assert.equal(restored.sessions.length, 9);
  assert.ok(restored.sessions.some(s => s.id === session('s0')));
});

test('installed updateEnvironment RPC round-trips colliding environment ids through the owning Host only', async t => {
  const f = fixture(t, ['s0']);
  const w = row('/same', ['s0']);
  f.local.push(baseline(w));
  await f.receive();
  f.remote.push(baseline(w));
  const snapshot = await f.receive();
  for (const host of ['remote', 'local']) {
    const workspaceId = host === 'local' ? w.workspaceId : f.encode('workspace', w.workspaceId);
    const environmentId = snapshot.items.find(item => item.workspaceId === workspaceId).defaultEnvironmentId;
    const resources = [{ kind: 'dir', path: w.path }, { kind: 'dir', path: `/${host}` }];
    const result = await f.model.updateEnvironment({ environmentId, resources });
    assert.deepEqual(f.writes.at(-1), { host, request: { environmentId: w.defaultEnvironmentId, resources } });
    assert.equal(result.value.environment.environmentId, environmentId);
  }
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.model.getEnvironments().map(env => env.resources[1].path), ['/local', '/remote']);
});

test('installed 0.4 peers: colliding identities, live environment changes, creation, ordering and removal', async t => {
  const f = fixture(t, ['s0']);
  const local = row('/local', ['s0']), remote = row('/remote', ['s0']);
  f.local.push(baseline(local));
  await f.receive();
  f.remote.push(baseline(remote));
  const initial = await f.receive();
  const peerId = f.encode('workspace', 'w');
  const peerEnv = initial.items.find(w => w.workspaceId === peerId).defaultEnvironmentId;
  assert.notEqual(peerEnv, local.defaultEnvironmentId);
  const resources = id => f.model.getEnvironments().find(env => env.environmentId === id)?.resources;
  for (const [source, w, id] of [[f.remote, remote, peerEnv], [f.local, local, local.defaultEnvironmentId]]) {
    const env = environment(w);
    env.resources.push({ kind: 'dir', path: `${w.path}/extra` });
    env.updatedAt = '2026-01-02T00:00:00Z';
    source.push({ type: 'environment', environment: env });
    source.push({ type: 'upsert', workspace: { ...w, updatedAt: env.updatedAt } });
    while (resources(id)?.length !== 2 || !f.model.getSnapshot().items.some(item => item.defaultEnvironmentId === id && item.updatedAt === env.updatedAt)) await f.receive();
    assert.deepEqual(resources(id), env.resources);
  }
  const extra = row('/new', [], 'new');
  f.remote.push({ type: 'environment', environment: environment(extra) });
  f.remote.push({ type: 'upsert', workspace: extra });
  f.remote.push({ type: 'order', workspaceIds: ['new', 'w'] });
  const newId = f.encode('workspace', 'new');
  let snapshot;
  do { snapshot = await f.receive(); } while (snapshot.items.filter(w => w.workspaceId !== 'w')[0]?.workspaceId !== newId);
  const newEnv = snapshot.items.find(w => w.workspaceId === newId).defaultEnvironmentId;
  assert.deepEqual(resources(newEnv), environment(extra).resources);
  f.remote.push({ type: 'remove', workspaceId: 'new' });
  f.remote.push({ type: 'environmentRemoved', environmentId: extra.defaultEnvironmentId });
  f.remote.push({ type: 'pinned', pinnedSessionIds: ['s0'] });
  do { snapshot = await f.receive(); } while (!snapshot.pinnedSessionIds.length);
  assert.deepEqual(snapshot.pinnedSessionIds, [f.encode('session', 's0')]);
  assert.deepEqual(snapshot.items.map(w => w.workspaceId), ['w', peerId]);
  assert.equal(resources(newEnv), undefined);
  assert.deepEqual(f.model.getEnvironments().map(env => env.resources[1].path), ['/local/extra', '/remote/extra']);
});
