import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { marked } from 'marked';

const runFile = promisify(execFile);
const win = process.platform === 'win32';
const unsafeComponent = /[<>:"|?*\u0000-\u001f\u007f]|[. ]$/;
const deviceName = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i;
const unsafePolicy = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox";
const pdfPolicy = "default-src 'none'; object-src 'self'; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'";
const inlineTypes = new Map(Object.entries({
  '.pdf':'application/pdf', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg',
  '.gif':'image/gif', '.webp':'image/webp', '.avif':'image/avif', '.bmp':'image/bmp',
  ...Object.fromEntries(['.txt','.md','.log','.json','.csv','.yaml','.yml','.tsv'].map(ext=>[ext,'text/plain; charset=utf-8'])),
}));

class FileRequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function invalidPath() { return new FileRequestError(400, '此链接不是支持的本地普通文件路径。'); }
function regularOnly() { return new FileRequestError(403, '只能打开本地磁盘上的普通文件。'); }

function checkPath(value) {
  const normalized = value.replaceAll('\\','/');
  const drive = /^[a-z]:\//i.test(normalized);
  if (normalized.startsWith('//') || (win && normalized.startsWith('/') && !drive)) throw invalidPath();
  for (const part of (drive ? normalized.slice(3) : normalized).split('/')) {
    if (!part || part === '.' || part === '..') continue;
    if (unsafeComponent.test(part) || deviceName.test(part)) throw invalidPath();
  }
  if (!win && drive) throw invalidPath();
  return normalized;
}

function targetPath(href, getWorkspace) {
  const raw = href.split('#', 1)[0];
  if (!raw || /[\u0000-\u001f]/.test(raw)) throw invalidPath();
  const fileUrl = /^file:/i.test(raw);
  if (fileUrl && !/^file:\/\/\/(?![\\/])/i.test(raw)) throw invalidPath();
  let value;
  try {
    value = decodeURIComponent((fileUrl ? raw.slice(7) : raw).replace(/%(?![a-f\d]{2})/gi,'%25'));
  } catch { throw invalidPath(); }
  if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
  const local = checkPath(value);
  if (!local || /(?:\/|(?:^|\/)\.{1,2})$/.test(local)) throw invalidPath();
  if (path.isAbsolute(local)) return path.normalize(local);
  const workspace = checkPath(getWorkspace());
  if (fileUrl || !path.isAbsolute(workspace)) throw invalidPath();
  return path.resolve(workspace, local);
}

async function openRegularFile(target) {
  const root = path.parse(target).root;
  if (win) {
    // A drive letter can denote a network share. Ask Windows for its local volume
    // GUID before touching its contents. Only the drive root goes to the OS tool.
    const exe = path.join(process.env.SystemRoot, 'System32', 'mountvol.exe');
    const volume = await runFile(exe, [root, '/L'], { windowsHide:true, timeout:3000 }).catch(()=>null);
    if (!/^\\\\\?\\Volume\{[\da-f-]{36}\}\\$/i.test(volume?.stdout.trim() || '')) throw regularOnly();
  }
  let current = root;
  const parts = target.slice(root.length).split(path.sep);
  let checked;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    checked = await lstat(current, {bigint:true});
    if (index === parts.length - 1 ? !checked.isFile() : !checked.isDirectory()) throw regularOnly();
  }
  if (path.relative(target, await realpath(target))) throw regularOnly();
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const info = await handle.stat({bigint:true});
    if (!info.isFile() || checked.ino !== info.ino || checked.dev !== info.dev) throw regularOnly();
    return {handle, size:info.size};
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function attachmentName(target) {
  const name = path.basename(target).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'_');
  const ascii = name.replace(/[^a-zA-Z0-9._ -]/g,'_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  return 'filename="'+ascii+'"; filename*=UTF-8\'\''+encoded;
}

function linkedTarget(params, store, workspace) {
  const [id, message, href] = ['id','message','href'].map(key=>{
    const values = params.getAll(key);
    if (values.length !== 1 || !values[0]) throw new FileRequestError(400, '打开文件所需的对话、消息或链接参数有误。');
    return values[0];
  });
  const row = store.db.prepare('SELECT data FROM messages WHERE threadId=? AND id=?').get(id, message);
  const item = row && JSON.parse(row.data);
  let found = false;
  if ((item?.type === 'text' || item?.type === 'thought') && typeof item.text === 'string') {
    const tokens = marked.lexer(item.text, {gfm:true, breaks:true});
    marked.walkTokens(tokens, token=>{ if (token.type === 'link' && token.href === href) found = true; });
  }
  if (!found) throw new FileRequestError(404, '该对话的指定回复中没有这个文件链接。');
  return targetPath(href, ()=>workspace(store.thread(id)));
}

export async function serveMessageFile(req, res, params, store, workspace) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',unsafePolicy);
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  let handle;
  try {
    const h = req.headers;
    if (h['sec-fetch-mode'] !== 'navigate' || h['sec-fetch-dest'] !== 'document' ||
        h['sec-fetch-user'] !== '?1' || !['same-origin','none'].includes(h['sec-fetch-site'])) {
      throw new FileRequestError(403, '请在工作台回复中点击链接，在浏览器标签页打开文件。');
    }
    const target = linkedTarget(params, store, workspace);
    const opened = await openRegularFile(target);
    handle = opened.handle;
    const type = inlineTypes.get(path.extname(target).toLowerCase());
    if (type === 'application/pdf') res.setHeader('Content-Security-Policy',pdfPolicy);
    res.writeHead(200, {
      'Content-Type':type || 'application/octet-stream',
      'Content-Disposition':(type ? 'inline' : 'attachment')+'; '+attachmentName(target),
      'Content-Length':String(opened.size),
    });
    await pipeline(handle.createReadStream(), res);
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    const status = error.status || ({ENOENT:404, ENOTDIR:404, EACCES:403, EPERM:403, ELOOP:403}[error.code]) || 500;
    const message = error instanceof FileRequestError ? error.message : ({
      404:'文件已移动或不存在。', 403:'无法读取这个本地文件。', 500:'读取文件时出错，请重新打开链接。',
    }[status]);
    res.writeHead(status, {'Content-Type':'text/plain; charset=utf-8'});
    res.end(message);
  } finally {
    await handle?.close();
  }
}
