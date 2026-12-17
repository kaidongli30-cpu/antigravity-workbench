import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {readModels} from './local.mjs';
import {defaultModel, requireModel} from './model-catalog.mjs';
import { resolveTool, agyEnvironment } from './executables.mjs';

const exec = promisify(execFile);
const commands = {
  version: ['--version'],
  plugins: ['plugin', 'list', '--json'],
  agents: ['agents'],
  mcp: ['mcp', 'list'],
};
const labels = { version: '版本', plugins: '插件', agents: '代理', mcp: 'MCP 服务' };

async function runAgy(args, cwd) {
  const file = process.env.AGY_BIN || resolveTool('agy');
  const { stdout } = await exec(file, args, { cwd, env: agyEnvironment(), windowsHide: true, timeout: 15_000, maxBuffer: 2 ** 20 });
  return stdout;
}

function parse(section, output) {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  if (section === 'version') {
    if (!lines.length) throw Error('没有版本输出');
    return lines[0];
  }
  if (section === 'agents') return lines.map(name => ({ name: name.trim() }));
  if (section === 'plugins') {
    const plugins = JSON.parse(output);
    return plugins.map(({ name, version, enabled }) => {
      if (typeof name !== 'string' || typeof enabled !== 'boolean') throw Error('插件格式已变更');
      return { name, version, enabled };
    });
  }
  if (/^No (?:MCP )?servers configured\.?$/i.test(output.trim())) return [];
  if (!/^NAME\s+TYPE\s+STATUS\b/i.test(lines[0] || '')) throw Error('MCP 清单格式已变更');
  return lines.slice(1).map(line => {
    const match = /^(.+?)\s{2,}(\S+)\s+(enabled|disabled)(?:\s|$)/i.exec(line.trim());
    if (!match) throw Error('MCP 条目格式已变更');
    return { name: match[1], type: match[2], enabled: match[3].toLowerCase() === 'enabled' };
  });
}

export class CliTools {
  #changing = false;

  constructor(store, chats, native, notify, run = runAgy, models = readModels) {
    Object.assign(this, { store, chats, native, notify, run, models });
  }

  workspace(repoId) {
    if (repoId) return this.store.repo(repoId).path;
    const cwd = path.join(this.store.chatDir, 'native');
    mkdirSync(cwd, { recursive: true });
    return cwd;
  }

  async create({ kind = 'agy', repoId = null, threadId = null, model, cols, rows, allowGlobal = false }) {
    if (!['agy', 'powershell'].includes(kind)) throw Error('未知终端类型');
    if (kind === 'powershell' && !repoId && !allowGlobal) throw Error('请先打开项目，再启动 PowerShell');
    const row = threadId ? this.store.thread(threadId) : null;
    if (row && repoId && repoId !== row.repoId) throw Error('会话所属项目已改变，请从工作台重新打开');
    repoId ||= row?.repoId || null;
    const request = { repoId, kind, cols, rows };
    if (kind === 'powershell' || !threadId) {
      const models = kind === 'agy' ? await this.models() : [];
      const selection = kind === 'agy' ? requireModel(models, model ?? defaultModel(models)) : null;
      return { ...this.native.create(request, { cwd: this.workspace(repoId), selection }), repoId };
    }
    const originalSessionId = row.sessionId;
    const lease = await this.chats.takeNative(threadId);
    const release = () => this.chats.releaseNative(threadId);
    try {
      if (!lease?.sessionId || (originalSessionId && lease.sessionId !== originalSessionId)) throw Error('会话已改变，请重新打开');
      const selection = requireModel(await this.models(), lease.model);
      return this.native.create(request, { cwd: lease.cwd, lease, selection, onExit: release });
    } catch (error) {
      await release();
      throw error;
    }
  }

  async read(section, cwd) {
    try { return parse(section, await this.run(commands[section], cwd)); }
    catch { throw Error('无法读取 agy ' + labels[section] + '，请在原生终端核对。'); }
  }

  async inventory(cwd) {
    const result = { version: null, plugins: [], agents: [], mcp: [], errors: {} };
    await Promise.all(Object.keys(commands).map(async section => {
      try { result[section] = await this.read(section, cwd); }
      catch (error) { result.errors[section] = error.message; }
    }));
    return result;
  }

  async toggle({ section, name, enabled }, cwd) {
    if (!['plugins', 'mcp'].includes(section) || typeof enabled !== 'boolean' ||
        typeof name !== 'string' || !name || name.startsWith('-') || /[\x00-\x1f\x7f]/.test(name)) {
      throw Error('请选择清单中的插件或 MCP 服务');
    }
    if (this.#changing) throw Error('正在更改设置，请稍后重试');
    this.#changing = true;
    try {
      const find = async () => (await this.read(section, cwd)).find(item => item.name === name);
      const current = await find();
      if (!current) throw Error('此条目已不存在，请刷新');
      if (current.enabled !== enabled) {
        try { await this.run([section === 'plugins' ? 'plugin' : 'mcp', enabled ? 'enable' : 'disable', name], cwd); }
        catch { throw Error('agy 未能确认更改，请刷新清单查看实际状态'); }
        this.notify({ kind: 'state' });
        const updated = await find();
        if (updated?.enabled !== enabled) throw Error('agy 清单尚未显示目标状态，请刷新');
      }
      return { name, enabled };
    } finally { this.#changing = false; }
  }

  async handle(b) {
    switch (b.operation) {
      case 'nativeCreate': return this.create(b);
      case 'inventory': return this.inventory(this.workspace(b.repoId));
      case 'toggle': return this.toggle(b, this.workspace(b.repoId));
      default: throw Error('未知的 CLI 工具操作');
    }
  }
}
