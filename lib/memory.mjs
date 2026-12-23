import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const validScopes = new Set(['personal', 'preference', 'work']);
const scopeLabels = {
  personal: '个人与生活',
  preference: '沟通与偏好',
  work: '跨项目工作',
};

function cleanText(value, maxLen = 8000) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function normalizeTags(tags) {
  const list = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(/[,，、\s]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const t = String(raw || '').trim().slice(0, 40);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

function stripFrontmatter(md) {
  const text = String(md || '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!match) return { meta: {}, body: text.trim() };
  const meta = {};
  for (const line of match[1].split('\n')) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.+)$/.exec(line.trim());
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: text.slice(match[0].length).trim() };
}

function summarizeBody(body, fallback = '') {
  if (fallback) return cleanText(fallback, 240);
  const first = String(body || '')
    .split('\n')
    .map(l => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .find(Boolean);
  return cleanText(first || '无摘要', 240);
}

function formatDate(ts) {
  try {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  } catch {
    return '';
  }
}

function normalizePath(p) {
  if (!p) return '';
  return path.resolve(String(p)).replace(/[\\/]+$/, (m, offset, str) => (offset <= 2 && /^[a-zA-Z]:/.test(str) ? '\\' : ''));
}

export function toClaudeProjectSlug(projectPath) {
  return normalizePath(projectPath).replace(/[^a-zA-Z0-9]/g, '-');
}

function projectStorageKey(projectPath) {
  const norm = normalizePath(projectPath);
  const base = path.basename(norm).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').slice(0, 40) || 'project';
  const hash = createHash('sha1').update(norm.toLowerCase()).digest('hex').slice(0, 10);
  return `${base}-${hash}`;
}

function isDriveRoot(p) {
  const norm = normalizePath(p);
  return /^[a-zA-Z]:\\?$/.test(norm) || norm === '/' || norm === '';
}

function parentCandidates(projectPath) {
  const out = [];
  let cur = normalizePath(projectPath);
  while (cur) {
    out.push(cur);
    if (isDriveRoot(cur)) break;
    const next = normalizePath(path.dirname(cur));
    if (!next || next === cur || isDriveRoot(next)) break;
    cur = next;
  }
  return out;
}

export class MemoryBank {
  #claudeIndexCache = null;
  #claudeIndexAt = 0;

  constructor({
    memoryDir = process.env.WORKBENCH_MEMORY_DIR || path.join(os.homedir(), '.gemini', 'memory'),
    homeDir = os.homedir(),
    onChanged = () => {},
  } = {}) {
    this.memoryDir = path.resolve(memoryDir);
    this.homeDir = path.resolve(homeDir);
    this.onChanged = onChanged;
    this.state = this.#readIndexFile(this.indexFile());
  }

  indexFile() {
    return path.join(this.memoryDir, 'index.json');
  }

  markdownFile() {
    return path.join(this.memoryDir, 'MEMORY.md');
  }

  projectDir(projectPath) {
    if (!projectPath) return null;
    return path.join(this.memoryDir, 'projects', projectStorageKey(projectPath));
  }

  #readIndexFile(file, defaults = { version: 1, autoInject: true, entries: [] }) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return { ...defaults, entries: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const entries = Array.isArray(parsed?.entries) ? parsed.entries.filter(e => e && e.id && e.title).map(e => ({
        id: String(e.id),
        scope: validScopes.has(e.scope) ? e.scope : 'work',
        title: cleanText(e.title, 120),
        summary: cleanText(e.summary || '', 300),
        content: cleanText(e.content || '', 12000),
        tags: normalizeTags(e.tags),
        source: cleanText(e.source || 'manual', 40) || 'manual',
        pinned: Boolean(e.pinned),
        createdAt: Number(e.createdAt) || Date.now(),
        updatedAt: Number(e.updatedAt) || Date.now(),
      })) : [];
      return {
        ...defaults,
        ...parsed,
        version: 1,
        autoInject: parsed?.autoInject !== false,
        entries,
      };
    } catch {
      return { ...defaults, entries: [] };
    }
  }

  #writeAtomic(file, text) {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, 'utf8');
    try {
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, text, 'utf8');
    }
  }

  #writeToDisk() {
    this.#writeAtomic(this.indexFile(), JSON.stringify(this.state, null, 2));
    this.#writeAtomic(this.markdownFile(), this.renderMarkdown(this.state, 'Antigravity 全局跨对话记忆'));
  }

  #readProjectStore(projectPath) {
    const dir = this.projectDir(projectPath);
    if (!dir) return { version: 1, projectPath: '', autoInject: true, entries: [] };
    return this.#readIndexFile(path.join(dir, 'index.json'), {
      version: 1,
      projectPath: normalizePath(projectPath),
      autoInject: true,
      entries: [],
    });
  }

  #writeProjectStore(projectPath, storeState) {
    const dir = this.projectDir(projectPath);
    if (!dir) throw Error('未指定工作区路径');
    const normalized = { ...storeState, projectPath: normalizePath(projectPath) };
    this.#writeAtomic(path.join(dir, 'index.json'), JSON.stringify(normalized, null, 2));
    this.#writeAtomic(
      path.join(dir, 'MEMORY.md'),
      this.renderMarkdown(normalized, `工作区项目记忆 · ${path.basename(normalized.projectPath)}`)
    );
  }

  renderMarkdown(storeState = this.state, heading = 'Antigravity 全局跨对话记忆') {
    const lines = [
      `# ${heading}`,
      '',
      `> 自动载入新对话：${storeState.autoInject !== false ? '已开启' : '已关闭'} · 共 ${storeState.entries.length} 条记忆`,
      '',
    ];
    for (const scope of ['personal', 'preference', 'work']) {
      const group = storeState.entries.filter(e => e.scope === scope);
      if (!group.length) continue;
      lines.push(`## ${scopeLabels[scope]}`, '');
      for (const e of group) {
        const pinMark = e.pinned ? '★ ' : '';
        lines.push(`### ${pinMark}${e.title}`);
        lines.push(`- 编号：\`${e.id}\` · 来源：${e.source} · 更新：${formatDate(e.updatedAt)}${e.tags.length ? ' · 标签：' + e.tags.join('、') : ''}`);
        if (e.summary) lines.push(`- 摘要：${e.summary}`);
        if (e.content) lines.push('', e.content);
        lines.push('');
      }
    }
    return lines.join('\n').trim() + '\n';
  }

  reload() {
    this.state = this.#readIndexFile(this.indexFile());
    this.#claudeIndexCache = null;
    return this.state;
  }

  #getClaudeProjectCatalog() {
    const now = Date.now();
    if (this.#claudeIndexCache && now - this.#claudeIndexAt < 15_000) return this.#claudeIndexCache;
    const catalog = [];
    const root = path.join(this.homeDir, '.claude', 'projects');
    if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const projDir = path.join(root, dir.name);
        const memDir = path.join(projDir, 'memory');
        if (!statSync(memDir, { throwIfNoEntry: false })?.isDirectory()) continue;
        const mdFiles = readdirSync(memDir, { withFileTypes: true })
          .filter(f => f.isFile() && f.name.toLowerCase().endsWith('.md'))
          .map(f => f.name);
        if (!mdFiles.length) continue;
        let recordedCwd = '';
        try {
          const jsonl = readdirSync(projDir, { withFileTypes: true }).find(f => f.isFile() && f.name.endsWith('.jsonl'));
          if (jsonl) {
            const head = readFileSync(path.join(projDir, jsonl.name), 'utf8').slice(0, 8192);
            const m = /"cwd"\s*:\s*"([^"]+)"/.exec(head);
            if (m) recordedCwd = normalizePath(m[1].replace(/\\\\/g, '\\'));
          }
        } catch {}
        catalog.push({
          slug: dir.name,
          memDir,
          recordedCwd,
          fileCount: mdFiles.length,
        });
      }
    }
    this.#claudeIndexCache = catalog;
    this.#claudeIndexAt = now;
    return catalog;
  }

  resolveClaudeProjectMemory(projectPath) {
    if (!projectPath) return null;
    const catalog = this.#getClaudeProjectCatalog();
    if (!catalog.length) return null;
    const candidates = parentCandidates(projectPath);
    for (const cand of candidates) {
      const slug = toClaudeProjectSlug(cand).toLowerCase();
      const bySlug = catalog.find(c => c.slug.toLowerCase() === slug);
      if (bySlug) return { ...bySlug, matchedPath: cand };
      const byCwd = catalog.find(c => c.recordedCwd && c.recordedCwd.toLowerCase() === cand.toLowerCase());
      if (byCwd) return { ...byCwd, matchedPath: cand };
    }
    return null;
  }

  readClaudeProjectEntries(projectPath) {
    const linked = this.resolveClaudeProjectMemory(projectPath);
    if (!linked) return { linked: null, indexMarkdown: '', entries: [] };
    let indexMarkdown = '';
    const entries = [];
    for (const file of readdirSync(linked.memDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.toLowerCase().endsWith('.md')) continue;
      const full = path.join(linked.memDir, file.name);
      const st = statSync(full, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      const raw = readFileSync(full, 'utf8');
      if (file.name.toLowerCase() === 'memory.md') {
        indexMarkdown = cleanText(raw, 12000);
        continue;
      }
      const { meta, body } = stripFrontmatter(raw);
      const id = 'claude:' + file.name;
      entries.push({
        id,
        fileName: file.name,
        filePath: full,
        layer: 'project',
        readOnly: true,
        scope: meta.type === 'user' ? 'personal' : meta.type === 'feedback' ? 'preference' : 'work',
        title: cleanText(meta.name || file.name.replace(/\.md$/i, ''), 120),
        summary: summarizeBody(body, meta.description),
        content: cleanText(body, 12000),
        tags: ['Claude项目记忆'],
        source: 'claude-live',
        pinned: false,
        createdAt: st.birthtimeMs || st.mtimeMs,
        updatedAt: st.mtimeMs,
      });
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      linked: {
        memDir: linked.memDir,
        matchedPath: linked.matchedPath,
        slug: linked.slug,
        fileCount: entries.length + (indexMarkdown ? 1 : 0),
      },
      indexMarkdown,
      entries,
    };
  }

  autoInjectEnabled(projectPath = null) {
    if (this.state.autoInject === false) return false;
    if (this.state.entries.length > 0) return true;
    if (projectPath) {
      const pStore = this.#readProjectStore(projectPath);
      if (pStore.entries.length > 0) return true;
      if (this.resolveClaudeProjectMemory(projectPath)) return true;
    }
    return false;
  }

  setAutoInject(enabled) {
    this.state.autoInject = Boolean(enabled);
    this.#writeToDisk();
    this.onChanged();
    return this.list();
  }

  summary(repos = []) {
    const entries = this.state.entries;
    const projects = {};
    for (const r of repos || []) {
      if (!r?.id || !r?.path) continue;
      const localCount = this.#readProjectStore(r.path).entries.length;
      const claude = this.resolveClaudeProjectMemory(r.path);
      const claudeCount = claude ? Math.max(0, claude.fileCount - (statSync(path.join(claude.memDir, 'MEMORY.md'), { throwIfNoEntry: false })?.isFile() ? 1 : 0)) : 0;
      projects[r.id] = {
        local: localCount,
        claude: claudeCount,
        total: localCount + claudeCount,
        claudeDir: claude?.memDir || null,
      };
    }
    return {
      autoInject: this.state.autoInject !== false,
      total: entries.length,
      pinned: entries.filter(e => e.pinned).length,
      personal: entries.filter(e => e.scope === 'personal').length,
      preference: entries.filter(e => e.scope === 'preference').length,
      work: entries.filter(e => e.scope === 'work').length,
      projects,
    };
  }

  list({ scope = '', query = '', projectPath = null } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const filterFn = e => {
      if (scope && scope !== 'all' && e.scope !== scope) return false;
      if (!q) return true;
      const hay = `${e.title}\n${e.summary}\n${e.content}\n${(e.tags || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    };
    const entries = this.state.entries
      .filter(filterFn)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      .map(e => ({ ...e, layer: 'global', readOnly: false }));

    let project = null;
    if (projectPath) {
      const pStore = this.#readProjectStore(projectPath);
      const claude = this.readClaudeProjectEntries(projectPath);
      const localEntries = pStore.entries
        .filter(filterFn)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
        .map(e => ({ ...e, layer: 'project', readOnly: false }));
      const claudeEntries = claude.entries.filter(filterFn);
      project = {
        projectPath: normalizePath(projectPath),
        projectName: path.basename(normalizePath(projectPath)),
        markdownPath: path.join(this.projectDir(projectPath), 'MEMORY.md'),
        claudeLinked: claude.linked,
        claudeIndexMarkdown: claude.indexMarkdown,
        localCount: pStore.entries.length,
        claudeCount: claude.entries.length,
        entries: [...localEntries, ...claudeEntries],
      };
    }

    return {
      autoInject: this.state.autoInject !== false,
      memoryDir: this.memoryDir,
      markdownPath: this.markdownFile(),
      counts: this.summary(),
      entries,
      project,
    };
  }

  search({ query = '', scope = '', layer = 'all', projectPath = null, limit = 15 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const pool = [];
    if (layer !== 'project') {
      for (const e of this.state.entries) pool.push({ ...e, layer: 'global' });
    }
    if (layer !== 'global' && projectPath) {
      const pStore = this.#readProjectStore(projectPath);
      for (const e of pStore.entries) pool.push({ ...e, layer: 'project' });
      const claude = this.readClaudeProjectEntries(projectPath);
      for (const e of claude.entries) pool.push(e);
    }

    const scored = [];
    for (const e of pool) {
      if (scope && validScopes.has(scope) && e.scope !== scope) continue;
      if (!terms.length) {
        scored.push({ entry: e, score: (e.pinned ? 10 : 1) + (e.layer === 'project' ? 2 : 0) });
        continue;
      }
      const titleL = e.title.toLowerCase();
      const summaryL = e.summary.toLowerCase();
      const contentL = e.content.toLowerCase();
      const tagsL = (e.tags || []).join(' ').toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (titleL.includes(term)) score += 6;
        if (tagsL.includes(term)) score += 4;
        if (summaryL.includes(term)) score += 3;
        if (contentL.includes(term)) score += 2;
      }
      if (score > 0) scored.push({ entry: e, score: score + (e.pinned ? 1 : 0) + (e.layer === 'project' ? 1 : 0) });
    }
    scored.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
    const cap = Math.max(1, Math.min(40, Number(limit) || 15));
    return {
      total: scored.length,
      entries: scored.slice(0, cap).map(({ entry: e }) => ({
        id: e.id,
        layer: e.layer,
        scope: e.scope,
        title: e.title,
        summary: e.summary,
        tags: e.tags,
        pinned: Boolean(e.pinned),
        source: e.source,
        readOnly: Boolean(e.readOnly),
        updatedAt: formatDate(e.updatedAt),
      })),
    };
  }

  read({ id, ids, projectPath = null } = {}) {
    const wanted = new Set([
      ...(id ? [String(id)] : []),
      ...(Array.isArray(ids) ? ids.map(String) : []),
    ]);
    if (!wanted.size) throw Error('请指定要读取的记忆 ID');
    const pool = [...this.state.entries.map(e => ({ ...e, layer: 'global', readOnly: false }))];
    if (projectPath) {
      const pStore = this.#readProjectStore(projectPath);
      pool.push(...pStore.entries.map(e => ({ ...e, layer: 'project', readOnly: false })));
      const claude = this.readClaudeProjectEntries(projectPath);
      pool.push(...claude.entries);
    }
    const found = pool.filter(e => wanted.has(e.id));
    if (!found.length) throw Error('找不到对应的记忆条目');
    return { entries: found };
  }

  saveEntry(input = {}, { layer = 'global', projectPath = null } = {}) {
    const targetLayer = input.layer === 'project' || layer === 'project' ? 'project' : 'global';
    if (targetLayer === 'project' && !projectPath) throw Error('保存项目记忆需要先打开工作区');
    const title = cleanText(input.title, 120);
    if (!title) throw Error('记忆标题不能为空');
    const scope = validScopes.has(input.scope) ? input.scope : 'work';
    const content = cleanText(input.content, 12000);
    const summary = cleanText(input.summary, 300) || summarizeBody(content, title);
    if (!content && !summary) throw Error('记忆内容或摘要不能同时为空');
    const tags = normalizeTags(input.tags);
    const source = cleanText(input.source || 'manual', 40) || 'manual';
    const now = Date.now();

    const targetState = targetLayer === 'project' ? this.#readProjectStore(projectPath) : this.state;
    const isReadOnlyClaudeId = typeof input.id === 'string' && input.id.startsWith('claude:');
    let existing = input.id && !isReadOnlyClaudeId
      ? targetState.entries.find(e => e.id === String(input.id))
      : targetState.entries.find(e => e.title.toLowerCase() === title.toLowerCase() && e.scope === scope);

    if (existing) {
      existing.scope = scope;
      existing.title = title;
      existing.summary = summary;
      existing.content = content || existing.content;
      if (input.tags !== undefined) existing.tags = tags;
      if (typeof input.pinned === 'boolean') existing.pinned = input.pinned;
      if (input.source) existing.source = source;
      existing.updatedAt = now;
    } else {
      existing = {
        id: randomUUID().slice(0, 8),
        scope,
        title,
        summary,
        content: content || summary,
        tags,
        source,
        pinned: input.pinned === true,
        createdAt: now,
        updatedAt: now,
      };
      targetState.entries.unshift(existing);
    }

    if (targetLayer === 'project') this.#writeProjectStore(projectPath, targetState);
    else this.#writeToDisk();
    this.onChanged();
    return { entry: { ...existing, layer: targetLayer }, counts: this.summary() };
  }

  deleteEntry(id, { layer = 'global', projectPath = null } = {}) {
    if (String(id).startsWith('claude:')) throw Error('Claude 原生项目记忆为只读直连，不能在此删除原文件');
    const targetLayer = layer === 'project' ? 'project' : 'global';
    if (targetLayer === 'project') {
      if (!projectPath) throw Error('缺少项目路径');
      const pStore = this.#readProjectStore(projectPath);
      const before = pStore.entries.length;
      pStore.entries = pStore.entries.filter(e => e.id !== String(id));
      if (pStore.entries.length === before) throw Error('找不到这条项目记忆');
      this.#writeProjectStore(projectPath, pStore);
      this.onChanged();
      return { deleted: true, counts: this.summary() };
    }
    const before = this.state.entries.length;
    this.state.entries = this.state.entries.filter(e => e.id !== String(id));
    if (this.state.entries.length === before) throw Error('找不到这条记忆');
    this.#writeToDisk();
    this.onChanged();
    return { deleted: true, counts: this.summary() };
  }

  togglePin(id, pinned, { layer = 'global', projectPath = null } = {}) {
    if (String(id).startsWith('claude:')) throw Error('Claude 原生项目记忆会通过项目索引自动载入，无需单独置顶');
    const targetLayer = layer === 'project' ? 'project' : 'global';
    const targetState = targetLayer === 'project' ? this.#readProjectStore(projectPath) : this.state;
    const entry = targetState.entries.find(e => e.id === String(id));
    if (!entry) throw Error('找不到这条记忆');
    entry.pinned = typeof pinned === 'boolean' ? pinned : !entry.pinned;
    entry.updatedAt = Date.now();
    if (targetLayer === 'project') this.#writeProjectStore(projectPath, targetState);
    else this.#writeToDisk();
    this.onChanged();
    return { entry: { ...entry, layer: targetLayer }, counts: this.summary() };
  }

  buildBriefing({ projectPath = null, maxChars = 6000, projectMaxChars = 4200 } = {}) {
    if (!this.autoInjectEnabled(projectPath)) return '';
    const sections = [];

    // 1. Global memory briefing
    const entries = this.state.entries;
    if (entries.length) {
      const pinned = entries.filter(e => e.pinned);
      const others = entries.filter(e => !e.pinned);
      const lines = [
        '<workbench_global_memory>',
        '以下是用户在本机 Antigravity 工作台中保存的跨对话全局记忆摘要（请自然融入理解，不要机械复述「我读到了你的记忆」；若与用户本轮最新话语冲突，以本轮最新为准）：',
      ];
      for (const scope of ['personal', 'preference', 'work']) {
        const group = pinned.filter(e => e.scope === scope);
        if (!group.length) continue;
        lines.push(`\n## ${scopeLabels[scope]}`);
        for (const e of group) {
          const block = `- **${e.title}** [id:${e.id}]：${e.summary || ''}${e.content && e.content !== e.summary ? `\n  ${e.content.replace(/\n+/g, '\n  ')}` : ''}`;
          lines.push(block);
        }
      }
      if (others.length) {
        lines.push('\n## 其他已存记忆索引（按需调用 workbench_memory_read 读取详情）');
        for (const e of others.slice(0, 24)) {
          lines.push(`- [${scopeLabels[e.scope]}] ${e.title} [id:${e.id}]：${e.summary}`);
        }
      }
      lines.push('\n提示：需要查详细记忆可调 `workbench_memory_search` / `workbench_memory_read`；若聊到新的长期个人背景、沟通偏好或重要工作进展，可调用 `workbench_memory_save` 沉淀下来（随口闲聊和临时一次性细节不用存）。');
      lines.push('</workbench_global_memory>');

      let text = lines.join('\n');
      if (text.length > maxChars) {
        const compact = [
          '<workbench_global_memory>',
          '以下是用户跨对话全局记忆精简目录（详情请按需调用 workbench_memory_read）：',
        ];
        for (const scope of ['personal', 'preference', 'work']) {
          const group = entries.filter(e => e.scope === scope);
          if (!group.length) continue;
          compact.push(`\n## ${scopeLabels[scope]}`);
          for (const e of group) {
            compact.push(`- ${e.pinned ? '★ ' : ''}${e.title} [id:${e.id}]：${e.summary}`);
          }
        }
        compact.push('\n提示：需要完整内容请调 `workbench_memory_read`；有值得长期记住的新信息可调 `workbench_memory_save`。');
        compact.push('</workbench_global_memory>');
        text = compact.join('\n').slice(0, maxChars);
      }
      sections.push(text);
    }

    // 2. Project-scoped memory briefing (Antigravity local project entries + live Claude Code project memory)
    if (projectPath) {
      const pStore = this.#readProjectStore(projectPath);
      const claude = this.readClaudeProjectEntries(projectPath);
      if (pStore.entries.length || claude.indexMarkdown || claude.entries.length) {
        const pName = path.basename(normalizePath(projectPath));
        const pLines = [
          `<workbench_project_memory project="${pName}" path="${normalizePath(projectPath)}">`,
          `以下是当前工作区「${pName}」的专属项目记忆（仅在此工作区生效；涉及具体专题时，可调 workbench_memory_read 读取对应条目或直接读取对应文件）：`,
        ];
        if (pStore.entries.length) {
          pLines.push('\n## 工作台本项目记忆');
          for (const e of pStore.entries) {
            if (e.pinned) {
              pLines.push(`- **${e.title}** [id:${e.id}]：${e.summary}${e.content && e.content !== e.summary ? `\n  ${e.content.replace(/\n+/g, '\n  ')}` : ''}`);
            } else {
              pLines.push(`- ${e.title} [id:${e.id}]：${e.summary}`);
            }
          }
        }
        if (claude.linked) {
          pLines.push(`\n## 已直连 Claude Code 本项目记忆（目录：${claude.linked.memDir}，共 ${claude.entries.length} 份专题）`);
          if (claude.indexMarkdown) {
            pLines.push(claude.indexMarkdown);
          } else {
            for (const e of claude.entries.slice(0, 40)) {
              pLines.push(`- ${e.title} [id:${e.id}]：${e.summary}`);
            }
          }
        }
        pLines.push('\n提示：要查看某篇 Claude 专题全文，可调用 `workbench_memory_read({ id: "claude:<文件名>.md" })` 或 `workbench_memory_search({ layer: "project", query: "..." })`；要沉淀本项目新结论，调用 `workbench_memory_save({ layer: "project", ... })`。');
        pLines.push('</workbench_project_memory>');
        let pText = pLines.join('\n');
        if (pText.length > projectMaxChars) {
          pText = pText.slice(0, projectMaxChars - 90) + '\n…（索引较长已截断，完整内容请用 workbench_memory_search / workbench_memory_read 查询）\n</workbench_project_memory>';
        }
        sections.push(pText);
      }
    }

    return sections.join('\n\n');
  }

  #allowedExternalRoots() {
    return [
      path.join(this.homeDir, '.codex', 'memories'),
      path.join(this.homeDir, '.codex', 'memories_v2'),
      path.join(this.homeDir, '.claude', 'projects'),
    ].map(p => path.resolve(p));
  }

  #isInsideExternalRoot(targetPath) {
    const resolved = path.resolve(targetPath);
    const low = resolved.toLowerCase();
    return this.#allowedExternalRoots().some(root => {
      const r = root.toLowerCase();
      return low === r || low.startsWith(r + path.sep);
    });
  }

  discoverExternal() {
    const items = [];
    for (const rel of ['memories', 'memories_v2']) {
      const dir = path.join(this.homeDir, '.codex', rel);
      if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const file of ['memory_summary.md', 'MEMORY.md']) {
        const full = path.join(dir, file);
        const st = statSync(full, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const raw = readFileSync(full, 'utf8').slice(0, 600);
        const { meta, body } = stripFrontmatter(raw);
        items.push({
          provider: 'codex',
          project: rel === 'memories_v2' ? 'Codex 记忆 v2' : 'Codex 全局记忆',
          name: file,
          title: meta.name || `Codex · ${file}`,
          preview: summarizeBody(body, meta.description),
          filePath: full,
          size: st.size,
          modifiedAt: st.mtimeMs,
        });
      }
    }

    const claudeProjects = path.join(this.homeDir, '.claude', 'projects');
    if (statSync(claudeProjects, { throwIfNoEntry: false })?.isDirectory()) {
      for (const proj of readdirSync(claudeProjects, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue;
        const memDir = path.join(claudeProjects, proj.name, 'memory');
        if (!statSync(memDir, { throwIfNoEntry: false })?.isDirectory()) continue;
        for (const entry of readdirSync(memDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
          const full = path.join(memDir, entry.name);
          const st = statSync(full, { throwIfNoEntry: false });
          if (!st?.isFile()) continue;
          const raw = readFileSync(full, 'utf8').slice(0, 1200);
          const { meta, body } = stripFrontmatter(raw);
          items.push({
            provider: 'claude',
            project: proj.name,
            name: entry.name,
            title: meta.name || entry.name.replace(/\.md$/i, ''),
            preview: summarizeBody(body, meta.description),
            filePath: full,
            size: st.size,
            modifiedAt: st.mtimeMs,
          });
        }
      }
    }

    items.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return { items };
  }

  importExternal({ filePaths = [], scope = 'work', pinned = false, layer = 'global', projectPath = null } = {}) {
    if (!Array.isArray(filePaths) || !filePaths.length) throw Error('请先选择要导入的记忆文件');
    const imported = [];
    for (const fp of filePaths.slice(0, 30)) {
      const resolved = path.resolve(String(fp || ''));
      if (!this.#isInsideExternalRoot(resolved)) throw Error('只允许从本机 Codex / Claude 记忆目录导入');
      const st = statSync(resolved, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      const raw = readFileSync(resolved, 'utf8');
      const { meta, body } = stripFrontmatter(raw);
      const isCodex = resolved.toLowerCase().includes(`${path.sep}.codex${path.sep}`);
      const baseTitle = meta.name || path.basename(resolved, '.md');
      const inferredScope = validScopes.has(scope)
        ? scope
        : meta.type === 'user'
          ? 'personal'
          : meta.type === 'feedback'
            ? 'preference'
            : 'work';
      const { entry } = this.saveEntry({
        scope: inferredScope,
        title: baseTitle,
        summary: summarizeBody(body, meta.description),
        content: cleanText(body, 10000),
        tags: [isCodex ? 'Codex导入' : 'Claude导入'],
        source: isCodex ? 'codex' : 'claude',
        pinned: Boolean(pinned),
      }, { layer, projectPath });
      imported.push(entry);
    }
    return { importedCount: imported.length, entries: imported, counts: this.summary() };
  }

  handle(b, { projectPath = null } = {}) {
    const layer = b?.layer === 'project' ? 'project' : 'global';
    switch (b?.op) {
      case 'list': return this.list({ scope: b.scope, query: b.query, projectPath });
      case 'save': return this.saveEntry(b.entry || b, { layer, projectPath });
      case 'delete': return this.deleteEntry(b.id, { layer, projectPath });
      case 'togglePin': return this.togglePin(b.id, b.pinned, { layer, projectPath });
      case 'setAutoInject': return this.setAutoInject(b.enabled);
      case 'discoverExternal': return this.discoverExternal();
      case 'importExternal': return this.importExternal({ ...b, layer, projectPath });
      default: throw Error('未知的记忆操作');
    }
  }

  handleBridge(op, payload = {}, { projectPath = null } = {}) {
    switch (op) {
      case 'memorySearch': return this.search({ ...payload, projectPath });
      case 'memoryRead': return this.read({ ...payload, projectPath });
      case 'memorySave': return this.saveEntry({ ...payload, source: payload.source || 'agent' }, { layer: payload.layer || 'global', projectPath });
      case 'memoryDelete': return this.deleteEntry(payload.id, { layer: payload.layer || 'global', projectPath });
      default: return null;
    }
  }
}
