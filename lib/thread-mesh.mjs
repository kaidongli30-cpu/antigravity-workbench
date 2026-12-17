import { randomUUID } from 'node:crypto';
import { defaultModel } from './model-catalog.mjs';

const maxAutoCallbackDepth = 4;

export function resolveModelAlias(models, requested, fallback) {
  const available = (models || []).filter(m => m.available);
  if (!available.length) throw Error('当前没有可用模型');
  const raw = typeof requested === 'string' ? requested.trim() : '';
  if (!raw) {
    return available.find(m => m.id === fallback) || available.find(m => m.id === defaultModel(available)) || available[0];
  }
  const low = raw.toLowerCase();
  // 1. Exact ID or display name
  const exact = available.find(m => m.id.toLowerCase() === low || m.name.toLowerCase() === low);
  if (exact) return exact;
  // 2. Family/base match (e.g. "hydrogen", "gemini-4-hydrogen", "carbon", "neon")
  const familyMatches = available.filter(m =>
    m.base.toLowerCase() === low ||
    m.family.toLowerCase() === low ||
    m.id.toLowerCase().includes(low) ||
    m.name.toLowerCase().includes(low)
  );
  if (familyMatches.length) {
    // Prefer medium -> low -> high -> first available for fast subagent execution
    return familyMatches.find(m => m.effort === 'medium')
      || familyMatches.find(m => m.effort === 'low')
      || familyMatches.find(m => m.effort === 'high')
      || familyMatches[0];
  }
  throw Error(`找不到匹配的可用模型「${raw}」。可用模型：` + available.map(m => m.id).join('、'));
}

