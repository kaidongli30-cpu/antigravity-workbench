import childProcess, { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveTool } from './executables.mjs';
import * as repo from './repo.mjs';

const exec = promisify(execFile);
const gitExe = resolveTool('git');
const windows = process.platform === 'win32';
const pathKey = p => windows ? path.normalize(p).toLowerCase() : path.normalize(p);
const samePath = (a, b) => pathKey(a) === pathKey(b);
const fileCap = 2 * 1024 * 1024;
const lineCap = 1600;
const absent = e => e.code === 'ENOENT';

function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error('分页参数或行号超出范围');
  return value;
}
function page(items, b) {
  const offset = integer(b.offset ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = integer(b.limit ?? 50, 1, 100);
  return { items:items.slice(offset, offset + limit), next:offset + limit < items.length ? offset + limit : null };
}

// Run only local Git plumbing/porcelain. No hooks, external diff, pager, prompt or lazy network fetch.
async function git(root, args, { accept = [], input, config = [], capped = false } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, { LC_ALL:'C', GIT_TERMINAL_PROMPT:'0', GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:'',
    GIT_OPTIONAL_LOCKS:'0', GIT_LFS_SKIP_SMUDGE:'1' });
  const flags = ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', ...config];
  try {
    const task = exec(gitExe, [...flags, ...args], { cwd:root, env, windowsHide:true, timeout:45000,
      maxBuffer:capped ? 256 * 1024 : 12 * 1024 * 1024, encoding:'buffer' });
    task.child.stdin.on('error', () => {});
    task.child.stdin.end(input);
    const {stdout} = await task;
    return { text:stdout.toString(), code:0, truncated:false };
  } catch (e) {
    if (accept.includes(e.code)) return { text:e.stdout.toString(), code:e.code };
    if (capped && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && e.message.startsWith('stdout')) {
      return { text:new TextDecoder().decode(e.stdout, {stream:true}), truncated:true };
    }
    throw Error(e.stderr?.toString().trim() || e.message);
  }
}

// Attribute filters can launch programs during status or checkout. Refuse a checkout that
// would need one, so a disabled driver cannot silently replace a user's file with raw blob bytes.
async function checkoutOptions(root, target, newTree = false) {
  const {text} = await git(root, ['config', '--null', '--name-only', '--get-regexp',
    '^filter\\..*\\.(clean|smudge|process|required)$'], {accept:[1]});
  const config = [], drivers = new Set();
  for (const name of new Set(text.split('\0').filter(Boolean))) {
    config.push('-c', name + (name.endsWith('.required') ? '=false' : '='));
    drivers.add(name.slice('filter.'.length,name.lastIndexOf('.')));
  }
  if (drivers.size && target) {
    const current = await git(root,['rev-parse','--verify','-q','HEAD'],{accept:[1]});
    const args = newTree || current.code ? ['ls-tree','-rz','--name-only',target] :
      ['diff','--name-only','-z','--no-ext-diff','--no-textconv','--no-renames','--diff-filter=ACMT',current.text.trimEnd(),target,'--'];
    const names = (await git(root,args,{config})).text;
    if (names) {
      const attrs = (await git(root,['check-attr','--source='+target,'--stdin','-z','filter'],{input:names,config})).text.split('\0');
      for (let i = 2; i < attrs.length; i += 3) {
        if (drivers.has(attrs[i])) throw Error('文件 ' + attrs[i-2] + ' 需要外部 Git 过滤器 ' + attrs[i] + '。请在本地 Git 客户端完成此次检出。');
      }
    }
  }
  return {config};
}

