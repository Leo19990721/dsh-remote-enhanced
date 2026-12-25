import test from 'node:test';
import assert from 'node:assert/strict';
import { taskResultTool } from '../federated-task-result.js';
import { HostChannels } from '../host-channels.js';

const target = { hostId: 'host', workspaceId: 'w', sessionId: 's' };
const event = (type, data) => ({ type: 'event', event: { type, data, ...(type.endsWith('/message') ? { surfaceOp: 'append' } : {}) } });
const start = turn => event('turn/start', { turn });
const end = (turn, kind = 'completed') => event('turn/end', { turn, reason: { kind, details: 'secret' } });
const user = rpcId => event('user/message', { id: 'message-' + rpcId, role: 'user', source: { kind: 'user', rpcId }, content: 'secret' });
const assistant = (turn, text) => event('assistant/message', { turn, stream: ['secret'], message: { role: 'assistant', content: [{ type: 'reasoning', text: 'secret' }, { type: 'text', text }] } });
const round = (n, text) => [start(n), user('r' + n), assistant(n, text), end(n)];
function fixture(t, initial, opts = {}) {
  const calls = [], closed = [];
  const frames = [...initial, ...opts.live ?? []].map((row, seq) => ({ type: row.type, event: { seq, ...row.event } }));
  const cursor = initial.length - 1;
  const page = before => ({ cursor, records: frames.slice(Math.max(0, before - (opts.size ?? 50)), before), hasMore: before > (opts.size ?? 50) });
  const gateway = {
    async dispatch(endpoint, payload) {
      calls.push(endpoint);
      if (endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 's', ...opts.session }] } };
      assert.equal(endpoint, 'session/events');
      assert.equal(payload.args.request.throughSeq, cursor);
      return { ok: true, value: { ...page(payload.args.request.beforeSeq), ...opts.overrides } };
    },
    async *open(endpoint) {
      calls.push(endpoint);
      assert.equal(endpoint, 'workspace/follow');
      yield { type: 'baseline', value: { items: [{ workspaceId: 'w', sessionIds: ['s'] }], archivedSessionIds: opts.archived } };
    },
    async *openRaw(endpoint, payload, signal) {
      calls.push(endpoint);
      assert.equal(endpoint, 'session/follow');
      assert.deepEqual(payload.args.request.address, { kind: 'session', sessionId: 's' });
      try {
        opts.onFollow?.();
        yield { type: 'snapshot', header: { id: opts.id ?? 's', isSeeded: opts.seeded }, projections: { asOfSeq: cursor, values: { remoteEnhancedForkBoundary: opts.proof, inbox: { 'next-turn': opts.pending, 'next-step': opts.steered } } }, ...page(initial.length) };
        for (const item of frames.slice(initial.length)) yield item;
        opts.ready?.();
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      } finally { closed.push(endpoint); }
    },
  };
  const runtime = {
    assertHostAuthorizationForDeviceDiscovery() { if (opts.revoked) throw new Error('secret'); },
    async withToolRemote(hostId, signal, fn) { return fn({ target: { deviceId: opts.device ?? hostId }, features: { remoteGateway: true } }, signal); },
    remoteTypertGateway: () => gateway,
  };
  const channels = new HostChannels(runtime);
  t.after(() => channels.dispose());
  const lifetime = new AbortController(), exec = { signal: lifetime.signal, agent: {} };
  const ctx = { get: () => opts.replaced ? {} : runtime, tools: { get: (name, agent) => !opts.denied && agent === exec.agent && ['remote_read_session', 'remote_wait_sessions'].includes(name) } };
  const tool = taskResultTool(ctx, channels, lifetime.signal);
  return { run: args => tool.execute({ ...target, ...args }, exec), calls, closed, lifetime, channels };
}

test('request result is scoped to its entered turn across history pages and subsequent work', async t => {
  const { run, calls } = fixture(t, [...round(1, 'old'), ...round(2, 'wanted'), ...round(3, 'new'), start(4)], { size: 4 });
  const result = await run({ requestId: 'r2' });
  assert.deepEqual(result, { status: 'ended', reason: 'completed', turn: 2, text: 'wanted', endSeq: 7, nextSeq: 7 });
  assert.deepEqual((await run({ sinceSeq: result.nextSeq })).results.map(r => r.turn), [3]);
  assert.ok(calls.includes('session/events'));
  assert.equal((await run({ requestId: 'r2', turn: 3 })).status, 'mismatch');
  assert.equal((await run({ requestId: 'other' })).status, 'not_seen');
  assert.equal((await run({ turn: 3 })).text, 'new');
  assert.equal((await run({ turn: 7 })).status, 'not_seen');
  assert.equal((await run({})).status, 'running');
});

