const QUOTA_FAILURES = new Map([
  ['HOST_OFFLINE', 'host-offline'], ['CONNECTION_FAILED', 'host-offline'], ['TRANSPORT_CLOSED', 'host-offline'],
  ['hostOffline', 'host-offline'], ['connectionFailed', 'host-offline'], ['connectionInterrupted', 'host-offline'],
  ['RPC_TIMEOUT', 'timeout'], ['TIMEOUT', 'timeout'], ['TimeoutError', 'timeout'], ['connectionTimeout', 'timeout'],
]);

export function createRemoteSubscriptionQuota(carrier) {
  const stop = new AbortController(), knownHostNames = new Map(), onlineByHost = new Map(), listeners = new Set();
  function ownerOf(sessionId) {
    let hostId = carrier.baseHost;
    if (typeof sessionId === 'string' && sessionId.startsWith('dsh-peer:')) {
      let tuple;
      try { tuple = JSON.parse(sessionId.slice(9)); } catch {}
      // A malformed address is not a local Session, even with a local baseHost.
      hostId = Array.isArray(tuple) && tuple.every(part => typeof part === 'string' && part)
        && (tuple.length === 2 || tuple.length === 3 && tuple[1] === 'session') ? tuple[0] : '';
    }
    return { hostId, isRemote: hostId !== 'local', hostName: knownHostNames.get(hostId) };
  }
  function notify() {
    for (const listener of [...listeners]) if (listeners.has(listener)) {
      try { listener(); } catch {} // A consumer must not break the Host status stream or quota call.
    }
  }
  function remember(hostId, hostName) {
    if (typeof hostName !== 'string' || !hostName || knownHostNames.get(hostId) === hostName) return false;
    knownHostNames.set(hostId, hostName); return true;
  }
  function updateStatus({ hostId, online, hostName, catalogChanged }) {
    if (stop.signal.aborted || !hostId || hostId === 'local') return;
    let changed = remember(hostId, hostName);
    if (!catalogChanged && typeof online === 'boolean' && onlineByHost.get(hostId) !== online) {
      onlineByHost.set(hostId, online); changed = true;
    }
    if (changed) notify();
  }
  async function request(args, signal) {
    const { hostId } = ownerOf(args.sessionId);
    const active = AbortSignal.any([stop.signal, ...signal ? [signal] : []]);
    const fail = error => ({ ok: false, ...ownerOf(args.sessionId), reason: active.reason?.name === 'TimeoutError' ? 'timeout'
      : QUOTA_FAILURES.get(error?.details?.reason) || QUOTA_FAILURES.get(error?.code) || QUOTA_FAILURES.get(error?.name) || 'unavailable' });
    if (!hostId || active.aborted) return fail();
    try {
      const result = await carrier.subscriptionQuota(args, active);
      if (active.aborted) return fail();
      if (!result?.ok || result.value?.hostId !== hostId) return fail(result?.error);
      if (remember(hostId, result.value.hostName)) notify();
      return result.value;
    } catch (error) { return fail(error); }
  }
  return {
    updateStatus,
    dispose() { stop.abort(); listeners.clear(); knownHostNames.clear(); onlineByHost.clear(); },
    service: {
      ownerOf,
      read: (sessionId, signal) => request({ sessionId, mode: 'read' }, signal),
      refresh(sessionId, options = {}, signal) {
        const { scope, provider } = options;
        return request({ sessionId, mode: 'refresh', ...(scope ? { scope } : {}), ...(provider ? { provider } : {}) }, signal);
      },
      subscribe(listener) {
        if (!stop.signal.aborted) listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
}
