import test from 'node:test';
import assert from 'node:assert/strict';
import { createRemoteSubscriptionQuota } from '../client-quota.js';

const success = { ok: true, hostId: 'pc', hostName: 'Remote PC', isRemote: true, snapshot: { schemaVersion: 1 } };
const explicitLocal = 'dsh-peer:["local","session","same"]';
const explicitRemote = 'dsh-peer:["pc","session","same"]';
const compactRemote = 'dsh-peer:["pc","same"]';

test('quota client reads ownership and forwards the exact read and refresh requests', async () => {
  const calls = [], quota = createRemoteSubscriptionQuota({ baseHost: 'pc', async subscriptionQuota(request, signal) {
    calls.push([request, signal]);
    const refresh = request.mode === 'refresh';
    return { ok: true, value: refresh ? { ...success, accepted: false, refreshing: true } : success };
  } });
  try {
    const { ownerOf, read, refresh } = quota.service;
    assert.deepEqual(ownerOf('same'), { hostId: 'pc', isRemote: true, hostName: undefined });
    assert.deepEqual(ownerOf(explicitLocal), { hostId: 'local', isRemote: false, hostName: undefined });
    assert.deepEqual(ownerOf(explicitRemote), ownerOf('same')); assert.deepEqual(ownerOf(compactRemote), ownerOf('same'));
    assert.deepEqual(await read(explicitRemote), success);
    assert.deepEqual(ownerOf('same'), { hostId: 'pc', isRemote: true, hostName: 'Remote PC' });
    assert.deepEqual(await refresh('same', { scope: 'antigravity', provider: 'antigravity', ignored: 'private' }), { ...success, accepted: false, refreshing: true });
    assert.deepEqual(await refresh(compactRemote), { ...success, accepted: false, refreshing: true });
    assert.deepEqual(calls.map(([request]) => request), [
      { sessionId: explicitRemote, mode: 'read' },
      { sessionId: 'same', mode: 'refresh', scope: 'antigravity', provider: 'antigravity' },
      { sessionId: compactRemote, mode: 'refresh' },
    ]);
  } finally { quota.dispose(); }
});

test('outer and thrown errors become stable failures, and malformed ownership never falls back to local', async () => {
  const values = [
    { ok: true, value: { ok: false, hostId: 'pc', hostName: 'Remote PC', isRemote: true, reason: 'port-not-allowed', port: 48619 } },
    { ok: false, error: { code: 'SECRET_CODE', details: { private: '/private/path' } } },
    Object.assign(new Error('/private/path'), { name: 'TimeoutError' }),
    Object.assign(new Error('/private/path'), { code: 'TRANSPORT_CLOSED' }),
    { ok: true, value: { ok: false, hostId: 'local', isRemote: false, reason: 'local-session' } },
  ];
  let calls = 0;
  const quota = createRemoteSubscriptionQuota({ baseHost: 'local', async subscriptionQuota() {
    const value = values[calls++];
    if (value instanceof Error) throw value;
    return value;
  } });
  try {
    const { ownerOf, read } = quota.service;
    assert.deepEqual(ownerOf('same'), { hostId: 'local', isRemote: false, hostName: undefined });
    for (const id of ['dsh-peer:bad-json', 'dsh-peer:["local","workspace","w"]', 'dsh-peer:["local",""]']) {
      assert.deepEqual(ownerOf(id), { hostId: '', isRemote: true, hostName: undefined });
      assert.deepEqual(await read(id), { ok: false, hostId: '', isRemote: true, hostName: undefined, reason: 'unavailable' });
    }
    assert.equal(calls, 0);
    const remoteFailure = reason => ({ ok: false, hostId: 'pc', isRemote: true, hostName: 'Remote PC', reason });
    assert.deepEqual(await read(explicitRemote), { ...remoteFailure('port-not-allowed'), port: 48619 });
    assert.deepEqual(await read(explicitRemote), remoteFailure('unavailable'));
    assert.deepEqual(await read(explicitRemote), remoteFailure('timeout'));
    assert.deepEqual(await read(explicitRemote), remoteFailure('host-offline'));
    assert.deepEqual(await read('same'), { ok: false, hostId: 'local', isRemote: false, reason: 'local-session' });
  } finally { quota.dispose(); }
});

test('subscriptions notify for Host presence and names, deduplicate changes, and clean up requests and callbacks', async () => {
  const ready = Promise.withResolvers();
  let calls = 0, notifications = 0;
  const quota = createRemoteSubscriptionQuota({ baseHost: 'pc', async subscriptionQuota(_request, signal) {
    if (++calls < 3) return { ok: true, value: success };
    ready.resolve(signal);
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const { read, subscribe } = quota.service;
  const dropBroken = subscribe(() => { throw new Error('fixture listener failure'); });
  const unsubscribe = subscribe((...args) => { assert.deepEqual(args, []); notifications++; });
  quota.updateStatus({ hostId: 'local', online: true });
  quota.updateStatus({ hostId: 'pc', online: true, catalogChanged: true });
  assert.equal(notifications, 0);
  quota.updateStatus({ hostId: 'pc', online: true });
  quota.updateStatus({ hostId: 'pc', online: true });
  quota.updateStatus({ hostId: 'pc', online: false });
  assert.equal(notifications, 2);
  await read('same'); await read('same');
  assert.equal(notifications, 3, 'one notification for the first Host name; identical names are silent');
  unsubscribe(); dropBroken();
  quota.updateStatus({ hostId: 'pc', online: true });
  assert.equal(notifications, 3);
  subscribe(() => notifications++);
  const pending = read('same'), active = await ready.promise;
  quota.dispose();
  assert.equal(active.aborted, true);
  assert.deepEqual(await pending, { ok: false, hostId: 'pc', isRemote: true, hostName: undefined, reason: 'unavailable' });
  assert.equal((await read('same')).ok, false);
  quota.updateStatus({ hostId: 'pc', online: true, hostName: 'Renamed PC' });
  assert.equal(notifications, 3); assert.equal(calls, 3);
});
