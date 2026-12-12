// Real installed WebServer and Host Connection, synthetic in-memory authorization.
// Binds a throwaway loopback port; no desktop session, profile, or Remote Host.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const anchor = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const load = name => import(pathToFileURL(anchor.resolve(name)).href);
  const { Context } = anchor('@deepseek-ai/cordis');
  const { WebServer } = await load('@deepseek-ai/dsh-host-webserver');
  const { ConnectionAuthentication, HostConnectionService } = await load('@deepseek-ai/dsh-client-connection');
  const { registerOwnerRoute } = await import('../owner-route.js');
  const { registerFederatedRoute } = await import('../federated-route.js');
  const app = new Context(), fibers = [];
  const mount = async (...args) => {
    const fiber = app.plugin(...args); fibers.push(fiber); await fiber.inertia;
    assert.equal(fiber.state, 2, String(fiber.error?.stack ?? fiber.error ?? 'fixture failed to mount'));
  };
  const seen = [], member = { principal: { kind: 'member' }, signal: new AbortController().signal };
  let verified = 0;
  try {
    await mount(WebServer, { host: '127.0.0.1', port: 0, compression: 'none' });
    if (ConnectionAuthentication) await mount(ConnectionAuthentication);
    await mount({ inject: ConnectionAuthentication ? ['connection.authentication'] : [], apply(ctx) {
      const connection = new HostConnectionService(ctx, [], {
        isAuthenticated(request) { verified++; return request.headers['x-fixture-role'] === 'owner'; },
        authenticateApi() { return undefined; },
      });
      if (ConnectionAuthentication) ctx.get('connection.authentication').register({ authenticate(request) {
        verified++;
        assert.equal(request.socket?.destroyed, false);
        const role = request.headers['x-fixture-role'];
        return role === 'owner' ? connection.browserPeer : role === 'member' ? member : undefined;
      } });
    } });
    await mount({ inject: ['connection', 'webServer'], apply(ctx) {
      registerOwnerRoute(ctx, '/dsh-remote-workspaces', (_, __, ___, peer) => {
        seen.push(peer); return { ok: true, value: { fixture: true } };
      });
      registerFederatedRoute(ctx, { baseHost: () => 'local' });
    } });
    const base = `http://127.0.0.1:${app.get('webServer').port}`;
    const post = (channel, method, role, headers = {}) => fetch(`${base}/${channel}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(role && { 'X-Fixture-Role': role }), ...headers },
      body: JSON.stringify({ type: 'client-request', rpcId: 'test', method, payload: {} }),
      signal: AbortSignal.timeout(2000),
    });
    const result = await post('dsh-remote-workspaces', 'status', 'owner');
    assert.equal(result.status, 200); assert.deepEqual((await result.json()).result.value, { fixture: true });
    assert.equal(verified, 1, 'one authentication decision per request');
    assert.equal(seen[0], app.get('connection').browserPeer);
    assert.equal((await post('dsh-session-hosts', 'attach', 'owner')).status, 200);
    assert.equal(verified, 2);
    assert.equal((await post('dsh-session-hosts', 'attach')).status, 401);
    if (ConnectionAuthentication) assert.equal((await post('dsh-session-hosts', 'attach', 'member')).status, 403);
    const before = verified;
    assert.equal((await post('dsh-remote-workspaces', 'status', 'owner', { Origin: 'http://different.invalid' })).status, 403);
    assert.equal(verified, before, 'the native source check must run before authentication');
    assert.equal(seen.length, 1);
    console.log(`PASS installed route admission (${ConnectionAuthentication ? 'WebServer-admitted Peer' : 'legacy Connection admission'}): owner only, one authentication, source fence intact`);
  } finally { for (const fiber of fibers.reverse()) await fiber.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
