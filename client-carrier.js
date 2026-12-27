import { SessionStreams, waitForSignal } from './client-streams.js';

// Only in-flight reads are shared. The last cancelled waiter removes the
// entry synchronously, before a new generation can join a dying request.
function sharedReads(limit) {
  const flights = new Map(), queue = new Set();
  let running = 0;
  function drain() {
    for (const job of queue) {
      if (running >= limit) break;
      queue.delete(job); running++;
      const finish = (method, value) => {
        if (flights.get(job.key) === job) flights.delete(job.key);
        for (const waiter of job.waiters) {
          waiter.signal.removeEventListener('abort', waiter.abort);
          waiter[method](value);
        }
        running--; drain();
      };
      const signal = job.stop.signal;
      void waitForSignal(job.run(signal), signal).then(value => finish('resolve', value), error => finish('reject', error));
    }
  }
  return (key, signal, run) => {
    signal.throwIfAborted();
    let job = flights.get(key);
    if (!job) {
      job = { key, run, stop: new AbortController(), waiters: new Set() };
      flights.set(key, job); queue.add(job);
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        job.waiters.delete(waiter); reject(signal.reason);
        if (job.waiters.size) return;
        flights.delete(key); queue.delete(job); job.stop.abort(signal.reason);
      };
      const waiter = { resolve, reject, signal, abort };
      job.waiters.add(waiter);
      signal.addEventListener('abort', abort, { once: true });
      drain();
    });
  };
}

// Keep one dispatch point while other clients are still free to assign their
// carrier. Use the Cordis service itself: successive ctx.fileUpload/post reads
// may return different traceable proxies for the very same service and method.
export function installSessionUploadCarrier(service, carrier) {
  const upload = service[Symbol.for('cordis.original')] ?? service;
  const own = Object.getOwnPropertyDescriptor(upload, 'post');
  const original = upload.post;
  if (typeof original !== 'function') return () => {};
  if (own && (!own.configurable || !own.writable)) throw new Error('无法接管 DSH 附件上传：当前上传接口不可修改。');
  let attached = true, delegate = original;
  const previous = Symbol('previous post');
  function wrap(fallback) {
    const post = function (request, ...args) {
      if (attached && isSessionUpload(request?.path)) return carrier.postUpload(request);
      return Reflect.apply(fallback, this, [request, ...args]);
    };
    Object.defineProperty(post, previous, { value: fallback });
    return post;
  }
  let dispatch = wrap(delegate);
  const get = () => dispatch;
  const set = next => {
    if (next === dispatch || typeof next !== 'function') return;
    // An ordinary plugin may save and restore a getter result (possibly a
    // Cordis proxy). Restore its prior delegate, not another copy of our hook.
    delegate = next[previous] ?? next;
    dispatch = wrap(delegate);
  };
  Object.defineProperty(upload, 'post', { configurable: true, enumerable: own?.enumerable ?? true, get, set });
  return () => {
    attached = false;
    if (Object.getOwnPropertyDescriptor(upload, 'post')?.get !== get) return;
    if (delegate === original && !own) delete upload.post;
    else Object.defineProperty(upload, 'post', { configurable: true, enumerable: true, writable: true, ...own, value: delegate });
  };
}

function isSessionUpload(path) {
  if (typeof path !== 'string') return false;
  const base = globalThis.document?.baseURI ?? 'http://dsh.internal/';
  try {
    const url = new URL(path, base), native = new URL('api/session/uploadFileBinary', base);
    return url.protocol === native.protocol && url.host === native.host && url.pathname === native.pathname && !!url.searchParams.get('sessionId');
  } catch { return false; }
}

