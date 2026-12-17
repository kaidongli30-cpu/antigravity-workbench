import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npxCommand = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const sensitiveKey = /(?:token|key|secret|pass|auth|cookie|credential)/i;
const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const CONNECTOR_CATALOG = [
  {
    id: 'playwright',
    name: 'Playwright 浏览器',
    category: '浏览器与网页',
    description: '控制真实浏览器访问网页、点击填表、截图与调试前端页面',
    transport: 'stdio',
    zeroConfig: true,
    fields: [],
    build: () => ({ command: npxCommand, args: ['-y', '@playwright/mcp@latest'], disabled: false }),
  },
  {
    id: 'chrome-devtools',
    name: 'Chrome DevTools',
    category: '浏览器与网页',
    description: '连接 Chrome 开发者工具，查看控制台、网络请求、DOM 和性能',
    transport: 'stdio',
    zeroConfig: true,
    fields: [],
    build: () => ({ command: npxCommand, args: ['-y', 'chrome-devtools-mcp@latest'], disabled: false }),
  },
  {
    id: 'context7',
    name: 'Context7 文档检索',
    category: '文档与知识',
    description: '实时拉取最新开源框架与 SDK 的官方文档和示例代码，拒绝过时 API',
    transport: 'stdio',
    zeroConfig: true,
    fields: [],
    build: () => ({ command: npxCommand, args: ['-y', '@upstash/context7-mcp@latest'], disabled: false }),
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki 仓库百科',
    category: '文档与知识',
    description: '直接查阅任意 GitHub 开源项目的架构说明与源码文档',
    transport: 'http',
    zeroConfig: true,
    fields: [],
    build: () => ({ url: 'https://mcp.deepwiki.com/mcp', disabled: false }),
  },
  {
    id: 'memory',
    name: 'Memory 持久记忆',
    category: '文档与知识',
    description: '基于本地知识图谱在跨对话之间持久保存实体、偏好与事实',
    transport: 'stdio',
    zeroConfig: true,
    fields: [
      { key: 'filePath', label: '记忆文件路径（可选，默认存用户目录）', placeholder: '例如 G:\\AI\\memory.json', required: false },
    ],
    build: (v = {}) => ({
      command: npxCommand,
      args: ['-y', '@modelcontextprotocol/server-memory'],
      ...(v.filePath?.trim() ? { env: { MEMORY_FILE_PATH: v.filePath.trim() } } : {}),
      disabled: false,
    }),
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    category: '思维与本地',
    description: '为复杂架构设计与排错提供可分支、可回溯的结构化分步思考工具',
    transport: 'stdio',
    zeroConfig: true,
    fields: [],
    build: () => ({ command: npxCommand, args: ['-y', '@modelcontextprotocol/server-sequential-thinking'], disabled: false }),
  },
  {
    id: 'filesystem',
    name: 'Filesystem 多目录访问',
    category: '思维与本地',
    description: '授权 AI 通过标准 MCP 工具浏览、读写和搜索指定的本地文件夹',
    transport: 'stdio',
    zeroConfig: false,
    fields: [
      { key: 'dirs', label: '允许访问的文件夹（每行一个完整路径）', placeholder: 'G:\\Projects\nC:\\Users\\Lenovo\\Documents', required: true, multiline: true },
    ],
    build: (v = {}) => {
      const dirs = String(v.dirs || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (!dirs.length) throw Error('请至少填写一个文件夹路径');
      return { command: npxCommand, args: ['-y', '@modelcontextprotocol/server-filesystem', ...dirs], disabled: false };
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    category: '开发与协作',
    description: '读写仓库、Issue、Pull Request 与代码搜索（自动复用本机 gh 登录）',
    transport: 'stdio',
    zeroConfig: true,
    fields: [],
    build: () => ({ command: process.execPath, args: [path.join(rootDir, 'lib', 'github-mcp.mjs')], disabled: false }),
  },
  {
    id: 'linear',
    name: 'Linear',
    category: '开发与协作',
    description: '管理 Linear 任务、项目、里程碑与评论',
    transport: 'http',
    zeroConfig: true,
    fields: [],
    build: () => ({ url: 'https://mcp.linear.app/mcp', disabled: false }),
  },
  {
    id: 'notion',
    name: 'Notion',
    category: '文档与知识',
    description: '搜索、阅读和编辑 Notion 页面与数据库',
    transport: 'http',
    zeroConfig: true,
    fields: [],
    build: () => ({ url: 'https://mcp.notion.com/mcp', disabled: false }),
  },
  {
    id: 'figma',
    name: 'Figma',
    category: '开发与协作',
    description: '直接读取 Figma 设计稿节点、样式变量与切图说明',
    transport: 'http',
    zeroConfig: true,
    fields: [],
    build: () => ({ url: 'https://mcp.figma.com/mcp', disabled: false }),
  },
  {
    id: 'sentry',
    name: 'Sentry',
    category: '开发与协作',
    description: '查询 Sentry 线上错误堆栈、事件与修复上下文',
    transport: 'http',
    zeroConfig: true,
    fields: [],
    build: () => ({ url: 'https://mcp.sentry.dev/mcp', disabled: false }),
  },
  {
    id: 'fetch',
    name: 'Fetch 网页抓取',
    category: '浏览器与网页',
    description: '抓取任意网页正文并自动转换为干净的 Markdown 供 AI 阅读',
    transport: 'stdio',
    zeroConfig: true,
    fields: [],
    build: () => ({ command: npxCommand, args: ['-y', 'mcp-fetch-server'], disabled: false }),
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    category: '搜索与数据库',
    description: '使用 Brave Search API 进行快速网页与本地信息检索',
    transport: 'stdio',
    zeroConfig: false,
    fields: [
      { key: 'apiKey', label: 'BRAVE_API_KEY', placeholder: 'BSA...', required: true, secret: true },
    ],
    build: (v = {}) => {
      if (!v.apiKey?.trim()) throw Error('请填写 BRAVE_API_KEY');
      return { command: npxCommand, args: ['-y', '@modelcontextprotocol/server-brave-search'], env: { BRAVE_API_KEY: v.apiKey.trim() }, disabled: false };
    },
  },
  {
    id: 'tavily',
    name: 'Tavily AI 搜索',
    category: '搜索与数据库',
    description: '面向 AI 代理的深度网页搜索与正文提取',
    transport: 'stdio',
    zeroConfig: false,
    fields: [
      { key: 'apiKey', label: 'TAVILY_API_KEY', placeholder: 'tvly-...', required: true, secret: true },
    ],
    build: (v = {}) => {
      if (!v.apiKey?.trim()) throw Error('请填写 TAVILY_API_KEY');
      return { command: npxCommand, args: ['-y', 'tavily-mcp@latest'], env: { TAVILY_API_KEY: v.apiKey.trim() }, disabled: false };
    },
  },
  {
    id: 'postgres',
    name: 'PostgreSQL 数据库',
    category: '搜索与数据库',
    description: '检查 PostgreSQL 表结构并执行只读 SQL 查询',
    transport: 'stdio',
    zeroConfig: false,
    fields: [
      { key: 'connectionString', label: '数据库连接串', placeholder: 'postgresql://user:pass@localhost:5432/mydb', required: true, secret: true },
    ],
    build: (v = {}) => {
      if (!v.connectionString?.trim()) throw Error('请填写数据库连接串');
      return { command: npxCommand, args: ['-y', '@modelcontextprotocol/server-postgres', v.connectionString.trim()], disabled: false };
    },
  },
  {
    id: 'sqlite',
    name: 'SQLite 数据库',
    category: '搜索与数据库',
    description: '直接浏览与查询本地 SQLite 数据库文件',
    transport: 'stdio',
    zeroConfig: false,
    fields: [
      { key: 'dbPath', label: 'SQLite 数据库路径', placeholder: '例如 G:\\Projects\\app\\data.db', required: true },
    ],
    build: (v = {}) => {
      if (!v.dbPath?.trim()) throw Error('请填写数据库文件路径');
      return { command: npxCommand, args: ['-y', 'mcp-sqlite', v.dbPath.trim()], disabled: false };
    },
  },
];

function stripTomlComment(line) {
  let quote = null, escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = '', quote = null, escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote === '"') {
        cur += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quote = null;
      } else if (quote === "'") {
        cur += ch;
        if (ch === "'") quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch; cur += ch;
      } else if (ch === ',') {
        if (cur.trim()) items.push(parseTomlValue(cur));
        cur = '';
      } else cur += ch;
    }
    if (cur.trim()) items.push(parseTomlValue(cur));
    return items;
  }
  return s;
}