export class ThreadMesh {
  constructor(store, chats, notify, models) {
    this.store = store;
    this.db = store.db;
    this.chats = chats;
    this.notify = notify;
    this.models = models;
    this.pendingCallbacks = new Map(); // childThreadId -> { parentThreadId, depth, title, model }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS thread_links (
        threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        parentThreadId TEXT REFERENCES threads(id) ON DELETE SET NULL,
        role TEXT NOT NULL DEFAULT '',
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thread_links_parent ON thread_links(parentThreadId, createdAt);
    `);
  }

  link(threadId, parentThreadId, role = '') {
    if (parentThreadId && parentThreadId === threadId) throw Error('对话不能以自己作为父对话');
    if (parentThreadId) this.store.thread(parentThreadId);
    this.db.prepare(`
      INSERT INTO thread_links(threadId, parentThreadId, role, createdAt)
      VALUES (?,?,?,?)
      ON CONFLICT(threadId) DO UPDATE SET parentThreadId=excluded.parentThreadId, role=excluded.role
    `).run(threadId, parentThreadId || null, String(role || '').slice(0, 60), Date.now());
  }

  meta(threadId) {
    const row = this.db.prepare('SELECT parentThreadId, role, createdAt FROM thread_links WHERE threadId=?').get(threadId);
    return row ? { parentThreadId: row.parentThreadId || null, role: row.role || '', createdAt: row.createdAt } : { parentThreadId: null, role: '' };
  }

  allLinks() {
    return new Map(
      this.db.prepare('SELECT threadId, parentThreadId, role FROM thread_links').all()
        .map(r => [r.threadId, { parentThreadId: r.parentThreadId || null, role: r.role || '' }])
    );
  }

  enrichThreads(threads) {
    const links = this.allLinks();
    return threads.map(t => {
      const link = links.get(t.id);
      const runtime = this.chats.live.get(t.id);
      const row = this.store.thread(t.id);
      return {
        ...t,
        parentThreadId: link?.parentThreadId || null,
        role: link?.role || '',
        model: row.model,
        busy: Boolean(runtime?.busy),
        pendingPermissions: runtime?.permissions?.size || 0,
      };
    });
  }

  childrenOf(parentThreadId) {
    const rows = this.db.prepare('SELECT threadId, role FROM thread_links WHERE parentThreadId=? ORDER BY createdAt').all(parentThreadId);
    return rows.map(({ threadId, role }) => {
      try {
        const t = this.store.thread(threadId);
        const runtime = this.chats.live.get(threadId);
        return {
          id: t.id,
          title: t.title,
          model: t.model,
          repoId: t.repoId,
          role,
          busy: Boolean(runtime?.busy),
          updated: t.updated,
        };
      } catch { return null; }
    }).filter(Boolean);
  }

  async listModels() {
    const models = await this.models();
    return models.filter(m => m.available).map(m => ({
      id: m.id, name: m.name, family: m.family, base: m.base, effort: m.effort,
    }));
  }

  listThreads({ repoId = undefined, parentThreadId = undefined } = {}) {
    const links = this.allLinks();
    return this.store.threads()
      .map(t => {
        const full = this.store.thread(t.id);
        const link = links.get(t.id);
        const runtime = this.chats.live.get(t.id);
        return {
          id: full.id,
          title: full.title,
          repoId: full.repoId,
          model: full.model,
          mode: full.mode,
          auto: full.auto,
          parentThreadId: link?.parentThreadId || null,
          role: link?.role || '',
          busy: Boolean(runtime?.busy),
          updated: full.updated,
        };
      })
      .filter(t => (repoId === undefined || t.repoId === repoId) && (parentThreadId === undefined || t.parentThreadId === parentThreadId));
  }

  readThread(targetThreadId, { limit = 10 } = {}) {
    const row = this.store.thread(targetThreadId);
    const meta = this.meta(targetThreadId);
    const runtime = this.chats.live.get(targetThreadId);
    const n = Math.max(1, Math.min(40, Number(limit) || 10));
    const all = this.store.messages(targetThreadId);
    const recent = all.slice(-n).map(m => {
      if (m.type === 'tool') {
        return { id: m.id, type: 'tool', title: m.title || m.name, status: m.status, elapsed: m.elapsed };
      }
      const text = typeof m.text === 'string' && m.text.length > 2000 ? m.text.slice(0, 2000) + '…（已截断）' : (m.text || '');
      return {
        id: m.id,
        type: m.type,
        text,
        ...(m.fromThread ? { fromThread: m.fromThread } : {}),
        ...(m.steered ? { steered: true } : {}),
      };
    });
    return {
      id: row.id,
      title: row.title,
      repoId: row.repoId,
      model: row.model,
      mode: row.mode,
      parentThreadId: meta.parentThreadId,
      role: meta.role,
      busy: Boolean(runtime?.busy),
      totalMessages: all.length,
      children: this.childrenOf(targetThreadId),
      recentMessages: recent,
    };
  }

  async spawnChild({
    parentThreadId,
    title = '',
    prompt = '',
    model = '',
    role = '',
    mode = null,
    auto = null,
    notifyParent = true,
    callbackDepth = 0,
  }) {
    const parent = this.store.thread(parentThreadId);
    const availableModels = await this.models();
    const chosen = resolveModelAlias(availableModels, model, parent.model);
    const childMode = ['plan', 'build', 'accept-edits'].includes(mode) ? mode : (parent.mode || 'build');
    const childAuto = typeof auto === 'boolean' ? auto : (childMode === 'build' ? true : parent.auto);
    const cleanRole = String(role || '').trim().slice(0, 60);
    const cleanTitle = (String(title || '').trim() || (cleanRole ? `${cleanRole} · ${chosen.family}` : `子会话 · ${chosen.family}`)).slice(0, 200);

    const childId = this.store.newThread(parent.repoId, null, cleanTitle, chosen.id, childMode, childAuto);
    this.link(childId, parent.id, cleanRole);
    this.notify({ kind: 'state', threadId: childId });
    this.chats.change(parent.id);

    let started = false;
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    if (cleanPrompt) {
      if (notifyParent && callbackDepth < maxAutoCallbackDepth) {
        this.pendingCallbacks.set(childId, {
          parentThreadId: parent.id,
          depth: callbackDepth + 1,
          title: cleanTitle,
          model: chosen.name,
        });
      }
      const header = `[由父对话「${parent.title}」(${parent.id}) 派发的子会话任务${cleanRole ? ' · 角色：' + cleanRole : ''}]\n完成后你的结果会自动汇报给父对话；执行途中也可以随时用 workbench_send_message 给父对话同步重要进展或提问。\n\n`;
      await this.chats.send(childId, {
        text: header + cleanPrompt,
        fromThread: { id: parent.id, title: parent.title, relation: 'parent' },
      });
      started = true;
    }

    return {
      threadId: childId,
      parentThreadId: parent.id,
      title: cleanTitle,
      model: chosen.id,
      modelName: chosen.name,
      role: cleanRole,
      repoId: parent.repoId,
      started,
    };
  }

  async sendMessage({
    senderThreadId = null,
    targetThreadId,
    message,
    delivery = 'steer',
    relation = null,
  }) {
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text || text.length > 200_000) throw Error('消息内容需在 1 至 200000 字之间');
    if (typeof targetThreadId !== 'string' || !targetThreadId.trim()) throw Error('缺少目标对话 ID');
    if (senderThreadId && senderThreadId === targetThreadId) throw Error('不能向当前对话自己发送跨对话消息');

    const target = this.store.thread(targetThreadId);
    let fromThread = null;
    let payloadText = text;
    if (senderThreadId) {
      const sender = this.store.thread(senderThreadId);
      const targetMeta = this.meta(targetThreadId);
      const senderMeta = this.meta(senderThreadId);
      const inferredRelation = relation
        || (targetMeta.parentThreadId === sender.id ? 'parent'
          : senderMeta.parentThreadId === target.id ? 'child'
          : 'peer');
      fromThread = { id: sender.id, title: sender.title, relation: inferredRelation };
      const relLabel = inferredRelation === 'parent' ? '父对话' : inferredRelation === 'child' ? '子会话' : '其他对话';
      payloadText = `[来自${relLabel}「${sender.title}」(${sender.id}) 的消息]\n${text}`;
    }

    const mode = delivery === 'queue' ? 'queue' : 'steer';
    const result = await this.chats.send(target.id, { text: payloadText, delivery: mode, fromThread });
    return {
      ok: true,
      targetThreadId: target.id,
      targetTitle: target.title,
      delivery: result.steered ? 'steered' : result.queued ? 'queued' : 'sent',
    };
  }

  stopThread(targetThreadId) {
    this.store.thread(targetThreadId);
    this.chats.stop(targetThreadId);
    return { ok: true, targetThreadId };
  }

  postUpdate({ threadId, message }) {
    if (typeof threadId !== 'string' || !threadId.trim()) throw Error('缺少当前对话 ID');
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text || text.length > 4000) throw Error('进度播报需在 1 至 4000 字之间');
    this.store.thread(threadId);
    const saved = this.chats.message(threadId, 'text', text, { progress: true });
    return { ok: true, messageId: saved.id };
  }

  onThreadFinished(childThreadId) {
    const cb = this.pendingCallbacks.get(childThreadId);
    if (!cb) return;
    this.pendingCallbacks.delete(childThreadId);
    let childRow, parentRow;
    try {
      childRow = this.store.thread(childThreadId);
      parentRow = this.store.thread(cb.parentThreadId);
    } catch { return; }

    const msgs = this.store.messages(childThreadId);
    const lastText = msgs.findLast(m => m.type === 'text' && m.text?.trim())?.text?.trim()
      || msgs.findLast(m => m.type === 'notice' && m.text?.trim())?.text?.trim()
      || '（子会话已结束，未输出文字回复）';
    const summary = lastText.length > 3500 ? lastText.slice(0, 3500) + '\n…（内容较长，可调用 workbench_read_thread 查看完整记录）' : lastText;

    const report = `子会话「${childRow.title}」（模型：${cb.model}）已完成任务，最新回复如下：\n\n${summary}`;
    this.sendMessage({
      senderThreadId: childThreadId,
      targetThreadId: parentRow.id,
      message: report,
      delivery: 'steer',
      relation: 'child',
    }).catch(() => {});
  }

  async handleBridge(op, payload, callerThreadId) {
    switch (op) {
      case 'listModels': return { models: await this.listModels() };
      case 'listThreads': return { currentThreadId: callerThreadId || null, threads: this.listThreads(payload || {}) };
      case 'readThread': return this.readThread(payload?.threadId || payload?.targetThreadId, { limit: payload?.limit });
      case 'spawnChild': return this.spawnChild({ ...payload, parentThreadId: payload?.parentThreadId || callerThreadId });
      case 'sendMessage': return this.sendMessage({ ...payload, senderThreadId: callerThreadId || payload?.senderThreadId || null });
      case 'stopThread': return this.stopThread(payload?.threadId || payload?.targetThreadId);
      case 'postUpdate': return this.postUpdate({ threadId: payload?.threadId || callerThreadId, message: payload?.message });
      default: throw Error('未知的跨对话桥接操作：' + op);
    }
  }
}
