import test from 'node:test';
import assert from 'node:assert/strict';
import { FederatedGateway } from '../federated-gateway.js';
import { StreamQueue } from '../federated-streams.js';

const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const requestSchema = { type: 'object', properties: { sessionId: { type: 'string' }, workspaceId: { type: 'string' }, content: {} } };
function fixture(baseHost = 'local') {
  const calls = [], releases = [];
  const carrier = hostId => ({
    async call(endpoint, payload) {
      calls.push([hostId, endpoint, payload]);
      if (endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 'same', updatedAt: 0, running: false, blank: false, agentAvailable: true }] } };
      if (endpoint === 'session/fork') return { ok: true, value: { sessionId: 'child' } };
      return { ok: true, value: { accepted: true } };
    },
    async open(endpoint, _payload, signal) { return (async function* () {
      if (endpoint === 'session/follow') { yield { type: 'snapshot', header: { id: 'same' }, records: [{ type: 'event', event: { type: 'user/message', data: { text: 'same', sessionId: 'opaque' } } }] }; return; }
      if (endpoint === 'workspace/follow') yield { type: 'baseline', value: { items: [{ workspaceId: 'w', title: 'Desktop', path: 'C:/Desktop', sessionIds: ['same'], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }], archivedSessionIds: [], pinnedSessionIds: [] } };
      else if (endpoint === 'session/control') yield { type: 'baseline', value: { projections: { same: { asOfSeq: 0, values: { title: 'same' } } } } };
      else if (endpoint === '$events') { yield { type: 'ready', clientId: 'client-' + hostId, host: { home: 'C:/' } }; yield { type: 'waterfall', agentId: 'same', event: 'approval/request', eventId: 'event', request: { title: 'Keep unchanged' } }; }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    })(); },
  });
  const channels = { async retain(hostId) { const value = carrier(hostId); return { ...value, async release() { releases.push(hostId); } }; } };
  const gateway = new FederatedGateway({ local: () => carrier('local'), channels, baseHost,
    hosts: async () => [{ hostId: 'remote', name: 'Remote-PC', online: true }],
    descriptor: endpoint => ({ parameters: [{ wire: 'request', codec: { jsonSchema: requestSchema } }], result: { jsonSchema: endpoint === 'session/fork' ? { type: 'object', properties: { sessionId: { type: 'string' } } } : {} } }),
  });
  return { gateway, calls, releases };
}

test('same native identity on two computers routes independently without a selected computer', async () => {
  const { gateway, calls } = fixture();
  const id = gateway.identities.encode('remote', 'session', 'same');
  const original = { args: { request: { sessionId: id, content: { sessionId: id, text: id } } } };
  await gateway.call('session/prompt', original, owner.signal, owner);
  await gateway.call('session/cancel', { args: { request: { sessionId: 'same' } } }, owner.signal, owner);
  assert.equal(calls[0][0], 'remote'); assert.equal(calls[0][2].args.request.sessionId, 'same');
  assert.deepEqual(calls[0][2].args.request.content, original.args.request.content);
  assert.equal(calls[1][0], 'local');
});

test('native catalog sees both sessions and fork result belongs to the source computer', async () => {
  const { gateway } = fixture();
  const rows = await gateway.call('session/list', { args: { _request: {} } }, owner.signal, owner);
  const remoteId = gateway.identities.encode('remote', 'session', 'same');
  assert.deepEqual(rows.value.items.map(row => row.sessionId), ['same', remoteId]);
  const fork = await gateway.call('session/fork', { args: { request: { sessionId: remoteId } } }, owner.signal, owner);
  assert.equal(fork.value.sessionId, gateway.identities.encode('remote', 'session', 'child'));
});

test('model catalog chooses the local namespace and only falls back for a missing route on the same remote Host', async () => {
  const unavailable = { ok: false, error: { code: 'gateway/invocation-unavailable' } };
  const denied = { ok: false, error: { code: 'remote-access/denied' } };
  for (const [ownEndpoint, peerEndpoint] of [['session/modelCatalog', 'models/catalog'], ['models/catalog', 'session/modelCatalog']]) {
    const calls = [], releases = [];
    const make = (host, expected) => ({
      async call(endpoint, payload) {
        calls.push([host, endpoint]); assert.deepEqual(payload, { args: {} });
        if (host === 'denied') return denied;
        return endpoint === expected ? { ok: true, value: { host } } : unavailable;
      },
      release() { releases.push(host); },
    });
    const gateway = new FederatedGateway({ local: () => make('local', ownEndpoint), channels: { async retain(host) { return make(host, peerEndpoint); } }, descriptor: ep => ep === ownEndpoint ? {} : undefined });
    assert.deepEqual(await gateway.modelCatalog('s', owner.signal, owner), { ok: true, value: { host: 'local' } });
    assert.deepEqual(await gateway.modelCatalog(gateway.identities.encode('pc', 'session', 's'), owner.signal, owner), { ok: true, value: { host: 'pc' } });
    assert.equal(await gateway.modelCatalog(gateway.identities.encode('denied', 'session', 's'), owner.signal, owner), denied);
    assert.deepEqual(calls, [['local', ownEndpoint], ['pc', ownEndpoint], ['pc', peerEndpoint], ['denied', ownEndpoint]]);
    assert.deepEqual(releases, ['local', 'pc', 'denied']);
  }
});

test('history snapshot maps only the Session envelope and leaves message data untouched', async () => {
  const { gateway, releases } = fixture();
  const id = gateway.identities.encode('remote', 'session', 'same');
  const source = gateway.open('session/follow', { args: { request: { sessionId: id } } }, owner.signal, owner);
  const values = []; for await (const value of source) values.push(value);
  assert.equal(values[0].header.id, id);
  assert.deepEqual(values[0].records[0].event.data, { text: 'same', sessionId: 'opaque' });
  assert.deepEqual(releases, ['remote']);
});

