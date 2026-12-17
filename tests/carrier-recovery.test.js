import test from 'node:test';
import assert from 'node:assert/strict';
import { installSessionCarrier } from '../client-carrier.js';
import { carrierRegistry } from './carrier-fixture.js';

test('concurrent streams share one ping and renewal, not the first caller cancellation', async () => {
  let attachments = 0, opens = 0;
  const pings = [], first = Promise.withResolvers();
  const rpc = { async call(_, action, payload, signal) {
    if (action === 'attach') return { ok: true, value: { viewId: String(++attachments), baseHost: 'local' } };
    if (action === 'ping') { pings.push({ signal, view: payload.viewId }); if (pings.length === 1) return first.promise; }
    return { ok: true };
  } };
  const carrier = await installSessionCarrier({ typert: carrierRegistry(), connection: { rpc } }, { fetch: async () => {
    opens++; return new Response('{"type":"end"}\n');
  } });
  try {
    const stop = new AbortController();
    const open = signal => Array.fromAsync(rpc.open('/api', 'session/follow', { args: {} }, signal));
    const cancelled = open(stop.signal), others = Array.from({ length: 12 }, () => open());
    stop.abort(); await assert.rejects(cancelled, { name: 'AbortError' });
    assert.equal(pings.length, 1); assert.equal(pings[0].signal.aborted, false);
    first.resolve({ ok: false, error: { code: 'session-hosts/view-expired' } });
    await Promise.all(others);
    assert.deepEqual(pings.map(p => p.view), ['1', '2']); assert.equal(opens, 12);
    assert.equal(attachments, 2);
  } finally { await carrier.dispose(); }
});

test('projection reads share only within a generation and limit parallelism independently of ordinary calls', async () => {
  const reads = []; let id = 1, active = 0, peak = 0;
  const rpc = { async call(_, action, request, signal) {
    if (action === 'attach') return { ok: true, value: { viewId: 'v', baseHost: 'local' } };
    if (request.endpoint !== 'session/projections') return { ok: true, value: 'immediate' };
    peak = Math.max(peak, ++active);
    const pending = Promise.withResolvers();
    reads.push({ ...pending, signal, ...request.payload.args.request });
    signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
    try { return await pending.promise; } finally { active--; }
  } };
  const carrier = await installSessionCarrier({ connection: { rpc, generation: { getSnapshot: () => ({ id }) } }, typert: carrierRegistry(['session/projections', 'session/prompt']) });
  const read = (sessionId, stop, extra) => rpc.call('/api', 'session/projections', { args: { request: { sessionId, ...extra } } }, stop?.signal);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    const one = new AbortController(), all = new AbortController(), queued = new AbortController(), skip = new AbortController();
    const cancelled = read('a', one), first = read('a'), other = read('a', undefined, { extra: true });
    const stale = Promise.allSettled([first, other]);
    id++;
    const next = read('a'), stopped = read('b', all), waiting = read('c', queued), shared = read('c'), skipped = read('d', skip);
    const batch = Array.from({ length: 40 }, (_, n) => read('s' + n));
    assert.equal(reads.length, 4); assert.equal(reads[1].extra, true);
    assert.equal((await rpc.call('/api', 'session/prompt', {})).value, 'immediate');
    one.abort(); queued.abort(); skip.abort(); all.abort();
    await Promise.all([cancelled, stopped, waiting, skipped].map(p => assert.rejects(p, { name: 'AbortError' })));
    await tick(); assert.equal(reads[0].signal.aborted, false); assert.equal(reads[3].signal.aborted, true);
    assert.equal(reads[4].sessionId, 'c');
    for (let i = 0; i < reads.length; i++) { reads[i].resolve({ ok: true, value: i }); await tick(); }
    for (const result of await stale) assert.equal(result.reason?.code, 'session-hosts/stale-projection');
    assert.deepEqual((await Promise.all([next, shared])).map(x => x.value), [2, 4]);
    assert.equal((await Promise.all(batch)).length, 40); assert.equal(peak, 4); assert.equal(reads.length, 45);
    assert.ok(!reads.some(row => row.sessionId === 'd'));
    const fresh = read('a'); assert.equal(reads.length, 46);
    reads.at(-1).resolve({ ok: true, value: 123 }); assert.equal((await fresh).value, 123);
  } finally { await carrier.dispose(); }
});

