import test from 'node:test';
import assert from 'node:assert/strict';
import { FederatedGateway } from '../federated-gateway.js';
import { HostChannels } from '../host-channels.js';

const port = 48619;
const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const snapshot = { schemaVersion: 1, updatedAt: '2026-11-30T12:00:00.000Z', antigravity: { label: '额度快照' }, subscriptions: {} };
const coded = code => Object.assign(new Error('private failed request: /private/endpoint?key=fixture'), { code });
const peerId = 'dsh-peer:' + JSON.stringify(['remote', 'session', 'private-session']);
const wrap = (value = {}) => ({ ok: true, value: { ok: true, hostId: 'remote', hostName: 'Remote PC', isRemote: true, ...value } });
const failure = (reason, value) => wrap({ ok: false, reason, ...value });

function fixture({ baseHost = 'local', quotaPort = port, ports = [quotaPort], status = 200, body = JSON.stringify(snapshot), failAt, error, directoryUnavailable = false, intercept } = {}) {
  const calls = [], retained = [], released = [], directories = [];
  const bytes = Buffer.from(body);
  // Intentionally cut through a multi-byte code point in the successful read.
  const cut = bytes.includes(0xe9) ? bytes.indexOf(0xe9) + 1 : Math.floor(bytes.length / 2);
  const chunks = bytes.length > 256 * 1024 ? Array.from({ length: Math.ceil(bytes.length / 65536) }, (_, index) => bytes.subarray(index * 65536, (index + 1) * 65536)) : [bytes.subarray(0, cut), bytes.subarray(cut)];
  const gateway = new FederatedGateway({
    baseHost, remoteQuotaPort: quotaPort, local: () => assert.fail('quota must never dispatch to the local gateway'),
    hosts: async () => { directories.push(true); if (directoryUnavailable) throw coded('PRIVATE_DIRECTORY_ERROR'); return [{ hostId: 'remote', name: 'Remote PC' }]; },
    channels: { async retain(hostId) {
      retained.push(hostId);
      if (failAt === 'retain') throw error;
      let reads = 0;
      return {
        async query(run, signal) {
          signal.throwIfAborted();
          return run({ client: { async rpc(method, payload, active) {
            assert.equal(method, 'loopback.call'); assert.equal(active, signal);
            calls.push(payload);
            if (payload.op === failAt) throw error;
            if (intercept) { const value = await intercept(payload, active); if (value !== undefined) return value; }
            switch (payload.op) {
              case 'describe': return { ports };
              case 'http.open': return { status, headers: [] }; // Official Remote does not echo the handle ID.
              case 'http.read': {
                const data = chunks[reads++];
                return data ? { data: data.toString('base64'), done: false } : { data: '', done: true };
              }
              case 'close': return { closed: true };
              default: assert.fail('unexpected loopback operation');
            }
          } } }, signal);
        },
        async release() { released.push(hostId); },
      };
    } },
  });
  return { gateway, calls, retained, released, directories, run: (args = {}, signal = peer.signal) => gateway.subscriptionQuota({ sessionId: peerId, ...args }, signal, peer) };
}

function assertHandles(calls, released, hostId = 'remote') {
  const id = calls.find(row => row.op === 'http.open')?.id;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.ok(calls.filter(row => row.op === 'http.read').every(row => row.id === id));
  assert.deepEqual(calls.at(-1), { op: 'close', id });
  assert.deepEqual(released, [hostId]);
}

test('read targets the owning Host, joins base64 chunks and closes the official caller-assigned handle', async () => {
  const { run, calls, retained, released, directories } = fixture();
  assert.deepEqual(await run({ path: '/unrelated', headers: [['Cookie', 'private cookie']], port: 8888 }), wrap({ snapshot }));
  assert.deepEqual(retained, ['remote']); assert.equal(directories.length, 1);
  assert.deepEqual(calls.map(value => value.op), ['describe', 'http.open', 'http.read', 'http.read', 'http.read', 'close']);
  assert.deepEqual(calls[1], { op: 'http.open', id: calls[1].id, port, method: 'GET', path: '/quota', headers: [['accept', 'application/json']] });
  assertHandles(calls, released);
});

