import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { StreamQueue, pause } from './federated-streams.js';

// One native Client generation, separate upstream correlations for each Host.
// Replies remain on the caller's owner Peer and original open upstream carrier.
export class FederatedEvents {
  constructor(gateway) {
    this.gateway = gateway; this.clients = new Map();
    // The route owns one gateway per view, not per socket or $events generation.
    this.publishedCatalogs = new Map(); this.listed = new Map();
    gateway.lifetime.addEventListener('abort', () => { this.publishedCatalogs.clear(); this.listed.clear(); }, { once: true });
  }
  // A list can expose a row even when its event failed, or replay an older
  // running state. It is not an acknowledgement of the event stream.
  exposeList(hostId, rows) {
    if (hostId === 'local' || this.gateway.lifetime.aborted) return;
    let listed = this.listed.get(hostId);
    if (!listed) this.listed.set(hostId, listed = new Map());
    for (const row of rows) listed.set(row.sessionId, row.running);
  }
  publishCatalog(hostId, summaries) {
    for (const client of this.clients.values()) {
      if (!client.active.aborted) client.queue.push({ hostId, summaries, epoch: this.gateway.catalogEpoch.get(hostId) ?? 0 });
    }
  }
  // Compare at dequeue time. Both transports await the write before next();
  // a failed write calls return() instead, skipping the commit after yield.
  *deliver(item, active) {
    if (active.aborted) return;
    const { hostId, summaries, notification } = item;
    if (!hostId) { yield item; return; }
    // Early notifications already updated the owner's cache. Replay it only
    // after the same view has received that Host's grouping and archive data.
    const stale = () => active.aborted || (notification || summaries?.length) && (!this.gateway.canList(hostId)
      || item.epoch !== undefined && item.epoch !== (this.gateway.catalogEpoch.get(hostId) ?? 0));
    if (stale()) return;
    let published = this.publishedCatalogs.get(hostId);
    if (!published) this.publishedCatalogs.set(hostId, published = new Map());
    let listed = this.listed.get(hostId);
    if (!listed) this.listed.set(hostId, listed = new Map());
    if (notification) {
      yield notification;
      if (active.aborted) return;
      const [first, value] = notification.args;
      const id = notification.event === 'api-session/added' ? first.sessionId : first;
      const row = published.get(id);
      switch (notification.event) {
        case 'api-session/added': published.set(id, first); if (listed.has(id)) listed.set(id, first.running); break;
        case 'api-session/removed': published.delete(id); listed.delete(id); break;
        case 'api-session/status':
          if (row) published.set(id, { ...row, running: value, agentAvailable: true });
          if (listed.has(id)) listed.set(id, value);
          break;
        case 'api-session/activity': if (row && value > row.updatedAt) published.set(id, { ...row, updatedAt: value }); break;
      }
      return;
    }
    const ids = new Set(summaries.map(row => row.sessionId));
    const known = new Set(published.keys());
    for (const id of listed.keys()) known.add(id);
    for (const id of known) if (!ids.has(id)) {
      yield { type: 'emit', event: 'api-session/removed', args: [id] };
      if (active.aborted) return;
      published.delete(id); listed.delete(id);
    }
    for (const row of summaries) {
      if (stale()) return;
      const id = row.sessionId, previous = published.get(id);
      const staleList = listed.has(id) && listed.get(id) !== row.running;
      if (!staleList && isDeepStrictEqual(previous, row)) continue;
      // There is no api-session/updated. Added upserts summary/projection
      // hints; activity and status also update ordering and resident Sessions.
      if (previous && row.updatedAt > previous.updatedAt) {
        yield { type: 'emit', event: 'api-session/activity', args: [id, row.updatedAt] };
        if (stale()) return;
        published.set(id, { ...previous, updatedAt: row.updatedAt });
      }
      if ((staleList || (previous && row.running !== previous.running)) && typeof row.running === 'boolean') {
        yield { type: 'emit', event: 'api-session/status', args: [id, row.running] };
        if (stale()) return;
        if (previous) published.set(id, { ...published.get(id), running: row.running, agentAvailable: true });
        if (listed.has(id)) listed.set(id, row.running);
      }
      if (previous && isDeepStrictEqual(published.get(id), row)) continue;
      yield { type: 'emit', event: 'api-session/added', args: [row] };
      if (active.aborted) return;
      published.set(id, row);
      if (listed.has(id)) listed.set(id, row.running);
    }
  }
  async *open(signal, peer) {
    const clientId = randomUUID(), queue = new StreamQueue(), stop = new AbortController();
    const active = AbortSignal.any([signal, peer.signal, stop.signal, this.gateway.lifetime]);
    const client = { peer, pending: new Map(), readyHosts: new Set(), active, queue, stop };
    for (const previous of this.clients.values()) previous.stop.abort();
    this.clients.set(clientId, client);
    // Invalidate synchronously, not in an upstream iterator's possibly slow
    // finally. After a replacement, old cleanup owns no new-generation reads.
    active.addEventListener('abort', () => {
      for (const id of new Set([...client.readyHosts, ...this.gateway.catalogReads.keys()])) {
        if (id !== 'local') this.gateway.endCatalogGeneration(id);
      }
      client.readyHosts.clear();
    }, { once: true });
    const tasks = [];
    const pump = host => (async () => {
      let delay = 500;
      while (!active.aborted) {
      let channel, catalogRecovery, upstreamId;
      const generation = new AbortController(), current = AbortSignal.any([active, generation.signal]);
      try {
        channel = await this.gateway.channel(host.hostId, peer, active);
        for await (const frame of await channel.open('$events', { args: {} }, active)) {
          if (active.aborted) break;
          if (!upstreamId) {
            if (frame.type !== 'ready' || typeof frame.clientId !== 'string') throw new Error('EVENT_READY_REQUIRED');
            upstreamId = frame.clientId;
            client.readyHosts.add(host.hostId);
            this.gateway.status(host.hostId, true); delay = 500;
            if (host.hostId !== 'local') catalogRecovery = this.gateway.recoverCatalog(host.hostId, peer, current);
            if (host.hostId === 'local') queue.push({ type: 'ready', clientId, host: frame.host });
            continue;
          }
          if (frame.type === 'waterfall') {
            const eventId = JSON.stringify([host.hostId, upstreamId, frame.eventId]);
            client.pending.set(eventId, { channel, clientId: upstreamId, eventId: frame.eventId });
            queue.push({ ...frame, eventId, agentId: this.gateway.identities.encode(host.hostId, 'session', frame.agentId) });
          } else if (frame.type === 'cancel') {
            const eventId = JSON.stringify([host.hostId, upstreamId, frame.eventId]);
            client.pending.delete(eventId); queue.push({ ...frame, eventId });
          } else if (frame.type === 'emit') {
            const mapped = this.notification(host.hostId, frame);
            if (mapped) queue.push(host.hostId !== 'local' && frame.event.startsWith('api-session/') ? { hostId: host.hostId, notification: mapped, epoch: this.gateway.catalogEpoch.get(host.hostId) ?? 0 } : mapped);
          }
        }
        if (!active.aborted) throw new Error('Host event stream ended');
      } catch (error) {
        if (!active.aborted && host.hostId === 'local') { queue.end(error); return; }
      } finally {
        client.readyHosts.delete(host.hostId);
        if (host.hostId !== 'local' && !active.aborted) this.gateway.status(host.hostId, false);
        generation.abort();
        await catalogRecovery;
        for (const [id, pending] of client.pending) if (pending.channel === channel) { client.pending.delete(id); queue.push({ type: 'cancel', eventId: id }); }
        await channel?.release?.();
      }
      if (host.hostId === 'local') return;
      await pause(delay, active); delay = Math.min(delay * 2, 10000);
      }
    })();
    const discovery = (async () => { for await (const host of this.gateway.participants(active)) { if (active.aborted) return; tasks.push(pump(host)); } })().catch(error => { if (!active.aborted) queue.end(error); });
    try {
      // Upstreams can deliver waterfalls immediately. Buffer until the one
      // native opening frame has been published, then keep original ordering.
      const early = []; let ready = false;
      for await (const frame of queue.iterate(active)) {
        if (!ready && frame.type !== 'ready') { early.push(frame); continue; }
        if (frame.type === 'ready') {
          if (ready) continue;
          ready = true; yield frame; for (const item of early.splice(0)) yield* this.deliver(item, active);
        } else yield* this.deliver(frame, active);
      }
    } finally { stop.abort(); queue.end(); this.clients.delete(clientId); await discovery; await Promise.allSettled(tasks); }
  }
  notification(hostId, frame) {
    if (['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated'].includes(frame.event)) for (const listener of this.gateway.statusListeners) listener({ hostId, online: true, catalogChanged: true });
    if (frame.event === 'api-session/added') {
      const summary = this.gateway.summary(hostId, frame.args[0]);
      this.gateway.recordCatalogRow(hostId, frame.args[0].sessionId, frame.args[0]);
      return { ...frame, args: [summary] };
    }
    if (frame.event.startsWith('api-session/')) {
      const sessionId = this.gateway.identities.encode(hostId, 'session', frame.args[0]);
      if (frame.event === 'api-session/status') this.gateway.recordCatalogStatus(hostId, ...frame.args);
      else if (frame.event === 'api-session/removed') this.gateway.recordCatalogRow(hostId, frame.args[0]);
      else if (frame.event === 'api-session/activity') this.gateway.recordCatalogActivity(hostId, ...frame.args);
      return { ...frame, args: [sessionId, ...frame.args.slice(1)] };
    }
    return hostId === this.gateway.baseHost ? frame : undefined;
  }
  async answer(payload, signal, peer) {
    const args = payload?.args, client = this.clients.get(args?.clientId);
    if (!client || client.peer !== peer || client.active.aborted) throw new Error('EVENT_CLIENT_UNAVAILABLE');
    const pending = client.pending.get(args.eventId);
    if (!pending) throw new Error('EVENT_RESULT_UNAVAILABLE');
    client.pending.delete(args.eventId);
    return pending.channel.call('$events/result', { args: { ...args, clientId: pending.clientId, eventId: pending.eventId } }, signal);
  }
}
