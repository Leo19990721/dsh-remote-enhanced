import { UnifiedCatalog, CatalogError } from './catalog.js';
import { createRemoteReader, loadWebSocketServer, loadLoopbackPreview, REMOTE_CLIENT_SERVICE } from './remote-adapter.js';
import { registerOwnerRoute } from './owner-route.js';
import { createFederatedRuntime } from './federated-runtime.js';
import { installDelivery } from './federated-delivery.js';
import { registerFederatedRoute } from './federated-route.js';
import { checkSessionResources } from './federated-resource-check.js';
import { registerChildControl } from './federated-child-control.js';
import { registerForkBoundary, taskResultTool } from './federated-task-result.js';
import { assertInstallation, installationHealth, selfCheck } from './federated-health.js';
import { resolveRemoteQuotaPort } from './federated-quota.js';
export const inject = ['connection', 'webServer', 'workspaceRegistry', 'sessionController', 'remoteAccess', REMOTE_CLIENT_SERVICE, 'tools', 'typert', 'fileUploads', 'commands', 'subagents'];
export const RPC_CHANNEL = '/dsh-remote-workspaces';
// Stamped by build-client.mjs. Keep this in the Host entry, not a cached dependency.
export const RUNTIME_VERSION = '0.1.29';
export async function apply(ctx, config = {}) {
  const remoteQuotaPort = resolveRemoteQuotaPort(config.remoteQuotaPort);
  await assertInstallation(ctx, RUNTIME_VERSION);
  installDelivery(ctx, () => ctx.get(REMOTE_CLIENT_SERVICE));
  ctx.inject(['sessionProjections', 'loader'], registerForkBoundary);
  registerChildControl(ctx);
  const federation = createFederatedRuntime(ctx);
  ctx.effect(() => () => federation.dispose(), 'remote-workspaces: independent Host connections');
  const readRemote = createRemoteReader(federation.channels);
  const previewFailures = [], muxDiagnostics = { pingTimeouts: 0, closes: [] };
  const resources = { ...federation, createPreview: loadLoopbackPreview({ onFailure: value => {
    previewFailures.push({ at: Date.now(), ...value }); if (previewFailures.length > 8) previewFailures.shift();
  } }) };
  const views = registerFederatedRoute(ctx, { ...resources, muxDiagnostics, filePreviewTargets: config.filePreviewTargets, remoteQuotaPort, WebSocketServer: loadWebSocketServer() });
  const catalog = new UnifiedCatalog(ctx, { readRemote });
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort(), 'remote-workspaces: lifetime');
  async function operate(action, args, signal, peer = ctx.connection.browserPeer) {
    signal = AbortSignal.any([signal, ...peer?.signal ? [peer.signal] : [], lifetime.signal, AbortSignal.timeout(120000)]);
    if (action === 'selfCheck') return selfCheck(ctx, federation, args, signal, RUNTIME_VERSION);
    if (action === 'diagnostics') return { installation: await installationHealth(ctx, RUNTIME_VERSION), ...federation.diagnostics(), mux: { pingTimeouts: muxDiagnostics.pingTimeouts, closes: [...muxDiagnostics.closes] }, filePreviewTargetCount: config.filePreviewTargets?.length || 0, views: views(), previewFailures: [...previewFailures] };
    if (action === 'resourceCheck') return checkSessionResources(resources, args, signal, peer);
    return catalog.run(action, args, signal);
  }
  registerOwnerRoute(ctx, RPC_CHANNEL, async (endpoint, args, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') return { ok: false, error: { code: 'remote-workspaces/forbidden', message: 'Owner required.', details: {} } };
    try { return { ok: true, value: await operate(endpoint, args, signal, peer) }; }
    catch (error) { return { ok: false, error: { code: error instanceof CatalogError ? error.code : 'REMOTE_WORKSPACES_FAILED', message: String(error.message || 'Remote request failed.').slice(0, 200), details: {} } }; }
  });
  ctx.tools.register(taskResultTool(ctx, federation.channels, lifetime.signal));
  ctx.tools.register({
    name: 'remote_workspaces',
    description: 'Read local and authorized remote DSH workspace/session metadata, self-check installed versions and one optional Host connection, or check Session resource access without changing the global UI target. selfCheck without hostId lists metadata only; with hostId probes that authorized Host once; optional existing sessionId checks child-Stop command availability without executing it. resourceCheck returns file type/size or directory count and localhost authorization/status/completion/byte counts; drains the preview response under a 64 MiB/15 s bound, discards its bytes, and never returns file contents, HTTP bodies or header values. No messages, session creation or task interruption. hostId: "local" is for read-only local workspace/session metadata discovery only—never pass "local" to remote_* tools (remote_send_message, remote_read_session, remote_wait_sessions, remote_interrupt_session, etc.). To operate on sibling sessions on this same machine, use local_* cross-session tools (local_list_sessions, local_read_session, local_create_session, local_send_message, local_wait_sessions, local_interrupt_session, local_get_operation); for this session\'s own subagent tree, continue using send_message.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['snapshot', 'hosts', 'status', 'workspaces', 'sessions', 'diagnostics', 'selfCheck', 'resourceCheck'] }, hostId: { type: 'string', description: 'Authorized remote Host deviceId, or "local" for read-only local metadata discovery only (never pass "local" to remote_* tools; use local_* cross-session tools for sibling sessions on this machine).' }, workspaceId: { type: 'string' }, sessionId: { type: 'string' }, path: { type: 'string' }, checkImage: { type: 'boolean', description: 'resourceCheck only: instead of listing, verify the remote inline image read through EOF (32 MiB/15 s); discard content and return status and byte count only.' }, url: { type: 'string' }, backend: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['action'] },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    execute(args, exec) { const { action, ...input } = args; return operate(action, input, exec.signal); },
  });
}
