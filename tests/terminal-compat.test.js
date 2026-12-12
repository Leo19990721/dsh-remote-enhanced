import test from 'node:test';
import assert from 'node:assert/strict';
import { openRemoteTerminal, openHostStream, normalizeTerminalResult } from '../federated-terminal.js';
import { StreamInput } from '../federated-input.js';
import { FederatedGateway } from '../federated-gateway.js';

test('native public-carrier terminal attach handles UUID ids, sequence 1 start, typed/pasted write, resize, read-only refusal and Host refusal without private dist files', async () => {
  const agentUuid = '550e8400-e29b-41d4-a716-446655440000';
  const terminalUuid = '01937c8b-7f4e-7b2a-9c3d-1234567890ab';
  const stop = new AbortController(), uplink = new StreamInput(), calls = [];
  let followed, pushState;
  const target = {
    async open(endpoint, payload, signal) {
      assert.equal(endpoint, 'terminal/follow');
      followed = payload.args;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'snapshot', sequence: 0, screen: 'prompt$ ', info: { controllerId: followed.attachmentId } };
          await new Promise((resolve, reject) => {
            pushState = resolve;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          yield { type: 'state', info: { controllerId: 'other-attachment' } };
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        },
      };
    },
    async dispatch(endpoint, payload, signal) {
      signal.throwIfAborted();
      calls.push([endpoint, payload]);
      return { ok: true, value: { ok: true } };
    },
  };
  const stream = await openHostStream(target, 'terminal/attach', { args: { agentId: agentUuid, id: terminalUuid } }, stop.signal, uplink);
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const snap = (await iterator.next()).value;
    assert.equal(snap.type, 'snapshot');
    assert.equal(snap.writable, true);
    uplink.push({ type: 'write', sequence: 1, data: 'ls\n', typed: true });
    assert.deepEqual((await iterator.next()).value, { type: 'ack', sequence: 1 });
    uplink.push({ type: 'write', sequence: 2, data: 'pasted\n', typed: false });
    assert.deepEqual((await iterator.next()).value, { type: 'ack', sequence: 2 });
    uplink.push({ type: 'resize', sequence: 3, cols: 120, rows: 40 });
    assert.deepEqual((await iterator.next()).value, { type: 'ack', sequence: 3 });
    pushState();
    const state = (await iterator.next()).value;
    assert.equal(state.type, 'state');
    assert.equal(state.writable, false);
    uplink.push({ type: 'write', sequence: 4, data: 'blocked' });
    assert.deepEqual((await iterator.next()).value, { type: 'ack', sequence: 4, refusal: 'read-only' });
  } finally {
    stop.abort();
    uplink.close();
    await iterator.return();
  }
  assert.deepEqual(calls, [
    ['terminal/write', { args: { agentId: agentUuid, id: terminalUuid, attachmentId: followed.attachmentId, data: 'ls\n' } }],
    ['terminal/write', { args: { agentId: agentUuid, id: terminalUuid, attachmentId: followed.attachmentId, data: 'pasted\n' } }],
    ['terminal/resize', { args: { agentId: agentUuid, id: terminalUuid, attachmentId: followed.attachmentId, cols: 120, rows: 40 } }],
  ]);

  // Host refusal propagates PERMISSION_DENIED and terminates the attachment without emitting an ack.
  const refusedInput = new StreamInput();
  const refusedStream = await openRemoteTerminal({
    async open(_e, payload, signal) {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'snapshot', sequence: 0, screen: '', info: { controllerId: payload.args.attachmentId } };
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        },
      };
    },
    async dispatch() { return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'Terminal input was refused.', details: {} } }; },
  }, { args: { agentId: agentUuid, id: terminalUuid } }, new AbortController().signal, refusedInput);
  const refusedIter = refusedStream[Symbol.asyncIterator]();
  assert.equal((await refusedIter.next()).value.writable, true);
  refusedInput.push({ type: 'write', sequence: 1, data: 'refused-by-host' });
  await assert.rejects(refusedIter.next(), { code: 'PERMISSION_DENIED' });
  await refusedIter.return();
});

