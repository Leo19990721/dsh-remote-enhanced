import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const TERMINAL_ID = /^[A-Za-z0-9_:-]{1,256}$/;
const MAX_INPUT_CHARS = 64 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_ITEMS = 256;
const DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024;
const UNSUPPORTED_WATCH_CODES = new Set([
  'METHOD_NOT_ALLOWED',
  'METHOD_NOT_FOUND',
  'FEATURE_NOT_SUPPORTED',
  'gateway/method-unavailable',
]);

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const terminalError = (code, message) => Object.assign(new Error(message), { code });
const hasOnlyKeys = (value, allowed) => Object.keys(value).every(key => allowed.has(key));

function parseAttachPayload(payload) {
  if (!isRecord(payload) || !hasOnlyKeys(payload, new Set(['args'])) || !isRecord(payload.args)) {
    throw terminalError('INVALID_MESSAGE', 'Terminal attachment arguments are invalid.');
  }
  const { args } = payload;
  if (!hasOnlyKeys(args, new Set(['agentId', 'id']))
    || typeof args.agentId !== 'string' || !TERMINAL_ID.test(args.agentId)
    || typeof args.id !== 'string' || !TERMINAL_ID.test(args.id)) {
    throw terminalError('INVALID_MESSAGE', 'Terminal attachment target is invalid.');
  }
  return { agentId: args.agentId, id: args.id };
}

function parseTerminalInput(value) {
  if (!isRecord(value) || typeof value.sequence !== 'number' || !Number.isSafeInteger(value.sequence) || value.sequence <= 0) {
    throw terminalError('INVALID_MESSAGE', 'Terminal input sequence is invalid.');
  }
  if (value.type === 'write') {
    if (!hasOnlyKeys(value, new Set(['type', 'sequence', 'data', 'typed']))) {
      throw terminalError('INVALID_MESSAGE', 'Terminal write input is invalid.');
    }
    if (Object.hasOwn(value, 'typed') && value.typed !== undefined && typeof value.typed !== 'boolean') {
      throw terminalError('INVALID_TERMINAL_INPUT', 'Terminal write annotation is invalid.');
    }
    if (typeof value.data !== 'string' || value.data.length > MAX_INPUT_CHARS) {
      throw terminalError('INVALID_MESSAGE', 'Terminal write data is invalid.');
    }
    return { type: 'write', sequence: value.sequence, data: value.data };
  }
  if (value.type === 'resize') {
    if (!hasOnlyKeys(value, new Set(['type', 'sequence', 'cols', 'rows']))) {
      throw terminalError('INVALID_MESSAGE', 'Terminal resize input is invalid.');
    }
    if (!Number.isSafeInteger(value.cols) || value.cols < 1 || value.cols > 1000
      || !Number.isSafeInteger(value.rows) || value.rows < 1 || value.rows > 1000) {
      throw terminalError('INVALID_MESSAGE', 'Terminal resize dimensions are invalid.');
    }
    return { type: 'resize', sequence: value.sequence, cols: value.cols, rows: value.rows };
  }
  throw terminalError('INVALID_MESSAGE', 'Terminal input type is invalid.');
}

class OutputQueue {
  constructor(maxBytes = MAX_OUTPUT_BYTES, maxItems = MAX_OUTPUT_ITEMS) {
    this.maxBytes = maxBytes;
    this.maxItems = maxItems;
    this.values = [];
    this.bytes = 0;
    this.closed = false;
    this.error = undefined;
    this.wake = undefined;
  }
  push(value) {
    if (this.closed) throw terminalError('TRANSPORT_CLOSED', 'The terminal attachment closed.');
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (this.values.length >= this.maxItems || this.bytes + bytes > this.maxBytes) {
      throw terminalError('RATE_LIMITED', 'The terminal attachment buffer is full.');
    }
    this.values.push({ value, bytes });
    this.bytes += bytes;
    this.wake?.();
  }
  close(error) {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      const entry = this.values.shift();
      if (entry) {
        this.bytes -= entry.bytes;
        yield entry.value;
      } else if (this.closed) {
        break;
      } else {
        await new Promise(resolve => { this.wake = resolve; });
        this.wake = undefined;
      }
    }
    if (this.error) throw this.error;
  }
}

