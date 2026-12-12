import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { connectionIssue } from './federated-connection.js';
import { remoteClient } from './remote-adapter.js';

const ENHANCED_PACKAGE = '@local/dsh-remote-enhanced';
const REMOTE_PACKAGE = 'ds-harness-remote';
async function installedVersion(profileDir, name) {
  if (!profileDir) return;
  try {
    // The selected profile's top-level package link is read afresh, not the
    // running module's directory or Node's cached resolution/JSON exports.
    const manifest = JSON.parse(await readFile(join(profileDir, 'node_modules', name, 'package.json'), 'utf8'));
    if (manifest.name === name) return manifest.version;
  } catch { /* Missing or unreadable package metadata is unknown. */ }
}
const enhancedVersion = value => typeof value === 'string' && value.length <= 80 && semver.valid(value) ? value : null;
const row = (id, state, facts = {}) => ({ id, state, ...facts });
// Versions are diagnostic metadata. The required carrier interfaces determine compatibility.
function versionMetadata(id, value) {
  const present = typeof value === 'string' && value.trim().length > 0;
  const safe = present && value.length <= 80 && (id === 'dshVersion' ? semver.valid(value) : /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(value));
  return row(id, (id === 'dshVersion' ? safe : present) ? 'pass' : 'unknown', safe ? { actual: value } : {});
}
const stateOf = checks => checks.some(check => check.state === 'fail') ? 'fail' : checks.some(check => check.state !== 'pass') ? 'warn' : 'pass';