test('public-carrier terminal attach rejects sequence 0, out-of-order sequences and disconnects during unacknowledged paste without replaying', async () => {
  await assert.rejects(openRemoteTerminal({}, { args: { agentId: 's', id: 't' } }, new AbortController().signal), { code: 'TERMINAL_UNAVAILABLE' });
  await assert.rejects(
    openRemoteTerminal({ open() {}, dispatch() {} }, { args: { agentId: 'bad id!', id: 't' } }, new AbortController().signal),
    { code: 'INVALID_MESSAGE' },
  );

  // In-flight unacknowledged paste + queued follow-up paste chunk: disconnect yields TRANSPORT_CLOSED, zero acks, zero follow-up dispatch.
  const stop = new AbortController(), uplink = new StreamInput(), dispatched = [];
  let failFollow, dispatchEntered;
  const inFlightEntered = new Promise(resolve => { dispatchEntered = resolve; });
  const target = {
    async open(endpoint, payload, signal) {
      assert.equal(endpoint, 'terminal/follow');
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'snapshot', sequence: 0, screen: '', info: { controllerId: payload.args.attachmentId } };
          await new Promise((_, reject) => {
            failFollow = () => reject(Object.assign(new Error('transport closed'), { code: 'TRANSPORT_CLOSED' }));
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      };
    },
    async dispatch(endpoint, payload, signal) {
      dispatched.push([endpoint, payload.args.data]);
      dispatchEntered();
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('transport closed'), { code: 'TRANSPORT_CLOSED' })), { once: true });
      });
    },
  };
  const stream = await openRemoteTerminal(target, { args: { agentId: 's', id: 't' } }, stop.signal, uplink);
  const iterator = stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.writable, true);
  uplink.push({ type: 'write', sequence: 1, data: 'paste-chunk-1', typed: false });
  uplink.push({ type: 'write', sequence: 2, data: 'paste-chunk-2', typed: false });
  await inFlightEntered;
  failFollow();
  await assert.rejects(iterator.next(), { code: 'TRANSPORT_CLOSED' });
  assert.deepEqual(dispatched, [['terminal/write', 'paste-chunk-1']]);
  await iterator.return();

  for (const invalidSequence of [0, 2]) {
    const badSeq = new StreamInput();
    const seqStream = await openRemoteTerminal({
      async open(_e, payload, signal) {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'snapshot', sequence: 0, screen: '', info: { controllerId: payload.args.attachmentId } };
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          },
        };
      },
      async dispatch() { assert.fail('must not dispatch invalid sequence'); },
    }, { args: { agentId: 's', id: 't' } }, new AbortController().signal, badSeq);
    const seqIter = seqStream[Symbol.asyncIterator]();
    assert.equal((await seqIter.next()).value.writable, true);
    badSeq.push({ type: 'write', sequence: invalidSequence, data: 'bad' });
    await assert.rejects(seqIter.next(), { code: 'INVALID_MESSAGE' });
    await seqIter.return();
  }
});

test('remote terminal attach prefers injected adapter when supplied and strips typed annotation', async () => {
  const target = { open() { throw new Error('native attach is not directly allowed'); } }, signal = new AbortController().signal, uplink = new StreamInput();
  let args;
  const expected = { async *[Symbol.asyncIterator]() { yield { type: 'snapshot' }; } };
  const stream = await openHostStream(target, 'terminal/attach', { args: { agentId: 's', id: 't' } }, signal, uplink, { terminalAdapter: async () => (...value) => { args = value; return expected; } });
  assert.equal(stream, expected); assert.deepEqual(args.slice(0, 3), [target, { args: { agentId: 's', id: 't' } }, signal]);
  uplink.push({ type: 'write', data: 'typed', sequence: 1, typed: true }); uplink.end();
  assert.deepEqual(await Array.fromAsync(args[3]), [{ type: 'write', data: 'typed', sequence: 1 }]);
});