test('a renewed view never returns a late shared projection from the discarded view', async () => {
  const old = Promise.withResolvers(); let attached = 0, reads = 0;
  const rpc = { async call(_, action, request) {
    if (action === 'attach') return { ok: true, value: { viewId: ++attached, baseHost: 'local' } };
    if (request.endpoint === 'session/projections') {
      reads++;
      if (request.viewId === 1) return old.promise;
    } else if (request.endpoint && request.viewId === 1) return { ok: false, error: { code: 'session-hosts/view-expired' } };
    return { ok: true, value: request.viewId };
  } };
  const carrier = await installSessionCarrier({ connection: { rpc }, typert: carrierRegistry(['session/list', 'session/projections']) });
  const read = () => rpc.call('/api', 'session/projections', { args: { sessionId: 'a' } });
  try {
    const pending = Promise.allSettled([read(), read()]); assert.equal(reads, 1);
    await rpc.call('/api', 'session/list', {}); assert.equal((await read()).value, 2);
    old.resolve({ ok: true, value: 1 });
    for (const result of await pending) assert.equal(result.reason?.code, 'session-hosts/stale-projection');
  } finally { await carrier.dispose(); }
});

test('cancelled projections release all slots even while their shared attach is blocked', async () => {
  const attach = Promise.withResolvers(), stop = new AbortController(); let attachments = 0, calls = 0;
  const rpc = { async call(_, action, request) {
    if (action === 'attach') return ++attachments === 1 ? { ok: true, value: { viewId: 'v1', baseHost: 'local' } } : attach.promise;
    if (action === 'call' && ++calls <= 4) return { ok: false, error: { code: 'session-hosts/view-expired' } };
    return { ok: true, value: request.viewId };
  } };
  const carrier = await installSessionCarrier({ connection: { rpc }, typert: carrierRegistry(['session/projections']) });
  const read = (id, signal) => rpc.call('/api', 'session/projections', { args: { sessionId: id } }, signal);
  try {
    const cancelled = Promise.allSettled([1, 2, 3, 4].map(id => read(id, stop.signal)));
    await new Promise(resolve => setImmediate(resolve)); assert.equal(attachments, 2);
    const next = Promise.allSettled([read(5)]); stop.abort(); await cancelled;
    await new Promise(resolve => setImmediate(resolve)); assert.equal(calls, 5);
    assert.equal((await next)[0].value.value, 'v1');
  } finally { attach.resolve({ ok: true, value: { viewId: 'v2', baseHost: 'local' } }); await carrier.dispose(); }
});

test('a rejected pre-dispatch projection can renew and return its actual replacement view', async () => {
  let attached = 0;
  const rpc = { async call(_, action, request) {
    if (action === 'attach') return { ok: true, value: { viewId: ++attached, baseHost: 'local' } };
    if (action === 'call' && request.viewId === 1) return { ok: false, error: { code: 'session-hosts/view-expired' } };
    return { ok: true, value: request.viewId };
  } };
  const carrier = await installSessionCarrier({ connection: { rpc }, typert: carrierRegistry(['session/projections']) });
  try {
    const read = () => rpc.call('/api', 'session/projections', { args: { sessionId: 'a' } });
    assert.deepEqual((await Promise.all([read(), read()])).map(result => result.value), [2, 2]);
    assert.equal(attached, 2);
  } finally { await carrier.dispose(); }
});

// Deterministic idle-view eviction, no real clock wait or user connection.
test('expired browser view reacquires once and preserves its original Host identity', { timeout: 1500 }, async () => {
  let current = 'view-1', attachments = 0; const calls = [];
  const original = async (_channel, method, payload) => {
    if (method === 'attach') { attachments++; return { ok: true, value: { viewId: current, baseHost: 'local' } }; }
    if (method === 'close') return { ok: true };
    calls.push([method, payload.viewId]);
    if (payload.viewId !== current) return { ok: false, error: { code: 'session-hosts/view-expired', message: 'VIEW_UNAVAILABLE', details: {} } };
    return { ok: true, value: { groups: [], failures: [] } };
  };
  const ctx = { typert: carrierRegistry(), connection: { rpc: { call: original } } };
  const carrier = await installSessionCarrier(ctx);
  try {
    current = 'view-2';
    const results = await Promise.all([
      ctx.connection.rpc.call('/api', 'session/list', { args: {} }),
      carrier.modelCatalog('s'),
    ]);
    assert.ok(results.every(result => result.ok), JSON.stringify(results));
    assert.equal(attachments, 2, 'one single-flight replacement attach');
    assert.equal(carrier.viewId, 'view-2'); assert.equal(carrier.baseHost, 'local');
    assert.ok(calls.some(([, id]) => id === 'view-2'));
  } finally { await carrier.dispose(); }
});

test('unacknowledged mutating calls are never replayed after transport failure', async () => {
  let attempts = 0;
  const original = async (_channel, method) => {
    if (method === 'attach') return { ok: true, value: { viewId: 'v', baseHost: 'local' } };
    if (method === 'close') return { ok: true };
    attempts++; throw new Error('connection lost after send');
  };
  const ctx = { typert: carrierRegistry(), connection: { rpc: { call: original } } }, carrier = await installSessionCarrier(ctx);
  try { await assert.rejects(ctx.connection.rpc.call('/api', 'session/prompt', { args: {} }), /connection lost/); assert.equal(attempts, 1); }
  finally { await carrier.dispose(); }
});
