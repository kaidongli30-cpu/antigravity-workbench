import {sampleModels} from '../fixtures/models.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliTools } from '../lib/cli-tools.mjs';
import { NativeTerminals } from '../lib/native.mjs';
import { cliCommands, terminalArguments } from '../public/cli-tools.js';

function fixture(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'workbench-cli-'));
  const row = { id: 'thread', repoId: 'project', sessionId: 'original' };
  const events = [];
  const store = {
    chatDir: cwd,
    repo(id) { assert.equal(id, 'project'); return { path: cwd }; },
    thread(id) { assert.equal(id, row.id); return row; },
  };
  const lease = { cwd, sessionId: row.sessionId, args: ['--sandbox', '--add-dir', cwd], mode: 'plan', model: 'gemini-3.8-flash-low' };
  let locked = false;
  const chats = {
    async takeNative() { if (locked) throw Error('忙碌'); locked = true; events.push('take'); return lease; },
    async releaseNative() { assert.equal(locked, true); await Promise.resolve(); locked = false; events.push('release'); },
  };
  const children = [];
  const native = new NativeTerminals(() => { throw Error('cwd 应由服务端提供'); }, (file, args, options) => {
    const child = { file, args, options, killed: 0, input: [],
      onData(fn) { this.output = fn; }, onExit(fn) { this.exit = fn; },
      kill() { this.killed++; }, write(s) { this.input.push(s); }, resize() {},
    };
    children.push(child);
    return child;
  });
  const cli = new CliTools(store, chats, native, n => events.push(n.kind), undefined, sampleModels);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { cli, store, chats, native, children, cwd, lease, row, events };
}
const request = { operation: 'nativeCreate', cols: 100, rows: 30, threadId: 'thread', repoId: 'project' };

// Resolving a program is independent of spawning it. Unit tests never launch agy.
const previous = process.env.AGY_BIN;
process.env.AGY_BIN = process.execPath;
test.after(() => {
  if (previous === undefined) delete process.env.AGY_BIN;
  else process.env.AGY_BIN = previous;
});

