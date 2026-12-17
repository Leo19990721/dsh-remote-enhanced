import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { registerSessionMux } from '../federated-mux.js';
import { SessionStreams } from '../client-streams.js';

test('mux diagnoses clean close and missing pong, retaining only the last twenty closes', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const stop = new AbortController(), disposers = [], muxDiagnostics = { pingTimeouts: 0, closes: [] };
  const peer = { principal: { kind: 'owner' }, signal: stop.signal };
  let route;
  const ctx = { connection: { admit: () => ({ peer }) }, webServer: { registerUpgrade(value) { route = value; } }, effect(factory) { disposers.push(...factory()); } };
  registerSessionMux(ctx, { WebSocketServer, muxDiagnostics }, () => ({ stop: new AbortController() }), stop.signal);
  const server = createServer(); server.on('upgrade', route.handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    for (let index = 0; index < 21; index++) {
      const socket = new WebSocket('ws://127.0.0.1:' + server.address().port + '/', { autoPong: false });
      await once(socket, 'open'); const closed = once(socket, 'close');
      if (index === 20) {
        t.mock.timers.tick(15000); assert.equal(muxDiagnostics.pingTimeouts, 0);
        t.mock.timers.tick(15000);
      } else socket.close(1000, index === 19 ? 'View closed' : 'private-text-' + index);
      await closed;
    }
  } finally {
    stop.abort(); for (const dispose of disposers.reverse()) await dispose?.();
    await new Promise(resolve => server.close(resolve));
  }
  assert.equal(muxDiagnostics.pingTimeouts, 1);
  assert.equal(muxDiagnostics.closes.length, 20);
  assert.equal(muxDiagnostics.closes[0].reason, 'other');
  assert.doesNotMatch(JSON.stringify(muxDiagnostics), /private-text/);
  assert.deepEqual(muxDiagnostics.closes.slice(-2).map(({ code, reason, wasClean }) => [code, reason, wasClean]), [[1000, 'View closed', true], [1006, '', false]]);
});

test('WebServer-admitted mux peers are never reauthenticated or swapped for an owner', () => {
  const stop = new AbortController(), seen = [];
  const owner = { principal: { kind: 'owner' }, signal: stop.signal };
  const member = { ...owner, principal: { kind: 'member' } };
  let route;
  const ctx = { connection: { admit() { assert.fail('must not replay admission'); } }, webServer: { registerUpgrade(value) { route = value; } }, effect(factory) { [...factory()]; } };
  class Upgrade { handleUpgrade() { assert.fail('no test socket should be accepted'); } }
  registerSessionMux(ctx, { WebSocketServer: Upgrade }, (_, peer) => { seen.push(peer); throw new Error('missing view'); }, stop.signal);
  assert.equal(route.auth, 'required');
  const socket = { end(response) { assert.match(response, /403 Forbidden/); } };
  route.handler({ url: '/dsh-session-hosts/mux?viewId=v' }, socket, undefined, member);
  route.handler({ url: '/dsh-session-hosts/mux?viewId=v' }, socket, undefined, owner);
  stop.abort();
  route.handler({ url: '/dsh-session-hosts/mux?viewId=v' }, socket, undefined, owner);
  assert.deepEqual(seen, [owner]);
});

test('many native logical streams share one socket and cancel independently', { timeout: 5000 }, async () => {
  const disposers = [], calls = [], finished = [], stop = new AbortController();
  const peer = { principal: { kind: 'owner' }, signal: stop.signal };
  let route;
  const view = { peer, stop: new AbortController(), gateway: { open(endpoint, payload, signal) { return (async function* () {
    calls.push([endpoint, payload]);
    try { yield { sessionId: payload.args.sessionId }; if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); }
    finally { finished.push(payload.args.sessionId); }
  })(); } } };
  const ctx = { connection: { admit: () => ({ peer }) }, webServer: { registerUpgrade(value) { route = value; return () => {}; } }, effect(factory) { for (const dispose of factory()) disposers.push(dispose); } };
  registerSessionMux(ctx, { WebSocketServer, descriptor: () => ({}) }, (id, value) => { if (id !== 'v' || peer !== value) throw new Error('VIEW_UNAVAILABLE'); return view; }, stop.signal);
  const server = createServer(); server.on('upgrade', (req, socket, head) => route.handler(req, socket, head));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let sockets = 0;
  const streams = new SessionStreams(path => { sockets++; return new WebSocket('ws://127.0.0.1:' + server.address().port + path); }, 'v');
  const controllers = Array.from({ length: 10 }, () => new AbortController());
  const iterators = controllers.map((control, index) => streams.open('session/follow', { args: { sessionId: 's' + index } }, control.signal)[Symbol.asyncIterator]());
  try {
    const values = await Promise.all(iterators.map(iterator => iterator.next()));
    assert.equal(sockets, 1); assert.equal(calls.length, 10);
    assert.deepEqual(values.map(next => next.value.sessionId), Array.from({ length: 10 }, (_, index) => 's' + index));
    const pending = iterators[0].next(); controllers[0].abort(new Error('only s0'));
    await assert.rejects(pending, /only s0/);
    assert.equal(streams.socket.readyState, 1);
    assert.equal(streams.streams.size, 9);
  } finally {
    for (const controller of controllers) controller.abort();
    streams.dispose(); stop.abort();
    await Promise.allSettled(iterators.map(iterator => iterator.return()));
    for (const dispose of disposers.reverse()) await dispose();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
  assert.equal(finished.length, 10);
});
