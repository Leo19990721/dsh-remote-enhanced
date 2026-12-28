// Opt-in end-to-end verification against the actually installed ds-harness-remote
// package (read-only). Verifies: (1) Cordis service resolution & activation,
// (2) workspaces & sessions catalog/streams, (3) files & loopback resources,
// (4) terminal attach/watch/ownership, and (5) disconnect & no-replay.
// Never mutates DSH_PROFILE_DIR, desktop state, or remote hosts.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

function createPair(hostGateway, { capabilities = ['harness.remote.v3', 'harness.terminal.v1'], loopback, terminalOwners = new Map() } = {}) {
  return async (remote, options = {}) => {
    const eventListeners = new Set();
    const closeListeners = new Set();
    let closed = false;
    const bridge = new remote.HarnessRemoteBridge(
      hostGateway,
      async (event, data) => {
        if (closed) return;
        for (const fn of eventListeners) fn({ event, data });
      },
      undefined,
      options.harnessVersion ?? '0.2.2-rc.5',
    );
    if (options.archivedSessionIds) bridge.readArchivedSessionIds = () => options.archivedSessionIds;
    bridge.terminal.enabled = () => options.terminalEnabled !== false;
    bridge.terminal.deviceId = options.clientDeviceId ?? 'client-a';
    bridge.terminal.owners = terminalOwners;

    const rpcClient = {
      async rpc(method, params, signal) {
        signal?.throwIfAborted();
        if (closed) throw Object.assign(new Error('transport closed'), { code: 'TRANSPORT_CLOSED' });
        if (method === 'harness.transport.describe') return { capabilities };
        if (method === 'harness.remote.call') return bridge.call(params);
        if (method === 'harness.remote.stream.open') return bridge.openStream(params);
        if (method === 'harness.remote.stream.close') return bridge.closeStream(params);
        if (method === 'loopback.call' && loopback) return loopback(params, signal);
        throw Object.assign(new Error(`Unexpected RPC: ${method}`), { code: 'METHOD_NOT_FOUND' });
      },
      onEvent(fn) { eventListeners.add(fn); return () => eventListeners.delete(fn); },
      onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
      async close() { disconnect(); },
      getStats() { return { mode: closed ? 'Disconnected' : 'LAN', connected: !closed }; },
    };

    function disconnect(error = Object.assign(new Error('peer link lost'), { code: 'TRANSPORT_CLOSED' })) {
      if (closed) return;
      closed = true;
      bridge.closeAll();
      for (const fn of [...closeListeners]) fn(error);
    }
    return { bridge, rpcClient, disconnect };
  };
}

function createLoopbackHandler(allowedPorts) {
  const handles = new Map();
  return async (params, signal) => {
    if (params.op === 'describe') return { ports: [...allowedPorts] };
    if (params.op === 'http.open') {
      if (!allowedPorts.includes(params.port)) {
        throw Object.assign(new Error('port denied'), { code: 'LOOPBACK_PORT_DENIED' });
      }
      const response = await fetch(`http://127.0.0.1:${params.port}${params.path || '/'}`, {
        method: params.method || 'GET',
        signal,
      });
      const body = Buffer.from(await response.arrayBuffer());
      handles.set(params.id, { body, offset: 0 });
      return { status: response.status, headers: [...response.headers.entries()] };
    }
    if (params.op === 'http.read') {
      const entry = handles.get(params.id);
      if (!entry) return { data: '', done: true };
      const chunk = entry.body.subarray(entry.offset);
      entry.offset = entry.body.length;
      return { data: chunk.toString('base64'), done: true };
    }
    if (params.op === 'close') {
      handles.delete(params.id);
      return { ok: true };
    }
    throw Object.assign(new Error(`Unsupported loopback op: ${params.op}`), { code: 'METHOD_NOT_FOUND' });
  };
}

