import test from 'node:test';
import assert from 'node:assert/strict';
import { HostChannels } from '../host-channels.js';

function fixture() {
  const calls = [], close = [], readers = new Map();
  const runtime = {
    setMode() { throw new Error('global target must never change'); },
    status: () => ({ mode: 'local' }),
    async withToolRemote(hostId, signal, operation) {
      calls.push(['connect', hostId]);
      try { return await operation({ target: { deviceId: hostId }, features: { remoteGateway: true } }, signal); }
      finally { close.push(hostId); }
    },
    remoteTypertGateway(remote) {
      const hostId = remote.target.deviceId;
      return {
        async dispatch(endpoint, payload, signal) { signal.throwIfAborted(); calls.push(['call', hostId, endpoint, payload]); return { ok: true, value: hostId }; },
        async open(endpoint, payload, signal) {
          calls.push(['stream', hostId, endpoint, payload]);
          const values = [hostId];
          const iterator = { next: async () => {
            signal.throwIfAborted();
            if (values.length) return { done: false, value: values.shift() };
            return new Promise(resolve => { readers.set(hostId, resolve); signal.addEventListener('abort', () => resolve({ done: true }), { once: true }); });
          }, return: async () => { calls.push(['return', hostId]); readers.get(hostId)?.({ done: true }); return { done: true }; } };
          return { [Symbol.asyncIterator]: () => iterator };
        },
      };
    },
  };
  return { channels: new HostChannels(runtime), runtime, calls, close };
}

test('same host shares a carrier; different hosts stay connected independently', async () => {
  const { channels, runtime, calls, close } = fixture();
  const [a, a2, b] = await Promise.all([channels.retain('pc-a'), channels.retain('pc-a'), channels.retain('pc-b')]);
  assert.deepEqual(calls, [['connect', 'pc-a'], ['connect', 'pc-b']]);
  assert.deepEqual(await Promise.all([a.call('session/page', {}), b.call('session/page', {})]), [{ ok: true, value: 'pc-a' }, { ok: true, value: 'pc-b' }]);
  await a.release(); assert.deepEqual(close, []);
  await a2.release(); assert.deepEqual(close, ['pc-a']);
  assert.equal((await b.call('session/page', {})).value, 'pc-b');
  assert.deepEqual(runtime.status(), { mode: 'local' });
  await b.release(); await channels.dispose(); assert.deepEqual(close, ['pc-a', 'pc-b']);
});

test('cancelling one stream neither closes another host nor changes its route', async () => {
  const { channels, close } = fixture();
  const a = await channels.retain('pc-a'), b = await channels.retain('pc-b');
  const stopA = new AbortController();
  const streamA = a.open('session/follow', {}, stopA.signal)[Symbol.asyncIterator]();
  const streamB = b.open('session/follow', {})[Symbol.asyncIterator]();
  assert.equal((await streamA.next()).value, 'pc-a');
  assert.equal((await streamB.next()).value, 'pc-b');
  const waiting = streamA.next(); stopA.abort(); assert.equal((await waiting).done, true);
  assert.deepEqual(close, []);
  assert.equal((await b.call('session/page', {})).value, 'pc-b');
  await streamB.return(); await a.release(); await b.release(); await channels.dispose();
});

test('a cancelled acquisition releases only its own interest', async () => {
  const { channels, calls, close } = fixture();
  const stop = new AbortController(); stop.abort();
  await assert.rejects(channels.retain('pc-a', stop.signal));
  assert.deepEqual(calls, []); assert.deepEqual(close, []);
  await channels.dispose();
});

test('unavailable remote cannot fall through to another carrier', async () => {
  const channels = new HostChannels({ async withToolRemote() { throw new Error('HOST_OFFLINE'); } });
  await assert.rejects(channels.retain('offline'), /HOST_OFFLINE/);
  await channels.dispose();
});

test('local hostId is rejected with local_* session tool guidance while keeping the Remote Host prefix', async () => {
  const { channels, calls } = fixture();
  await assert.rejects(
    channels.retain('local'),
    error => {
      assert.ok(error.message.startsWith('Remote Host identity required'));
      assert.equal(error.message, 'Remote Host identity required; use local_* session tools for hostId="local"');
      return true;
    },
  );
  for (const invalid of ['', null, undefined, 123]) {
    await assert.rejects(channels.retain(invalid), { message: 'Remote Host identity required' });
  }
  assert.deepEqual(calls, []);
  await channels.dispose();
});

test('normal Remote tools can share an independently held Host without replacing it', async () => {
  const { channels, runtime, calls } = fixture();
  const undo = channels.shareTools();
  const carrier = await channels.retain('pc-a');
  const result = await runtime.withToolRemote('pc-a', new AbortController().signal, async remote => remote.target.deviceId);
  assert.equal(result, 'pc-a');
  assert.equal(calls.filter(row => row[0] === 'connect').length, 1);
  await carrier.release(); undo(); await channels.dispose();
});

