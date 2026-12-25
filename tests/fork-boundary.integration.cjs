// Installed DSH, synthetic in-memory Sessions; no profile or network access.
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const base = join(process.env.DSH_INSTALL_DIR, 'package.json');
  const r = createRequire(base), load = name => import(pathToFileURL(r.resolve('@deepseek-ai/' + name)).href);
  const { Context } = await load('cordis');
  const { Loader } = await load('cordis-plugin-loader');
  const { registerForkBoundary } = await import('../federated-task-result.js');
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(base).href;
  async function mount(plugin) {
    const fiber = ctx.plugin(plugin);
    await fiber.inertia;
    assert.equal(fiber.state, 2);
    return fiber;
  }
  try {
    await mount(Loader);
    for (const plugin of ['session-data-persisted', 'session-store', 'session-projection']) await mount((await load('dsh-' + plugin)).default);
    const make = async (id, rows) => {
      const seed = rows.map((e, seq) => ({ seq, time: 1, ...e }));
      const data = await ctx.sessionData.create(id, { isSeeded: true }, { seed, inheritedEventCount: seed.length });
      const s = ctx.sessions.prepare(data, { mode: 'create' });
      ctx.sessions.enter(s); ctx.sessions.announce(s);
      return s;
    };
    const splice = (removedCount, inserted) => ({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount, inserted } });
    const enqueue = splice(0, [{ id: 'pending' }]);
    const s = await make('child', [enqueue, splice(1, [])]);
    for (let i = 0; i < 64000; i++) s.append('session/end-seed', {});
    const plugin = await mount({ inject: ['sessionProjections', 'loader'], async apply(scope) {
      try { await registerForkBoundary(scope); } catch (error) { console.error(error); throw error; }
    } });
    const read = session => ctx.sessionProjections.getProjections(session).values.remoteEnhancedForkBoundary;
    assert.equal(read(s), 2);
    assert.equal(read(await make('queued', [enqueue])), -1);
    assert.equal(read(await make('missing', [splice(1, [])])), null);
    await plugin.dispose();
    assert.equal(read(s), undefined);
    console.log('PASS installed DSH projection registration, long live fork, empty vs pending queue, invalid splice, unload');
  } finally { await ctx.fiber.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
