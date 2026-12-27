// Small fan-in for independent domain streams. A remote failure ends only its
// own pump; local failure still reaches the native Connection recovery loop.
export class StreamQueue {
  constructor() { this.items = []; this.waiter = undefined; this.ended = false; this.error = undefined; }
  push(value) { if (this.ended) return; this.items.push(value); this.wake(); }
  wake() { this.waiter?.(); this.waiter = undefined; }
  end(error) { this.error = error; this.ended = true; this.wake(); }
  async *iterate(signal) {
    const abort = () => this.wake(); signal.addEventListener('abort', abort, { once: true });
    try {
      while (!signal.aborted) {
        if (this.items.length) { yield this.items.shift(); continue; }
        if (this.ended) { if (this.error) throw this.error; return; }
        await new Promise(resolve => { this.waiter = resolve; });
      }
    } finally { signal.removeEventListener('abort', abort); }
  }
}

// Some native operations (socket writes, device identity lookup) don't take
// cancellation. Stop waiting without leaving an unobserved late rejection.
export async function abortable(signal, run) {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    try { Promise.resolve(run()).then(resolve, reject); } catch (error) { reject(error); }
    const value = await promise;
    signal.throwIfAborted();
    return value;
  } finally { signal.removeEventListener('abort', abort); }
}

export async function* combineBaselines(participants, endpoint, payload, signal, { map, merge, changed = () => {}, failed = () => {}, delivered = () => {}, retained, onDirectory }) {
  const stop = new AbortController(), active = AbortSignal.any([signal, stop.signal]);
  const queue = new StreamQueue(), states = new Map(), joined = [], tasks = []; let published = false;
  // A reconnect's local baseline must not orphan rows already visible in this view.
  const rejected = new Set();
  const pumps = new Map();
  function snapshot(type) {
    const rows = new Map();
    for (const { hostId } of joined) {
      const state = states.get(hostId) ?? retained?.get(hostId);
      if (state) rows.set(hostId, state);
    }
    for (const [id, state] of retained || []) if (!rows.has(id)) rows.set(id, state);
    queue.push({ type, rows });
  }
  const pump = participant => (async () => {
    let iterator, opened = false;
    const controller = new AbortController();
    pumps.set(participant.hostId, controller);
    const running = AbortSignal.any([active, controller.signal]);
    try {
      const source = participant.open(endpoint, payload, running);
      iterator = source[Symbol.asyncIterator]();
      for (;;) {
        const next = await iterator.next();
        if (next.done || running.aborted) break;
        if (!opened && next.value?.type !== 'baseline') throw new Error('DOMAIN_BASELINE_REQUIRED');
        opened = true;
        const frame = map(participant, next.value);
        const nextState = reduceState(endpoint, states.get(participant.hostId), frame);
        changed(participant.hostId, nextState, frame, states.get(participant.hostId) ?? retained?.get(participant.hostId));
        states.set(participant.hostId, nextState);
        if (!published) {
          if (!states.has('local')) continue;
          snapshot('baseline'); published = true;
        } else if (endpoint === 'workspace/follow') snapshot('replace');
        else if (frame.type === 'baseline') {
          for (const [sessionId, block] of Object.entries(frame.value.projections)) if (block.asOfSeq >= 0) queue.push({ type: 'projection', sessionId, seq: block.asOfSeq, changes: Object.entries(block.values).map(([key, val]) => ({ key, val })) });
        } else queue.push(frame);
      }
      if (!running.aborted) throw new Error('DOMAIN_STREAM_ENDED');
    } catch (error) {
      if (!running.aborted) {
        if (participant.hostId === 'local') queue.end(error);
        else {
          rejected.add(participant.hostId); states.delete(participant.hostId);
          failed(participant.hostId, error);
          if (published && endpoint === 'workspace/follow') snapshot('replace');
        }
      }
    } finally { controller.abort(); await iterator?.return?.(); await participant.release?.(); }
  })();
  const unsubscribe = onDirectory?.(allowed => {
    if (active.aborted) return;
    let removed = false;
    for (const id of new Set([...pumps.keys(), ...retained.keys()])) {
      if (id === 'local' || allowed.has(id) || rejected.has(id)) continue;
      rejected.add(id); states.delete(id); pumps.get(id)?.abort();
      failed(id, { code: 'DEVICE_REVOKED' }); removed = true;
    }
    if (removed && published) snapshot('replace');
  });
  const enroll = async () => {
    const source = typeof participants === 'function' ? participants(active) : participants;
    for await (const participant of source) {
      if (active.aborted) return;
      if (joined.some(host => host.hostId === participant.hostId)) continue;
      joined.push(participant); tasks.push(pump(participant));
    }
  };
  const discovery = enroll().catch(error => { if (!active.aborted) queue.end(error); });
  try {
    for await (const item of queue.iterate(active)) {
      if (!(item.rows instanceof Map)) { yield item; continue; }
      for (const id of rejected) item.rows.delete(id);
      yield { type: item.type, value: merge([...item.rows.values()]) };
      // The transport requests the next item only after writing this frame.
      for (const id of rejected) item.rows.delete(id);
      if (!active.aborted) delivered(item.rows);
    }
  }
  finally { unsubscribe?.(); stop.abort(); queue.end(); await discovery; await Promise.allSettled(tasks); }
}

export function pause(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true });
  });
}

function reduceState(endpoint, previous, frame) {
  if (frame.type === 'baseline' || frame.type === 'replace') return frame.value;
  if (endpoint !== 'workspace/follow') return previous;
  switch (frame.type) {
    case 'environment': {
      const rows = previous.environments || [];
      const index = rows.findIndex(row => row.environmentId === frame.environment.environmentId);
      return { ...previous, environments: index < 0 ? [...rows, frame.environment] : rows.with(index, frame.environment) };
    }
    case 'environmentRemoved': return { ...previous, environments: (previous.environments || []).filter(row => row.environmentId !== frame.environmentId) };
    case 'upsert': {
      const index = previous.items.findIndex(row => row.workspaceId === frame.workspace.workspaceId);
      const items = index >= 0
        ? previous.items.with(index, frame.workspace)
        : [...previous.items, frame.workspace];
      return { ...previous, items };
    }
    case 'remove': return { ...previous, items: previous.items.filter(row => row.workspaceId !== frame.workspaceId) };
    case 'order': {
      // Match the native model: order is a rank update, never a deletion.
      // A late order can omit a workspace already present in a newer baseline.
      const rank = new Map(frame.workspaceIds.map((id, index) => [id, index]));
      return { ...previous, items: [...previous.items].sort((left, right) => (rank.get(left.workspaceId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.workspaceId) ?? Number.MAX_SAFE_INTEGER)) };
    }
    case 'archived': return { ...previous, archivedSessionIds: frame.archivedSessionIds };
    case 'pinned': return { ...previous, pinnedSessionIds: frame.pinnedSessionIds };
    default: throw new Error('DOMAIN_FRAME_INVALID');
  }
}