async function branchName(root, name) {
  if (typeof name !== 'string' || !name || name.length > 200 || /[\x00-\x20\x7f]/u.test(name)) throw Error('请输入有效的本地分支名');
  const ref = await git(root, ['check-ref-format', '--branch', name], {accept:[128, 1]});
  if (ref.code || ref.text.trimEnd() !== name) throw Error('请输入有效的本地分支名');
  return name;
}
async function switchBranch(root, b) {
  const name = await branchName(root, b.branch);
  const create = b.operation === 'createBranch';
  if (!create && (await git(root, ['show-ref','--verify','--quiet','refs/heads/' + name], {accept:[1]})).code) {
    throw Error('只能切换到清单中的本地分支');
  }
  const options = await checkoutOptions(root,create ? null : 'refs/heads/' + name);
  const status = await git(root, ['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'], options);
  if (status.text) throw Error('工作区有未提交或未跟踪的改动。请先处理，或从当前提交另建工作树。');
  await git(root, ['switch','--no-guess','--no-overwrite-ignore','--no-recurse-submodules',
    ...(create ? ['-c',name] : ['--',name])], options);
  return {branch:name};
}

async function worktrees(root) {
  const {text} = await git(root, ['worktree','list','--porcelain','-z']);
  return text.split('\0\0').filter(Boolean).map(record => {
    const fields = new Map(record.split('\0').map(line => {
      const at = line.indexOf(' ');
      return at < 0 ? [line,''] : [line.slice(0,at), line.slice(at + 1)];
    }));
    const location = path.normalize(fields.get('worktree'));
    return {path:location, current:samePath(location,root), branch:fields.get('branch')?.replace(/^refs\/heads\//,'') || null,
      oid:fields.get('HEAD') || null, locked:fields.has('locked'), prunable:fields.has('prunable'), bare:fields.has('bare')};
  });
}
async function listedWorktree(root, location) {
  if (typeof location !== 'string') throw Error('请选择清单中的工作树');
  const item = (await worktrees(root)).find(w => samePath(w.path,location) && !w.bare && !w.prunable);
  if (!item) throw Error('请选择清单中的可用工作树');
  const target = await repo.open(item.path);
  if (!target.isRepo || !samePath(target.root, item.path)) throw Error('工作树目录已变化');
  const common = async dir => (await git(dir,['rev-parse','--path-format=absolute','--git-common-dir'])).text.trimEnd();
  if (!samePath(await common(root), await common(target.root))) throw Error('工作树已经属于另一个仓库');
  return target.root;
}
async function createWorktree(root, branch) {
  const name = await branchName(root, branch);
  const ref = await git(root, ['rev-parse','--verify','-q','HEAD^{commit}'],{accept:[1]});
  if (ref.code) throw Error('当前仓库还没有提交，请先创建一次提交再建立独立工作树');
  const head = ref.text.trimEnd();
  const options = await checkoutOptions(root,head,true);
  const target = await fs.mkdtemp(path.join(path.dirname(root), path.basename(root) + '-wt-'));
  try {
    await git(root, ['worktree','add','-b',name,'--',target,head], options);
  } catch (e) {
    // Remove only our empty reservation. Git owns any partially created worktree.
    await fs.rmdir(target).catch(err => { if (!absent(err) && err.code !== 'ENOTEMPTY') throw err; });
    throw e;
  }
  return target;
}
async function history(root, b) {
  const offset = integer(b.offset ?? 0, 0, 0x7fffffff);
  const limit = integer(b.limit ?? 30, 1, 100);
  const head = await git(root, ['rev-parse','--verify','-q','HEAD^{commit}'], {accept:[1]});
  if (head.code) return {items:[],next:null};
  const {text} = await git(root, ['log','--no-notes','--no-show-signature','--format=%H%x00%an%x00%aI%x00%s','-z',
    '--skip=' + offset,'-n',String(limit + 1),head.text.trimEnd(),'--']);
  const fields = text.split('\0'), items = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    items.push({oid:fields[i], author:fields[i+1], date:fields[i+2], subject:fields[i+3]});
  }
  return {items:items.slice(0,limit),next:items.length > limit ? offset + limit : null};
}
async function commitDiff(root, oid) {
  if (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ||
      (await git(root,['cat-file','-t',oid])).text.trimEnd() !== 'commit') throw Error('请选择一个完整的提交编号');
  const {text,truncated} = await git(root, ['show','--format=','--patch','--diff-merges=first-parent','--root',
    '--no-color','--no-ext-diff','--no-textconv','--no-renames','--submodule=short','--no-notes','--no-show-signature',oid,'--'], {capped:true});
  return {patch:text,truncated};
}