export async function installationHealth(ctx, running) {
  const profile = ctx.get('profileContext'), checks = [];
  let dshVersion;
  if (profile?.installAnchor) {
    try {
      const require = createRequire(profile.installAnchor);
      const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
      dshVersion = boot.getDshRuntimeVersion();
    } catch { /* The missing version is reported as unknown. */ }
  }
  checks.push(versionMetadata('dshVersion', dshVersion));
  const [remoteVersion, installed] = await Promise.all([installedVersion(profile?.dir, REMOTE_PACKAGE), installedVersion(profile?.dir, ENHANCED_PACKAGE)]);
  checks.push(versionMetadata('remoteVersion', remoteVersion));
  const runtime = remoteClient(ctx);
  checks.push(row('carrier', ['withToolRemote', 'remoteTypertGateway'].every(key => typeof runtime?.[key] === 'function') && typeof runtime?.gatewaySwitch?.local === 'function' ? 'pass' : 'fail'));
  const runtimeVersion = enhancedVersion(running), installedVersionValue = enhancedVersion(installed);
  const versionStatus = !runtimeVersion || !installedVersionValue ? 'unknown' : runtimeVersion === installedVersionValue ? 'match' : 'mismatch';
  checks.push(row('enhancedVersion', versionStatus === 'match' ? 'pass' : versionStatus === 'mismatch' ? 'warn' : 'unknown'));
  return { version: runtimeVersion, runtimeVersion, installedVersion: installedVersionValue, versionStatus, state: stateOf(checks), checks };
}
export async function assertInstallation(ctx, running) {
  const health = await installationHealth(ctx, running);
  if (health.state === 'fail') throw Object.assign(new Error('Remote Enhanced 需要原版 Remote 提供的原生 Harness 连接接口。请在插件管理器检查原版 Remote 是否已启用后重试。'), { code: 'session-hosts/incompatible', details: { checks: health.checks } });
  return health;
}
function childScope(value, hostId) {
  if (!value) return undefined;
  if (typeof value !== 'string' || value.length > 1024) throw new Error('INVALID_SESSION_SCOPE');
  if (!value.startsWith('dsh-peer:')) return value;
  let parts;
  try { parts = JSON.parse(value.slice(9)); } catch { throw new Error('INVALID_SESSION_SCOPE'); }
  if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== hostId || parts[1] !== 'session' || typeof parts[2] !== 'string' || !parts[2]) throw new Error('INVALID_SESSION_SCOPE');
  return parts[2];
}
// Directory-only by default. A requested Host is probed once, through the same
// encrypted pool used by its Sessions. No Session is created or turn started.
export async function selfCheck(ctx, federation, args, signal, running) {
  signal.throwIfAborted();
  const local = await installationHealth(ctx, running);
  const hostId = args.hostId;
  if (hostId !== undefined && (typeof hostId !== 'string' || !hostId || hostId.length > 256)) throw new Error('HOST_REQUIRED');
  const sessionId = childScope(args.sessionId, hostId);
  if (sessionId && (!hostId || hostId === 'local')) throw new Error('REMOTE_HOST_REQUIRED');
  const runtime = remoteClient(ctx);
  if (typeof runtime?.devices !== 'function') return { local, state: 'fail', discovery: { state: 'fail', ...connectionIssue({ code: 'REMOTE_DISCOVERY_FAILED' }) }, hosts: [] };
  let devices;
  try { devices = await runtime.devices(AbortSignal.any([signal, AbortSignal.timeout(8000)])); }
  catch (error) { signal.throwIfAborted(); return { local, state: 'fail', discovery: { state: 'fail', ...connectionIssue(error) }, hosts: [] }; }
  signal.throwIfAborted();
  const hosts = [];
  const targets = hostId && hostId !== 'local' ? devices.filter(device => device.deviceId === hostId) : hostId === 'local' ? [] : devices;
  if (hostId && hostId !== 'local' && !targets.length) return { local, state: 'fail', discovery: { state: 'pass' }, hosts: [{ hostId, checks: [row('connection', 'fail', { issue: connectionIssue({ code: 'AUTHORIZATION_REQUIRED' }) })] }] };
  for (const device of targets) {
    const checks = [versionMetadata('dshVersion', device.harnessVersion), versionMetadata('remoteVersion', device.clientVersion)];
    const host = { hostId: device.deviceId, name: String(device.name || device.deviceId).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120), online: device.online === true, checks };
    hosts.push(host);
    if (!hostId) { checks.push(row('connection', 'unknown')); continue; }
    if (!host.online) { checks.push(row('connection', 'fail', { issue: connectionIssue({ code: 'HOST_OFFLINE' }) })); continue; }
    const deadline = AbortSignal.timeout(10000);
    const active = AbortSignal.any([signal, deadline]);
    let channel;
    try {
      channel = await federation.channels.retain(device.deviceId, active);
      const features = await channel.query(async (remote, current) => {
        const description = await remote.client.rpc('harness.transport.describe', {}, current);
        current.throwIfAborted();
        if (!Array.isArray(description?.capabilities) || description.capabilities.some(item => typeof item !== 'string')) throw new Error('INVALID_CAPABILITIES');
        return { remoteGateway: description.capabilities.includes('harness.remote.v3') || description.capabilities.includes('harness.remote.v1'), terminal: description.capabilities.includes('harness.terminal.v1') };
      }, active);
      checks.push(row('connection', 'pass'), row('carrier', features.remoteGateway ? 'pass' : 'fail'), row('terminal', features.terminal ? 'pass' : 'warn'));
      if (sessionId) {
        try {
          const commands = await channel.call('commands/list', { args: { agentId: sessionId } }, active);
          checks.push(row('childStop', commands.ok && Array.isArray(commands.value) ? commands.value.some(command => command.name === 'remote-stop-child') ? 'pass' : 'warn' : 'unknown'));
        } catch (error) { signal.throwIfAborted(); checks.push(row('childStop', 'unknown', { issue: connectionIssue(error) })); }
      } else checks.push(row('childStop', 'unknown'));
    } catch (error) {
      signal.throwIfAborted(); checks.push(row('connection', 'fail', { issue: connectionIssue(deadline.aborted ? deadline.reason : error) }));
    } finally { await channel?.release(); }
  }
  return { local, state: stateOf([...local.checks, ...hosts.flatMap(host => host.checks)]), discovery: { state: 'pass' }, hosts };
}
