import { randomUUID } from 'node:crypto';

export const REMOTE_QUOTA_DEFAULT_PORT = 48619;
const MAX_RESPONSE_BYTES = 256 * 1024;
const SCOPES = new Set(['all', 'antigravity', 'subscriptions']);
const PROVIDERS = new Set(['antigravity', 'codex', 'claude', 'grok', 'copilot']);

export function resolveRemoteQuotaPort(port = REMOTE_QUOTA_DEFAULT_PORT) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('remoteQuotaPort must be an integer between 1024 and 65535.');
  return port;
}

export async function forwardSubscriptionQuota(gateway, args, signal, peer) {
  gateway.owner(peer);
  const { sessionId, mode = 'read', scope, provider } = args || {};
  if (typeof sessionId !== 'string' || !sessionId.trim() || !['read', 'refresh'].includes(mode)
    || scope !== undefined && !SCOPES.has(scope) || provider !== undefined && !PROVIDERS.has(provider)) throw new Error('INVALID_QUOTA_REQUEST');
  const { hostId } = gateway.identities.decode(quotaSessionIdentity(sessionId), 'session');
  if (hostId === 'local') return { ok: true, value: { ok: false, hostId, isRemote: false, reason: 'local-session' } };

  const port = gateway.remoteQuotaPort, refreshing = mode === 'refresh';
  const active = AbortSignal.any([signal, gateway.lifetime, peer.signal, AbortSignal.timeout(12000)].filter(Boolean));
  let hostName = gateway.hostNames.get(hostId) || hostId, channel, id;
  const reply = value => ({ ok: true, value: { hostId, hostName, isRemote: true, ...value } });
  const failed = reason => reply({ ok: false, reason, ...(reason === 'port-not-allowed' ? { port } : {}) });
  const call = (payload, operationSignal = active) => channel.query((remote, current) => remote.client.rpc('loopback.call', payload, current), operationSignal);
  try {
    if (!gateway.hostNames.get(hostId)) {
      await gateway.directory(active);
      hostName = gateway.hostNames.get(hostId) || hostId;
    }
    active.throwIfAborted();
    // Cancel acquisition if the request ends, but hold the acquired lease until
    // close has been attempted, even if an in-flight read is then cancelled.
    const opening = new AbortController(), cancel = () => opening.abort(active.reason);
    active.addEventListener('abort', cancel, { once: true });
    try { channel = await gateway.channel(hostId, peer, opening.signal); }
    finally { active.removeEventListener('abort', cancel); }
    active.throwIfAborted();

    const description = await call({ op: 'describe' });
    if (!Array.isArray(description?.ports)) return failed('unavailable');
    if (!description.ports.includes(port)) return failed('port-not-allowed');
    // Official loopback uses a caller-assigned ID and returns only HTTP status
    // and headers. Close is idempotent, including when open lost its reply.
    id = randomUUID();
    const headers = [['accept', 'application/json']];
    if (refreshing) headers.push(['content-type', 'application/json']);
    const head = await call({ op: 'http.open', id, port, method: refreshing ? 'POST' : 'GET',
      path: refreshing ? '/quota/refresh' : '/quota', headers,
      ...(refreshing ? { body: Buffer.from(JSON.stringify({ scope, provider })).toString('base64') } : {}) });
    if (head?.status === 404) return failed('service-unavailable');
    if (head?.status !== 200 && !(refreshing && head?.status === 202)) return failed('unavailable');

    const chunks = []; let bytes = 0;
    for (;;) {
      const chunk = await call({ op: 'http.read', id });
      active.throwIfAborted();
      if (typeof chunk?.data !== 'string' || typeof chunk.done !== 'boolean') return failed('unavailable');
      if (bytes + Buffer.byteLength(chunk.data, 'base64') > MAX_RESPONSE_BYTES) return failed('unavailable');
      const data = Buffer.from(chunk.data, 'base64');
      bytes += data.length;
      if (data.length) chunks.push(data);
      if (chunk.done) break;
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
    catch { return failed('service-unavailable'); }
    // The serving subscriptions plugin projects the permitted, redacted fields.
    const snapshot = refreshing ? data?.snapshot : data;
    if (snapshot?.schemaVersion !== 1) return failed('service-unavailable');
    return reply({ ok: true, ...(refreshing ? { accepted: Boolean(data.accepted), refreshing: Boolean(data.refreshing) } : {}), snapshot });
  } catch (error) {
    return failed(quotaFailure(error, active, Boolean(channel)));
  } finally {
    // Neither upstream errors nor cleanup errors are part of the UI contract.
    if (id) try { await call({ op: 'close', id }, AbortSignal.timeout(3000)); } catch {}
    try { await channel?.release?.(); } catch {}
  }
}

function quotaSessionIdentity(sessionId) {
  const prefix = 'dsh-peer:';
  if (!sessionId.startsWith(prefix)) return sessionId;
  let tuple;
  try { tuple = JSON.parse(sessionId.slice(prefix.length)); } catch { throw new Error('INVALID_IDENTITY'); }
  // Accept the compact quota ID alongside the native, kind-tagged Surface ID.
  return Array.isArray(tuple) && tuple.length === 2 ? prefix + JSON.stringify([tuple[0], 'session', tuple[1]]) : sessionId;
}

function quotaFailure(error, active, connected) {
  const code = error?.code;
  if (active.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError' || error?.details?.reason === 'connectionTimeout'
    || ['RPC_TIMEOUT', 'TIMEOUT', 'ETIMEDOUT'].includes(code)) return 'timeout';
  if (active.aborted) return 'unavailable';
  if (code === 'LOOPBACK_PORT_DENIED') return 'port-not-allowed';
  if (connected && ['ECONNREFUSED', 'LOOPBACK_UNAVAILABLE', 'METHOD_NOT_FOUND', 'FEATURE_NOT_SUPPORTED'].includes(code)) return 'service-unavailable';
  if (['HOST_OFFLINE', 'DEVICE_OFFLINE', 'TARGET_OFFLINE', 'CONNECTION_FAILED', 'TRANSPORT_FAILED', 'CONNECTION_CLOSED', 'TRANSPORT_CLOSED', 'CLIENT_CLOSED', 'CONNECTION_NOT_FOUND', 'ECONNRESET'].includes(code)
    || !connected && !['authorizationRequired', 'rateLimited'].includes(error?.details?.reason)) return 'host-offline';
  return 'unavailable';
}