async function hasGitDir(dir) {
  try { await fs.lstat(path.join(dir,'.git')); return true; }
  catch (e) { if (absent(e)) return false; throw e; }
}

// repo.open validates reserved names, aliases and links. Reject traversal before path.join normalizes it.
async function projectEntry(root, relative, directory = false) {
  if (directory && relative === '') return root;
  if (typeof relative !== 'string' || path.isAbsolute(relative)) throw Error('需要项目内的相对路径');
  const parts = relative.split(/[\\/]/);
  if (parts.some(p => !p || p === '.' || p === '..' || p.includes(':'))) throw Error('无效的相对路径');
  const file = path.join(root,...parts);
  const item = await repo.open(file);
  if ((item.file === null) !== directory || (item.isRepo && !samePath(item.root,root))) throw Error('路径类型错误或跨入了其他仓库');
  let parent = root;
  for (const part of parts.slice(0, directory ? parts.length : -1)) {
    parent = path.join(parent,part);
    if (await hasGitDir(parent)) throw Error('路径跨入了其他仓库');
  }
  return file;
}
const stamp = s => [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs,s.nlink].join(':');
async function regularFile(file) {
  const stat = await fs.lstat(file,{bigint:true});
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || !samePath(await fs.realpath(file),file)) {
    throw Error('只支持项目内没有链接的普通文件');
  }
  return stat;
}
async function readText(file) {
  const stat = await regularFile(file);
  const size = Number(stat.size), handle = await fs.open(file,'r');
  try {
    if (stamp(await handle.stat({bigint:true})) !== stamp(stat)) throw Error('打开期间文件已变化');
    const buffer = Buffer.alloc(Math.min(size,fileCap));
    let at = 0;
    while (at < buffer.length) {
      const {bytesRead} = await handle.read(buffer,at,buffer.length-at,at);
      if (!bytesRead) throw Error('读取期间文件已变短');
      at += bytesRead;
    }
    if (stamp(await handle.stat({bigint:true})) !== stamp(stat) ||
        stamp(await regularFile(file)) !== stamp(stat)) throw Error('读取期间文件已变化');
    const truncated = size > at;
    const encoding = buffer[0] === 255 && buffer[1] === 254 ? 'utf-16le' :
      buffer[0] === 254 && buffer[1] === 255 ? 'utf-16be' : 'utf-8';
    let text;
    try { text = new TextDecoder(encoding,{fatal:true}).decode(buffer,{stream:truncated}); }
    catch { return {binary:true,size}; }
    if (/[\x00-\x08\x0e-\x1a\x1c-\x1f]/u.test(text)) return {binary:true,size};
    return {text,size,binary:false,truncated};
  } finally { await handle.close(); }
}
function* lines(text) {
  const breaks = /\r\n|[\r\n]/g;
  let start = 0, match;
  while ((match = breaks.exec(text))) {
    yield text.slice(start,match.index);
    start = breaks.lastIndex;
  }
  if (start < text.length) yield text.slice(start);
}
const excerpt = (line, start = 0) => (start ? '…' : '') + line.slice(start,start + lineCap) + (line.length > start + lineCap ? '…' : '');
async function preview(root,b) {
  const start = integer(b.line ?? 1, 1, 0x7fffffff), limit = integer(b.limit ?? 60,1,100);
  const {text,...info} = await readText(await projectEntry(root,b.path));
  const items = [];
  let n = 0;
  if (!info.binary) for (const line of lines(text)) {
    if (++n < start) continue;
    if (items.length === limit) return {...info,items,next:n};
    items.push({line:n,text:excerpt(line)});
  }
  return {...info,items,next:null};
}