// Bridge native duplex terminal/attach over Remote's public carrier endpoints
// (terminal/follow + terminal/write + terminal/resize). Preserves Host-enforced
// attachment ownership, ordered input acknowledgement, and no-replay semantics
// without importing private Remote dist modules or touching global Host state.
export async function openRemoteTerminal(target, payload, signal, uplink) {
  if (typeof target?.open !== 'function' || typeof target?.dispatch !== 'function') {
    throw terminalError('TERMINAL_UNAVAILABLE', 'Remote terminal carrier unavailable.');
  }
  const args = parseAttachPayload(payload);
  const attachmentId = randomUUID();
  const control = new AbortController();
  const lifetime = AbortSignal.any([signal, control.signal]);
  const output = new OutputQueue();
  let writable = false;
  const iterator = uplink ? uplink[Symbol.asyncIterator]() : undefined;
  const onAbort = () => {
    output.close();
    void iterator?.return?.().catch(() => {});
  };
  lifetime.addEventListener('abort', onAbort, { once: true });
  lifetime.throwIfAborted();
  let source;
  try {
    source = await target.open('terminal/follow', { args: { ...args, attachmentId } }, lifetime);
  } catch (error) {
    control.abort(error);
    lifetime.removeEventListener('abort', onAbort);
    throw error;
  }
  const ready = Promise.withResolvers();
  const wakeReady = () => ready.resolve();
  lifetime.addEventListener('abort', wakeReady, { once: true });
  if (lifetime.aborted) wakeReady();

  void (async () => {
    try {
      for await (const value of source) {
        if (lifetime.aborted) break;
        if (isRecord(value) && (value.type === 'snapshot' || value.type === 'state') && isRecord(value.info)) {
          writable = value.info.controllerId === attachmentId;
          output.push({ ...value, writable });
          if (value.type === 'snapshot') ready.resolve();
        } else {
          output.push(value);
        }
      }
    } catch (error) {
      output.close(error);
    } finally {
      control.abort();
    }
  })();

  void (async () => {
    let sequence = 0;
    try {
      await ready.promise;
      if (!iterator) return;
      while (!lifetime.aborted) {
        const next = await iterator.next();
        if (next.done || lifetime.aborted) break;
        const value = parseTerminalInput(next.value);
        if (value.sequence !== ++sequence) throw terminalError('INVALID_MESSAGE', 'Terminal input sequence is invalid.');
        if (!writable) {
          output.push({ type: 'ack', sequence, refusal: 'read-only' });
          continue;
        }
        const result = await target.dispatch(`terminal/${value.type}`, {
          args: {
            ...args,
            attachmentId,
            ...(value.type === 'write' ? { data: value.data } : { cols: value.cols, rows: value.rows }),
          },
        }, lifetime);
        if (!result?.ok) {
          throw Object.assign(new Error(result?.error?.message || 'Terminal input failed.'), result?.error || { code: 'TERMINAL_UNAVAILABLE' });
        }
        if (!lifetime.aborted) output.push({ type: 'ack', sequence });
      }
    } catch (error) {
      output.close(error);
      control.abort(error);
    }
  })();

  return (async function* () {
    try {
      yield* output;
    } finally {
      control.abort();
      lifetime.removeEventListener('abort', onAbort);
      lifetime.removeEventListener('abort', wakeReady);
    }
  })();
}

export function normalizeTerminalResult(endpoint, result) {
  if (endpoint !== 'terminal/environment' || !result?.ok || !isRecord(result.value) || result.value.maxBufferedBytes !== undefined) {
    return result;
  }
  return { ...result, value: { ...result.value, maxBufferedBytes: DEFAULT_MAX_BUFFERED_BYTES } };
}

export async function openHostStream(target, endpoint, payload, signal, uplink, options = {}) {
  if (endpoint === 'terminal/attach') {
    if (typeof options.terminalAdapter === 'function') {
      const attach = await options.terminalAdapter();
      signal.throwIfAborted();
      return attach(target, payload, signal, remoteInput(uplink));
    }
    if (typeof target?.openRemoteTerminal === 'function') {
      return target.openRemoteTerminal(payload, signal, remoteInput(uplink));
    }
    return openRemoteTerminal(target, payload, signal, uplink);
  }
  if (endpoint === 'terminal/watch') {
    if (typeof target?.open === 'function') {
      try {
        return await target.open('terminal/watch', payload, signal);
      } catch (error) {
        if (signal.aborted || !UNSUPPORTED_WATCH_CODES.has(error?.code)) throw error;
      }
    }
    return watchTerminals(target, payload, signal, options.terminalWatchIntervalMs);
  }
  return target.open(endpoint, payload, signal);
}

// Older Remote adapters predate the native `typed` annotation. Strip it when
// delegating to an injected adapter; preserve every executable field.
async function* remoteInput(source) {
  if (!source) return;
  for await (const value of source) {
    if (value?.type === 'write' && Object.hasOwn(value, 'typed')) {
      if (typeof value.typed !== 'boolean') throw new Error('INVALID_TERMINAL_INPUT');
      const { typed, ...input } = value; yield input;
    } else yield value;
  }
}

// Fallback for Hosts whose Remote predates native terminal/watch. Poll only
// while a roster is watched; an error ends this stream and never changes Host.
export async function* watchTerminals(target, payload, signal, interval = 1500) {
  let previous;
  while (!signal.aborted) {
    const result = await target.dispatch('terminal/list', payload, signal);
    signal.throwIfAborted();
    if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    const key = JSON.stringify(result.value);
    if (key !== previous) { previous = key; yield result.value; }
    try { await delay(interval, undefined, { signal }); } catch (error) { if (!signal.aborted) throw error; }
  }
}
