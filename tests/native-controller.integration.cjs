// Opt-in installed-version integration test. Uses an isolated Cordis tree and
// synthetic carriers; never talks to the user's Host or reads conversation data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
(async () => {
  const install = process.env.DSH_INSTALL_DIR;
  assert.ok(install, 'Run under the installed Electron Node runtime');
  const resolve = createRequire(path.join(install, 'package.json'));
  const { Context } = resolve('@deepseek-ai/cordis');
  const load = id => import(pathToFileURL(resolve.resolve(id)).href);
  const api = await load('@deepseek-ai/dsh-api-gateway/client');
  const { installConnection } = await load('@deepseek-ai/dsh-client-connection/client');
  const { TypertRegistry } = await load('@deepseek-ai/dsh-typert-registry');
  const candidateDir = process.env.DSH_CANDIDATE_DIR || path.join(__dirname, '..');
  const { FederatedGateway } = await import(pathToFileURL(path.join(candidateDir, 'federated-gateway.js')).href);
  let factory;
  const context = { window: { __ModuleLoader__: { load(row) { factory = row.factory; } } }, console, queueMicrotask, AbortController, AbortSignal, setTimeout, clearTimeout, Symbol, Promise };
  vm.runInNewContext(fs.readFileSync(resolve.resolve('@deepseek-ai/dsh-api-session-controller/client'), 'utf8'), context);
  assert.equal(typeof factory, 'function');
  const store = {
    createSnapshotStore(initial) {
      let value = initial; const listeners = new Set();
      return { getSnapshot: () => value, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, set(next) { value = next; for (const fn of listeners) fn(); } };
    },
    notifySubscribers(listeners) { for (const listener of [...listeners]) listener(); },
  };
  const entry = factory(id => id === '@deepseek-ai/cordis' ? resolve(id) : id === '@deepseek-ai/dsh-api-gateway/client' ? api : id === '@deepseek-ai/dsh-client-store' ? store : (() => { throw new Error('Unexpected module ' + id); })());
  const calls = [], owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const raw = hostId => ({
    async call(endpoint, payload) {
      calls.push([hostId, endpoint, payload]);
      if (endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 'same', updatedAt: 1, running: false, blank: true, agentAvailable: true }] } };
      return { ok: true, value: { matched: true } };
    },
    open(endpoint, payload, signal) { return (async function* () {
      calls.push([hostId, endpoint, payload]);
      if (endpoint === 'session/follow') yield { type: 'snapshot', header: { id: 'same', version: 3, createdAt: 0, isSeeded: false }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 } };
      else if (endpoint === 'session/control') yield { type: 'baseline', value: { projections: {} } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    })(); },
  });
  const request = { type: 'object', properties: { sessionId: { type: 'string' }, address: { type: 'object', properties: { sessionId: { type: 'string' } } } } };
  const gateway = new FederatedGateway({ local: () => raw('local'), channels: { async retain(id) { return { ...raw(id), release: async () => {} }; } }, hosts: async () => [{ hostId: 'remote', name: 'Remote-PC', online: true }], descriptor: endpoint => ({ parameters: endpoint.startsWith('commands/') ? [{ wire: 'agentId', source: 'lookup', lookup: 'agent' }] : [{ wire: endpoint === 'session/list' ? '_request' : 'request', codec: { jsonSchema: request } }], result: {} }) });
  const remote = {
    $on: () => () => {},
    $stream: options => new api.RemoteStream({ generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} } }, options),
    commands: { execute: (agentId, line, attachments, signal) => gateway.call('commands/execute', { args: { agentId, line, attachments } }, signal, owner) },
    subagents: {},
    session: {
      list: args => gateway.call('session/list', { args: { _request: args } }, owner.signal, owner),
      follow: (args, signal) => gateway.open('session/follow', { args: { request: args } }, signal, owner),
      control: signal => gateway.open('session/control', { args: {} }, signal, owner),
    },
  };
  const ctx = new Context();
  const setup = ctx.plugin({ apply(scope) {
    scope.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } });
    scope.provide('remote', remote);
    scope.provide('typert', { contexts: { registerClient() {} } });
    scope.provide('fileUpload', {});
    scope.provide('remote.commands', remote.commands);
    scope.provide('remote.session', remote.session);
    scope.provide('remote.subagents', remote.subagents);
  } });
  await setup.inertia;
  assert.equal(setup.state, 2, 'isolated services activated');
  const fiber = ctx.plugin(entry);
  try {
    await fiber.inertia;
    assert.equal(fiber.state, 2, 'native controller activated');
    const sessions = ctx.get('sessions');
    await sessions.refresh();
    const remoteId = gateway.identities.encode('remote', 'session', 'same');
    assert.deepEqual([...sessions.list.getSnapshot().ids].sort(), ['same', remoteId].sort());
    const local = sessions.retain('same', { source: 'mainView' });
    const foreign = sessions.retain(remoteId, { source: 'mainView' });
    await Promise.all([local.ready, foreign.ready]);
    assert.notEqual(local.binding, foreign.binding);
    assert.equal(local.binding.session.sessionId, 'same');
    assert.equal(foreign.binding.session.sessionId, remoteId);
    await foreign.binding.session.command('/inspect');
    await local.binding.session.command('/inspect');
    assert.deepEqual(calls.filter(row => row[1] === 'commands/execute').map(row => [row[0], row[2].args.agentId]), [['remote', 'same'], ['local', 'same']]);
    foreign.release();
    assert.equal(sessions.binding('same'), local.binding);
    local.release();

    // Verify native ClientRemoteEvents + SessionManager.handleSessionAdded / refreshList
    // against kind-less archived projections (as emitted by ds-harness-remote@0.6.10)
    // and ensure repeated refreshes do not re-emit unchanged sessions or throw AggregateError.
    const archivedItems = [
      { sessionId: 'active-1', updatedAt: 100, running: false, blank: false, agentAvailable: false, projections: { kind: 'cached', asOfSeq: 5, values: { title: 'Active Remote' } } },
      { sessionId: 'archived-1', updatedAt: 90, running: false, blank: false, agentAvailable: false, projections: { asOfSeq: 3, values: { title: 'Archived Remote' } }, title: 'Archived Remote' },
      { sessionId: 'archived-no-seq', updatedAt: 85, running: false, blank: false, agentAvailable: false, projections: { values: { title: 'Archived No Seq' } } },
      { sessionId: 'archived-empty', updatedAt: 80, running: false, blank: false, agentAvailable: false, projections: { values: {} } },
    ];
    const catalogGate = Promise.withResolvers();
    const eventGateway = new FederatedGateway({
      local: () => ({
        call: async () => ({ ok: true, value: { items: [] } }),
        open: async (endpoint, _payload, signal) => (async function* () {
          if (endpoint === '$events') yield { type: 'ready', clientId: 'local-ev', host: { home: 'C:/' } };
          else if (endpoint === 'session/control') yield { type: 'baseline', value: { projections: {} } };
          else assert.fail(`Unexpected fixture stream: ${endpoint}`);
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        })(),
      }),
      channels: {
        async retain() {
          return {
            call: async ep => {
              if (ep !== 'session/list') return { ok: true, value: {} };
              await catalogGate.promise;
              return { ok: true, value: { items: archivedItems.map(item => ({ ...item })) } };
            },
            open: async (endpoint, _payload, signal) => (async function* () {
              if (endpoint === '$events') yield { type: 'ready', clientId: 'remote-ev', host: { home: 'C:/' } };
              else if (endpoint === 'session/control') yield { type: 'baseline', value: { projections: {} } };
              else assert.fail(`Unexpected fixture stream: ${endpoint}`);
              if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            })(),
            release: async () => {},
          };
        },
      },
      hosts: async () => [{ hostId: 'remote', name: 'Remote-PC', online: true }],
      descriptor: () => ({ parameters: [], result: {} }),
    });
    const evCtx = new Context();
    const listenerErrors = [], addedEvents = [];
    const origError = console.error;
    console.error = (...args) => listenerErrors.push(args);
    const evSetup = evCtx.plugin({ apply(scope) {
      installConnection(scope, { interactions: 'answer', transport: { rpc: {
        call: (_channel, endpoint, payload, signal) => eventGateway.call(endpoint, payload, signal, owner),
        open: (_channel, endpoint, payload, signal) => eventGateway.open(endpoint, payload, signal, owner),
      } } });
      new TypertRegistry(scope);
      scope.provide('fileUpload', {});
    } });
    await evSetup.inertia;
    const evApi = evCtx.plugin(api); await evApi.inertia;
    const evRemote = evCtx.get('remote');
    for (const name of ['dsh-api-session-controller', 'dsh-commands', 'dsh-subagent']) {
      await evRemote.$mount((await load(`@deepseek-ai/${name}/remote`)).default);
    }
    const published = Promise.withResolvers();
    const collector = evCtx.plugin({ inject: ['remote'], apply(scope) {
      scope.remote.$on('api-session/added', summary => {
        addedEvents.push(summary);
        if (addedEvents.length === archivedItems.length) published.resolve();
      });
    } });
    await collector.inertia;
    const evFiber = evCtx.plugin(entry); await evFiber.inertia;
    assert.equal(evFiber.state, 2);
    try {
      catalogGate.resolve();
      let deadline;
      try { await Promise.race([published.promise, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error(`Native event delivery timed out (${addedEvents.length} rows)`)), 2000); })]); }
      finally { clearTimeout(deadline); }
      const evSessions = evCtx.get('sessions');
      await evSessions.refresh();
      await evSessions.refresh();
      await new Promise(r => setTimeout(r, 80));
      assert.deepEqual(listenerErrors, [], 'native ClientRemoteEvents api-session/added listener must never throw AggregateError');
      assert.equal(addedEvents.length, 4, 'unchanged catalog rows must not be re-emitted on subsequent refreshes');
      const snap = evSessions.list.getSnapshot();
      assert.equal(snap.byId[eventGateway.identities.encode('remote', 'session', 'archived-1')]?.title, 'Archived Remote');
      assert.equal(snap.byId[eventGateway.identities.encode('remote', 'session', 'archived-no-seq')]?.title, 'Archived No Seq');
      assert.equal(snap.byId[eventGateway.identities.encode('remote', 'session', 'active-1')]?.title, 'Active Remote');
      assert.ok(snap.byId[eventGateway.identities.encode('remote', 'session', 'archived-empty')]);
    } finally {
      console.error = origError;
      await collector.dispose();
      await evFiber.dispose();
      await evApi.dispose();
      await evSetup.dispose();
    }
    console.log('PASS native ClientSessions retains local/remote bindings simultaneously, handles archived projections without AggregateError, and routes commands independently');
  } finally { await fiber.dispose(); await setup.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