test('remote follow backs off before opening and ends an accepted generation on disconnect', { timeout: 1500 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { gateway } = fixture();
  const id = gateway.identities.encode('remote', 'session', 'same');
  const errors = ['CONNECT_TIMEOUT', 'RPC_TIMEOUT', 'TRANSPORT_CLOSED', 'CONNECTION_REPLACED', 'CONNECTION_NOT_FOUND', 'CONNECTION_CLOSED',
    'TRANSPORT_SETUP_FAILED', 'P2P_FAILED', 'TURN_UNAVAILABLE', 'RELAY_UNAVAILABLE', 'SLOW_CONSUMER',
    'RTC_FAILED', 'RTC_CLOSED', 'RTC_NEGOTIATION_FAILED', 'RTC_SEND_TIMEOUT'];
  const fail = code => Object.assign(new Error(code), { code, isDSHRemoteError: true });
  let attempts = 0, releases = 0;
  gateway.status('remote', true);
  gateway.channels.retain = async host => {
    assert.equal(host, 'remote');
    const code = errors[attempts++];
    if (code === 'CONNECT_TIMEOUT') throw fail(code);
    return {
      async *open(endpoint, payload) {
        assert.equal(endpoint, 'session/follow'); assert.equal(payload.args.request.sessionId, 'same');
        if (code) throw fail(code);
        yield { type: 'snapshot', header: { id: 'same' }, records: [] };
        throw fail('HEALTH_TIMEOUT');
      },
      release() { releases++; },
    };
  };
  const stream = gateway.open('session/follow', { args: { request: { sessionId: id } } }, owner.signal, owner)[Symbol.asyncIterator]();
  const first = stream.next();
  for (const index of errors.keys()) {
    const delay = Math.min(500 * 2 ** index, 10000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(releases, index);
    t.mock.timers.tick(delay - 1); await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, index + 1); t.mock.timers.tick(1);
  }
  assert.equal((await first).value.header.id, id);
  const end = stream.next(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases, errors.length); t.mock.timers.tick(500);
  assert.equal((await end).done, true); assert.equal(attempts, errors.length + 1);
  assert.equal(gateway.statuses.get('remote'), true, 'a single follow failure must not fake an events outage');
});

test('follow never redials or requests a new generation on an explicitly terminal transport error', { timeout: 1500 }, async () => {
  for (const code of ['TRANSPORT_CLOSED', 'CONNECTION_REPLACED']) {
    for (const phase of ['dial', 'open', 'accepted']) {
      const { gateway } = fixture('remote'); let attempts = 0;
      const failure = Object.assign(new Error(code), { code, retryable: false });
      gateway.channels.retain = async () => {
        attempts++;
        if (phase === 'dial') throw failure;
        return { async *open() {
          if (phase === 'accepted') yield { type: 'snapshot' };
          if (phase === 'open') throw Object.assign(new Error('wrapped', { cause: failure }), { code });
          throw failure;
        } };
      };
      const stream = gateway.open('session/follow', { args: { request: { sessionId: 'same' } } }, owner.signal, owner);
      await assert.rejects(Array.fromAsync(stream), error => error.code === code && error.details.retryable === false);
      assert.equal(attempts, 1);
    }
  }
});

test('follow does not retry unknown, session, permission or argument errors, or local failures', { timeout: 1500 }, async () => {
  for (const code of ['session/not-found', 'gateway/forbidden', 'INVALID_MESSAGE', 'UNKNOWN', 'INTERNAL_ERROR', 'RTC_ABORTED', 'RTC_INVALID_STATE', 'HEALTH_TIMEOUT']) {
    const { gateway } = fixture(); let attempts = 0;
    const host = code === 'HEALTH_TIMEOUT' ? 'local' : 'remote';
    const id = gateway.identities.encode(host, 'session', 'same');
    const fail = () => { attempts++; throw Object.assign(new Error(code), { code }); };
    gateway.local = () => ({ open: fail });
    gateway.channels.retain = code === 'INVALID_MESSAGE' ? fail : async () => ({ open: fail });
    const stream = gateway.open('session/follow', { args: { request: { sessionId: id } } }, owner.signal, owner);
    await assert.rejects(Array.fromAsync(stream), { code }); assert.equal(attempts, 1);
  }
});

test('cancelling remote follow interrupts the retry delay and releases its lease', { timeout: 1500 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { gateway } = fixture('remote'), stop = new AbortController(); let attempts = 0, releases = 0;
  gateway.channels.retain = async () => ({
    open() { attempts++; throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); },
    release() { releases++; },
  });
  const pending = Array.fromAsync(gateway.open('session/follow', { args: { request: { sessionId: 'same' } } }, stop.signal, owner));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(releases, 1);
  stop.abort(); assert.deepEqual(await pending, []);
  t.mock.timers.tick(10000); assert.equal(attempts, 1);
});

