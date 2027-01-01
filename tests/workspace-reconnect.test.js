import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { installSessionCarrier } from '../client-carrier.js';
import { carrierRegistry } from './carrier-fixture.js';

function fixture() {
  const rpc = { call: async (_, action) => action === 'attach' ? { ok: true, value: { viewId: 'v', baseHost: 'local' } } : { ok: true } };
  const current = { id: 1 };
  return { connection: { rpc, generation: { getSnapshot: () => current } }, typert: carrierRegistry(['workspace/follow']) };
}
const open = (ctx, signal) => ctx.connection.rpc.open('/api', 'workspace/follow', { args: {} }, signal);

test('workspace socket closure is local carrier loss, not an authorization or protocol error', async t => {
  const ctx = fixture();
  let attempts = 0;
  ctx.connection.openWebSocket = () => {
    const socket = new EventTarget(); socket.readyState = 1;
    socket.close = () => { socket.readyState = 3; socket.dispatchEvent(new Event('close')); };
    socket.send = wire => { if (JSON.parse(wire).type === 'open') { attempts++; socket.close(); } };
    queueMicrotask(() => socket.dispatchEvent(new Event('open')));
    return socket;
  };
  const carrier = await installSessionCarrier(ctx); t.after(() => carrier.dispose());
  await assert.rejects(Array.fromAsync(open(ctx, t.signal)), error => error.code === 'gateway/carrier-lost' && error.dshRemoteStreamFailure?.kind === 'carrier' && !error.isDSHRemoteError);
  assert.equal(attempts, 5);
});

test('a queued refusal survives subsequent socket loss and adapter disposal', async t => {
  const ctx = fixture(); let deny;
  ctx.connection.openWebSocket = () => {
    const socket = new EventTarget(); socket.readyState = 1;
    socket.close = () => { socket.readyState = 3; socket.dispatchEvent(new Event('close')); };
    socket.send = wire => {
      const {streamId} = JSON.parse(wire);
      const publish = frame => socket.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({...frame,streamId})}));
      publish({type:'item', value:{type:'baseline'}});
      deny = () => { publish({type:'error', error:{code:'remote-access/denied',message:'denied',details:{}}}); socket.close(); };
    };
    queueMicrotask(() => socket.dispatchEvent(new Event('open'))); return socket;
  };
  const carrier = await installSessionCarrier(ctx);
  const it = open(ctx,t.signal)[Symbol.asyncIterator]();
  assert.equal((await it.next()).value.type,'baseline');deny();await carrier.dispose();
  await assert.rejects(it.next(), {code:'remote-access/denied',isDSHRemoteError:true});
});

test('permission failures on ping never consume a retry or reopen workspace access', async t => {
  for (const denial of ['http','rpc']) {
    const ctx = fixture(); let attempts = 0;
    const rpc = ctx.connection.rpc, original = rpc.call;
    rpc.call = async (...args) => {
      if(args[1] !== 'ping')return original(...args);
      attempts++;
      if(denial === 'http')throw new Error('transport failure for /dsh-session-hosts/ping: HTTP 403');
      return {ok:false,error:{code:'remote-access/denied',message:'no access'}};
    };
    const carrier = await installSessionCarrier(ctx,{fetch:()=>assert.fail('no stream')});
    try { await assert.rejects(Array.fromAsync(open(ctx,t.signal)),{isDSHRemoteError:true});assert.equal(attempts,1); }
    finally { await carrier.dispose(); }
  }
});

