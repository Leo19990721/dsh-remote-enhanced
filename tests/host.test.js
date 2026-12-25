import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject } from '../native-host.js';
import * as adapter from '../remote-adapter.js';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { createRemoteReader } from '../remote-adapter.js';
import { WebSocketServer } from 'ws';
import { remoteProfile } from './helpers/remote-profile.js';

test('Remote 0.6.10 mounts the Session attach endpoint via dsHarnessRemoteClient and keeps workspace RPC owner-only', async t => {
  assert.ok(inject.includes(adapter.REMOTE_CLIENT_SERVICE));
  assert.equal(adapter.REMOTE_CLIENT_SERVICE, 'dsHarnessRemoteClient');
  const profileDirectory = await remoteProfile(t, { version: '0.6.10' });
  const tools = new Map(), routes = new Map();
  const disposers = [];
  t.after(async () => { for (const disposer of disposers.reverse()) await disposer(); });
  const runtime = { status: () => ({ mode: 'local' }), gatewaySwitch: { local() {} }, withToolRemote() {}, remoteTypertGateway() {} };
  const ctx = {
    root: { baseDir: profileDirectory },
    inject(keys) { assert.deepEqual(keys, ['sessionProjections', 'loader']); },
    effect: factory => { const disposer = factory(); if (typeof disposer === 'function') disposers.push(disposer); else if (disposer?.[Symbol.iterator]) for (const item of disposer) if (typeof item === 'function') disposers.push(item); return () => {}; },
    connection: { admit: request => request.admission },
    webServer: { register: value => { routes.set(value.path, value); return () => {}; }, registerUpgrade: () => () => {} },
    tools: { register: value => { tools.set(value.name, value); return () => {}; } },
    dsHarnessRemoteClient: runtime,
    typert: { remotes: { get() {} }, local: { get() {} } },
    get: name => name === 'profileContext' ? { dir: profileDirectory } : name === 'dsHarnessRemoteClient' ? runtime : undefined,
  };
  await apply(ctx);
  const tool = tools.get('remote_workspaces');
  assert.deepEqual(tools.get('remote_task_result').parameters.required, ['hostId', 'workspaceId', 'sessionId']);
  assert.ok(!tool.parameters.properties.action.enum.includes('remote_task_result'));
  const signal = new AbortController().signal;
  const { Readable } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  async function request(kind, action = 'status', path = '/dsh-remote-workspaces', admittedPeer) {
    const req = Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'test', method: action, payload: {} })]);
    Object.assign(req, { url: `${path}/${action}`, method: 'POST', headers: { 'content-type': 'application/json' }, admission: { peer: { principal: { kind }, signal } } });
    const res = Object.assign(new EventEmitter(), {
      body: '', writeHead(code) { this.code = code; }, write(chunk) { this.body += Buffer.from(chunk).toString('utf8'); return true; },
      end(body) { if (body) this.write(body); this.writableEnded = true; },
    });
    await routes.get(path).handler(req, res, admittedPeer);
    return res;
  }
  assert.equal(routes.get('/dsh-session-hosts')?.kind, 'prefix');
  const attached = await request('owner', 'attach', '/dsh-session-hosts');
  assert.equal(attached.code, 200);
  const attachResult = JSON.parse(attached.body).result;
  assert.equal(attachResult.ok, true);
  assert.equal(attachResult.value.baseHost, 'local');
  assert.match(attachResult.value.viewId, /^[\da-f-]{36}$/);
  const denied = await request('member');
  assert.equal(denied.code, 403);
  const supplied = kind => ({ principal: { kind }, signal });
  // Re-admitting would return the opposite Peer and change the authorization decision.
  assert.equal(routes.get('/dsh-remote-workspaces').auth, 'required');
  assert.equal(routes.get('/dsh-session-hosts').auth, 'required');
  assert.equal((await request('member', 'status', '/dsh-remote-workspaces', supplied('owner'))).code, 200);
  assert.equal((await request('owner', 'status', '/dsh-remote-workspaces', supplied('member'))).code, 403);
  assert.equal((await request('member', 'attach', '/dsh-session-hosts', supplied('owner'))).code, 200);
  assert.equal((await request('owner', 'attach', '/dsh-session-hosts', supplied('member'))).code, 403);
  const allowed = JSON.parse((await request('owner')).body).result;
  const same = await tool.execute({ action: 'status' }, { signal });
  assert.equal(allowed.ok, true); assert.deepEqual(allowed.value, same);
  for (const snippet of [
    'hostId: "local"',
    'remote_send_message',
    'remote_read_session',
    'remote_wait_sessions',
    'remote_interrupt_session',
    'local_list_sessions',
    'local_read_session',
    'local_create_session',
    'local_send_message',
    'local_wait_sessions',
    'local_interrupt_session',
    'local_get_operation',
    'send_message',
  ]) {
    assert.ok(tool.description.includes(snippet), `remote_workspaces description must mention ${snippet}`);
  }
  assert.match(tool.parameters.properties.hostId.description, /local_\*/);
  runtime.devices = async () => [];
  const checked = await request('owner', 'selfCheck');
  assert.equal(checked.code, 200);
  const initial = JSON.parse(checked.body).result.value;
  assert.deepEqual(initial, await tool.execute({ action: 'selfCheck' }, { signal }));
  assert.equal(initial.local.runtimeVersion, manifest.version);
  assert.equal(initial.local.installedVersion, manifest.version);
  assert.equal(initial.local.versionStatus, 'match');
  assert.equal((await request('member', 'selfCheck')).code, 403);

  const enhanced = join(profileDirectory, 'node_modules', '@local', 'dsh-remote-enhanced', 'package.json');
  const remote = join(profileDirectory, 'node_modules', 'ds-harness-remote', 'package.json');
  const nextVersion = '99.0.0';
  await writeFile(enhanced, JSON.stringify({ name: manifest.name, version: nextVersion }));
  await writeFile(remote, JSON.stringify({ name: 'ds-harness-remote', version: '0.6.11', exports: { './package.json': './package.json' } }));
  const after = await tool.execute({ action: 'selfCheck' }, { signal });
  assert.equal(after.local.version, manifest.version, 'legacy field still identifies the running entry');
  assert.equal(after.local.runtimeVersion, manifest.version);
  assert.equal(after.local.installedVersion, nextVersion);
  assert.equal(after.local.versionStatus, 'mismatch');
  assert.equal(after.local.state, 'warn');
  assert.equal(after.local.checks.find(row => row.id === 'remoteVersion').actual, '0.6.11');
  const diagnostics = await tool.execute({ action: 'diagnostics' }, { signal });
  assert.deepEqual(diagnostics.installation, after.local);
  assert.deepEqual(diagnostics.mux, { pingTimeouts: 0, closes: [] });
  assert.deepEqual(diagnostics.teardowns, []);
  assert.deepEqual(diagnostics.teardownCounts, {});
  await writeFile(enhanced, JSON.stringify({ name: manifest.name, version: 'invalid\nprivate' }));
  const unknown = (await tool.execute({ action: 'diagnostics' }, { signal })).installation;
  assert.equal(unknown.versionStatus, 'unknown');
  assert.equal(unknown.installedVersion, null);
  assert.equal(unknown.runtimeVersion, manifest.version);
  assert.doesNotMatch(JSON.stringify(unknown), /private/);
});
test('remoteClient resolves dsHarnessRemoteClient and propagates real Cordis access errors', () => {
  const runtime = { name: 'remote-client' };
  assert.equal(adapter.remoteClient({ get: name => name === adapter.REMOTE_CLIENT_SERVICE ? runtime : undefined }), runtime);
  assert.equal(adapter.remoteClient({ [adapter.REMOTE_CLIENT_SERVICE]: runtime }), runtime);
  assert.equal(adapter.remoteClient({ get: () => undefined }), undefined);
  const uninjectedCordis = new Proxy({ get: () => undefined }, {
    get(target, prop, receiver) {
      if (prop === adapter.REMOTE_CLIENT_SERVICE) throw new Error(`cannot get property "${adapter.REMOTE_CLIENT_SERVICE}" without inject`);
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => adapter.remoteClient(uninjectedCordis), /without inject/);
});
test('invalid quota port configuration fails before registering Host resources', async () => {
  for (const remoteQuotaPort of [null, '48619', 1023, 65536, 48619.5, NaN]) {
    await assert.rejects(apply({}, { remoteQuotaPort }), /remoteQuotaPort must be an integer between 1024 and 65535/);
  }
});

test('profile location follows the operating computer instead of a copied old path', async () => {
  for (const dir of ['C:/Users/another-user/.dsh/profiles/desktop', 'D:/Harness Data/profiles/work']) {
    assert.equal(adapter.remoteProfileDirectory({ get: name => name === 'profileContext' ? { dir } : undefined }, { profileDirectory: 'C:/old-computer/profile' }), dir);
  }
  assert.equal(adapter.remoteProfileDirectory({ get: () => undefined }, { profileDirectory: 'D:/explicit/profile' }), 'D:/explicit/profile');
  assert.throws(() => adapter.remoteProfileDirectory({ get: () => undefined }), /profile directory unavailable/);
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(patch, /profileDirectory|C:\/|Users|Leo/);
  assert.match(patch, /filePreviewTargets:\s*\[\]/);
});
test('preview uses its declared WebSocket dependency without needing a Remote manifest', async () => {
  assert.equal(adapter.loadWebSocketServer(), WebSocketServer);
  const createPreview = adapter.loadLoopbackPreview();
  const preview = createPreview({});
  await preview.close();
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.dependencies, { semver: '>=7.8.6', ws: '>=8.18.3' });
  assert.equal(manifest.peerDependencies['ds-harness-remote'], '*');
  assert.equal(Object.hasOwn(manifest.engines, 'dsh'), false);
  assert.equal(manifest.engines.node, '>=24');
});
test('catalog adapter rejects missing carrier interfaces and unsupported Hosts', async () => {
  const reader = createRemoteReader(), signal = new AbortController().signal;
  await assert.rejects(reader({}, 'remote', signal), /Remote read-only carrier unavailable/);
  await assert.rejects(reader({
    withToolRemote: async (_hostId, active, query) => query({ features: { remoteGateway: false } }, active),
    remoteTypertGateway: () => assert.fail('Must not open an unsupported gateway'),
  }, 'remote', signal), /Harness sessions unavailable/);
});
test('adapter reads metadata through Remote carrier and closes only its own follow stream', async () => {
  const reader = createRemoteReader();
  const operations = [];
  const client = {
    withToolRemote: async (hostId, signal, query) => {
      operations.push(['carrier', hostId]);
      return query({ features: { remoteGateway: true } }, signal);
    },
    remoteTypertGateway: () => ({
      open: async (endpoint, payload, signal) => {
        operations.push(['open', endpoint, payload]);
        return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: { type: 'baseline', value: { items: [{ workspaceId: 'w' }], archivedSessionIds: ['hidden'] } } }), return: async () => { assert.equal(signal.aborted, true); operations.push(['close-follow']); return { done: true }; } }) };
      },
      invoke: async request => { operations.push(['invoke', request.namespace, request.method]); return { items: [{ sessionId: 's' }] }; },
    }),
  };
  const result = await reader(client, 'remote', new AbortController().signal);
  assert.deepEqual(result.archivedSessionIds, ['hidden']); assert.equal(result.sessions[0].sessionId, 's');
  assert.deepEqual(operations.map(row => row[0]), ['carrier', 'open', 'close-follow', 'invoke']);
  assert.deepEqual(operations.at(-1), ['invoke', 'session', 'list']);
});
