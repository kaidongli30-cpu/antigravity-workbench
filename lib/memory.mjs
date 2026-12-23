import { randomUUID } from 'node:crypto';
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

export class MemoryBank {
  constructor({
    memoryDir = process.env.WORKBENCH_MEMORY_DIR || path.join(os.homedir(), '.gemini', 'memory'),
    homeDir = os.homedir(),
    onChanged = () => {},
  } = {}) {
    this.memoryDir = path.resolve(memoryDir);
    this.homeDir = path.resolve(homeDir);
    this.onChanged = onChanged;
    this.state = this.#readFromDisk();
  }

  indexFile() {
    return path.join(this.memoryDir, 'index.json');
  }

  markdownFile() {
    return path.join(this.memoryDir, 'MEMORY.md');
  }

  #readFromDisk() {
    const file = this.indexFile();
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return { version: 1, autoInject: true, entries: [] };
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
        version: 1,
        autoInject: parsed?.autoInject !== false,
        entries,
      };
    } catch {
      return { version: 1, autoInject: true, entries: [] };
    }
  }

  #writeToDisk() {
    mkdirSync(this.memoryDir, { recursive: true });
    const file = this.indexFile();
    const payload = JSON.stringify(this.state, null, 2);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, payload, 'utf8');
    try {
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, payload, 'utf8');
    }
    writeFileSync(this.markdownFile(), this.renderMarkdown(), 'utf8');
  }

  renderMarkdown() {
    const lines = [
      '# Antigravity 全局跨对话记忆',
      '',
      `> 自动载入新对话：${this.state.autoInject ? '已开启' : '已关闭'} · 共 ${this.state.entries.length} 条记忆`,
      '',
    ];
    for (const scope of ['personal', 'preference', 'work']) {
      const group = this.state.entries.filter(e => e.scope === scope);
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
    this.state = this.#readFromDisk();
    return this.state;
  }

  autoInjectEnabled() {
    return this.state.autoInject !== false && this.state.entries.length > 0;
  }

  setAutoInject(enabled) {
    this.state.autoInject = Boolean(enabled);
    this.#writeToDisk();
    this.onChanged();
    return this.list();
  }

  summary() {
    const entries = this.state.entries;
    return {
      autoInject: this.state.autoInject !== false,
      total: entries.length,
      pinned: entries.filter(e => e.pinned).length,
      personal: entries.filter(e => e.scope === 'personal').length,
      preference: entries.filter(e => e.scope === 'preference').length,
      work: entries.filter(e => e.scope === 'work').length,
    };
  }

  list({ scope = '', query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const list = this.state.entries
      .filter(e => !scope || scope === 'all' || e.scope === scope)
      .filter(e => {
        if (!q) return true;
        const hay = `${e.title}\n${e.summary}\n${e.content}\n${e.tags.join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    return {
      autoInject: this.state.autoInject !== false,
      memoryDir: this.memoryDir,
      markdownPath: this.markdownFile(),
      counts: this.summary(),
      entries: list,
    };
  }

  search({ query = '', scope = '', limit = 15 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const scored = [];
    for (const e of this.state.entries) {
      if (scope && validScopes.has(scope) && e.scope !== scope) continue;
      if (!terms.length) {
        scored.push({ entry: e, score: e.pinned ? 10 : 1 });
        continue;
      }
      const titleL = e.title.toLowerCase();
      const summaryL = e.summary.toLowerCase();
      const contentL = e.content.toLowerCase();
      const tagsL = e.tags.join(' ').toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (titleL.includes(term)) score += 6;
        if (tagsL.includes(term)) score += 4;
        if (summaryL.includes(term)) score += 3;
        if (contentL.includes(term)) score += 2;
      }
      if (score > 0) scored.push({ entry: e, score: score + (e.pinned ? 1 : 0) });
    }
    scored.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
    const cap = Math.max(1, Math.min(40, Number(limit) || 15));
    return {
      total: scored.length,
      entries: scored.slice(0, cap).map(({ entry: e }) => ({
        id: e.id,
        scope: e.scope,
        title: e.title,
        summary: e.summary,
        tags: e.tags,
        pinned: e.pinned,
        source: e.source,
        updatedAt: formatDate(e.updatedAt),
      })),
    };
  }

  read({ id, ids } = {}) {
    const wanted = new Set([
      ...(id ? [String(id)] : []),
      ...(Array.isArray(ids) ? ids.map(String) : []),
    ]);
    if (!wanted.size) throw Error('请指定要读取的记忆 ID');
    const found = this.state.entries.filter(e => wanted.has(e.id));
    if (!found.length) throw Error('找不到对应的记忆条目');
    return { entries: found };
  }

  saveEntry(input = {}) {
    const title = cleanText(input.title, 120);
    if (!title) throw Error('记忆标题不能为空');
    const scope = validScopes.has(input.scope) ? input.scope : 'work';
    const content = cleanText(input.content, 12000);
    const summary = cleanText(input.summary, 300) || summarizeBody(content, title);
    if (!content && !summary) throw Error('记忆内容或摘要不能同时为空');
    const tags = normalizeTags(input.tags);
    const source = cleanText(input.source || 'manual', 40) || 'manual';
    const now = Date.now();

    let existing = input.id
      ? this.state.entries.find(e => e.id === String(input.id))
      : this.state.entries.find(e => e.title.toLowerCase() === title.toLowerCase() && e.scope === scope);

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
      this.state.entries.unshift(existing);
    }

    this.#writeToDisk();
    this.onChanged();
    return { entry: existing, counts: this.summary() };
  }

  deleteEntry(id) {
    const before = this.state.entries.length;
    this.state.entries = this.state.entries.filter(e => e.id !== String(id));
    if (this.state.entries.length === before) throw Error('找不到这条记忆');
    this.#writeToDisk();
    this.onChanged();
    return { deleted: true, counts: this.summary() };
  }

  togglePin(id, pinned) {
    const entry = this.state.entries.find(e => e.id === String(id));
    if (!entry) throw Error('找不到这条记忆');
    entry.pinned = typeof pinned === 'boolean' ? pinned : !entry.pinned;
    entry.updatedAt = Date.now();
    this.#writeToDisk();
    this.onChanged();
    return { entry, counts: this.summary() };
  }

  buildBriefing({ maxChars = 6000 } = {}) {
    if (!this.autoInjectEnabled()) return '';
    const entries = this.state.entries;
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

    lines.push('\n提示：需要查详细记忆可调 `workbench_memory_search` / `workbench_memory_read`；若聊到新的长期个人背景、沟通偏好或重要跨项目工作进展，可调用 `workbench_memory_save` 沉淀下来（随口闲聊和临时一次性细节不用存）。');
    lines.push('</workbench_global_memory>');

    let text = lines.join('\n');
    if (text.length > maxChars) {
      // Compact fallback: keep summaries only for pinned entries so context never bloats.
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
    return text;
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
    // 1. Codex memories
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

    // 2. Claude project memories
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

  importExternal({ filePaths = [], scope = 'work', pinned = false } = {}) {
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
      });
      imported.push(entry);
    }
    return { importedCount: imported.length, entries: imported, counts: this.summary() };
  }

  handle(b) {
    switch (b?.op) {
      case 'list': return this.list({ scope: b.scope, query: b.query });
      case 'save': return this.saveEntry(b.entry || b);
      case 'delete': return this.deleteEntry(b.id);
      case 'togglePin': return this.togglePin(b.id, b.pinned);
      case 'setAutoInject': return this.setAutoInject(b.enabled);
      case 'discoverExternal': return this.discoverExternal();
      case 'importExternal': return this.importExternal(b);
      default: throw Error('未知的记忆操作');
    }
  }

  handleBridge(op, payload = {}) {
    switch (op) {
      case 'memorySearch': return this.search(payload);
      case 'memoryRead': return this.read(payload);
      case 'memorySave': return this.saveEntry({ ...payload, source: payload.source || 'agent' });
      case 'memoryDelete': return this.deleteEntry(payload.id);
      default: return null;
    }
  }
}
