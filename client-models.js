import { waitForSignal } from './client-streams.js';

// Version-scoped native model-directory adapter. The original ModelDirectory
// instance, its store and both native menu entries are preserved. Only its
// previously Host-global catalog is rebound to the owning Session.
export function installSessionModels(resolver, carrier, signal, ctx) {
  // Cordis returns a new method proxy on each read. Restore the actual slot.
  const service = resolver[Symbol.for('cordis.original')] ?? resolver;
  const original = service.directoryFor, own = Object.hasOwn(service, 'directoryFor'), catalogs = new Map();
  let disposed = false, initialPreload, offReset;
  function ownerOf(sessionId) {
    if (!sessionId.startsWith('dsh-peer:')) return carrier.baseHost;
    const tuple = JSON.parse(sessionId.slice(9));
    return tuple[0];
  }
  function catalogFor(sessionId) {
    const hostId = ownerOf(sessionId);
    let catalog = catalogs.get(hostId);
    if (catalog) return catalog;
    let value = { value: null, status: 'idle', error: null }, inflight;
    const listeners = new Set();
    const publish = next => { value = next; for (const listener of listeners) listener(); };
    // The request object is the generation token. Detach before aborting so
    // neither a late response nor its cleanup can touch the replacement.
    function cancel() {
      const request = inflight;
      inflight = undefined;
      request?.stop.abort();
    }
    catalog = {
      store: { getSnapshot: () => value, subscribe(listener) {
        listeners.add(listener);
        return () => {
          if (!listeners.delete(listener) || listeners.size) return;
          catalogs.delete(hostId); cancel();
        };
      } },
      dispose() { listeners.clear(); cancel(); },
      invalidate() { cancel(); publish({ ...value, status: 'idle', error: null }); },
      reasoningFor(selection) { return value.value?.groups.find(group => group.id === selection.provider)?.models.find(model => model.id === selection.model)?.reasoning; },
      load() {
        if (disposed || signal?.aborted || catalogs.get(hostId) !== catalog) return Promise.reject(new Error('Model catalog detached'));
        if (inflight) return inflight.promise;
        if (value.status === 'ready') return Promise.resolve(value.value);
        const stop = new AbortController(), active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
        // Allow the 45 s Remote handshake plus the catalog read. Match the
        // Host's 120 s operation budget, even if a transport ignores abort.
        const timer = setTimeout(() => stop.abort(new Error('Model catalog request timed out')), 120000);
        const promise = waitForSignal(carrier.modelCatalog(sessionId, active), active).then(result => {
          active.throwIfAborted();
          if (!result.ok) throw new Error(result.error.message);
          publish({ value: result.value, status: 'ready', error: null }); return result.value;
        }).catch(error => {
          if (inflight?.stop === stop && !signal?.aborted) publish({ ...value, status: 'error', error: error.message });
          throw error;
        }).finally(() => {
          clearTimeout(timer);
          if (inflight?.stop === stop) inflight = undefined;
        });
        inflight = { stop, promise };
        publish({ ...value, status: 'loading', error: null });
        return promise;
      },
    };
    catalogs.set(hostId, catalog); return catalog;
  }
  const patched = new Map();
  const wrap = directory => {
    if (disposed || directory?.disposed || patched.has(directory)) return directory;
    if (!directory?.catalog?.store || typeof directory.syncInputs !== 'function' || !directory.sessionId) throw new Error('Native model directory version is unsupported');
    const previous = directory.catalog, next = catalogFor(directory.sessionId);
    directory.unsubscribeCatalog(); directory.catalog = next;
    const unsubscribe = next.store.subscribe(() => directory.syncInputs());
    directory.unsubscribeCatalog = () => { unsubscribe(); patched.delete(directory); };
    patched.set(directory, { previous, next });
    // Native snapshots carry no Host identity. Preload once per live Host
    // instead of copying a possibly foreign catalog or waiting for a click.
    if (initialPreload === undefined && next.store.getSnapshot().status === 'idle') void next.load().catch(() => {});
    else directory.syncInputs();
    return directory;
  };
  function directoryFor(...args) { return wrap(original.apply(this, args)); }
  const dispose = () => {
    disposed = true;
    offReset?.();
    if (initialPreload !== undefined) clearTimeout(initialPreload);
    if (service.directoryFor === directoryFor) {
      if (own) service.directoryFor = original;
      else delete service.directoryFor;
    }
    for (const catalog of catalogs.values()) catalog.dispose();
    for (const [directory, { previous, next }] of patched) {
      if (directory.catalog !== next || directory.disposed) continue;
      directory.unsubscribeCatalog(); directory.catalog = previous;
      directory.unsubscribeCatalog = previous.store.subscribe(() => directory.syncInputs()); directory.syncInputs();
    }
    patched.clear(); catalogs.clear();
  };
  dispose.refresh = hostId => {
    for (const [owner, catalog] of catalogs) {
      if (hostId !== undefined && owner !== hostId) continue;
      catalog.invalidate(); void catalog.load().catch(() => {});
    }
  };
  if (ctx?.on) {
    // Activation immediately reconnects. Let its first reset do the preload;
    // at DSH's slow-handshake warning, allow HTTP reads even without events.
    initialPreload = setTimeout(() => {
      initialPreload = undefined;
      for (const catalog of catalogs.values()) if (catalog.store.getSnapshot().status === 'idle') void catalog.load().catch(() => {});
    }, 3000);
    offReset = ctx.on('connection/reset', () => {
      if (initialPreload !== undefined) clearTimeout(initialPreload);
      initialPreload = undefined;
      dispose.refresh();
    });
  }
  for (const directory of service.live?.directories?.values || []) wrap(directory);
  service.directoryFor = directoryFor;
  return dispose;
}