test('original conversation uses only the server lease and remains locked until PTY exit', async t => {
  const { cli, native, children, events, lease } = fixture(t);
  const r = await cli.handle({ ...request, repoId: undefined, cwd: 'bogus', sessionId: 'wrong', args: ['--remote-control'], model: 'wrong' });
  assert.equal(r.scope, 'conversation');
  const [child] = children;
  assert.equal(child.options.cwd, lease.cwd);
  assert.equal(child.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.ok(child.args.includes('--sandbox'));
  assert.equal(child.args.at(-1), lease.cwd);
  assert.equal(child.args[child.args.indexOf('--conversation') + 1], 'original');
  const settings = JSON.parse(child.args[child.args.indexOf('--settings') + 1]);
  assert.equal(settings.model, 'Gemini 3.8 Flash (Low)');
  assert.equal(settings.useG1Credits, false);
  assert.ok(!child.args.includes('--model'));
  assert.ok(!child.args.includes('--effort'));
  assert.ok(!child.args.includes('--remote-control'));
  assert.deepEqual(events, ['take']);
  native.close(r);
  native.close(r);
  assert.equal(child.killed, 1);
  await assert.rejects(cli.handle(request), /忙碌/);
  assert.deepEqual(events, ['take']);
  const done = native.dispose();
  await child.exit({ exitCode: 0 });
  await done;
  assert.deepEqual(events, ['take', 'release']);
});

test('failed creation releases acquired lock, busy take does not release another lease', async t => {
  const f = fixture(t);
  await assert.rejects(f.cli.handle({ ...request, cols: -10 }), /尺寸/);
  assert.deepEqual(f.events, ['take', 'release']);
  f.lease.model = 'pro';
  await assert.rejects(f.cli.handle(request), /不可用/);
  assert.deepEqual(f.events, ['take', 'release', 'take', 'release']);
  f.chats.takeNative = async () => { throw Error('正在回复'); };
  await assert.rejects(f.cli.handle(request), /正在回复/);
  assert.equal(f.events.length, 4);
});

test('a saved thread without a session hands off the newly allocated session in its own workspace', async t => {
  const f = fixture(t);
  f.row.sessionId = null;
  f.lease.sessionId = 'new-session';
  for (const repoId of [null, 'project']) {
    f.row.repoId = repoId;
    const r = await f.cli.handle({ ...request, repoId });
    const child = f.children.at(-1);
    assert.equal(r.scope, 'conversation');
    assert.equal(child.options.cwd, f.lease.cwd);
    assert.equal(child.args[child.args.indexOf('--conversation') + 1], 'new-session');
    await child.exit({ exitCode: 0 });
  }
  assert.deepEqual(f.events, ['take', 'release', 'take', 'release']);
});

test('an unseeded fork propagates the readiness error without launching a terminal or releasing another lock', async t => {
  const f = fixture(t);
  f.row.sessionId = null;
  const reason = Error('请先在分叉对话里发送一条消息，等回复结束后再接入原生终端，以便带上分叉前文');
  const take = t.mock.method(f.chats, 'takeNative', async () => { throw reason; });
  await assert.rejects(f.cli.handle(request), error => error === reason);
  assert.deepEqual(take.mock.calls.map(call => call.arguments), [[request.threadId]]);
  assert.equal(f.children.length, 0);
  assert.deepEqual(f.events, []);
});

test('a missing lease ID or replacement of a previously bound ID releases the lock before launch', async t => {
  const f = fixture(t);
  for (const [original, received] of [['original', 'replacement'], [null, '']]) {
    f.row.sessionId = original;
    f.lease.sessionId = received;
    await assert.rejects(f.cli.handle(request), /会话已改变/);
  }
  assert.deepEqual(f.events, ['take', 'release', 'take', 'release']);
  assert.equal(f.children.length, 0);
});

test('welcome pages start independent native sessions, PowerShell requires a project and receives no prompt', async t => {
  const f = fixture(t);
  f.row.sessionId = null;
  for (const repoId of [null, 'project']) {
    f.row.repoId = repoId;
    const r = await f.cli.handle({ ...request, threadId: null, repoId });
    const child = f.children.at(-1);
    assert.equal(r.scope, 'independent');
    assert.equal(child.options.cwd, repoId ? f.cwd : path.join(f.cwd, 'native'));
    assert.ok(!child.args.includes('--conversation'));
    await child.exit({ exitCode: 0 });
  }
  await assert.rejects(f.cli.handle({ ...request, repoId: null, kind: 'powershell' }), /项目/);
  await assert.rejects(f.cli.handle({ ...request, repoId: 'other-project' }), /所属项目/);
  if (process.platform === 'win32') {
    const shell = await f.cli.handle({ ...request, kind: 'powershell', args: ['-Command', 'bad'], command: 'bad' });
    const child = f.children.at(-1);
    assert.equal(shell.scope, 'project');
    assert.equal(path.basename(child.file), 'powershell.exe');
    assert.equal(child.options.env, process.env);
    assert.deepEqual(child.args, ['-NoLogo', '-NoProfile']);
    assert.deepEqual(child.input, []);
    await child.exit({ exitCode: 0 });
  }
  assert.deepEqual(f.events, []);
});

test('replayed model warnings remain terminal output and do not end the session', async t => {
  const f = fixture(t);
  const r = await f.cli.handle(request);
  const [child] = f.children;
  child.output('Warning: model gemini-3.8-flash-low is not ');
  child.output('recognized as a known model. Ignoring the flag.');
  assert.equal(child.killed, 0);
  assert.deepEqual(f.events, ['take']);
  f.native.close(r);
  await child.exit({ exitCode: 0 });
  const res = Object.assign(new EventEmitter(), {
    req: { headers: {} }, frames: [], writeHead() {}, write(s) { this.frames.push(s); return true; },
    end() { this.writableEnded = true; this.emit('close'); },
  });
  f.native.stream(r, res);
  assert.match(res.frames.join(''), /Ignoring the flag/);
  assert.doesNotMatch(res.frames.join(''), /"error":/);
  assert.deepEqual(f.events, ['take', 'release']);
});

test('live CLI inventory and verified idempotent toggles expose only display fields', async t => {
  const f = fixture(t);
  const calls = [];
  let active = false;
  f.cli.run = async (args, cwd) => {
    assert.equal(cwd, f.cwd);
    calls.push(args);
    switch (args.join(' ')) {
      case '--version': return '1.5.19\n';
      case 'agents': return 'reader\nwriter\n';
      case 'plugin list --json': return JSON.stringify([{ name: 'one', enabled: true, version: '2', path: 'private' }]);
      case 'mcp list': return 'NAME  TYPE   STATUS    COMMAND/URL\none   stdio  ' + (active ? 'enabled' : 'disabled') + '  private';
      case 'mcp enable one': active = true; return '';
      default: throw Error('unexpected arguments');
    }
  };
  const info = await f.cli.handle({ operation: 'inventory', repoId: 'project' });
  assert.equal(info.version, '1.5.19');
  assert.deepEqual(info.agents, [{ name: 'reader' }, { name: 'writer' }]);
  assert.deepEqual(info.plugins, [{ name: 'one', version: '2', enabled: true }]);
  assert.deepEqual(info.mcp, [{ name: 'one', type: 'stdio', enabled: false }]);
  assert.doesNotMatch(JSON.stringify(info), /private/);
  const change = { operation: 'toggle', repoId: 'project', section: 'mcp', name: 'one', enabled: true };
  await assert.rejects(f.cli.handle({ ...change, name: '--help' }));
  await assert.rejects(f.cli.handle({ ...change, section: 'remote-control' }));
  await assert.rejects(f.cli.handle({ ...change, name: 'two' }));
  await f.cli.handle(change);
  await f.cli.handle(change);
  assert.equal(calls.filter(args => args[1] === 'enable').length, 1);
  assert.deepEqual(f.events, ['state']);
});

test('partial inventory distinguishes failed lists from genuinely empty lists and hides command diagnostics', async t => {
  const { cli } = fixture(t);
  cli.run = async args => {
    if (args[0] === 'mcp') return 'No MCP servers configured.';
    if (args[0] === 'plugin') return '{malformed';
    if (args[0] === 'agents') throw Error('private diagnostic');
    return '1.5.19';
  };
  const info = await cli.handle({ operation: 'inventory' });
  assert.deepEqual(Object.keys(info.errors).sort(), ['agents', 'plugins']);
  assert.deepEqual(info.mcp, []);
  assert.doesNotMatch(JSON.stringify(info), /private/);
});

test('native commands go to the page dispatcher and only explicit terminal actions open a tab', t => {
  let context = { threadId: 't', thread: { sessionId: 'real', busy: true }, repoId: null };
  const urls = [];
  const saved = globalThis.window;
  globalThis.window = { open(url) { urls.push(new URL(url, 'http://localhost')); } };
  t.after(() => { if (saved === undefined) delete globalThis.window; else globalThis.window = saved; });
  const features = [];
  const cmds = cliCommands({ get: () => context, openFeature: name => features.push(name) });
  assert.equal(new Set(cmds.map(c => c.id)).size, cmds.length);
  assert.equal(cmds.find(c => c.id === 'cli-native').enabled(), false);
  assert.equal(cmds.find(c => c.id === 'cli-powershell').enabled(), false);
  context.thread = { sessionId: null, busy: true };
  assert.equal(cmds.find(c => c.id === 'cli-native').enabled(), false);
  context.thread.busy = false;
  assert.equal(cmds.find(c => c.id === 'cli-native').enabled(), true);
  context = { ...context, repoId: 'repo', thread: { sessionId: 'real' } };
  for (const name of 'btw context credits rewind fork tasks agents hooks skills plugin permissions voice schedule goal teamwork swarm config'.split(' ')) {
    const cmd = cmds.find(c => c.id === 'cli-slash-' + name);
    cmd.run();
    assert.equal(features.at(-1), name);
    assert.equal(urls.length, 0);
  }
  cmds.find(c => c.id === 'cli-powershell').run();
  assert.equal(urls.at(-1).searchParams.get('kind'), 'powershell');
  assert.equal(urls.at(-1).searchParams.has('threadId'), false);
});

test('terminal argument fragments decode once and contain no terminal control or newline', () => {
  const raw = '用户+示例 & 25%\r\n下一行\x1b[200~\x03\x04\x7f\u009b\u2028继续';
  assert.equal(terminalArguments('#args=' + encodeURIComponent(raw)), '用户+示例 & 25% 下一行[200~ 继续');
  assert.equal(terminalArguments('#args=%250D'), '%0D');
  assert.equal(terminalArguments('#other=unknown'), '');
});

test('native launch uses actual labels for every available choice and refuses a stale or restricted one', async t => {
  const f=fixture(t);
  for (const row of sampleModels()) {
    f.lease.model=row.id;
    for (const input of [request,{...request, threadId:null, model:row.id}]) {
      const result=await f.cli.handle(input), child=f.children.at(-1);
      assert.equal(result.model,row.id);
      assert.equal(JSON.parse(child.args[1]).model,row.name);
      await child.exit({exitCode:0});
    }
  }
  f.cli.models=()=>sampleModels().filter(m=>m.base==='gemini-4-hydrogen');
  assert.equal((await f.cli.handle({...request,threadId:null})).model,'gemini-4-hydrogen-high');
  await f.children.at(-1).exit({exitCode:0});
  const count=f.children.length;
  await assert.rejects(f.cli.handle({...request,threadId:null,model:'gemini-3.8-flash-low'}),/不可用/);
  assert.equal(f.children.length,count);
});
