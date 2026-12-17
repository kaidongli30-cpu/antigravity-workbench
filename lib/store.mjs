import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {flashLow} from './model-catalog.mjs';
import { randomUUID } from 'node:crypto';

const threadColumns = 'id TEXT PRIMARY KEY, repoId TEXT REFERENCES repos(id), title TEXT NOT NULL, sessionId TEXT, model TEXT NOT NULL, mode TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL';
export class Store {
  constructor(dir, chatDir=path.join(dir,'chat-workspaces')) {
    this.chatDir=path.resolve(chatDir);
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'workbench.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS repos (id TEXT PRIMARY KEY, path TEXT NOT NULL COLLATE NOCASE UNIQUE);
      CREATE TABLE IF NOT EXISTS threads (${threadColumns});
      CREATE UNIQUE INDEX IF NOT EXISTS history ON threads(repoId, sessionId);
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, threadId TEXT NOT NULL REFERENCES threads(id), data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS timeline ON messages(threadId, seq);
    `);
    if (this.db.prepare('PRAGMA table_info(threads)').all().some(c=>c.name==='repoId' && c.notnull)) {
      // SQLite cannot drop a NOT NULL constraint in place. Preserve the table
      // name, row order and message references in one atomic migration.
      this.db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          CREATE TABLE threads_new (${threadColumns});
          INSERT INTO threads_new SELECT * FROM threads ORDER BY rowid;
          DROP TABLE threads;
          ALTER TABLE threads_new RENAME TO threads;
          CREATE UNIQUE INDEX history ON threads(repoId, sessionId);
        `);
        if(this.db.prepare('PRAGMA foreign_key_check').get()) throw Error('升级前后的对话引用不一致');
        this.db.exec('COMMIT');
      } catch(e) {this.db.exec('ROLLBACK');throw e;}
      finally {this.db.exec('PRAGMA foreign_keys=ON');}
    }
  }
  workspace(row) {
    if(row.repoId)return this.repo(row.repoId).path;
    const dir=path.join(this.chatDir,row.id);
    mkdirSync(dir,{recursive:true});
    return dir;
  }
  repos() {
    return this.db.prepare('SELECT * FROM repos ORDER BY rowid').all().map(r => ({ ...r, name: path.basename(r.path) || r.path }));
  }
  addRepo(cwd) {
    this.db.prepare('INSERT OR IGNORE INTO repos VALUES (?,?)').run(randomUUID(), cwd);
    return this.db.prepare('SELECT id FROM repos WHERE path=?').get(cwd).id;
  }
  repo(id) {
    const r = this.db.prepare('SELECT * FROM repos WHERE id=?').get(id);
    if (!r) throw Error('请先打开一个工作区');
    return r;
  }
  threads() { return this.db.prepare('SELECT id, repoId, title FROM threads ORDER BY updated DESC, rowid DESC').all(); }
  thread(id) {
    const row = this.db.prepare('SELECT * FROM threads WHERE id=?').get(id);
    if (!row) throw Error('找不到这个对话');
    return { ...row, auto: Boolean(row.auto) };
  }
  newThread(repoId=null, sessionId = null, title = '新对话', model = flashLow, mode = 'build', auto = true) {
    if(repoId!==null)this.repo(repoId);
    if (sessionId) {
      const old = this.db.prepare('SELECT id FROM threads WHERE repoId IS ? AND sessionId=?').get(repoId, sessionId);
      if (old) return old.id;
    }
    const id = randomUUID();
    this.db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(id, repoId, title, sessionId, model, mode, Number(Boolean(auto)), Date.now());
    return id;
  }
  set(id, fields) {
    const allowed = ['model','mode','auto','title','sessionId','repoId'];
    const entries = Object.entries(fields);
    if (!entries.length || entries.some(([k]) => !allowed.includes(k))) throw Error('无效对话设置');
    this.db.prepare('UPDATE threads SET '+entries.map(([k]) => k+'=?').join(',')+', updated=? WHERE id=?').run(...entries.map(([k,v]) => k === 'auto' ? Number(v) : v), Date.now(), id);
  }
  saveMessage(threadId, item) {
    this.db.prepare('INSERT INTO messages(id,threadId,data) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(item.id, threadId, JSON.stringify(item));
  }
  messages(id) { return this.db.prepare('SELECT data FROM messages WHERE threadId=? ORDER BY seq').all(id).map(row=>JSON.parse(row.data)); }
  close() { this.db.close(); }
}
