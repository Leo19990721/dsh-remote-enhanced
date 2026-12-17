import test from 'node:test';
import assert from 'node:assert/strict';
import { installSessionModels } from '../client-models.js';

function catalog(value) {
  const listeners = new Set();
  return { listeners, store: { getSnapshot: () => value, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } } };
}
test('native model directories keep their instance and load their own computer catalog', async () => {
  const originalCatalog = catalog({ status: 'ready', value: { groups: [] } }), calls = [];
  const remoteId = 'dsh-peer:' + JSON.stringify(['remote', 'session', 's']);
  const directories = new Map(['local', remoteId].map(sessionId => [sessionId, { sessionId, catalog: originalCatalog, unsubscribeCatalog() {}, syncInputs() { this.snapshot = this.catalog.store.getSnapshot(); } }]));
  const original = function (id) { return directories.get(id); };
  const service = { live: { directories: { values: directories.values() } }, directoryFor: original };
  const dispose = installSessionModels(service, { baseHost: 'local', modelCatalog: async sessionId => { calls.push(sessionId); return { ok: true, value: { groups: [{ id: sessionId, models: [] }] } }; } }, new AbortController().signal);
  const remote = service.directoryFor(remoteId), local = service.directoryFor('local');
  assert.equal(remote, directories.get(remoteId));
  assert.deepEqual(calls, ['local', remoteId], 'hot mount preloads before the menu opens');
  await new Promise(setImmediate);
  assert.equal(remote.snapshot.value.groups[0].id, remoteId); assert.equal(local.snapshot.value.groups[0].id, 'local');
  assert.deepEqual(calls, ['local', remoteId]);
  dispose(); assert.equal(service.directoryFor, original); assert.equal(remote.catalog, originalCatalog);
});

test('sessions on one Host share one model catalog and refresh once after settings change', async () => {
  const previous = catalog({ status: 'ready', value: { groups: [] } });
  const remoteId = id => 'dsh-peer:' + JSON.stringify(['pc', 'session', id]);
  const directories = new Map(['local-a', 'local-b', remoteId('a'), remoteId('b')].map(sessionId => [sessionId, { sessionId, catalog: previous, unsubscribeCatalog() {}, syncInputs() {} }]));
  const service = { directoryFor: id => directories.get(id) }, calls = [];
  const dispose = installSessionModels(service, { baseHost: 'local', async modelCatalog(id) { calls.push(id); return { ok: true, value: { groups: [], failures: [] } }; } }, new AbortController().signal);
  try {
    const rows = [...directories.keys()].map(id => service.directoryFor(id));
    await Promise.all(rows.map(row => row.catalog.load()));
    assert.equal(calls.length, 2, 'one load for local and one for pc');
    assert.equal(rows[0].catalog, rows[1].catalog);
    assert.equal(rows[2].catalog, rows[3].catalog);
    assert.notEqual(rows[0].catalog, rows[2].catalog);
    dispose.refresh('pc');
    await rows[2].catalog.load();
    assert.equal(calls.length, 3, 'Host refresh must not refetch once per session');
  } finally { dispose(); }
});

function mounted(ctx) {
  const previous = catalog({ status: 'idle', value: null, error: null });
  const directory = { sessionId: 'same', catalog: previous, updates: 0,
    syncInputs() { this.snapshot = this.catalog.store.getSnapshot(); this.updates++; } };
  directory.unsubscribeCatalog = previous.store.subscribe(() => directory.syncInputs());
  const service = Object.create({ directoryFor: () => directory });
  service.live = { directories: { values: new Set([directory]) } };
  const requests = [];
  const install = (baseHost = 'local') => installSessionModels(service, { baseHost, modelCatalog(id, signal) {
    const pending = Promise.withResolvers(); // Deliberately ignore cancellation.
    requests.push({ ...pending, baseHost, id, signal });
    return pending.promise;
  } }, undefined, ctx);
  return { previous, directory, service, requests, install };
}
const reply = id => ({ ok: true, value: { groups: [{ id, models: [] }], failures: [] } });

