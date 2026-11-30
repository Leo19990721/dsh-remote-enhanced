import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { REMOTE_UPLOAD_MAX_BYTES, withRemoteUpload } from './federated-uploads.js';
import { hostConnectionError } from './federated-connection.js';

// DSH's composer emits @path or @"path with spaces" as a text block. Do not
// infer a local cwd for relative paths: those already name the target workspace.
const MENTION = /(^|\s)@(?:"([^"\r\n]+)"|([^\s"]+))/gu;
const windows = process.platform === 'win32';
const paths = windows ? win32 : posix;
const MAX_MENTION_FILES = 4; // ds-harness-remote's per-prompt absolute local file limit.
const noFollow = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const missing = error => ['ENOENT', 'ENOTDIR'].includes(error?.code);

function localDiskPath(path) {
  // UNC/device namespaces and drive-relative paths are not local disk paths.
  return !/[\x00-\x1f\x7f]/u.test(path) && (windows ? /^[a-z]:[/\\][^:]*$/iu.test(path) : posix.isAbsolute(path));
}
function samePath(value, path) {
  if (typeof value !== 'string') return false;
  if (windows) return win32.normalize(value).replace(/\\+$/u, '') === win32.normalize(path).replace(/\\+$/u, '');
  return value.replace(/\/+$/u, '') === path.replace(/\/+$/u, '');
}
function uploadError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

async function remoteHasPath(channel, sessionId, path, folder, signal) {
  const found = await remoteCall('fileReferences/list', { agentId: sessionId, query: path });
  if (found.ok && Array.isArray(found.value) && found.value.some(candidate => candidate?.kind === (folder ? 'directory' : 'file') && samePath(candidate.path, path))) return true;
  // The default completer is workspace-scoped and can miss absolute paths
  // (or omit a match when the list is capped). Ask the same Session's exact
  // metadata endpoint before ever reading local bytes.
  const endpoint = folder ? 'workspaceFiles/list' : 'workspaceFiles/stat';
  const stat = await remoteCall(endpoint, { workspaceFileScopeId: sessionId, path });
  // The request already designated the absolute path; a successful stat can
  // return its canonical spelling (e.g. a workspace reached through a junction).
  if (stat.ok) return folder ? Array.isArray(stat.value?.entries) : typeof stat.value?.absolutePath === 'string';
  const { code, details } = stat.error || {};
  // A Session without a reported workspace root cannot use Remote's scoped
  // metadata probe. fileReferences above is still authoritative when it hits.
  if (['gateway/method-unavailable', 'gateway/not-found', 'METHOD_NOT_ALLOWED', 'WORKSPACE_UNAVAILABLE', 'UPLOAD_WORKSPACE_UNAVAILABLE', 'workspace-file/not-found', 'workspace-file/outside-workspace', 'workspace-file/not-directory', 'workspace-file/not-file'].includes(code) || code === 'WORKSPACE_PATH_DENIED' && ['not-found', 'outside-root', 'not-regular-file'].includes(details?.reason)) return false;
  const guided = hostConnectionError(stat.error, channel.hostId, channel.name);
  if (guided !== stat.error) throw guided;
  throw uploadError('session-hosts/mention-check-failed', `无法确认对方电脑上的「${paths.basename(path)}」，请检查远端会话后重试。`, stat.error);

  async function remoteCall(endpoint, args) {
    let result;
    try { result = await channel.call(endpoint, { args }, signal); }
    catch (error) { result = { ok: false, error }; }
    signal.throwIfAborted();
    return result;
  }
}

function unchanged(before, after) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}
async function readBounded(path, before, signal) {
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const check = async () => {
      signal.throwIfAborted();
      if (!unchanged(before, await handle.stat({ bigint: true }))) throw uploadError('session-hosts/mention-changed', `「${paths.basename(path)}」在读取时发生变化，请重新选择文件。`);
    };
    await check();
    const data = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw uploadError('session-hosts/mention-changed', `「${paths.basename(path)}」在读取时发生变化，请重新选择文件。`);
      offset += bytesRead;
    }
    await check();
    return data;
  } finally { await handle.close(); }
}