test('workspace transport errors stay distinct from denial, cancellation and malformed responses', async t => {
  const ctx = fixture(); let reply;
  const carrier = await installSessionCarrier(ctx, { fetch: async () => reply() }); t.after(() => carrier.dispose());
  reply = () => { throw new TypeError('physical disconnect'); };
  await assert.rejects(Array.fromAsync(open(ctx, t.signal)), { code: 'gateway/carrier-lost' });
  for (const status of [401, 403, 429]) {
    reply = () => new Response(null, { status });
    await assert.rejects(Array.fromAsync(open(ctx, t.signal)), { code: 'session-hosts/http-rejected', isDSHRemoteError: true });
  }
  for (const code of ['gateway/forbidden','gateway/carrier-lost']) {
    reply = () => new Response(JSON.stringify({ type: 'error', error: { code, message: 'remote', details: {} } }) + '\n');
    await assert.rejects(Array.fromAsync(open(ctx, t.signal)), error => error.isDSHRemoteError && error.code === code && !error.dshRemoteStreamFailure);
  }
  reply = () => new Response('invalid\n');
  await assert.rejects(Array.fromAsync(open(ctx, t.signal)), SyntaxError);
  await assert.rejects(Array.fromAsync(open(ctx, AbortSignal.abort())), { name: 'AbortError' });
});

for (const loss of ['once','twice','ping-503','network','denied']) test(`installed Gateway workspace/follow recovery: ${loss}`, {
  skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR, timeout: 4000,
}, async t => {
  const req = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const gateway = req('@deepseek-ai/dsh-api-gateway/client');
  const { RemoteStream, RemoteSnapshotStream, RemoteStreamCarrierError } = gateway;
  const { Context } = req('@deepseek-ai/cordis');
  const ctx = fixture(), received = [], ready = Promise.withResolvers();
  let opened = 0, lost = 0, pings = 0;
  const original = ctx.connection.rpc.call;
  ctx.connection.rpc.call = async (...args) => {
    if (args[1] === 'ping' && ++pings === 2) {
      if (loss === 'ping-503') throw new Error('transport failure for /dsh-session-hosts/ping: HTTP 503');
      if (loss === 'network') throw new TypeError('Failed to fetch');
      if (loss === 'denied') return { ok: false, error: { code: 'remote-access/denied', message: 'denied', details: {} } };
    }
    return original(...args);
  };
  ctx.connection.openWebSocket = () => {
    const socket = new EventTarget(); socket.readyState = 1;
    socket.close = () => { socket.readyState = 3; socket.dispatchEvent(new Event('close')); };
    socket.send = wire => {
      const { streamId, type } = JSON.parse(wire); if (type !== 'open') return;
      if (++opened === 2 && loss === 'twice') { socket.close(); return; }
      const value = { type: 'baseline', value: { items: [opened] } };
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'item', streamId, value }) }));
      if (opened === 1) setImmediate(() => socket.close());
    };
    queueMicrotask(() => socket.dispatchEvent(new Event('open'))); return socket;
  };
  const carrier = await installSessionCarrier(ctx);
  // Use the actual page-side adapter: it normalizes the historical marker too.
  const root = new Context();
  ctx.connection.interactions = 'none';
  root.provide('connection', ctx.connection); root.provide('typert', ctx.typert);
  gateway.apply(root);
  const remote = root.get('remote')[Symbol.for('cordis.original')];
  const stream = new RemoteStream(ctx.connection, { name: 'Workspace state stream', open: signal => remote.openRemoteStream('workspace/follow', {args:{}}, signal),
    ended: () => new RemoteStreamCarrierError('closed'), carrierFailed: () => lost++ });
  const sub = new RemoteSnapshotStream(stream, { name: 'Workspace state stream', isSnapshot: f => f.type === 'baseline',
    replace: f => { received.push(...f.value.items); if (received.length === 2) ready.resolve(); },
    failed: ready.reject, update: () => assert.fail('unexpected delta') });
  t.after(async () => { await sub.dispose(); await carrier.dispose(); await root.fiber.dispose(); });
  sub.start();
  if (loss === 'denied') {
    await assert.rejects(ready.promise, /denied/);
    assert.equal(pings, 2); assert.equal(opened, 1); assert.deepEqual(received, [1]); return;
  }
  await ready.promise;
  assert.deepEqual(received, [1, loss === 'twice' ? 3 : 2]); assert.equal(lost, 1); assert.equal(stream.signal.aborted, false);
});

