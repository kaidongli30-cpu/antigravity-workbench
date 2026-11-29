import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { resolveTool, agyEnvironment } from './executables.mjs';

const executable = () => process.env.AGY_BIN || resolveTool('agy');
const callback = 'https://antigravity.google/oauth-callback';
const busyMessage = '账号操作进行中，请完成或取消后再使用 agy。';
const emailPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
function email(value) {
  return typeof value === 'string' && value.length < 320 && emailPattern.test(value.trim()) ? value.trim() : null;
}

export function googleLink(text) {
  // Wait for the whole line. stdout may split the OAuth query across chunks.
  const match = /(?:^|\s)(https:\/\/accounts\.google\.com\/[^\s]+)(?=\s)/.exec(text);
  if (!match) return null;
  const url = new URL(match[1]);
  if (url.origin !== 'https://accounts.google.com' || !/^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname) ||
      url.username || url.password || url.hash || url.searchParams.get('redirect_uri') !== callback ||
      url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('client_id') ||
      ['code','access_token','refresh_token','id_token','client_secret'].some(k => url.searchParams.has(k))) {
    throw Error('agy 返回了无法识别的 Google 授权地址。');
  }
  const prompts = new Set((url.searchParams.get('prompt') || '').split(/\s+/).filter(Boolean));
  prompts.add('select_account');
  url.searchParams.set('prompt', [...prompts].join(' '));
  return url.href;
}

function authorization(value, link) {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) throw Error('请粘贴 Google 返回的授权码或回调地址。');
  const input = value.trim();
  if (/^https?:/i.test(input)) {
    let url;
    try { url = new URL(input); } catch { throw Error('回调地址格式无效。'); }
    if (url.origin + url.pathname !== callback || url.username || url.password || url.hash ||
        !url.searchParams.get('code') || url.searchParams.get('state') !== new URL(link).searchParams.get('state')) {
      throw Error('请使用本次 Google 登录返回的官方回调地址。');
    }
  } else if (!/^[A-Za-z0-9._~+/%=-]{4,2048}$/.test(input)) throw Error('授权码格式无效，请重新复制。');
  return input;
}

export async function loginTerminal({ cwd, signal, onLink, launch = spawn }) {
  signal.throwIfAborted();
  const child = launch(executable(), ['acp', '--login'], { cwd, env: agyEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let error, published = false, reported = null;
  const abort = () => child.kill();
  signal.addEventListener('abort', abort, { once: true });
  function fail(message) { error = Error(message); child.kill(); }
  child.on('error', () => { error = Error('无法启动 agy 登录程序。'); });
  child.stdin.on('error', () => fail('agy 已关闭授权码输入，请重新登录。'));
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    let tail = '';
    stream.on('data', part => {
      // Only the allowlisted authorization link and success identity leave this process.
      tail = (tail + part).slice(-24_000);
      reported = email(tail.match(/(?:^|\n)Logged in as ([^\s]+)\.\r?\n/i)?.[1]) || reported;
      if (published || error || signal.aborted) return;
      try {
        const link = googleLink(tail);
        if (link) {
          published = true;
          onLink(link, code => child.stdin.end(code + '\n'));
        }
      } catch { fail('无法核对 agy 给出的官方 Google 登录地址。'); }
    });
  }
  try {
    const code = await new Promise(resolve => child.once('close', resolve));
    signal.throwIfAborted();
    if (error) throw error;
    if (code !== 0) throw Error('agy 登录未完成。授权码可能已经失效，可重新开始登录。');
    return reported;
  } finally { signal.removeEventListener('abort', abort); }
}

export async function logoutACP({ cwd, signal, launch = spawn }) {
  signal.throwIfAborted();
  const child = launch(executable(), ['acp'], { cwd, env: agyEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const exited = new Promise(resolve => child.once('close', resolve));
  const answer = Promise.withResolvers();
  let waiting = 1;
  const abort = () => answer.reject(Error('退出操作已中断，请重新核验当前账号。'));
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => answer.reject(Error('等待 agy 的退出回执超时，请重新核验当前账号。')), 30_000);
  child.stderr.resume();
  child.on('error', () => answer.reject(Error('无法启动 agy 退出程序。')));
  child.stdin.on('error', () => answer.reject(Error('agy 的退出连接已关闭。')));
  child.once('close', () => answer.reject(Error('agy 在确认退出前关闭了连接。')));
  lines.on('line', line => {
    try {
      const msg = JSON.parse(line);
      if (msg.jsonrpc !== '2.0' || msg.id !== waiting || msg.method) return;
      if (msg.error || !Object.hasOwn(msg, 'result')) throw Error('agy 未确认退出，请重新核验当前账号。');
      if (waiting === 1) {
        if (msg.result?.protocolVersion !== 1 || !msg.result.agentCapabilities?.auth?.logout) {
          throw Error('本机 agy 未声明支持 ACP 退出账号。');
        }
        signal.throwIfAborted();
        waiting = 2;
        send(2, 'logout', {});
      } else answer.resolve();
    } catch (err) { answer.reject(err instanceof SyntaxError ? Error('agy 返回了无效的退出应答。') : err); }
  });
  try {
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: { auth: { terminal: true } },
      clientInfo: { name: 'antigravity-workbench', version: '0.1.0' } });
    await answer.promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    lines.close();
    child.stdin.end();
    const force = setTimeout(() => child.kill(), 1500);
    try { await exited; } finally { clearTimeout(force); }
  }
}