test('native workspace and control streams receive one combined baseline', async () => {
  const { gateway } = fixture();
  for (const endpoint of ['workspace/follow', 'session/control']) {
    const stop = new AbortController();
    const iterator = gateway.open(endpoint, { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
    const first = (await iterator.next()).value;
    assert.equal(first.type, 'baseline');
    if (endpoint === 'workspace/follow') {
      let value = first.value;
      while (value.items.length < 2) value = (await iterator.next()).value.value;
      assert.deepEqual(value.items.map(row => row.title), ['Desktop', 'Desktop（Remote-PC）']);
    } else {
      const seen = new Set(Object.keys(first.value.projections));
      while (seen.size < 2) seen.add((await iterator.next()).value.sessionId);
    }
    stop.abort(); await iterator.return();
  }
});

test('current remote page keeps its exact native identity while adding local sessions', async () => {
  const { gateway, calls } = fixture('remote');
  const rows = await gateway.call('session/list', { args: { _request: {} } }, owner.signal, owner);
  assert.deepEqual(rows.value.items.map(row => row.sessionId), ['same', gateway.identities.encode('local', 'session', 'same')]);
  await gateway.call('session/prompt', { args: { request: { sessionId: 'same' } } }, owner.signal, owner);
  await gateway.call('session/prompt', { args: { request: { sessionId: gateway.identities.encode('local', 'session', 'same') } } }, owner.signal, owner);
  assert.deepEqual(calls.slice(-2).map(row => row[0]), ['remote', 'local']);
});

test('permission requests from two computers keep separate native bindings and reply routes', async () => {
  const { gateway, calls } = fixture();
  const stop = new AbortController(), iterator = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    const ready = (await iterator.next()).value;
    assert.equal(ready.type, 'ready');
    const frames = [(await iterator.next()).value, (await iterator.next()).value];
    assert.equal(new Set(frames.map(frame => frame.eventId)).size, 2);
    assert.deepEqual(frames.map(frame => frame.agentId).sort(), ['same', gateway.identities.encode('remote', 'session', 'same')].sort());
    const remote = frames.find(frame => frame.agentId !== 'same');
    assert.deepEqual(remote.request, { title: 'Keep unchanged' });
    const payload = { args: { clientId: ready.clientId, eventId: remote.eventId, outcome: { kind: 'next' } } };
    await assert.rejects(gateway.call('$events/result', payload, stop.signal, { ...owner }), /EVENT_CLIENT_UNAVAILABLE/);
    assert.deepEqual(calls.filter(row => row[1] === '$events/result'), []);
    await gateway.call('$events/result', payload, stop.signal, owner);
    assert.deepEqual(calls.find(row => row[1] === '$events/result'), ['remote', '$events/result', { args: { clientId: 'client-remote', eventId: 'event', outcome: { kind: 'next' } } }]);
  } finally { stop.abort(); await iterator.return(); }
});

test('remote control stream reconnects without replacing the local generation', { timeout: 2000 }, async () => {
  const { gateway } = fixture(); let generations = 0;
  gateway.channels.retain = async () => ({
    call: async () => ({ ok: true, value: {} }), release: async () => {},
    open(_endpoint, _payload, signal) { return (async function* () {
      generations++; yield { type: 'baseline', value: { projections: { same: { asOfSeq: generations, values: { title: 'generation ' + generations } } } } };
      if (generations === 1) throw new Error('synthetic transport loss');
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    })(); },
  });
  const stop = new AbortController(), iterator = gateway.open('session/control', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    assert.equal((await iterator.next()).value.type, 'baseline');
    let recovered;
    for (;;) { const frame = (await iterator.next()).value; if (frame.sessionId?.startsWith('dsh-peer:') && frame.seq === 2) { recovered = frame; break; } }
    assert.equal(recovered.changes[0].val, 'generation 2'); assert.equal(generations, 2);
    // Event readiness owns the online edge; a control baseline alone must
    // not trigger history recovery before permission delivery is ready.
    assert.equal(gateway.statuses.get('remote'), false);
  } finally { stop.abort(); await iterator.return(); }
});

test('a terminal workspace feed failure is observable without retrying permission denial', { timeout: 1500 }, async () => {
  const { gateway } = fixture(); let opened = 0;
  const denial = Object.assign(new Error('sensitive host detail must not enter diagnostics'), { isDSHRemoteError: true, code: 'gateway/forbidden' });
  gateway.channels.retain = async () => ({
    release: async () => {},
    open() { return (async function* () { opened++; throw denial; })(); },
  });
  const stop = new AbortController(), iterator = gateway.openHost({ hostId: 'remote' }, 'workspace/follow', { args: {} }, stop.signal, owner);
  try {
    await assert.rejects(iterator.next(), error => error === denial);
    assert.equal(opened, 1);
    const state = gateway.streamStates.get('remote').get('workspace/follow');
    assert.equal(state.state, 'failed'); assert.equal(state.code, 'gateway/forbidden');
    assert.doesNotMatch(JSON.stringify(state), /sensitive|detail/);
  } finally { stop.abort(); await iterator.return(); }
});

test('slow remote catalog never delays the local native session list', { timeout: 500 }, async () => {
  const { gateway } = fixture();
  gateway.hosts = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const result = await gateway.call('session/list', { args: { _request: {} } }, owner.signal, owner);
  assert.deepEqual(result.value.items.map(row => row.sessionId), ['same']);
});

test('pending remote discovery never delays local native baseline or ready frame', { timeout: 500 }, async () => {
  const { gateway } = fixture();
  gateway.hosts = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  for (const endpoint of ['$events', 'workspace/follow', 'session/control']) {
    const stop = new AbortController(), iterator = gateway.open(endpoint, { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
    try { assert.equal((await iterator.next()).value.type, endpoint === '$events' ? 'ready' : 'baseline'); }
    finally { stop.abort(); await iterator.return(); }
  }
});

test('three subscriptions share one discovery timer, replay known peers and stop on last exit or view abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = new AbortController(), stops = Array.from({ length: 3 }, () => new AbortController());
  let polls = 0;
  const gateway = new FederatedGateway({ lifetime: view.signal, hosts: async () => [{ hostId: 'pc' + ++polls, online: false }] });
  const streams = stops.map(stop => gateway.participants(stop.signal));
  for (const stream of streams) {
    assert.equal((await stream.next()).value.hostId, 'local');
    assert.equal((await stream.next()).value.hostId, 'pc1');
  }
  assert.equal(polls, 1);
  const next = streams.map(stream => stream.next());
  t.mock.timers.tick(4999); assert.equal(polls, 1);
  t.mock.timers.tick(1);
  assert.deepEqual((await Promise.all(next)).map(x => x.value.hostId), ['pc2', 'pc2', 'pc2']);
  await streams[0].return(); const remaining = streams.slice(1).map(stream => stream.next());
  t.mock.timers.tick(5000); await Promise.all(remaining); assert.equal(polls, 3);
  await Promise.all(streams.slice(1).map(stream => stream.return()));
  t.mock.timers.tick(20000); assert.equal(polls, 3); assert.equal(gateway.discovery, undefined);
  const again = gateway.participants(owner.signal);
  await again.next(); await again.next(); const done = again.next(); view.abort();
  assert.equal((await done).done, true); t.mock.timers.tick(20000); assert.equal(polls, 4);
});

test('discovery recovers from ignored timeout and keeps the last successful result only on failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expiry = new AbortController(), late = Promise.withResolvers(), stop = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => expiry.signal.aborted ? new AbortController().signal : expiry.signal);
  let polls = 0;
  const gateway = new FederatedGateway({ hosts: async () => {
    if (++polls === 1) return late.promise;
    if (polls === 2) return [{ hostId: 'pc', name: 'current' }];
    if (polls === 3) throw new Error('temporary outage');
    return [];
  } });
  const stream = gateway.participants(stop.signal), tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    await stream.next(); const first = stream.next(); await tick();
    expiry.abort(); await tick();
    t.mock.timers.tick(5000); await tick(); assert.equal(polls, 2);
    assert.equal((await first).value.hostId, 'pc');
    late.resolve([{ hostId: 'pc', name: 'stale' }]); await tick(); assert.equal(gateway.hostNames.get('pc'), 'current');
    t.mock.timers.tick(5000); await tick(); assert.equal(polls, 3);
    assert.equal(gateway.discovery.hosts[0]?.hostId, 'pc');
    const joined = gateway.participants(stop.signal); await joined.next(); assert.equal((await joined.next()).value.hostId, 'pc'); await joined.return();
    t.mock.timers.tick(5000); await tick(); assert.deepEqual(gateway.discovery.hosts, []);
  } finally { stop.abort(); late.resolve([]); await stream.return(); }
});

