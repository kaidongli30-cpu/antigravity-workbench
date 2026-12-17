import {reportedSelection} from './model-catalog.mjs';
import { spawn } from 'node:child_process';
import { resolveTool, agyEnvironment } from './executables.mjs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const denied = Object.freeze({ outcome: 'cancelled' });

function directoryKey(directory) {
  if (typeof directory !== 'string') return null;
  try {
    if (directory.startsWith('file:')) directory = fileURLToPath(directory);
    else if (process.platform==='win32' && /^\/[a-z]:\//i.test(directory)) {
      // ACP returns a URL pathname, including percent escapes for spaces, %, and CJK.
      directory = fileURLToPath(new URL('file://'+directory));
    }
    if (process.platform === 'win32') {
      // agy 1.5.19 returns Windows cwd entries such as /C:/Projects/example.
      directory = directory.replace(/^\/(?=[a-z]:[\\/])/i, '').toLowerCase();
    }
    return path.isAbsolute(directory) ? path.resolve(directory) : null;
  } catch {
    return null;
  }
}

function rpcError(error) {
  return Object.assign(new Error(error?.message || 'ACP 请求失败'), {
    code: error?.code, data: error?.data,
  });
}

function additionalDirectories(args) {
  const directories = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--add-dir') continue;
    const dir = args[++i];
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Error('--add-dir 需要完整的目录路径');
    directories.push(dir);
  }
  return directories;
}

function applyConfig(info, options) {
  info.configOptions = options;
  const value = id => options.find(option => option.id === id)?.currentValue;
  const model = value('model');
  const effort = value('thought_level');
  // agy splits one legacy model ID into two select controls. Only report advertised IDs.
  const available = info.models?.availableModels;
  const exact = [effort && model + '-' + effort, model]
    .find(id => id && available?.some(entry => entry.modelId === id));
  if (exact) info.models.currentModelId = exact;
  if (info.modes && value('mode')) info.modes.currentModeId = value('mode');
}

// One process and at most one open session per Agent. list() also works before open().
export class Agent {
  #child;
  #initialized;
  #closed;
  #exited;
  #opening = false;
  #loadingId;
  #info;
  #busy = false;
  #turn;
  #turns = new Set();
  #nextId = 1;
  #pending = new Map();
  #permissions = new Map();
  #children = new Map();
  #openingUpdates;
  #replay;
  #backgroundCancelled = false;

  constructor({
    cwd, onUpdate, onPermission, onExit, onChild, mcpServers = [],
    command = process.env.AGY_BIN || resolveTool('agy'),
    args = ['acp'], requestTimeoutMs = 60_000, promptTimeoutMs = 30 * 60_000,
    cancelTimeoutMs = 5_000, permissionTimeoutMs = 5 * 60_000,
  }) {
    this.cwd = path.resolve(cwd);
    this.onUpdate = onUpdate;
    this.onPermission = onPermission;
    this.onChild = typeof onChild === 'function' ? onChild : null;
    this.onExit = onExit;
    this.mcpServers = mcpServers;
    this.command = command;
    this.args = args;
    this.timeouts = { requestTimeoutMs, promptTimeoutMs, cancelTimeoutMs, permissionTimeoutMs };
  }

