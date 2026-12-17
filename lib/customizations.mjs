import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';

const defaultSnippets = [
  { id: 'builtin-review', title: '深度代码审查', text: '请审查当前工作区的所有改动，按严重程度列出潜在 Bug、边界条件遗漏、安全风险和性能问题，并给出具体修复建议。', builtin: true },
  { id: 'builtin-tests', title: '补全单元测试', text: '请为刚才修改的核心逻辑补充全面的单元测试，覆盖正常路径、异常输入和边界情况，然后运行测试确认全部通过。', builtin: true },
  { id: 'builtin-debug', title: '根因排查', text: '不要急着改代码，请先顺着调用链查明这个问题的根本原因，列出证据和最小修复方案。', builtin: true },
  { id: 'builtin-explain', title: '用大白话讲解架构', text: '请用通俗易懂的方式讲解这个项目的核心模块、数据流向和最关键的几个文件。', builtin: true },
  { id: 'builtin-summary', title: '整理阶段成果', text: '请帮我总结这一阶段完成的功能、已验证的测试结果、以及还有哪些待办或需要注意的风险。', builtin: true },
];

function parseFrontmatter(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k && !out[k]) out[k] = v;
    }
  }
  return out;
}

async function readJsonSafe(file) {
  try {
    const raw = await readFile(file, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

async function writeAtomic(file, content) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, file);
}

export class Customizations {
  constructor(store, { homeDir = os.homedir() } = {}) {
    this.store = store;
    this.db = store.db;
    this.homeDir = homeDir;
    this.settingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS prompt_snippets (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        updated INTEGER NOT NULL
      );
    `);
  }

  ruleTargets(repoPath) {
    const targets = [
      { id: 'global-root-agents', scope: '全局规则（当前生效）', label: '~/.gemini/AGENTS.md', file: path.join(this.homeDir, '.gemini', 'AGENTS.md') },
      { id: 'global-root-gemini', scope: '全局规则', label: '~/.gemini/GEMINI.md', file: path.join(this.homeDir, '.gemini', 'GEMINI.md') },
      { id: 'global-agents', scope: '全局规则', label: '~/.gemini/config/AGENTS.md', file: path.join(this.homeDir, '.gemini', 'config', 'AGENTS.md') },
      { id: 'global-gemini', scope: '全局规则', label: '~/.gemini/config/GEMINI.md', file: path.join(this.homeDir, '.gemini', 'config', 'GEMINI.md') },
      { id: 'claude-global', scope: 'Claude Code', label: '~/.claude/CLAUDE.md', file: path.join(this.homeDir, '.claude', 'CLAUDE.md') },
      { id: 'codex-global', scope: 'Codex', label: '~/.codex/AGENTS.md', file: path.join(this.homeDir, '.codex', 'AGENTS.md') },
    ];
    if (repoPath) {
      targets.push(
        { id: 'repo-agents', scope: '当前项目', label: 'AGENTS.md', file: path.join(repoPath, 'AGENTS.md') },
        { id: 'repo-gemini', scope: '当前项目', label: 'GEMINI.md', file: path.join(repoPath, 'GEMINI.md') },
      );
    }
    return targets;
  }

  async listRules(repoPath) {
    const targets = this.ruleTargets(repoPath);
    const items = await Promise.all(targets.map(async t => {
      const info = await stat(t.file).catch(() => null);
      return { ...t, exists: Boolean(info?.isFile()), size: info?.isFile() ? info.size : 0 };
    }));
    // Also discover .agents/rules/*.md inside the project
    if (repoPath) {
      const rulesDir = path.join(repoPath, '.agents', 'rules');
      const entries = await readdir(rulesDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isFile() || !/\.md$/i.test(e.name)) continue;
        const full = path.join(rulesDir, e.name);
        const info = await stat(full).catch(() => null);
        items.push({
          id: 'repo-rule:' + e.name,
          scope: '项目规则目录',
          label: '.agents/rules/' + e.name,
          file: full,
          exists: true,
          size: info?.size || 0,
        });
      }
    }
    return items;
  }

  resolveRule(ruleId, repoPath) {
    const known = this.ruleTargets(repoPath).find(t => t.id === ruleId);
    if (known) return known;
    if (repoPath && typeof ruleId === 'string' && ruleId.startsWith('repo-rule:')) {
      const name = ruleId.slice('repo-rule:'.length);
      if (/^[\p{L}\p{N} _.-]+\.md$/iu.test(name)) {
        return { id: ruleId, scope: '项目规则目录', label: '.agents/rules/' + name, file: path.join(repoPath, '.agents', 'rules', name) };
      }
    }
    throw Error('无效的规则文件标识');
  }

  async readRule(ruleId, repoPath) {
    const target = this.resolveRule(ruleId, repoPath);
    const content = await readFile(target.file, 'utf8').catch(e => {
      if (e.code === 'ENOENT') return '';
      throw e;
    });
    return { ...target, content };
  }

  async saveRule(ruleId, content, repoPath) {
    if (typeof content !== 'string' || content.length > 512 * 1024) throw Error('规则内容超出长度限制');
    const target = this.resolveRule(ruleId, repoPath);
    await writeAtomic(target.file, content);
    return { ...target, saved: true, size: Buffer.byteLength(content, 'utf8') };
  }

  async listSkills(repoPath) {
    const roots = [
      { scope: '用户全局 (.agents)', dir: path.join(this.homeDir, '.agents', 'skills') },
      { scope: '用户全局 (.gemini)', dir: path.join(this.homeDir, '.gemini', 'config', 'skills') },
    ];
    if (repoPath) roots.unshift({ scope: '当前项目', dir: path.join(repoPath, '.agents', 'skills') });
    const skills = [];
    for (const root of roots) {
      const dirs = await readdir(root.dir, { withFileTypes: true }).catch(() => []);
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const skillFile = path.join(root.dir, d.name, 'SKILL.md');
        const content = await readFile(skillFile, 'utf8').catch(() => null);
        if (content == null) continue;
        const meta = parseFrontmatter(content);
        skills.push({
          name: meta.name || d.name,
          description: meta.description || '',
          scope: root.scope,
          file: skillFile,
          preview: content.slice(0, 6000),
        });
      }
    }
    return skills;
  }

  async listHooks(repoPath) {
    const files = [
      { scope: '用户全局', file: path.join(this.homeDir, '.gemini', 'config', 'hooks.json') },
    ];
    if (repoPath) files.unshift({ scope: '当前项目', file: path.join(repoPath, '.agents', 'hooks.json') });
    const hooks = [];
    for (const item of files) {
      const data = await readJsonSafe(item.file).catch(() => null);
      if (!data || !Object.keys(data).length) continue;
      hooks.push({ scope: item.scope, file: item.file, data });
    }
    return hooks;
  }

  async readPermissions() {
    const settings = await readJsonSafe(this.settingsPath);
    const perms = settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {};
    return {
      settingsPath: this.settingsPath,
      allowNonWorkspaceAccess: settings.allowNonWorkspaceAccess !== false,
      allow: Array.isArray(perms.allow) ? perms.allow.map(String) : [],
      ask: Array.isArray(perms.ask) ? perms.ask.map(String) : [],
      deny: Array.isArray(perms.deny) ? perms.deny.map(String) : [],
    };
  }

  async savePermissions({ allowNonWorkspaceAccess, allow, ask, deny }) {
    const settings = await readJsonSafe(this.settingsPath);
    if (typeof allowNonWorkspaceAccess === 'boolean') settings.allowNonWorkspaceAccess = allowNonWorkspaceAccess;
    const clean = list => Array.isArray(list) ? [...new Set(list.map(x => String(x).trim()).filter(Boolean))] : [];
    const nextPerms = {
      ...(settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {}),
      ...(allow !== undefined ? { allow: clean(allow) } : {}),
      ...(ask !== undefined ? { ask: clean(ask) } : {}),
      ...(deny !== undefined ? { deny: clean(deny) } : {}),
    };
    settings.permissions = nextPerms;
    await writeAtomic(this.settingsPath, JSON.stringify(settings, null, 2) + '\n');
    return this.readPermissions();
  }

  listSnippets() {
    const custom = this.db.prepare('SELECT id, title, text, updated FROM prompt_snippets ORDER BY updated DESC, rowid DESC')
      .all().map(r => ({ ...r, builtin: false }));
    return [...custom, ...defaultSnippets];
  }

  saveSnippet({ id, title, text }) {
    if (typeof title !== 'string' || !title.trim() || title.length > 100) throw Error('模板标题需在 1 至 100 字之间');
    if (typeof text !== 'string' || !text.trim() || text.length > 50_000) throw Error('模板内容需在 1 至 50000 字之间');
    const key = typeof id === 'string' && id && !id.startsWith('builtin-') ? id : randomUUID();
    this.db.prepare('INSERT INTO prompt_snippets(id, title, text, updated) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, text=excluded.text, updated=excluded.updated')
      .run(key, title.trim(), text.trim(), Date.now());
    return { id: key };
  }

  deleteSnippet(id) {
    if (typeof id !== 'string' || id.startsWith('builtin-')) throw Error('内置模板不可删除');
    this.db.prepare('DELETE FROM prompt_snippets WHERE id=?').run(id);
    return { deleted: true };
  }

  async handle(b) {
    const repoPath = b.repoId ? this.store.repo(b.repoId).path : null;
    switch (b?.op) {
      case 'overview': {
        const [rules, skills, hooks, permissions] = await Promise.all([
          this.listRules(repoPath),
          this.listSkills(repoPath),
          this.listHooks(repoPath),
          this.readPermissions(),
        ]);
        return { rules, skills, hooks, permissions, snippets: this.listSnippets() };
      }
      case 'readRule': return this.readRule(b.ruleId, repoPath);
      case 'saveRule': return this.saveRule(b.ruleId, b.content, repoPath);
      case 'savePermissions': return this.savePermissions(b);
      case 'listSnippets': return { snippets: this.listSnippets() };
      case 'saveSnippet': return this.saveSnippet(b);
      case 'deleteSnippet': return this.deleteSnippet(b.id);
      default: throw Error('未知的定制管理操作');
    }
  }
}
