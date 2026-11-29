import {reportedSelection} from './model-catalog.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const chunks = new Map([
  ['agent_message_chunk', 'agent'], ['agent_thought_chunk', 'thought'], ['user_message_chunk', 'user'],
]);
const hasId = id => typeof id === 'string' && id.length > 0;
const own = (value, key) => Object.hasOwn(value, key);

function appendBlock(blocks, block) {
  if (!block) return blocks;
  const last = blocks.at(-1);
  if (block.type === 'text' && last?.type === 'text' &&
      Object.keys(block).length === 2 && Object.keys(last).length === 2) {
    return [...blocks.slice(0, -1), { type: 'text', text: last.text + block.text }];
  }
  return [...blocks, block];
}

// The same reducer builds the live transcript and the isolated replay snapshot.
// IDs on the wire are scoped to one transcript. Anonymous adjacent text chunks
// can be rechunked by the peer on load.
function collect(target, u) {
  let key, item;
  const kind = chunks.get(u.sessionUpdate);
  if (kind) {
    if (hasId(u.messageId)) key = 'message:' + u.messageId;
    else {
      const tail = target.last();
      if (tail?.item.kind === kind && tail.key.startsWith('anon:')) key = tail.key;
    }
    const old = key && target.get(key);
    item = { kind, content: appendBlock(old?.content ?? [], u.content) };
    if (hasId(u.messageId)) item.messageId = u.messageId;
  } else if (u.sessionUpdate === 'session_message' || u.sessionUpdate === 'session_message_chunk') {
    if (!hasId(u.messageId)) return;
    key = 'directed:' + u.messageId;
    item = { kind: 'directed', messageId: u.messageId, ...target.get(key) };
    if (u.sessionUpdate === 'session_message_chunk') item.content = appendBlock(item.content ?? [], u.content);
    else {
      for (const field of ['senderSessionId','recipientSessionId','senderMessageId','recipientMessageId','_meta']) {
        if (own(u, field)) item[field] = u[field];
      }
      if (own(u, 'content')) item.content = u.content ?? [];
    }
  } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
    if (!hasId(u.toolCallId)) return;
    key = 'tool:' + u.toolCallId;
    const { sessionUpdate, ...patch } = u;
    item = { ...target.get(key), ...patch, kind: 'tool' };
    if (own(patch, 'kind')) item.toolKind = patch.kind;
  } else {
    item = { kind: u.sessionUpdate, update: u };
  }
  target.put(key ?? 'anon:' + randomUUID(), item);
}

function memoryTimeline() {
  const rows = new Map();
  let lastKey;
  return {
    rows, last: () => rows.size ? { key: lastKey, item: rows.get(lastKey) } : null,
    get: key => rows.get(key),
    put(key, item) { if (!rows.has(key)) lastKey = key; rows.set(key, item); },
  };
}

// A load can repeat all observations, omit some or restore previously unseen
// history. Align anonymous entries by ordered occurrence; a repeated live
// utterance must survive. Insert missing entries before the next shared anchor.
function reconcile(saved, replay) {
  const keyed = new Map(saved.map((r, i) => [r.key, i]));
  const merged = [];
  let cursor = 0, pending = [];
  for (const [key, item] of replay) {
    let i = keyed.get(key) ?? -1;
    if (i < 0 && key.startsWith('anon:')) {
      for (let j = cursor; j < saved.length; j++) {
        if (saved[j].key.startsWith('anon:') && isDeepStrictEqual(saved[j].item, item)) { i = j; break; }
      }
    }
    if (i < 0) {
      pending.push({ key, item });
      continue;
    }
    if (i < cursor) continue;
    for (; cursor < i; cursor++) merged.push(saved[cursor]);
    for (const r of pending) merged.push(r);
    pending = [];
    const old = saved[i];
    const next = { ...old.item, ...item };
    if (item.kind === 'tool' && ['completed','failed'].includes(old.item.status) &&
        ['pending','in_progress'].includes(item.status)) Object.assign(next, old.item);
    // Partial replay of a stable message must not truncate its recorded text.
    if (old.item.content?.length === 1 && item.content?.length === 1 &&
        old.item.content[0]?.type === 'text' && item.content[0]?.type === 'text' &&
        old.item.content[0].text.startsWith(item.content[0].text)) next.content = old.item.content;
    merged.push({ key: old.key, item: next });
    cursor = i + 1;
  }
  return merged.concat(saved.slice(cursor), pending);
}

