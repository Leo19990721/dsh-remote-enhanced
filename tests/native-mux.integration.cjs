// Isolated installed-native acceptance. Two synthetic Hosts, no user sessions,
// no real prompts, no GUI or profile changes. Exercises migration from native
// WebSocket mux to the plugin mux, generated codecs, recovery and live models.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { createServer } = require('node:http');
const { once } = require('node:events');
(async () => {
  const r = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const load = name => import(pathToFileURL(r.resolve(name)).href);
  const { Context } = r('@deepseek-ai/cordis');
  const { WebSocketServer, WebSocket } = r('ws');
  const connection = await load('@deepseek-ai/dsh-client-connection/client');
  const api = await load('@deepseek-ai/dsh-api-gateway/client');
  const { TypertRegistry } = await load('@deepseek-ai/dsh-typert-registry');
  const candidate = process.env.DSH_CANDIDATE_DIR || path.join(__dirname, '..');
  const { registerFederatedRoute } = await import(pathToFileURL(path.join(candidate, 'federated-route.js')).href);
  const localBase = process.argv.includes('--local-sidebar');
  const { installSessionCarrier } = await import('../client-carrier.js');
  const { installSessionModels } = await import('../client-models.js');
  const remotes = [];
  for (const name of ['dsh-api-session-controller', 'dsh-api-workspace-controller', 'dsh-api-settings-controller', 'dsh-commands', 'dsh-subagent']) remotes.push((await load('@deepseek-ai/' + name + '/remote')).default);
  const descriptors = new Map(remotes.flatMap(row => row.descriptors.map(d => [d.namespace + '/' + d.method, d])));
  const modelEndpoint = descriptors.has('models/catalog') ? 'models/catalog' : 'session/modelCatalog';
  const peerModelEndpoint = modelEndpoint === 'models/catalog' ? 'session/modelCatalog' : 'models/catalog';
  const calls = [], sockets = [], ownerStop = new AbortController();
  const owner = { principal: { kind: 'owner' }, signal: ownerStop.signal };
  const quotaCalls = [], handles = new Map(), closedHandles = [];
  const snapshot = { schemaVersion: 1, generatedAt: '2026-11-30T12:00:00.000Z', refreshing: false,
    antigravity: { status: 'ok', busy: false, failed: false, quota: { fetchedAt: '2026-11-30T12:00:00.000Z', credits: { remaining: 42 },
      windows: [{ group: 'Gemini', label: 'Weekly limit', remainingPercent: 95, resetAt: '2026-12-01T12:00:00.000Z' }] } },
    subscriptions: { busy: false, providers: ['codex', 'claude', 'grok', 'copilot'].map(provider => ({ provider, accounts: [] })) } };
  const quotaRpc = async (method, args) => {
    assert.equal(method, 'loopback.call'); quotaCalls.push(args);
    if (args.op === 'describe') return { ports: [48619] };
    if (args.op === 'http.open') {
      handles.set(args.id, args.method === 'POST' ? { accepted: true, refreshing: true, snapshot: { ...snapshot, refreshing: true } } : snapshot);
      return { status: args.method === 'POST' ? 202 : 200, headers: [] };
    }
    if (args.op === 'http.read') return { data: Buffer.from(JSON.stringify(handles.get(args.id))).toString('base64'), done: true };
    if (args.op === 'close') { assert.equal(handles.delete(args.id), true); closedHandles.push(args.id); return { closed: true }; }
    assert.fail('unexpected quota RPC');
  };
  let remoteOnline = true, remoteGeneration = 0, catalogFailures = 0, lateCatalog = false, modelVersion = 'v1';
  let dropHistory, historyFailures = 0;
  const remoteRecords = [];
  const record = seq => ({ type: 'event', event: { seq, time: seq, type: 'fixture/message', data: { text: 'message ' + seq } } });
  const drops = new Set(), modelChanges = new Map();
  const raw = hostId => ({
    async call(endpoint, payload) {
      calls.push([hostId, endpoint, payload]);
      if (hostId === 'remote' && !remoteOnline) throw new Error('HOST_OFFLINE');
      if (endpoint === 'session/list') {
        if (hostId === 'remote' && catalogFailures > 0) { catalogFailures--; throw new Error('synthetic initial catalog read failure'); }
        const items = [{ sessionId: 'same', updatedAt: 1, running: false, blank: false, agentAvailable: true }];
        if (hostId === 'remote' && lateCatalog) items.push({ sessionId: 'late', updatedAt: 2, running: false, blank: false, agentAvailable: true, projections: { kind: 'cached', asOfSeq: -1, values: { title: 'Late remote Session' } } });
        return { ok: true, value: { items } };
      }
      if (endpoint === 'session/modelCatalog' || endpoint === 'models/catalog') {
        if (endpoint !== (hostId === 'local' ? modelEndpoint : peerModelEndpoint)) return { ok: false, error: { code: 'gateway/invocation-unavailable', message: 'No such fixture method', details: {} } };
        return { ok: true, value: { groups: [{ id: hostId, name: hostId, models: [{ id: 'm', name: hostId + ' ' + modelVersion }] }], failures: [] } };
      }
      return { ok: true, value: undefined };
    },
    async open(endpoint, payload, signal, nativeMux = false) { return (async function* () {
      calls.push([hostId, endpoint, payload]);
      if (hostId === 'remote' && !remoteOnline) throw new Error('HOST_OFFLINE');
      let close;
      const ended = new Promise(resolve => { close = resolve; signal.addEventListener('abort', resolve, { once: true }); });
      if (hostId === 'remote') drops.add(close);
      try {
        if (endpoint === '$events') {
          yield { type: 'ready', clientId: 'c-' + hostId + '-' + remoteGeneration, host: { home: 'C:/' } };
          const changed = Promise.withResolvers(); modelChanges.set(hostId, changed.resolve);
          if (await Promise.race([changed.promise, ended.then(() => false)])) yield { type: 'emit', event: 'llm/models-updated', args: [] };
        }
        else if (endpoint === 'session/follow') {
          if (hostId === 'remote' && historyFailures > 0) {
            historyFailures--; throw Object.assign(new Error('reopen timeout'), { code: 'RPC_TIMEOUT' });
          }
          if (hostId === 'remote') dropHistory = close;
          const records = hostId === 'remote' ? [record(0), ...remoteRecords] : [], cursor = records.length - 1;
          yield { type: 'snapshot', header: { id: 'same', version: 3, createdAt: 0, isSeeded: false }, cursor, records, hasMore: false, projections: { asOfSeq: cursor, values: { modelSelection: { next: { provider: hostId, model: 'm' } }, ...cursor > 0 ? { title: 'Recovered' } : {} } }, assistantStream: { revision: 0 } };
          if (cursor === 1) { yield record(1); remoteRecords.push(record(2)); yield record(2); }
        }
        else if (endpoint === 'session/control') yield { type: 'baseline', value: { projections: {} } };
        else if (endpoint === 'workspace/follow') {
          const dates = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
          // Before migration the native controller must receive its own wire format.
          // After migration the synthetic remote still speaks the legacy protocol.
          const modern = (nativeMux || hostId === 'local') && descriptors.has('workspace/updateEnvironment');
          const row = { ...dates, workspaceId: 'w', title: 'Desktop', path: 'C:/Desktop', sessionIds: ['same', ...hostId === 'remote' && lateCatalog ? ['late'] : []] };
          const value = { items: [row], archivedSessionIds: [], pinnedSessionIds: [] };
          if (modern) {
            row.defaultEnvironmentId = 'env-w';
            value.environments = [{ ...dates, environmentId: 'env-w', resources: [{ kind: 'dir', path: row.path }] }];
          }
          yield { type: 'baseline', value };
        }
        const reason = await ended;
        if (reason instanceof Error) throw reason;
        if (!signal.aborted && hostId === 'remote') throw new Error('synthetic remote disconnect');
      } finally { signal.removeEventListener('abort', close); drops.delete(close); }
    })(); },
  });
  const host = new Context(), routes = new Map(), upgrades = new Map();
  host.connection = { admit: () => ({ peer: owner }) };
  host.webServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); }, registerUpgrade(route) { upgrades.set(route.path, route); return () => upgrades.delete(route.path); } };
  let inspectViews;
  const hostFiber = host.plugin({ apply(ctx) { inspectViews = registerFederatedRoute(ctx, { WebSocketServer, baseHost: () => localBase ? 'local' : 'remote', local: () => raw('local'), hosts: async () => [{ hostId: 'remote', name: 'Remote-PC', online: remoteOnline }], channels: { async retain(hostId) {
    assert.equal(hostId, 'remote');
    return { ...raw('remote'), query: (run, signal) => run({ client: { rpc: quotaRpc } }, signal), release: async () => {} };
  } }, descriptor: endpoint => descriptors.get(endpoint) }); } });
  await hostFiber.inertia; assert.equal(hostFiber.state, 2);
  let modelReads = 0;
  const server = createServer((req, res) => {
    if (req.url === '/dsh-session-hosts/modelCatalog') modelReads++;
    const route = [...routes.values()].find(row => req.url.startsWith(row.path + '/'));
    if (route) void route.handler(req, res).catch(error => res.destroy(error));
    else {
      const endpoint = new URL(req.url, 'http://test').pathname.slice(5); let body = '';
      req.on('data', chunk => body += chunk); req.on('end', async () => {
        try { const m = JSON.parse(body), result = await raw('remote').call(endpoint === modelEndpoint ? peerModelEndpoint : endpoint, m.payload); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ type: 'server-response', rpcId: m.rpcId, result })); }
        catch (error) { res.destroy(error); }
      });
    }
  });
  // The original installed Gateway client speaks its real native mux protocol.
  const original = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const route = upgrades.get(new URL(req.url, 'http://test').pathname);
    if (route) { route.handler(req, socket, head); return; }
    original.handleUpgrade(req, socket, head, ws => {
      const streams = new Map();
      ws.on('message', bytes => {
        const m = JSON.parse(bytes);
        if (m.type === 'cancel') { streams.get(m.streamId)?.abort(); return; }
        if (m.type !== 'open') return;
        const stop = new AbortController(); streams.set(m.streamId, stop);
        void (async () => { try { for await (const value of await raw('remote').open(m.endpoint, m.payload, stop.signal, true)) if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'item', streamId: m.streamId, value })); } finally { streams.delete(m.streamId); } })();
      });
      ws.once('close', () => { for (const control of streams.values()) control.abort(); });
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const ctx = new Context(); const fibers = [];
  const keepAlive = setInterval(() => {}, 1000);
  let carrier, undoModels, clientEntry, activeMux;
  const store = { createSnapshotStore(initial) { let value = initial; const listeners = new Set(); return { getSnapshot: () => value, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, set(next) { value = next; for (const fn of listeners) fn(); }, update(fn) { const next = { ...value }; fn(next); this.set(next); } }; }, notifySubscribers(listeners) { for (const fn of [...listeners]) fn(); } };
  function browserModule(name, modules) {
    let factory;
    vm.runInNewContext(fs.readFileSync(r.resolve(name + '/client'), 'utf8'), { window: { __ModuleLoader__: { load(row) { factory = row.factory; } } }, console, queueMicrotask, AbortController, AbortSignal, setTimeout, clearTimeout, Symbol, Promise, crypto: require('node:crypto').webcrypto });
    return factory(id => modules[id] || (() => { throw new Error('Unexpected module ' + id); })());
  }
  // UI exports are never rendered; this test exercises the installed model service only.
  const modules = { 'react': {}, 'react/jsx-runtime': {}, 'react-dom': {}, '@deepseek-ai/cordis': r('@deepseek-ai/cordis'), '@deepseek-ai/dsh-api-gateway/client': api, '@deepseek-ai/dsh-client-store': store };
  let phase = 'setup';
  const bounded = async promise => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Native mux timed out: ' + phase)), 5000); })]); }
    finally { clearTimeout(timer); }
  };
  const wait = async predicate => {
    const until = Date.now() + 4000;
    while (!predicate()) { if (Date.now() > until) throw new Error('Native mux acceptance timed out: ' + phase); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  try {
    const setup = ctx.plugin({ apply(scope) { connection.installConnection(scope, { interactions: 'answer', transport: { fetch: (url, init) => fetch(new URL(url, base), init), streamBaseUrl: base, createWebSocket(url) {
      sockets.push(url); const socket = new WebSocket(url);
      if (url.includes('/dsh-session-hosts/mux')) activeMux = socket;
      return socket;
    } } }); new TypertRegistry(scope); scope.provide('fileUpload', {}); } }); fibers.push(setup); await setup.inertia; assert.equal(setup.state, 2);
    const apiFiber = ctx.plugin(api); fibers.push(apiFiber); await apiFiber.inertia;
    for (const remote of remotes) await ctx.get('remote').$mount(remote);
    const sessionFiber = ctx.plugin(browserModule('@deepseek-ai/dsh-api-session-controller', modules)); fibers.push(sessionFiber); await sessionFiber.inertia; assert.equal(sessionFiber.state, 2);
    const workspaceModule = browserModule('@deepseek-ai/dsh-api-workspace-controller', modules);
    // Reproduce an existing native model whose one-shot consumer already ended.
    // Do not start a workspace subscription on its behalf in this fixture.
    const missingFollow = localBase || process.argv.includes('--missing-follow');
    const workspaceFiber = ctx.plugin(missingFollow ? { inject: workspaceModule.inject, apply(scope) {
      const model = new workspaceModule.ClientWorkspaceModel(scope.remote.workspace);
      new workspaceModule.WorkspaceController(scope, model);
      if (localBase) {
        const dates = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
        model.replaceBaseline({ items: [{ ...dates, workspaceId: 'old', title: 'Desktop（Remote-PC）', path: 'C:/Desktop', sessionIds: [], defaultEnvironmentId: 'old' }],
          environments: [{ ...dates, environmentId: 'old', resources: [{ kind: 'dir', path: 'C:/Desktop' }] }], archivedSessionIds: [], pinnedSessionIds: [] });
        model.handleStreamFailure(new (r('@deepseek-ai/dsh-typert-protocol').RemoteError)('gateway/internal', 'offline', {}, { cause: new api.RemoteStreamCarrierError('lost') }));
      }
    } } : workspaceModule);
    fibers.push(workspaceFiber); await workspaceFiber.inertia; assert.equal(workspaceFiber.state, 2);
    const sessions = ctx.get('sessions'); await sessions.refresh();
    const before = sessions.retain('same', { source: 'mainView' }); await before.ready;
    const binding = before.binding;
    assert.ok(sockets.some(url => url.includes('/api/remote.mux')));
    // The installed 0.4 ModelDirectoryResolver injects locale at activation.
    const uiSetup = ctx.plugin({ apply(scope) {
      scope.provide('slots', { entries: () => [], inject(_key, factory) { scope.effect(factory); }, subscribe: () => () => {} });
      scope.provide('locale', { register: () => () => {}, bind: () => key => key });
    } }); fibers.push(uiSetup); await uiSetup.inertia;
    const models = browserModule('@deepseek-ai/dsh-client-ui-model-selection', { ...modules, '@deepseek-ai/dsh-client-ui-primitives': {}, '@deepseek-ai/dsh-client-ui-primitives/client': {}, '@deepseek-ai/dsh-util-values': r('@deepseek-ai/dsh-util-values') });
    const modelFiber = ctx.plugin(models.ModelDirectoryResolver); fibers.push(modelFiber); await modelFiber.inertia; assert.equal(modelFiber.state, 2);
    const resolver = ctx.get('modelDirectories'), rawResolver = resolver[Symbol.for('cordis.original')];
    const nativeFor = rawResolver.directoryFor, a = resolver.directoryFor('same'), nativeCatalog = a.catalog;
    phase = 'native selector ready before hot mount';
    await wait(() => a.store.getSnapshot().routable);
    // Execute the generated production client entry, including its recovery
    // listener. Only transport URLs and empty UI slots are synthetic.
    // Keep the first aggregate responses local-only: the initial remote
    // reference must survive until catalog recovery publishes its row.
    catalogFailures = localBase ? 0 : 2;
    let factory;
    vm.runInNewContext(fs.readFileSync(path.join(candidate, 'native-client.js'), 'utf8'), { window: { __ModuleLoader__: { load(row) { factory = row.factory; } } }, console, queueMicrotask, AbortController, AbortSignal, setTimeout, clearTimeout, Symbol, Promise, crypto: require('node:crypto').webcrypto, fetch: (url, init) => fetch(new URL(url, base), init), TextDecoder, URL, Blob, ReadableStream, JSON, Object, Error });
    const quotaServices = []; let quotaNotices = 0, quotaDisposals = 0, detachedNotices = 0;
    const quotaConsumer = ctx.plugin({ apply(scope) {
      scope.inject(['remoteSubscriptionQuota'], injected => {
        const service = injected.get('remoteSubscriptionQuota');
        assert.equal(service, injected.remoteSubscriptionQuota);
        quotaServices.push(service);
        const unsubscribe = service.subscribe(() => quotaNotices++);
        injected.effect(() => () => { unsubscribe(); quotaDisposals++; });
      });
    } }); fibers.push(quotaConsumer); await quotaConsumer.inertia;
    assert.equal(ctx.get('remoteSubscriptionQuota'), undefined);
    assert.equal(quotaServices.length, 0);
    let resets = 0;
    ctx.on('connection/reset', () => { resets++; });
    clientEntry = ctx.plugin(factory(id => modules[id] || (() => { throw new Error('Unexpected client module ' + id); })()));
    phase = 'production client activation'; await bounded(clientEntry.inertia); assert.equal(clientEntry.state, 2);
    if (localBase) {
      phase = 'local base with a stale remote folder, missing subscription and retained error';
      const remoteRow = () => inspectViews().flatMap(view => view.hosts).find(row => row.hostId === 'remote');
      const model = ctx.get('workspaces').list;
      await wait(() => remoteRow()?.catalogReady && remoteRow().streams['session/control']?.state === 'ready');
      assert.equal(remoteRow().workspaceReady, false);
      assert.equal(model.getSnapshot().items[0].title, 'Desktop（Remote-PC）');
      assert.equal(model.getSnapshot().items[0].sessionIds.length, 0);
      const id = 'dsh-peer:["remote","session","same"]';
      await wait(() => remoteRow()?.workspaceReady && sessions.list.getSnapshot().byId[id]);
      const recovered = model.getSnapshot();
      assert.equal(recovered.state, 'idle'); assert.equal(recovered.error, null);
      assert.deepEqual(Array.from(recovered.items, w => w.title), ['Desktop', 'Desktop（Remote-PC）']);
      assert.deepEqual(Array.from(recovered.items[1].sessionIds), [id]);
      assert.equal(sessions.binding('same'), binding);
      assert.equal(calls.filter(([host, method]) => host === 'remote' && method === 'workspace/follow').length, 1);
      before.release();
      console.log('PASS local base: stale empty folder + control only -> correct remote session, one follow, original binding');
      return;
    }
    phase = 'optional quota service install and exact remote responses';
    await wait(() => quotaServices.length === 1 && quotaNotices >= 1);
    const quota = ctx.get('remoteSubscriptionQuota');
    assert.equal(quota, quotaServices[0]);
    const remoteId = 'dsh-peer:["remote","same"]', localQuotaId = 'dsh-peer:["local","session","same"]';
    assert.deepEqual({ ...quota.ownerOf('same') }, { hostId: 'remote', isRemote: true, hostName: undefined });
    assert.deepEqual({ ...quota.ownerOf(localQuotaId) }, { hostId: 'local', isRemote: false, hostName: undefined });
    const beforeRead = quotaNotices;
    const value = { ok: true, hostId: 'remote', hostName: 'Remote-PC', isRemote: true, snapshot };
    assert.deepEqual(await quota.read(remoteId), value);
    assert.equal(quotaNotices, beforeRead + 1, 'learning the Host name notifies the consumer');
    assert.equal(quota.ownerOf('same').hostName, 'Remote-PC');
    assert.deepEqual(await quota.refresh('same', { scope: 'antigravity', provider: 'antigravity' }), { ...value, accepted: true, refreshing: true, snapshot: { ...snapshot, refreshing: true } });
    assert.deepEqual(await quota.read(localQuotaId), { ok: false, hostId: 'local', isRemote: false, reason: 'local-session' });
    assert.equal(quotaNotices, beforeRead + 1, 'a known Host name is not republished');
    assert.deepEqual(quotaCalls.map(args => args.op), ['describe', 'http.open', 'http.read', 'close', 'describe', 'http.open', 'http.read', 'close']);
    assert.deepEqual(quotaCalls.filter(args => args.op === 'http.open').map(args => [args.method, args.path]), [['GET', '/quota'], ['POST', '/quota/refresh']]);
    assert.deepEqual(JSON.parse(Buffer.from(quotaCalls[5].body, 'base64')), { scope: 'antigravity', provider: 'antigravity' });
    assert.equal(handles.size, 0); assert.equal(new Set(closedHandles).size, 2);
    const stopDetached = quota.subscribe(() => detachedNotices++); stopDetached();
    phase = 'native workspace migration';
    await sessions.refresh();
    await wait(() => ctx.get('workspaces').list.getSnapshot().items.length === 2);
    if (missingFollow) {
      assert.equal(calls.filter(([id, method]) => id === 'remote' && method === 'workspace/follow').length, 1);
      console.log('PASS missing native consumer: one recovered workspace subscription on the original model');
    }
    assert.deepEqual(Array.from(ctx.get('workspaces').list.getSnapshot().items, row => row.title), ['Desktop', 'Desktop（Remote-PC）']);
    const localId = 'dsh-peer:' + JSON.stringify(['local', 'session', 'same']);
    const local = sessions.retain(localId, { source: 'mainView' }); await local.ready;
    assert.equal(sessions.binding('same'), binding);
    await wait(() => calls.filter(row => row[0] === 'remote' && row[1] === 'session/follow').length >= 2);
    phase = 'existing and newly mounted selectors load without opening the menu';
    const b = resolver.directoryFor(localId);
    assert.notEqual(a.catalog, nativeCatalog); assert.equal(resolver.directoryFor('same'), a);
    const routable = () => a.store.getSnapshot().routable && b.store.getSnapshot().routable;
    await wait(() => resets > 0 && routable());
    assert.equal(modelReads, 2, 'startup reconnect must preload only once per Host');
    assert.equal(a.store.getSnapshot().groups[0].id, 'remote'); assert.equal(b.store.getSnapshot().groups[0].id, 'local');
    phase = 'one model refresh per affected Host, even for dual notifications';
    for (const [hostId, current, other] of [['remote', a, b], ['local', b, a]]) {
      const initial = current.catalog.store.getSnapshot(), unaffected = other.catalog.store.getSnapshot();
      const reads = () => calls.filter(([id, endpoint]) => id === hostId && endpoint === (id === 'remote' ? peerModelEndpoint : modelEndpoint)).length;
      const count = reads();
      modelChanges.get(hostId)(true);
      await wait(() => current.catalog.store.getSnapshot() !== initial && current.store.getSnapshot().routable);
      assert.equal(reads(), count + 1); assert.equal(other.catalog.store.getSnapshot(), unaffected);
    }
    const localFollowCount = () => calls.filter(row => row[0] === 'local' && row[1] === 'session/follow').length;
    const localCount = localFollowCount();
    const beforeOffline = quotaNotices;
    phase = 'history-only disconnect without an events or socket reset';
    const history = sessions.manager.sessions.get('same').eventSource;
    await wait(() => history.getSnapshot().entries.length === 1);
    const eventsCount = () => calls.filter(row => row[0] === 'remote' && row[1] === '$events').length;
    const eventOpens = eventsCount(), socketCount = sockets.length;
    remoteRecords.push(record(1)); historyFailures = 2;
    dropHistory(Object.assign(new Error('shared probe failed'), { code: 'HEALTH_TIMEOUT' }));
    await wait(() => history.getSnapshot().entries.length === 3);
    assert.deepEqual(Array.from(history.getSnapshot().entries, row => row.event.data.text), ['message 0', 'message 1', 'message 2']);
    assert.equal(binding.session.projections.faceOf('title').getSnapshot(), 'Recovered');
    assert.equal(binding.session.getSnapshot().openState, 'open'); assert.equal(binding.session.getSnapshot().openError, null);
    assert.equal(historyFailures, 0); assert.equal(eventsCount(), eventOpens); assert.equal(sockets.length, socketCount);
    assert.equal(quotaNotices, beforeOffline); assert.equal(localFollowCount(), localCount);
    console.log('PASS accepted history generation replaced after isolated HEALTH_TIMEOUT and two failed reopens, no duplicate entries');
    phase = 'whole remote Host offline and online';
    remoteOnline = false; for (const drop of drops) drop();
    await wait(() => binding.session.getSnapshot().openError !== null && quotaNotices === beforeOffline + 1);
    assert.equal(local.binding.session.getSnapshot().openError, null);
    remoteOnline = true; remoteGeneration++;
    await wait(() => binding.session.getSnapshot().openState === 'open' && quotaNotices === beforeOffline + 2);
    assert.equal(detachedNotices, 0, 'unsubscribe prevents offline and recovery notifications');
    assert.equal(sessions.binding('same'), binding);
    assert.equal(localFollowCount(), localCount);
    assert.equal(binding.session.getSnapshot().openError, null);
    assert.ok(sockets.some(url => url.includes('/dsh-session-hosts/mux')));
    phase = 'resident session return without reloading';
    const remoteCount = calls.filter(row => row[0] === 'remote' && row[1] === 'session/follow').length;
    local.release(); before.release();
    const returned = sessions.retain('same', { source: 'mainView' }); await returned.ready;
    assert.ok(returned.binding === binding, 'a cold or delayed catalog must not retire the recently viewed native binding');
    assert.equal(calls.filter(row => row[0] === 'remote' && row[1] === 'session/follow').length, remoteCount);
    returned.release();
    phase = 'late remote catalog recovery through installed native events';
    lateCatalog = true; catalogFailures = 2;
    for (const drop of drops) drop();
    await wait(() => sessions.list.getSnapshot().byId.late?.displayTitle === 'Late remote Session');
    assert.ok(ctx.get('workspaces').list.getSnapshot().items.find(row => row.title === 'Desktop（Remote-PC）').sessionIds.includes('late'));
    assert.equal(catalogFailures, 0);
    const catalogState = inspectViews().flatMap(view => view.hosts).find(row => row.hostId === 'remote');
    assert.equal(catalogState.catalogReady, true); assert.equal(catalogState.rows, 2);
    assert.equal(catalogState.eventReady, true);
    assert.doesNotMatch(JSON.stringify(inspectViews()), /Late remote Session|sessionId|viewId|\"late\"/);
    phase = 'same-view reconnect restores cached titles without replaying remote added events';
    const replayed = [], beforeReset = resets, beforeEvents = eventsCount();
    const offAdded = ctx.get('remote').$on('api-session/added', row => replayed.push(row.sessionId));
    const beforeView = sockets.filter(url => url.includes('/dsh-session-hosts/mux')).at(-1);
    activeMux.terminate();
    await wait(() => resets > beforeReset && eventsCount() > beforeEvents);
    await sessions.refresh();
    await wait(() => sessions.list.getSnapshot().byId.late?.displayTitle === 'Late remote Session');
    phase = 'both selectors routable after same-view reconnect';
    await wait(routable);
    assert.equal(sockets.filter(url => url.includes('/dsh-session-hosts/mux')).at(-1), beforeView);
    assert.deepEqual(replayed, []);
    offAdded();
    console.log('PASS same-view reset retained remote sessions and restored cached titles with zero duplicate additions');
    phase = 'idle browser view eviction and native reconnect';
    await wait(routable);
    const names = state => state.groups[0].models[0].name;
    assert.deepEqual([a, b].map(row => names(row.store.getSnapshot())), ['remote v1', 'local v1']);
    const previousResets = resets;
    const beforeEviction = binding;
    const muxUrl = sockets.filter(url => url.includes('/dsh-session-hosts/mux')).at(-1);
    const expiredViewId = new URL(muxUrl).searchParams.get('viewId');
    const evict = await fetch(base + 'dsh-session-hosts/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'synthetic-expiry', method: 'close', payload: { viewId: expiredViewId } }) });
    assert.equal((await evict.json()).result.ok, true);
    modelVersion = 'v2';
    await wait(() => sockets.filter(url => url.includes('/dsh-session-hosts/mux')).some(url => new URL(url).searchParams.get('viewId') !== expiredViewId));
    await wait(() => ctx.get('connection').state.getSnapshot() === 'connected');
    await wait(() => beforeEviction.session.getSnapshot().openState === 'open');
    assert.equal(sessions.binding('same'), beforeEviction);
    await wait(() => resets > previousResets && routable() && inspectViews().flatMap(view => view.hosts).some(row => row.hostId === 'remote' && row.eventReady && row.catalogReady));
    await wait(() => inspectViews().flatMap(view => view.hosts).some(row => row.hostId === 'remote' && row.workspaceReady && row.workspaceSessions === 2));
    await wait(() => sessions.list.getSnapshot().byId.late?.displayTitle === 'Late remote Session');
    assert.equal(resolver.directoryFor('same'), a); assert.equal(resolver.directoryFor(localId), b);
    assert.deepEqual([a, b].map(row => names(row.store.getSnapshot())), ['remote v2', 'local v2']);
    assert.deepEqual((await Promise.all([a.load(), b.load()])).map(names), ['remote v2', 'local v2']);
    console.log('PASS connection reset refreshed both retained selectors from v1 to v2 without duplicate startup loads');
    const retainedAcrossReload = sessions.retain('same', { source: 'mainView' }); await retainedAcrossReload.ready;
    phase = 'production client unload';
    let staleNotices = 0;
    quota.subscribe(() => staleNotices++);
    const resetsBeforeUnload = resets, readsBeforeUnload = modelReads;
    await bounded(clientEntry.dispose());
    await wait(() => resets > resetsBeforeUnload);
    assert.equal(modelReads, readsBeforeUnload, 'unloaded adapter ignores the native reconnect');
    assert.equal(rawResolver.directoryFor, nativeFor); assert.equal(a.catalog, nativeCatalog);
    assert.equal(ctx.get('remoteSubscriptionQuota'), undefined);
    assert.equal(quotaDisposals, 1, 'Cordis disposes an injected consumer automatically');
    const beforeDisposedRead = quotaCalls.length;
    assert.equal((await quota.read('same')).reason, 'unavailable');
    assert.equal(quotaCalls.length, beforeDisposedRead, 'a stale service cannot dispatch after dispose');
    phase = 'production client reactivation';
    clientEntry = ctx.plugin(factory(id => modules[id] || (() => { throw new Error('Unexpected client module ' + id); })()));
    await bounded(clientEntry.inertia);
    phase = 'restored selector preloads after hot reactivation';
    assert.notEqual(a.catalog, nativeCatalog); assert.equal(resolver.directoryFor('same'), a);
    await wait(() => a.store.getSnapshot().routable);
    phase = 'reactivated workspace follow and service reinjection';
    await wait(() => quotaServices.length === 2 && inspectViews().flatMap(view => view.hosts).some(row => row.hostId === 'remote' && row.workspaceRows === 1));
    assert.equal(sessions.binding('same'), beforeEviction);
    assert.notEqual(quotaServices[1], quota);
    assert.equal(ctx.get('remoteSubscriptionQuota'), quotaServices[1]);
    assert.equal(quotaServices[1].ownerOf('same').hostName, undefined);
    assert.deepEqual(await quotaServices[1].read('same'), value);
    assert.equal(staleNotices, 0, 'old listeners do not survive reactivation');
    retainedAcrossReload.release();
    console.log('PASS installed native migration, resident return, model isolation, remote-only history recovery, evicted browser-view reconnect, quota service read/refresh/disposal and plugin reactivation');
  } catch (error) {
    console.error('Native mux failure phase:', phase, error?.stack || error?.message || String(error)); throw error;
  } finally {
    await bounded(clientEntry?.dispose());
    undoModels?.();
    for (const fiber of fibers.reverse()) await fiber.dispose();
    await carrier?.dispose(); ownerStop.abort(); clearInterval(keepAlive);
    await hostFiber.dispose();
    for (const socket of original.clients) socket.terminate(); await new Promise(resolve => original.close(resolve));
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
