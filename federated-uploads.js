// Raw attachment bytes retain their native Session receipt ownership. This
// route never consults or changes Remote's globally selected computer.
// Remote 0.6.8's binary route allows 192 MiB of raw bytes. Its chunked
// Harness transport admits two incoming transfers per connection. Queue
// uploads by pool/Host rather than letting a third large attachment fail.
export const REMOTE_UPLOAD_MAX_BYTES = 192 * 1024 * 1024;
const uploads = new WeakMap();
const REMOTE_UPLOAD_SLOTS = 2;
export async function withRemoteUpload(gateway, hostId, signal, submit) {
  signal.throwIfAborted();
  const pool = gateway.channels || gateway;
  let hosts = uploads.get(pool);
  if (!hosts) uploads.set(pool, hosts = new Map());
  let state = hosts.get(hostId);
  if (!state) hosts.set(hostId, state = { active: 0, pending: new Set() });
  if (state.active < REMOTE_UPLOAD_SLOTS) state.active++;
  else await new Promise((resolve, reject) => {
    const take = () => { signal.removeEventListener('abort', cancel); resolve(); };
    const cancel = () => { state.pending.delete(take); reject(signal.reason); };
    state.pending.add(take);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { signal.throwIfAborted(); return await submit(); }
  finally {
    const next = state.pending.values().next().value;
    if (next) { state.pending.delete(next); next(); }
    else if (--state.active === 0) hosts.delete(hostId);
  }
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export async function uploadForSession(gateway, service, query, data, signal, peer) {
  gateway.owner(peer); signal.throwIfAborted();
  const sessionId = query.get('sessionId'), mediaType = query.get('mediaType');
  if (!sessionId || (mediaType !== null && !IMAGE_TYPES.has(mediaType))) throw new Error('INVALID_UPLOAD');
  const target = gateway.identities.decode(sessionId, 'session');
  const name = query.has('name') ? { name: query.get('name') } : {};
  if (target.hostId === 'local') {
    const request = { sessionId: target.id, data, signal, ...name };
    return { ok: true, value: mediaType === null ? await service.uploadStream(request) : await service.uploadImageStream({ ...request, mediaType }) };
  }
  const channel = await gateway.channel(target.hostId, peer, signal);
  try {
    return await withRemoteUpload(gateway, target.hostId, signal, async () => {
      let size = 0; const chunks = [];
      for await (const chunk of data) {
        signal.throwIfAborted(); size += chunk.byteLength;
        if (size > REMOTE_UPLOAD_MAX_BYTES) throw Object.assign(new Error(`附件超过 Remote 的 ${REMOTE_UPLOAD_MAX_BYTES / 1024 ** 2} MiB 传输上限，请缩小后重试。`), { code: 'session-hosts/upload-too-large' });
        chunks.push(chunk);
      }
      signal.throwIfAborted();
      const result = await channel.call('remoteUploads/upload', { args: { endpoint: mediaType === null ? 'file' : 'image', payload: { sessionId: target.id, data: Buffer.concat(chunks, size).toString('base64'), ...name, ...(mediaType === null ? {} : { mediaType }) } } }, signal);
      if (!result.ok) return result;
      const { status, json } = result.value || {};
      if (status !== 200 || typeof json?.ok !== 'boolean') throw new Error('远端附件服务没有返回有效的上传结果，请检查对方电脑的 DSH 和 Remote 状态。');
      return json;
    });
  } finally { await channel.release?.(); }
}
