import { openHostStream, normalizeTerminalResult } from './federated-terminal.js';
import { connectionIssue } from './federated-connection.js';

// One held Remote callback owns one encrypted carrier. Keeping it pending
// lets independent consumers share that carrier without selecting the UI Host.
export class HostChannels {
  constructor(runtime, { connectTimeoutMs = 45000, healthIntervalMs = 20000, healthTimeoutMs = 8000, terminalAdapter, terminalWatchIntervalMs } = {}) {
    this.runtime = runtime; this.acquire = runtime.withToolRemote.bind(runtime); this.entries = new Map(); this.closed = false;
    Object.assign(this, { connectTimeoutMs, healthIntervalMs, healthTimeoutMs, terminalAdapter, terminalWatchIntervalMs });
    this.lastFailures = new Map();
    this.teardowns = []; this.teardownCounts = {};
  }
  diagnostics() {
    return {
      entries: [...this.entries.values()].map(entry => ({ hostId: entry.hostId, state: entry.stop.signal.aborted ? 'disconnected' : entry.lastHealthAt ? 'connected' : entry.gateway ? 'unverified' : 'connecting', references: entry.references, ageMs: Date.now() - entry.createdAt, lastHealthAt: entry.lastHealthAt || null })),
      failures: [...this.lastFailures].map(([hostId, value]) => ({ hostId, at: value.at, code: typeof value.code === 'string' && /^[A-Za-z0-9_.:/-]{1,100}$/.test(value.code) ? value.code : 'CONNECT_FAILED', issue: connectionIssue(value) })),
      teardowns: [...this.teardowns], teardownCounts: { ...this.teardownCounts },
    };
  }
  stop(entry, reason, error) {
    if (entry.stop.signal.aborted) return;
    this.teardowns.push({ at: Date.now(), hostId: entry.hostId, reason });
    if (this.teardowns.length > 20) this.teardowns.shift();
    this.teardownCounts[reason] = (this.teardownCounts[reason] || 0) + 1;
    entry.stop.abort(error);
  }
  async watchHealth(entry) {
    if (!entry.remote?.client?.rpc) return;
    let confirming = false;
    while (!entry.stop.signal.aborted) {
      await waitDelay(confirming ? Math.min(2000, this.healthIntervalMs) : this.healthIntervalMs, entry.stop.signal);
      if (entry.stop.signal.aborted) return;
      const deadline = AbortSignal.timeout(this.healthTimeoutMs), active = AbortSignal.any([deadline, entry.stop.signal]);
      try {
        await waitFor(entry.remote.client.rpc('harness.transport.describe', {}, active), active);
        confirming = false;
        entry.lastHealthAt = Date.now();
        this.lastFailures.delete(entry.hostId);
      } catch (error) {
        if (!entry.stop.signal.aborted) {
          const failure = deadline.aborted ? Object.assign(new Error('Remote health check timed out'), { code: 'HEALTH_TIMEOUT' }) : error;
          // Confirm a timeout once before retiring every consumer of this carrier.
          const timeout = failure?.code === 'HEALTH_TIMEOUT' || failure?.code === 'RPC_TIMEOUT';
          if (timeout && !confirming) { confirming = true; continue; }
          this.lastFailures.set(entry.hostId, { at: Date.now(), code: failure?.code || 'TRANSPORT_FAILED' });
          this.stop(entry, timeout ? 'health-timeout' : 'health-failed', failure);
          // Releasing a tool lease alone leaves an apparently connected carrier
          // in Remote's native pool. Close only this failed carrier, through its
          // normal close path, so the upstream pool evicts it on onClose.
          try {
            // Native Remote owns its explicitly selected foreground connection.
            // A deliberate CLIENT_CLOSED would suppress its automatic reconnect.
            const foreground = this.runtime.status?.()?.connectedTargetDeviceId === entry.hostId;
            if (!foreground && (timeout || ['CLIENT_CLOSED', 'TRANSPORT_CLOSED', 'CONNECTION_CLOSED', 'CONNECTION_REPLACED', 'CONNECTION_NOT_FOUND'].includes(failure?.code))) {
              void Promise.resolve(entry.remote.client.close?.()).catch(() => {});
            }
          } catch { /* The failed Enhanced lease must still be released. */ }
          finally { entry.hold.resolve(); }
        }
        return;
      }
    }
  }

  // Share the pool with Remote's ordinary read tools so we do not replace a
  // live session link on carriers that allow one Control connection per identity.
  shareTools() {
    const runtime = this.runtime, original = runtime.withToolRemote, pool = this;
    async function shared(hostId, signal, query) {
      const lease = await pool.retain(hostId, signal);
      try { return await lease.query(query, signal); } finally { await lease.release(); }
    }
    runtime.withToolRemote = shared;
    return () => { if (runtime.withToolRemote === shared) runtime.withToolRemote = original; };
  }