async function searchableEntries(root, dir, isRepo) {
  const entries = (await repo.browse(root,dir)).filter(e => e.type === 'file' ||
    (e.type === 'directory' && e.name !== 'node_modules' && e.name !== '.venv'));
  if (!isRepo || !entries.length) return entries;
  const {text} = await git(root,['check-ignore','-z','--stdin'],{input:entries.map(e => e.path).join('\0') + '\0',accept:[1]});
  const ignored = new Set(text.split('\0'));
  return entries.filter(e => !ignored.has(e.path));
}
// Cursor indices describe a depth-first walk. Resume inside a matching file without rescanning earlier folders.
async function search(root,isRepo,b) {
  const query = b.query;
  if (typeof query !== 'string' || !query.trim() || query.length > 250 || /[\r\n\0]/.test(query)) throw Error('请输入 1 至 250 字的单行搜索文字');
  if (!['name','content'].includes(b.mode)) throw Error('请选择文件名或代码搜索');
  const limit = integer(b.limit ?? 30,1,100);
  const cursor = b.cursor?.indices ?? [0];
  if (!Array.isArray(cursor) || !cursor.length || cursor.length > 64) throw Error('无效的搜索页码');
  const indices = cursor.map(n => integer(n,0,0x7fffffff));
  let resumeLine = integer(b.cursor?.line ?? 1,1,0x7fffffff);
  const needle = query.toLowerCase(), stack = [], items = [];
  let dir = '', scanned = 0, bytes = 0, skipped = 0, clipped = 0;
  const result = next => ({items,next,skipped,clipped});
  const nextPage = () => result({indices:stack.map(f => f.index),line:resumeLine});
  for (let depth = 0; depth < indices.length; depth++) {
    const entries = await searchableEntries(root,dir,isRepo);
    const index = indices[depth];
    stack.push({entries,index});
    if (depth + 1 < indices.length) {
      const e = entries[index];
      if (e?.type !== 'directory' || await hasGitDir(path.join(root,e.path))) throw Error('目录已变化，请重新搜索');
      dir = e.path;
    }
  }
  while (stack.length) {
    const frame = stack.at(-1), e = frame.entries[frame.index];
    if (!e) { stack.pop(); if (stack.length) stack.at(-1).index++; continue; }
    if (items.length >= limit || scanned >= 400 || bytes >= 8 * 1024 * 1024) return nextPage();
    scanned++;
    try {
      const file = path.join(root,e.path);
      if (e.type === 'directory') {
        if (stack.length < 64 && !await hasGitDir(file)) {
          stack.push({entries:await searchableEntries(root,e.path,isRepo),index:0});
          continue;
        }
        skipped++;
      } else if (b.mode === 'name') {
        if (e.path.toLowerCase().includes(needle)) items.push({path:e.path});
      } else {
        const data = await readText(file);
        bytes += Math.min(data.size,fileCap);
        if (data.truncated) clipped++;
        if (!data.binary) {
          let line = 0;
          for (const value of lines(data.text)) {
            if (++line < resumeLine) continue;
            const at = value.toLowerCase().indexOf(needle);
            if (at < 0) continue;
            if (items.length === limit) { resumeLine = line; return nextPage(); }
            items.push({path:e.path,line,text:excerpt(value,Math.max(0,at - 80))});
          }
        }
      }
    } catch { skipped++; } // Includes vanished files, hard links and inaccessible directories.
    frame.index++;
    resumeLine = 1;
  }
  return result(null);
}

