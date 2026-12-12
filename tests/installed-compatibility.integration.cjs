// Opt-in: use the installed DSH evaluator and version, with a synthetic Remote
// manifest only. No DSH launch, real profile, remote connection or browser.
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const candidateDir = process.env.DSH_CANDIDATE_DIR || join(__dirname, '..');
const manifest = require(join(candidateDir, 'package.json'));
const loadCandidate = name => import(pathToFileURL(join(candidateDir, name)).href);

(async () => {
  assert.ok(process.env.DSH_INSTALL_DIR, 'DSH_INSTALL_DIR must point to the target CLI package');
  const installAnchor = join(process.env.DSH_INSTALL_DIR, 'package.json');
  const resolve = createRequire(installAnchor);
  const { version: installed } = resolve(installAnchor);
  const boot = await import(pathToFileURL(resolve.resolve('@deepseek-ai/dsh-app-boot')).href);
  assert.equal(boot.getDshRuntimeVersion(), installed);
  assert.equal(boot.evaluatePluginCompatibility(manifest), undefined, 'installed DSH must admit the bundle without an exemption');
  const comparisons = [
    installed, '0.2.2-rc.2', '0.2.2-rc.3', '0.2.3-alpha.1',
    '0.3.0-0', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0',
    '1.0.0-rc.1', '2.0.0',
  ];

  const dir = await mkdtemp(join(tmpdir(), 'dsh-unified-sessions-installed-check-'));
  try {
    const remote = join(dir, 'node_modules', 'ds-harness-remote');
    await mkdir(remote, { recursive: true });
    await writeFile(join(remote, 'package.json'), JSON.stringify({ name: 'ds-harness-remote', version: '0.6.10' }));
    const { assertInstallation, selfCheck } = await loadCandidate('federated-health.js');
    const { RUNTIME_VERSION } = await loadCandidate('native-host.js');
    const enhanced = join(dir, 'node_modules', '@local', 'dsh-remote-enhanced');
    await mkdir(enhanced, { recursive: true });
    await writeFile(join(enhanced, 'package.json'), JSON.stringify(manifest));
    let peerVersion = installed;
    const runtime = {
      gatewaySwitch: { local() {} }, withToolRemote() {}, remoteTypertGateway() {},
      devices: async () => [{ deviceId: 'fixture', online: true, clientVersion: '0.6.10', harnessVersion: peerVersion }],
    };
    const ctx = {
      get: name => name === 'profileContext' ? { dir, installAnchor } : name === 'dsHarnessRemoteClient' ? runtime : undefined,
      dsHarnessRemoteClient: runtime,
    };
    const health = await assertInstallation(ctx, RUNTIME_VERSION);
    assert.equal(health.versionStatus, 'match');
    assert.deepEqual(health.checks.find(row => row.id === 'dshVersion'), {
      id: 'dshVersion', state: 'pass', actual: installed,
    });
    assert.deepEqual(health.checks.find(row => row.id === 'remoteVersion'), {
      id: 'remoteVersion', state: 'pass', actual: '0.6.10',
    });
    for (const version of comparisons) {
      assert.equal(boot.evaluatePluginCompatibility(manifest, {}, version), undefined, version);
      peerVersion = version;
      const result = await selfCheck(ctx, {}, {}, new AbortController().signal, RUNTIME_VERSION);
      assert.deepEqual(result.local, health);
      assert.deepEqual(result.hosts[0].checks.find(row => row.id === 'remoteVersion'), {
        id: 'remoteVersion', state: 'pass', actual: '0.6.10',
      });
      assert.deepEqual(result.hosts[0].checks.find(row => row.id === 'dshVersion'), {
        id: 'dshVersion', state: 'pass', actual: version,
      });
    }
    console.log(`PASS installed DSH ${installed}: compatibility evaluator admits the bundle and self-check reports version metadata without a gate`);
    console.log(`Version samples: ${comparisons.join(', ')}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
