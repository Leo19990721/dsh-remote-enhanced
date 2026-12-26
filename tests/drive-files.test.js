import test from 'node:test';
import assert from 'node:assert/strict';
import { FederatedGateway } from '../federated-gateway.js';
import { remoteFileArgs } from '../federated-files.js';
import { checkSessionResources } from '../federated-resource-check.js';

const signal = new AbortController().signal, owner = { principal: { kind: 'owner' }, signal };
const path = 'D:/项目/结果 #1%20.png', native = 'D:\\项目\\结果 #1%20.png';
const input = { hostId: 'peer', sessionId: 's', path };
function setup(call) {
  return { descriptor: () => ({ parameters: [{ wire: 'workspaceFileScopeId', source: 'lookup', lookup: 'workspaceFileScope' }], result: {} }),
    local: () => ({ call }), channels: { retain: async host => { assert.equal(host, 'peer'); return { call }; } } };
}

test('file cards, page reads, Office conversion and downloads share the Windows spelling only on remote reads', async () => {
  const calls = [];
  const gateway = new FederatedGateway({ ...setup(async (ep, { args }) => {
    calls.push([ep, args.workspaceFileScopeId, args.path]);
    return { ok: true, value: { absolutePath: args.path, bytes: 1, data: Uint8Array.of(1), version: '1', offset: 0, eof: true } };
  }), officeKit: { async convert({ source }, active) { return { pdf: (await source.read(active, 20)).bytes }; } } });
  const id = gateway.identities.encode('peer', 'session', 's');
  const args = Object.freeze({ path, workspaceFileScopeId: id });
  for (const ep of ['workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes']) {
    await gateway.call(ep, { args }, signal, owner);
    assert.deepEqual(calls.at(-1), [ep, 's', native]);
  }
  await gateway.call('officeKit/render', { args: { ...args, path: 'D:/项目/a.docx' } }, signal, owner);
  assert.deepEqual(calls.slice(-2), ['workspaceFiles/stat', 'workspaceFiles/readBytes'].map(ep => [ep, 's', 'D:\\项目\\a.docx']));
  await gateway.call('workspaceFiles/stat', { args: { ...args, workspaceFileScopeId: 'local-s' } }, signal, owner);
  assert.deepEqual(calls.at(-1), ['workspaceFiles/stat', 'local-s', path]);
  assert.equal(args.path, path);
});

test('keep scope, raw relative references, traversal, device paths and directory policy intact', () => {
  const args = { path: '../a.png', options: { baseFile: 'E:/report/doc.html', range: { offset: 3, length: 8 } } };
  assert.deepEqual(remoteFileArgs('workspaceFiles/readBytes', args), { ...args, options: { ...args.options, baseFile: 'E:\\report\\doc.html' } });
  for (const value of ['x.png', 'C:relative', 'C://host/share', 'C:/x/../z', 'C:/a:b', '/tmp/a', '//server/share', '\\\\?\\C:\\a', 'file:///C:/a', native]) {
    const original = { path: value };
    assert.equal(remoteFileArgs('workspaceFiles/stat', original), original);
  }
  for (const ep of ['workspaceFiles/list', 'workspaceFiles/changes', 'workspaceFiles/search', 'session/prompt']) assert.equal(remoteFileArgs(ep, input), input);
});

test('directory policy throw does not mask a separately authorized file stat; denied bytes never fall back', async () => {
  const calls = [], denied = Object.assign(new Error('do not expose'), { code: 'WORKSPACE_PATH_DENIED' });
  const options = setup(async (ep, { args }) => {
    calls.push(ep); if (ep === 'workspaceFiles/list') throw denied;
    assert.equal(args.path, native); assert.equal(args.workspaceFileScopeId, 's');
    if (ep === 'workspaceFiles/readBytes') throw denied;
    return { ok: true, value: { version: 'v', bytes: 3 } };
  });
  assert.deepEqual((await checkSessionResources(options, input, signal, owner)).file, { ok: true, kind: 'file', bytes: 3 });
  assert.deepEqual((await checkSessionResources(options, { ...input, checkImage: true }, signal, owner)).image, { ok: false, code: denied.code });
  assert.deepEqual(calls, ['workspaceFiles/list', 'workspaceFiles/stat', 'workspaceFiles/stat', 'workspaceFiles/readBytes']);
});

test('explicit inline check reads authenticated bytes through EOF and reports counts only', async () => {
  const image = { ...input, checkImage: true };
  const options = setup(async (ep, { args }) => {
    assert.equal(args.path, native);
    return { ok: true, value: { version: 'v', bytes: 3, ...(ep === 'workspaceFiles/readBytes' && { offset: 0, eof: true, data: Uint8Array.of(1, 2, 3) }) } };
  });
  assert.deepEqual(await checkSessionResources(options, image, signal, owner), { hostId: 'peer', sessionId: 's', image: { ok: true, complete: true, bytes: 3 } });
  await assert.rejects(checkSessionResources(options, image, signal, { principal: { kind: 'guest' } }), /OWNER_REQUIRED/);
  await assert.rejects(checkSessionResources(options, { ...image, hostId: 'local' }, signal, owner), /remote image/);
});