// Exercise the carrier without mounting the native workspace supervisor. A
// healthy session/control baseline used to leave the workspace blank forever.
async function orphan(t, { error, reject, invalid, renew } = {}) {
  const ctx = fixture(), seen = [], follows = [];
  ctx.typert = carrierRegistry(['workspace/follow', 'session/control', 'session/list']);
  if (renew) {
    let view = 0;
    ctx.connection.rpc.call = async (_, action, data) => {
      if (action === 'attach') return { ok: true, value: { viewId: 'v' + ++view, baseHost: 'local' } };
      if (action === 'call' && data.viewId === 'v1') return { ok: false, error: { code: 'session-hosts/view-expired' } };
      return { ok: true };
    };
  }
  ctx.typert.remotes.get('workspace/follow').result = { create: () => ({ parse(frame) {
    if (frame.type !== 'baseline' && frame.type !== 'replace') throw Error('invalid');
    return frame;
  } }) };
  ctx.workspaces = { list: {
    getSnapshot: () => error ? { state: 'error', error } : { state: 'idle' },
    replaceBaseline: value => seen.push(value),
  } };
  const carrier = await installSessionCarrier(ctx, { fetch: async (_, init) => {
    const { endpoint } = JSON.parse(init.body).payload;
    if (endpoint === 'session/control') return new Response('{"type":"item","value":{"type":"baseline"}}\n{"type":"end"}\n');
    assert.equal(endpoint, 'workspace/follow');
    follows.push(init.signal);
    if (reject && (!renew || follows.length === 1)) return new Response(null, { status: 403 });
    const index = follows.length;
    return new Response(new ReadableStream({ start(controller) {
      const frame = { type: invalid ? 'delta' : 'baseline', value: index };
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'item', value: frame }) + '\n'));
      init.signal.addEventListener('abort', () => controller.close(), { once: true });
    } }));
  } });
  t.after(() => carrier.dispose());
  const control = () => Array.fromAsync(ctx.connection.rpc.open('/api', 'session/control', { args: {} }, t.signal));
  return { ctx, seen, follows, carrier, control };
}

test('missing workspace recovers once, yields to native ownership and stops on unload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const error = { code: 'gateway/internal', cause: { code: 'gateway/carrier-lost' } };
  const f = await orphan(t, { error });
  await Promise.all([f.control(), f.control()]);
  t.mock.timers.tick(501); await new Promise(setImmediate);
  assert.deepEqual(f.seen, [1]);
  const it = open(f.ctx, t.signal)[Symbol.asyncIterator]();
  assert.equal((await it.next()).value.value, 2);
  assert.equal(f.follows[0].aborted, true);
  await f.control(); t.mock.timers.tick(10000); await new Promise(setImmediate);
  assert.equal(f.follows.length, 2);
  await it.return(); t.mock.timers.tick(501); await new Promise(setImmediate);
  assert.deepEqual(f.seen, [1, 3]);
  await f.control(); await f.carrier.dispose();
  t.mock.timers.tick(10000); await new Promise(setImmediate);
  assert.equal(f.follows.length, 3);
  assert.equal(f.follows[2].aborted, true);
});

test('only a freshly authenticated replacement view supersedes a terminal refusal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await orphan(t, { reject: true, renew: true });
  await f.control(); t.mock.timers.tick(501); await new Promise(setImmediate);
  assert.deepEqual(f.seen, []);
  await f.control(); t.mock.timers.tick(11000); await new Promise(setImmediate);
  assert.equal(f.follows.length, 1);
  await f.ctx.connection.rpc.call('/api', 'session/list', { args: {} });
  assert.equal(f.carrier.viewId, 'v2');
  await f.control(); t.mock.timers.tick(501); await new Promise(setImmediate);
  assert.deepEqual(f.seen, [2]);
});

test('missing workspace never retries denial or invalid data on subsequent control baselines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const options of [{ error: { code: 'gateway/forbidden' } }, { reject: true }, { invalid: true }]) {
    const f = await orphan(t, options);
    for (let i = 0; i < 2; i++) {
      await f.control(); t.mock.timers.tick(11000); await new Promise(setImmediate);
    }
    assert.deepEqual(f.seen, []);
    assert.equal(f.follows.length, options.error ? 0 : 1);
    await f.carrier.dispose();
  }
});
