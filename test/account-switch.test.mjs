import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountSwitch, googleLink, loginTerminal, logoutACP } from '../lib/account-switch.mjs';
import { Chats } from '../lib/chat.mjs';

const callback = 'https://antigravity.google/oauth-callback';
const raw = 'https://accounts.google.com/o/oauth2/auth?' + new URLSearchParams({
  redirect_uri: callback, response_type: 'code', client_id: 'fixture', prompt: 'consent', state: 'fixture-state'
});
const link = googleLink(raw + '\n');
const first = 'first@example.test', second = 'second@example.test';
async function until(check) {
  const end = Date.now() + 3000;
  while (!check()) { if (Date.now() >= end) assert.fail('未等到预期状态'); await delay(5); }
}
async function fixture(t, overrides = {}) {
  const counters = { account: first, login: 0, logout: 0, release: 0 };
  const parent = await mkdtemp(path.join(os.tmpdir(), 'account-fixture-'));
  const service = new AccountSwitch({ parent, chats: { async releaseIdleForAccountSwitch() { counters.release++; } },
    readAccount: async () => counters.account, hasNative: () => !!counters.native,
    login: async ({ signal, onLink }) => {
      counters.login++;
      const result = Promise.withResolvers();
      signal.addEventListener('abort', () => result.reject(Error('取消')), { once: true });
      onLink(link, code => { assert.ok(code); counters.account = second; result.resolve(second); });
      return result.promise;
    },
    logout: async () => { counters.logout++; counters.account = null; }, ...overrides });
  t.after(async () => { await service.close(); await rm(parent, { recursive: true, force: true }); });
  const op = (operation, extra) => service.handle({ operation, ...extra });
  return { counters, parent, service, op };
}
test('打开状态和核验不修改账号，登录不需要退出，只有 agy 核验后才报成功', async t => {
  const { op, service, counters, parent } = await fixture(t);
  assert.equal((await op('status')).account, null);
  assert.equal((await op('verify')).account, first);
  const { id } = await op('login');
  await until(() => service.view().phase === 'awaitingCode');
  await assert.rejects(op('code', { id: 'stale', code: 'fake-code' }));
  for (const code of ['xx\nxx', callback + '?code=abc&state=foreign', 'https://example.org/?code=abc']) {
    await assert.rejects(op('code', { id, code }));
  }
  assert.equal(service.view().phase, 'awaitingCode');
  const submitted = await op('code', { id, code: callback + '?code=fake-code&state=fixture-state' });
  assert.equal(submitted.url, undefined);
  await until(() => !service.active);
  assert.equal(service.view().account, second);
  assert.equal(service.view().phase, 'done');
  assert.equal(counters.logout, 0);
  assert.deepEqual(await readdir(parent), []);
});
test('等待授权时可取消并重试，独占锁阻止新旧两个账号的进程重叠', async t => {
  const { op, service, counters } = await fixture(t);
  const gate = Promise.withResolvers();
  const work = service.withAgentAccess(() => gate.promise);
  await assert.rejects(op('login'));
  gate.resolve(); await work;
  counters.native = true; await assert.rejects(op('login')); counters.native = false;
  const { id } = await op('login');
  await until(() => service.view().phase === 'awaitingCode');
  await assert.rejects(op('login'));
  await assert.rejects(service.withAgentAccess(() => assert.fail()));
  await assert.rejects(op('cancel', { id: 'stale' }));
  assert.equal((await op('cancel', { id })).phase, 'cancelled');
  assert.equal(counters.account, first);
  const retry = await op('login');
  assert.notEqual(retry.id, id);
  await op('cancel', { id: retry.id });
  assert.equal(await service.withAgentAccess(() => 7), 7);
});
test('退出需要明确的一次性确认并复查身份，退出后取消、重试登录均可用', async t => {
  const { op, service, counters } = await fixture(t);
  await assert.rejects(op('prepareLogout'));
  await op('verify');
  const confirm = async () => ({ confirmed: true, confirmation: (await op('prepareLogout')).confirmation });
  let ticket = await confirm();
  await assert.rejects(op('logout', { ...ticket, confirmed: false }));
  counters.account = second;
  await op('logout', ticket); await until(() => !service.active);
  assert.equal(service.view().phase, 'error');
  assert.equal(counters.logout, 0);
  await assert.rejects(op('logout', ticket));
  ticket = await confirm();
  await op('logout', ticket); await until(() => !service.active);
  assert.equal(service.view().account, null);
  assert.equal(counters.logout, 1);
  await assert.rejects(op('logout', ticket));
  const { id } = await op('login');
  await until(() => service.view().phase === 'awaitingCode');
  await op('cancel', { id });
  assert.equal(counters.account, null);
  const retry = await op('login');
  await until(() => service.view().phase === 'awaitingCode');
  await op('code', { id: retry.id, code: 'fake-code' }); await until(() => !service.active);
  assert.equal(service.view().account, second);
});
test('成功回执与新读取的身份不一致时如实报错', async t => {
  const { op, service } = await fixture(t, { login: async () => second });
  await op('login'); await until(() => !service.active);
  assert.equal(service.view().phase, 'error');
  assert.equal(service.view().account, first);
});
test('先检查所有聊天再关闭空闲 ACP，保留活动聊天和子任务', async () => {
  let closed = 0;
  const idle = () => ({ agent: { close: async () => { closed++; } }, info: {}, commands: ['/cmd'], queue: [], permissions: new Map() });
  const a = idle(), b = idle();
  const chats = { live: new Map([['a',a], ['b',b]]), activeChildren: id => id === 'b', change() {} };
  const release = () => Chats.prototype.releaseIdleForAccountSwitch.call(chats);
  await assert.rejects(release()); assert.equal(closed, 0);
  chats.activeChildren = () => false; b.busy = true;
  await assert.rejects(release()); assert.equal(closed, 0);
  b.busy = false; await release();
  assert.equal(closed, 2);
  assert.equal(b.agent, null); assert.deepEqual(a.commands, []);
});
test('Google 链接只允许官方来源和官方回调，保留 agy 原始 state 和 consent', () => {
  assert.equal(googleLink(raw), null);
  assert.equal(googleLink(raw.replace('accounts.google.com','wrong.test') + '\n'), null);
  assert.throws(() => googleLink(raw.replace('antigravity.google','wrong.test') + '\n'));
  assert.throws(() => googleLink(raw + '&access_token=fixture\n'));
  const url = new URL(link);
  assert.equal(url.searchParams.get('prompt'), 'consent select_account');
  assert.equal(url.searchParams.get('state'), 'fixture-state');
});
function fakeChild() {
  const child = new EventEmitter();
  for (const name of ['stdin','stdout','stderr']) child[name] = new PassThrough();
  child.kill = () => child.emit('close', 1);
  return child;
}
test('终端登录仅经管道传码，分片输出不会发布截断的链接', async () => {
  const child = fakeChild(), gate = new AbortController();
  let input = '', links = 0;
  child.stdin.on('data', data => { input += data; });
  const result = loginTerminal({ cwd: '.', signal: gate.signal, launch(file,args,opt) {
    assert.deepEqual(args, ['acp','--login']); assert.equal(opt.windowsHide, true);
    assert.equal(opt.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    return child;
  }, onLink(url, write) { links++; assert.equal(url, link); write('fake-code'); } });
  child.stderr.write(raw.slice(0,65)); assert.equal(links, 0);
  child.stderr.write(raw.slice(65) + '\n');
  assert.equal(input, 'fake-code\n');
  child.stderr.write('Logged in as ' + second + '.\n');
  child.emit('close', 0);
  assert.equal(await result, second);
});
test('退出只在 ACP 声明支持时发送 logout，并等待正式回执与子进程退出', async () => {
  for (const supported of [false, true]) {
    const calls = [];
    const child = fakeChild();
    child.stdin.on('data', data => {
      const { method, id } = JSON.parse(data); calls.push(method);
      const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { auth: supported ? { logout: {} } : {} } } : {};
      queueMicrotask(() => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'));
    });
    child.stdin.once('end', () => child.emit('close', 0));
    const task = logoutACP({ cwd: '.', signal: new AbortController().signal, launch(file,args,opt) {
      assert.equal(opt.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.equal(opt.windowsHide, true);
      return child;
    } });
    if (supported) await task; else await assert.rejects(task, /未声明/);
    assert.deepEqual(calls, supported ? ['initialize','logout'] : ['initialize']);
  }
});

test('面板打开只读状态，需单独确认退出，等待授权时刷新保留输入', async t => {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.value = ''; this.disabled = false; this.textContent = ''; }
    setAttribute(key, value) { this[key] = value; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    querySelectorAll(tag) { return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
  }
  const body = new Element('div'), operations = [];
  let opened = true;
  t.after(() => { opened = false; });
  const original = globalThis.document;
  globalThis.document = { createElement: tag => new Element(tag) };
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document; });
  const idle = { phase: 'idle', id: null, active: false, account: first, message: '已核验' };
  let state = idle, code;
  const api = async (route, b) => {
    assert.equal(route, 'accountSwitch'); operations.push(b.operation);
    if (b.operation === 'prepareLogout') return { ...idle, confirmation: 'ticket' };
    if (b.operation === 'logout') {
      assert.equal(b.confirmed, true); assert.equal(b.confirmation, 'ticket');
      state = { ...idle, account: null, phase: 'done' };
    }
    if (b.operation === 'login') state = { phase: 'awaitingCode', id: 'flow', account: null, active: true, url: link };
    if (b.operation === 'code') { code = b.code; assert.equal(b.id, 'flow'); state = { ...idle, account: second }; }
    return state;
  };
  const { showAccountSwitch } = await import('../public/account-switch.js');
  await showAccountSwitch({ api, dialog: () => ({ body, current: () => opened }) });
  const click = async prefix => {
    const b = body.querySelectorAll('button').find(item => item.textContent.startsWith(prefix));
    assert.ok(b, prefix); assert.equal(b.disabled, false); await b.onclick();
  };
  assert.deepEqual(operations, ['status']);
  await click('退出当前账号'); await click('返回');
  assert.equal(operations.includes('logout'), false);
  await click('退出当前账号'); await click('确认退出 ' + first);
  await click('开始 Google 登录');
  assert.equal(body.querySelectorAll('a')[0].href, link);
  const field = body.querySelectorAll('input')[0];
  assert.equal(field.type, 'password');
  field.value = 'fixture-only';
  await until(() => operations.filter(op => op === 'status').length === 2);
  assert.equal(body.querySelectorAll('input')[0], field);
  await click('提交给 agy');
  assert.equal(code, 'fixture-only'); assert.equal(field.value, '');
  assert.ok(body.querySelectorAll('p').some(el => el.textContent.includes(second)));
});
