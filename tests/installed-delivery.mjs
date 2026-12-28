// Offline only. Expose the installed modules' private test subjects in this
// process, with a synthetic Host and no access to a real Remote account.
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { installDelivery } from '../federated-delivery.js';

const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const profile = createRequire(join(process.env.DSH_PROFILE_DIR, 'package.json'));
const targets = new Map([
  [pathToFileURL(profile.resolve('ds-harness-remote')).href, 'RemoteSessionTools, remoteSessionTools, RemoteTypertGateway2'],
  [pathToFileURL(installed.resolve('@deepseek-ai/dsh-api-session-controller')).href, 'SessionCommandController'],
  [pathToFileURL(installed.resolve('@deepseek-ai/dsh-agent-loop')).href, 'ReactLoopAgent'],
  [pathToFileURL(installed.resolve('@deepseek-ai/dsh-token-meter')).href, 'estimateToolsTokens'],
]);
const hooks = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    return targets.has(url) ? { ...result, source: `${result.source}\nexport { ${targets.get(url)} };` } : result;
  },
});
const [{ RemoteSessionTools, remoteSessionTools, RemoteTypertGateway2 }, { SessionCommandController }, { ReactLoopAgent }, { estimateToolsTokens }]
  = await Promise.all([...targets.keys()].map(url => import(url))).finally(() => hooks.deregister());
const { Context } = installed('@deepseek-ai/cordis');
const { ToolsService, projectToolSchema } = installed('@deepseek-ai/dsh-tools');

test('Desktop: real Remote validation, ledger and Host admission use the selected inbox exactly once', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin({ apply(scope) { scope.provide('systemPrompt', { tools() {} }); } });
  await ctx.plugin(ToolsService);
  const seen = [], wakeups = [];
  const agent = Object.assign(Object.create(ReactLoopAgent.prototype), {
    phase: { kind: 'running', abort: new AbortController() },
    session: { id: 's' }, inbox: { splice: (target, _at, _count, [m]) => seen.push([target, m.source.rpcId, m.content[0].text]) },
    wakeDriver(afterAbort) { wakeups.push([this.phase.kind, afterAbort]); },
  });
  const commands = {
    resolveAgent: async id => { assert.equal(id, 's'); return agent; }, hasPromptRequest: () => false,
    ctx: { agents: { get: () => agent }, attachments: { admitPromptContent: async c => c },
      fileUploads: { bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) } },
  };
  const client = { async rpc(method, { endpoint, payload }) {
    assert.equal(method, 'harness.remote.call');
    if (endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 's', title: 'fixture', running: true, blank: false, updatedAt: 1 }] } };
    assert.equal(endpoint, 'session/prompt');
    const request = payload.args.request;
    const value = await SessionCommandController.prototype.prompt.call(commands, request, { kind: 'user', rpcId: request.requestId });
    if (request.content[0].text === 'lost') throw new Error('reply lost');
    return { ok: true, value };
  } };
  const open = RemoteTypertGateway2.prototype.open;
  t.after(() => { RemoteTypertGateway2.prototype.open = open; });
  RemoteTypertGateway2.prototype.open = async function* (endpoint) {
    assert.equal(endpoint, 'workspace/follow');
    yield { type: 'baseline', value: { items: [{ workspaceId: 'w', title: 'test', path: '/test', sessionIds: ['s'] }] } };
  };
  const sessionTools = new RemoteSessionTools((host, signal, query) => {
    assert.equal(host, 'host');
    return query({ features: { remoteGateway: true }, client }, signal);
  });
  const runtime = { sessionTools, runSessionTool: (...args) => sessionTools.run(...args) };
  const definitions = remoteSessionTools(() => runtime);
  const lookup = n => definitions.find(d => d.name === n);
  let tools;
  const enhanced = ctx.plugin({ inject: ['tools'], apply(c) { installDelivery(c, () => runtime); } });
  await enhanced;
  await ctx.plugin({ inject: ['tools'], apply(c) { tools = c.tools; tools.include({ get: lookup, getAll: () => definitions }); } });
  const send = tools.getRegistration('remote_send_message');
  const schema = projectToolSchema(send, false);
  assert.deepEqual(schema.parameters.properties.mode.enum, ['steer', 'queue']);
  const exec = { signal: new AbortController().signal };
  const args = { hostId: 'host', workspaceId: 'w', sessionId: 's', backend: 'harness', message: 'busy', operationId: 'desktop-busy-001' };
  const run = extra => send.execute({ ...args, ...extra }, exec);
  const [a, b, q] = await Promise.all([run({}), run({}), run({ mode: 'queue', operationId: 'desktop-queue-01', message: 'later' })]);
  assert.equal(a.status, 'accepted');
  assert.equal(a.requestId, b.requestId);
  assert.equal(q.status, 'accepted');
  assert.ok(seen.some(([target, id]) => target === 'next-step' && id === a.requestId));
  assert.ok(seen.some(([target, id]) => target === 'next-turn' && id === q.requestId));
  assert.equal((await run({ mode: 'queue' })).requestId, a.requestId);
  await assert.rejects(run({ message: 'different' }), /OPERATION_ID_CONFLICT/);
  await assert.rejects(run({ sessionId: 'foreign', operationId: 'desktop-foreign1' }));
  await assert.rejects(run({ operationId: 'short' }));
  await assert.rejects(send.execute(null, exec));
  assert.equal(seen.length, 2);
  agent.phase = { kind: 'idle' };
  const idle = await run({ operationId: 'desktop-idle-001', message: 'idle' });
  assert.deepEqual(seen.at(-1), ['next-step', idle.requestId, 'idle']);
  assert.deepEqual(wakeups.at(-1), ['idle', false]);
  const lost = { operationId: 'desktop-lost-001', message: 'lost' };
  assert.equal((await run(lost)).status, 'unknown');
  assert.equal((await run(lost)).status, 'unknown');
  assert.equal((await lookup('remote_get_operation').execute({ operationId: lost.operationId }, exec)).status, 'unknown');
  assert.equal(seen.length, 4);
  await enhanced.dispose();
  assert.equal(send.parameters.properties.mode, undefined);
  const stock = await run({ operationId: 'desktop-stock-01' });
  assert.deepEqual(seen.at(-1), ['next-turn', stock.requestId, 'busy']);
  console.log('DSH estimated tool tokens after discovery (stock/enhanced):', estimateToolsTokens({ tools: [projectToolSchema(send, false)] }), estimateToolsTokens({ tools: [schema] }));
});