export class AccountSwitch {
  #users = 0;
  #flow = null;
  #ticket = null;
  #checking = null;
  #closed = false;
  #state = { phase: 'idle', id: null, account: null, message: '点「重新核验」可从 agy 读取当前账号。' };

  constructor({ chats, readAccount, notify = () => {}, hasNative = () => false,
    parent = chats?.store?.chatDir || os.tmpdir(), login = loginTerminal, logout = logoutACP }) {
    Object.assign(this, { chats, readAccount, notify, hasNative, parent, login, logout });
  }

  get active() { return !!this.#flow; }

  async withAgentAccess(work) {
    if (this.#closed || this.active) throw Error(busyMessage);
    this.#users++;
    try { return await work(); } finally { this.#users--; }
  }

  view() { return { ...this.#state, active: this.active, kind: this.#flow?.kind ?? null }; }

  async identity() {
    const current = email(await this.readAccount());
    if (!current) throw Error('agy 尚未返回可核验的 Google 账号。');
    return current;
  }

  async verify() {
    if (this.active) return this.view();
    if (!this.#checking) this.#checking = this.withAgentAccess(async () => {
      try { const account = await this.identity(); this.#state = { phase: 'idle', account, id: null, message: '已从 agy 核验当前账号。' }; }
      catch { this.#state = { phase: 'idle', account: null, id: null, message: '暂时无法核验当前账号。可打开 Google 登录，或重试核验。' }; }
      return this.view();
    }).finally(() => { this.#checking = null; });
    return this.#checking;
  }

  start(kind, expected) {
    if (this.#closed || this.active || this.#users || this.hasNative()) throw Error('请先等当前操作结束，并关闭工作台中的 agy 原生终端。');
    const flow = { id: randomUUID(), kind, controller: new AbortController() };
    const previous = this.#state.account;
    this.#ticket = null;
    this.#flow = flow; // Synchronous admission, before the first await in run().
    this.#state = { id: flow.id, account: previous, phase: 'starting', message: '正在检查活动任务并关闭空闲连接…' };
    const timer = setTimeout(() => flow.controller.abort(Error('账号操作超时，请重新核验或重试。')), 5 * 60_000).unref();
    flow.done = this.run(flow, expected, previous).catch(err => {
      this.#state.phase = flow.cancelled ? 'cancelled' : 'error';
      this.#state.message = flow.cancelled ? '已取消本次登录。' : flow.controller.signal.reason?.message || err.message;
    }).finally(() => {
      delete this.#state.url;
      clearTimeout(timer);
      flow.submit = null;
      this.#flow = null;
      this.notify({ kind: 'state' });
    });
    return this.view();
  }

  async run(flow, expected, previous) {
    const signal = flow.controller.signal;
    await this.chats.releaseIdleForAccountSwitch();
    signal.throwIfAborted();
    await mkdir(this.parent, { recursive: true });
    const cwd = await mkdtemp(path.join(this.parent, 'account-'));
    try {
      signal.throwIfAborted();
      if (flow.kind === 'logout') {
        const actual = await this.identity();
        if (actual.toLowerCase() !== expected.toLowerCase()) {
          this.#state.account = actual;
          throw Error('当前账号已改变，请重新确认要退出的账号。');
        }
        signal.throwIfAborted();
        Object.assign(this.#state, { phase: 'loggingOut', account: null, message: '正在由 agy 退出已确认的账号…' });
        await this.logout({ cwd, signal, expected });
        Object.assign(this.#state, { phase: 'done', message: 'agy 已完成退出操作。可以重新登录 Google。' });
        return;
      }
      this.#state.message = '正在启动 agy 的 Google 登录程序…';
      const reported = await this.login({ cwd, signal, onLink: (url, submit) => {
        if (signal.aborted) return;
        flow.submit = submit;
        Object.assign(this.#state, { phase: 'awaitingCode', url, message: '若 Google 已在浏览器打开，请在那里选择账号。也可使用备用链接。完成后在此粘贴授权码或官方回调地址。' });
      } });
      signal.throwIfAborted();
      Object.assign(this.#state, { phase: 'verifying', account: null, message: '正在从 agy 重新核验当前账号…' });
      delete this.#state.url;
      let account;
      try { account = await this.identity(); }
      catch { throw Error('登录程序已结束，尚未核验当前账号；请点「重新核验」。'); }
      this.#state.account = account;
      if (reported && reported.toLowerCase() !== account.toLowerCase()) throw Error('登录返回的账号与 agy 当前账号不一致，请重新核验。');
      this.#state.phase = 'done';
      this.#state.message = previous && previous.toLowerCase() === account.toLowerCase() ? '已核验，当前仍使用原账号。' : '登录完成，当前账号已核验。';
    } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); }
  }

  async handle(b) {
    switch (b.operation) {
      case 'status': return this.view();
      case 'verify': return this.verify();
      case 'login': return this.start('login');
      case 'prepareLogout': {
        if (this.active || !this.#state.account) throw Error('请先核验当前 Google 账号。');
        this.#ticket = { value: randomUUID(), account: this.#state.account, until: Date.now() + 60_000 };
        return { ...this.view(), confirmation: this.#ticket.value };
      }
      case 'logout': {
        const ticket = this.#ticket;
        if (!ticket || b.confirmed !== true || b.confirmation !== ticket.value || Date.now() >= ticket.until) throw Error('请重新确认退出当前 Google 账号。');
        this.#ticket = null;
        return this.start('logout', ticket.account);
      }
      case 'code': {
        const f = this.#flow;
        if (!f || b.id !== f.id || this.#state.phase !== 'awaitingCode' || !f.submit || f.controller.signal.aborted) throw Error('本次登录已结束，请重新开始。');
        const value = authorization(b.code, this.#state.url);
        Object.assign(this.#state, { phase: 'authenticating', account: null, message: 'agy 正在向 Google 验证授权码…' });
        delete this.#state.url;
        f.submit(value);
        f.submit = null;
        return this.view();
      }
      case 'cancel': {
        const f = this.#flow;
        if (!f || b.id !== f.id) throw Error('此操作已结束，请刷新面板。');
        if (f.kind !== 'login' || !['starting','awaitingCode'].includes(this.#state.phase)) throw Error('操作已经提交，正在等待 agy 返回结果。');
        f.cancelled = true;
        f.controller.abort();
        await f.done;
        return this.view();
      }
      default: throw Error('未知的账号操作。');
    }
  }

  async close() {
    this.#closed = true;
    this.#ticket = null;
    this.#flow?.controller.abort();
    await Promise.allSettled([this.#flow?.done, this.#checking]);
  }
}
