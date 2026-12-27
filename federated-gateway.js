import { SurfaceIdentities, mapInput, mapSchema, schemaOf } from './federated-identities.js';
import { abortable, combineBaselines, StreamQueue, pause } from './federated-streams.js';
import { FederatedEvents } from './federated-events.js';
import { readRemoteFile, remoteFileArgs, renderRemoteOffice } from './federated-files.js';
import { stopRemoteChild } from './federated-child-control.js';
import { hostConnectionError, retryableHostError, connectionIssue } from './federated-connection.js';
import { forwardSubscriptionQuota, resolveRemoteQuotaPort } from './federated-quota.js';
import { uploadLocalMentions } from './federated-mentions.js';
import { ListReads } from './federated-list-read.js';
import { checkWorkspaceState, mergeWorkspaces, legacyEnvironment, isLegacyEnvironment } from './federated-workspaces.js';

const EMPTY = () => new AbortController().signal;
export class FederatedGateway {
  constructor({ local, channels, hosts, descriptor, officeKit, baseHost = 'local', lifetime = EMPTY(), remoteQuotaPort, requireWorkspace = false }) {
    Object.assign(this, { local, channels, hosts, descriptor, officeKit, baseHost, lifetime, remoteQuotaPort: resolveRemoteQuotaPort(remoteQuotaPort) });
    this.identities = new SurfaceIdentities(baseHost);
    this.events = new FederatedEvents(this);
    this.hostNames = new Map();
    this.workspaceStates = new Map();
    this.workspaceDirectories = new Set();
    this.catalogEpoch = new Map();
    this.requireWorkspace = requireWorkspace;
    this.streamStates = new Map();
    this.statuses = new Map(); this.statusListeners = new Set();
    this.catalogs = new Map(); this.catalogInflight = undefined; this.catalogReads = new Map(); this.catalogErrors = new Map();
    this.catalogStatus = new Map(); this.catalogStatusSeq = 0;
    this.catalogChanges = new Map();
    this.freshCatalogs = new Set();
    this.localReads = new ListReads();
    this.catalogTimings = new Map();
  }
  owner(peer) { if (peer?.principal?.kind !== 'owner') throw new Error('OWNER_REQUIRED'); peer.signal?.throwIfAborted(); }
  input(endpoint, payload) {
    if (!payload || !payload.args || typeof payload.args !== 'object') throw new Error('INVALID_PAYLOAD');
    const descriptor = this.descriptor(endpoint);
    if (!descriptor) throw new Error('UNKNOWN_ENDPOINT');
    const fields = (descriptor?.parameters || []).map(parameter => ({
      wire: parameter.wire,
      ...parameter.source === 'lookup' && ['session', 'agent', 'workspaceFileScope'].includes(parameter.lookup) ? { kind: 'session' } : { schema: schemaOf(parameter.codec) },
    }));
    if (descriptor?.invocation?.kind === 'context' && ['session', 'agent'].includes(descriptor.invocation.context)) fields.push({ wire: descriptor.invocation.wire, kind: 'session' });
    const result = mapInput(this.identities, payload.args, fields);
    if (endpoint === 'workspace/updateEnvironment') {
      const id = payload.args.request?.environmentId;
      if (isLegacyEnvironment(id)) throw Object.assign(new Error('Legacy workspace folders are read-only.'), { code: 'workspace/environment-readonly' });
      const target = this.identities.decode(id, 'environment');
      if (target.hostId !== result.hostId || target.id !== result.args.request?.environmentId) throw new Error('INVALID_ENVIRONMENT_ROUTE');
    }
    const args = result.hostId === 'local' ? result.args : remoteFileArgs(endpoint, result.args);
    return { hostId: result.hostId, payload: { ...payload, args }, descriptor };
  }
  status(hostId, online) {
    if (this.statuses.get(hostId) === online) return;
    if (!online) {
      this.endCatalogGeneration(hostId);
    }
    this.statuses.set(hostId, online);
    for (const listener of this.statusListeners) listener({ hostId, online });
  }
  endCatalogGeneration(hostId) {
    this.freshCatalogs.delete(hostId);
    // A slow next pull may serve these rows after the Controller clears its
    // stores. Preserve delivered status, not an unconfirmed old-generation hint.
    const updates = this.catalogStatus.get(hostId), published = this.events.publishedCatalogs.get(hostId);
    if (updates && published && this.catalogs.has(hostId)) {
      this.catalogs.set(hostId, this.catalogs.get(hostId).map(row => {
        if (!updates.has(row.sessionId)) return row;
        const sent = published.get(this.identities.encode(hostId, 'session', row.sessionId));
        return sent ? { ...row, running: sent.running, agentAvailable: sent.agentAvailable } : row;
      }));
    }
    this.catalogStatus.delete(hostId);
    this.catalogReads.delete(hostId);
    this.catalogChanges.delete(hostId);
  }
  // Keep the list fallback consistent with live events. Replay only changes
  // received during a read, so a late snapshot cannot resurrect a deletion.
  recordCatalogRow(hostId, sessionId, row) {
    if (hostId === 'local') return;
    this.catalogStatus.get(hostId)?.delete(sessionId);
    this.updateCatalog(hostId, sessionId, { row });
  }
  recordCatalogActivity(hostId, sessionId, updatedAt) {
    if (hostId !== 'local') this.updateCatalog(hostId, sessionId, { updatedAt });
  }
  updateCatalog(hostId, sessionId, change) {
    this.catalogChanges.get(hostId)?.push([sessionId, change]);
    const rows = this.catalogs.get(hostId) || [];
    const index = rows.findIndex(row => row.sessionId === sessionId);
    const row = applyCatalogChange(rows[index], change);
    if (row === rows[index]) return;
    if (row) this.catalogs.set(hostId, index < 0 ? [row, ...rows] : rows.with(index, row));
    else if (index >= 0) this.catalogs.set(hostId, rows.toSpliced(index, 1));
  }
  recordCatalogStatus(hostId, sessionId, running) {
    if (hostId === 'local' || typeof sessionId !== 'string' || typeof running !== 'boolean') return;
    let updates = this.catalogStatus.get(hostId);
    if (!updates) this.catalogStatus.set(hostId, updates = new Map());
    updates.set(sessionId, { seq: ++this.catalogStatusSeq, running });
  }
  catalogSummary(hostId, row) {
    const running = this.catalogStatus.get(hostId)?.get(row.sessionId)?.running ?? row.running;
    return this.summary(hostId, running === row.running ? row : { ...row, running });
  }
  canList(hostId) {
    return !this.requireWorkspace || hostId === 'local' || this.workspaceStates.has(hostId);
  }
  publishRows(hostId) {
    const items = this.catalogs.get(hostId);
    if (items && this.canList(hostId)) this.events.publishCatalog(hostId, items.map(row => this.catalogSummary(hostId, row)));
  }
  withdrawRows(id) {
    this.catalogEpoch.set(id, (this.catalogEpoch.get(id) ?? 0) + 1);
    this.endCatalogGeneration(id);
    this.catalogs.delete(id);
    this.events.publishCatalog(id, []);
  }
  async *statusStream(signal) {
    const queue = new StreamQueue(), listener = value => queue.push(value);
    this.statusListeners.add(listener);
    for (const [hostId, online] of this.statuses) queue.push({ hostId, online });
    try { yield* queue.iterate(signal); } finally { this.statusListeners.delete(listener); }
  }
  async directory(signal, fallback = []) {
    try {
      const active = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      const hosts = await abortable(active, () => this.hosts(active));
      for (const host of hosts) this.hostNames.set(host.hostId, host.name);
      return hosts;
    } catch (error) {
      signal.throwIfAborted();
      if (['DEVICE_REVOKED', 'AUTHORIZATION_REVOKED'].includes(error?.code)) {
        const empty = new Set();
        if (this.discovery) this.discovery.authorized = empty;
        for (const update of this.workspaceDirectories) update(empty);
        for (const id of new Set([...this.workspaceStates.keys(), ...this.catalogs.keys(), ...this.catalogReads.keys()])) {
          if (id !== 'local') { this.workspaceStates.delete(id); this.withdrawRows(id); }
        }
        return [];
      }
      return fallback;
    }
  }
  refreshCatalog(hostId, payload, peer) {
    this.owner(peer);
    if (this.catalogReads.has(hostId)) return this.catalogReads.get(hostId);
    const signal = AbortSignal.any([this.lifetime, peer.signal, AbortSignal.timeout(30000)]);
    const started = performance.now();
    const job = (async () => {
      let channel, connected, received;
      try {
        channel = await this.channel(hostId, peer, signal);
        connected = performance.now();
        if (this.catalogReads.get(hostId) !== job) return false;
        const startedAt = this.catalogStatusSeq;
        const changes = []; this.catalogChanges.set(hostId, changes);
        const result = await abortable(signal, () => channel.call('session/list', payload, signal));
        received = performance.now();
        if (this.catalogReads.get(hostId) !== job) return false;
        signal.throwIfAborted();
        if (!result.ok) throw Object.assign(new Error('Session catalog unavailable'), { code: result.error?.code });
        if (!Array.isArray(result.value?.items)) throw new Error('Invalid Session catalog');
        // The unversioned snapshot can supersede older status events, but not
        // events received while it was in flight. Keep these for cache replays.
        const updates = this.catalogStatus.get(hostId);
        if (updates) {
          for (const [id, update] of updates) if (update.seq <= startedAt) updates.delete(id);
          if (!updates.size) this.catalogStatus.delete(hostId);
        }
        let items = result.value.items;
        if (changes.length) {
          const rows = new Map(items.map(row => [row.sessionId, row]));
          for (const [id, change] of changes) {
            const row = applyCatalogChange(rows.get(id), change);
            if (row) rows.set(id, row); else rows.delete(id);
          }
          items = [...rows.values()];
        }
        this.catalogs.set(hostId, items); this.catalogErrors.delete(hostId);
        if (this.statuses.get(hostId) === true) this.freshCatalogs.add(hostId);
        this.publishRows(hostId);
        return true;
      } catch (error) {
        if (this.catalogReads.get(hostId) !== job) return false;
        // Counts and fixed failure categories only; never retain session content.
        const previous = this.catalogErrors.get(hostId);
        this.catalogErrors.set(hostId, { attempts: (previous?.attempts || 0) + 1, failure: signal.aborted ? 'interrupted' : 'read-failed', issue: connectionIssue(error) });
        return false;
      } finally {
        if (this.catalogReads.get(hostId) === job) {
          const end = performance.now();
          const previous = this.catalogTimings.get(hostId);
          this.catalogTimings.set(hostId, {
            connectMs: Math.round((connected ?? end) - started),
            listRpcMs: connected === undefined ? null : Math.round((received ?? end) - connected),
            applyMs: received === undefined ? null : Math.round(end - received),
            lastSuccessAt: this.catalogErrors.has(hostId) ? previous?.lastSuccessAt ?? null : Date.now(),
          });
        }
        await channel?.release?.();
      }
    })().finally(() => {
      if (this.catalogReads.get(hostId) === job) { this.catalogReads.delete(hostId); this.catalogChanges.delete(hostId); }
    });
    this.catalogReads.set(hostId, job); return job;
  }
  async recoverCatalog(hostId, peer, signal) {
    let delay = 500;
    while (!signal.aborted) {
      let abort;
      const cancelled = new Promise(resolve => { abort = () => resolve(false); signal.addEventListener('abort', abort, { once: true }); });
      try {
        // One metadata read may also serve session/list. Cancelling this event
        // generation must stop its retry loop without cancelling that reader.
        if (await Promise.race([this.refreshCatalog(hostId, { args: { _request: {} } }, peer), cancelled])) return;
      } finally { signal.removeEventListener('abort', abort); }
      await pause(delay, signal); delay = Math.min(delay * 2, 10000);
    }
  }
  refreshCatalogs(payload, peer) {
    if (this.catalogInflight) return this.catalogInflight;
    const signal = AbortSignal.any([this.lifetime, peer.signal]);
    const job = (async () => {
      const hosts = await this.directory(signal);
      // Catalog presence may lag a live authenticated event carrier.
      const known = new Set([...hosts.filter(host => host.online).map(host => host.hostId), ...[...this.statuses].filter(([id, online]) => online && this.canList(id)).map(([id]) => id)]);
      known.delete('local');
      await Promise.all([...known].map(hostId => this.refreshCatalog(hostId, payload, peer)));
    })().catch(() => {}).finally(() => { if (this.catalogInflight === job) this.catalogInflight = undefined; });
    this.catalogInflight = job; return job;
  }
  async list(payload, signal, peer) {
    const refreshing = this.refreshCatalogs(payload, peer);
    const started = performance.now();
    const scan = async active => {
      const channel = await this.channel('local', peer, active);
      return channel.call('session/list', payload, active);
    };
    const canonical = payload?.args?._request?.constructor === Object && !Object.keys(payload.args._request).length
      && Object.keys(payload.args).length === 1 && Object.keys(payload).length === 1;
    const local = canonical
      ? await this.localReads.read(peer, AbortSignal.any([this.lifetime, peer.signal, signal]), scan)
      : await scan(signal);
    this.localListMs = Math.round(performance.now() - started);
    // Fast authorized Hosts join the first response. A slow Host completes in
    // the background and publishes native added events, never blocking local.
    const budget = 75 - (performance.now() - started);
    if (budget > 0) await Promise.race([refreshing, pause(budget, signal)]);
    signal.throwIfAborted();
    const rows = [...this.catalogs].filter(([hostId]) => this.canList(hostId)).map(([hostId, items]) => ({ hostId, items }));
    if (local.ok) rows.unshift({ hostId: 'local', items: local.value.items });
    rows.sort((a, b) => Number(b.hostId === this.baseHost) - Number(a.hostId === this.baseHost));
    if (!rows.length) return local;
    return { ok: true, value: { items: rows.flatMap(({ hostId, items }) => {
      const summaries = items.map(row => this.catalogSummary(hostId, row));
      this.events.exposeList(hostId, summaries);
      return summaries;
    }) } };
  }
  async *participants(signal) {
    yield { hostId: 'local', online: true };
    const active = AbortSignal.any([signal, this.lifetime]);
    if (active.aborted) return;
    const queue = new StreamQueue();
    if (!this.discovery) {
      const stop = new AbortController(), listeners = new Set();
      const discovery = this.discovery = { listeners, stop, hosts: [] };
      const polling = AbortSignal.any([stop.signal, this.lifetime]);
      void (async () => {
        while (!polling.aborted) {
          const hosts = await this.directory(polling, discovery.hosts);
          if (polling.aborted) return;
          if (hosts !== discovery.hosts) {
            discovery.authorized = new Set(hosts.map(h => h.hostId));
            for (const update of this.workspaceDirectories) update(discovery.authorized);
          }
          discovery.hosts = hosts;
          for (const listener of listeners) listener.push(discovery.hosts);
          await pause(5000, polling);
        }
      })().catch(error => { for (const listener of listeners) listener.end(error); });
    }
    const { listeners, stop, hosts } = this.discovery;
    listeners.add(queue); queue.push(hosts);
    const seen = new Set(['local']);
    try {
      for await (const batch of queue.iterate(active)) {
        for (const host of batch) if (!seen.has(host.hostId)) { seen.add(host.hostId); yield host; }
      }
    } finally {
      listeners.delete(queue);
      if (!listeners.size) { this.discovery = undefined; stop.abort(); }
    }
  }
  async channel(hostId, peer, signal) {
    this.owner(peer); signal.throwIfAborted();
    if (hostId === 'local') return { hostId, ...this.local(peer) };
    // Presence is for the device catalog, not authorization or live IO health.
    // Remote authenticates a new carrier; the pool checks its lifetime and
    // authorization on every operation. Re-querying server presence per chunk
    // can reject a healthy carrier halfway through a response.
    try { return { hostId, name: this.hostNames.get(hostId), ...await this.channels.retain(hostId, signal) }; }
    catch (error) { signal.throwIfAborted(); throw hostConnectionError(error, hostId, this.hostNames.get(hostId), true); }
  }
  // Read the targeted Host's current native baseline, not the federated
  // browser snapshot or retained offline rows. Never use a mutation as a probe.
  async workspaceOrderView(workspaceId, signal, peer) {
    this.owner(peer);
    const target = this.identities.decode(workspaceId, 'workspace');
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(10000)]);
    let channel, iterator;
    try {
      if (!this.descriptor('workspace/insertSessionBefore')) throw Object.assign(new Error('Workspace ordering unavailable'), { code: 'gateway/method-unavailable' });
      channel = await this.channel(target.hostId, peer, active);
      const source = await channel.open('workspace/follow', { args: {} }, active);
      iterator = source[Symbol.asyncIterator]();
      const { value: frame } = await iterator.next();
      active.throwIfAborted();
      if (frame?.type !== 'baseline') throw new Error('DOMAIN_BASELINE_REQUIRED');
      const row = frame.value.items.find(item => item.workspaceId === target.id);
      if (!row) throw Object.assign(new Error('Workspace ordering unavailable'), { code: 'workspace/not-found' });
      const toId = id => this.identities.encode(target.hostId, 'session', id);
      const members = new Set(row.sessionIds);
      return {
        workspace: { workspaceId, sessionIds: row.sessionIds.map(toId), updatedAt: row.updatedAt },
        pinnedSessionIds: (frame.value.pinnedSessionIds || []).filter(id => members.has(id)).map(toId),
        archivedSessionIds: (frame.value.archivedSessionIds || []).filter(id => members.has(id)).map(toId),
      };
    } finally {
      stop.abort();
      try { await iterator?.return?.(); } finally { await channel?.release?.(); }
    }
  }
  async call(endpoint, payload, signal = EMPTY(), peer, dispatchLocal) {
    this.owner(peer); signal.throwIfAborted();
    if (endpoint === '$events/result') return this.events.answer(payload, signal, peer);
    if (endpoint === 'session/list') return this.list(payload, signal, peer);
    if (endpoint === 'workspace/checkResources') {
      // The native request has no owner id. Never send another machine's
      // folders to the default Host, even if both computers use the same path.
      const paths = payload.args.request.resources.map(r => r.path);
      const owns = (state, path) => state?.items.some(w => w.path === path)
        || state?.environments?.some(e => e.resources.some(r => r.path === path));
      if (!paths.length || !paths.every(path => owns(this.workspaceStates.get(this.baseHost), path))
        || [...this.workspaceStates].some(([id, state]) => id !== this.baseHost && paths.some(path => owns(state, path)))) {
        return { ok: false, error: { code: 'session-hosts/owner-required', message: 'Folder check requires a known computer.', details: {} } };
      }
    }
    if (endpoint === 'session/search') {
      const hosts = [{ hostId: 'local', online: true }, ...(await this.directory(signal)).filter(host => host.online)];
      hosts.sort((a, b) => Number(b.hostId === this.baseHost) - Number(a.hostId === this.baseHost));
      const results = await Promise.all(hosts.map(async host => {
        let channel;
        const active = host.hostId === 'local' ? signal : AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        try {
          channel = await this.channel(host.hostId, peer, active);
          return { hostId: host.hostId, result: await channel.call(endpoint, payload, active) };
        } catch { signal.throwIfAborted(); return undefined; }
        finally { await channel?.release?.(); }
      }));
      const available = results.filter(row => row?.result.ok);
      const local = results.find(row => row?.hostId === 'local');
      if (!available.length) return local?.result || { ok: false, error: { code: 'session-hosts/unavailable', message: 'No session catalog is available.', details: {} } };
      const items = available.flatMap(({ hostId, result }) => result.value.items.map(row => endpoint === 'session/list' ? this.summary(hostId, row) : { ...row, sessionId: this.identities.encode(hostId, 'session', row.sessionId) }));
      return { ok: true, value: { ...available[0].result.value, items: endpoint === 'session/search' ? items.slice(0, 20) : items, ...(endpoint === 'session/search' ? { hasMore: items.length > 20 || available.some(row => row.result.value.hasMore) } : {}) } };
    }
    const target = this.input(endpoint, payload);
    const channel = await this.channel(target.hostId, peer, signal);
    try {
      // Queued and steered new messages both use prompt. updateQueue only
      // edits text or moves/removes an already admitted item; it cannot bind receipts.
      if (target.hostId !== 'local' && endpoint === 'session/prompt') target.payload = await uploadLocalMentions(this, channel, target.payload, signal);
      const result = target.hostId !== 'local' && endpoint === 'subagents/interruptByUser'
        ? await stopRemoteChild(channel, target.payload.args.childSessionId, signal)
        : target.hostId !== 'local' && endpoint === 'workspaceFiles/readBytes'
        ? await readRemoteFile(channel, target.payload.args, signal)
        : target.hostId !== 'local' && endpoint === 'officeKit/render'
          ? await renderRemoteOffice(channel, target.payload.args, signal, this.officeKit)
          : await (target.hostId === 'local' && dispatchLocal
            ? dispatchLocal(endpoint, () => channel.call(endpoint, target.payload, signal))
            : channel.call(endpoint, target.payload, signal));
      if (!result.ok) {
        const error = hostConnectionError(result.error, target.hostId, this.hostNames.get(target.hostId));
        return error === result.error ? result : { ok: false, error: { code: error.code, message: error.message, details: error.details } };
      }
      let value = endpoint === 'session/projections'
        ? this.projection(target.hostId, result.value, target.descriptor)
        : this.result(target.hostId, endpoint, result.value, target.descriptor);
      if (endpoint.startsWith('workspace/') && value) {
        for (const key of ['archivedSessionIds', 'pinnedSessionIds', 'workspaceIds']) {
          if (!Array.isArray(value[key])) continue;
          const others = [...this.workspaceStates].filter(([id]) => id !== target.hostId).flatMap(([, state]) => key === 'workspaceIds' ? state.items.map(row => row.workspaceId) : state[key]);
          const merged = target.hostId === this.baseHost ? [...value[key], ...others] : [...others, ...value[key]];
          value = { ...value, [key]: merged };
        }
      }
      return { ...result, value };
    } catch (error) { signal.throwIfAborted(); throw hostConnectionError(error, target.hostId, this.hostNames.get(target.hostId)); }
    finally { await channel.release?.(); }
  }
  open(endpoint, payload, signal = EMPTY(), peer, uplink) {
    const owner = this;
    return { async *[Symbol.asyncIterator]() {
      owner.owner(peer); signal.throwIfAborted();
      if (endpoint === '$hostStatus') { yield* owner.statusStream(signal); return; }
      if (endpoint === '$events') { yield* owner.events.open(signal, peer); return; }
      if (endpoint === 'workspace/follow' || endpoint === 'session/control') {
        const participants = async function* (active) {
          for await (const host of owner.participants(active)) yield {
            ...host,
            open(_endpoint, _payload, streamSignal) { return owner.openHost(host, _endpoint, _payload, streamSignal, peer); },
          };
        };
        if (endpoint === 'workspace/follow') {
          const generation = owner.workspaceGeneration = Symbol();
          const refresh = new Map();
          const current = () => owner.workspaceGeneration === generation && !signal.aborted;
          yield* combineBaselines(participants, endpoint, payload, signal, {
            retained: owner.workspaceStates,
            onDirectory: update => {
              owner.workspaceDirectories.add(update);
              if (owner.discovery?.authorized) update(owner.discovery.authorized);
              return () => owner.workspaceDirectories.delete(update);
            },
            map: (host, frame) => owner.frame(host, endpoint, frame),
            changed: (id, state, frame, previous) => {
              checkWorkspaceState(state);
              if (id === 'local' && current()) owner.modernWorkspaces = Array.isArray(state.environments);
              if (id !== 'local' && previous && current() && ['replace', 'baseline'].includes(frame.type)) {
                // A replacement may narrow access. Discard the old list before
                // using the new membership; only a fresh read can prove orphans.
                const kept = new Set(state.items.flatMap(w => w.sessionIds));
                if (previous.items.some(w => w.sessionIds.some(s => !kept.has(s)))) {
                  owner.withdrawRows(id);
                  refresh.set(id, state);
                }
              }
            },
            merge: values => mergeWorkspaces(values, owner.modernWorkspaces),
            delivered: states => {
              if (!current()) return;
              for (const id of owner.workspaceStates.keys()) if (!states.has(id)) owner.workspaceStates.delete(id);
              for (const [id, state] of states) {
                const first = !owner.workspaceStates.has(id);
                owner.workspaceStates.set(id, state);
                if (refresh.get(id) === state) {
                  refresh.delete(id);
                  void owner.refreshCatalog(id, { args: { _request: {} } }, peer).catch(() => {});
                }
                if (first && id !== 'local' && owner.requireWorkspace) owner.publishRows(id);
              }
            },
            failed: (id, error) => {
              if (!current()) return;
              const stream = owner.streamStates.get(id);
              if (stream?.get(endpoint)?.state !== 'failed') stream?.set(endpoint, { state: 'failed', at: Date.now(), code: error?.code === 'DEVICE_REVOKED' ? 'DEVICE_REVOKED' : 'INVALID_WORKSPACE_FRAME' });
              owner.workspaceStates.delete(id);
              owner.withdrawRows(id);
            },
          });
          return;
        }
        yield* combineBaselines(participants, endpoint, payload, signal, {
          map: (host, frame) => owner.frame(host, endpoint, frame),
          merge: values => ({ projections: Object.assign({}, ...values.map(value => value.projections)) }),
        });
        return;
      }
      const target = owner.input(endpoint, payload);
      const history = endpoint === 'session/follow' && target.hostId !== 'local';
      let delay = 500;
      while (!signal.aborted) {
        let channel, opened = false;
        try {
          channel = await owner.channel(target.hostId, peer, signal);
          for await (const frame of await channel.open(endpoint, target.payload, signal, uplink)) {
            if (history && frame?.type === 'snapshot') { opened = true; delay = 500; }
            yield target.hostId === owner.baseHost ? frame : owner.frame(channel, endpoint, frame, target.descriptor);
          }
          return;
        } catch (error) {
          signal.throwIfAborted();
          // channel() wraps acquisition errors, including unknown business failures.
          const upstream = channel ? error : error.cause ?? error;
          if (!history || !retryableHostError(upstream, { follow: true })) {
            throw channel ? hostConnectionError(error, target.hostId, owner.hostNames.get(target.hostId)) : error;
          }
        } finally { await channel?.release?.(); }
        await pause(delay, signal);
        // Only an accepted journal generation can end as a carrier loss. Let
        // DSH reopen it: a second snapshot in the same generation is invalid.
        if (opened) return;
        delay = Math.min(delay * 2, 10000);
      }
    } };
  }
  async *openHost(host, endpoint, payload, signal, peer) {
    let delay = 500;
    const states = this.streamStates.get(host.hostId) || new Map();
    this.streamStates.set(host.hostId, states);
    const publish = (state, code, frame) => {
      const previous = states.get(endpoint);
      const type = ['baseline', 'replace', 'upsert', 'remove', 'order', 'archived', 'pinned', 'projection'].includes(frame?.type) ? frame.type : undefined;
      const recentFrames = endpoint === 'workspace/follow'
        ? [...previous?.recentFrames || [], ...(type ? [{ at: Date.now(), type, ...(Array.isArray(frame?.value?.items) ? { rows: frame.value.items.length } : {}), ...(Array.isArray(frame?.workspaceIds) ? { rows: frame.workspaceIds.length } : {}) }] : [])].slice(-8)
        : undefined;
      states.set(endpoint, { state, at: Date.now(), ...(code === undefined ? {} : { code: String(code).slice(0, 100), issue: connectionIssue({ code }) }), ...(type ? { frame: type } : {}), ...(recentFrames ? { recentFrames } : {}) });
    };
    while (!signal.aborted) {
      let channel;
      try {
        publish('connecting');
        channel = await this.channel(host.hostId, peer, signal);
        for await (const frame of await channel.open(endpoint, payload, signal)) { publish('ready', undefined, frame); delay = 500; yield frame; }
        if (!signal.aborted) throw new Error('Host stream ended');
      } catch (error) {
        if (signal.aborted) return;
        const terminal = host.hostId === 'local' || !retryableHostError(error);
        publish(terminal ? 'failed' : 'reconnecting', error?.code || 'STREAM_ENDED');
        if (terminal) throw error;
        this.status(host.hostId, false);
      } finally { await channel?.release?.(); }
      await pause(delay, signal); delay = Math.min(delay * 2, 10000);
    }
  }
  summary(hostId, row) {
    const result = { ...row, sessionId: this.identities.encode(hostId, 'session', row.sessionId) };
    if (row.parentSessionId !== undefined) result.parentSessionId = this.identities.encode(hostId, 'session', row.parentSessionId);
    if (row.projections === undefined) return result;
    if (hostId !== 'local' && isTrimmedArchivedProjections(row.projections)) {
      const title = row.projections.values.title;
      if (title === undefined || title === '') {
        delete result.projections;
      } else if (Number.isSafeInteger(row.projections.asOfSeq) && row.projections.asOfSeq >= -1 && !Object.is(row.projections.asOfSeq, -0)) {
        result.projections = { kind: 'cached', asOfSeq: row.projections.asOfSeq, values: { title } };
      } else {
        delete result.projections;
        if (typeof result.title !== 'string' || !result.title) result.title = title;
      }
      return result;
    }
    result.projections = this.projection(hostId, row.projections);
    return result;
  }
  workspace(host, row) {
    const name = host.name || this.hostNames.get(host.hostId) || host.hostId;
    if (host.name) this.hostNames.set(host.hostId, host.name);
    return { ...row, workspaceId: this.identities.encode(host.hostId, 'workspace', row.workspaceId),
      ...(row.defaultEnvironmentId === undefined ? {} : { defaultEnvironmentId: this.identities.encode(host.hostId, 'environment', row.defaultEnvironmentId) }),
      title: host.hostId === 'local' ? row.title : `${row.title}（${name}）`, sessionIds: row.sessionIds.map(id => this.identities.encode(host.hostId, 'session', id)) };
  }
  result(hostId, endpoint, value, descriptor = this.descriptor(endpoint)) {
    const mapped = mapSchema(value, schemaOf(descriptor?.result), (kind, id) => this.identities.encode(hostId, kind, id));
    if (['session/page', 'session/history'].includes(endpoint) && value?.header) return { ...mapped, records: value.records, header: { ...value.header, id: this.identities.encode(hostId, 'session', value.header.id), ...(value.header.parentSession === undefined ? {} : { parentSession: this.identities.encode(hostId, 'session', value.header.parentSession) }) } };
    if (endpoint.startsWith('workspace/') && value?.workspace) {
      const workspace = this.workspace({ hostId }, value.workspace);
      if (this.modernWorkspaces && workspace.defaultEnvironmentId === undefined) workspace.defaultEnvironmentId = legacyEnvironment(workspace.workspaceId);
      if (this.modernWorkspaces === false) delete workspace.defaultEnvironmentId;
      return { ...mapped, workspace };
    }
    return mapped;
  }
  projection(hostId, value, descriptor) {
    const mapped = this.result(hostId, 'session/projections', value, descriptor);
    const catalog = value?.values?.subagentCatalog;
    if (!Array.isArray(catalog)) return mapped;
    return { ...mapped, values: { ...mapped.values, subagentCatalog: catalog.map(child => child.mode === 'external' ? child : { ...child, id: this.identities.encode(hostId, 'session', child.id), ...(child.sessionId === undefined ? {} : { sessionId: this.identities.encode(hostId, 'session', child.sessionId) }) }) } };
  }
  async modelCatalog(sessionId, signal, peer) {
    this.owner(peer);
    const target = this.identities.decode(sessionId, 'session');
    const current = 'models/catalog', legacy = 'session/modelCatalog';
    const endpoint = this.descriptor(current) ? current : legacy;
    const payload = { args: {} };
    const channel = await this.channel(target.hostId, peer, signal);
    try {
      const result = await channel.call(endpoint, payload, signal);
      // A mixed-version peer need not expose the same namespace as this Host.
      // An explicit missing invocation is safe to retry for this read only.
      if (target.hostId === 'local' || result.ok || result.error?.code !== 'gateway/invocation-unavailable') return result;
      signal.throwIfAborted();
      return await channel.call(endpoint === current ? legacy : current, payload, signal);
    } finally { await channel.release?.(); }
  }
  subscriptionQuota(args, signal, peer) {
    return forwardSubscriptionQuota(this, args, signal, peer);
  }
  frame(host, endpoint, frame, descriptor) {
    if (host.hostId === this.baseHost && host.hostId === 'local') return frame;
    const sessionId = id => this.identities.encode(host.hostId, 'session', id);
    const workspaceId = id => this.identities.encode(host.hostId, 'workspace', id);
    if (endpoint === 'workspace/follow') {
      const environmentId = id => this.identities.encode(host.hostId, 'environment', id);
      const environment = env => ({ ...env, environmentId: environmentId(env.environmentId) });
      if (frame.type === 'baseline' || frame.type === 'replace') return { ...frame, value: { ...frame.value, items: frame.value.items.map(row => this.workspace(host, row)),
        ...(frame.value.environments === undefined ? {} : { environments: frame.value.environments.map(environment) }),
        archivedSessionIds: frame.value.archivedSessionIds.map(sessionId), pinnedSessionIds: frame.value.pinnedSessionIds.map(sessionId) } };
      if (frame.type === 'environment') return { ...frame, environment: environment(frame.environment) };
      if (frame.type === 'environmentRemoved') return { ...frame, environmentId: environmentId(frame.environmentId) };
      if (frame.type === 'upsert') return { ...frame, workspace: this.workspace(host, frame.workspace) };
      if (frame.type === 'remove') return { ...frame, workspaceId: workspaceId(frame.workspaceId) };
      if (frame.type === 'order') return { ...frame, workspaceIds: frame.workspaceIds.map(workspaceId) };
      if (frame.type === 'archived') return { ...frame, archivedSessionIds: frame.archivedSessionIds.map(sessionId) };
      if (frame.type === 'pinned') return { ...frame, pinnedSessionIds: frame.pinnedSessionIds.map(sessionId) };
    }
    if (endpoint === 'session/control') {
      if (frame.type === 'baseline') return { ...frame, value: { projections: Object.fromEntries(Object.entries(frame.value.projections).map(([id, value]) => [sessionId(id), this.projection(host.hostId, value)])) } };
      if (frame.type === 'projection') return { ...frame, sessionId: sessionId(frame.sessionId), changes: frame.changes.map(change => ({ ...change, val: this.projection(host.hostId, { values: { [change.key]: change.val } }).values[change.key] })) };
    }
    if (endpoint === 'session/follow') {
      if (frame.type !== 'snapshot') return frame;
      return { ...frame, header: { ...frame.header, id: sessionId(frame.header.id), ...frame.header.parentSession === undefined ? {} : { parentSession: sessionId(frame.header.parentSession) } }, ...(frame.projections ? { projections: this.projection(host.hostId, frame.projections) } : {}) };
    }
    return this.result(host.hostId, endpoint, frame, descriptor);
  }
}

function applyCatalogChange(previous, change) {
  if ('row' in change) return change.row;
  return previous && change.updatedAt > previous.updatedAt ? { ...previous, updatedAt: change.updatedAt } : previous;
}

// Match only ds-harness-remote's stripArchivedSessionProjections shape:
// `{ asOfSeq?, values: {} | { title: string } }` without `kind`.
function isTrimmedArchivedProjections(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block) || Object.hasOwn(block, 'kind')) return false;
  if (!Object.keys(block).every(key => key === 'asOfSeq' || key === 'values')) return false;
  const values = block.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
  const valueKeys = Object.keys(values);
  return valueKeys.length === 0 || (valueKeys.length === 1 && valueKeys[0] === 'title' && typeof values.title === 'string');
}
