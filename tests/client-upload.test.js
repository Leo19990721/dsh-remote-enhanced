import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { installSessionCarrier, installSessionUploadCarrier } from '../client-carrier.js';
import { carrierRegistry } from './carrier-fixture.js';

const ok = value => ({ ok: true, value });
const expired = (code = 'session-hosts/view-expired') => ({ ok: false, error: { code, message: 'VIEW_UNAVAILABLE', details: {} } });
const success = () => Response.json(ok({ receiptId: 'receipt' }));
const path = (id = 'dsh-peer:["remote","session","native"]') => 'api/session/uploadFileBinary?' + new URLSearchParams({ sessionId: id, name: '中文 空格.txt' });
const req = (body, id) => ({ path: path(id), body, headers: { 'content-type': 'application/octet-stream' } });

function fixture(baseHost = 'local') {
  let generation = 0, current = 'view-1';
  const calls = [];
  const ctx = { typert: carrierRegistry(), connection: { isLoopback: true, reconnect() {}, rpc: { async call(_channel, action, payload) {
    calls.push([action, payload]);
    if (action === 'attach') return ok({ viewId: 'view-' + ++generation, baseHost });
    if (action === 'ping') return payload.viewId === current ? ok() : expired();
    return ok();
  } } } };
  return { ctx, calls, expire: () => { current = 'view-' + (generation + 1); } };
}

test('concurrent Blob/File and replayable bytes renew once, retry only the stale attempts, and keep the Session ID', async () => {
  const { ctx, calls, expire } = fixture('remote');
  const attempts = [], progress = [], barrier = Promise.withResolvers();
  let stale = 0;
  const bodies = [new File(['image'], '截图.png', { type: 'image/png' }), new Blob(['file']), new Uint8Array([1, 2, 3]), new ArrayBuffer(3), 'text'];
  const carrier = await installSessionCarrier(ctx, { fetch: async (url, init) => {
    const query = new URL(url, 'http://test/').searchParams;
    attempts.push([query.get('viewId'), query.get('sessionId'), init.body, query.get('mediaType')]);
    if (query.get('viewId') === 'view-1') {
      if (++stale === bodies.length) barrier.resolve();
      await barrier.promise;
      return Response.json(expired(init.body instanceof File ? 'legacy-view-error' : undefined));
    }
    return success();
  } });
  try {
    expire();
    const values = await Promise.all(bodies.map(body => carrier.postUpload({ ...req(body, 'ordinary-id'),
      ...(body instanceof File ? { path: path('ordinary-id') + '&mediaType=image%2Fpng' } : {}), onProgress: p => progress.push(p) })));
    assert.ok(values.every(result => JSON.parse(result.body).ok));
    assert.deepEqual(calls.filter(([action]) => action === 'attach').map(([, payload]) => payload), [{}, { baseHost: 'remote' }]);
    assert.deepEqual(attempts.map(([viewId, sessionId, body, mediaType]) => [viewId, sessionId, bodies.indexOf(body), mediaType]), ['view-1', 'view-2'].flatMap(view => bodies.map((body, index) => [view, 'ordinary-id', index, body instanceof File ? 'image/png' : null])));
    assert.deepEqual(progress, [{ loaded: 5, total: 5 }, { loaded: 4, total: 4 }]);
  } finally { await carrier.dispose(); }
});

test('a one-shot stream checks and renews before its first POST, without retrying consumed bytes', async () => {
  const { ctx, calls, expire } = fixture();
  const attempts = [];
  const carrier = await installSessionCarrier(ctx, { fetch: async (url, init) => {
    attempts.push([new URL(url, 'http://test/').searchParams.get('viewId'), init.duplex]);
    assert.equal(await new Response(init.body).text(), 'one shot');
    return success();
  } });
  try {
    expire();
    const stream = new Blob(['one shot']).stream();
    assert.equal(JSON.parse((await carrier.postUpload(req(stream))).body).ok, true);
    assert.deepEqual(calls.filter(([action]) => action === 'ping').map(([, input]) => input.viewId), ['view-1', 'view-2']);
    assert.deepEqual(attempts, [['view-2', 'half']]);
  } finally { await carrier.dispose(); }
});