test('remote terminal watch prefers native watch stream, falls back to authorized list polling only when unsupported, and preserves TERMINAL_DISABLED', async () => {
  const pushed = [{ id: 'native' }];
  const nativeStream = await openHostStream({
    async open(endpoint, payload) {
      assert.equal(endpoint, 'terminal/watch');
      assert.deepEqual(payload, { args: { sessionId: 's' } });
      return { async *[Symbol.asyncIterator]() { yield pushed; } };
    },
    async dispatch() { assert.fail('must not poll when native terminal/watch succeeds'); },
  }, 'terminal/watch', { args: { sessionId: 's' } }, new AbortController().signal);
  assert.deepEqual(await Array.fromAsync(nativeStream), [pushed]);

  await assert.rejects(openHostStream({
    async open() { throw Object.assign(new Error('disabled'), { code: 'TERMINAL_DISABLED' }); },
    async dispatch() { assert.fail('must not swallow TERMINAL_DISABLED'); },
  }, 'terminal/watch', { args: { sessionId: 's' } }, new AbortController().signal), { code: 'TERMINAL_DISABLED' });

  const stop = new AbortController(); let reads = 0;
  const fallback = await openHostStream({
    async open() { throw Object.assign(new Error('unsupported'), { code: 'METHOD_NOT_ALLOWED' }); },
    dispatch: async (endpoint, payload) => {
      assert.equal(endpoint, 'terminal/list');
      assert.deepEqual(payload, { args: { sessionId: 's' } });
      return { ok: true, value: ++reads < 3 ? [] : [{ id: 't' }] };
    },
  }, 'terminal/watch', { args: { sessionId: 's' } }, stop.signal, undefined, { terminalWatchIntervalMs: 1 });
  const iterator = fallback[Symbol.asyncIterator]();
  assert.deepEqual((await iterator.next()).value, []);
  assert.deepEqual((await iterator.next()).value, [{ id: 't' }]);
  stop.abort(); await iterator.return(); assert.equal(reads, 3);
});

test('terminal/environment result fills default maxBufferedBytes when omitted by older Hosts', () => {
  assert.deepEqual(
    normalizeTerminalResult('terminal/environment', { ok: true, value: { cwd: '/repo', maxInputBytes: 65536 } }),
    { ok: true, value: { cwd: '/repo', maxInputBytes: 65536, maxBufferedBytes: 256 * 1024 } },
  );
  const existing = { ok: true, value: { cwd: '/repo', maxBufferedBytes: 512 * 1024 } };
  assert.equal(normalizeTerminalResult('terminal/environment', existing), existing);
});

test('switching Sessions routes the same terminal id to each owning computer', async () => {
  const signal = new AbortController().signal, peer = { principal: { kind: 'owner' }, signal };
  const calls = [], released = [], endpoints = [];
  const raw = host => ({
    open(endpoint, { args }, active, uplink) {
      endpoints.push([host, endpoint, args.agentId, args.id]);
      return (async function* () { for await (const frame of uplink) { active.throwIfAborted(); calls.push([host, frame.data]); yield { type: 'echo', data: frame.data }; } })();
    },
  });
  const gateway = new FederatedGateway({
    baseHost: 'local', local: owner => { assert.equal(owner, peer); return raw('local'); },
    channels: { retain: async host => ({ ...raw(host), release: async () => released.push(host) }) },
    descriptor: () => ({ parameters: [{ source: 'lookup', lookup: 'agent', wire: 'agentId' }], uplink: {}, result: {} }),
  });
  for (const host of ['one', 'two', 'local', 'one']) {
    const id = gateway.identities.encode(host, 'session', 'same');
    const input = new StreamInput(); input.push({ type: 'write', data: `typed on ${host}` }); input.end();
    const stream = gateway.open('terminal/attach', { args: { agentId: id, id: 'same-tab' } }, signal, peer, input);
    assert.deepEqual(await Array.fromAsync(stream), [{ type: 'echo', data: `typed on ${host}` }]);
  }
  assert.deepEqual(endpoints, ['one', 'two', 'local', 'one'].map(host => [host, 'terminal/attach', 'same', 'same-tab']));
  assert.deepEqual(calls, ['one', 'two', 'local', 'one'].map(host => [host, `typed on ${host}`]));
  assert.deepEqual(released, ['one', 'two', 'one']);
});

test('stream input bounds and cancellation discard pending writes', async () => {
  const input = new StreamInput({ maxItems: 1, maxBytes: 64 }); input.push({ text: 'first' });
  assert.throws(() => input.push({ text: 'overflow' }), /OVERFLOW/);
  input.close(); assert.deepEqual(await Array.fromAsync(input), []);
  assert.throws(() => input.push({ text: 'replay' }), /CLOSED/);
});
