import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, truncate } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { FederatedGateway } from '../federated-gateway.js';
import { REMOTE_UPLOAD_MAX_BYTES } from '../federated-uploads.js';

const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const ok = value => ({ ok: true, value });
const failure = (code, details = {}) => ({ ok: false, error: { code, message: 'synthetic failure', details } });
const descriptor = { parameters: [{ wire: 'request', codec: { jsonSchema: { properties: { sessionId: {} } } } }] };
const mention = path => `@"${path}"`;
async function fixture(t, { baseHost = 'local', remote = {} } = {}) {
  await mkdir(resolve('tmp'), { recursive: true });
  const dir = await mkdtemp(resolve('tmp/mention-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const channel = host => ({ async call(endpoint, payload, signal) {
    assert.equal(signal, peer.signal);
    calls.push([host, endpoint, payload.args]);
    if (remote[endpoint] && host !== 'local') return remote[endpoint](payload.args);
    if (endpoint === 'fileReferences/list') return ok([]);
    if (endpoint === 'workspaceFiles/stat' || endpoint === 'workspaceFiles/list') return failure('workspace-file/not-found');
    if (endpoint === 'fileUploads/upload') return ok({ receiptId: 'receipt:' + payload.args.request.name });
    return ok({ accepted: true });
  } });
  const gateway = new FederatedGateway({ descriptor: () => descriptor, baseHost, local: () => channel('local'), channels: { retain: async host => channel(host) } });
  const id = host => gateway.identities.encode(host, 'session', 'native');
  const dispatch = (endpoint, request) => gateway.call(endpoint, { args: { request } }, peer.signal, peer);
  const prompt = (content, host = 'remote') => dispatch('session/prompt', { sessionId: id(host), content, mode: 'queue', requestId: 'r' });
  return { dir, calls, id, dispatch, prompt };
}

test('remote queued prompt stages only selected local files, retaining remote, relative and missing references verbatim', async t => {
  let existing;
  const f = await fixture(t, { remote: { 'fileReferences/list': ({ query }) => ok(query === existing ? [{ kind: 'file', path: existing }] : [{ kind: 'file', path: '中文 空格.txt' }]) } });
  existing = join(f.dir, '远端同路径.txt');
  const local = join(f.dir, '中文 空格.txt'), other = join(f.dir, '说明.txt'), missing = join(f.dir, '远端引用.txt');
  await Promise.all([writeFile(local, '实际字节'), writeFile(other, 'two'), writeFile(existing, '不能发送这份')]);
  const prefix = `请读 ${mention(existing)} ${mention(missing)} @workspace.txt `;
  const content = [{ type: 'text', text: `${prefix}${mention(local)} ${mention(other)} 完毕` }, { type: 'file', receiptId: 'already-staged' }];
  assert.deepEqual(await f.prompt(content), ok({ accepted: true }));
  const uploads = f.calls.filter(([, endpoint]) => endpoint === 'fileUploads/upload');
  assert.deepEqual(uploads, [
    ['remote', 'fileUploads/upload', { agentId: 'native', request: { name: '中文 空格.txt', data: Buffer.from('实际字节').toString('base64') } }],
    ['remote', 'fileUploads/upload', { agentId: 'native', request: { name: '说明.txt', data: 'dHdv' } }],
  ]);
  assert.deepEqual(f.calls.at(-1), ['remote', 'session/prompt', { request: { sessionId: 'native', mode: 'queue', requestId: 'r', content: [
    { type: 'text', text: prefix }, { type: 'file', receiptId: 'receipt:中文 空格.txt' },
    { type: 'text', text: ' ' }, { type: 'file', receiptId: 'receipt:说明.txt' }, { type: 'text', text: ' 完毕' }, content[1],
  ] } }]);
  assert.equal(content[0].text, `${prefix}${mention(local)} ${mention(other)} 完毕`);
});

test('the base Remote may use an ordinary ID; a stat hit skips uploading, and the addressed local Session is untouched', async t => {
  let existing;
  const f = await fixture(t, { baseHost: 'global-remote', remote: {
    'fileReferences/list': () => ok([]),
    'workspaceFiles/stat': ({ path }) => path === existing ? ok({ absolutePath: existing, bytes: 1 }) : failure('workspace-file/not-found'),
  } });
  existing = join(f.dir, '同路径.txt');
  const local = join(f.dir, '本机.txt');
  await Promise.all([writeFile(existing, 'x'), writeFile(local, 'local')]);
  const content = [{ type: 'text', text: `${mention(existing)} ${mention(local)}` }];
  await f.prompt(content, 'global-remote');
  assert.deepEqual(f.calls.filter(([, e]) => e === 'fileUploads/upload').map(([host, , args]) => [host, args.agentId, args.request.name]), [['global-remote', 'native', '本机.txt']]);
  const count = f.calls.length;
  await f.prompt(content, 'local');
  assert.deepEqual(f.calls.slice(count), [['local', 'session/prompt', { request: { sessionId: 'native', content, mode: 'queue', requestId: 'r' } }]]);
});

test('edit only replaces queue text and slash command attachments already are receipts', async t => {
  const f = await fixture(t);
  const file = join(f.dir, 'local.txt'); await writeFile(file, 'not uploaded by editing');
  const content = [{ type: 'text', text: mention(file) }];
  const action = { kind: 'edit', content };
  await f.dispatch('session/updateQueue', { sessionId: f.id('remote'), itemId: 'item', action });
  await f.dispatch('commands/execute', { sessionId: f.id('remote'), line: '/test', submittedAttachments: [{ type: 'file', receiptId: 'existing' }] });
  assert.deepEqual(f.calls, [['remote', 'session/updateQueue', { request: { sessionId: 'native', itemId: 'item', action } }], ['remote', 'commands/execute', { request: { sessionId: 'native', line: '/test', submittedAttachments: [{ type: 'file', receiptId: 'existing' }] } }]]);
});

test('a local-only folder or an oversized local file reports an actionable error before any bytes or prompt are sent', async t => {
  const f = await fixture(t);
  const dir = join(f.dir, '本机目录'), huge = join(f.dir, '大文件.txt');
  await mkdir(dir); await writeFile(huge, ''); await truncate(huge, REMOTE_UPLOAD_MAX_BYTES + 1);
  await assert.rejects(f.prompt([{ type: 'text', text: mention(dir + '/') }]), /目录.*压缩/);
  await assert.rejects(f.prompt([{ type: 'text', text: mention(huge) }]), /大文件\.txt.*192 MiB/);
  assert.equal(f.calls.some(([, e]) => e === 'fileUploads/upload' || e === 'session/prompt'), false);
});

test('a missing remote receipt stops submission and does not claim that the message was sent', async t => {
  const f = await fixture(t, { remote: { 'fileUploads/upload': () => ok({ receiptId: '' }) } });
  const path = join(f.dir, 'file.txt'); await writeFile(path, 'data');
  await assert.rejects(f.prompt([{ type: 'text', text: mention(path) }]), /file\.txt.*回执/);
  assert.equal(f.calls.some(([, e]) => e === 'session/prompt'), false);
});