(async () => {
  const profileDir = process.env.DSH_PROFILE_DIR;
  assert.ok(profileDir, 'DSH_PROFILE_DIR must point to the installed profile directory');

  const req = createRequire(join(profileDir, 'package.json'));
  const remotePkg = req('ds-harness-remote/package.json');
  const remote = await import(pathToFileURL(req.resolve('ds-harness-remote')).href);

  // Exercise the community Host bridge itself; this is not an Enhanced alias.
  for (const [version, native, alternate] of [
    ['0.2.2-rc.5', 'session/modelCatalog', 'models/catalog'],
    ['0.3.0-rc.1', 'models/catalog', 'session/modelCatalog'],
  ]) {
    const dispatched = [];
    const bridge = new remote.HarnessRemoteBridge({
      async dispatch(endpoint) {
        dispatched.push(endpoint);
        return endpoint === native ? { ok: true, value: { groups: [], failures: [] } }
          : { ok: false, error: { code: 'gateway/invocation-unavailable' } };
      },
      failure: error => ({ code: error.code }),
    }, async () => {}, undefined, version);
    try {
      assert.equal((await bridge.call({ endpoint: alternate, payload: { args: {} } })).ok, true);
      for (const endpoint of ['session/openWorkspacePath', 'desktopFiles/open']) {
        await assert.rejects(bridge.call({ endpoint, payload: { args: { request: { path: 'C:/fixture/file.txt', action: 'reveal' } } } }), { code: 'METHOD_NOT_ALLOWED' });
      }
      assert.deepEqual(dispatched, [alternate, native], 'Remote desktop open is denied before the native dispatcher');
    } finally { bridge.closeAll(); }
  }
  console.log(`PASS community bridge ${remotePkg.version}: both model aliases work, remote desktop open is denied`);

  const candidateDir = process.env.DSH_CANDIDATE_DIR || join(__dirname, '..');
  const loadCandidate = name => import(pathToFileURL(join(candidateDir, name)).href);

  const { apply, inject, RUNTIME_VERSION } = await loadCandidate('native-host.js');
  const { HostChannels } = await loadCandidate('host-channels.js');
  const { assertInstallation, selfCheck } = await loadCandidate('federated-health.js');
  const { createFederatedRuntime } = await loadCandidate('federated-runtime.js');
  const { FederatedGateway } = await loadCandidate('federated-gateway.js');
  const { UnifiedCatalog } = await loadCandidate('catalog.js');
  const { createRemoteReader, loadLoopbackPreview, remoteClient, REMOTE_CLIENT_SERVICE } = await loadCandidate('remote-adapter.js');
  const { checkSessionResources } = await loadCandidate('federated-resource-check.js');
  const { StreamInput } = await loadCandidate('federated-input.js');

  // 1. Service resolution against real ds-harness-remote exports & ClientModeRuntime
  assert.equal(REMOTE_CLIENT_SERVICE, 'dsHarnessRemoteClient');
  assert.ok(inject.includes(REMOTE_CLIENT_SERVICE), 'native-host inject must request dsHarnessRemoteClient');
  assert.ok(!inject.includes('dshRemoteClient'), 'native-host inject must not request removed dshRemoteClient');

  const tempIdentityDir = await mkdtemp(join(tmpdir(), 'dsh-remote-combo-'));
  let httpServer;
  try {
    httpServer = createServer((reqHttp, resHttp) => {
      const body = 'hello-remote-preview';
      resHttp.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)) });
      if (reqHttp.method === 'HEAD') resHttp.end();
      else resHttp.end(body);
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const allowedPort = httpServer.address().port;
    const deniedPort = allowedPort === 65535 ? 65534 : allowedPort + 1;

    const localTypertGateway = {
      invoke: async () => ({}),
      dispatchRpc: async endpoint => endpoint === 'session/list'
        ? { ok: true, value: { items: [{ sessionId: 's-local', updatedAt: 10, running: false, blank: false, agentAvailable: false, projections: { kind: 'cached', asOfSeq: 1, values: { title: 'Local Session' } } }] } }
        : { ok: true, value: { localEndpoint: endpoint } },
      openWireStream: async () => ({ async *[Symbol.asyncIterator]() {} }),
      wireStream: { failure: error => ({ code: error?.code || 'internal', message: error?.message || 'failed', details: {} }) },
    };

    const identityStore = new remote.IdentityStore({ directory: tempIdentityDir, role: 'client' });
    const realClientRuntime = new remote.ClientModeRuntime(
      remote.resolveConfig({ serverUrl: 'https://example.invalid', role: 'both' }),
      identityStore,
      new remote.ClientServerApi('https://example.invalid', new remote.ServerCredentialStore(tempIdentityDir), async () => {
        throw new Error('network must not be called in offline combination test');
      }),
      localTypertGateway,
      { debug() {}, info() {}, warn() {}, error() {} },
    );
    realClientRuntime.gatewaySwitch.install();

    // Verify real ClientModeRuntime satisfies installationHealth and Cordis strict inject
    const provided = new Map([
      ['connection', { admit: r => r.admission, browserPeer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }],
      ['webServer', { register: () => () => {}, registerUpgrade: () => () => {} }],
      ['workspaceRegistry', { list: () => [{ id: 'w-local', path: 'C:/local-ws', title: 'Local WS', sessionIds: ['s-local'] }], get: id => id === 'w-local' ? { id: 'w-local', path: 'C:/local-ws', title: 'Local WS', sessionIds: ['s-local'] } : undefined, archivedSessionIds: [], pinnedSessionIds: [] }],
      ['sessionController', { list: async () => ({ items: [{ sessionId: 's-local', title: 'Local Session', updatedAt: 10 }] }) }],
      ['remoteAccess', {}],
      ['dsHarnessRemoteClient', realClientRuntime],
      ['tools', { register: () => () => {} }],
      ['typert', { local: { get: ep => ({ parameters: ep.startsWith('workspaceFiles/') ? [{ wire: 'workspaceFileScopeId', source: 'lookup', lookup: 'workspaceFileScope' }] : ep.startsWith('terminal/') ? [{ wire: ep === 'terminal/watch' ? 'sessionId' : 'agentId', source: 'lookup', lookup: 'agent' }] : ep.startsWith('workspace/') ? [] : [{ wire: 'sessionId', source: 'lookup', lookup: 'session' }], result: {}, ...(ep === 'terminal/attach' ? { uplink: {} } : {}) }) }, remotes: { get() {} } }],
      ['fileUploads', {}],
      ['commands', { register: () => () => {} }],
      ['subagents', { listDescendants: async () => [], interrupt() {} }],
      ['profileContext', { dir: profileDir }],
    ]);

    // Every service in native-host.js inject must be present (no pending fiber!)
    for (const serviceName of inject) {
      assert.ok(provided.has(serviceName), `Missing injected service: ${serviceName}`);
    }

    const disposers = [];
    const strictCtx = new Proxy({
      inject(keys) { assert.deepEqual(keys, ['sessionProjections', 'loader']); },
      get: name => provided.get(name),
      effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); else if (d?.[Symbol.iterator]) for (const item of d) if (typeof item === 'function') disposers.push(item); return () => {}; },
      waterfall: async (_event, _ctx, next) => next(),
    }, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        if (inject.includes(prop)) return provided.get(prop);
        throw new Error(`Cordis strict guard: cannot get property "${String(prop)}" without inject`);
      },
    });

    assert.equal(remoteClient(strictCtx), realClientRuntime);
    const health = await assertInstallation(strictCtx, RUNTIME_VERSION);
    assert.equal(health.runtimeVersion, RUNTIME_VERSION);
    // A release candidate is not installed in the live profile. Verify the two
    // versions independently; the comparison itself must diagnose any drift.
    const installed = join(profileDir, 'node_modules', '@local', 'dsh-remote-enhanced', 'package.json');
    const profileVersion = require('node:fs').existsSync(installed) ? require(installed).version : null;
    assert.equal(health.installedVersion, profileVersion);
    assert.equal(health.versionStatus, !profileVersion ? 'unknown' : profileVersion === RUNTIME_VERSION ? 'match' : 'mismatch');
    assert.notEqual(health.state, 'fail');
    assert.deepEqual(health.checks.find(c => c.id === 'remoteVersion'), { id: 'remoteVersion', state: 'pass', actual: remotePkg.version });
    assert.deepEqual(health.checks.find(c => c.id === 'carrier'), { id: 'carrier', state: 'pass' });

    await apply(strictCtx);
    for (const d of disposers.reverse()) await d();
    console.log(`PASS [1/5] Service resolution & Cordis inject activation (ds-harness-remote@${remotePkg.version}, dsHarnessRemoteClient)`);

    // Build real RemoteTypertGateway <-> HarnessRemoteBridge pair for scenarios 2-5
    const terminalUuid = '01937c8b-7f4e-7b2a-9c3d-1234567890ab';
    const foreignTerminalUuid = '01937c8b-7f4e-7b2a-9c3d-ffffffffffff';
    const remoteSessionUuid = '550e8400-e29b-41d4-a716-446655440000';
    const archivedSessionUuid = '550e8400-e29b-41d4-a716-446655440001';
    const terminalInputs = [];
    let currentPair;
    let activeGeneration = 0;
    let holdNextWrite;
    let heldWriteEntered;
    let refuseNextWrite = false;
    const remoteFileBytes = Buffer.from('remote-binary-content-0123456789');
    let historyTitle = 'First';
    const taskRows = [
      ['turn/start', { turn: 7 }],
      ['user/message', { role: 'user', source: { kind: 'user' } }],
      ['assistant/message', { turn: 7, message: { role: 'assistant', content: [{ type: 'text', text: 'seven' }] } }],
      ['turn/end', { turn: 7, reason: { kind: 'completed' } }],
      ['turn/start', { turn: 8 }],
    ].map(([type, data], seq) => ({ type: 'event', event: { type, seq, data, ...(type.endsWith('/message') ? { surfaceOp: 'append' } : {}) } }));
    let taskProbe = false;
    const hostGateway = {
      supportsCarrier: true,
      failure: error => ({ code: error?.code || 'internal', message: error?.message || 'failed', details: {} }),
      async dispatch(endpoint, payload) {
        if (endpoint === 'session/prompt' && taskProbe) {
          // In-memory Host only. Mirror the native SessionController's mapping.
          const request = payload.args.request;
          assert.equal(request.mode, taskProbe === 'steer' ? 'steer' : 'queue');
          assert.equal(request.sessionId, remoteSessionUuid);
          if (taskProbe === 'steer') {
            const extra = structuredClone(taskRows[1]);
            extra.event.data.source.rpcId = request.requestId;
            taskRows.splice(2, 0, extra);
            taskRows.forEach((row, seq) => { row.event.seq = seq; });
          } else taskRows[1].event.data.source.rpcId = request.requestId;
          return { ok: true, value: { accepted: true } };
        }
        if (endpoint === 'session/page' && taskProbe === 'steer') {
          const { throughSeq, beforeSeq } = payload.args.request;
          assert.equal(throughSeq, 4);
          assert.equal(beforeSeq, 4);
          return { ok: true, value: { cursor: throughSeq, records: taskRows.slice(0, beforeSeq), hasMore: false } };
        }
        if (endpoint === 'session/events' && taskProbe) {
          assert.equal(payload.args.request.throughSeq, 4);
          assert.equal(payload.args.request.beforeSeq, 2);
          return { ok: true, value: { cursor: 4, records: taskRows.slice(0, 2), hasMore: false } };
        }
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: remoteSessionUuid, projections: { kind: 'cached', asOfSeq: 5, values: { title: 'Remote Session' } }, updatedAt: 20, running: false, blank: false, agentAvailable: false },
                { sessionId: archivedSessionUuid, projections: { kind: 'cached', asOfSeq: 3, values: { title: 'Archived Remote Session' } }, updatedAt: 10, running: false, blank: false, agentAvailable: false },
              ],
            },
          };
        }
        if (endpoint === 'workspaceFiles/list') {
          return { ok: true, value: { path: payload.args.path || '.', entries: [{ name: 'README.md', type: 'file', size: remoteFileBytes.length }], truncated: false } };
        }
        if (endpoint === 'workspaceFiles/stat') {
          return { ok: true, value: { absolutePath: '/remote/README.md', version: '1:32', bytes: remoteFileBytes.length } };
        }
        if (endpoint === 'workspaceFiles/readBytes') {
          const offset = payload.args.options?.range?.offset ?? 0;
          const length = payload.args.options?.range?.length ?? remoteFileBytes.length;
          const slice = remoteFileBytes.subarray(offset, offset + length);
          return {
            ok: true,
            value: {
              absolutePath: '/remote/README.md',
              version: '1:32',
              bytes: remoteFileBytes.length,
              offset,
              data: slice,
              eof: offset + slice.length >= remoteFileBytes.length,
            },
          };
        }
        if (endpoint === 'terminal/environment') {
          return { ok: true, value: { cwd: '/remote', maxInputBytes: 65536, maxCols: 1000, maxRows: 1000 } };
        }
        if (endpoint === 'terminal/create') {
          return { ok: true, value: { id: payload.args.request.id, title: 'pwsh', state: 'running' } };
        }
        if (endpoint === 'terminal/list') {
          return { ok: true, value: [{ id: terminalUuid, title: 'pwsh', state: 'running' }, { id: foreignTerminalUuid, title: 'other', state: 'running' }] };
        }
        return { ok: true, value: { ok: true } };
      },
      async open(endpoint, payload, signal, uplink) {
        if (endpoint === 'session/follow') return (async function* () {
          if (taskProbe === 'steer') {
            yield { type: 'snapshot', header: { id: remoteSessionUuid }, cursor: 5, records: taskRows, hasMore: false };
            return;
          }
          if (taskProbe === 'live') {
            const pending = taskRows[1].event.data;
            yield { type: 'snapshot', header: { id: remoteSessionUuid }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: { inbox: { 'next-turn': [pending] } } } };
            yield* taskRows;
            return;
          }
          if (taskProbe) {
            yield { type: 'snapshot', header: { id: remoteSessionUuid }, cursor: 4, records: taskRows.slice(2), hasMore: true, projections: { asOfSeq: 4, values: {} } };
            return;
          }
          yield { type: 'snapshot', header: { id: remoteSessionUuid }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: { title: historyTitle } }, assistantStream: { revision: 0 } };
          yield { type: 'assistant-stream', frame: { revision: 1 } };
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        })();
        if (endpoint === 'workspace/follow') {
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'baseline',
                value: {
                  items: [{ workspaceId: 'w-remote', path: '/remote', title: 'Remote WS', sessionIds: [remoteSessionUuid, archivedSessionUuid], updatedAt: 20 }],
                  archivedSessionIds: [archivedSessionUuid],
                  pinnedSessionIds: [],
                },
              };
              await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            },
          };
        }
        if (endpoint === 'terminal/watch') {
          return {
            async *[Symbol.asyncIterator]() {
              yield [{ id: terminalUuid, title: 'pwsh', state: 'running' }, { id: foreignTerminalUuid, title: 'other', state: 'running' }];
              await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            },
          };
        }
        if (endpoint === 'terminal/attach') {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'snapshot', sequence: 0, screen: 'remote$ ', writable: true, info: { id: payload.args.id, state: 'running' } };
              for await (const item of uplink) {
                signal.throwIfAborted();
                if (refuseNextWrite) {
                  refuseNextWrite = false;
                  yield { type: 'ack', sequence: item.sequence, refusal: 'read-only' };
                  continue;
                }
                terminalInputs.push(item);
                if (holdNextWrite) {
                  const entered = heldWriteEntered;
                  holdNextWrite = false;
                  entered?.();
                  await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                  return;
                }
                yield { type: 'ack', sequence: item.sequence };
              }
            },
          };
        }
        throw Object.assign(new Error(`Unsupported stream: ${endpoint}`), { code: 'METHOD_NOT_ALLOWED' });
      },
    };

    const terminalOwners = new Map([[`${remoteSessionUuid}/${foreignTerminalUuid}`, 'other-client']]);
    const loopback = createLoopbackHandler([allowedPort]);
    const makePair = createPair(hostGateway, { loopback, terminalOwners, archivedSessionIds: [archivedSessionUuid] });

    // Attach our in-memory transport directly onto the real ClientModeRuntime instance
    // (using its real remoteTypertGateway and real gatewaySwitch without network I/O)
    realClientRuntime.devices = async () => [{ deviceId: 'host-remote', name: 'Office-PC', online: true, clientVersion: remotePkg.version, harnessVersion: '0.2.2-rc.5' }];
    // Keep Remote's actual native pool, replacing only its dial with synthetic I/O.
    let poolDials = 0, dialFailure, pooledPair;
    const nativeConnect = realClientRuntime.connection.connect;
    realClientRuntime.ensureIdentity = async () => {};
    realClientRuntime.connection.connect = async hostId => {
      assert.equal(hostId, 'host-remote');
      const dial = ++poolDials;
      if (dialFailure) { const error = dialFailure; dialFailure = undefined; throw error; }
      const pair = await makePair(remote);
      pooledPair = pair;
      const rpc = pair.rpcClient.rpc;
      pair.rpcClient.rpc = async (method, payload, signal) => {
        if (dial === 1 && method === 'harness.transport.describe') {
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        return rpc(method, payload, signal);
      };
      return { client: pair.rpcClient, target: { deviceId: hostId }, features: { remoteGateway: true, sessionFormat: 3 } };
    };
    const healthPool = new HostChannels(realClientRuntime, { healthIntervalMs: 10, healthTimeoutMs: 30 });
    const keepAlive = setTimeout(() => {}, 1500);
    let oldLease, freshLease;
    try {
      const until = AbortSignal.timeout(1000);
      oldLease = await healthPool.retain('host-remote', until);
      await assert.rejects(oldLease.query(async (_, active) => {
        await new Promise((_, reject) => active.addEventListener('abort', () => reject(active.reason), { once: true }));
      }, until), { code: 'HEALTH_TIMEOUT' });
      freshLease = await healthPool.retain('host-remote', until);
      const features = await freshLease.query((live, signal) => live.client.rpc('harness.transport.describe', {}, signal), until);
      assert.ok(features.capabilities.includes('harness.remote.v3'));
      assert.equal(poolDials, 2, 'Remote must dial instead of returning the stale pooled carrier');
      assert.equal(realClientRuntime.gatewaySwitch.status().mode, 'local');
      console.log(`PASS native Remote ${remotePkg.version} pool: silent stale carrier evicted and fresh RPC roundtrip succeeds`);
      // Same client, different projection: the cached adapter would replay the
      // old snapshot then synthesize a projection frame outside the DSH journal.
      for (const title of ['First', 'Updated']) {
        historyTitle = title;
        const follow = freshLease.open('session/follow', { args: { request: { address: { kind: 'session', sessionId: remoteSessionUuid }, assistantStream: true } } }, until)[Symbol.asyncIterator]();
        try {
          const first = (await follow.next()).value;
          assert.equal(first.type, 'snapshot'); assert.equal(first.projections.values.title, title);
          assert.equal((await follow.next()).value.type, 'assistant-stream');
        } finally { await follow.return(); }
      }
      assert.equal(poolDials, 2);
      console.log(`PASS Remote ${remotePkg.version}: same-client follow receives updated snapshot, not synthetic projection`);
      // The native pool must surface policy closes through the stream abort
      // reason, even when the community stream itself only reports EOF.
      const gateway = new FederatedGateway({ channels: healthPool, baseHost: 'host-remote', descriptor: () => ({}) });
      const signal = AbortSignal.timeout(3000), peer = { principal: { kind: 'owner' }, signal };
      const follow = () => gateway.open('session/follow', { args: { request: { address: { kind: 'session', sessionId: remoteSessionUuid } } } }, signal, peer)[Symbol.asyncIterator]();
      for (const code of ['TRANSPORT_CLOSED', 'CONNECTION_REPLACED']) {
        const stream = follow();
        assert.equal((await stream.next()).value.type, 'snapshot');
        assert.equal((await stream.next()).value.type, 'assistant-stream');
        const next = stream.next(), dials = poolDials;
        pooledPair.disconnect(Object.assign(new Error('policy close'), { code, retryable: false }));
        await assert.rejects(next, error => error.code === code && error.details.retryable === false);
        assert.equal(poolDials, dials);
      }
      const beforeSetup = poolDials;
      dialFailure = Object.assign(new Error('handshake timed out'), { code: 'TRANSPORT_SETUP_FAILED' });
      const resumed = follow();
      try {
        assert.equal((await resumed.next()).value.type, 'snapshot');
        assert.equal(poolDials, beforeSetup + 2, 'one failed setup and one successful redial');
      } finally { await resumed.return(); }
      console.log(`PASS Remote ${remotePkg.version}: terminal closes propagated, failed transport setup retried`);
    } finally {
      clearTimeout(keepAlive);
      await oldLease?.release(); await freshLease?.release(); await healthPool.dispose();
      await realClientRuntime.closeAllPooledConnections();
      realClientRuntime.connection.connect = nativeConnect;
    }
    realClientRuntime.withToolRemote = async (hostId, signal, query) => {
      assert.equal(hostId, 'host-remote');
      activeGeneration++;
      currentPair = await makePair(remote);
      const fakeRemote = {
        target: { deviceId: hostId, name: 'Office-PC' },
        client: currentPair.rpcClient,
        features: { remoteGateway: true, terminal: true, sessionFormat: 3 },
        harnessVersion: '0.2.2-rc.5',
      };
      try {
        return await query(fakeRemote, signal);
      } finally {
        currentPair.bridge.closeAll();
      }
    };

    const federation = createFederatedRuntime(strictCtx);
    const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
    try {
      // 2. Workspaces & sessions via UnifiedCatalog + FederatedGateway
      const readRemote = createRemoteReader(federation.channels);
      const catalog = new UnifiedCatalog(strictCtx, { readRemote });
      const snapshot = await catalog.run('snapshot');
      assert.equal(snapshot.computers.length, 2);
      assert.equal(snapshot.computers[1].hostId, 'host-remote');
      assert.equal(snapshot.computers[1].workspaces[0].workspaceId, 'w-remote');
      assert.equal(snapshot.computers[1].sessions[0].title, 'Remote Session');
      assert.equal(realClientRuntime.gatewaySwitch.status().mode, 'local');

      const { taskResultTool } = await loadCandidate('federated-task-result.js');
      const task = taskResultTool({ get: strictCtx.get, tools: { get: name => ['remote_read_session', 'remote_wait_sessions'].includes(name) } }, federation.channels, peer.signal);
      taskProbe = true;
      try {
        const target = { hostId: 'host-remote', backend: 'harness', workspaceId: 'w-remote', sessionId: remoteSessionUuid };
        const beforeSend = activeGeneration;
        await assert.rejects(realClientRuntime.runSessionTool('remote_send_message', { ...target, operationId: 'offline_fixture_bad', message: 'synthetic', mode: 'steer' }, peer.signal), /unrecognized_keys.*|mode/);
        assert.equal(activeGeneration, beforeSend, 'invalid tool mode must not dial');
        const receipt = await realClientRuntime.runSessionTool('remote_send_message', { ...target, operationId: 'offline_fixture_123', message: 'synthetic' }, peer.signal);
        assert.equal(receipt.status, 'accepted');
        assert.ok(receipt.requestId && receipt.requestId !== receipt.operationId);
        assert.equal(taskRows[1].event.data.source.rpcId, receipt.requestId);
        const answer = await task.execute({ ...target, requestId: receipt.requestId }, { signal: peer.signal, agent: {} });
        assert.deepEqual(answer, { status: 'ended', turn: 7, reason: 'completed', text: 'seven', endSeq: 3, nextSeq: 3 });
        taskProbe = 'live';
        const live = await task.execute({ ...target, requestId: receipt.requestId, timeoutMs: 2000 }, { signal: peer.signal, agent: {} });
        assert.deepEqual(live, answer);
        // Exercise the actual runtime and bridge through the Enhanced tool.
        const { installDelivery } = await loadCandidate('federated-delivery.js');
        const definition = { description: 'stock', parameters: { properties: { operationId: { type: 'string' } } },
          execute: (args, exec) => realClientRuntime.runSessionTool('remote_send_message', args, exec.signal) };
        let restore;
        installDelivery({ effect(fn) { restore = fn(); }, on() {}, tools: { getRegistration: () => definition } }, () => realClientRuntime);
        const queued = await definition.execute({ ...target, operationId: 'explicit_queue_001', message: 'later', mode: 'queue' }, peer);
        assert.equal(queued.status, 'accepted');
        assert.equal(taskRows[1].event.data.source.rpcId, queued.requestId);
        taskProbe = 'steer';
        const request = await definition.execute({ ...target, operationId: 'default_steer_001', message: 'synthetic' }, peer);
        restore();
        assert.equal(request.status, 'accepted');
        const shared = await task.execute({ ...target, requestId: queued.requestId }, { signal: peer.signal, agent: {} });
        assert.equal(shared.status, 'shared_turn');
        assert.deepEqual(await task.execute({ ...target, requestId: request.requestId }, { signal: peer.signal, agent: {} }), shared);
        const history = await realClientRuntime.runSessionTool('remote_read_session', { ...target, cursor: shared.readCursor }, peer.signal);
        assert.deepEqual(history.records.map(r => r.seq), [0, 1, 2, 3]);
      } finally { taskProbe = false; }
      console.log('PASS stock validation, explicit queue, enhanced default steer, live wait and shared receipt read cursor');

      const checked = await selfCheck(strictCtx, federation, { hostId: 'host-remote' }, peer.signal, RUNTIME_VERSION);
      assert.equal(checked.hosts[0].checks.find(c => c.id === 'connection').state, 'pass');
      assert.equal(checked.hosts[0].checks.find(c => c.id === 'carrier').state, 'pass');
      assert.equal(checked.hosts[0].checks.find(c => c.id === 'terminal').state, 'pass');
      console.log('PASS [2/5] Workspaces, sessions, snapshot, and live selfCheck without global target switch');

      // 3. Resources: workspaceFiles/readBytes + checkSessionResources (dir, file, allowed & denied loopback preview)
      const gateway = new FederatedGateway({ ...federation, baseHost: 'local' });
      const listed = await gateway.call('session/list', { args: { _request: {} } }, peer.signal, peer);
      assert.equal(listed.ok, true);
      const archivedId = gateway.identities.encode('host-remote', 'session', archivedSessionUuid);
      const archivedRow = listed.value.items.find(row => row.sessionId === archivedId);
      assert.ok(archivedRow, 'archived remote row must remain listed');
      assert.deepEqual(archivedRow.projections, { kind: 'cached', asOfSeq: 3, values: { title: 'Archived Remote Session' } }, 'ds-harness-remote stripped archived row must be normalized to native kind: cached');
      const encodedSession = gateway.identities.encode('host-remote', 'session', remoteSessionUuid);
      const readRes = await gateway.call('workspaceFiles/readBytes', { args: { workspaceFileScopeId: encodedSession, path: 'README.md' } }, peer.signal, peer);
      assert.equal(readRes.ok, true);
      assert.deepEqual(Buffer.from(readRes.value.data), remoteFileBytes);

      const createPreview = loadLoopbackPreview();
      const resourceOk = await checkSessionResources({ ...federation, createPreview }, {
        hostId: 'host-remote',
        sessionId: remoteSessionUuid,
        path: '.',
        url: `http://127.0.0.1:${allowedPort}/index.txt`,
      }, peer.signal, peer);
      assert.equal(resourceOk.file.ok, true);
      assert.equal(resourceOk.file.kind, 'directory');
      assert.equal(resourceOk.page.ok, true);
      assert.equal(resourceOk.page.allowed, true);
      assert.equal(resourceOk.page.preview.ok, true);
      assert.equal(resourceOk.page.preview.complete, true);
      assert.equal(resourceOk.page.preview.bytes, Buffer.byteLength('hello-remote-preview'));

      const resourceDenied = await checkSessionResources({ ...federation, createPreview }, {
        hostId: 'host-remote',
        sessionId: remoteSessionUuid,
        url: `http://127.0.0.1:${deniedPort}/`,
      }, peer.signal, peer);
      assert.equal(resourceDenied.page.allowed, false);
      assert.equal(resourceDenied.page.code, 'LOOPBACK_PORT_DENIED');
      console.log('PASS [3/5] Resources: workspaceFiles/readBytes, directory stat, isolated loopback preview & denied port');

      // 4. Terminal attachment (UUID ids, sequence 1, typed/paste, Host refusal, watch, Host TerminalPolicy)
      const envRes = await gateway.call('terminal/environment', { args: { agentId: encodedSession } }, peer.signal, peer);
      assert.equal(envRes.ok, true);
      assert.equal(envRes.value.maxBufferedBytes, 256 * 1024);

      const createdTerm = await gateway.call('terminal/create', { args: { agentId: encodedSession, request: { id: terminalUuid } } }, peer.signal, peer);
      assert.equal(createdTerm.ok, true);

      const watchStop = new AbortController();
      const watchIter = gateway.open('terminal/watch', { args: { sessionId: encodedSession } }, watchStop.signal, peer)[Symbol.asyncIterator]();
      const roster = (await watchIter.next()).value;
      assert.deepEqual(roster.map(item => item.id), [terminalUuid], 'Host TerminalPolicy must filter out terminals owned by other devices');
      watchStop.abort();
      await watchIter.return();

      // Attempting to attach to a terminal owned by another device must be denied by Host TerminalPolicy
      const deniedAttach = gateway.open('terminal/attach', { args: { agentId: encodedSession, id: foreignTerminalUuid } }, peer.signal, peer, new StreamInput())[Symbol.asyncIterator]();
      await assert.rejects(deniedAttach.next(), { code: 'PERMISSION_DENIED' });

      // Host-side refusal on terminal/attach must propagate PERMISSION_DENIED via TerminalCarrierCompat -> openRemoteTerminal
      const refusedStop = new AbortController();
      const refusedUplink = new StreamInput();
      const refusedIter = gateway.open('terminal/attach', { args: { agentId: encodedSession, id: terminalUuid } }, refusedStop.signal, peer, refusedUplink)[Symbol.asyncIterator]();
      assert.equal((await refusedIter.next()).value.writable, true);
      refuseNextWrite = true;
      refusedUplink.push({ type: 'write', sequence: 1, data: 'refused-on-host', typed: false });
      await assert.rejects(refusedIter.next(), { code: 'PERMISSION_DENIED' });
      refusedStop.abort();
      refusedUplink.close();
      await refusedIter.return();

      const attachStop = new AbortController();
      const uplink = new StreamInput();
      const attachIter = gateway.open('terminal/attach', { args: { agentId: encodedSession, id: terminalUuid } }, attachStop.signal, peer, uplink)[Symbol.asyncIterator]();
      const snap = (await attachIter.next()).value;
      assert.equal(snap.type, 'snapshot');
      assert.equal(snap.writable, true);
      uplink.push({ type: 'write', sequence: 1, data: 'echo ok\n', typed: true });
      assert.deepEqual((await attachIter.next()).value, { type: 'ack', sequence: 1 });
      uplink.push({ type: 'resize', sequence: 2, cols: 110, rows: 32 });
      assert.deepEqual((await attachIter.next()).value, { type: 'ack', sequence: 2 });
      assert.deepEqual(terminalInputs, [
        { type: 'write', sequence: 1, data: 'echo ok\n' },
        { type: 'resize', sequence: 2, cols: 110, rows: 32 },
      ]);
      assert.equal(realClientRuntime.gatewaySwitch.status().mode, 'local');

      // 5. Disconnect during unacknowledged paste: immediate failure, zero false ack, queued chunk discarded (no replay), fresh carrier recovery
      const genBeforeDrop = activeGeneration;
      const enteredPaste = new Promise(resolve => { heldWriteEntered = resolve; });
      holdNextWrite = true;
      uplink.push({ type: 'write', sequence: 3, data: 'unacked-paste-1', typed: false });
      uplink.push({ type: 'write', sequence: 4, data: 'queued-paste-2', typed: false });
      await enteredPaste;
      const pendingNext = attachIter.next();
      currentPair.disconnect();
      await assert.rejects(pendingNext, error => error?.code === 'TRANSPORT_CLOSED' || /中断|断开|closed/i.test(error?.message || ''));
      attachStop.abort();
      uplink.close();
      await attachIter.return();
      assert.deepEqual(terminalInputs, [
        { type: 'write', sequence: 1, data: 'echo ok\n' },
        { type: 'resize', sequence: 2, cols: 110, rows: 32 },
        { type: 'write', sequence: 3, data: 'unacked-paste-1' },
      ], 'Queued follow-up paste chunk must never be replayed after disconnect');

      // Subsequent operation acquires a fresh carrier cleanly
      const afterDrop = await gateway.call('terminal/environment', { args: { agentId: encodedSession } }, peer.signal, peer);
      assert.equal(afterDrop.ok, true);
      assert.ok(activeGeneration > genBeforeDrop, 'Disconnected carrier must be evicted and re-acquired');
      console.log('PASS [4/5] Terminal attach (UUID ids, seq=1, typed/paste, Host refusal, native watch & TerminalPolicy)');
      console.log('PASS [5/5] Disconnect during unacknowledged paste, zero false ack/replay, and fresh carrier recovery');
    } finally {
      await federation.dispose();
      realClientRuntime.gatewaySwitch.restore();
    }
  } finally {
    if (httpServer) await new Promise(resolve => httpServer.close(resolve));
    await rm(tempIdentityDir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