test('health confirms only consecutive timeouts and resets after a good probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const results = ['RPC_TIMEOUT', null, 'HEALTH_TIMEOUT', 'RPC_TIMEOUT'];
  let probes = 0, closed = 0;
  const client = {
    async rpc() { const code = results[probes++]; if (code) throw Object.assign(new Error(code), { code }); },
    close() { closed++; },
  };
  const channels = new HostChannels({
    withToolRemote: (_, signal, run) => run({ features: { remoteGateway: true }, client }, signal),
    remoteTypertGateway: () => ({}),
  });
  const lease = await channels.retain('pc');
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  try {
    await tick(20000);
    assert.equal(probes, 1); assert.deepEqual(channels.diagnostics().failures, []);
    assert.equal(await lease.query(remote => remote.client), client);
    await tick(2000);
    assert.equal(probes, 2); assert.equal(channels.diagnostics().entries[0].state, 'connected');
    await tick(19999); assert.equal(probes, 2);
    await tick(1);
    assert.equal(probes, 3); assert.equal(closed, 0);
    assert.equal(channels.diagnostics().entries[0].state, 'connected'); assert.deepEqual(channels.diagnostics().failures, []);
    await tick(2000);
    assert.equal(probes, 4); assert.equal(closed, 1);
    assert.equal(channels.diagnostics().failures[0].code, 'RPC_TIMEOUT');
    assert.deepEqual(channels.diagnostics().teardownCounts, { 'health-timeout': 1 });
  } finally { await lease.release(); await channels.dispose(); }
});

test('hard probe failures retire the background channel immediately; release cancels a pending confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const code of ['CLIENT_CLOSED', 'TRANSPORT_CLOSED', 'CONNECTION_CLOSED', 'CONNECTION_REPLACED', 'CONNECTION_NOT_FOUND', 'RPC_TIMEOUT']) {
    let probes = 0, closed = 0;
    const client = { async rpc() { probes++; throw Object.assign(new Error(code), { code }); }, close() { closed++; } };
    const channels = new HostChannels({
      withToolRemote: (_, signal, run) => run({ features: { remoteGateway: true }, client }, signal),
      remoteTypertGateway: () => ({}),
    });
    const lease = await channels.retain('pc');
    t.mock.timers.tick(20000); await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, code === 'RPC_TIMEOUT' ? 0 : 1, code);
    assert.equal(channels.diagnostics().failures[0]?.code, code === 'RPC_TIMEOUT' ? undefined : code);
    await lease.release(); await channels.dispose(); t.mock.timers.tick(2000);
    assert.equal(probes, 1);
  }
});

test('follow uses a live snapshot and preserves an uncoded shared close as transport loss', async () => {
  let disconnect;
  const client = { onClose(fn) { disconnect = fn; return () => { disconnect = undefined; }; } };
  const channels = new HostChannels({
    withToolRemote: (_, signal, run) => run({ features: { remoteGateway: true }, client }, signal),
    remoteTypertGateway: () => ({
      async *open() { yield { type: 'projection' }; },
      async *openRaw(endpoint, payload, signal) {
        assert.equal(endpoint, 'session/follow'); assert.equal(payload.args.sessionId, 's');
        yield { type: 'snapshot' };
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      },
    }),
  });
  const lease = await channels.retain('pc');
  try {
    assert.deepEqual(await Array.fromAsync(lease.open('session/control', {})), [{ type: 'projection' }]);
    const stream = lease.open('session/follow', { args: { sessionId: 's' } })[Symbol.asyncIterator]();
    assert.equal((await stream.next()).value.type, 'snapshot');
    const pending = stream.next(); disconnect(new Error('connection dropped'));
    await assert.rejects(pending, { code: 'TRANSPORT_CLOSED' });
  } finally { await lease.release(); await channels.dispose(); }
  assert.equal(disconnect, undefined);
  assert.deepEqual(channels.diagnostics().teardownCounts, { 'remote-close': 1 });
});

test('bounded teardown records distinguish final release from revoked authorization without adding failures', async () => {
  const auth = new AbortController();
  const channels = new HostChannels({
    withToolRemote: (_, signal, run) => run({ features: { remoteGateway: true } }, AbortSignal.any([signal, auth.signal])),
    remoteTypertGateway: () => ({}),
  });
  for (let i = 0; i < 24; i++) await (await channels.retain('pc')).release();
  const lease = await channels.retain('pc');
  auth.abort(); await lease.release(); await channels.dispose();
  const { failures, teardownCounts, teardowns } = channels.diagnostics();
  assert.deepEqual(failures, []);
  assert.deepEqual(teardownCounts, { release: 24, 'auth-aborted': 1 });
  assert.equal(teardowns.length, 20);
  assert.equal(teardowns.at(-1).reason, 'auth-aborted');
});

