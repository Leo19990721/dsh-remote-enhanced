import test from 'node:test';
import assert from 'node:assert/strict';
import { installDelivery } from '../federated-delivery.js';

const input = { backend: 'harness', hostId: 'pc', workspaceId: 'desk', sessionId: 's', operationId: 'operation-abcdef', message: 'hello' };
function fixture() {
  const sent = [], effects = [];
  const gateway = { dispatch(endpoint, payload) { sent.push([endpoint, payload.args.request]); return payload.args.request; } };
  let sessions = { async onHost(args, signal, query) { await Promise.resolve(); return query(gateway, signal); } };
  const issue = (args, signal) => sessions.onHost(args, signal, (target, active) => {
    assert.equal(active, signal);
    return target.dispatch('session/prompt', { args: { request: { sessionId: args.sessionId, requestId: args.operationId,
      mode: 'queue', content: [{ type: 'text', text: args.message }] } } }, active);
  });
  const tool = { name: 'remote_send_message', description: 'original', parameters: { properties: { operationId: { type: 'string' } } },
    async execute(args, exec) {
      assert.ok(!Object.hasOwn(args, 'mode'));
      if (args.backend !== 'harness') return 'acp';
      if (exec.wait) await exec.wait;
      if (exec.other) await issue(exec.other, exec.signal);
      return issue(args, exec.signal);
    } };
  const original = { ...tool }, onHost = sessions.onHost;
  let registration = tool, refresh;
  const changes = [];
  const ctx = { emit() { changes.push(Boolean(registration?.parameters.properties.mode)); refresh(); }, tools: { getRegistration: name => name === tool.name ? registration : undefined },
    effect(fn) { effects.push(fn()); }, on(event, listener) { assert.equal(event, 'tools/change'); refresh = listener; } };
  installDelivery(ctx, () => ({ sessionTools: sessions }));
  return { sent, gateway, issue, sessions, onHost, original, tool, dispose: () => effects.reverse().forEach(f => f()),
    changes, swap() { sessions = { onHost }; return sessions; }, replace(t) { registration = t; refresh(); } };
}

test('default and explicit steer affect only their own AI dispatch, even across awaits', async () => {
  const f = fixture();
  const hold = Promise.withResolvers();
  const first = f.tool.execute(Object.freeze({ ...input }), { wait: hold.promise, other: { ...input, operationId: 'unrelated-operation' } });
  const queued = await f.tool.execute({ ...input, operationId: 'another-operation', mode: 'queue' }, {});
  assert.equal(queued.mode, 'queue');
  assert.equal((await f.issue(input)).mode, 'queue');
  assert.equal((await f.tool.execute({ ...input, mode: 'steer', sessionId: 'b' }, {})).mode, 'steer');
  hold.resolve();
  assert.deepEqual(await first, { requestId: input.operationId, sessionId: 's', content: [{ type: 'text', text: 'hello' }], mode: 'steer' });
  assert.deepEqual(f.sent.map(([, r]) => r.mode), ['queue', 'queue', 'steer', 'queue', 'steer']);
  f.dispose();
  assert.deepEqual(f.tool, f.original);
  assert.equal(f.sessions.onHost, f.onHost);
  assert.equal((await f.tool.execute(input, {})).mode, 'queue');
});

test('tool re-registration, native support and unavailable modes leave other registrations alone', async () => {
  const f = fixture();
  const acp = { ...input, backend: 'external' };
  assert.equal(await f.tool.execute(acp, {}), 'acp');
  await assert.rejects(f.tool.execute({ ...acp, mode: 'steer' }, {}));
  await assert.rejects(f.tool.execute({ ...input, mode: 'unknown' }, {}));
  assert.equal(f.sent.length, 0);
  f.replace(undefined);
  assert.deepEqual(f.tool, f.original);
  const native = { ...f.original, parameters: { properties: { mode: { type: 'string' } } } };
  f.replace(native);
  assert.equal(native.execute, f.original.execute);
  const next = { ...f.original };
  f.replace(next);
  assert.equal((await next.execute(input, {})).mode, 'steer');
  f.dispose();
  assert.deepEqual(next, f.original);
});

test('rebind after a server change and notify schema caches on activation and disposal', async () => {
  const f = fixture();
  const replacement = f.swap();
  assert.equal((await f.tool.execute(input, {})).mode, 'steer');
  assert.equal(f.sessions.onHost, f.onHost);
  f.dispose();
  assert.equal(replacement.onHost, f.onHost);
  assert.deepEqual(f.changes, [true, false]);
});