export function parseCodexMcpToml(text) {
  const servers = new Map();
  let current = null, sub = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const parts = section[1].split('.').map(p => p.trim().replace(/^["']|["']$/g, ''));
      if (parts[0] === 'mcp_servers' && parts[1]) {
        current = parts[1];
        sub = parts[2] || null;
        if (!servers.has(current)) servers.set(current, {});
      } else {
        current = null; sub = null;
      }
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const value = parseTomlValue(line.slice(eq + 1));
    const entry = servers.get(current);
    if (sub === 'env') {
      entry.env ||= {};
      entry.env[key] = String(value);
    } else if (!sub) {
      entry[key] = value;
    }
  }
  const result = {};
  for (const [name, raw] of servers) {
    if (raw.url || raw.serverUrl) {
      result[name] = { url: String(raw.url || raw.serverUrl), ...(raw.http_headers ? { headers: raw.http_headers } : {}), disabled: Boolean(raw.disabled) };
    } else if (raw.command) {
      const entry = { command: String(raw.command), args: Array.isArray(raw.args) ? raw.args.map(String) : [], disabled: Boolean(raw.disabled) };
      if (raw.cwd) entry.cwd = String(raw.cwd);
      if (raw.env && Object.keys(raw.env).length) entry.env = raw.env;
      result[name] = entry;
    }
  }
  return result;
}

function sanitizeMap(obj) {
  if (!obj || typeof obj !== 'object') return {};
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, sensitiveKey.test(k) ? '••••••••' : String(v)]));
}