test('list exposure survives failed addition and removal writes until a successful removal', async () => {
  const { gateway } = fixture();
  const row = { sessionId: 's', running: false }, id = gateway.identities.encode('remote', 'session', 's');
  const deliver = summaries => gateway.events.deliver({ hostId: 'remote', summaries }, owner.signal);
  const failed = deliver([{ ...row, sessionId: id }]); failed.next(); failed.return();
  gateway.catalogs.set('remote', [row]); gateway.hosts = async () => [];
  assert.equal((await gateway.list({}, owner.signal, owner)).value.items.at(-1).sessionId, id);
  assert.equal(gateway.events.publishedCatalogs.get('remote').size, 0);
  const removal = deliver([]); assert.deepEqual(removal.next().value?.args, [id]); removal.return();
  assert.deepEqual([...deliver([])], [{ type: 'emit', event: 'api-session/removed', args: [id] }]);
  assert.deepEqual([...deliver([])], []);
});

test('a replacement invalidates the previous catalog before stalled upstream cleanup', async () => {
  const { gateway } = fixture(), cleanup = Promise.withResolvers(), reads = [];
  let opens = 0;
  const tick = () => new Promise(resolve => setImmediate(resolve));
  gateway.channels.retain = async () => ({
    async *open(_, __, signal) {
      const current = ++opens;
      try { yield { type: 'ready', clientId: 'remote' }; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); }
      finally { if (current === 1) await cleanup.promise; }
    },
    call() { const read = Promise.withResolvers(); reads.push(read); return read.promise; },
  });
  const open = () => gateway.open('$events', {}, owner.signal, owner)[Symbol.asyncIterator]();
  const first = open(), next = open();
  try {
    await first.next(); await tick(); assert.equal(reads.length, 1);
    await next.next(); await tick(); assert.equal(opens, 2); assert.equal(reads.length, 2);
    reads[0].resolve({ ok: true, value: { items: [{ sessionId: 'old' }] } }); await tick();
    assert.equal(gateway.catalogs.has('remote'), false); assert.equal(gateway.freshCatalogs.has('remote'), false);
    cleanup.resolve(); await first.return();
    reads[1].resolve({ ok: true, value: { items: [{ sessionId: 'new' }] } }); await tick();
    assert.equal(gateway.catalogs.get('remote')[0].sessionId, 'new'); assert.equal(gateway.freshCatalogs.has('remote'), true);
  } finally {
    cleanup.resolve(); for (const read of reads) read.resolve({ ok: true, value: { items: [] } });
    await Promise.all([first.return(), next.return()]);
  }
});

test('a status acknowledged after disconnect is reconciled against the list fallback, not just event history', async () => {
  const { gateway } = fixture(), id = gateway.identities.encode('remote', 'session', 's');
  const row = { sessionId: 's', running: false, agentAvailable: true };
  const snapshot = running => [...gateway.events.deliver({ hostId: 'remote', summaries: [{ ...row, sessionId: id, running }] }, owner.signal)];
  gateway.hosts = async () => []; gateway.catalogs.set('remote', [row]); gateway.status('remote', true);
  snapshot(false);
  const notification = gateway.events.notification('remote', { type: 'emit', event: 'api-session/status', args: ['s', true] });
  const writing = gateway.events.deliver({ hostId: 'remote', notification }, owner.signal);
  writing.next(); gateway.status('remote', false); writing.next();
  const fallback = (await gateway.list({}, owner.signal, owner)).value.items.at(-1);
  const correction = snapshot(true);
  assert.deepEqual(correction.map(frame => frame.args), fallback.running ? [] : [[id, true]]);
  assert.deepEqual(snapshot(true), []);
  assert.deepEqual(snapshot(false).map(frame => frame.args), [[id, false]]);
  assert.deepEqual(snapshot(false), []);
});

test('a view commits only written catalog deltas across entire $events generations', { timeout: 3000 }, async () => {
  const row = sessionId => ({ sessionId, running: false, updatedAt: 1, agentAvailable: true, blank: false });
  const rows = Array.from({ length: 998 }, (_, i) => row('s' + i));
  const make = () => {
    const stop = new AbortController(), events = new StreamQueue();
    const gateway = new FederatedGateway({ lifetime: stop.signal, hosts: async () => [], local: () => ({
      async *open(_, __, signal) { yield { type: 'ready', clientId: 'local' }; yield* events.iterate(signal); },
    }) });
    const open = async () => {
      const iterator = gateway.open('$events', { args: {} }, owner.signal, owner)[Symbol.asyncIterator]();
      assert.equal((await iterator.next()).value.type, 'ready'); return iterator;
    };
    const snapshot = async (stream, items) => {
      gateway.events.publishCatalog('pc', items);
      events.push({ type: 'emit', event: 'marker', args: [] });
      const delivered = [];
      for (;;) {
        const { value } = await stream.next();
        if (value.event === 'marker') return delivered;
        delivered.push([value.event, ...value.args]);
      }
    };
    return { gateway, stop, open, snapshot };
  };
  const { gateway, open, stop, snapshot } = make();
  let stream = await open();
  try {
    assert.equal((await snapshot(stream, rows)).length, 998); await stream.return();
    stream = await open(); assert.deepEqual(await snapshot(stream, structuredClone(rows)), []);
    const changed = { ...rows[1], running: true, updatedAt: 2, projections: { kind: 'cached', values: { title: 'new title' } } };
    const edited = [changed, ...rows.slice(2), row('new')];
    await stream.return(); stream = await open();
    assert.deepEqual(await snapshot(stream, edited), [
      ['api-session/removed', 's0'], ['api-session/activity', 's1', 2], ['api-session/status', 's1', true],
      ['api-session/added', changed], ['api-session/added', row('new')],
    ]);
    const extra = [...edited, row('written'), row('failed')];
    gateway.events.publishCatalog('pc', extra);
    assert.equal((await stream.next()).value.args[0].sessionId, 'written');
    assert.equal((await stream.next()).value.args[0].sessionId, 'failed');
    await stream.return(); // send failed, so for-await closes instead of requesting another frame
    stream = await open(); assert.deepEqual(await snapshot(stream, extra), [['api-session/added', row('failed')]]);
    gateway.events.publishCatalog('pc', edited);
    assert.deepEqual((await stream.next()).value.args, ['written']);
    const replacement = await open(); await stream.return(); stream = replacement;
    assert.deepEqual(await snapshot(stream, edited), [['api-session/removed', 'written'], ['api-session/removed', 'failed']]);
    const nextView = make(), fresh = await nextView.open();
    try { assert.equal((await nextView.snapshot(fresh, rows)).length, 998); }
    finally { nextView.stop.abort(); await fresh.return(); }
  } finally { stop.abort(); await stream.return(); }
  assert.equal(gateway.events.publishedCatalogs.size, 0); assert.equal(gateway.events.clients.size, 0);
});

