import { createHash, randomUUID } from 'node:crypto';
import { open, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const stale = '计划或会话设置已变化，请重新打开计划并核对。';
const maxPrompt = 200000;
const prefix = '请执行我已核对并批准的以下计划。批准的正文如下。\n\n';
const safeName = /^[\p{L}\p{N} _.-]+\.md$/iu;
const planName = /(?:^|[_. -])plan(?:[_. -]|$)|计划|方案/iu;

function activeReply(messages) {
  const lastUser = messages.findLastIndex(message => message.type === 'user');
  const parts = messages.slice(lastUser + 1).filter(message => message.type === 'text' && message.text?.trim());
  return {
    turn: messages[lastUser]?.id ?? null,
    parts: parts.map(({id, text}) => [id, text]),
    text: parts.map(part => part.text).join('\n\n'),
  };
}

function reviewableReply(text) {
  // Proposals may be a single sentence in any language. The reviewer explicitly
  // approves the visible text; no action-verb dictionary can identify all plans.
  const reply = text.trim();
  if (!reply || /^(?:你好|您好|好的?|明白了?|收到|没问题|谢谢|ok(?:ay)?|sure|thanks?|hello|hi)[。.!！\s]*$/iu.test(reply)) return false;
  return !/^[^。.!！\n？?]+[？?]$/u.test(reply);
}

function fileRank(name, reply) {
  const mentioned = reply.includes(name) || reply.includes(encodeURIComponent(name));
  if (mentioned && planName.test(name)) return 0;
  if (/^implementation[ _-]plan\.md$/iu.test(name)) return 1;
  if (/^plan\.md$/iu.test(name) || planName.test(name)) return 2;
  // Custom filenames are eligible when the assistant explicitly labels the link as a plan.
  for (const match of reply.matchAll(/\[([^\]\n]+)\]\(([^)\n]+)\)/gu)) {
    if (!/plan|计划|方案/iu.test(match[1])) continue;
    try {
      if (decodeURIComponent(match[2].replace(/>$/, '')).split('/').at(-1) === name) return 0;
    } catch { /* An unrelated malformed link does not identify a document. */ }
  }
  return Infinity;
}

async function planFiles(brainDir, sessionId, reply) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sessionId ?? '')) return [];
  const folder = path.join(brainDir, sessionId);
  let entries;
  try {
    if (path.relative(folder, await realpath(folder))) throw Error('计划目录位置已变化。');
    entries = await readdir(folder, {withFileTypes:true});
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter(e => e.isFile() && safeName.test(e.name))
    .map(e => ({name:e.name, rank:fileRank(e.name, reply)}))
    .filter(e => Number.isFinite(e.rank))
    .sort((a,b) => a.rank - b.rank || a.name.localeCompare(b.name))
    .map(e => e.name);
}

async function readPlanFile(file) {
  if (path.relative(file, await realpath(file))) throw Error('计划文件位置已变化。');
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxPrompt * 4) throw Error('计划文档过大或无法读取。');
    return new TextDecoder('utf-8', {fatal:true}).decode(await handle.readFile());
  } finally {
    await handle.close();
  }
}

