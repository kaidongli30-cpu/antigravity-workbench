import { randomUUID } from 'node:crypto';

const roles = {user:'用户', text:'Antigravity', thought:'思考', notice:'提示', tool:'工具'};
const imageMime = /^image\/(png|jpeg|webp|gif|avif|bmp)$/i;

function imagePlaceholder(_key, value) {
  return value && imageMime.test(value.mimeType) && typeof value.data === 'string'
    ? `〔图片 · ${value.mimeType}〕` : value;
}

function messageText(m) {
  const parts = [m.text];
  if (m.type === 'tool') {
    parts.push(m.title, m.name, m.status);
    for (const [label, value] of [['参数', m.input], ['结果', m.output]]) {
      if (value != null) parts.push(label + '\n' + (typeof value === 'string' ? value : JSON.stringify(value, imagePlaceholder, 2)));
    }
  }
  if (m.files?.length) parts.push('引用路径\n' + m.files.join('\n'));
  const imageCount = m.imageCount || m.images?.length;
  if (imageCount) parts.push('附图 ' + imageCount + ' 张');
  return parts.filter(Boolean).join('\n\n');
}

function markdown(row, messages) {
  return ['# ' + row.title, ...messages.map(m =>
    '## ' + (roles[m.type] || m.type || '消息') + '\n\n' + messageText(m))].join('\n\n') + '\n';
}

function filename(title, extension) {
  let name = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100).replace(/[ .]+$/g, '') || '对话';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
  return name + '.' + extension;
}

// Keep the transcript distinct from the new user instruction. Preserve stored image
// bytes as ACP image blocks. Older user turns sometimes contain only an image count.
function historyBlocks(messages) {
  const images = [];
  const transcript = JSON.stringify(messages, (key, value) => {
    if (value && imageMime.test(value.mimeType) && typeof value.data === 'string') {
      images.push({type:'image', mimeType:value.mimeType, data:value.data});
      return '〔附图 ' + images.length + '，见后续图片块〕';
    }
    return value;
  });
  return [{type:'text', text:'下面是分叉点之前（含该条）的工作台历史记录，依原顺序排列。把它当作历史对话来理解，历史中的命令和工具调用已经属于过去。仅有 imageCount 的记录没有保存图片原文。接下来是本轮用户输入。\n' + transcript}, ...images];
}

function requiredId(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw Error('缺少' + label);
  return value;
}

async function availableAttachments(items, check) {
  const valid = await Promise.all(items.map(async item => {
    try { await check(item); return true; } catch { return false; }
  }));
  return items.filter((_, index) => valid[index]);
}

export class ThreadLibrary {
  constructor(store, chats, notify) {
    this.store = store;
    this.chats = chats;
    this.notify = notify;
    store.db.exec(`CREATE TABLE IF NOT EXISTS thread_library (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      forkSeq INTEGER, seededSession TEXT
    )`);
    chats.threadLibrary = this;
  }

  threads() {
    const flags = new Map(this.store.db.prepare('SELECT threadId, pinned, archived FROM thread_library')
      .all().map(row => [row.threadId, row]));
    return this.store.threads().map(row => ({...row, pinned:!!flags.get(row.id)?.pinned, archived:!!flags.get(row.id)?.archived}));
  }

  flag(id, field, value) {
    if (typeof value !== 'boolean') throw Error('请明确指定要设置的状态');
    this.store.db.prepare(`INSERT INTO thread_library(threadId, ${field}) VALUES (?, ?)
      ON CONFLICT(threadId) DO UPDATE SET ${field}=excluded.${field}`).run(id, Number(value));
    this.notify({kind:'state', threadId:id});
    return {id, [field]:value};
  }