  #start() {
    if (this.#closed) throw this.#closed;
    if (this.#initialized) return this.#initialized;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd, env: agyEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child = child;
    this.#exited = new Promise(resolve => child.once('close', resolve));
    child.stderr.resume();
    child.on('error', error => this.#stop(error));
    child.stdin.on('error', error => this.#stop(error));
    child.stdout.on('error', error => this.#stop(error));
    child.on('close', (code, signal) => this.#stop(new Error('agy ACP 进程已退出 (' + (signal ?? code) + ')')));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (!line.trim() || this.#closed) return;
      try {
        this.#receive(JSON.parse(line));
      } catch (error) {
        this.#stop(error);
      }
    });
    lines.on('close', () => this.#stop(new Error('agy ACP 输出连接已关闭')));
    this.#initialized = this.#request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'antigravity-workbench', version: '0.1.0' },
      clientCapabilities: this.onChild ? { subagents: {} } : {},
    }).then(result => {
      if (result?.protocolVersion !== 1) throw new Error('agy 未协商到 ACP 协议版本 1');
      return result;
    }).catch(error => { this.#stop(error); throw error; });
    return this.#initialized;
  }

  #send(message) {
    if (this.#closed) throw this.#closed;
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #request(method, params, timeout = this.timeouts.requestTimeoutMs, accept) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        // The peer may still be changing state. Never reuse an ambiguous session.
        if (method === 'session/prompt') this.cancel();
        this.#stop(new Error('agy ACP 请求超时：' + method));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer, accept });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #receive(message) {
    if (message.jsonrpc !== '2.0') throw new Error('agy 返回了无效的 ACP 消息');
    const { id, method, params } = message;
    if (method && id != null) {
      if (method === 'session/request_permission') this.#permission(id, params);
      else this.#send({ id, error: { code: -32601, message: 'Unsupported client method: ' + method } });
    } else if (method === 'session/update') {
      // load emits replay chunks BEFORE responding with session metadata.
      const expected = this.#info?.sessionId ?? this.#loadingId;
      if (!params?.update) return;
      if (this.onChild) {
        if (this.#info || this.#replay) this.#route(expected, params);
        else this.#openingUpdates?.push(params);
      } else if (expected ? params.sessionId === expected : this.#opening) {
        this.#rootUpdate(params.update);
      }
    } else if (!method) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      if (message.error) pending.reject(rpcError(message.error));
      else if (Object.hasOwn(message, 'result')) {
        // Handle the load boundary on the wire. More lines from this same stdout
        // read can arrive before the continuation of open() gets to run.
        try { pending.resolve(pending.accept ? pending.accept(message.result) : message.result); }
        catch (error) { pending.reject(error); this.#stop(error); }
      }
      else pending.reject(new Error('agy 的 ACP 应答缺少 result 或 error'));
    }
  }

  #rootUpdate(update) {
    if (this.#info && update.sessionUpdate === 'config_option_update') applyConfig(this.#info, update.configOptions);
    if (this.#info?.modes && update.sessionUpdate === 'current_mode_update') this.#info.modes.currentModeId = update.currentModeId;
    this.onUpdate?.(update);
  }

  #route(rootSessionId, { sessionId, update }) {
    if (!rootSessionId || (sessionId !== rootSessionId && !this.#children.has(sessionId))) return;
    if (update.sessionUpdate === 'subagent_update') {
      const id = update.sessionId;
      if (typeof id !== 'string' || !id || id === rootSessionId || id === sessionId) return;
      const child = this.#children.get(id) ?? { parentSessionId: sessionId, state: null, canCancel: false, stopping: false };
      if (child.parentSessionId !== sessionId) return;
      if (Object.hasOwn(update, 'title')) child.title = update.title;
      if (!this.#replay) {
        if (Object.hasOwn(update, 'state')) {
          child.state = update.state;
          if (child.state?.state === 'idle' && child.state.stopReason === 'cancelled') this.#settle(id);
          if (child.state?.state === 'idle') child.stopping = false;
        }
        if (Object.hasOwn(update, 'capabilities')) {
          const cancel = update.capabilities?.cancel;
          child.canCancel = cancel != null && typeof cancel === 'object' && !Array.isArray(cancel);
        }
      }
      this.#children.set(id, child);
    } else if (sessionId === rootSessionId && !['session_message', 'session_message_chunk'].includes(update.sessionUpdate)) {
      this.#rootUpdate(update);
      return;
    }
    if (!this.#replay && sessionId !== rootSessionId && update.sessionUpdate === 'config_option_update') {
      this.#children.get(sessionId).selection = reportedSelection(update.configOptions);
    }
    if (this.#replay) this.#replay.push({ sessionId, update });
    else this.onChild({ type: 'update', rootSessionId, sessionId, update });
  }

  // No historical row can authorize a request on this connection.
  childStatus(sessionId) {
    const child = this.#children.get(sessionId);
    if (this.#closed || !this.#info || !child) return null;
    return { rootSessionId: this.#info.sessionId, state: child.state, selection:child.selection, canCancel: child.canCancel, stopping: child.stopping };
  }

  cancelChild(sessionId) {
    const status = this.childStatus(sessionId);
    if (!status?.canCancel || status.stopping) return false;
    this.#send({ method: 'session/cancel', params: { sessionId } });
    this.#children.get(sessionId).stopping = true;
    this.#settle(sessionId);
    return true;
  }

  #settle(sessionId, turn) {
    for (const [finish, owner] of this.#permissions) {
      if ((sessionId === undefined || owner.sessionId === sessionId) && (!turn || turn === owner.turn)) finish();
    }
  }

  #permission(id, params) {
    const options = params?.options;
    const sessionId = params?.sessionId;
    const root = this.#info?.sessionId ?? this.#loadingId;
    const child = this.#children.get(sessionId);
    const background = this.onChild && this.#info && this.#children.size && !this.#backgroundCancelled;
    const activeTurn = this.#turns.size > 0 && !this.#turn?.cancelled;
    const allowed = child ? !child.stopping : sessionId === root && (activeTurn || (!this.#turns.size && background));
    if (!allowed ||
        !Array.isArray(options) || !options.length || !this.onPermission) {
      this.#send({ id, result: { outcome: denied } });
      return;
    }
    const offered = new Set(options.map(option => option?.optionId));
    const controller = new AbortController();
    const finish = (decision = denied) => {
      if (!this.#permissions.delete(finish)) return;
      clearTimeout(timer);
      controller.abort();
      const valid = decision?.outcome === 'selected' && typeof decision.optionId === 'string' &&
        offered.has(decision.optionId);
      const outcome = valid ? { outcome: 'selected', optionId: decision.optionId } : denied;
      if (!this.#closed) this.#send({ id, result: { outcome } });
    };
    const timer = setTimeout(finish, this.timeouts.permissionTimeoutMs);
    this.#permissions.set(finish, { sessionId, turn: child ? undefined : this.#turn });
    let request = params;
    let source;
    if (child) {
      source = { rootSessionId: root, parentSessionId: child.parentSessionId, sessionId, title: child.title ?? null,
        signal: controller.signal };
      const label = child.title ? child.title + ' · ' + sessionId : sessionId;
      request = { ...params, toolCall: { ...params.toolCall, title: '子会话「' + label + '」 · ' + (params.toolCall?.title || '工具请求许可') } };
    } else if (!this.#turn && background) {
      source = { rootSessionId: root, parentSessionId: null, sessionId, title: null, signal: controller.signal };
    }
    Promise.resolve().then(() => {
      if (!this.#permissions.has(finish)) return denied;
      return source ? this.onPermission(request, source) : this.onPermission(request);
    })
      .then(finish, () => finish()).catch(error => this.#stop(error));
  }

  #stop(error, expected = false) {
    if (this.#closed) return;
    this.#closed = error;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    clearTimeout(this.#turn?.timer);
    for (const turn of this.#turns) clearTimeout(turn.timer);
    this.#turns.clear();
    this.#turn = undefined;
    this.#settle();
    this.#children.clear();
    this.#replay = this.#openingUpdates = undefined;
    if (this.#child) {
      // EOF gives agy a chance to release MCP subprocesses. Bound an unresponsive exit.
      this.#child.stdin.end();
      const kill = setTimeout(() => this.#child.kill('SIGKILL'), 1500);
      this.#exited.then(() => clearTimeout(kill));
    }
    this.onExit?.(expected ? null : error);
  }

  async open(sessionId) {
    if (this.#opening || this.#info) throw new Error('此 Agent 已有会话');
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId)) {
      throw new TypeError('无效的 ACP 会话 ID');
    }
    this.#opening = true;
    this.#loadingId = sessionId;
    try {
      const { agentCapabilities: capabilities = {}, agentInfo } = await this.#start();
      if (sessionId && !capabilities.loadSession && !capabilities.sessionCapabilities?.load) {
        throw new Error('agy 未声明支持载入会话');
      }
      const params = { cwd: this.cwd, mcpServers: this.mcpServers };
      const directories = additionalDirectories(this.args);
      if (directories.length) {
        if (!capabilities.sessionCapabilities?.additionalDirectories) {
          throw Error('当前 ACP 引擎未声明 sessionCapabilities.additionalDirectories，无法打开带额外目录的会话');
        }
        params.additionalDirectories = directories;
      }
      if (sessionId) params.sessionId = sessionId;
      if (this.onChild) {
        if (sessionId) this.#replay = [];
        else this.#openingUpdates = [];
      }
      return await this.#request(sessionId ? 'session/load' : 'session/new', params, undefined, result => {
        const id = result?.sessionId ?? sessionId;
        if (typeof id !== 'string' || !id || (sessionId && id !== sessionId)) throw new Error('agy 返回了无效的会话 ID');
        this.#info = { ...result, sessionId: id, configOptions: result?.configOptions ?? [], capabilities, agentInfo };
        if (this.#replay?.length) this.onChild({ type: 'replay', rootSessionId: id, updates: this.#replay });
        this.#replay = undefined;
        for (const frame of this.#openingUpdates ?? []) this.#route(id, frame);
        return this.#info;
      });
    } catch (error) {
      this.#settle();
      this.#children.clear();
      throw error;
    } finally {
      this.#replay = this.#openingUpdates = undefined;
      this.#opening = false;
      this.#loadingId = undefined;
    }
  }

  // A normal project has one cwd. Unbound workbench chats each have a directory
  // immediately under the workbench root, so the peer's exact-cwd filter is unusable.
  async list({ workbenchRoot } = {}) {
    const scoped = workbenchRoot != null;
    const directory = directoryKey(scoped ? workbenchRoot : this.cwd);
    if (!directory) throw new TypeError('无效的 ACP 历史根目录');
    const { agentCapabilities } = await this.#start();
    if (!agentCapabilities?.sessionCapabilities?.list) throw new Error('agy 未声明支持会话列表');
    const sessions = [];
    const cursors = new Set();
    let cursor;
    do {
      const params = scoped ? { cursor } : { cwd: this.cwd, cursor };
      const page = await this.#request('session/list', params);
      if (!Array.isArray(page?.sessions)) throw new Error('agy 返回了无效的会话列表');
      for (const session of page.sessions) {
        const workbenchCwd = directoryKey(session?.cwd);
        if (!workbenchCwd) continue;
        if (scoped ? workbenchCwd !== directory && path.dirname(workbenchCwd) === directory : workbenchCwd === directory) {
          sessions.push({ ...session, workbenchCwd });
        }
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('agy 返回了重复的会话列表游标');
      cursors.add(cursor);
    } while (cursor);
    return sessions;
  }

  #idleSession() {
    if (this.#closed) throw this.#closed;
    if (!this.#info) throw new Error('请先打开 ACP 会话');
    if (this.#turns.size || this.#busy) throw new Error('当前 ACP 会话正忙');
    return this.#info.sessionId;
  }

  get canFork() {
    return !this.#closed && Boolean(this.#info?.capabilities?.sessionCapabilities?.fork);
  }

  async fork({ cwd, messageId } = {}) {
    if (this.#closed) throw this.#closed;
    if (!this.#info) throw new Error('请先打开 ACP 会话');
    if (!this.#info.capabilities?.sessionCapabilities?.fork) throw new Error('当前 agy 版本未声明支持原生分叉');
    const params = { sessionId: this.#info.sessionId, cwd: cwd ? path.resolve(cwd) : this.cwd };
    if (messageId) params._meta = { jetbrains: { air: { fork: { messageId } } } };
    return this.#request('session/fork', params);
  }

  async #change(method, params) {
    const sessionId = this.#idleSession();
    this.#busy = true;
    try {
      const result = await this.#request(method, { sessionId, ...params });
      if (result?.configOptions) applyConfig(this.#info, result.configOptions);
      if (params.modeId && this.#info.modes) {
        this.#info.modes.currentModeId = params.modeId;
        const mode = this.#info.configOptions.find(option => option.id === 'mode');
        if (mode) mode.currentValue = params.modeId;
      }
      if (params.modelId && this.#info.models && !result?.configOptions) {
        this.#info.models.currentModelId = result?.models?.currentModelId ?? result?.currentModelId ?? params.modelId;
      }
      return result;
    } finally {
      this.#busy = false;
    }
  }

  configure(configId, value) {
    return this.#change('session/set_config_option', { configId, value });
  }

  setMode(modeId) {
    return this.#change('session/set_mode', { modeId });
  }

  // Use the exact availableModels ID for legacy model+effort selections.
  setModel(modelId) {
    return this.#change('session/set_model', { modelId });
  }

  async #runPrompt(sessionId, blocks, steered = false) {
    if (!Array.isArray(blocks) || !blocks.length) throw new TypeError('ACP 消息需要至少一个内容块');
    const turn = { cancelled: false, steered };
    this.#turns.add(turn);
    this.#turn = turn;
    this.#backgroundCancelled = false;
    const finish = result => {
      if (this.#turns.delete(turn)) {
        clearTimeout(turn.timer);
        if (this.#turns.size === 0) {
          this.#turn = undefined;
          this.#settle(sessionId);
        } else if (this.#turn === turn) {
          this.#turn = [...this.#turns].at(-1);
        }
      }
      return result;
    };
    try {
      return await this.#request('session/prompt', { sessionId, prompt: blocks }, this.timeouts.promptTimeoutMs,
        this.onChild ? finish : undefined);
    } finally {
      finish();
    }
  }

  async prompt(blocks) {
    const sessionId = this.#idleSession();
    return this.#runPrompt(sessionId, blocks, false);
  }

  async steer(blocks) {
    if (this.#closed) throw this.#closed;
    if (!this.#info) throw new Error('请先打开 ACP 会话');
    if (this.#busy) throw new Error('当前 ACP 会话正在变更配置');
    if (!this.#turns.size || this.#turn?.cancelled) throw new Error('当前没有可引导的活跃回合');
    return this.#runPrompt(this.#info.sessionId, blocks, true);
  }

  cancel() {
    if (this.#closed || this.#turn?.cancelled) return false;
    if (!this.#turns.size) {
      if (!this.#info || !this.#children.size || this.#backgroundCancelled) return false;
      this.#backgroundCancelled = true;
      this.#send({ method: 'session/cancel', params: { sessionId: this.#info.sessionId } });
      this.#settle(this.#info.sessionId);
      return true;
    }
    for (const turn of this.#turns) turn.cancelled = true;
    this.#backgroundCancelled = true;
    this.#send({ method: 'session/cancel', params: { sessionId: this.#info.sessionId } });
    this.#settle(this.#info.sessionId);
    if (this.#turn && !this.#turn.timer) {
      this.#turn.timer = setTimeout(() => {
        this.#stop(new Error('agy ACP 取消超时，已关闭连接'));
      }, this.timeouts.cancelTimeoutMs);
    }
    return true;
  }

  close() {
    if (!this.#closed) {
      this.#settle();
      if (this.#turn && !this.#turn.cancelled) this.cancel();
      if (this.#info?.capabilities.sessionCapabilities?.close) {
        this.#send({ id: this.#nextId++, method: 'session/close', params: { sessionId: this.#info.sessionId } });
      }
      this.#stop(new Error('ACP 连接已关闭'), true);
    }
    return this.#exited ?? Promise.resolve();
  }
}