test('non-view errors and lost upload responses never replay, and view errors retry at most once', async () => {
  const { ctx, calls } = fixture();
  let attempts = 0;
  const refusal = { ok: false, error: { code: 'session/attachment-invalid', message: 'wrong image', details: {} } };
  const carrier = await installSessionCarrier(ctx, { fetch: async () => {
    attempts++;
    if (attempts === 1) return Response.json(refusal);
    if (attempts === 2) throw new Error('response lost');
    return Response.json(expired());
  } });
  try {
    assert.deepEqual(JSON.parse((await carrier.postUpload(req('a'))).body), refusal);
    await assert.rejects(carrier.postUpload(req('b')), /response lost/);
    const result = JSON.parse((await carrier.postUpload(req('c'))).body);
    assert.equal(result.error.code, 'session-hosts/view-expired');
    assert.equal(attempts, 4);
    assert.equal(calls.filter(([action]) => action === 'attach').length, 2);
  } finally { await carrier.dispose(); }
});

test('restoring a previously captured post never stacks our wrapper or changes the original descriptor', async () => {
  const original = function (request) { return [this, request.path]; };
  const service = {};
  Object.defineProperty(service, 'post', { value: original, configurable: true, writable: true });
  const descriptor = Object.getOwnPropertyDescriptor(service, 'post');
  let handled = 0;
  const dispose = installSessionUploadCarrier(service, { postUpload: () => ++handled });
  const originalSnapshot = service.post;
  service.post = function (request) { return originalSnapshot.call(this, request); };
  assert.deepEqual(service.post({ path: 'other' }), [service, 'other']);
  const savedDispatcher = service.post;
  service.post = originalSnapshot;
  assert.equal(service.post(req('payload')), 1);
  dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(service, 'post'), descriptor);
  assert.deepEqual(savedDispatcher.call(service, req('payload')), [service, path()]);
  assert.equal(handled, 1, 'retained references no longer intercept after dispose');
});

test('generated client owns Session uploads after late post overwrites, delegates other paths and restores the latest carrier', async () => {
  const { ctx } = fixture();
  const seen = [], inherited = async function (request) { assert.equal(this, ctx.fileUpload); return { source: 'native', path: request.path }; };
  const late = async function (request) { assert.equal(this, ctx.fileUpload); return { source: 'official', path: request.path }; };
  ctx.fileUpload = Object.create({ post: inherited });
  ctx.sessions = { list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} } };
  ctx.modelDirectories = { directoryFor() {} };
  ctx.provide = () => {};
  ctx.remote = { $on() {} }; ctx.slots = { inject() {} };
  ctx.locale = { bind: () => key => key, register: () => () => {} };
  ctx.inject = () => {};
  const effects = []; ctx.effect = factory => { const dispose = factory(); if (typeof dispose === 'function') effects.push(dispose); };
  let factory;
  vm.runInNewContext(await readFile(new URL('../native-client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(row) { factory = row.factory; } } }, console, Blob, ReadableStream, AbortController, AbortSignal, TextDecoder,
    URL, URLSearchParams, setTimeout, clearTimeout, crypto, fetch: async (url, init) => {
      if (url.startsWith('dsh-session-hosts/stream')) return new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => controller.close(), { once: true }); } }));
      seen.push(new URL(url, 'http://test/').searchParams.get('sessionId'));
      return success();
    },
  });
  await factory(() => ({})).apply(ctx);
  try {
    const peerId = 'dsh-peer:["remote","session","native"]';
    ctx.fileUpload.post = late;
    const item = await ctx.fileUpload.post(req(new Blob(['data']), peerId));
    assert.equal(item.status, 200);
    assert.deepEqual(seen, [peerId]);
    assert.deepEqual(await ctx.fileUpload.post({ path: 'another/route' }), { source: 'official', path: 'another/route' });
  } finally { await Promise.all(effects.reverse().map(dispose => dispose())); }
  assert.equal(ctx.fileUpload.post, late);
  assert.equal(Object.getOwnPropertyDescriptor(ctx.fileUpload, 'post').get, undefined);
});