test('refresh forwards only scope/provider with a configured port, and accepts both 202 and 200', async () => {
  for (const status of [202, 200]) {
    const refreshing = status === 202;
    const quotaPort = 50010;
    const { run, calls, released, directories, gateway } = fixture({ quotaPort, status, body: JSON.stringify({ accepted: 1, refreshing, snapshot, ignored: 'private' }) });
    gateway.hostNames.set('remote', 'Remote PC');
    assert.deepEqual(await run({ mode: 'refresh', scope: 'subscriptions', provider: 'codex', command: 'ignored' }), wrap({ accepted: true, refreshing, snapshot }));
    assert.equal(directories.length, 0, 'use cached Host names');
    const { body, ...head } = calls[1];
    assert.deepEqual(head, { op: 'http.open', id: head.id, port: quotaPort, path: '/quota/refresh', method: 'POST', headers: [['accept', 'application/json'], ['content-type', 'application/json']] });
    assert.deepEqual(JSON.parse(Buffer.from(body, 'base64')), { scope: 'subscriptions', provider: 'codex' });
    assertHandles(calls, released);
  }
  const { run, calls } = fixture({ status: 202, body: JSON.stringify({ accepted: false, refreshing: true, snapshot }) });
  assert.deepEqual(await run({ mode: 'refresh' }), wrap({ accepted: false, refreshing: true, snapshot }));
  assert.deepEqual(JSON.parse(Buffer.from(calls[1].body, 'base64')), {});
});

test('native, compact and unqualified remote IDs route identically; local sessions do no IO', async () => {
  for (const [baseHost, sessionId] of [['local', peerId], ['local', 'dsh-peer:["remote","private-session"]'], ['remote', 'private-session']]) {
    const { run, retained } = fixture({ baseHost });
    assert.deepEqual(await run({ sessionId }), wrap({ snapshot })); assert.deepEqual(retained, ['remote']);
  }
  for (const [baseHost, sessionId] of [['local', 'private-session'], ['remote', 'dsh-peer:["local","session","private-session"]']]) {
    const { run, retained, directories } = fixture({ baseHost });
    assert.deepEqual(await run({ sessionId }), { ok: true, value: { ok: false, hostId: 'local', isRemote: false, reason: 'local-session' } });
    assert.deepEqual(retained, []); assert.deepEqual(directories, []);
  }
});

test('bad arguments, invalid surface identities and non-owners never acquire a quota channel', async () => {
  const { run, retained, directories, gateway } = fixture();
  for (const args of [{ sessionId: '' }, { sessionId: '   ' }, { sessionId: 1 }, { sessionId: 'dsh-peer:invalid' }, { sessionId: 'dsh-peer:["remote","workspace","w"]' }, { mode: 'write' }, { mode: null }, { scope: 'codex' }, { provider: 'unknown' }]) {
    await assert.rejects(run(args), /INVALID_QUOTA_REQUEST|INVALID_IDENTITY|IDENTITY_KIND/);
  }
  await assert.rejects(gateway.subscriptionQuota({ sessionId: peerId }, peer.signal, { principal: { kind: 'member' } }), /OWNER_REQUIRED/);
  assert.deepEqual(retained, []); assert.deepEqual(directories, []);
});

test('allowlist denial stops before open; policy revocation at open returns the configured port', async () => {
  const denied = fixture({ ports: [] });
  assert.deepEqual(await denied.run(), failure('port-not-allowed', { port }));
  assert.deepEqual(denied.calls, [{ op: 'describe' }]); assert.deepEqual(denied.released, ['remote']);
  const revoked = fixture({ quotaPort: 50010, failAt: 'http.open', error: coded('LOOPBACK_PORT_DENIED') });
  assert.deepEqual(await revoked.run(), failure('port-not-allowed', { port: 50010 }));
  assertHandles(revoked.calls, revoked.released);
});