const editorSpecs = [
  ['vscode','VS Code','Microsoft VS Code','Code.exe'],
  ['insiders','VS Code Insiders','Microsoft VS Code Insiders','Code - Insiders.exe'],
  ['cursor','Cursor','Cursor','Cursor.exe'],
  ['antigravity','Antigravity','Antigravity','Antigravity.exe'],
];
async function editors() {
  if (!windows) return [];
  const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Programs'),
    process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  const binDirs = (process.env.PATH || '').split(path.delimiter).map(p => p.replace(/^"(.*)"$/,'$1'))
    .filter(p => path.isAbsolute(p) && path.basename(p).toLowerCase() === 'bin').map(p => path.dirname(p));
  const found = [];
  for (const [id,label,folder,exe] of editorSpecs) {
    const dirs = [...roots.map(p => path.join(p,folder)), ...binDirs.filter(p => path.basename(p).toLowerCase() === folder.toLowerCase())];
    for (const dir of dirs) {
      const file = path.join(dir,exe);
      if ((await fs.stat(file).catch(() => null))?.isFile()) { found.push({id,label,file}); break; }
    }
  }
  return found;
}
async function locate(root,b) {
  if (!windows) throw Error('文件定位仅适用于 Windows');
  const file = await projectEntry(root,b.path);
  await regularFile(file);
  const line = integer(b.line ?? 1,1,0x7fffffff);
  let exe, args;
  const explorer = b.target === 'explorer';
  if (explorer) {
    exe = path.join(process.env.SystemRoot,'explorer.exe');
    args = ['/select,"' + file + '"'];
  } else {
    const editor = (await editors()).find(e => e.id === b.target);
    if (!editor) throw Error('没有找到所选编辑器');
    exe = editor.file;
    args = ['--goto',file + ':' + line];
  }
  await new Promise((resolve,reject) => {
    const child = childProcess.spawn(exe,args,{cwd:path.dirname(exe), shell:false, detached:true, stdio:'ignore',
      windowsHide:true, windowsVerbatimArguments:explorer});
    child.once('error',reject);
    child.once('spawn',() => { child.unref(); resolve(); });
  });
  return {target:b.target};
}

export class ProjectTools {
  constructor(store,notify) { this.store = store; this.notify = notify; this.mutating = new Set(); }
  async handle(b) {
    const {repoId,operation} = b, registered = this.store.repo(repoId).path;
    const {root,isRepo,file} = await repo.open(registered);
    if (file || !samePath(root,registered)) throw Error('项目根目录已变化，请重新打开');
    switch (operation) {
      case 'files': {
        const dir = b.path ?? '';
        await projectEntry(root,dir,true);
        return page((await repo.browse(root,dir)).filter(e => e.type === 'file' || e.type === 'directory'),b);
      }
      case 'search': return search(root,isRepo,b);
      case 'preview': return preview(root,b);
      case 'editors': return {items:(await editors()).map(({id,label}) => ({id,label}))};
      case 'locate': return locate(root,b);
    }
    if (!isRepo) throw Error('此项目是普通文件夹，Git 操作需要打开仓库');
    switch (operation) {
      case 'branches': {
        const {text} = await git(root,['for-each-ref','--sort=refname','--format=%(HEAD)%00%(refname:lstrip=2)%00%(worktreepath)','refs/heads/']);
        const items = text.trimEnd().split(/\r?\n/).filter(Boolean).map(row => {
          const [head,name,worktree] = row.split('\0');
          return {name,current:head === '*',worktree:worktree || null};
        });
        return page(items,b);
      }
      case 'worktrees': return page(await worktrees(root),b);
      case 'history': return history(root,b);
      case 'commitDiff': return commitDiff(root,b.oid);
      case 'openWorktree': return this.register(await listedWorktree(root,b.path));
      case 'createWorktree': case 'createBranch': case 'switchBranch': {
        const key = pathKey(root);
        if (this.mutating.has(key)) throw Error('这个项目正在更改分支或工作树');
        this.mutating.add(key);
        try {
          if (operation === 'createWorktree') return this.register(await createWorktree(root,b.branch));
          const result = await switchBranch(root,b);
          this.notify({kind:'repo',repoId});
          return result;
        } finally { this.mutating.delete(key); }
      }
      default: throw Error('未知的项目操作');
    }
  }
  register(location) {
    let repoId;
    try { repoId = this.store.addRepo(location); }
    catch (e) { throw Error('工作树已存在于 ' + location + '，可从清单重新打开。' + e.message); }
    this.notify({kind:'state'});
    return {repoId,path:location};
  }
}