test('queued request ignores previous turn end; stops on its own end without idle', async t => {
  const { run, closed } = fixture(t, [start(1), user('a'), assistant(1, 'old')], {
    pending: [user('r2').event.data], live: [end(1), ...round(2, 'only'), ...round(3, 'next')],
  });
  assert.equal((await run({ requestId: 'r2' })).status, 'queued');
  assert.deepEqual(await run({ requestId: 'r2', timeoutMs: 1000 }), { status: 'ended', turn: 2, endSeq: 7, nextSeq: 7, reason: 'completed', text: 'only' });
  assert.equal(closed.length, 2);
});

test('exclusive deltas resume without skipping or duplicating ended turns under escaped Unicode budget', async t => {
  const { run } = fixture(t, Array.from({ length: 6 }, (_, i) => round(i + 1, '😃\0"'.repeat(2000))).flat());
  const delta = await run({ sinceSeq: 1 });
  assert.deepEqual(delta.results.map(r => r.turn), [1, 2, 3, 4]);
  assert.ok(delta.more && delta.results.every(r => r.truncated && r.text.isWellFormed()));
  assert.ok(Buffer.byteLength(JSON.stringify(delta)) < 18 * 1024);
  const last = await run({ sinceSeq: delta.nextSeq });
  assert.deepEqual(last.results.map(r => r.turn), [5, 6]);
  assert.equal(last.more, false);
  assert.equal((await run({ sinceSeq: last.nextSeq })).results.length, 0);
  assert.equal((await run({ turn: 2, sinceSeq: 7 })).status, 'unchanged');
});

test('fail closed on gaps, wrong turn and absent turn start; never substitute progress or tool text', async t => {
  for (const rows of [[user('r1'), end(1)], [start(1), user('r1'), end(2)], [start(1), user('r1'), assistant(2, 'wrong'), end(1)], [start(1), start(2)], [start(1), { type: 'event', event: { type: 'turn/end', seq: 3 } }]]) {
    assert.equal((await fixture(t, rows).run({ requestId: 'r1' })).status, 'incomplete');
  }
  const tool = assistant(1, 'secret');
  tool.event.data.message.content.push({ type: 'tool-call', arguments: 'secret' });
  const { run } = fixture(t, [start(1), user('r1'), assistant(1, 'secret'), tool, end(1), start(2), assistant(2, 'secret'), end(2, 'error')]);
  assert.doesNotMatch(JSON.stringify(await run({ sinceSeq: -1 })), /secret|text/);
});

test('access requires native tool visibility, Host, workspace and unarchived root', async t => {
  for (const opts of [{ denied: true }, { session: { parentSessionId: 'p' } }, { session: { origin: 'subagent' } }, { archived: ['s'] }, { device: 'other' }]) {
    const { run, calls } = fixture(t, round(1, 'secret'), opts);
    await assert.rejects(run({}), /REMOTE_READ_REQUIRED|REMOTE_TASK_UNAVAILABLE/);
    assert.ok(!calls.includes('session/follow'));
  }
  const { run } = fixture(t, round(1, 'secret'), { id: 'wrong' });
  await assert.rejects(run({}), /REMOTE_TASK_UNAVAILABLE/);
  await assert.rejects(run({ workspaceId: 'other' }), /REMOTE_TASK_UNAVAILABLE/);
  for (const args of [{ hostId: 'local' }, { backend: 'codex' }, { timeoutMs: 20 }, { requestId: '' }, { sinceSeq: -2 }, { turn: 0 }]) await assert.rejects(run(args), /INVALID_REMOTE_TASK_QUERY/);
});

test('bounded timeout and caller abort release just this observation', async t => {
  const snapshot = fixture(t, [start(1), user('r1')]);
  assert.deepEqual(await snapshot.run({ turn: 1, timeoutMs: 50 }), { status: 'timeout', observed: 'running' });
  const ready = Promise.withResolvers();
  const waiting = fixture(t, [], { ready: ready.resolve });
  const pending = waiting.run({ requestId: 'no', timeoutMs: 1000 });
  await ready.promise;
  waiting.lifetime.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshot.closed.length, 1);
  assert.equal(waiting.closed.length, 1);
});

test('discard results on identity replacement, revocation and discovery loss during a read', async t => {
  for (const key of ['replaced', 'revoked', 'denied']) {
    const opts = { onFollow() { opts[key] = true; } };
    const { run } = fixture(t, round(1, 'secret'), opts);
    await assert.rejects(run({ requestId: 'r1' }), /^Error: REMOTE_TASK_UNAVAILABLE: Check Remote authorization, workspace and root session\.$/);
  }
});

