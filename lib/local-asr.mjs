import { spawn as defaultSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const maxWavBase64Chars = 16 * 1024 * 1024; // ~12 MB WAV (~6 min 16kHz mono PCM16)
const defaultIdleMs = 15 * 60_000;

export function cleanTranscript(text = '') {
  return String(text || '')
    .replace(/<\|[^|]*\|>/g, '')
    .replace(/(?<=[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef])/g, '')
    .trim();
}

export class LocalAsr {
  #proc = null;
  #readyPromise = null;
  #pending = new Map();
  #idleTimer = null;

  constructor({
    root,
    dataDir,
    spawn = defaultSpawn,
    idleMs = defaultIdleMs,
    timeoutMs = 30_000,
  } = {}) {
    this.root = root;
    this.dataDir = dataDir;
    this.spawn = spawn;
    this.idleMs = idleMs;
    this.timeoutMs = timeoutMs;
    this.loaded = false;
  }

  loadConfig() {
    let fileCfg = {};
    if (this.dataDir) {
      const cfgPath = path.join(this.dataDir, 'local-asr.json');
      if (statSync(cfgPath, { throwIfNoEntry: false })?.isFile()) {
        try { fileCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) || {}; } catch {}
      }
    }
    const pythonPath = String(process.env.WORKBENCH_ASR_PYTHON || fileCfg.pythonPath || '').trim();
    const modelDir = String(process.env.WORKBENCH_ASR_MODEL_DIR || fileCfg.modelDir || '').trim();
    if (!pythonPath || !modelDir) return null;
    if (!statSync(pythonPath, { throwIfNoEntry: false })?.isFile()) return null;
    const hasInt8 = statSync(path.join(modelDir, 'model.int8.onnx'), { throwIfNoEntry: false })?.isFile();
    const hasFull = statSync(path.join(modelDir, 'model.onnx'), { throwIfNoEntry: false })?.isFile();
    const hasTokens = statSync(path.join(modelDir, 'tokens.txt'), { throwIfNoEntry: false })?.isFile();
    if ((!hasInt8 && !hasFull) || !hasTokens) return null;
    return { pythonPath, modelDir };
  }

  status() {
    const cfg = this.loadConfig();
    return {
      available: Boolean(cfg),
      engine: cfg ? 'sensevoice' : 'browser',
      loaded: this.loaded,
    };
  }

  #touchIdle() {
    clearTimeout(this.#idleTimer);
    if (!this.#proc || !this.idleMs) return;
    this.#idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.#idleTimer.unref?.();
  }

  #ensureWorker() {
    if (this.#readyPromise && this.#proc) return this.#readyPromise;
    const cfg = this.loadConfig();
    if (!cfg) return Promise.reject(Error('本机未配置 SenseVoice 语音识别模型'));
    const script = path.join(this.root, 'lib', 'asr-worker.py');
    const child = this.spawn(cfg.pythonPath, ['-u', script, cfg.modelDir], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    this.#proc = child;
    this.loaded = false;

    let stderrBuf = '';
    child.stderr?.on('data', chunk => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-2000);
    });

    const rl = readline.createInterface({ input: child.stdout });
    const readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const failAll = err => {
        if (!settled) { settled = true; reject(err); }
        for (const { reject: rej, timer } of this.#pending.values()) {
          clearTimeout(timer);
          rej(err);
        }
        this.#pending.clear();
      };

      rl.on('line', line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.ready) {
          this.loaded = true;
          this.#touchIdle();
          if (!settled) { settled = true; resolve(); }
          return;
        }
        if (msg.id && this.#pending.has(msg.id)) {
          const item = this.#pending.get(msg.id);
          this.#pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(Error(msg.error));
          else item.resolve(msg);
          return;
        }
        if (msg.error && !settled) {
          failAll(Error(msg.error));
        }
      });

      child.on('error', err => {
        if (this.#proc === child) { this.#proc = null; this.#readyPromise = null; this.loaded = false; }
        failAll(Error('启动本地语音识别失败：' + (err?.message || String(err))));
      });

      child.on('close', code => {
        rl.close();
        if (this.#proc === child) { this.#proc = null; this.#readyPromise = null; this.loaded = false; }
        clearTimeout(this.#idleTimer);
        failAll(Error(`本地语音识别进程已退出（${code ?? '未知'}）${stderrBuf ? '：' + stderrBuf.trim() : ''}`));
      });
    });

    this.#readyPromise = readyPromise;
    return readyPromise;
  }

  async warmup() {
    if (!this.loadConfig()) return { available: false, loaded: false };
    await this.#ensureWorker();
    return { available: true, loaded: true, engine: 'sensevoice' };
  }

  async transcribe({ wavBase64 } = {}) {
    if (typeof wavBase64 !== 'string' || !wavBase64 || wavBase64.length > maxWavBase64Chars) {
      throw Error('录音数据无效或过长（单次请控制在 5 分钟以内）');
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(wavBase64)) throw Error('录音数据格式无效');
    await this.#ensureWorker();
    if (!this.#proc || this.#proc.stdin.destroyed) throw Error('本地语音识别服务未就绪');
    const id = randomUUID();
    this.#touchIdle();
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(Error('本地语音识别超时，请重试'));
      }, this.timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      this.#proc.stdin.write(JSON.stringify({ id, wavBase64 }) + '\n');
    });
    this.#touchIdle();
    return {
      text: cleanTranscript(res.text || ''),
      elapsedMs: res.elapsedMs ?? 0,
      engine: 'sensevoice',
    };
  }

  async handle(b) {
    switch (b?.op) {
      case 'status': return this.status();
      case 'warmup': return this.warmup();
      case 'transcribe': return this.transcribe({ wavBase64: b.wavBase64 });
      default: throw Error('未知的语音识别操作');
    }
  }

  close() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    const proc = this.#proc;
    this.#proc = null;
    this.#readyPromise = null;
    this.loaded = false;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(Error('工作台正在关闭'));
    }
    this.#pending.clear();
    if (proc) {
      try { proc.kill(); } catch {}
    }
  }
}