function summarizeEntry(name, entry) {
  const transport = entry.url || entry.serverUrl ? 'http' : 'stdio';
  return {
    name,
    transport,
    disabled: Boolean(entry.disabled),
    enabled: !entry.disabled,
    command: entry.command || '',
    args: Array.isArray(entry.args) ? entry.args.map(String) : [],
    cwd: entry.cwd || '',
    url: entry.url || entry.serverUrl || '',
    envKeys: Object.keys(entry.env || {}),
    envPreview: sanitizeMap(entry.env),
    headerKeys: Object.keys(entry.headers || {}),
    headerPreview: sanitizeMap(entry.headers),
    internalHint: /codex-computer-use|cua_node/i.test(JSON.stringify(entry)) ? '检测到 Codex 内部组件依赖，跨工具导入可能无法独立启动' : '',
  };
}

function validateServerEntry(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('无效的连接器配置');
  const url = typeof (input.url ?? input.serverUrl) === 'string' ? (input.url ?? input.serverUrl).trim() : '';
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw Error('请输入有效的 http/https 地址'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw Error('远程连接器地址必须以 http:// 或 https:// 开头');
    const entry = { url, disabled: Boolean(input.disabled) };
    if (input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)) {
      const headers = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [String(k).trim(), String(v)]).filter(([k]) => k));
      if (Object.keys(headers).length) entry.headers = headers;
    }
    return entry;
  }
  if (!command) throw Error('请填写启动命令或远程 URL');
  const args = Array.isArray(input.args) ? input.args.map(String) : [];
  const entry = { command, args, disabled: Boolean(input.disabled) };
  if (typeof input.cwd === 'string' && input.cwd.trim()) entry.cwd = input.cwd.trim();
  if (input.env && typeof input.env === 'object' && !Array.isArray(input.env)) {
    const env = Object.fromEntries(Object.entries(input.env).map(([k, v]) => [String(k).trim(), String(v)]).filter(([k]) => k));
    if (Object.keys(env).length) entry.env = env;
  }
  return entry;
}