test('cursor drift, stale gaps and bounded search never advance a missing result', async t => {
  for (const overrides of [{ cursor: 8 }, { records: [] }, { hasMore: true }]) {
    const { run } = fixture(t, round(1, 'wrong'), { size: 2, overrides });
    assert.deepEqual(await run({ requestId: 'r1' }), { status: 'incomplete' });
  }
  const { run, calls } = fixture(t, [...round(1, 'wrong'), ...round(2, 'later')], { size: 1 });
  assert.deepEqual(await run({ requestId: 'r1' }), { status: 'incomplete' });
  assert.equal(calls.filter(x => x === 'session/events').length, 5);
  assert.deepEqual(await run({ sinceSeq: -1 }), { status: 'incomplete' });
  assert.deepEqual(await run({ sinceSeq: 8 }), { status: 'incomplete' });
});

test('inherited fork entries and compressed replacements cannot establish delivery', async t => {
  const inherited = event('session/end-seed', { inherited: true });
  const replaced = user('r1');
  replaced.event.surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 };
  const { run } = fixture(t, [...round(1, 'parent'), inherited, start(2), replaced, user('r2'), assistant(2, 'child'), end(2)], { seeded: true });
  assert.equal((await run({ requestId: 'r1' })).status, 'not_seen');
  assert.equal((await run({ requestId: 'r2' })).text, 'child');
  assert.deepEqual((await run({ sinceSeq: -1 })).results.map(x => x.turn), [2]);
  assert.equal((await fixture(t, [...round(1, 'old'), ...round(2, 'new')].map(row => row.event.type === 'user/message' ? user('r1') : row)).run({ requestId: 'r1' })).status, 'incomplete');
});

test('distinct receipts share one ended turn, never an individual answer or another receipt', async t => {
  const rows = [start(7), user('first'), assistant(7, 'progress'), user('second'), assistant(7, 'shared reply'), end(7)];
  const { run } = fixture(t, [...rows, ...round(8, 'later')], { size: 3 });
  const expected = { status: 'shared_turn', turn: 7, endSeq: 5, nextSeq: 5, readCursor: { throughSeq: 5, beforeSeq: 5 } };
  for (const requestId of ['first', 'second']) {
    assert.deepEqual(await run({ requestId, turn: 7, sinceSeq: 4, timeoutMs: 1000 }), expected);
    assert.equal((await run({ requestId, sinceSeq: 5 })).status, 'unchanged');
    assert.equal((await run({ requestId, turn: 8 })).status, 'mismatch');
  }
  assert.equal((await run({ turn: 7 })).text, 'shared reply');
  assert.deepEqual((await run({ sinceSeq: expected.nextSeq })).results.map(r => r.turn), [8]);
  const live = fixture(t, rows.slice(0, 4), { live: rows.slice(4) });
  assert.equal((await live.run({ requestId: 'second' })).status, 'running');
  assert.deepEqual(await live.run({ requestId: 'first', timeoutMs: 1000 }), expected);
  const failed = fixture(t, [...rows.slice(0, -1), end(7, 'error')]);
  assert.deepEqual(await failed.run({ requestId: 'second' }), expected);
});

test('shared diagnostics need intact boundaries and unambiguous, non-inherited appends', async t => {
  const pair = [start(1), user('a'), user('b')];
  for (const rows of [pair.slice(1).concat(end(1)), [...pair, end(2)], [...pair, end(1, 'unknown')],
    [...pair, user('a'), end(1)], [...pair, user('b'), end(1)], [...pair, user(undefined), end(1)],
    [...pair, end(1), start(2), user('a')], [...pair, end(1), end(1)], [...pair, event('legacy/session-gap'), end(1)]]) {
    assert.deepEqual(await fixture(t, rows).run({ requestId: 'a' }), { status: 'incomplete' });
  }
  const seed = event('session/end-seed', { inherited: true });
  const fork = fixture(t, [...pair, end(1), seed, ...round(2, 'child')], { size: 3, seeded: true });
  assert.equal((await fork.run({ requestId: 'a' })).status, 'not_seen');
  const partial = fixture(t, [start(1), user('a'), user('b'), ...Array(5).fill(event('step/start', {})), end(1)], { size: 1 });
  assert.deepEqual(await partial.run({ requestId: 'a', timeoutMs: 1000 }), { status: 'incomplete' });
});