test('live add, activity and removal supersede a stale in-flight list and survive its cached replay', async () => {
  const { gateway } = fixture(), pending = Promise.withResolvers(), started = Promise.withResolvers();
  gateway.channels.retain = async () => ({ call: () => { started.resolve(); return pending.promise; } });
  const loading = gateway.refreshCatalog('remote', { args: {} }, owner); await started.promise;
  const emit = (event, ...args) => gateway.events.notification('remote', { type: 'emit', event: 'api-session/' + event, args });
  emit('removed', 'gone'); emit('added', { sessionId: 'new', updatedAt: 4 }); emit('activity', 'new', 6); emit('activity', 'old', 5);
  pending.resolve({ ok: true, value: { items: [{ sessionId: 'gone' }, { sessionId: 'old', updatedAt: 1 }] } });
  assert.equal(await loading, true);
  gateway.hosts = async () => [];
  const response = await gateway.list({ args: {} }, owner.signal, owner);
  assert.deepEqual(response.value.items.slice(1), ['old', 'new'].map((key, i) => ({ sessionId: gateway.identities.encode('remote', 'session', key), updatedAt: 5 + i })));
});

test('offline base Host and failed device discovery cannot block local list or event readiness', { timeout: 1000 }, async () => {
  const { gateway } = fixture('remote');
  gateway.hosts = async () => { throw new Error('DISCOVERY_OFFLINE'); };
  const list = await gateway.call('session/list', { args: { _request: {} } }, owner.signal, owner);
  assert.equal(list.ok, true);
  assert.deepEqual(list.value.items.map(row => row.sessionId), [gateway.identities.encode('local', 'session', 'same')]);
  const stop = new AbortController(), iterator = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try { assert.equal((await iterator.next()).value.type, 'ready'); }
  finally { stop.abort(); await iterator.return(); }
});

test('projection identities and workspace mutation replies retain their owning computer', async () => {
  const { gateway } = fixture();
  const projectionSchema = { type: 'object', properties: { values: { type: 'object', properties: { subagentCatalog: { type: 'array', items: { type: 'object', properties: { sessionId: { type: 'string' }, parentSessionId: { type: 'string' } } } } } } } };
  const original = gateway.descriptor;
  gateway.descriptor = endpoint => endpoint === 'session/projections' ? { result: { jsonSchema: projectionSchema } } : original(endpoint);
  const snapshot = gateway.frame({ hostId: 'remote' }, 'session/follow', { type: 'snapshot', header: { id: 'same' }, records: [], projections: { asOfSeq: 3, values: { subagentCatalog: [{ sessionId: 'child', parentSessionId: 'same' }] } } });
  assert.equal(snapshot.projections.values.subagentCatalog[0].sessionId, gateway.identities.encode('remote', 'session', 'child'));
  gateway.hostNames.set('remote', 'Remote-PC');
  const renamed = gateway.result('remote', 'workspace/rename', { workspace: { workspaceId: 'w', title: 'New name', sessionIds: [] } }, { result: { jsonSchema: { type: 'object', properties: { workspace: { type: 'object', properties: { workspaceId: { type: 'string' } } } } } } });
  assert.equal(renamed.workspace.title, 'New name（Remote-PC）');
});