export async function uploadLocalMentions(gateway, channel, payload, signal) {
  const request = payload.args?.request;
  if (typeof request?.sessionId !== 'string' || !Array.isArray(request.content)) return payload;
  const content = [], receipts = new Map();
  let count = 0, byteCount = 0, changed = false;
  for (const block of request.content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') { content.push(block); continue; }
    let cursor = 0;
    for (const match of block.text.matchAll(MENTION)) {
      const path = match[2] ?? match[3];
      if (!localDiskPath(path)) continue;
      signal.throwIfAborted();
      if (!receipts.has(path)) receipts.set(path, await stage(path));
      const receiptId = receipts.get(path);
      if (!receiptId) continue;
      const start = match.index + match[1].length;
      if (start > cursor) content.push({ ...block, text: block.text.slice(cursor, start) });
      content.push({ type: 'file', receiptId });
      cursor = match.index + match[0].length;
      changed = true;
    }
    if (cursor === 0) content.push(block);
    else if (cursor < block.text.length) content.push({ ...block, text: block.text.slice(cursor) });
  }
  return changed ? { ...payload, args: { ...payload.args, request: { ...request, content } } } : payload;

  async function stage(path) {
    const name = paths.basename(path);
    const folderHint = (windows ? /[/\\]$/u : /\/$/u).test(path);
    if (await remoteHasPath(channel, request.sessionId, path, folderHint, signal)) return;
    let info;
    try { info = await lstat(path, { bigint: true }); }
    catch (error) {
      signal.throwIfAborted();
      if (missing(error)) return; // May be a remote-only or manually typed path.
      throw uploadError('session-hosts/mention-unreadable', `无法读取本机文件「${name}」，请检查文件和读取权限。`, error);
    }
    if (info.isDirectory()) {
      if (!folderHint && await remoteHasPath(channel, request.sessionId, path, true, signal)) return;
      throw uploadError('session-hosts/mention-directory', `「${name}」是本机目录，不能直接传到对方电脑。请压缩后发送，或使用对方电脑上的目录。`);
    }
    if (!info.isFile() || info.isSymbolicLink()) throw uploadError('session-hosts/mention-not-file', `「${name}」不是可上传的普通文件，请选择文件本身，不要选择符号链接。`);
    if (++count > MAX_MENTION_FILES) throw uploadError('session-hosts/mention-limit', `Remote 每条消息最多自动上传 ${MAX_MENTION_FILES} 个本机路径文件，请分开发送。`);
    byteCount += Number(info.size);
    if (byteCount > REMOTE_UPLOAD_MAX_BYTES) throw uploadError('session-hosts/mention-too-large', `加入「${name}」后，本机路径文件合计超过 Remote 每条消息 ${REMOTE_UPLOAD_MAX_BYTES / 1024 ** 2} MiB 的传输上限，请分开发送或缩小文件。`);
    return withRemoteUpload(gateway, channel.hostId, signal, async () => {
      let data;
      try { data = await readBounded(path, info, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (error.code === 'session-hosts/mention-changed') throw error;
        throw uploadError('session-hosts/mention-unreadable', `无法读取本机文件「${name}」，请检查文件和读取权限。`, error);
      }
      signal.throwIfAborted();
      let result;
      try { result = await channel.call('fileUploads/upload', { args: { agentId: request.sessionId, request: { data: data.toString('base64'), name } } }, signal); }
      catch (error) { result = { ok: false, error }; }
      signal.throwIfAborted();
      if (!result.ok) {
        const error = hostConnectionError(result.error, channel.hostId, channel.name);
        if (error !== result.error) throw error;
        throw uploadError('session-hosts/mention-upload-failed', `对方电脑未确认「${name}」的上传，消息尚未发送。请检查会话、连接或远端存储后重试。`, result.error);
      }
      if (typeof result.value?.receiptId !== 'string' || !result.value.receiptId) throw uploadError('session-hosts/mention-invalid-receipt', `对方电脑未返回「${name}」的上传回执，消息尚未发送。`);
      return result.value.receiptId;
    });
  }
}