test('a wait tracks entry but never treats two pending or running requests as a shared result', async t => {
  const waiting = fixture(t, [], { pending: [user('b').event.data], live: [start(1), user('a'), user('b')] });
  assert.deepEqual(await waiting.run({ requestId: 'b', timeoutMs: 60 }), { status: 'timeout', observed: 'running', turn: 1 });
  assert.equal(waiting.calls.filter(x => x === 'session/follow').length, 1);
  const absent = fixture(t, [start(1), user('a'), user('b'), end(1)]);
  assert.deepEqual(await absent.run({ requestId: 'c', timeoutMs: 60 }), { status: 'timeout', observed: 'not_seen' });
});

test('an unrelated queue splice cannot claim the target or reassign its turn', async t => {
  const { run } = fixture(t, [start(1)], {
    pending: [user('other').event.data, user('r2').event.data],
    live: [event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
      event('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [] }), end(1)],
  });
  assert.deepEqual(await run({ requestId: 'r2', timeoutMs: 60 }), { status: 'timeout', observed: 'queued' });
});

const splice = (target, removedCount, inserted = [], outcome) => event('agent/inbox/spliced', { target, start: 0, removedCount, inserted, outcome });

test('a certified far-away fork boundary allows recent receipts without replaying the parent', async t => {
  const log = [...round(1, 'parent'), event('session/end-seed', { inherited: true }), ...Array(64000).fill(event('session/end-seed', {})), ...round(785, 'own')];
  const target = { requestId: 'r785' };
  const recent = fixture(t, log, { seeded: true, size: 4, proof: 4 });
  assert.equal((await recent.run(target)).text, 'own');
  assert.equal(recent.calls.includes('session/events'), false);
  for (const proof of [null, undefined, 0, -4, log.length, '4']) {
    assert.deepEqual(await fixture(t, log, { seeded: true, size: 4, proof }).run(target), { status: 'incomplete' });
  }
  const inherited = fixture(t, log, { seeded: true, size: 4, proof: -4 });
  assert.equal((await inherited.run({ turn: 785 })).text, 'own');
  assert.equal((await recent.run({ requestId: 'r1' })).status, 'incomplete');
  assert.equal((await fixture(t, log, { seeded: true, size: 4, proof: log.length - 1 }).run(target)).status, 'incomplete');
});

test('a paged live wait spans claim and next-step transfer without claiming entry prematurely', async t => {
  const log = [...round(1, 'first'), ...round(2, 'second')];
  const pending = [user('x').event.data];
  const transfer = [splice('next-turn', 1, [], 'canceled'), splice('next-step', 0, pending)];
  for (const redirect of [false, true]) {
    const live = [start(3), ...redirect ? transfer : [], splice(redirect ? 'next-step' : 'next-turn', 1)];
    const check = events => fixture(t, log, { size: 4, pending, live: events }).run({ requestId: 'x', timeoutMs: 100 });
    assert.deepEqual(await check(live), { status: 'timeout', observed: 'queued' });
    assert.equal((await check([...live, user('x'), assistant(3, 'ok'), end(3)])).text, 'ok');
  }
  assert.equal((await fixture(t, log, { size: 4, steered: pending }).run({ requestId: 'x' })).status, 'queued');
  assert.equal((await fixture(t, log, { size: 4, pending, live: transfer }).run({ requestId: 'x', timeoutMs: 60 })).observed, 'queued');
  assert.equal((await fixture(t, log, { size: 4, pending, live: transfer.slice(0, 1) }).run({ requestId: 'x', timeoutMs: 60 })).observed, 'not_seen');
});

test('inherited inputs cannot become child receipts via queue, edit, live claim or paged history', async t => {
  const pending = [user('parent').event.data];
  const log = [start(1), splice('next-turn', 0, pending), event('session/end-seed', { inherited: true }), end(1, 'forked')];
  const child = [start(2), splice('next-turn', 1), user('parent'), assistant(2, 'private'), end(2)];
  const query = { requestId: 'parent' };
  const read = (rows, opts) => fixture(t, rows, { seeded: true, ...opts }).run;
  assert.equal((await read(log, { pending })(query)).status, 'not_seen');
  assert.equal((await read([...log, ...child], { size: 2 })(query)).status, 'not_seen');
  assert.equal((await read([...log, ...child], { size: 1 })(query)).status, 'incomplete');
  const live = [splice('next-turn', 0, pending), ...child];
  assert.deepEqual(await read(log, { live })({ ...query, timeoutMs: 60 }), { status: 'timeout', observed: 'not_seen' });
  const result = await read([...log, ...round(2, 'ok')])({ sinceSeq: -1 });
  assert.deepEqual(result.results.map(r => r.turn), [2]);
  assert.equal((await read([...log.slice(0, 3), end(1), ...round(2, 'ok')])({ sinceSeq: -1 })).status, 'incomplete');
});
