import assert from 'node:assert/strict';
import childProcess, {execFile} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Store} from '../lib/store.mjs';
import {ProjectTools} from '../lib/project-tools.mjs';
import {resolveTool} from '../lib/executables.mjs';
import {projectCommands,commentProjectLine} from '../public/project-tools.js';

const exec = promisify(execFile), gitExe = resolveTool('git');
const sandbox = path.resolve(process.env.REPO_TEST_TMP ||
  (os.tmpdir()));
async function git(cwd,...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const {stdout} = await exec(gitExe,['-c','user.name=Fixture','-c','user.email=test@localhost',
    '-c','core.hooksPath=/dev/null','-c','core.autocrlf=false','-c','commit.gpgSign=false',...args],
    {cwd,windowsHide:true,env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:''}});
  return stdout.trimEnd();
}
async function fixture(t, repository = true) {
  await fs.mkdir(sandbox,{recursive:true});
  const base = await fs.mkdtemp(path.join(sandbox,'project-'));
  let store;
  t.after(async () => {
    store?.close();
    const dir = await fs.realpath(base);
    assert.equal(path.dirname(dir),await fs.realpath(sandbox));
    assert.ok(path.basename(dir).startsWith('project-'));
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const root = path.join(base,'中文 project');
  await fs.mkdir(root);
  store = new Store(path.join(base,'data'));
  const repoId = store.addRepo(root), notices = [];
  const service = new ProjectTools(store,e => notices.push(e));
  const call = (operation,params = {}) => service.handle({repoId,operation,...params});
  const write = (name,data) => fs.writeFile(path.join(root,name),data);
  if (repository) {
    await git(root,'init','-b','main');
    await git(root,'config','--local','core.autocrlf','false');
    await write('one.txt','first\n');
    await git(root,'add','one.txt');
    await git(root,'commit','-qm','initial');
  }
  return {root,base,store,repoId,call,write,notices};
}

test('worktree registration opens a separate project at committed HEAD and preserves the original draft and edits',async t => {
  const {root,store,repoId,call,write,notices} = await fixture(t);
  const original = store.newThread(repoId);
  await write('one.txt','original uncommitted\n');
  const result = await call('createWorktree',{branch:'topic/另一个对话'});
  assert.notEqual(result.repoId,repoId);
  assert.equal(path.dirname(result.path),path.dirname(root));
  assert.equal(store.repo(result.repoId).path,result.path);
  assert.equal(store.thread(original).repoId,repoId);
  assert.equal(await fs.readFile(path.join(result.path,'one.txt'),'utf8'),'first\n');
  assert.equal(await fs.readFile(path.join(root,'one.txt'),'utf8'),'original uncommitted\n');
  const list = (await call('worktrees')).items;
  assert.deepEqual(list.map(w => [w.branch,w.current]),[['main',true],['topic/另一个对话',false]]);
  assert.equal((await call('branches')).items.find(b => b.name === 'topic/另一个对话').worktree.replaceAll('\\','/'),result.path.replaceAll('\\','/'));
  assert.deepEqual(await call('openWorktree',{path:result.path}),result);
  await assert.rejects(call('openWorktree',{path:path.dirname(root)}));
  await assert.rejects(call('createWorktree',{branch:'main'}));
  assert.equal((await call('worktrees')).items.length,2);
  assert.ok(notices.some(n => n.kind === 'state'));
});

test('switch only clean local branches, protect ignored paths and refuse branches occupied by another worktree',async t => {
  const {root,call,write,notices} = await fixture(t);
  await write('.gitignore','local.log\n');
  await git(root,'add','.gitignore');
  await git(root,'commit','-qm','ignore log');
  assert.equal((await call('createBranch',{branch:'feature'})).branch,'feature');
  await write('local.log','tracked on feature');
  await git(root,'add','-f','local.log');
  await git(root,'commit','-qm','feature log');
  await call('switchBranch',{branch:'main'});
  await write('local.log','keep my ignored file');
  await assert.rejects(call('switchBranch',{branch:'feature'}));
  assert.equal(await fs.readFile(path.join(root,'local.log'),'utf8'),'keep my ignored file');
  await fs.unlink(path.join(root,'local.log'));
  await write('draft.txt','mine');
  await assert.rejects(call('createBranch',{branch:'from-dirty'}),/未提交/);
  await fs.unlink(path.join(root,'draft.txt'));
  await write('one.txt','modified');
  await assert.rejects(call('switchBranch',{branch:'feature'}),/未提交/);
  await git(root,'add','one.txt');
  await assert.rejects(call('switchBranch',{branch:'feature'}),/未提交/);
  await git(root,'restore','--source=HEAD','--staged','--worktree','one.txt');
  await call('createWorktree',{branch:'occupied'});
  await assert.rejects(call('switchBranch',{branch:'occupied'}));
  for (const name of ['--force','@{-1}','HEAD~1','bad..name','origin/nonexistent']) {
    await assert.rejects(call('switchBranch',{branch:name}));
  }
  assert.equal(await git(root,'branch','--show-current'),'main');
  assert.ok(notices.some(n => n.kind === 'repo'));
});

test('history pages, root and subsequent diffs, clipped large patches and empty histories',async t => {
  const {root,call,write} = await fixture(t);
  await write('one.txt','second\n');
  await git(root,'add','one.txt');
  await git(root,'commit','-qm','第二次提交');
  const first = await call('history',{limit:1});
  const second = await call('history',{limit:1,offset:first.next});
  assert.equal(first.items[0].subject,'第二次提交');
  assert.equal(second.next,null);
  assert.match((await call('commitDiff',{oid:first.items[0].oid})).patch,/-first\n\+second/);
  assert.match((await call('commitDiff',{oid:second.items[0].oid})).patch,/new file mode/);
  await assert.rejects(call('commitDiff',{oid:'HEAD:one.txt'}));
  await assert.rejects(call('commitDiff',{oid:await git(root,'rev-parse','HEAD:one.txt')}));
  await write('big.txt','abcdef\n'.repeat(75000));
  await git(root,'add','big.txt');
  await git(root,'commit','-qm','big');
  const big = await call('commitDiff',{oid:await git(root,'rev-parse','HEAD')});
  assert.equal(big.truncated,true);
  assert.ok(big.patch.startsWith('diff --git') && big.patch.length <= 256 * 1024);
  await git(root,'switch','--orphan','empty');
  assert.deepEqual(await call('history'),{items:[],next:null});
  await assert.rejects(call('createWorktree',{branch:'from-empty'}),/还没有提交/);
});

test('checkout bypasses local hooks and detects required external transformations before changing files or refs',async t => {
  const {root,base,call,write} = await fixture(t);
  await git(root,'switch','-c','assets');
  await write('.gitattributes','*.asset filter=fixture\n');
  await write('sample.asset','stored form\n');
  await git(root,'add','.gitattributes','sample.asset');
  await git(root,'commit','-qm','asset');
  await git(root,'switch','main');
  const hooks = path.join(base,'hooks');
  await fs.mkdir(hooks);
  await fs.writeFile(path.join(hooks,'post-checkout'),'#!/bin/sh\nexit 27\n',{mode:0o755});
  await git(root,'config','--local','core.hooksPath',hooks);
  await git(root,'config','--local','filter.fixture.smudge','false');
  await call('createBranch',{branch:'normal'});
  await assert.rejects(call('switchBranch',{branch:'assets'}),/sample.asset.*过滤器/);
  assert.equal(await git(root,'branch','--show-current'),'normal');
  await git(root,'-c','filter.fixture.smudge=','switch','assets');
  await assert.rejects(call('createWorktree',{branch:'would-need-filter'}),/sample.asset.*过滤器/);
  assert.deepEqual((await call('worktrees')).items.map(w => w.branch),['assets']);
  assert.ok(!(await call('branches')).items.some(b => b.name === 'would-need-filter'));
});

test('a zero-match scan page has a cursor that reaches later files',async t => {
  const {call,write} = await fixture(t,false);
  for (const name of ['a','b','c','d']) await write(name,'x'.repeat(2 * 1024 * 1024));
  await write('z','later match');
  const params = {mode:'content',query:'later'};
  const first = await call('search',params);
  assert.deepEqual(first.items,[]);
  assert.ok(first.next);
  const last = await call('search',{...params,cursor:first.next});
  assert.deepEqual(last.items,[{path:'z',line:1,text:'later match'}]);
  assert.equal(last.next,null);
});

for (const isRepo of [false,true]) test('browse, preview and resume literal multi-file search in ' + (isRepo ? 'Git' : 'plain folder'),async t => {
  const {root,call,write} = await fixture(t,isRepo);
  await fs.mkdir(path.join(root,'源码'));
  await write('源码/test.txt','One\r\nNeedle first\r\nneedle second\rlast');
  await write('a.txt','needle A\n');
  await write('bin.dat',Buffer.from([0x4e,0x65,0x65,0x64,0x6c,0x65,0]));
  await write('utf16.txt',Buffer.from('\ufeff中文\ntwo','utf16le'));
  await write('invalid.bin',Buffer.from([0xc3,0x28]));
  if (isRepo) { await write('.gitignore','ignored.txt\n'); await write('ignored.txt','needle'); }
  assert.equal((await call('files',{limit:1})).next,1);
  assert.equal((await call('files',{path:'源码'})).items[0].path,'源码/test.txt');
  assert.deepEqual((await call('preview',{path:'源码/test.txt',line:2,limit:1})).items,[{line:2,text:'Needle first'}]);
  assert.equal((await call('preview',{path:'源码/test.txt',line:2,limit:1})).next,3);
  assert.equal((await call('preview',{path:'bin.dat'})).binary,true);
  assert.equal((await call('preview',{path:'invalid.bin'})).binary,true);
  assert.equal((await call('preview',{path:'utf16.txt'})).items[0].text,'中文');
  let cursor = null;
  const found = [];
  do {
    const data = await call('search',{mode:'content',query:'NEEDLE',limit:1,cursor});
    found.push(...data.items.map(i => i.path + ':' + i.line));
    cursor = data.next;
    assert.ok(found.length <= 3);
  } while (cursor);
  assert.deepEqual(found.sort(),['a.txt:1','源码/test.txt:2','源码/test.txt:3']);
  assert.deepEqual((await call('search',{mode:'name',query:'源码/TEST'})).items,[{path:'源码/test.txt'}]);
  await write('big.txt','a'.repeat(2 * 1024 * 1024 + 50));
  const big = await call('preview',{path:'big.txt'});
  assert.equal(big.truncated,true);
  assert.ok(big.items[0].text.endsWith('…') && big.items[0].text.length < 1700);
  await assert.rejects(call('files',{limit:101}));
  await assert.rejects(call('preview',{path:'a.txt',line:0}));
  await assert.rejects(call('search',{mode:'content',query:' '}));
  if (!isRepo) await assert.rejects(call('branches'),/普通文件夹/);
});

test('reject traversal, Git internals, nested repositories, junctions and hard links for reads and launches',async t => {
  const {base,root,call} = await fixture(t,false);
  await git(root,'init','nested');
  await fs.writeFile(path.join(root,'nested','private.txt'),'nested secret');
  const outside = path.join(base,'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,'secret.txt'),'outside secret');
  await fs.symlink(outside,path.join(root,'alias'),process.platform === 'win32' ? 'junction' : 'dir');
  await fs.link(path.join(outside,'secret.txt'),path.join(root,'hard.txt'));
  for (const invalid of ['../outside/secret.txt','nested/.git/config','nested/private.txt','alias/secret.txt','hard.txt',
    path.join(outside,'secret.txt'),'name:stream','CON']) {
    await assert.rejects(call('preview',{path:invalid}));
    await assert.rejects(call('locate',{path:invalid,target:'explorer'}));
  }
  await assert.rejects(call('files',{path:'nested'}));
  await assert.rejects(call('files',{path:'alias'}));
  assert.deepEqual((await call('search',{mode:'content',query:'secret'})).items,[]);
});

test('Explorer and installed editors receive only the selected path as data',{skip:process.platform !== 'win32'},async t => {
  const {root,call,write} = await fixture(t,false);
  const name = 'do not run & (1), demo.cmd', file = path.join(root,name);
  await write(name,'@exit /b 9');
  const launches = [];
  t.mock.method(childProcess,'spawn',(exe,args,options) => {
    launches.push({exe,args,options});
    const child = Object.assign(new EventEmitter(),{unref() {}});
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  await call('locate',{path:name,target:'explorer'});
  const installed = (await call('editors')).items;
  for (const editor of installed) await call('locate',{path:name,line:3,target:editor.id});
  await assert.rejects(call('locate',{path:name,target:'cmd'}));
  assert.equal(launches.length,1 + installed.length);
  assert.equal(path.basename(launches[0].exe),'explorer.exe');
  assert.deepEqual(launches[0].args,['/select,"' + file + '"']);
  for (const {exe,args,options} of launches) {
    assert.notEqual(exe,file);
    assert.equal(options.shell,false);
    if (path.basename(exe) !== 'explorer.exe') assert.deepEqual(args,['--goto',file + ':3']);
  }
});

test('commands track the active project and comments insert exactly once into the owning draft',async t => {
  const fields = new Map();
  const node = tag => ({
    append() {}, focus() {}, setAttribute() {}, value:'', addEventListener(event,fn) { this[event] = fn; },
    ...(tag === 'form' ? {submit:null} : {}),
  });
  const original = globalThis.document;
  globalThis.document = {createTextNode:value => value,createElement:tag => {
    const element = node(tag); fields.set(tag,element); return element;
  }};
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document; });
  let repoId = null, threadId = 'first', active = false;
  const inserted = [];
  const ctx = {get:() => ({repoId,threadId}), insert:s => inserted.push(s), toast() {},
    dialog:() => { active = true; return {body:node(),current:() => active,close:() => { active = false; }}; }};
  const commands = projectCommands(ctx);
  assert.equal(commands.length,5);
  assert.ok(commands.every(c => !c.enabled()));
  repoId = 'project';
  assert.ok(commands.every(c => c.enabled()));
  commentProjectLine(ctx,'源码/a.js',8);
  fields.get('textarea').value = '检查这个分支';
  const form = fields.get('form'), submit = () => form.submit({preventDefault() {}});
  threadId = 'second'; await submit();
  assert.deepEqual(inserted,[]);
  threadId = 'first'; await submit(); await submit();
  assert.deepEqual(inserted,['源码/a.js:8 — 检查这个分支']);
});
