import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import pty from 'node-pty';
import { resolveTool, agyEnvironment } from './executables.mjs';

const reconnectMs = 60_000;
const maxHistoryBytes = 2 * 1024 * 1024;

function dimensions(cols, rows) {
  if (!Number.isInteger(cols) || cols < 2 || cols > 1000 ||
      !Number.isInteger(rows) || rows < 1 || rows > 500) {
    throw Error('终端尺寸超出范围');
  }
  return { cols, rows };
}

function launchOptions(kind, lease, selection) {
  if (kind === 'powershell') {
    return { file: path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoLogo', '-NoProfile'] };
  }
  if (kind !== 'agy') throw Error('未知终端类型');
  if (!selection?.available || (lease && lease.model !== selection.id)) throw Error('请选择当前可用的型号');
  const model = selection.id;
  const settings = { model: selection.name, useG1Credits: false, agentMode: '' };
  // agy stores the display label in settings. Its separate --model flag resolves before the catalog loads.
  const args = ['--settings', JSON.stringify(settings)];
  if (lease?.mode === 'plan') args.push('--mode', 'plan');
  else if (lease?.mode === 'accept-edits') args.push('--mode', 'accept-edits');
  else if (lease?.auto) args.push('--mode', 'auto');
  if (lease) args.push('--conversation', lease.sessionId, ...lease.args);
  return { file: process.env.AGY_BIN || resolveTool('agy'), args, model };
}

function publish(session, event, payload) {
  const seq = ++session.last;
  const frame = `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  const bytes = Buffer.byteLength(frame);
  session.history.set(seq, { frame, bytes });
  session.bytes += bytes;
  while (session.history.size > 1 && (session.bytes > maxHistoryBytes || session.history.size > 4096)) {
    const first = session.history.keys().next().value;
    session.bytes -= session.history.get(first).bytes;
    session.history.delete(first);
  }
  for (const flush of session.readers) flush();
}

export class NativeTerminals {
  #sessions = new Map();
  get hasActiveAgy() { return [...this.#sessions.values()].some(s => s.kind === 'agy' && s.child); }
  #getRepoPath;
  #spawn;

  constructor(getRepoPath, spawn = pty.spawn) {
    this.#getRepoPath = getRepoPath;
    this.#spawn = spawn;
  }

  // Only CliTools supplies the second argument, after resolving the workspace and acquiring the lock.
  create({ repoId, cols, rows, kind = 'agy' }, { cwd, lease, selection, onExit } = {}) {
    const size = dimensions(cols, rows);
    cwd ??= this.#getRepoPath(repoId);
    if (!path.isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw Error('仓库目录不存在');
    }
    const { file, args, model } = launchOptions(kind, lease, selection);
    const child = this.#spawn(file, args, {
      cwd, env: kind === 'agy' ? agyEnvironment() : process.env, useConptyDll: true, ...size,
    });
    const id = randomUUID();
    const session = { child, kind, closing: false, last: 0, history: new Map(), bytes: 0, readers: new Set(), timer: null };
    const finished = Promise.withResolvers();
    session.finished = finished.promise;
    this.#sessions.set(id, session);
    child.onData(text => publish(session, 'output', text));
    child.onExit(async ({ exitCode }) => {
      // node-pty 1.1.0 can leave its Windows pipe worker listening after EOF.
      // The output socket has drained before onExit fires.
      const closed = session.closing;
      session.closing = true;
      clearTimeout(session.timer);
      try {
        child._agent?._conoutSocketWorker?.dispose();
        if (!closed) child.kill();
      } catch {
        // onExit is the PTY's exit notification, even if a worker is already disposed.
      } finally {
        let releaseError;
        try { await onExit?.(); }
        catch (error) { releaseError = '终端已退出，交还图形会话时出错。' + error.message; }
        session.child = null;
        publish(session, 'exit', { exitCode, closed, error: releaseError });
        finished.resolve();
      }
      // Keep the tail long enough for a disconnected browser to receive the exit.
      session.timer = setTimeout(() => this.#sessions.delete(id), reconnectMs).unref();
    });
    this.#expireDetached(id, session);
    return { id, kind, model, scope: kind === 'powershell' ? 'project' : lease ? 'conversation' : 'independent' };
  }

  #expireDetached(id, session) {
    if (session.readers.size || !session.child || session.closing) return;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.close({ id }), reconnectMs).unref();
  }

  #live(id) {
    const session = this.#sessions.get(id);
    if (!session?.child || session.closing) throw Error('终端会话已结束');
    return session.child;
  }

  input({ id, data }) {
    if (typeof data !== 'string' || data.length > 64 * 1024) throw Error('终端输入无效或过长');
    this.#live(id).write(data);
    return { ok: true };
  }

  resize({ id, cols, rows }) {
    dimensions(cols, rows);
    this.#live(id).resize(cols, rows);
    return { ok: true };
  }

  close({ id }) {
    const session = this.#sessions.get(id);
    if (session?.child && !session.closing) {
      session.closing = true;
      try {
        session.child.kill();
        clearTimeout(session.timer);
      } catch (error) {
        session.closing = false;
        this.#expireDetached(id, session);
        throw error;
      }
    }
    return { ok: true };
  }

  async dispose() {
    const finished = [...this.#sessions.values()].map(s => s.finished);
    for (const id of this.#sessions.keys()) this.close({ id });
    await Promise.all(finished);
  }

  stream({ id }, res) {
    const session = this.#sessions.get(id);
    const lastId = res.req.headers['last-event-id'] ?? '0';
    let cursor = Number(lastId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    if (!session) {
      res.end('event: expired\ndata: {}\n\n');
      return;
    }

    let blocked = false;
    function flush() {
      if (blocked || res.destroyed || res.writableEnded) return;
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > session.last ||
          (cursor < session.last && !session.history.has(cursor + 1))) {
        res.end('event: gap\ndata: {}\n\n');
        return;
      }
      while (cursor < session.last) {
        if (!res.write(session.history.get(++cursor).frame)) {
          blocked = true;
          return;
        }
      }
      if (!session.child) res.end();
    }
    if (session.child) clearTimeout(session.timer);
    session.readers.add(flush);
    res.on('drain', () => { blocked = false; flush(); });
    const heartbeat = setInterval(() => {
      // A peer that cannot drain even once in this interval must reconnect.
      if (blocked) res.destroy();
      else if (!res.writableEnded) blocked = !res.write(': keepalive\n\n');
    }, 15_000).unref();
    res.once('close', () => {
      clearInterval(heartbeat);
      session.readers.delete(flush);
      this.#expireDetached(id, session);
    });
    res.write('retry: 1000\n\n');
    flush();
  }
}
