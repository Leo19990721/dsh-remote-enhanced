// Public-carrier terminal bridge against the installed ds-harness-remote bundle, on synthetic terminals only.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const { openHostStream } = await import('../federated-terminal.js');
  const { StreamInput } = await import('../federated-input.js');
  assert.ok(process.env.DSH_REMOTE_FIXTURE_DIR, 'DSH_REMOTE_FIXTURE_DIR must point to a profile/fixture containing ds-harness-remote');
  const req = createRequire(join(process.env.DSH_REMOTE_FIXTURE_DIR, 'package.json'));
  const remotePkg = req('ds-harness-remote/package.json');
  const remote = await import(pathToFileURL(req.resolve('ds-harness-remote')).href);
  assert.equal(typeof remote.RemoteTypertGateway, 'function');
  assert.equal(typeof remote.HarnessRemoteBridge, 'function');

  const receivedInputs = [];
  const listeners = new Set();
  const hostGateway = {
    supportsCarrier: true,
    failure: error => ({ code: error?.code || 'internal', message: error?.message || 'failed', details: {} }),
    async dispatch(endpoint, payload) {
      if (endpoint === 'terminal/create') return { ok: true, value: { id: payload.args.request.id, title: 'pwsh', state: 'running' } };
      if (endpoint === 'terminal/list') return { ok: true, value: [{ id: 'fixture-terminal', title: 'pwsh', state: 'running' }] };
      return { ok: true, value: { ok: true } };
    },
    async open(endpoint, payload, signal, uplink) {
      assert.equal(endpoint, 'terminal/attach');
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'snapshot', sequence: 0, screen: 'ready$ ', writable: true, info: { id: payload.args.id, state: 'running' } };
          for await (const item of uplink) {
            signal.throwIfAborted();
            receivedInputs.push(item);
            yield { type: 'ack', sequence: item.sequence };
          }
        },
      };
    },
  };

  const closeListeners = new Set();
  const bridge = new remote.HarnessRemoteBridge(
    hostGateway,
    async (event, data) => { for (const fn of listeners) fn({ event, data }); },
    undefined,
    '0.2.2-rc.5',
  );
  bridge.terminal.enabled = () => true;
  bridge.terminal.deviceId = 'fixture-client';

  const rpcClient = {
    async rpc(method, params) {
      if (method === 'harness.transport.describe') return { capabilities: ['harness.remote.v3', 'harness.terminal.v1'] };
      if (method === 'harness.remote.call') return bridge.call(params);
      if (method === 'harness.remote.stream.open') return bridge.openStream(params);
      if (method === 'harness.remote.stream.close') return bridge.closeStream(params);
      throw Object.assign(new Error(`Unexpected RPC: ${method}`), { code: 'METHOD_NOT_FOUND' });
    },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
  };
  const gateway = new remote.RemoteTypertGateway(rpcClient, undefined, '0.2.2-rc.5', false);
  const created = await gateway.dispatch('terminal/create', { args: { agentId: 'fixture-root', request: { id: 'fixture-terminal' } } }, new AbortController().signal);
  assert.equal(created.ok, true);

  const stop = new AbortController(), input = new StreamInput();
  const source = await openHostStream(gateway, 'terminal/attach', { args: { agentId: 'fixture-root', id: 'fixture-terminal' } }, stop.signal, input);
  const iterator = source[Symbol.asyncIterator]();
  try {
    const snap = (await iterator.next()).value;
    assert.equal(snap.type, 'snapshot');
    assert.equal(snap.writable, true);
    input.push({ type: 'write', sequence: 1, data: 'typed-input', typed: true });
    assert.deepEqual((await iterator.next()).value, { type: 'ack', sequence: 1 });
    input.push({ type: 'resize', sequence: 2, cols: 100, rows: 35 });
    assert.deepEqual((await iterator.next()).value, { type: 'ack', sequence: 2 });
  } finally {
    stop.abort();
    input.close();
    await iterator.return();
    bridge.closeAll();
  }
  assert.deepEqual(receivedInputs, [
    { type: 'write', sequence: 1, data: 'typed-input' },
    { type: 'resize', sequence: 2, cols: 100, rows: 35 },
  ]);
  console.log(`PASS installed Remote ${remotePkg.version} public-carrier terminal attach: typed writes, ordered resize, ownership, no replay`);
})().catch(error => { console.error(error); process.exitCode = 1; });
