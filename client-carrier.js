import { SessionStreams, waitForSignal, carrierError } from './client-streams.js';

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
  const rejected = error => Object.assign(new Error(error.message), error, { isDSHRemoteError: true });
  // createWebConnectionRpc reports non-2xx ping/attach as a plain Error.
  const statusOf = error => error?.status ?? error?.response?.status ??
    Number(/^transport failure for \/dsh-session-hosts\/(?:ping|attach): HTTP (\d{3})$/.exec(error?.message)?.[1]);
  const temporary = error => !error?.isDSHRemoteError && (
    error?.dshRemoteStreamFailure?.kind === 'carrier' || error?.code === 'gateway/carrier-lost' ||
    [408, 502, 503, 504].includes(statusOf(error)) || ['ECONNRESET','ECONNREFUSED','ETIMEDOUT'].includes(error?.code) ||
    (error instanceof TypeError && error.message === 'Failed to fetch'));
  // A native RemoteSnapshotStream is single-use. After its consumer exits,
  // reconnecting the socket alone cannot subscribe the replacement view.
  // Observe actual opens, not saved rows (the model retains stale folders).
  const nativeFollows = new Set();
  let repair, timer, blockedView, failures = 0, renewed = false;
  let workspaceView = new AbortController();
  const cancelRepair = () => {
    clearTimeout(timer); timer = undefined;
    repair?.abort(); repair = undefined;
  };
  active.addEventListener('abort', cancelRepair, { once: true });
  function ensureWorkspace() {
    if (active.aborted || blockedView === viewId || nativeFollows.size || repair || timer !== undefined) return;
    const model = ctx.workspaces?.list;
    if (typeof model?.replaceBaseline !== 'function' || !registry.get('workspace/follow')?.result?.create) return;
    // Let the normal consumer win startup, transport migration and retries.
    timer = setTimeout(() => {
      timer = undefined;
      if (active.aborted || blockedView === viewId || nativeFollows.size || repair) return;
      const snapshot = model.getSnapshot();
      // A terminal error from before this adapter cannot be treated as a
      // network loss. Only a newly authenticated view can supersede it.
      if (!renewed && snapshot?.state === 'error' && !temporary(snapshot.error)
        && !(snapshot.error?.code === 'gateway/internal' && temporary(snapshot.error.cause))) return;
      const stop = repair = new AbortController();
      void recoverWorkspace(model, stop);
    }, Math.min(10000, 500 * 2 ** Math.min(failures, 5)));
  }
  async function recoverWorkspace(model, stop) {
    try {
      const codec = registry.get('workspace/follow').result.create();
      let opening = true;
      // The federated Host always folds workspace deltas into full replacements.
      // Stay on the same authenticated carrier and use the installed wire codec
      // and native model. Never populate ungrouped sessions from a raw catalog.
      for await (const raw of wrappedOpen('/api', 'workspace/follow', { args: {} }, stop.signal, undefined, stop)) {
        if (stop.signal.aborted || repair !== stop) return;
        const frame = codec.parse(raw);
        if (frame.type !== (opening ? 'baseline' : 'replace')) throw new Error('Invalid workspace generation');
        model.replaceBaseline(frame.value);
        opening = false; failures = 0;
      }
      if (!stop.signal.aborted) throw carrierError('Workspace subscription ended');
    } catch (error) {
      if (stop.signal.aborted || active.aborted || repair !== stop) return;
      if (!temporary(error)) {
        blockedView = viewId;
        if (error?.isDSHRemoteError && error.code && error.details) {
          try { model.handleStreamFailure?.(error); } catch { /* older model expects a branded RemoteError */ }
        }
        console.error('[remote-workspaces] Workspace recovery rejected or invalid');
        return;
      }
      failures++;
    } finally {
      if (repair === stop) { repair = undefined; ensureWorkspace(); }
    }
  }
  async function renew(previous) {
    active.throwIfAborted();
    if (viewId !== previous) return;
    if (!renewal) {
      renewal = (async () => {
        const result = await rpc('attach', { baseHost }, active);
        if (!result.ok) throw rejected(result.error);
        if (result.value.baseHost !== baseHost) throw rejected({ message: 'Session ownership changed during reconnect', code: 'session-hosts/owner-changed' });
        active.throwIfAborted();
        const old = streams, previousWorkspace = workspaceView;
        viewId = result.value.viewId; streams = makeStreams();
        workspaceView = new AbortController(); renewed = true; failures = 0;
        previousWorkspace.abort(carrierError('Session view replaced')); old?.dispose();
        cancelRepair(); ensureWorkspace();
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
      if (!result.ok) throw rejected(result.error);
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
  const wrappedOpen = (channel, endpoint, payload, requestSignal, uplink, recovery) => {
    if (!federated(channel, endpoint, payload)) {
      // undefined preserves the installed Gateway's own native mux fallback.
      return originalOpen?.call(connection.rpc, channel, endpoint, payload, requestSignal, uplink);
    }
    const activeSignal = AbortSignal.any([active, ...requestSignal ? [requestSignal] : []]);
    return { async *[Symbol.asyncIterator]() {
      if (endpoint !== 'workspace/follow' || recovery) {
        yield* consume(); return;
      }
      activeSignal.throwIfAborted();
      nativeFollows.add(activeSignal); cancelRepair();
      try {
        yield* consume();
      } finally {
        nativeFollows.delete(activeSignal);
        if (!activeSignal.aborted) ensureWorkspace();
      }
    } };
    async function* consume() {
      // On socket replacement verify that the server still recognizes this
      // view before opening streams; idle cleanup must never trap reconnect.
      let received = false;
      for (let attempt = 0; ; attempt++) {
        let sourceView = viewId;
        try {
          if (!streams || streams.socket?.readyState !== 1) await ensureView(activeSignal);
          activeSignal.throwIfAborted();
          sourceView = viewId;
          const streamSignal = endpoint === 'workspace/follow' ? AbortSignal.any([activeSignal, workspaceView.signal]) : activeSignal;
          const source = streams ? streams.open(endpoint, payload, streamSignal, registry.get(endpoint)?.uplink ? uplink : undefined) : readStream(endpoint, payload, streamSignal, uplink);
          if (endpoint !== 'workspace/follow' && endpoint !== 'session/control') { yield* source; return; }
          for await (const frame of source) {
            if (sourceView !== viewId) throw carrierError('Session view replaced');
            if (endpoint === 'session/control' && !received) ensureWorkspace();
            received = true;
            yield frame;
          }
          if (endpoint === 'workspace/follow' && !activeSignal.aborted) throw carrierError('Workspace subscription ended');
          return;
        } catch (error) {
          const status = statusOf(error);
          if (endpoint === 'workspace/follow' && !activeSignal.aborted) {
            if (sourceView !== viewId) throw carrierError('Session view replaced');
            if (!temporary(error)) blockedView = sourceView;
          }
          if (error?.isDSHRemoteError) throw localized(error);
          if (status >= 400 && status < 500 && status !== 408) throw rejected({ code: 'session-hosts/http-rejected', message: 'Session stream HTTP ' + status });
          if (active.aborted && !requestSignal?.aborted) throw carrierError('Session adapter was replaced', error);
          // The native consumer owns generations and retries once after a drop.
          // Bridge only transient *opening* failures of this read-only snapshot.
          // Never send a second baseline in an accepted generation or replay a call.
          if (activeSignal.aborted || received || endpoint !== 'workspace/follow' || attempt >= 4 || !temporary(error)) throw localized(error);
          await new Promise(resolve => {
            const done = () => { clearTimeout(timer); activeSignal.removeEventListener('abort', done); resolve(); };
            const timer = setTimeout(done, 150 * 2 ** attempt);
            activeSignal.addEventListener('abort', done, { once: true });
          });
          if (active.aborted && !requestSignal?.aborted) throw carrierError('Session adapter was replaced');
          activeSignal.throwIfAborted();
        }
      }
    }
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
        if (!response.ok || !response.body) {
          const error = new Error('Session stream HTTP ' + response.status);
          if (response.status >= 400 && response.status < 500 && response.status !== 408) {
            throw Object.assign(error, { code: 'session-hosts/http-rejected', isDSHRemoteError: true, details: { status: response.status } });
          }
          throw error;
        }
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
        if (error?.isDSHRemoteError || requestSignal.aborted || error instanceof SyntaxError || error?.message === 'INVALID_STREAM_FRAME') throw error;
        throw carrierError(error?.message ?? String(error), error);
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
        try {
          for await (const status of wrappedOpen('/api', '$hostStatus', { args: {} }, statusSignal)) {
            if (status.online && status.hostId !== 'local') ensureWorkspace();
            yield status;
          }
        }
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
