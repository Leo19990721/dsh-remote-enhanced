// Run with the installed Electron (ELECTRON_RUN_AS_NODE=1). Real ASAR
// services and the installed Remote bundle use two synthetic Hosts only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const fs = require('node:fs');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const vm = require('node:vm');

test('installed FileUpload, Remote remount, view replacement, and remote prompt receipts cooperate', { timeout: 15000 }, async t => {
  assert.ok(process.versions.electron, 'Run with the installed Electron runtime, not PATH node');
  const r = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const official = createRequire(path.join(process.env.DSH_PROFILE_DIR, 'package.json'));
  const load = name => import(pathToFileURL(r.resolve(name)).href);
  const { Context } = r('@deepseek-ai/cordis');
  const { RemoteError } = await load('@deepseek-ai/dsh-typert-protocol');
  const { FileUploads } = await load('@deepseek-ai/dsh-client-file-upload');
  const { RemoteTypertGateway, HarnessRemoteBridge } = await import(pathToFileURL(official.resolve('ds-harness-remote')).href);
  const { registerFederatedRoute } = await import('../federated-route.js');
  const { SurfaceIdentities } = await import('../federated-identities.js');
  const { formatFileMention } = await load('@deepseek-ai/dsh-file-reference/grammar');
  const remotes = await Promise.all(['dsh-api-session-controller', 'dsh-client-file-upload'].map(name => load(`@deepseek-ai/${name}/remote`)));
  const descriptors = new Map(remotes.flatMap(({ default: row }) => row.descriptors.map(d => [d.namespace + '/' + d.method, d])));
  assert.ok(descriptors.get('session/prompt').parameters[0].codec.create().shape.content);
  assert.equal(descriptors.get('session/updateQueue').parameters[0].codec.create().safeParse({ sessionId: 's', itemId: 'i', action: { kind: 'edit', content: [{ type: 'file', receiptId: 'r' }] } }).success, false);

  const tmp = path.join(__dirname, '../tmp');
  await mkdir(tmp, { recursive: true });
  const dir = await mkdtemp(path.join(tmp, 'asar-uploads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const localPath = path.join(dir, '本机 报告.txt'), existing = path.join(dir, '对方已有.txt');
  const fileBytes = Buffer.from('本机磁盘上的精确字节');
  await Promise.all([writeFile(localPath, fileBytes), writeFile(existing, 'should not upload')]);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1dAAAAAASUVORK5CYII=', 'base64');
  const large = Buffer.alloc(2 * 1024 * 1024 + 17, 0x41);
  const files = new Map(), hostUploads = [], prompts = [];
  const nativeHost = new Context();
  const fixtureFiber = nativeHost.plugin({ apply(scope) {
    scope.provide('agents', { get: id => files.get(id) });
    scope.provide('commands', { registerFileReceiptResolver: () => () => {} });
    scope.provide('connection', { fetch: { register: route => { files.set('http-route', route); return () => files.delete('http-route'); } } });
    scope.provide('attachments', {
      isAttachmentError: () => false,
      async admitEncodedFile({ data, name }) { return store(name, Buffer.from(data, 'base64'), 'encoded'); },
      async saveFileStream({ data, name }) { return store(name, Buffer.concat(await Array.fromAsync(data)), 'raw'); },
      imageLimits: { mediaTypes: ['image/png'], maxImageBytes: large.length, maxMessageImageBytes: large.length },
      async saveImages(inputs) { return inputs.map(({ data, name, mediaType }) => ({ ...store(name, data, 'image'), mediaType, width: 1, height: 1 })); },
    });
  } });
  await fixtureFiber.await();
  const fileFiber = nativeHost.plugin(FileUploads);
  await fileFiber.await();
  t.after(async () => { await fileFiber.dispose(); await fixtureFiber.dispose(); });
  const nativeFile = nativeHost.get('fileUploads');
  const agent = id => {
    if (!files.has(id)) files.set(id, { id, session: { header: {} } });
    return files.get(id);
  };
  function store(name, bytes, type) {
    hostUploads.push({ name, bytes: Buffer.from(bytes), type });
    return { attachmentId: 'stored-' + hostUploads.length, name: name ?? 'file', bytes: bytes.byteLength };
  }
  const localUploads = {
    uploadStream: request => { assert.equal(request.sessionId, 'same'); return nativeFile.uploadStream({ ...request, sessionId: agent('local/same').id }); },
    uploadImageStream: request => { assert.equal(request.sessionId, 'same'); return nativeFile.uploadImageStream({ ...request, sessionId: agent('local/same').id }); },
  };
  function remoteBridge(host) {
    const target = agent(host + '/same');
    const bridge = new HarnessRemoteBridge({ async dispatch(endpoint, { args }, signal) {
      if (endpoint === 'fileReferences/list') {
        assert.equal(args.agentId, 'same');
        return { ok: true, value: args.query === existing ? [{ kind: 'file', path: existing }] : [] };
      }
      if (endpoint === 'workspaceFiles/stat') return { ok: false, error: { code: 'workspace-file/not-found', message: 'missing', details: {} } };
      if (endpoint === 'fileUploads/upload') {
        assert.equal(args.agentId, 'same');
        return { ok: true, value: await nativeFile.upload(target, args.request, signal) };
      }
      if (endpoint === 'session/prompt') {
        const request = descriptors.get(endpoint).parameters[0].codec.create().parse(args.request);
        assert.equal(request.sessionId, 'same');
        for (const block of request.content) if (block.type === 'file') assert.ok(nativeFile.resolve(target, block.receiptId), 'receipt belongs to this target Session');
        prompts.push([host, request]);
        return { ok: true, value: { accepted: true } };
      }
      assert.fail(`Unexpected Remote dispatch ${endpoint}`);
    }, failure: error => ({ code: error.code || 'FAILED' }) }, () => {}, undefined, r(path.join(process.env.DSH_INSTALL_DIR, 'package.json')).version,
    undefined, undefined, undefined, undefined, async body => {
      // The installed Remote bridge selects uploadAttachment; the receiving
      // handler is the actual ASAR file-upload Connection route and result codec.
      const { endpoint, payload } = body;
      assert.equal(payload.sessionId, 'same');
      assert.equal(endpoint, payload.mediaType === undefined ? 'file' : 'image');
      const bytes = Buffer.from(payload.data, 'base64');
      assert.equal(bytes.toString('base64'), payload.data);
      const { mediaType, name } = payload;
      const query = new URLSearchParams({ sessionId: target.id, ...(mediaType === undefined ? {} : { mediaType }), ...(name === undefined ? {} : { name }) });
      const response = await files.get('http-route').fetch(new Request(`http://127.0.0.1/api/session/uploadFileBinary?${query}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes }));
      return { status: response.status, json: await response.json() };
    });
    let chunked = 0;
    const gateway = new RemoteTypertGateway({ async rpc(method, args, signal) {
      signal?.throwIfAborted();
      switch (method) {
        case 'harness.remote.call': return bridge.call(args);
        case 'harness.remote.transfer.open': chunked++; return bridge.openTransfer(args);
        case 'harness.remote.transfer.chunk': return bridge.appendTransfer(args);
        case 'harness.remote.transfer.commit': return bridge.commitTransfer(args);
        case 'harness.remote.transfer.close': return bridge.closeTransfer(args);
        default: assert.fail(`Unexpected Remote RPC ${method}`);
      }
    } });
    return { call: (...args) => gateway.dispatch(...args), chunked: () => chunked };
  }
  const hosts = new Map(['base', 'peer'].map(host => [host, remoteBridge(host)]));
  const channels = { async retain(host) { assert.ok(hosts.has(host)); return hosts.get(host); } };
  const ownerStop = new AbortController(), owner = { principal: { kind: 'owner' }, signal: ownerStop.signal };
  const routes = [], routeDisposers = [];
  registerFederatedRoute({ connection: { admit: () => ({ peer: owner }) }, webServer: { register(route) { routes.push(route); return () => routes.pop(); } },
    effect(factory) { routeDisposers.push(...factory()); }, waterfall(_event, _args, next) { return next(); },
  }, { baseHost: () => 'base', descriptor: id => descriptors.get(id), channels, fileUploads: localUploads,
    local: () => ({ async call(endpoint, { args: { request } }) { prompts.push(['local', request]); return { ok: true, value: { accepted: true } }; } }) });
  const server = createServer((req, res) => { const route = routes[0]; if (route) void route.handler(req, res).catch(e => res.destroy(e)); else res.writeHead(503).end(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    ownerStop.abort();
    for (const dispose of routeDisposers.reverse()) await dispose();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  });

  const base = `http://127.0.0.1:${server.address().port}/`;
  const uploadPosts = [], attachViews = [], officialPosts = [];
  const globalHost = 'other-global-target';
  const originalStatus = { mode: 'remote', connected: true, backend: 'harness', target: { deviceId: globalHost } };
  let lastView, serial = 0;
  const rpc = { async call(channel, method, payload, signal) {
    if (channel === '/ds-harness-remote') return { ok: true, value: { mode: 'local' } };
    assert.equal(channel, '/dsh-session-hosts');
    const rpcId = String(++serial);
    const response = await fetch(new URL(channel.slice(1) + '/' + method, base), { method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ type: 'client-request', method, rpcId, payload }) });
    const { result } = await response.json();
    if (method === 'attach' && result.ok) { lastView = result.value.viewId; attachViews.push({ ...payload }); }
    return result;
  } };
  const document = { baseURI: base, body: {}, head: { append() {} }, documentElement: { dataset: {}, hasAttribute: () => false, classList: { toggle() {}, remove() {} } },
    createElement: () => ({ dataset: {}, remove() {} }), querySelector: () => null };
  const factories = new Map();
  const page = vm.createContext({ console, crypto, document, location: new URL(base), Blob, File, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
    Response, Request, ReadableStream, MutationObserver: class { observe() {} disconnect() {} }, EventSource: class {
      constructor(url) {
        assert.equal(url, 'ds-harness-remote/status.events');
        queueMicrotask(() => { if (!this.closed) this.onmessage?.({ data: JSON.stringify(originalStatus) }); });
      }
      close() { this.closed = true; }
    },
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, btoa, atob, __ModuleLoader__: { load(row) { factories.set(row.id, row.factory); } },
    async fetch(input, init) {
      const url = new URL(input, base);
      if (url.pathname.endsWith('/dsh-session-hosts/upload')) uploadPosts.push([url.searchParams.get('viewId'), url.searchParams.get('sessionId')]);
      if (url.pathname === '/ds-harness-remote/status' || url.pathname === '/ds-harness-remote/plugin.route') {
        const request = JSON.parse(init.body);
        const value = request.method === 'status' ? originalStatus : (() => {
          officialPosts.push(request.payload);
          return { status: 200, json: { ok: true, value: { receiptId: 'official', file: { attachmentId: 'official-id', name: 'test', bytes: 1 } } } };
        })();
        return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value } });
      }
      return fetch(url, init);
    },
  });
  vm.runInContext('globalThis.window = globalThis;', page);
  const modules = { react: {}, 'react-dom': {}, '@deepseek-ai/cordis': r('@deepseek-ai/cordis') };
  const browserModule = (id, filename) => {
    vm.runInContext(fs.readFileSync(filename, 'utf8'), page, { filename });
    const factory = factories.get(id); assert.ok(factory);
    return factory(key => { assert.ok(Object.hasOwn(modules, key), `Unknown browser module ${key}`); return modules[key]; });
  };
  const browser = new Context(), fibers = [];
  t.after(async () => { for (const fiber of fibers.reverse()) await fiber.dispose(); });
  const mount = async plugin => { const fiber = browser.plugin(plugin); fibers.push(fiber); await fiber.await(); return fiber; };
  const list = { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} };
  await mount({ apply(scope) {
    for (const [name, service] of Object.entries({ connection: { rpc, isLoopback: true, reconnect() {} }, typert: { remotes: { list: () => [...descriptors.values()], get: id => descriptors.get(id) } },
      remote: { $on() {} }, workspaces: { list }, sessions: { list }, slots: { inject() {}, entries: () => [], subscribe: () => () => {} },
      locale: { register: () => () => {}, bind: () => key => key }, modelDirectories: { directoryFor() {} },
    })) scope.provide(name, service);
  } });
  await mount(browserModule('@deepseek-ai/dsh-client-file-upload', r.resolve('@deepseek-ai/dsh-client-file-upload/client')));
  const service = browser.get('fileUpload'), raw = service[Symbol.for('cordis.original')];
  assert.equal(Object.hasOwn(raw, 'post'), false);
  const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(raw), 'post');
  assert.equal(native.configurable && native.writable, true);
  const candidate = await mount(browserModule('@local/dsh-remote-enhanced', path.join(__dirname, '../native-client.js')));
  const officialPath = official.resolve('ds-harness-remote/client');
  let officialFiber = await mount(browserModule('ds-harness-remote', officialPath));
  const ids = new SurfaceIdentities('base'), peerId = ids.encode('peer', 'session', 'same'), localId = ids.encode('local', 'session', 'same');
  const evicted = lastView;
  assert.equal((await rpc.call('/dsh-session-hosts', 'close', { viewId: evicted })).ok, true);
  const uploadedImage = await service.uploadImage(peerId, new File([image], '粘贴 图片.png', { type: 'image/png' }), 'image/png', '粘贴 图片.png');
  assert.equal(uploadedImage.ok, true);
  assert.equal(uploadedImage.value.image.width, 1);
  assert.notEqual(lastView, evicted);
  assert.deepEqual(uploadPosts.slice(0, 2), [[evicted, peerId], [lastView, peerId]]);
  assert.deepEqual(attachViews, [{}, { baseHost: 'base' }]);
  assert.deepEqual(hostUploads[0].bytes, image);
  assert.deepEqual(officialPosts, [], 'late official post was never used for the addressed peer');

  await officialFiber.dispose();
  officialFiber = await mount(browserModule('ds-harness-remote', officialPath));
  const concurrent = await Promise.all([1, 2, 3].map(n => service.upload(peerId, new File([large], `附件 ${n}.bin`), `附件 ${n}.bin`)));
  assert.ok(concurrent.every(value => value.ok && value.value.file.bytes === large.length));
  assert.ok(hostUploads.slice(1, 4).every(value => value.type === 'raw' && value.bytes.equals(large)));
  assert.equal(hosts.get('peer').chunked(), 3, 'large uploads used real Remote transfer open/chunk/commit');
  assert.equal((await service.upload('same', new Blob(['base-remote']), '全局 Remote.txt')).ok, true);
  assert.equal((await service.upload(localId, new Blob(['local']), '本机.txt')).ok, true);
  assert.deepEqual(uploadPosts.slice(-2).map(([, id]) => id), ['same', localId]);
  const mention = p => formatFileMention({ path: p, kind: 'file' }, false);
  const promptText = `保留 ${mention(existing)} 并传 ${mention(localPath)} 完成`;
  const request = { requestId: 'queued', sessionId: peerId, mode: 'queue', content: [{ type: 'text', text: promptText }, { type: 'file', receiptId: uploadedImage.value.receiptId }] };
  assert.equal((await browser.get('connection').rpc.call('/api', 'session/prompt', { args: { request } })).ok, true);
  assert.equal(prompts[0][0], 'peer');
  const sent = prompts[0][1].content;
  assert.deepEqual(sent.filter(part => part.type === 'text').map(part => part.text), [`保留 ${mention(existing)} 并传 `, ' 完成']);
  assert.equal(sent.filter(part => part.type === 'file').length, 2);
  assert.deepEqual(hostUploads.at(-1), { name: '本机 报告.txt', bytes: fileBytes, type: 'encoded' });
  const beforeLocal = hostUploads.length;
  assert.equal((await browser.get('connection').rpc.call('/api', 'session/prompt', { args: { request: { ...request, sessionId: localId, content: [{ type: 'text', text: promptText }] } } })).ok, true);
  assert.equal(prompts.at(-1)[1].content[0].text, promptText);
  assert.equal(hostUploads.length, beforeLocal);

  await candidate.dispose();
  assert.equal(Object.getOwnPropertyDescriptor(raw, 'post')?.get, undefined);
  assert.equal((await service.upload('same', new Blob(['x']), 'after.txt')).value.receiptId, 'official');
  assert.equal(officialPosts.at(-1).targetDeviceId, globalHost);
  await officialFiber.dispose();
  // An official mount before ours also survives our unload byte-for-byte.
  officialFiber = await mount(browserModule('ds-harness-remote', officialPath));
  const savedPost = Object.getOwnPropertyDescriptor(raw, 'post');
  const reattached = await mount(browserModule('@local/dsh-remote-enhanced', path.join(__dirname, '../native-client.js')));
  assert.equal((await service.upload(peerId, new Blob(['after remount']), '再传.txt')).ok, true);
  await reattached.dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(raw, 'post'), savedPost);
  await officialFiber.dispose();
});