export class Connectors {
  constructor({ homeDir = os.homedir(), configPath, onChanged = () => {} } = {}) {
    this.homeDir = homeDir;
    this.configPath = configPath || path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
    this.onChanged = onChanged;
  }

  async readConfig() {
    try {
      const text = await readFile(this.configPath, 'utf8');
      const data = JSON.parse(text);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return { ...data, mcpServers: data.mcpServers && typeof data.mcpServers === 'object' ? { ...data.mcpServers } : {} };
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw Error('读取 mcp_config.json 失败：' + e.message);
    }
    return { mcpServers: {} };
  }

  async writeConfig(config) {
    const dir = path.dirname(this.configPath);
    await mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.mcp_config.${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
    await rename(tmp, this.configPath);
    this.onChanged();
  }

  async discoverExternalRaw() {
    const found = [];
    const readJson = p => readFile(p, 'utf8').then(JSON.parse).catch(() => null);

    // 1. Claude Code (~/.claude.json)
    const claude = await readJson(path.join(this.homeDir, '.claude.json'));
    if (claude?.mcpServers && typeof claude.mcpServers === 'object') {
      for (const [name, entry] of Object.entries(claude.mcpServers)) {
        if (entry && (entry.command || entry.url || entry.serverUrl)) {
          found.push({ source: 'claude', sourceLabel: 'Claude Code（全局）', name, entry });
        }
      }
    }
    if (claude?.projects && typeof claude.projects === 'object') {
      for (const [proj, data] of Object.entries(claude.projects)) {
        for (const [name, entry] of Object.entries(data?.mcpServers || {})) {
          if (entry && (entry.command || entry.url || entry.serverUrl)) {
            found.push({ source: 'claude:' + proj, sourceLabel: 'Claude Code · ' + path.basename(proj), name, entry });
          }
        }
      }
    }

    // 2. Codex (~/.codex/config.toml)
    const codexText = await readFile(path.join(this.homeDir, '.codex', 'config.toml'), 'utf8').catch(() => '');
    if (codexText) {
      for (const [name, entry] of Object.entries(parseCodexMcpToml(codexText))) {
        found.push({ source: 'codex', sourceLabel: 'Codex', name, entry });
      }
    }

    // 3. Cursor (~/.cursor/mcp.json)
    const cursor = await readJson(path.join(this.homeDir, '.cursor', 'mcp.json'));
    if (cursor?.mcpServers && typeof cursor.mcpServers === 'object') {
      for (const [name, entry] of Object.entries(cursor.mcpServers)) {
        if (entry && (entry.command || entry.url || entry.serverUrl)) {
          found.push({ source: 'cursor', sourceLabel: 'Cursor', name, entry });
        }
      }
    }
    return found;
  }

  async list() {
    const config = await this.readConfig();
    const installed = Object.entries(config.mcpServers).map(([name, entry]) => summarizeEntry(name, entry));
    const installedNames = new Set(installed.map(s => s.name));
    const catalog = CONNECTOR_CATALOG.map(({ build, ...meta }) => ({
      ...meta,
      installed: installedNames.has(meta.id),
    }));
    const external = (await this.discoverExternalRaw()).map(item => ({
      source: item.source,
      sourceLabel: item.sourceLabel,
      ...summarizeEntry(item.name, item.entry),
      installed: installedNames.has(item.name),
    }));
    return { installed, catalog, external, configPath: this.configPath };
  }

  assertName(name) {
    if (typeof name !== 'string' || !validName.test(name.trim())) {
      throw Error('连接器名称需以字母或数字开头，仅可含字母、数字、点、短横线或下划线（1-64 位）');
    }
    return name.trim();
  }

  async installPreset({ presetId, name, values = {} }) {
    const preset = CONNECTOR_CATALOG.find(p => p.id === presetId);
    if (!preset) throw Error('找不到这个连接器模板');
    const targetName = this.assertName(name || preset.id);
    const entry = validateServerEntry(preset.build(values));
    const config = await this.readConfig();
    config.mcpServers[targetName] = entry;
    await this.writeConfig(config);
    return { name: targetName, server: summarizeEntry(targetName, entry) };
  }

  async saveCustom(input) {
    const name = this.assertName(input?.name);
    const config = await this.readConfig();
    const existing = config.mcpServers[name];
    // Preserve masked secrets when editing an existing server without retyping secret values.
    const mergeMap = (nextMap, oldMap) => {
      if (!nextMap || typeof nextMap !== 'object') return nextMap;
      const merged = {};
      for (const [k, v] of Object.entries(nextMap)) {
        if (v === '••••••••' && oldMap && Object.hasOwn(oldMap, k)) merged[k] = oldMap[k];
        else merged[k] = v;
      }
      return merged;
    };
    const entry = validateServerEntry({
      ...input,
      env: mergeMap(input.env, existing?.env),
      headers: mergeMap(input.headers, existing?.headers),
    });
    config.mcpServers[name] = entry;
    await this.writeConfig(config);
    return { name, server: summarizeEntry(name, entry) };
  }

  async importJson({ json }) {
    if (typeof json !== 'string' || !json.trim()) throw Error('请粘贴 JSON 配置');
    let parsed;
    try { parsed = JSON.parse(json); } catch (e) { throw Error('JSON 格式有误：' + e.message); }
    const source = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed;
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw Error('请提供包含连接器对象的 JSON');
    const entries = Object.entries(source);
    if (!entries.length) throw Error('JSON 中没有可导入的连接器');
    const config = await this.readConfig();
    const imported = [];
    for (const [rawName, rawEntry] of entries) {
      const name = this.assertName(rawName);
      config.mcpServers[name] = validateServerEntry(rawEntry);
      imported.push(name);
    }
    await this.writeConfig(config);
    return { imported };
  }

  async importExternal({ source, name, targetName }) {
    const list = await this.discoverExternalRaw();
    const found = list.find(item => item.source === source && item.name === name);
    if (!found) throw Error('没有找到对应的外部连接器配置，请刷新列表');
    const finalName = this.assertName(targetName || found.name);
    const entry = validateServerEntry({ ...found.entry, disabled: false });
    const config = await this.readConfig();
    config.mcpServers[finalName] = entry;
    await this.writeConfig(config);
    return { name: finalName, server: summarizeEntry(finalName, entry) };
  }

  async toggle({ name, enabled }) {
    if (typeof enabled !== 'boolean') throw Error('请明确指定启用或停用');
    const config = await this.readConfig();
    if (!Object.hasOwn(config.mcpServers, name)) throw Error('连接器不存在：' + name);
    config.mcpServers[name] = { ...config.mcpServers[name], disabled: !enabled };
    await this.writeConfig(config);
    return { name, enabled };
  }

  async remove({ name }) {
    const config = await this.readConfig();
    if (!Object.hasOwn(config.mcpServers, name)) throw Error('连接器不存在：' + name);
    delete config.mcpServers[name];
    await this.writeConfig(config);
    return { name, removed: true };
  }

  async handle(b) {
    switch (b?.op) {
      case 'list': return this.list();
      case 'installPreset': return this.installPreset(b);
      case 'saveCustom': return this.saveCustom(b);
      case 'importJson': return this.importJson(b);
      case 'importExternal': return this.importExternal(b);
      case 'toggle': return this.toggle(b);
      case 'remove': return this.remove(b);
      default: throw Error('未知的连接器操作');
    }
  }
}