export class Attention {
  constructor(store, chats, {brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')} = {}) {
    this.store = store;
    this.chats = chats;
    this.brainDir = path.resolve(brainDir);
  }

  async handle(b) {
    switch (b.op) {
      case 'list': return this.list();
      case 'preview': return this.preview(b.id, b.source);
      case 'approve': return this.approve(b.id, b.source, b.version);
      default: throw Error('未知的审批操作。');
    }
  }

  list() {
    const threads = [];
    for (const [id, runtime] of this.chats.live) {
      const permissions = Array.from(runtime.permissions.values(), entry => entry.view);
      if (!permissions.length && !runtime.busy && !runtime.native && !runtime.settingsBusy) continue;
      const {repoId, title} = this.store.thread(id);
      threads.push({id, repoId, title, busy:!!runtime.busy, native:!!runtime.native,
        settingsBusy:!!runtime.settingsBusy, permissions});
    }
    threads.sort((a,b) => b.permissions.length - a.permissions.length || a.title.localeCompare(b.title));
    return {threads};
  }

  async preview(id, source) {
    const row = this.store.thread(id);
    if (!row.repoId || row.mode !== 'plan') throw Error('请在已选项目的规划对话中审阅计划。');
    const details = this.chats.sessions.details(id);
    if (details.nativeBaseline || this.chats.runtime(id).native) throw Error('请先结束原生会话并同步最新回复。');
    const reply = activeReply(this.store.messages(id));
    const files = await planFiles(this.brainDir, row.sessionId, reply.text);
    const sources = files.map(name => ({id:'file:' + name, label:name}));
    if (reviewableReply(reply.text)) sources.push({id:'reply', label:'本轮规划回复'});
    if (!sources.length) throw Error('这条对话还没有计划文档或包含具体步骤的规划回复。');
    const selected = source === undefined ? sources[0] : sources.find(item => item.id === source);
    if (!selected) throw Error(stale);
    const text = selected.id === 'reply' ? reply.text :
      await readPlanFile(path.join(this.brainDir, row.sessionId, selected.label));
    if (!text.trim() || text.length + prefix.length > maxPrompt) throw Error('计划为空或超过单条消息长度。');
    // Imported/local replies can predate their first ACP session. Their stored message IDs
    // bind the review to the local thread; a document additionally belongs to its ACP session.
    const artifactSession = selected.id === 'reply' ? null : row.sessionId;
    const version = digest([id,row.repoId,artifactSession,row.model,row.auto,details.directories,details.agent,
      details.sandbox,reply.turn,reply.parts,sources.map(item => item.id),selected.id,text]);
    return {source:selected.id, label:selected.label, sources, text, version};
  }

  async approve(id, source, version) {
    if (typeof source !== 'string' || !/^[a-f0-9]{64}$/.test(version ?? '')) throw Error(stale);
    const chats = this.chats, s = chats.runtime(id), row = this.store.thread(id);
    const previous = chats.sessions.details(id).approvedPlan;
    if (row.mode === 'build' && previous?.version === version && previous.source === source) {
      return {accepted:true, alreadyApproved:true, messageId:previous.messageId};
    }
    if (s.busy || s.settingsBusy || s.native) throw Error('这条对话正在处理其他操作，请稍后重新核对。');
    s.settingsBusy = true;
    let transferred = false, released = false, prepared = false;
    const release = () => {
      if (released) return;
      released = true;
      s.settingsBusy = false;
      chats.change(id);
    };
    try {
      const check = async () => {
        const plan = await this.preview(id, source);
        if (plan.version !== version) throw Error(stale);
        return plan;
      };
      await check();
      // Negotiate execution mode before committing any change to the thread or sending text.
      prepared = true;
      await chats.connect(id, {...row, mode:'build'});
      const plan = await check();
      const text = prefix + plan.text;
      const message = {id:randomUUID(), type:'user', text, files:[], imageCount:0};
      const approval = {version, source, label:plan.label, messageId:message.id, at:Date.now()};
      const db = this.store.db;
      db.exec('BEGIN IMMEDIATE');
      try {
        this.store.set(id, {mode:'build'});
        this.store.saveMessage(id, message);
        chats.sessions.update(id, {approvedPlan:approval});
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      s.chunk = null;
      s.queue.push({text, blocks:[{type:'text',text}], imageCount:0, onDispatched:release});
      // drain takes ownership synchronously. A client cannot insert a send between check and dispatch.
      transferred = true;
      chats.drain(id).catch(error => chats.message(id,'notice',error.message)).finally(release);
      return {accepted:true, messageId:message.id};
    } finally {
      if (!transferred) {
        try {
          // Mode may already have changed in the peer. Reconnect in persisted plan mode next time.
          if (prepared && s.agent) await s.agent.close();
        } finally { release(); }
      }
    }
  }
}