// Browser-side native Connection adapter. All existing generated APIs and
// native stores keep their objects; only the physical carrier is different.
export async function installSessionCarrier(ctx, { fetch: send = globalThis.fetch, signal } = {}) {
  const connection = ctx.connection, registry = ctx.typert?.remotes;
  const t = ctx.locale?.bind('remoteWorkspaces');
  const localized = error => {
    const reason = error?.details?.reason;
    if (!t || !['rateLimited', 'serviceUnavailable', 'hostOffline', 'connectionTimeout', 'authorizationRequired', 'connectionInterrupted', 'connectionFailed'].includes(reason)) return error;
    const computer = error.details.computer || error.details.hostId;
    const message = String(computer || '') + ': ' + t('connection' + reason[0].toUpperCase() + reason.slice(1));
    return error instanceof Error ? Object.assign(error, { message }) : { ...error, message };
  };
  if (typeof registry?.get !== 'function' || typeof registry?.list !== 'function') throw new Error('Native API registry unavailable.');
  const nativeEndpoints = new Set(), nativeNamespaces = new Set();
  const rememberEndpoints = () => {
    for (const descriptor of registry.list()) {
      nativeEndpoints.add(descriptor.namespace + '/' + descriptor.method);
      nativeNamespaces.add(descriptor.namespace);
    }
  };
  rememberEndpoints();
  const originalCall = connection.rpc.call;
  const originalOpen = connection.rpc.open;
  const lifetime = new AbortController(), active = AbortSignal.any([lifetime.signal, ...signal ? [signal] : []]);
  const rpc = (action, payload, requestSignal = active) => originalCall.call(connection.rpc, '/dsh-session-hosts', action, payload, requestSignal);
  const attached = await rpc('attach', {});
  if (!attached.ok) throw new Error(attached.error.message);
  let viewId = attached.value.viewId, streams, renewal;
  const baseHost = attached.value.baseHost;
  const makeStreams = () => typeof connection.openWebSocket === 'function' ? new SessionStreams(path => connection.openWebSocket(path), viewId) : undefined;
  streams = makeStreams();
  const expired = result => !result?.ok && (result?.error?.code === 'session-hosts/view-expired' || result?.error?.message === 'VIEW_UNAVAILABLE');
  async function renew(previous) {
    active.throwIfAborted();
    if (viewId !== previous) return;
    if (!renewal) {
      renewal = (async () => {
        const result = await rpc('attach', { baseHost }, active);
        if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
        if (result.value.baseHost !== baseHost) throw new Error('Session ownership changed during reconnect');
        active.throwIfAborted();
        const old = streams; viewId = result.value.viewId; streams = makeStreams(); old?.dispose();
        void rpc('close', { viewId: previous }, AbortSignal.timeout(5000)).catch(() => {});
      })().finally(() => { renewal = undefined; });
    }
    return renewal;
  }
  const generation = () => connection.generation?.getSnapshot()?.id;
  async function viewCall(action, payload, requestSignal = active) {
    let dispatched = viewId;
    let result = await rpc(action, { ...payload, viewId: dispatched }, requestSignal);
    // An explicit pre-dispatch view rejection proves no operation was admitted.
    // A timeout or lost response is never replayed, including prompt/cancel.
    if (expired(result)) {
      requestSignal.throwIfAborted();
      await waitForSignal(renew(dispatched), requestSignal);
      requestSignal.throwIfAborted();
      dispatched = viewId;
      result = await rpc(action, { ...payload, viewId: dispatched }, requestSignal);
    }
    return action === 'call' && payload.endpoint === 'session/projections' ? { dispatched, result } : result;
  }
  const ping = sharedReads(1), projections = sharedReads(4);
  function ensureView(requestSignal) {
    return ping(viewId, requestSignal, async signal => {
      const result = await viewCall('ping', {}, signal);
      if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    });
  }
  const identityFields = new Set(['sessionId', 'agentId', 'workspaceId', 'environmentId', 'defaultEnvironmentId', 'workspaceFileScopeId', 'parentSessionId', 'childSessionId', 'parentSession', 'beforeSessionId', 'beforeWorkspaceId', 'sessionIds', 'workspaceIds']);
  function hasSessionIdentity(payload) {
    const seen = new WeakSet();
    const visit = (value, identity = false) => {
      if (typeof value === 'string') return identity && (value.startsWith('dsh-peer:') || baseHost !== 'local');
      if (!value || typeof value !== 'object' || seen.has(value)) return false;
      seen.add(value);
      if (Array.isArray(value)) return value.some(item => visit(item, identity));
      return Object.entries(value).some(([key, item]) => visit(item, identityFields.has(key)));
    };
    return visit(payload);
  }
  function federated(channel, endpoint, payload) {
    if (channel !== '/api') return false;
    if (['$events', '$events/result', '$hostStatus', '$previewFiles'].includes(endpoint)) return true;
    const descriptor = registry.get(endpoint);
    if (descriptor) {
      nativeEndpoints.add(endpoint); nativeNamespaces.add(descriptor.namespace);
      return true;
    }
    // Plugin-owned RPCs are not generated Gateway calls. Keep their original
    // carrier and business payload. A missing native method or addressed peer
    // operation cannot be interpreted safely by that unqualified carrier.
    if (nativeEndpoints.has(endpoint) || nativeNamespaces.has(String(endpoint).split(/[/.]/, 1)[0]) || hasSessionIdentity(payload)) {
      throw Object.assign(new Error('This Session operation has no mounted API route; reconnect or update the owning plugin.'), { code: 'session-hosts/route-unavailable', details: {}, isDSHRemoteError: true });
    }
    return false;
  }
  const wrappedCall = async (channel, endpoint, payload, requestSignal) => {
    if (!federated(channel, endpoint, payload)) return originalCall.call(connection.rpc, channel, endpoint, payload, requestSignal);
    try {
      const signal = AbortSignal.any([active, ...requestSignal ? [requestSignal] : []]);
      const call = current => viewCall('call', { endpoint, payload }, current);
      let result;
      if (endpoint === 'session/projections') {
        // generation.subscribe starts reads before connection/reset can run.
        // Check again after the shared wait, including an explicit renewal.
        const id = generation();
        const read = await projections(JSON.stringify([viewId, id, payload]), signal, call);
        signal.throwIfAborted();
        if (read.dispatched !== viewId || id !== generation()) {
          throw Object.assign(new Error('Session projection generation changed'), { code: 'session-hosts/stale-projection', details: {}, isDSHRemoteError: true });
        }
        result = read.result;
      } else result = await call(signal);
      return result.ok ? result : { ...result, error: localized(result.error) };
    } catch (error) { throw localized(error); }
  };
  const wrappedOpen = (channel, endpoint, payload, requestSignal, uplink) => {
    if (!federated(channel, endpoint, payload)) {
      // undefined preserves the installed Gateway's own native mux fallback.
      return originalOpen?.call(connection.rpc, channel, endpoint, payload, requestSignal, uplink);
    }
    const activeSignal = AbortSignal.any([active, ...requestSignal ? [requestSignal] : []]);
    return { async *[Symbol.asyncIterator]() {
      // On socket replacement verify that the server still recognizes this
      // view before opening streams; idle cleanup must never trap reconnect.
      try {
        if (!streams || streams.socket?.readyState !== 1) await ensureView(activeSignal);
        yield* (streams ? streams.open(endpoint, payload, activeSignal, registry.get(endpoint)?.uplink ? uplink : undefined) : readStream(endpoint, payload, activeSignal, uplink));
      } catch (error) {
        // Unloading this adapter interrupts the carrier, not the native model
        // that owns the logical subscription. Keep caller cancellation intact.
        if (active.aborted && !requestSignal?.aborted) throw Object.assign(new Error('Session adapter was replaced', { cause: error }), { dshRemoteStreamFailure: { kind: 'carrier' } });
        throw localized(error);
      }
    } };
  };
  function readStream(endpoint, payload, requestSignal, uplink) {
    return { async *[Symbol.asyncIterator]() {
      const stop = new AbortController(), streamSignal = AbortSignal.any([active, stop.signal, ...requestSignal ? [requestSignal] : []]);
      let reader;
      // Native downlink methods provide an empty uplink queue. End it on
      // cancellation; methods that actually consume input require a duplex
      // carrier and are rejected by the Host before opening.
      try {
        const response = await send('dsh-session-hosts/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', signal: streamSignal,
          body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'stream', payload: { viewId, endpoint, payload } }) });
        if (!response.ok || !response.body) throw new Error('Session stream HTTP ' + response.status);
        reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
        for (;;) {
          const next = await reader.read(); buffer += decoder.decode(next.value, { stream: !next.done });
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (!line) continue;
            const frame = JSON.parse(line);
            if (frame.type === 'item') yield frame.value;
            else if (frame.type === 'end') return;
            else if (frame.type === 'error') throw Object.assign(new Error(frame.error.message), frame.error, { isDSHRemoteError: true });
            else throw new Error('INVALID_STREAM_FRAME');
          }
          if (next.done) { if (!streamSignal.aborted) throw new Error('SESSION_STREAM_ENDED'); return; }
        }
      } catch (error) {
        if (error?.isDSHRemoteError) throw error;
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { dshRemoteStreamFailure: { kind: 'carrier' } });
      } finally { stop.abort(); await reader?.cancel().catch(() => {}); }
    } };
  }
  const unsubscribeRegistry = registry.subscribe?.(rememberEndpoints);
  connection.rpc.call = wrappedCall;
  connection.rpc.open = wrappedOpen;
  let disposed = false;
  const revealEndpoint = () => ['desktopFiles/open', 'session/openWorkspacePath'].find(endpoint => registry.get(endpoint));
  return {
    get viewId() { return viewId; }, baseHost,
    get canSyncWorkspaceOrder() { return !!registry.get('workspace/insertSessionBefore'); },
    readWorkspaceOrder(workspaceId, signal) { return viewCall('workspaceOrderView', { workspaceId }, signal || active); },
    mediaUrl(sessionId, path) { return new URL('dsh-session-hosts/media?' + new URLSearchParams({ viewId, sessionId, path }), document.baseURI).href; },
    get canRevealSavedFile() { return revealEndpoint() !== undefined; },
    async revealSavedFile(path, signal) {
      const endpoint = revealEndpoint();
      const requestSignal = AbortSignal.any([active, ...signal ? [signal] : [], AbortSignal.timeout(15000)]);
      requestSignal.throwIfAborted();
      if (!registry.get(endpoint) || typeof path !== 'string' || !path) throw new Error('Saved file location unavailable.');
      const request = { endpoint, payload: { args: { request: { path, action: 'reveal' } } } };
      if (baseHost === 'local') return viewCall('call', request, requestSignal);
      // A Desktop save returns a path on this computer, even when the open
      // Session or the original Remote target is elsewhere. Keep the native
      // reveal method and its path checks; use a short-lived local view only.
      const attached = await rpc('attach', { baseHost: 'local' }, requestSignal);
      if (!attached.ok) return attached;
      const localView = attached.value.viewId;
      if (typeof localView !== 'string' || !localView || localView === viewId) throw new Error('Local view unavailable.');
      try {
        if (attached.value.baseHost !== 'local') throw new Error('Local view unavailable.');
        requestSignal.throwIfAborted();
        return await rpc('call', { ...request, viewId: localView }, requestSignal);
      } finally { await rpc('close', { viewId: localView }, AbortSignal.timeout(5000)).catch(() => {}); }
    },
    previewOpen: (sessionId, url, leaseId, signal, options = {}) => viewCall('previewOpen', { sessionId, url, leaseId, fileMode: options.fileMode === true }, signal || active),
    previewFileClaim: (leaseId, actionId, signal) => viewCall('previewFileClaim', { leaseId, actionId }, signal || active),
    previewFiles: (leaseId, signal) => wrappedOpen('/api', '$previewFiles', { leaseId }, signal || active),
    previewClose: leaseId => viewCall('previewClose', { leaseId }, AbortSignal.timeout(5000)),
    modelCatalog: (sessionId, signal) => viewCall('modelCatalog', { sessionId }, signal || active),
    subscriptionQuota: (request, signal) => viewCall('subscriptionQuota', request, signal || active),
    async *status(signal) {
      const statusSignal = AbortSignal.any([active, ...signal ? [signal] : []]);
      while (!statusSignal.aborted) {
        try { yield* wrappedOpen('/api', '$hostStatus', { args: {} }, statusSignal); }
        catch (error) { if (statusSignal.aborted) return; if (error?.isDSHRemoteError) throw error; }
        if (!statusSignal.aborted) await new Promise(resolve => {
          const done = () => { clearTimeout(timer); statusSignal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, 500); statusSignal.addEventListener('abort', done, { once: true });
        });
      }
    },
    async postUpload(request) {
      const url = new URL(request.path, globalThis.document?.baseURI ?? 'http://dsh.internal/');
      const body = request.body, stream = body instanceof ReadableStream;
      const requestSignal = AbortSignal.any([active, ...request.signal ? [request.signal] : []]);
      const post = async id => {
        requestSignal.throwIfAborted();
        url.searchParams.set('viewId', id);
        const response = await send('dsh-session-hosts/upload?' + url.searchParams, { method: 'POST', headers: request.headers, body, credentials: 'same-origin', signal: requestSignal, ...(stream ? { duplex: 'half' } : {}) });
        return { status: response.status, body: await response.text() };
      };
      // A stream cannot be re-read after fetch. Refresh its view before handing
      // over the bytes; do not buffer the stream or replay an ambiguous result.
      if (stream) await ensureView(requestSignal);
      const previous = viewId;
      let result = await post(previous);
      const viewRejected = value => {
        if (value.status !== 200) return false;
        try { const parsed = JSON.parse(value.body); return parsed?.ok === false && expired(parsed); }
        catch { return false; }
      };
      if (viewRejected(result)) {
        if (!stream && (body instanceof Blob || ArrayBuffer.isView(body) || body instanceof ArrayBuffer || typeof body === 'string')) {
          await renew(previous);
          result = await post(viewId);
        }
        if (viewRejected(result)) {
          const error = JSON.parse(result.body).error;
          return { ...result, body: JSON.stringify({ ok: false, error: { ...error, message: '会话连接已更新，请重新选择附件后上传。' } }) };
        }
      }
      if (result.status === 200 && body instanceof Blob) request.onProgress?.({ loaded: body.size, total: body.size });
      return result;
    },
    async dispose() {
      if (disposed) return; disposed = true;
      unsubscribeRegistry?.();
      if (connection.rpc.call === wrappedCall) connection.rpc.call = originalCall;
      if (connection.rpc.open === wrappedOpen) {
        if (originalOpen === undefined) delete connection.rpc.open;
        else connection.rpc.open = originalOpen;
      }
      lifetime.abort(); streams?.dispose();
      await rpc('close', { viewId }, AbortSignal.timeout(5000)).catch(() => {});
    },
  };
}
