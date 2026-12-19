import { abortable } from './federated-streams.js';

// Coalesce concurrent metadata scans only. There is no TTL: an invocation
// after completion must see renames, revocations and newly archived Sessions.
export class ListReads {
  #pending = new Map();
  async read(key, signal, scan) {
    signal.throwIfAborted();
    let entry = this.#pending.get(key);
    if (!entry) {
      const stop = new AbortController();
      entry = { stop, readers: 0 };
      this.#pending.set(key, entry);
      entry.promise = Promise.resolve().then(() => {
        stop.signal.throwIfAborted();
        return scan(stop.signal);
      }).finally(() => {
        if (this.#pending.get(key) === entry) this.#pending.delete(key);
      });
    }
    entry.readers++;
    try { return await abortable(signal, () => entry.promise); }
    finally {
      if (--entry.readers === 0 && this.#pending.get(key) === entry) {
        this.#pending.delete(key);
        entry.stop.abort();
      }
    }
  }
}