test('native subagent IDs agree across projections, control, follow, catalog and status events', { timeout: 1500 }, async t => {
  const { gateway } = fixture();
  const parentId = 'dsh-peer:["remote","session","same"]', childId = 'dsh-peer:["remote","session","child"]';
  const payload = { args: { request: { sessionId: parentId } } };
  const external = { id: 'external-job', mode: 'external', name: 'External', sessionId: 'opaque' };
  const values = { subagentCatalog: [{ id: 'child', mode: 'continuable', name: 'Worker' }, external], opaque: { id: 'child' } };
  const baseline = { asOfSeq: 4, values }, hints = { kind: 'cached', ...baseline };
  const mappedValues = { ...values, subagentCatalog: [{ ...values.subagentCatalog[0], id: childId }, external] };
  const original = gateway.descriptor;
  gateway.descriptor = endpoint => endpoint === 'session/projections' ? { ...original(endpoint), result: { jsonSchema: { type: 'object', properties: { values: { type: 'object', properties: {
    subagentCatalog: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, sessionId: { type: 'string' } } } },
    opaque: { type: 'object', properties: { id: { type: 'string' } } },
  } } } } } } : original(endpoint);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const events = new StreamQueue();
  let projections = baseline;
  gateway.channels.retain = async () => ({
    async call(endpoint, request) {
      if (endpoint === 'session/projections') {
        assert.deepEqual(request.args.request, { sessionId: 'same' });
        return { ok: true, value: projections };
      }
      assert.equal(endpoint, 'session/list');
      return { ok: true, value: { items: [{ sessionId: 'same', projections: hints }, { sessionId: 'child', parentSessionId: 'same' }] } };
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint === 'session/follow') {
        yield { type: 'snapshot', header: { id: 'same' }, records: [], projections: baseline };
      } else if (endpoint === 'session/control') {
        yield { type: 'baseline', value: { projections: { same: baseline } } };
        yield { type: 'projection', sessionId: 'same', seq: 5, changes: [{ key: 'subagentCatalog', val: values.subagentCatalog }] };
        yield* new StreamQueue().iterate(signal);
      } else if (endpoint === '$events') {
        yield { type: 'ready', clientId: 'remote-client' };
        yield* events.iterate(signal);
      }
    },
  });

  const readProjections = async () => (await gateway.call('session/projections', payload, stop.signal, owner)).value;
  assert.deepEqual(await readProjections(), { asOfSeq: 4, values: mappedValues });
  projections = hints;
  assert.deepEqual(await readProjections(), { kind: 'cached', asOfSeq: 4, values: mappedValues });
  projections = null;
  assert.equal(await readProjections(), null);

  const [follow] = await Array.fromAsync(gateway.open('session/follow', payload, stop.signal, owner));
  assert.deepEqual(follow.projections, { asOfSeq: 4, values: mappedValues });
  const control = gateway.open('session/control', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  const published = (await control.next()).value.value.projections[parentId];
  if (published) assert.deepEqual(published, { asOfSeq: 4, values: mappedValues });
  let update;
  do {
    update = (await control.next()).value;
    assert.equal(update.sessionId, parentId);
    assert.deepEqual(update.changes.find(change => change.key === 'subagentCatalog').val, mappedValues.subagentCatalog);
  } while (update.seq !== 5);

  const { value: list } = await gateway.call('session/list', { args: { _request: {} } }, stop.signal, owner);
  assert.deepEqual(list.items.find(row => row.sessionId === parentId).projections, { ...hints, values: mappedValues });
  assert.equal(list.items.find(row => row.sessionId === childId).parentSessionId, parentId);

  events.push({ type: 'emit', event: 'api-session/status', args: ['child', true] });
  const notifications = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    let status;
    do { status = (await notifications.next()).value; } while (status && status.event !== 'api-session/status');
    assert.deepEqual(status?.args, [childId, true]);
  } finally { stop.abort(); await Promise.all([control.return(), notifications.return()]); }
});

test('a remote event carrier becoming ready loads its catalog even after the initial list has returned', { timeout: 1500 }, async () => {
  const { gateway, calls } = fixture();
  const stop = new AbortController();
  const iterator = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    assert.equal((await iterator.next()).value.type, 'ready');
    let found = false;
    const deadline = setTimeout(() => stop.abort(), 600);
    try {
      for (let index = 0; index < 5; index++) {
        const next = await iterator.next();
        if (next.done) break;
        if (next.value?.event === 'api-session/added') { found = true; break; }
      }
    } finally { clearTimeout(deadline); }
    assert.equal(found, true);
    assert.equal(calls.some(row => row[0] === 'remote' && row[1] === 'session/list'), true);
  } finally { stop.abort(); await iterator.return(); }
});

test('a ready remote event carrier loads its sessions even when device presence says offline', { timeout: 1500 }, async () => {
  const { gateway, calls } = fixture();
  let discovered = 0;
  gateway.hosts = async () => [{ hostId: 'remote', name: 'Remote-PC', online: discovered++ === 0 }];
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 800);
  const iterator = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    let found = false;
    for await (const frame of iterator) if (frame.event === 'api-session/added' && frame.args[0].sessionId.startsWith('dsh-peer:')) { found = true; break; }
    assert.equal(found, true, 'a live authenticated carrier must not lose its session catalog to transient presence');
    assert.equal(calls.some(row => row[0] === 'remote' && row[1] === 'session/list'), true);
  } finally { clearTimeout(timer); stop.abort(); await iterator.return(); }
});

test('live remote status wins over an in-flight catalog and cached replays until the next fresh snapshot', { timeout: 1500 }, async t => {
  const { gateway } = fixture(), events = new StreamQueue(), reads = new StreamQueue();
  const pending = new Set();
  const childId = gateway.identities.encode('remote', 'session', 'same');
  const original = gateway.channels.retain.bind(gateway.channels);
  gateway.channels.retain = async (...args) => {
    const channel = await original(...args);
    return { ...channel, async call() {
      const response = Promise.withResolvers();
      pending.add(response);
      reads.push(response);
      try { return await response.promise; } finally { pending.delete(response); }
    }, async *open(_endpoint, _payload, signal) {
      yield { type: 'ready', clientId: 'remote-client' };
      yield* events.iterate(signal);
    } };
  };
  const payload = { args: { _request: {} } }, stop = new AbortController();
  t.after(() => stop.abort());
  const snapshots = reads.iterate(stop.signal);
  const notifications = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  const snapshot = running => ({ ok: true, value: { items: [{ sessionId: 'same', running, updatedAt: 7 }] } });
  const sendStatus = async running => {
    events.push({ type: 'emit', event: 'api-session/status', args: ['same', running] });
    let frame;
    do { frame = (await notifications.next()).value; } while (frame && frame.event !== 'api-session/status');
    assert.deepEqual(frame?.args, [childId, running]);
  };
  const list = () => gateway.call('session/list', payload, stop.signal, owner);
  let initial;
  try {
    assert.equal((await notifications.next()).value.type, 'ready');
    const first = (await snapshots.next()).value;
    initial = list();
    await sendStatus(true);
    first.resolve(snapshot(false));
    const added = (await notifications.next()).value;
    assert.deepEqual(added, { type: 'emit', event: 'api-session/added', args: [{ sessionId: childId, running: true, updatedAt: 7 }] });
    assert.equal((await initial).value.items.find(row => row.sessionId === childId).running, true);

    const cached = list();
    const second = (await snapshots.next()).value;
    const cachedRows = (await cached).value.items;
    assert.equal(cachedRows.find(row => row.sessionId === childId).running, true);
    assert.equal(cachedRows.find(row => row.sessionId === 'same').running, false);
    await sendStatus(false);
    second.resolve(snapshot(true));
    assert.equal((await notifications.next()).value.args[0].running, false);
    await gateway.catalogInflight;

    const fresh = list();
    (await snapshots.next()).value.resolve(snapshot(true));
    assert.deepEqual((await notifications.next()).value, { type: 'emit', event: 'api-session/status', args: [childId, true] });
    assert.equal((await notifications.next()).value.args[0].running, true);
    assert.equal((await fresh).value.items.find(row => row.sessionId === childId).running, true);
  } finally {
    for (const response of pending) response.resolve(snapshot(false));
    stop.abort(); await notifications.return(); await initial?.catch(() => {});
  }
});