test('silent transport failure retires the stale carrier so the next read reconnects', { timeout: 1500 }, async () => {
  let connections = 0; const healthStarted = Promise.withResolvers(), connectionEnded = Promise.withResolvers();
  const runtime = {
    async withToolRemote(hostId, signal, operation) {
      const generation = ++connections;
      try { return await operation({ features: { remoteGateway: true }, client: {
        rpc: async (_method, _payload, active) => {
          if (generation > 1) return {};
          healthStarted.resolve();
          await new Promise((_, reject) => { active.addEventListener('abort', () => reject(active.reason), { once: true }); });
        },
      } }, signal); } finally { connectionEnded.resolve(); }
    },
    remoteTypertGateway: () => ({ async dispatch() { return { ok: true, value: connections }; } }),
  };
  const channels = new HostChannels(runtime, { healthIntervalMs: 5, healthTimeoutMs: 15 });
  let first, replacement;
  try {
    first = await channels.retain('pc');
    await healthStarted.promise;
    await connectionEnded.promise;
    replacement = await channels.retain('pc');
    assert.equal((await replacement.call('session/modelCatalog', {})).value, 2);
    await assert.rejects(first.call('session/modelCatalog', {}));
  } finally { await first?.release(); await replacement?.release(); await channels.dispose(); }
});

test('silent loss evicts the native cached carrier instead of borrowing it again', { timeout: 1500 }, async () => {
  let cached, dials = 0, closed = 0;
  const closedLease = Promise.withResolvers(), verified = Promise.withResolvers();
  const runtime = {
    async withToolRemote(_, signal, operation) {
      cached ??= { generation: ++dials, features: { remoteGateway: true }, client: {
        rpc: async (_, __, active) => {
          if (dials > 1) { verified.resolve(); return { capabilities: ['harness.remote.v3'] }; }
          await new Promise((_, reject) => active.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true }));
        },
        async close() { closed++; cached = undefined; },
      } };
      try { await operation(cached, signal); } finally { closedLease.resolve(); }
    },
    remoteTypertGateway: remote => ({
      async dispatch() { return { ok: true, value: remote.generation }; },
      async *open(_, __, signal) {
        yield 'baseline';
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('wrapped'), { code: 'RPC_ABORTED' })), { once: true }));
      },
    }),
  };
  const channels = new HostChannels(runtime, { healthIntervalMs: 5, healthTimeoutMs: 15 });
  let first, replacement;
  try {
    first = await channels.retain('pc');
    const initialState = channels.diagnostics().entries[0].state;
    const stream = first.open('workspace/follow', {})[Symbol.asyncIterator]();
    assert.equal((await stream.next()).value, 'baseline');
    await assert.rejects(stream.next(), { code: 'HEALTH_TIMEOUT' });
    await closedLease.promise;
    replacement = await channels.retain('pc');
    assert.equal((await replacement.call('session/modelCatalog', {})).value, 2);
    assert.equal(closed, 1);
    assert.equal(initialState, 'unverified');
    await verified.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(channels.diagnostics().entries[0].state, 'connected');
    assert.equal(channels.diagnostics().failures.length, 0);
  } finally { await first?.release(); await replacement?.release(); await channels.dispose(); }
});

test('a failing health check does not close the native foreground connection', { timeout: 1500 }, async () => {
  let closed = 0;
  const finished = Promise.withResolvers();
  const runtime = {
    status: () => ({ connectedTargetDeviceId: 'pc' }),
    async withToolRemote(_, signal, operation) {
      try {
        return await operation({ features: { remoteGateway: true }, client: {
          rpc: async (_, __, active) => new Promise((__, reject) => active.addEventListener('abort', () => reject(active.reason), { once: true })),
          async close() { closed++; },
        } }, signal);
      } finally { finished.resolve(); }
    },
    remoteTypertGateway: () => ({}),
  };
  const channels = new HostChannels(runtime, { healthIntervalMs: 5, healthTimeoutMs: 15 });
  let lease;
  try {
    lease = await channels.retain('pc');
    await finished.promise;
    assert.equal(closed, 0);
    assert.equal(channels.diagnostics().failures[0].issue.reason, 'connectionTimeout');
  } finally { await lease?.release(); await channels.dispose(); }
});

test('a live borrowed channel still checks authorization before each operation', async () => {
  const { channels, runtime, calls } = fixture(); let revoked = false, queries = 0;
  runtime.assertHostAuthorizationForDeviceDiscovery = () => { if (revoked) throw Object.assign(new Error('revoked'), { code: 'AUTHORIZATION_REVOKED' }); };
  const carrier = await channels.retain('pc-a');
  try {
    assert.equal(await carrier.query(async () => ++queries), 1);
    revoked = true;
    await assert.rejects(carrier.query(async () => ++queries), { code: 'AUTHORIZATION_REVOKED' });
    await assert.rejects(carrier.call('session/page', {}), { code: 'AUTHORIZATION_REVOKED' });
    assert.equal(queries, 1); assert.equal(calls.filter(row => row[0] === 'call').length, 0);
  } finally { await carrier.release(); await channels.dispose(); }
});

test('disposal ends all owned channels and later operations fail', async () => {
  const { channels, close } = fixture();
  const a = await channels.retain('pc-a'), b = await channels.retain('pc-b');
  await channels.dispose();
  assert.deepEqual(close.sort(), ['pc-a', 'pc-b']);
  await assert.rejects(a.call('session/page', {}));
  await assert.rejects(channels.retain('pc-c'), /disposed/);
  await a.release(); await b.release();
});