/**
 * Chats creates one ChildSessions(store). For its current Agent only, install
 * onChild: event => children.record(threadId, event) (synchronous). Live events
 * have {type:'update', rootSessionId, sessionId, update}. Successful loads
 * deliver historical frames in one {type:'replay', rootSessionId, updates}.
 * sessionId is always the outer transcript ID, including on announcements.
 *
 * Route onPermission(params, source) through the owning thread's normal policy.
 * A child source has {rootSessionId, parentSessionId, sessionId, title, signal}.
 * A background root request has parentSessionId:null. Foreground root requests
 * retain the one-argument callback. Use the decorated toolCall.title for display.
 * Keep child tool IDs out of the root tool map. Remove a pending approval when
 * its signal aborts, including after timeout or targeted cancellation. Children
 * can request approval after the root prompt ends. Its completion/interrupt
 * must only clear root requests; connection close clears all of them.
 */
export class ChildSessions {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS acp_children (
        thread TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, root TEXT NOT NULL,
        child TEXT NOT NULL, parent TEXT NOT NULL, metadata TEXT NOT NULL,
        PRIMARY KEY(thread,root,child)
      );
      CREATE TABLE IF NOT EXISTS acp_child_history (
        seq INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        root TEXT NOT NULL, owner TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL,
        UNIQUE(thread,root,owner,key)
      );
      CREATE INDEX IF NOT EXISTS acp_child_configs ON acp_child_history(thread,root,owner,seq)
        WHERE json_extract(data,'$.kind')='config_option_update';
      CREATE INDEX IF NOT EXISTS acp_child_pages ON acp_child_history(thread,root,owner,seq);
    `);
    this.statements = new Map();
  }

  #sql(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql);
  }

  #timeline(scope) {
    const where = ' FROM acp_child_history WHERE thread=? AND root=? AND owner=?';
    const insert = this.#sql('INSERT INTO acp_child_history(thread,root,owner,key,data) VALUES (?,?,?,?,?) ON CONFLICT(thread,root,owner,key) DO UPDATE SET data=excluded.data');
    return {
      last: () => {
        const r = this.#sql('SELECT key,data' + where + ' ORDER BY seq DESC LIMIT 1').get(...scope);
        return r && { key: r.key, item: JSON.parse(r.data) };
      },
      get: key => {
        const r = this.#sql('SELECT data' + where + ' AND key=?').get(...scope, key);
        return r && JSON.parse(r.data);
      },
      put: (key, item) => insert.run(...scope, key, JSON.stringify(item)),
      merge: rows => {
        const saved = this.#sql('SELECT key,data' + where + ' ORDER BY seq').all(...scope)
          .map(r => ({ key: r.key, item: JSON.parse(r.data) }));
        const merged = reconcile(saved, rows);
        if (isDeepStrictEqual(saved, merged)) return;
        this.#sql('DELETE' + where).run(...scope);
        for (const { key, item } of merged) insert.run(...scope, key, JSON.stringify(item));
      },
    };
  }

  #child(thread, root, child) {
    return this.#sql('SELECT parent,metadata FROM acp_children WHERE thread=? AND root=? AND child=?').get(thread, root, child);
  }

  record(threadId, event) {
    const root = event.rootSessionId;
    if (!hasId(root)) throw Error('无效的 ACP 根会话');
    const replay = event.type === 'replay';
    if (!replay && event.type !== 'update') throw Error('无效的子会话事件');
    const timelines = new Map();
    const timeline = id => {
      if (!timelines.has(id)) timelines.set(id, replay ? memoryTimeline() : this.#timeline([threadId, root, id]));
      return timelines.get(id);
    };
    this.db.exec('SAVEPOINT child_updates');
    try {
      for (const { sessionId, update } of replay ? event.updates : [event]) {
        if (sessionId !== root && !this.#child(threadId, root, sessionId)) throw Error('未宣布的会话');
        if (update.sessionUpdate === 'subagent_update') {
          const child = update.sessionId;
          if (!hasId(child) || child === sessionId || child === root) throw Error('无效的父子关系');
          const old = this.#child(threadId, root, child);
          if (old && old.parent !== sessionId) throw Error('子会话已属于其他父会话');
          const meta = old ? JSON.parse(old.metadata) : {};
          for (const field of ['title','description','cwd','additionalDirectories','state']) {
            if (own(update, field)) meta[field] = update[field];
          }
          this.#sql('INSERT INTO acp_children VALUES (?,?,?,?,?) ON CONFLICT(thread,root,child) DO UPDATE SET metadata=excluded.metadata')
            .run(threadId, root, child, sessionId, JSON.stringify(meta));
          if (own(update, 'state')) collect(timeline(child), { sessionUpdate: 'state', state: update.state });
        } else if (sessionId !== root || ['session_message','session_message_chunk'].includes(update.sessionUpdate)) {
          collect(timeline(sessionId), update);
        }
      }
      if (replay) {
        for (const [id, t] of timelines) {
          this.#timeline([threadId, root, id]).merge(t.rows);
          // A partial replay may end earlier than local history. Use the last
          // reconciled state for the offline label, never for live authority.
          if (Array.from(t.rows.values()).some(item => item.kind === 'state')) {
            const last = this.#sql("SELECT data FROM acp_child_history WHERE thread=? AND root=? AND owner=? AND json_extract(data,'$.kind')='state' ORDER BY seq DESC LIMIT 1").get(threadId, root, id);
            const child = this.#child(threadId, root, id);
            if (child && last) this.#sql('UPDATE acp_children SET metadata=? WHERE thread=? AND root=? AND child=?')
              .run(JSON.stringify({ ...JSON.parse(child.metadata), state: JSON.parse(last.data).update.state }), threadId, root, id);
          }
        }
      }
      this.db.exec('RELEASE child_updates');
    } catch (error) {
      this.db.exec('ROLLBACK TO child_updates; RELEASE child_updates');
      throw error;
    }
  }

  /** api('children',{id,op:'list'|'history'|'cancel',sessionId?,before?}).
   * Pass only the current Agent for thread id (or null for offline reads).
   * list -> {rootSessionId,items,rootMessages}; parentSessionId links the rows.
   * history -> {items,before}; oldest first, pass before for the previous page.
   * cancel -> {requested:true}; only an ACP state update confirms the outcome.
   */
  action({ id, op = 'list', sessionId, before }, agent) {
    const root = this.store.thread(id).sessionId;
    if (op === 'list') {
      const items = this.#sql('SELECT child,parent,metadata FROM acp_children WHERE thread=? AND root=? ORDER BY rowid').all(id, root)
        .map(r => {
          const { state: lastState = null, ...metadata } = JSON.parse(r.metadata);
          const status = agent?.childStatus?.(r.child);
          const live = Boolean(status && status.rootSessionId === root);
          const lastConfig = this.#sql("SELECT data FROM acp_child_history WHERE thread=? AND root=? AND owner=? AND json_extract(data,'$.kind')='config_option_update' ORDER BY seq DESC LIMIT 1").get(id, root, r.child);
          const lastSelection = lastConfig ? reportedSelection(JSON.parse(lastConfig.data).update.configOptions) : null;
          return {selection:live ? status.selection ?? null : null, lastSelection, sessionId: r.child, parentSessionId: r.parent, ...metadata, lastState,
            live, state: live ? status.state : null, canCancel: live && status.canCancel, stopping: live && status.stopping };
        });
      const rootMessages = !!this.#sql('SELECT 1 FROM acp_child_history WHERE thread=? AND root=? AND owner=? LIMIT 1').get(id, root, root);
      return { rootSessionId: root, items, rootMessages };
    }
    if (!hasId(sessionId) || !root || (sessionId !== root && !this.#child(id, root, sessionId))) throw Error('找不到这个子会话');
    if (op === 'cancel') {
      if (sessionId === root || agent?.childStatus?.(sessionId)?.rootSessionId !== root || !agent.cancelChild(sessionId)) {
        throw Error('当前子会话不能停止');
      }
      return { requested: true };
    }
    if (op !== 'history') throw Error('无效的子会话操作');
    if (before != null && (!Number.isSafeInteger(before) || before <= 0)) throw Error('无效的历史分页位置');
    const page = this.#sql('SELECT seq,data FROM acp_child_history WHERE thread=? AND root=? AND owner=? AND seq<? ORDER BY seq DESC LIMIT 101')
      .all(id, root, sessionId, before ?? Number.MAX_SAFE_INTEGER);
    const more = page.length > 100;
    const items = page.slice(0, 100).reverse().map(r => ({ seq: r.seq, ...JSON.parse(r.data) }));
    return { items, before: more ? items[0].seq : null };
  }
}
