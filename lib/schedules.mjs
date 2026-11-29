import { randomUUID } from 'node:crypto';

const minute = 60_000;
const retryDelays = [15_000, minute];
const active = new Set(['scheduled', 'waiting', 'retry', 'preparing']);
const reason = error => String(error?.message || error).slice(0, 500);

// Keep the original interval phase. Never manufacture a backlog of missed turns.
function slotAtOrAfter(first, intervalMinutes, time) {
  if (first >= time) return first;
  if (!intervalMinutes) return null;
  const step = intervalMinutes * minute;
  const next = first + Math.ceil((time - first) / step) * step;
  return Number.isFinite(new Date(next).getTime()) ? next : null;
}

function blocked(chats, id) {
  const runtime = chats.runtime(id);
  if (runtime.permissions.size) return '等待用户处理对话审批';
  if (runtime.native) return '等待原生终端释放对话';
  if (runtime.busy || runtime.settingsBusy || runtime.queue.length) return '等待当前对话空闲';
  if (chats.sessions.peek(id)) return '等待用户处理对话中的排队消息';
  return '';
}

export class Schedules {
  constructor(store, chats, notify = () => {}, withAgentAccess = run => run()) {
    this.store = store;
    this.db = store.db;
    this.chats = chats;
    this.notify = notify;
    this.withAgentAccess = withAgentAccess;
    this.timer = null;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        text TEXT NOT NULL, startsAt INTEGER NOT NULL, intervalMinutes INTEGER,
        status TEXT NOT NULL, nextAt INTEGER, wakeAt INTEGER, lastSentAt INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0, token TEXT, detail TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS schedules_due ON schedules(wakeAt) WHERE wakeAt IS NOT NULL;
    `);
  }

  list() {
    const rows = this.db.prepare(`SELECT s.id,s.threadId,t.title AS threadTitle,s.text,s.startsAt,
      s.intervalMinutes,s.status,s.nextAt,s.wakeAt,s.lastSentAt,s.detail
      FROM schedules s JOIN threads t ON t.id=s.threadId ORDER BY s.rowid DESC`).all();
    return rows.map(row => ({...row, kind:row.intervalMinutes ? 'interval' : 'once', enabled:active.has(row.status)}));
  }

  handle(body) {
    const {op, id} = body;
    if (op === 'list') return {schedules:this.list()};
    if (op === 'create') return this.create(body);
    if (!['pause', 'resume', 'delete'].includes(op)) throw Error('未知计划操作');
    if (typeof id !== 'string') throw Error('请选择已有计划');
    const row = this.db.prepare('SELECT * FROM schedules WHERE id=?').get(id);
    if (!row) throw Error('找不到这个计划，请刷新列表');
    if (op === 'delete') {
      if (body.confirmed !== true) throw Error('请先确认删除计划');
      this.db.prepare('DELETE FROM schedules WHERE id=?').run(id);
    } else if (op === 'pause') {
      if (!active.has(row.status) && row.status !== 'paused') throw Error('这个计划已经结束');
      this.db.prepare("UPDATE schedules SET status='paused',wakeAt=NULL,token=NULL,attempts=0,detail='' WHERE id=?").run(id);
    } else {
      if (!['paused', 'failed'].includes(row.status)) throw Error('请选择已暂停或连接失败的计划');
      const next = slotAtOrAfter(row.nextAt, row.intervalMinutes, Date.now());
      if (next === null) throw Error('原定时间已过，请新建计划并指定未来的时间');
      this.db.prepare("UPDATE schedules SET status='scheduled',nextAt=?,wakeAt=?,attempts=0,detail='' WHERE id=?").run(next,next,id);
    }
    this.changed(id);
    return {id};
  }

  create({threadId, text, kind, startsAt, intervalMinutes = null, enabled = false}) {
    if (typeof threadId !== 'string' || !threadId) throw Error('请选择已有对话');
    this.store.thread(threadId);
    if (typeof text !== 'string' || !text.trim() || text.length > 200_000) throw Error('请输入 1 至 200000 字的内容');
    if (!Number.isSafeInteger(startsAt) || startsAt <= Date.now() || !Number.isFinite(new Date(startsAt).getTime()))
      throw Error('请选择未来的本地时间');
    if (typeof enabled !== 'boolean') throw Error('请明确选择是否启用计划');
    if (kind !== 'once' && kind !== 'interval') throw Error('请选择一次或固定间隔');
    if (kind === 'interval' && !(Number.isSafeInteger(intervalMinutes) && intervalMinutes > 0 &&
      Number.isFinite(new Date(startsAt + intervalMinutes * minute).getTime()))) throw Error('间隔必须是有效的正整数分钟');
    if (kind === 'once' && intervalMinutes !== null) throw Error('一次性计划无需填写间隔');
    const id = randomUUID();
    this.db.prepare(`INSERT INTO schedules (id,threadId,text,startsAt,intervalMinutes,status,nextAt,wakeAt)
      VALUES (?,?,?,?,?,?,?,?)`).run(id,threadId,text.trim(),startsAt,intervalMinutes,
      enabled ? 'scheduled' : 'paused',startsAt,enabled ? startsAt : null);
    this.changed(id);
    return {id};
  }

  changed(id) { this.notify({kind:'schedules', id}); }

  start() {
    if (this.timer !== null) return;
    const now = Date.now();
    const missed = this.db.prepare(`SELECT * FROM schedules WHERE
      (wakeAt IS NOT NULL AND nextAt < ?) OR status='preparing'`).all(now);
    const skip = this.db.prepare(`UPDATE schedules SET status=?,nextAt=?,wakeAt=?,token=NULL,attempts=0,
      detail='工作台上次运行期间未投递，本次启动已跳过' WHERE id=? AND status=? AND nextAt=?`);
    for (const row of missed) {
      const next = slotAtOrAfter(row.nextAt, row.intervalMinutes, Math.max(now, row.nextAt + 1));
      skip.run(next === null ? 'missed' : 'scheduled', next, next, row.id, row.status, row.nextAt);
    }
    this.timer = setInterval(() => {
      try {
        const ready = this.db.prepare('SELECT id FROM schedules WHERE wakeAt<=? ORDER BY wakeAt,rowid').all(Date.now());
        for (const {id} of ready) this.withAgentAccess(() => this.dispatch(id, this.timer)).catch(error => console.error('计划投递失败', id, reason(error)));
      } catch (error) { console.error('读取到期计划失败', reason(error)); }
    }, 1000);
    this.timer.unref?.();
  }

  close() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  defer(row, status, delay, detail, attempts = row.attempts) {
    const wake = delay === null ? null : Date.now() + delay;
    const result = this.db.prepare('UPDATE schedules SET status=?,wakeAt=?,detail=?,attempts=?,token=NULL WHERE id=? AND token=?')
      .run(status,wake,detail,attempts,row.id,row.token);
    if (result.changes) this.changed(row.id);
  }

  async dispatch(id, timer) {
    if (timer === null || timer !== this.timer) return;
    const row = this.db.prepare(`UPDATE schedules SET status='preparing',wakeAt=NULL,token=?
      WHERE id=? AND wakeAt<=? RETURNING *`).get(randomUUID(), id, Date.now());
    if (!row) return;
    const {threadId, text} = row;
    // Opening a session can fail or yield to pause/delete/native handoff. Only this
    // pre-delivery phase can be retried. No prompt has been handed to the agent.
    let blocks;
    try {
      const wait = blocked(this.chats, threadId);
      if (wait) return this.defer(row, 'waiting', 15_000, wait);
      await this.chats.load(threadId);
      if (!this.owns(row, timer)) return;
      blocks = await this.chats.blocks(this.store.thread(threadId), text, [], []);
    } catch (error) {
      if (!this.owns(row, timer)) return;
      const delay = retryDelays[row.attempts] ?? null;
      return this.defer(row, delay === null ? 'failed' : 'retry', delay, reason(error), row.attempts + 1);
    }
    if (!this.owns(row, timer)) return;
    const wait = blocked(this.chats, threadId);
    if (wait) return this.defer(row, 'waiting', 15_000, wait);

    // Chats.send may interrupt an active turn or persist a queued message after
    // an await. Admit directly to its normal in-memory drain, synchronously
    // after the idle check. Commit the occurrence and transcript together first.
    const now = Date.now();
    if (now < row.nextAt) return this.defer(row,'scheduled',row.nextAt-now,'');
    const next = row.intervalMinutes ? slotAtOrAfter(row.nextAt, row.intervalMinutes, Math.max(now,row.nextAt) + 1) : null;
    const runtime = this.chats.runtime(threadId);
    let inTransaction = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      const consumed = this.db.prepare(`UPDATE schedules SET status=?,nextAt=?,wakeAt=?,lastSentAt=?,
        attempts=0,token=NULL,detail='' WHERE id=? AND token=?`).run(next === null ? 'sent' : 'scheduled',next,next,now,id,row.token);
      if (consumed.changes) {
        if (this.store.thread(threadId).title === '新对话') this.store.set(threadId,{title:text.slice(0,45)});
        this.store.saveMessage(threadId,{id:randomUUID(),type:'user',text,files:[],imageCount:0});
      }
      this.db.exec('COMMIT');
      if (!consumed.changes) return;
    } catch (error) {
      if (inTransaction && this.db.isTransaction) this.db.exec('ROLLBACK');
      this.defer(row, 'failed', null, reason(error));
      return;
    }
    runtime.chunk = null;
    runtime.queue.push({blocks,text,imageCount:0});
    this.chats.drain(threadId).catch(error => {
      if (this.timer === timer) this.chats.message(threadId,'notice',reason(error));
    });
    this.chats.change(threadId,'state');
    this.changed(id);
  }

  owns(row, timer) {
    return this.timer === timer && !!this.db.prepare('SELECT 1 FROM schedules WHERE id=? AND token=?').get(row.id,row.token);
  }
}