test('the first reset loads once; a delayed reset replaces earlier HTTP results and disposal removes the listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reset;
  const { directory, requests, install } = mounted({ on(event, fn) {
    assert.equal(event, 'connection/reset'); reset = fn;
    return () => { reset = undefined; };
  } });
  const dispose = install();
  assert.equal(requests.length, 0);
  reset(); t.mock.timers.tick(3000);
  assert.equal(requests.length, 1);
  dispose(); assert.equal(reset, undefined);
  const remount = install();
  t.mock.timers.tick(3000);
  assert.equal(requests.length, 2, 'a stalled event handshake cannot strand the selector');
  requests[1].resolve(reply('before-reset')); await directory.catalog.load();
  reset(); assert.equal(requests.length, 3);
  requests[2].resolve(reply('after-reset')); await directory.catalog.load();
  assert.equal(directory.snapshot.value.groups[0].id, 'after-reset');
  remount(); assert.equal(reset, undefined);
  const early = install(); early(); t.mock.timers.tick(3000);
  assert.equal(requests.length, 3);
});

test('idle takeover shares a load, invalidation detaches hung calls and stale completions cannot clobber a retry', async t => {
  const { directory, requests, install } = mounted();
  const dispose = install(); t.after(dispose);
  assert.equal(directory.snapshot.status, 'loading');
  assert.equal(requests.length, 1);
  const { catalog } = directory;
  const old = catalog.load();
  assert.equal(catalog.load(), old);
  catalog.invalidate();
  const replacement = catalog.load();
  assert.notEqual(replacement, old);
  assert.equal(requests.length, 2);
  await assert.rejects(old, { name: 'AbortError' });
  assert.equal(catalog.load(), replacement, 'old cleanup must not clear a newer request');
  dispose.refresh('local');
  await assert.rejects(replacement, { name: 'AbortError' });
  assert.equal(requests.length, 3);
  requests[2].resolve(reply('fresh'));
  await new Promise(setImmediate);
  const fresh = directory.snapshot;
  assert.equal(fresh.status, 'ready'); assert.equal(fresh.value.groups[0].id, 'fresh');
  requests[0].resolve(reply('late')); requests[1].reject(new Error('late'));
  await new Promise(setImmediate);
  assert.equal(directory.snapshot, fresh);
});

test('HMR restores the native resolver and subscription across base Host switches; disposed requests cannot publish', async () => {
  const { directory, previous, requests, service, install } = mounted();
  const native = service.directoryFor;
  for (const host of ['local', 'pc', 'local']) {
    const dispose = install(host), request = requests.at(-1);
    assert.equal(request.baseHost, host);
    assert.equal(previous.listeners.size, 0);
    assert.equal(directory.snapshot.value, null);
    const wrapped = service.directoryFor, retired = directory.catalog;
    dispose(); dispose();
    assert.equal(request.signal.aborted, true);
    assert.equal(service.directoryFor, native); assert.equal(Object.hasOwn(service, 'directoryFor'), false);
    assert.equal(wrapped(), directory); assert.equal(directory.catalog, previous);
    assert.equal(previous.listeners.size, 1);
    assert.equal(directory.snapshot, previous.store.getSnapshot());
    const count = directory.updates;
    dispose.refresh();
    await assert.rejects(retired.load(), /detached/);
    if (host === 'pc') request.reject(new Error('late')); else request.resolve(reply(host));
    await new Promise(setImmediate);
    assert.equal(directory.updates, count);
  }
  assert.equal(requests.length, 3);
});

test('a released session stops its last Host request and no longer participates in refresh', async () => {
  const { directory, requests, previous, install } = mounted();
  const dispose = install();
  directory.disposed = true; directory.unsubscribeCatalog();
  assert.equal(requests[0].signal.aborted, true);
  dispose.refresh(); dispose();
  assert.equal(requests.length, 1); assert.equal(previous.listeners.size, 0);
});

test('catalog timeout frees the request for retry and clears timers on success, invalidation and disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const { directory, requests, install } = mounted();
  const dispose = install();
  const { catalog } = directory;
  const hung = catalog.load();
  t.mock.timers.tick(119999);
  assert.equal(requests[0].signal.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(hung, /timed out/);
  assert.equal(requests[0].signal.aborted, true); assert.equal(directory.snapshot.status, 'error');
  const retry = catalog.load(); requests[1].resolve(reply('fresh')); await retry;
  assert.equal(directory.snapshot.status, 'ready'); assert.equal(directory.snapshot.error, null);
  dispose.refresh(); dispose.refresh(); dispose();
  await new Promise(setImmediate);
  assert.equal(clear.mock.callCount(), 4);
  t.mock.timers.tick(120000);
  assert.equal(requests[1].signal.aborted, false);
});