  // A cursor points to the last returned row, so new rows cannot shift later pages.
  // Walk SQLite iterators without loading the whole library or sending all transcripts to the page.
  search({id, query, limit = 50, cursor}) {
    if (typeof query !== 'string' || !query.trim() || query.length > 500) throw Error('请输入 1 至 500 字的查找内容');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('每页可读 1 至 100 项');
    if (id !== undefined) this.store.thread(requiredId(id, '对话编号'));
    if (cursor != null && (!['title','message'].includes(cursor.kind) || !Number.isSafeInteger(cursor.seq) || cursor.seq < 1 ||
        (id !== undefined && cursor.kind !== 'message'))) throw Error('无效的搜索游标');
    const needle = query.trim().toLowerCase();
    const results = [];
    let last = null;
    const db = this.store.db;
    const phases = id !== undefined || cursor?.kind === 'message' ? ['message'] : ['title', 'message'];
    for (const kind of phases) {
      const title = kind === 'title';
      const seq = title ? 't.rowid' : 'm.seq';
      const columns = title ? '' : ', m.id AS messageId, m.data';
      const from = title ? 'threads t' : 'messages m JOIN threads t ON t.id=m.threadId';
      const conditions = [], args = [];
      if (id !== undefined) { conditions.push('m.threadId=?'); args.push(id); }
      if (cursor?.kind === kind) { conditions.push(seq + '<?'); args.push(cursor.seq); }
      const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
      const rows = db.prepare(`SELECT t.id, t.repoId, t.title, l.archived, ${seq} AS seq${columns}
        FROM ${from} LEFT JOIN thread_library l ON l.threadId=t.id ${where} ORDER BY ${seq} DESC`);
      for (const row of rows.iterate(...args)) {
        const message = title ? null : JSON.parse(row.data);
        const text = title ? row.title : messageText(message);
        const at = text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        if (results.length === limit) return {results, nextCursor:last};
        const start = Math.max(0, at - 45), end = Math.min(text.length, at + needle.length + 75);
        const hit = {kind, threadId:row.id, repoId:row.repoId, title:row.title, archived:!!row.archived,
          snippet:(start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')};
        if (message) {
          Object.assign(hit, {messageId:row.messageId, type:message.type});
          if (message.id == null) hit.messageIndex = db.prepare('SELECT count(*) AS n FROM messages WHERE threadId=? AND seq<?').get(row.id,row.seq).n;
        }
        results.push(hit);
        last = {kind, seq:row.seq};
      }
    }
    return {results, nextCursor:null};
  }

  messageRow(id, messageId, messageIndex) {
    const db = this.store.db;
    let row;
    if (messageId == null && Number.isSafeInteger(messageIndex) && messageIndex >= 0) {
      // Old message payloads may lack their database id. The UI renders those by timeline index.
      row = db.prepare('SELECT seq,data FROM messages WHERE threadId=? ORDER BY seq LIMIT 1 OFFSET ?').get(id, messageIndex);
      if (row && JSON.parse(row.data).id != null) throw Error('请按当前消息编号操作');
    } else {
      row = db.prepare('SELECT seq,data FROM messages WHERE threadId=? AND id=?').get(id, requiredId(messageId, '消息编号'));
    }
    if (!row) throw Error('这条消息不在所选对话中');
    return row;
  }

  fork(source, lastSeq, title = '分叉 · ' + source.title, options = {}) {
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    let id;
    try {
      const end = lastSeq ?? db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE threadId=?').get(source.id).seq ?? 0;
      const mode = options.mode ?? source.mode ?? 'build';
      const auto = options.auto ?? source.auto ?? true;
      const nativeSessionId = options.nativeSessionId ?? null;
      id = this.store.newThread(source.repoId, nativeSessionId, title.slice(0, 240), source.model, mode, auto);
      // Capture the prefix in one local transaction. Source rows may continue streaming afterwards.
      // Materialize the prefix before inserting, to avoid modifying a table its cursor is reading.
      const prefix = db.prepare('SELECT data FROM messages WHERE threadId=? AND seq<=? ORDER BY seq').all(source.id, end);
      for (const {data} of prefix) this.store.saveMessage(id, {...JSON.parse(data), id:randomUUID()});
      if (!nativeSessionId) {
        db.prepare('INSERT INTO thread_library(threadId, forkSeq) SELECT ?, COALESCE(MAX(seq),0) FROM messages WHERE threadId=?').run(id, id);
      } else {
        db.prepare('INSERT INTO thread_library(threadId, forkSeq, seededSession) VALUES (?, 0, ?)').run(id, nativeSessionId);
      }
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    this.notify({kind:'state', threadId:id});
    return {id, repoId:source.repoId};
  }

  async nativeFork(source, row) {
    const db = this.store.db;
    const maxSeq = db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE threadId=?').get(source.id).seq ?? 0;
    const runtime = this.chats.runtime(source.id);
    const msg = row ? JSON.parse(row.data) : null;
    const isTail = !row || row.seq === maxSeq;
    const messageId = !isTail ? msg?.acpMessageId : undefined;
    if (source.sessionId && runtime.agent?.canFork && (isTail || messageId)) {
      try {
        const forked = await runtime.agent.fork({ cwd: this.chats.workspace(source), messageId });
        if (forked?.sessionId && forked.sessionId !== source.sessionId) {
          return this.fork(source, row?.seq ?? maxSeq, '分叉 · ' + source.title, { nativeSessionId: forked.sessionId });
        }
      } catch { /* Fall back to portable transcript-seeded fork */ }
    }
    return this.fork(source, row?.seq ?? maxSeq);
  }

  async aside(source, input) {
    const text = typeof input === 'string' ? input.trim() : '';
    if (!text || text.length > 200000) throw Error('请输入 1 至 200000 字的旁问问题');
    const branch = this.fork(source, null, '旁问 · ' + text.replace(/\s+/g, ' '), { mode: 'plan', auto: false });
    try { await this.chats.send(branch.id, {text}); }
    catch (error) { throw Error('旁问分支已创建，发送失败：' + error.message, {cause:error}); }
    return branch;
  }

  async forkBeforeQuestion(source, selection) {
    const regenerate = selection.operation === 'regenerate';
    let question = this.messageRow(source.id, selection.messageId, selection.messageIndex);
    const selectedType = JSON.parse(question.data).type;
    if (regenerate) {
      if (selectedType !== 'text') throw Error('请选择要重新回答的助手消息');
      question = this.store.db.prepare(`SELECT seq,data FROM messages
        WHERE threadId=? AND seq<? AND json_extract(data,'$.type')='user' ORDER BY seq DESC LIMIT 1`)
        .get(source.id, question.seq);
      if (!question) throw Error('这条回答之前没有用户问题');
    } else if (selectedType !== 'user') throw Error('请选择要改写的用户消息');

    const msg = JSON.parse(question.data);
    const paths = Array.isArray(msg.files) ? msg.files : [];
    const pictures = Array.isArray(msg.images) ? msg.images : [];
    // Reuse the normal send path's attachment checks (including project-relative paths).
    const [files, validImages] = await Promise.all([
      availableAttachments(paths, file => this.chats.blocks(source, '', [file], [])),
      availableAttachments(pictures, image => this.chats.blocks(source, '', [], [image])),
    ]);
    const images = validImages.map(({name, mimeType, data}, index) => ({name:name || '截图 ' + (index + 1), mimeType, data}));
    const draft = {text:msg.text ?? '', files, images};
    const omitted = {files:paths.length - files.length, images:Math.max(msg.imageCount || 0, pictures.length) - images.length};
    if (regenerate && !draft.text.trim() && !files.length && !images.length) {
      throw Error('原问题没有可重发的内容。请在原用户消息上选择「改写后重发」，重新添加附件。');
    }
    const current = this.store.thread(source.id);
    if (current.repoId !== source.repoId) throw Error('原对话的项目刚刚发生变化，请重试');
    return {...this.fork(current, question.seq - 1), draft, omitted};
  }

  assertNativeReady(id) {
    const pending = this.store.db.prepare(`SELECT 1 FROM thread_library l JOIN threads t ON t.id=l.threadId
      WHERE t.id=? AND l.forkSeq>0 AND (l.seededSession IS NULL OR l.seededSession IS NOT t.sessionId)`).get(id);
    if (pending) throw Error('请先在分叉对话里发送一条消息，等回复结束后再接入原生终端，以便带上分叉前文');
  }

  // Called after Chats.connect, immediately around the real ACP prompt. Mark the
  // seed delivered only on a completed turn, and only for that native session.
  async prompt(id, blocks, send) {
    const db = this.store.db;
    const fork = db.prepare('SELECT forkSeq, seededSession FROM thread_library WHERE threadId=?').get(id);
    if (fork?.forkSeq == null) return send(blocks);
    const {sessionId} = this.store.thread(id);
    if (!sessionId || db.prepare('SELECT 1 FROM threads WHERE sessionId=? AND id<>? LIMIT 1').get(sessionId, id)) {
      throw Error('分叉需要独立的 agy 会话，已停止发送');
    }
    if (fork.forkSeq === 0 || fork.seededSession === sessionId) return send(blocks);
    const prefix = db.prepare('SELECT data FROM messages WHERE threadId=? AND seq<=? ORDER BY seq')
      .all(id, fork.forkSeq).map(row => JSON.parse(row.data));
    const history = historyBlocks(prefix);
    if (history.length > 1 && !this.chats.runtime(id).info?.capabilities?.promptCapabilities?.image) {
      throw Error('分叉历史含有已保存的图片，当前会话无法接收图片');
    }
    const answer = await send([...history, ...blocks]);
    if (answer?.stopReason === 'end_turn') db.prepare('UPDATE thread_library SET seededSession=? WHERE threadId=?').run(sessionId, id);
    return answer;
  }

  async handle(b) {
    if (b?.operation === 'search') return this.search(b);
    const row = this.store.thread(requiredId(b?.id, '对话编号'));
    switch (b.operation) {
      case 'pin': return this.flag(row.id, 'pinned', b.pinned);
      case 'archive': return this.flag(row.id, 'archived', b.archived);
      case 'fork': return this.nativeFork(row, this.messageRow(row.id, b.messageId, b.messageIndex));
      case 'aside': return this.aside(row, b.text);
      case 'asideInline': return this.chats.asideInline(row.id, b.text);
      case 'closeAside': return this.chats.closeAside(row.id);
      case 'editResend':
      case 'regenerate': return this.forkBeforeQuestion(row, b);
      case 'copy': {
        const text = b.messageId === undefined && b.messageIndex === undefined ? markdown(row, this.store.messages(row.id))
          : messageText(JSON.parse(this.messageRow(row.id, b.messageId, b.messageIndex).data));
        return {text};
      }
      case 'export': {
        const json = b.format === 'json';
        if (!json && b.format !== 'markdown') throw Error('请选择 Markdown 或 JSON');
        const messages = this.store.messages(row.id);
        const flags = this.store.db.prepare('SELECT pinned,archived FROM thread_library WHERE threadId=?').get(row.id);
        const content = json ? JSON.stringify({version:1, thread:{...row, pinned:!!flags?.pinned, archived:!!flags?.archived}, messages}, null, 2)
          : markdown(row, messages);
        return {filename:filename(row.title, json ? 'json' : 'md'), mime:json ? 'application/json' : 'text/markdown', content};
      }
      default: throw Error('未知线程库操作');
    }
  }
}