test('quota errors are categorized without leaking response text, exception codes or falling back locally', async () => {
  for (const [options, reason] of [
    [{ failAt: 'retain', error: coded('HOST_OFFLINE') }, 'host-offline'],
    [{ failAt: 'retain', error: coded('CONNECTION_FAILED'), directoryUnavailable: true }, 'host-offline'],
    [{ failAt: 'http.read', error: coded('TRANSPORT_CLOSED') }, 'host-offline'],
    [{ failAt: 'http.open', error: coded('LOOPBACK_UNAVAILABLE') }, 'service-unavailable'],
    [{ failAt: 'http.open', error: coded('ECONNREFUSED') }, 'service-unavailable'],
    [{ failAt: 'describe', error: coded('METHOD_NOT_FOUND') }, 'service-unavailable'],
    [{ status: 404, body: 'private response' }, 'service-unavailable'],
    [{ body: '{"schemaVersion":"1","private":"response"}' }, 'service-unavailable'],
    [{ body: '{"schemaVersion":' }, 'service-unavailable'],
    [{ status: 302, body: 'private redirect' }, 'unavailable'],
    [{ failAt: 'http.read', error: coded('PRIVATE_CODE') }, 'unavailable'],
    [{ failAt: 'http.read', error: coded('RPC_TIMEOUT') }, 'timeout'],
    [{ failAt: 'close', error: coded('PRIVATE_CLOSE_ERROR') }, null],
  ]) {
    const { run, calls, released, retained } = fixture(options);
    const identity = options.directoryUnavailable ? { hostName: 'remote' } : {};
    assert.deepEqual(await run(), reason ? failure(reason, identity) : wrap({ snapshot }));
    if ([302, 404].includes(options.status)) assert.deepEqual(calls.map(row => row.op), ['describe', 'http.open', 'close']);
    if (calls.some(row => row.op === 'http.open')) assertHandles(calls, released);
    assert.deepEqual(retained, ['remote']);
  }
  const invalidRefresh = fixture({ status: 202, body: JSON.stringify({ accepted: true, snapshot: { schemaVersion: 2 } }) });
  assert.deepEqual(await invalidRefresh.run({ mode: 'refresh' }), failure('service-unavailable'));
});

test('response limit is applied to decoded bytes and the handle is released without draining excess data', async () => {
  const max = 256 * 1024;
  const prefix = '{"schemaVersion":1,"padding":"', suffix = '"}';
  const atLimit = prefix + 'x'.repeat(max - prefix.length - suffix.length) + suffix;
  const allowed = fixture({ body: atLimit });
  assert.deepEqual((await allowed.run()).value.snapshot, JSON.parse(atLimit));
  const excess = fixture({ body: atLimit + ' ' });
  assert.deepEqual(await excess.run(), failure('unavailable'));
  assert.equal(excess.calls.filter(row => row.op === 'http.read').length, 5);
  assertHandles(excess.calls, excess.released);
});

test('timeout during a real HostChannels read still closes the handle before releasing the lease', { timeout: 3000 }, async t => {
  const operations = [], runtime = {
    async withToolRemote(_hostId, signal, callback) {
      const client = { async rpc(_method, payload, active) {
        operations.push(payload.op);
        if (payload.op === 'describe') return { ports: [port] };
        if (payload.op === 'http.open') return { status: 200, headers: [] };
        if (payload.op === 'http.read') {
          await new Promise(resolve => active.addEventListener('abort', resolve, { once: true }));
          throw active.reason;
        }
        assert.equal(active.aborted, false); assert.equal(signal.aborted, false);
        return { closed: true };
      } };
      await callback({ features: { remoteGateway: true }, client }, signal);
    },
    remoteTypertGateway: () => ({}),
  };
  const channels = new HostChannels(runtime);
  t.after(() => channels.dispose());
  const gateway = new FederatedGateway({ baseHost: 'remote', channels, hosts: async () => [{ hostId: 'remote', name: 'Remote PC' }] });
  const stop = new AbortController();
  const read = gateway.subscriptionQuota({ sessionId: 'raw' }, stop.signal, peer);
  await new Promise(resolve => setImmediate(resolve));
  stop.abort(new DOMException('private timeout details', 'TimeoutError'));
  assert.deepEqual(await read, failure('timeout'));
  assert.deepEqual(operations, ['describe', 'http.open', 'http.read', 'close']);
  assert.deepEqual(channels.diagnostics().entries, []);
});
