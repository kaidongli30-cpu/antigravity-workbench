import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveTool } from './executables.mjs';

const exec = promisify(execFile);
const gitExe = resolveTool('git');
const maxSnapshotBytes = 4 * 1024 * 1024;

async function git(cwd, args, { accept = [], encoding = 'utf8' } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  try {
    const { stdout } = await exec(gitExe, ['--no-pager', ...args], {
      cwd, env, windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, encoding,
    });
    return { code: 0, stdout };
  } catch (e) {
    if (accept.includes(e.code)) return { code: e.code, stdout: e.stdout ?? (encoding === 'buffer' ? Buffer.alloc(0) : '') };
    throw Error(e.stderr?.toString?.().trim() || e.message);
  }
}

async function gitSnapshotState(cwd) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel'], { accept: [128] });
  if (top.code) return { isRepo: false };
  const headRes = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { accept: [1] });
  const head = headRes.code ? null : headRes.stdout.trim();
  const statusRes = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const dirty = new Map();
  const parts = statusRes.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3).replaceAll('\\', '/');
    if (/[RC]/.test(xy[0]) || /[RC]/.test(xy[1])) i++; // skip original path in rename
    dirty.set(rel, xy);
  }
  return { isRepo: true, head, dirty };
}

export class Checkpoints {
  constructor(store, dataDir) {
    this.store = store;
    this.db = store.db;
    this.dir = path.join(dataDir, 'checkpoints');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        messageId TEXT NOT NULL,
        beforeSeq INTEGER NOT NULL,
        cwd TEXT,
        head TEXT,
        manifest TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS checkpoints_thread ON checkpoints(threadId, messageId);
    `);
  }

  async capture(threadId, messageId, cwd) {
    const row = this.db.prepare('SELECT seq FROM messages WHERE threadId=? AND id=?').get(threadId, messageId);
    const beforeSeq = row ? row.seq - 1 : (this.db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE threadId=?').get(threadId).s);
    const id = randomUUID();
    const manifest = { isRepo: false, files: {} };
    let head = null;
    if (cwd) {
      try {
        const snap = await gitSnapshotState(cwd);
        if (snap.isRepo) {
          manifest.isRepo = true;
          head = snap.head;
          const folder = path.join(this.dir, id);
          let createdFolder = false;
          for (const [rel, xy] of snap.dirty) {
            const full = path.join(cwd, rel);
            const info = await stat(full).catch(() => null);
            if (!info) {
              manifest.files[rel] = { xy, existed: false };
            } else if (info.isFile() && info.size <= maxSnapshotBytes) {
              if (!createdFolder) { await mkdir(folder, { recursive: true }); createdFolder = true; }
              const blobId = randomUUID();
              await writeFile(path.join(folder, blobId), await readFile(full));
              manifest.files[rel] = { xy, existed: true, blobId };
            } else {
              manifest.files[rel] = { xy, existed: true, skipped: true };
            }
          }
        }
      } catch { /* Non-fatal: still keep conversation checkpoint */ }
    }
    this.db.prepare('INSERT INTO checkpoints VALUES (?,?,?,?,?,?,?,?)')
      .run(id, threadId, messageId, beforeSeq, cwd || null, head, JSON.stringify(manifest), Date.now());
    return { id, beforeSeq, isRepo: manifest.isRepo };
  }

  find(threadId, messageId) {
    return this.db.prepare('SELECT * FROM checkpoints WHERE threadId=? AND messageId=? ORDER BY createdAt DESC LIMIT 1').get(threadId, messageId);
  }

  async preview(threadId, messageId) {
    const msgRow = this.db.prepare('SELECT seq, data FROM messages WHERE threadId=? AND id=?').get(threadId, messageId);
    if (!msgRow) throw Error('找不到这条消息，无法回退');
    const msg = JSON.parse(msgRow.data);
    if (msg.type !== 'user') throw Error('请选择一条用户消息作为回退点');
    const dropCount = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE threadId=? AND seq>=?').get(threadId, msgRow.seq).n;
    const cp = this.find(threadId, messageId);
    const result = {
      messageId,
      promptText: msg.text || '',
      dropCount,
      hasFileSnapshot: false,
      canRestoreFiles: false,
      fileReason: '',
      changedFiles: [],
    };
    if (!cp) {
      result.fileReason = '该轮消息没有文件检查点（仅支持回退对话记录）。';
      return result;
    }
    const manifest = JSON.parse(cp.manifest);
    if (!manifest.isRepo || !cp.cwd) {
      result.fileReason = '此对话未关联 Git 仓库，仅支持回退对话记录。';
      return result;
    }
    result.hasFileSnapshot = true;
    const now = await gitSnapshotState(cp.cwd);
    if (!now.isRepo) {
      result.fileReason = '目标目录不再是 Git 仓库。';
      return result;
    }
    if (now.head !== cp.head) {
      result.fileReason = '检查点之后已有新的 Git 提交（HEAD 已变化），为保护提交记录仅允许回退对话。';
      return result;
    }
    const candidates = new Set([...Object.keys(manifest.files), ...now.dirty.keys()]);
    const changed = [];
    for (const rel of [...candidates].sort()) {
      const before = manifest.files[rel];
      const nowXy = now.dirty.get(rel);
      if (before?.skipped) {
        result.fileReason = '检查点包含超大文件（>4MB），为安全起见暂不自动覆盖文件。';
        return result;
      }
      if (!before && nowXy) {
        changed.push({ path: rel, action: nowXy === '??' ? 'delete' : 'restore' });
      } else if (before && !nowXy) {
        changed.push({ path: rel, action: before.existed ? 'restore' : 'delete' });
      } else if (before && nowXy) {
        changed.push({ path: rel, action: before.existed ? 'restore' : 'delete' });
      }
    }
    result.changedFiles = changed;
    result.canRestoreFiles = true;
    return result;
  }

  async restoreFiles(cp, changedFiles) {
    const manifest = JSON.parse(cp.manifest);
    const cwd = cp.cwd;
    for (const item of changedFiles) {
      const rel = item.path;
      const full = path.join(cwd, rel);
      const before = manifest.files[rel];
      if (before) {
        if (!before.existed) {
          await unlink(full).catch(e => { if (e.code !== 'ENOENT') throw e; });
        } else {
          const bytes = await readFile(path.join(this.dir, cp.id, before.blobId));
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, bytes);
        }
      } else if (item.action === 'delete') {
        await unlink(full).catch(e => { if (e.code !== 'ENOENT') throw e; });
      } else if (cp.head) {
        const blob = await git(cwd, ['show', `${cp.head}:${rel}`], { encoding: 'buffer', accept: [128] });
        if (!blob.code) {
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, blob.stdout);
        } else {
          await unlink(full).catch(e => { if (e.code !== 'ENOENT') throw e; });
        }
      }
    }
  }

  async rewind(threadId, messageId, { restoreFiles = false, chats } = {}) {
    const runtime = chats.runtime(threadId);
    if (runtime.busy || runtime.native || runtime.settingsBusy || chats.activeChildren(threadId)) {
      throw Error('请先停止当前任务或子会话后再回退');
    }
    const plan = await this.preview(threadId, messageId);
    const cp = this.find(threadId, messageId);
    if (restoreFiles) {
      if (!cp || !plan.canRestoreFiles) throw Error(plan.fileReason || '当前检查点不支持回退文件');
      await this.restoreFiles(cp, plan.changedFiles);
    }
    const msgRow = this.db.prepare('SELECT seq FROM messages WHERE threadId=? AND id=?').get(threadId, messageId);
    if (runtime.agent) {
      await runtime.agent.close().catch(() => {});
      runtime.agent = null;
      runtime.info = null;
    }
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM messages WHERE threadId=? AND seq>=?').run(threadId, msgRow.seq);
      db.prepare('DELETE FROM checkpoints WHERE threadId=? AND beforeSeq>=?').run(threadId, msgRow.seq - 1);
      // Clear native sessionId and seed remaining history cleanly via thread_library on next prompt.
      const remaining = db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE threadId=?').get(threadId).s;
      db.prepare('UPDATE threads SET sessionId=NULL, updated=? WHERE id=?').run(Date.now(), threadId);
      db.prepare(`INSERT INTO thread_library(threadId, forkSeq, seededSession) VALUES (?, ?, NULL)
        ON CONFLICT(threadId) DO UPDATE SET forkSeq=excluded.forkSeq, seededSession=NULL`).run(threadId, remaining);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    if (restoreFiles && cp) {
      await rm(path.join(this.dir, cp.id), { recursive: true, force: true }).catch(() => {});
    }
    chats.change(threadId);
    chats.change(threadId, 'repo');
    chats.change(threadId, 'state');
    return {
      promptText: plan.promptText,
      droppedMessages: plan.dropCount,
      restoredFiles: restoreFiles ? plan.changedFiles.length : 0,
    };
  }
}