test('a new generation cannot lose a delivered status to cached list fallback or a stale pending read', async () => {
  const { gateway } = fixture(), id = gateway.identities.encode('remote', 'session', 'same');
  const events = new StreamQueue(), old = Promise.withResolvers(), started = Promise.withResolvers();
  let slow = false;
  gateway.channels.retain = async () => ({
    async *open(_, __, signal) { yield { type: 'ready', clientId: 'pc' }; yield* events.iterate(signal); },
    async call() {
      if (slow) { started.resolve(); return old.promise; }
      return { ok: true, value: { items: [{ sessionId: 'same', running: false, agentAvailable: true }] } };
    },
  });
  const stop = new AbortController();
  const stream = gateway.open('$events', {}, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    while ((await stream.next()).value.event !== 'api-session/added') {}
    events.push({ type: 'emit', event: 'api-session/status', args: ['same', true] });
    events.push({ type: 'emit', event: 'api-session/error', args: ['same', 'marker'] });
    assert.equal((await stream.next()).value.event, 'api-session/status');
    assert.equal((await stream.next()).value.event, 'api-session/error');
    slow = true; const stale = gateway.refreshCatalog('remote', {}, owner); await started.promise;
    stop.abort(); await stream.return();
    old.resolve({ ok: true, value: { items: [] } }); assert.equal(await stale, false);
    gateway.hosts = async () => []; gateway.status('remote', false);
    const result = await gateway.list({}, owner.signal, owner);
    assert.equal(result.value.items.find(row => row.sessionId === id).running, true);
  } finally { old.resolve(); stop.abort(); await stream.return(); }
});

test('disconnect discards status from the old Host generation and ignores its late catalog reply', { timeout: 1500 }, async () => {
  const { gateway } = fixture(), response = Promise.withResolvers(), started = Promise.withResolvers();
  const original = gateway.channels.retain.bind(gateway.channels);
  let stale = false;
  gateway.channels.retain = async (...args) => {
    const channel = await original(...args);
    return { ...channel, async call(...args) {
      if (!stale) return channel.call(...args);
      started.resolve(); return response.promise;
    } };
  };
  const payload = { args: { _request: {} } }, id = gateway.identities.encode('remote', 'session', 'same');
  const list = () => gateway.call('session/list', payload, owner.signal, owner);
  await list();
  gateway.status('remote', true);
  await gateway.refreshCatalog('remote', payload, owner);
  assert.equal(gateway.freshCatalogs.has('remote'), true);
  stale = true;
  const interrupted = gateway.refreshCatalog('remote', payload, owner);
  await started.promise;
  gateway.events.notification('remote', { type: 'emit', event: 'api-session/status', args: ['same', true] });
  gateway.status('remote', false);
  assert.equal(gateway.catalogs.has('remote'), true, 'navigation can retain the old rows');
  gateway.status('remote', true);
  response.resolve({ ok: true, value: { items: [{ sessionId: 'same', running: true, updatedAt: 9 }] } });
  assert.equal(await interrupted, false);
  assert.equal(gateway.freshCatalogs.has('remote'), false, 'a reconnect and late old snapshot do not validate cached rows');
  gateway.status('remote', false);
  gateway.hosts = async () => [];
  assert.equal((await list()).value.items.find(row => row.sessionId === id).running, false);
});

test('a transient remote catalog failure retries while its event carrier stays ready', { timeout: 2200 }, async () => {
  const { gateway } = fixture();
  const retain = gateway.channels.retain.bind(gateway.channels);
  let attempts = 0;
  gateway.channels.retain = async (...args) => {
    const channel = await retain(...args), call = channel.call;
    return { ...channel, async call(endpoint, ...rest) {
      if (endpoint === 'session/list' && ++attempts === 1) throw new Error('synthetic metadata read failure');
      return call(endpoint, ...rest);
    } };
  };
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 1400);
  const iterator = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    let found = false;
    for await (const frame of iterator) if (frame.event === 'api-session/added') { found = true; break; }
    assert.equal(found, true, 'the existing ready stream must publish a retried catalog without reconnecting');
    assert.equal(attempts, 2);
  } finally { clearTimeout(timer); stop.abort(); await iterator.return(); }
});

test('closing events does not wait for a shared slow catalog read', { timeout: 1000 }, async () => {
  const { gateway } = fixture(), read = Promise.withResolvers(), started = Promise.withResolvers();
  const retain = gateway.channels.retain.bind(gateway.channels);
  gateway.channels.retain = async (...args) => {
    const channel = await retain(...args), call = channel.call;
    return { ...channel, async call(endpoint, ...rest) {
      if (endpoint === 'session/list') { started.resolve(); return read.promise; }
      return call(endpoint, ...rest);
    } };
  };
  const stop = new AbortController(), iterator = gateway.open('$events', { args: {} }, stop.signal, owner)[Symbol.asyncIterator]();
  try {
    await iterator.next(); await started.promise; stop.abort();
    const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), 150);
    let closed;
    try { closed = await Promise.race([iterator.return().then(() => true), new Promise(resolve => deadline.signal.addEventListener('abort', () => resolve(false), { once: true }))]); }
    finally { clearTimeout(timer); }
    assert.equal(closed, true, 'tab events must cancel promptly even while a catalog read is shared');
  } finally { read.resolve({ ok: true, value: { items: [] } }); stop.abort(); await iterator.return(); }
});

test('non-owner cannot invoke or subscribe through the aggregate carrier', async () => {
  const { gateway, calls } = fixture();
  const member = { ...owner, principal: { kind: 'member' } };
  await assert.rejects(gateway.call('session/list', { args: {} }, owner.signal, member), /OWNER_REQUIRED/);
  await assert.rejects(gateway.open('session/control', { args: {} }, owner.signal, member)[Symbol.asyncIterator]().next(), /OWNER_REQUIRED/);
  assert.deepEqual(calls, []);
});

