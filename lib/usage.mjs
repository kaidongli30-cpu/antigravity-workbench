import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pty from 'node-pty';
import xterm from '@xterm/xterm';
import { resolveTool, agyEnvironment } from './executables.mjs';

const size = { cols: 180, rows: 100 };
const footer = /↑\/↓ Scroll.*esc Close/i;
const loading = /loading quota summary|refreshing quota/i;

export function quotaPanel(lines) {
  const start = lines.findIndex(line => /^(?:└\s*)?Models & Quota$/i.test(line.trim()));
  if (start < 0) return null;
  const end = lines.findIndex((line, i) => i > start && footer.test(line));
  if (end < 0) return null;
  const body = lines.slice(start + 1, end).map(line => line.trim()).filter(line => line && !line.startsWith('│'));
  const account = body.find(line => /^Account:\s+/i.test(line))?.replace(/^Account:\s+/i, '');
  const content = body.filter(line => !/^Account:\s+/i.test(line));
  return { account, content };
}

export function quotaResult({ account, content }) {
  const groups = [], notes = [];
  let group, limit;
  for (let i = 0; i < content.length; i++) {
    const line = content[i];
    if (/^Models within this group:/i.test(content[i + 1] || '')) {
      group = { name: line, models: content[++i].replace(/^Models within this group:\s*/i, ''), limits: [] };
      groups.push(group);
      limit = null;
    } else if (group && / Limit Remaining$/i.test(line)) {
      limit = { label: line };
      group.limits.push(limit);
    } else if (limit && /^\[[^\]]*\]\s*(\d+(?:\.\d+)?%)$/.test(line)) {
      limit.remaining = line.slice(line.lastIndexOf(']') + 1).trim();
    } else if (limit && /^(?:Refreshes in |Quota available$)/i.test(line)) {
      limit.status = line;
    } else {
      notes.push(line);
    }
  }
  return { account, groups, notes, checkedAt: new Date().toISOString() };
}

// Use the user's existing onboarding choices. The Windows credential store remains available
// to agy. Its conversation DB, logs, settings, and workspace are all inside the disposable directory.
async function isolatedProfile(root) {
  const cwd = path.join(root, 'workspace'), profile = path.join(root, 'profile');
  const local = path.join(profile, 'local'), roaming = path.join(profile, 'roaming'), temp = path.join(root, 'temp');
  const cache = path.join('.gemini', 'antigravity-cli', 'cache');
  await Promise.all([cwd, local, roaming, temp, path.join(profile, cache)].map(dir => mkdir(dir, { recursive: true })));
  const onboarding = path.join(cache, 'onboarding.json');
  const flags = await readFile(path.join(os.homedir(), onboarding), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  });
  const choices = Object.entries(JSON.parse(flags)).filter(([key, value]) => /onboardingComplete$/i.test(key) && typeof value === 'boolean');
  await writeFile(path.join(profile, onboarding), JSON.stringify(Object.fromEntries(choices)));
  return { cwd, env: { ...process.env, USERPROFILE: profile, HOME: profile, GEMINI_CLI_HOME: profile, LOCALAPPDATA: local, APPDATA: roaming, TEMP: temp, TMP: temp } };
}

async function capture(root, signal) {
  const { cwd, env } = await isolatedProfile(root);
  signal.throwIfAborted();
  const settings = { useG1Credits: false, colorScheme: 'dark', trustedWorkspaces: [cwd] };
  const child = pty.spawn(process.env.AGY_BIN || resolveTool('agy'), ['--settings', JSON.stringify(settings), '--mode', 'plan'],
    { cwd, env: agyEnvironment(env), ...size, useConptyDll: true });
  const screen = new xterm.Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  let exited = false;
  const done = new Promise(resolve => child.onExit(() => {
    exited = true;
    child._agent?._conoutSocketWorker?.dispose();
    resolve();
  }));
  child.onData(data => screen.write(data));
  let stage = 'prompt', panel, previous = '', stableSince = 0, gate;
  const deadline = Date.now() + 30_000;
  try {
    while (!exited && Date.now() < deadline) {
      signal.throwIfAborted();
      const buffer = screen.buffer.active;
      const lines = Array.from({ length: size.rows }, (_, i) => buffer.getLine(buffer.viewportY + i)?.translateToString(true) || '');
      const content = lines.join('\n');
      gate = lines.map(line => line.trim()).find(line => /choose your color scheme|terms of service & data use|do you trust|trust this folder|sign in to|please (?:log|sign) in|login required/i.test(line));
      if (gate) throw Error('agy 需要先在本机完成设置或登录。终端显示「' + gate.split(/\s{2,}/)[0] + '」');
      if (stage === 'prompt' && /\? for shortcuts/.test(content) && lines.some(line => /^>\s*(?:Plan mode:.*)?$/.test(line))) {
        child.write('/usage');
        stage = 'command';
      } else if (stage === 'command' && lines.some(line => /^>\s*\/usage\s+View model quota usage\s*$/i.test(line.trim()))) {
        // Enter selects this exact advertised TUI command. Never submit unrecognized text.
        child.write('\r');
        stage = 'panel';
      } else if (stage === 'panel') {
        panel = quotaPanel(lines) || panel;
        if (panel?.content.length && !panel.content.some(line => loading.test(line))) {
          const snapshot = JSON.stringify(panel);
          if (snapshot !== previous) { previous = snapshot; stableSince = Date.now(); }
          else if (Date.now() - stableSince >= 550) return quotaResult(panel);
        }
      }
      await delay(100, undefined, { signal });
    }
    if (panel) return quotaResult({ ...panel, content: [...panel.content, exited ? 'agy 已退出。' : '等候 agy 配额刷新超时。'] });
    if (exited) throw Error('agy 在返回配额面板前已退出。');
    if (stage === 'command') throw Error('agy 没有列出可选择的 /usage 命令。');
    throw Error(stage === 'prompt' ? '等待 agy 的原生输入框超时。' : 'agy 未返回可读取的 Models & Quota 面板。');
  } finally {
    if (!exited) {
      child.kill();
      const force = setTimeout(() => {
        if (!exited) { try { process.kill(child.pid); } catch {} }
      }, 2000);
      try { await done; } finally { clearTimeout(force); }
    }
    screen.dispose();
  }
}

export class AccountUsage {
  constructor(parent) { this.parent = parent; }
  read() {
    if (this.closed) return Promise.reject(Error('工作台正在关闭。'));
    if (this.pending) return this.pending;
    this.controller = new AbortController();
    this.pending = this.query(this.controller.signal).finally(() => { this.pending = null; });
    return this.pending;
  }
  async query(signal) {
    await mkdir(this.parent, { recursive: true });
    const root = await mkdtemp(path.join(this.parent, 'usage-'));
    try { return await capture(root, signal); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); }
  }
  async close() {
    this.closed = true;
    this.controller?.abort();
    await this.pending?.catch(() => {});
  }
}