  async retain(hostId, signal) {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Host channels disposed');
    if (hostId === 'local') throw new Error('Remote Host identity required; use local_* session tools for hostId="local"');
    if (typeof hostId !== 'string' || !hostId) throw new Error('Remote Host identity required');
    let entry = this.entries.get(hostId);
    if (entry?.stop.signal.aborted) {
      await waitFor(entry.finished, signal);
      signal?.throwIfAborted();
      return this.retain(hostId, signal);
    }
    if (!entry) {
      const ready = Promise.withResolvers();
      const hold = Promise.withResolvers();
      entry = { hostId, stop: new AbortController(), references: 0, ready: ready.promise, hold, finished: undefined, gateway: undefined, signal: undefined, createdAt: Date.now() };
      this.entries.set(hostId, entry);
      const connectTimer = setTimeout(() => {
        if (entry.gateway || entry.stop.signal.aborted) return;
        const error = Object.assign(new Error('Remote connection did not become ready in time'), { code: 'CONNECT_TIMEOUT' });
        this.lastFailures.set(hostId, { at: Date.now(), code: error.code });
        ready.reject(error); this.stop(entry, 'connect-timeout', error); hold.resolve();
      }, this.connectTimeoutMs); connectTimer.unref?.();
      entry.finished = Promise.resolve().then(() => this.acquire(hostId, entry.stop.signal, async (remote, active) => {
        if (!remote.features.remoteGateway) throw new Error('Harness Gateway unavailable');
        entry.remote = remote;
        entry.gateway = this.runtime.remoteTypertGateway(remote);
        // This independent channel has no global Remote selection to trigger
        // recovery. Surface transport loss to this Host's consumers immediately.
        entry.gateway.deferStreamDisconnect = false;
        entry.signal = active;
        const disconnected = remote.client?.onClose?.(error => {
          if (entry.stop.signal.aborted) return;
          const failure = error?.code ? error : Object.assign(new Error('Remote Host disconnected', { cause: error }), { code: 'TRANSPORT_CLOSED' });
          this.lastFailures.set(hostId, { at: Date.now(), code: failure.code });
          this.stop(entry, 'remote-close', failure); hold.resolve();
        });
        const ended = () => { this.stop(entry, 'auth-aborted', active.reason || new Error('Remote authorization ended')); hold.resolve(); };
        active.addEventListener('abort', ended, { once: true });
        if (active.aborted) ended();
        clearTimeout(connectTimer);
        ready.resolve();
        const health = this.watchHealth(entry);
        try { await hold.promise; } finally { await health; active.removeEventListener('abort', ended); disconnected?.(); }
      })).catch(error => {
        // Remote can reject its held callback after our own abort. Do not count
        // an ordinary release, or overwrite the health failure that caused it.
        if (!entry.stop.signal.aborted) this.lastFailures.set(hostId, { at: Date.now(), code: error?.code || 'CONNECT_FAILED' });
        ready.reject(error); this.stop(entry, 'connect-failed', error);
      }).finally(() => {
        clearTimeout(connectTimer);
        this.stop(entry, 'remote-close', new Error('Remote Host channel ended'));
        if (this.entries.get(hostId) === entry) this.entries.delete(hostId);
      });
    }
    entry.references += 1;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', aborted);
      entry.references -= 1;
      if (entry.references === 0) {
        entry.hold.resolve();
        this.stop(entry, 'release', new Error('Remote Host channel released'));
        await entry.finished;
      }
    };
    const aborted = () => { void release(); };
    signal?.addEventListener('abort', aborted, { once: true });
    try {
      await waitFor(entry.ready, AbortSignal.any([entry.stop.signal, ...signal ? [signal] : []]));
      signal?.throwIfAborted();
      entry.stop.signal.throwIfAborted();
      if (released) throw new Error('Remote Host reference released');
      const active = operationSignal => {
        if (released || this.closed) throw new Error('Remote Host reference released');
        this.runtime.assertHostAuthorizationForDeviceDiscovery?.();
        const combined = AbortSignal.any([entry.stop.signal, entry.signal, ...[signal, operationSignal].filter(Boolean)]);
        combined.throwIfAborted();
        return combined;
      };
      const streamOptions = { terminalAdapter: this.terminalAdapter, terminalWatchIntervalMs: this.terminalWatchIntervalMs };
      return {
        query: async (operation, operationSignal) => {
          const current = active(operationSignal);
          const result = await operation(entry.remote, current);
          active(operationSignal); return result;
        },
        call: async (endpoint, payload, operationSignal) => normalizeTerminalResult(endpoint, await entry.gateway.dispatch(endpoint, payload, active(operationSignal))),
        open: (endpoint, payload, operationSignal, uplink) => ({
          async *[Symbol.asyncIterator]() {
            const stop = new AbortController();
            const streamSignal = AbortSignal.any([active(operationSignal), stop.signal]);
            let iterator;
            try {
              // Remote 0.6.10/11's cached follow synthesizes non-journal projection
              // frames. Request the live snapshot on the same authenticated gateway.
              const source = endpoint === 'session/follow' && typeof entry.gateway.openRaw === 'function'
                ? await entry.gateway.openRaw(endpoint, payload, streamSignal)
                : await openHostStream(entry.gateway, endpoint, payload, streamSignal, uplink, streamOptions);
              iterator = source[Symbol.asyncIterator]();
              for (;;) {
                const next = await iterator.next();
                streamSignal.throwIfAborted();
                if (next.done) return;
                yield next.value;
              }
            } catch (error) {
              if (!streamSignal.aborted) throw error;
              if (!signal?.aborted && !operationSignal?.aborted && !stop.signal.aborted) throw streamSignal.reason || error;
            } finally {
              stop.abort();
              await iterator?.return?.();
            }
          },
        }),
        release,
      };
    } catch (error) { await release(); throw error; }
  }

  async dispose() {
    if (this.closed) return;
    this.closed = true;
    const entries = [...this.entries.values()]; this.entries.clear();
    for (const entry of entries) { entry.hold.resolve(); this.stop(entry, 'dispose', new Error('Host channels disposed')); }
    await Promise.all(entries.map(entry => entry.finished));
  }
}

async function waitDelay(ms, signal) {
  if (signal.aborted) return;
  await new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms); timer.unref?.(); signal.addEventListener('abort', done, { once: true });
  });
}
async function waitFor(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  let onAbort;
  const interrupted = new Promise((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
  try { return await Promise.race([promise, interrupted]); }
  finally { signal.removeEventListener('abort', onAbort); }
}