test('summary normalizes only remote ds-harness-remote archived-trimmed projections while preserving native blocks', () => {
  const { gateway } = fixture();
  const sequenced = { kind: 'sequenced', asOfSeq: 7, values: { title: 'Live' } };
  const cached = { kind: 'cached', asOfSeq: 4, values: { title: 'Cold' } };
  assert.deepEqual(gateway.summary('remote', { sessionId: 's1', projections: sequenced }).projections, sequenced);
  assert.deepEqual(gateway.summary('remote', { sessionId: 's2', projections: cached }).projections, cached);
  // Matches ds-harness-remote stripArchivedSessionProjections output:
  // with valid asOfSeq -> native hintsOf('cached', ...); without asOfSeq -> title hint only (no fabricated -1); empty -> omitted
  assert.deepEqual(gateway.summary('remote', { sessionId: 's3', projections: { asOfSeq: 3, values: { title: 'Archived' } } }).projections, { kind: 'cached', asOfSeq: 3, values: { title: 'Archived' } });
  const noSeq = gateway.summary('remote', { sessionId: 's4', projections: { values: { title: 'Archived No Seq' } } });
  assert.equal('projections' in noSeq, false);
  assert.equal(noSeq.title, 'Archived No Seq');
  assert.equal('projections' in gateway.summary('remote', { sessionId: 's5', projections: { values: {} } }), false);
  // Local rows and non-archived native/invalid blocks are NEVER silently rewritten to cached
  const localTrimmed = { asOfSeq: 3, values: { title: 'Local' } };
  assert.deepEqual(gateway.summary('local', { sessionId: 'l1', projections: localTrimmed }).projections, localTrimmed);
  const badSequenced = { kind: 'sequenced', asOfSeq: 'bad', values: { title: 'Invalid' } };
  assert.deepEqual(gateway.summary('remote', { sessionId: 's7', projections: badSequenced }).projections, badSequenced);
  const deferred = { kind: 'migration-required', values: { title: 'Deferred' } };
  assert.deepEqual(gateway.summary('remote', { sessionId: 's8', projections: deferred }).projections, deferred);
});

test('refreshCatalog publishes only incremental deltas across repeated refreshes and reconnects', { timeout: 2500 }, async t => {
  const { gateway } = fixture();
  const events = new StreamQueue();
  let remoteItems = [
    { sessionId: 's1', updatedAt: 10, running: false, blank: false, agentAvailable: false, projections: { asOfSeq: 2, values: { title: 'Archived One' } } },
    { sessionId: 's2', updatedAt: 20, running: false, blank: false, agentAvailable: true, projections: { kind: 'sequenced', asOfSeq: 5, values: { title: 'Active Two' } } },
  ];
  let generation = 0;
  let dropRemote;
  gateway.channels.retain = async () => ({
    async call(endpoint) {
      if (endpoint === 'session/list') return { ok: true, value: { items: remoteItems.map(item => ({ ...item })) } };
      return { ok: true, value: {} };
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint !== '$events') return;
      const current = ++generation;
      yield { type: 'ready', clientId: `remote-${current}`, host: { home: 'C:/' } };
      if (current === 1) {
        const drop = new AbortController();
        dropRemote = () => drop.abort();
        yield* events.iterate(AbortSignal.any([signal, drop.signal]));
        if (drop.signal.aborted) throw new Error('synthetic remote disconnect');
        return;
      }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    release: async () => {},
  });

  const stop = new AbortController();
  t.after(() => stop.abort());
  const received = [];
  let wake;
  const pump = (async () => {
    for await (const frame of gateway.open('$events', { args: {} }, stop.signal, owner)) {
      received.push(frame);
      wake?.();
      wake = undefined;
    }
  })();
  const waitFor = async (predicate, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Timed out waiting for event condition');
      await new Promise(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve(); }, Math.min(remaining, 25));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  };
  const added = () => received.filter(frame => frame.event === 'api-session/added').map(frame => frame.args[0]);
  const s1Id = gateway.identities.encode('remote', 'session', 's1');
  const s2Id = gateway.identities.encode('remote', 'session', 's2');
  const s3Id = gateway.identities.encode('remote', 'session', 's3');

  try {
    // 1. Cold start emits both remote sessions once, with normalized kind: 'cached' on s1
    await waitFor(() => added().length === 2);
    assert.deepEqual(added().map(s => s.sessionId), [s1Id, s2Id]);
    assert.deepEqual(added()[0].projections, { kind: 'cached', asOfSeq: 2, values: { title: 'Archived One' } });
    assert.deepEqual(added()[1].projections, { kind: 'sequenced', asOfSeq: 5, values: { title: 'Active Two' } });

    // 2. Repeated session/list with identical catalog emits ZERO redundant api-session/added frames
    const list1 = await gateway.call('session/list', { args: { _request: {} } }, stop.signal, owner);
    assert.equal(list1.value.items.find(row => row.sessionId === s1Id).projections.kind, 'cached');
    await gateway.catalogInflight;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(added().length, 2, 'identical catalog refresh must not re-emit unchanged sessions');

    // 3. Live status flips s2 -> running:true; then remote disconnects and reconnects with s2 finished (running:false) + new s3
    events.push({ type: 'emit', event: 'api-session/status', args: ['s2', true] });
    await waitFor(() => received.some(frame => frame.event === 'api-session/status' && frame.args[0] === s2Id && frame.args[1] === true));
    remoteItems = [
      remoteItems[0], // unchanged s1 must NOT be re-emitted after reconnect
      remoteItems[1], // s2 returned to running:false while offline -> MUST reconcile because live status invalidated it
      { sessionId: 's3', updatedAt: 30, running: false, blank: true, agentAvailable: true },
    ];
    dropRemote();
    await waitFor(() => added().length === 3, 1500);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(added().length, 3, 'only the new session needs a summary; status updates the resident session');
    assert.equal(added()[2].sessionId, s3Id);
    assert.deepEqual(received.filter(frame => frame.event === 'api-session/status').map(frame => frame.args), [[s2Id, true], [s2Id, false]]);
  } finally {
    stop.abort();
    await pump;
  }
});
