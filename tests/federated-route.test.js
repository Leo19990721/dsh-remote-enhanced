import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { once } from 'node:events';
import { registerFederatedRoute } from '../federated-route.js';
import { installSessionCarrier } from '../client-carrier.js';
import { carrierRegistry } from './carrier-fixture.js';

for (const transport of ['WS', 'HTTP']) test(`${transport} cancellation releases the upstream during loopback write backpressure`, { timeout: 5000 }, async () => {
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const disposers = [], done = Promise.withResolvers(), blocked = Promise.withResolvers();
  let route, upgrade, client, timer, timeout, frames = 0, returned = false;
  const ctx = {
    connection: { admit: () => ({ peer }) },
    webServer: { register(r) { route = r; }, registerUpgrade(r) { upgrade = r; } },
    effect(factory) { for (const dispose of factory()) if (typeof dispose === 'function') disposers.push(dispose); },
  };
  const chunk = 'x'.repeat(1024 * 1024);
  registerFederatedRoute(ctx, { WebSocketServer, baseHost: () => 'local', descriptor: () => ({}), local: () => ({
    async *open() {
      try {
        for (;;) {
          frames++; clearTimeout(timer); timer = setTimeout(blocked.resolve, 80);
          yield chunk;
        }
      } finally { returned = true; done.resolve(); }
    },
  }) });
  const server = createServer((req, res) => route.handler(req, res).catch(error => res.destroy(error)));
  server.on('upgrade', upgrade.handler); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/dsh-session-hosts/`;
  const body = (method, payload) => JSON.stringify({ type: 'client-request', rpcId: 'test', method, payload });
  const headers = { 'content-type': 'application/json' };
  const post = async (method, payload) => (await (await fetch(base + method, { method: 'POST', headers, body: body(method, payload) })).json()).result;
  try {
    const { viewId } = (await post('attach', {})).value;
    const stream = { endpoint: 'test/follow', payload: { args: {} } };
    if (transport === 'WS') {
      client = new WebSocket(base.replace('http:', 'ws:') + 'mux?viewId=' + viewId);
      await once(client, 'open'); client.pause(); client.send(JSON.stringify({ type: 'open', streamId: 's', ...stream }));
    } else {
      client = request(base + 'stream', { method: 'POST', headers }, res => res.pause());
      client.on('error', () => {}); client.end(body('stream', { viewId, ...stream }));
    }
    await blocked.promise; assert.ok(frames > 0 && !returned);
    if (transport === 'WS') client.send(JSON.stringify({ type: 'cancel', streamId: 's' }));
    else assert.equal((await post('close', { viewId })).ok, true);
    await Promise.race([done.promise, new Promise(resolve => { timeout = setTimeout(resolve, 600); })]);
    assert.equal(returned, true, `still blocked on frame ${frames}`);
  } finally {
    clearTimeout(timer); clearTimeout(timeout);
    if (transport === 'WS') client?.terminate(); else client?.destroy();
    for (const dispose of disposers.reverse()) await dispose();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

// Isolated loopback HTTP test on an OS-assigned port. No user Host, profile,
// sessions, credentials or GUI are involved; the server closes within this test.
test('authenticated HTTP route drives native carrier calls and streams end to end', { timeout: 5000 }, async () => {
  let route; const disposers = [];
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const calls = [], localCalls = [], workspaceStreams = [], quotaCalls = [];
  const snapshot = { schemaVersion: 1, subscriptions: { label: 'fixture' } };
  const otherOwner = { ...peer };
  const ctx = {
    connection: { admit: request => request.headers['x-test-owner'] === 'owner' ? { peer }
      : request.headers['x-test-owner'] === 'other-owner' ? { peer: otherOwner }
      : request.headers['x-test-owner'] === 'guest' ? { peer: { ...peer, principal: { kind: 'test-guest' } } } : { rejection: 401 } },
    waterfall(event, input, next) {
      assert.equal(event, 'session-hosts/local-call');
      assert.equal(input.peer, peer);
      assert.equal(input.request.method, 'POST');
      assert.equal(input.signal.aborted, false);
      localCalls.push(input.endpoint);
      return next();
    },
    webServer: { register(value) { route = value; return () => {}; } },
    effect(factory) {
      const value = factory();
      if (typeof value === 'function') disposers.push(value);
      else for (const dispose of value) disposers.push(dispose);
    },
  };
  const raw = hostId => ({
    async call(endpoint, payload) {
      calls.push([hostId, endpoint, payload]);
      if (endpoint === 'session/openWorkspacePath') return { ok: true, value: { opened: true } };
      if (endpoint === 'remoteUploads/upload') {
        const json = payload.args.payload.name === 'downstream.txt'
          ? { ok: false, error: { code: 'session-hosts/view-expired', message: 'VIEW_UNAVAILABLE' } }
          : { ok: true, value: { receiptId: 'synthetic' } };
        return { ok: true, value: { status: 200, json } };
      }
      return { ok: true, value: { sessionId: 's' } };
    },
    open(endpoint, _payload, signal) { return (async function* () {
      if (endpoint === 'workspace/follow') {
        workspaceStreams.push(['open', hostId]);
        try {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'w', path: '/private', title: 'Hidden', sessionIds: ['s', 't'], updatedAt: '2026-11-24T00:00:00Z' }], pinnedSessionIds: ['outside', 't'] } };
        } finally { workspaceStreams.push(['close', hostId, signal.aborted]); }
        return;
      }
      yield { type: 'snapshot', header: { id: 's' }, records: [] };
    })(); },
  });
  let currentHost = 'local';
  const diagnostics = registerFederatedRoute(ctx, {
    baseHost: () => currentHost, hosts: async () => [{ hostId: 'remote', name: 'Remote-PC', online: true }],
    local: owner => { assert.equal(owner, peer); return raw('local'); },
    channels: { async retain(id) { return { ...raw(id), query: (run, signal) => run({ client: { async rpc(method, payload) {
      quotaCalls.push([id, method, payload]);
      switch (payload.op) {
        case 'describe': return { ports: [48619] };
        case 'http.open': return { status: payload.method === 'POST' ? 202 : 200, headers: [] };
        case 'http.read': {
          const request = quotaCalls.find(row => row[2].op === 'http.open' && row[2].id === payload.id)[2];
          const data = request.method === 'POST' ? { accepted: true, refreshing: true, snapshot } : snapshot;
          return { data: Buffer.from(JSON.stringify(data)).toString('base64'), done: true };
        }
        case 'close': return { closed: true };
        default: assert.fail('unexpected quota request');
      }
    } } }, signal), release: async () => {} }; } },
    descriptor: endpoint => ({ parameters: [{ wire: 'request', source: 'json', codec: { jsonSchema: { type: 'object', properties: endpoint === 'session/openWorkspacePath'
      ? { path: { type: 'string' }, action: { type: 'string', const: 'reveal' } } : { sessionId: { type: 'string' } } } } }], result: {} }),
  });
  const server = createServer((req, res) => { void route.handler(req, res).catch(error => { res.destroy(error); }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/`;
  const send = (url, init) => fetch(new URL(url, base), { ...init, headers: { ...init.headers, 'x-test-owner': 'owner' } });
  const rpc = async (channel, method, payload, signal) => {
    const response = await send(channel.slice(1) + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify({ type: 'client-request', rpcId: 'test', method, payload }) });
    return (await response.json()).result;
  };
  let carrier, remoteBase;
  try {
    assert.equal((await fetch(base + 'dsh-session-hosts/attach', { method: 'POST' })).status, 401);
    const client = { typert: carrierRegistry(['session/rename', 'session/follow', 'session/openWorkspacePath', 'workspace/insertSessionBefore']), connection: { rpc: { call: rpc } } };
    carrier = await installSessionCarrier(client, { fetch: send });
    assert.deepEqual(diagnostics(), [{ sockets: 0, hosts: [] }]);
    assert.doesNotMatch(JSON.stringify(diagnostics()), /sessionId|viewId|title/);
    const id = 'dsh-peer:' + JSON.stringify(['remote', 'session', 's']);
    const quotaPath = base + 'dsh-session-hosts/subscriptionQuota';
    const postQuota = (who, viewId) => fetch(quotaPath, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-owner': who },
      body: JSON.stringify({ type: 'client-request', rpcId: 'quota', method: 'subscriptionQuota', payload: { viewId, sessionId: id } }) });
    assert.equal((await postQuota('guest', carrier.viewId)).status, 403);
    assert.equal((await postQuota('unauthenticated', carrier.viewId)).status, 401);
    for (const [who, view] of [['owner', 'unknown-view'], ['other-owner', carrier.viewId]]) {
      const response = await postQuota(who, view);
      assert.equal((await response.json()).result.error.code, 'session-hosts/view-expired');
    }
    assert.deepEqual(quotaCalls, []);
    const value = { ok: true, hostId: 'remote', hostName: 'Remote-PC', isRemote: true, snapshot };
    assert.deepEqual(await carrier.subscriptionQuota({ sessionId: id }), { ok: true, value });
    assert.deepEqual(await carrier.subscriptionQuota({ sessionId: id, mode: 'refresh', provider: 'grok' }), { ok: true, value: { ...value, accepted: true, refreshing: true } });
    assert.deepEqual(quotaCalls.map(([host, method, payload]) => [host, method, payload.op]), ['describe', 'http.open', 'http.read', 'close', 'describe', 'http.open', 'http.read', 'close'].map(op => ['remote', 'loopback.call', op]));
    const result = await client.connection.rpc.call('/api', 'session/rename', { args: { request: { sessionId: id } } });
    assert.equal(result.ok, true); assert.equal(calls[0][0], 'remote'); assert.equal(calls[0][2].args.request.sessionId, 's');
    assert.deepEqual(localCalls, [], 'remote calls never carry a local submission witness');
    const localPayload = { args: { request: { sessionId: 's' } } };
    assert.equal((await client.connection.rpc.call('/api', 'session/rename', localPayload)).ok, true);
    assert.deepEqual(localCalls, ['session/rename']);
    const ws = 'dsh-peer:' + JSON.stringify(['remote', 'workspace', 'w']);
    const pinned = 'dsh-peer:' + JSON.stringify(['remote', 'session', 't']);
    assert.equal(carrier.canSyncWorkspaceOrder, true);
    assert.equal((await fetch(base + 'dsh-session-hosts/workspaceOrderView', { method: 'POST', headers: { 'x-test-owner': 'guest' } })).status, 403);
    assert.deepEqual(await carrier.readWorkspaceOrder(ws, peer.signal), { ok: true, value: {
      workspace: { workspaceId: ws, sessionIds: [id, pinned], updatedAt: '2026-11-24T00:00:00Z' }, pinnedSessionIds: [pinned], archivedSessionIds: [],
    } });
    assert.deepEqual(workspaceStreams, [['open', 'remote'], ['close', 'remote', true]]);
    const values = [];
    for await (const value of client.connection.rpc.open('/api', 'session/follow', { args: { request: { sessionId: id } } }, peer.signal)) values.push(value);
    assert.equal(values[0].header.id, id);
    const receipt = await carrier.postUpload({ path: '/api/files/upload?sessionId=' + encodeURIComponent(id) + '&name=test.txt', headers: { 'content-type': 'application/octet-stream' }, body: new Blob(['synthetic bytes']) });
    assert.equal(receipt.status, 200);
    assert.equal(JSON.parse(receipt.body).ok, true);
    assert.equal(calls.at(-1)[0], 'remote');
    assert.equal(calls.at(-1)[1], 'remoteUploads/upload');
    assert.equal(calls.at(-1)[2].args.payload.sessionId, 's');
    assert.equal(Buffer.from(calls.at(-1)[2].args.payload.data, 'base64').toString(), 'synthetic bytes');
    const viewBefore = carrier.viewId, callsBefore = calls.length;
    const refused = await carrier.postUpload({ path: 'api/session/uploadFileBinary?' + new URLSearchParams({ sessionId: id, name: 'downstream.txt' }), headers: { 'content-type': 'application/octet-stream' }, body: new Blob(['synthetic bytes']) });
    assert.equal(JSON.parse(refused.body).error.code, 'session-hosts/upload-interrupted');
    assert.equal(carrier.viewId, viewBefore);
    assert.equal(calls.length, callsBefore + 1, 'a failure after dispatch must not replay');

    currentHost = 'remote';
    const remoteClient = { typert: client.typert, connection: { rpc: { call: rpc } } };
    remoteBase = await installSessionCarrier(remoteClient, { fetch: send });
    const savedPath = 'C:\\Downloads\\sample (1).txt';
    const count = calls.length;
    for (const adapter of [carrier, remoteBase]) {
      assert.equal(adapter.canRevealSavedFile, true);
      assert.deepEqual(await adapter.revealSavedFile(savedPath, peer.signal), { ok: true, value: { opened: true } });
    }
    assert.deepEqual(calls.slice(count), Array.from({ length: 2 }, () => [
      'local', 'session/openWorkspacePath', { args: { request: { path: savedPath, action: 'reveal' } } },
    ]));
    assert.equal(remoteBase.baseHost, 'remote');
    assert.equal(currentHost, 'remote');
    assert.equal(diagnostics().length, 2, 'temporary local reveal view was closed');
    await remoteClient.connection.rpc.call('/api', 'session/rename', { args: { request: { sessionId: 's' } } });
    assert.equal(calls.at(-1)[0], 'remote', 'native Session dispatch still uses the original view');
  } finally {
    await remoteBase?.dispose();
    await carrier?.dispose();
    for (const dispose of disposers.reverse()) await dispose();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
