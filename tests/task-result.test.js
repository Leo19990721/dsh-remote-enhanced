import test from 'node:test';
import assert from 'node:assert/strict';
import { taskResultTool } from '../federated-task-result.js';
import { HostChannels } from '../host-channels.js';

const target = { hostId: 'host', workspaceId: 'w', sessionId: 's' };
const event = (type, data) => ({ type: 'event', event: { type, data, ...(type.endsWith('/message') ? { surfaceOp: 'append' } : {}) } });
const start = turn => event('turn/start', { turn });
const end = (turn, kind = 'completed') => event('turn/end', { turn, reason: { kind, details: 'secret' } });
const user = rpcId => event('user/message', { role: 'user', source: { kind: 'user', rpcId }, content: 'secret' });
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
        yield { type: 'snapshot', header: { id: opts.id ?? 's', isSeeded: opts.seeded }, projections: { asOfSeq: cursor, values: { inbox: { 'next-turn': opts.pending } } }, ...page(initial.length) };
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
  assert.equal((await fixture(t, [start(1), user('a'), user('b'), assistant(1, 'ambiguous'), end(1)]).run({ requestId: 'a' })).status, 'incomplete');
});

test('an unrelated queue splice cannot claim the target or reassign its turn', async t => {
  const { run } = fixture(t, [start(1)], {
    pending: [user('other').event.data, user('r2').event.data],
    live: [event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
      event('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [] }), end(1)],
  });
  assert.deepEqual(await run({ requestId: 'r2', timeoutMs: 60 }), { status: 'timeout', observed: 'queued' });
});
