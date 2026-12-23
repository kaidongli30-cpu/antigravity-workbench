import { spawn as defaultSpawn } from 'node:child_process';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pairTtlMs = 30 * 60_000;
const defaultSessionTtlMs = 7 * 24 * 60 * 60_000;
const defaultReconnectDelaysMs = [3000, 6000, 12000, 20000, 30000];
const maxShortCodeAttempts = 5;
const cookieName = 'agy_remote';
const tunnelUrlPattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function hashToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

export function findCloudflared() {
  const candidates = [];
  if (process.env.CLOUDFLARED_BIN) candidates.push(process.env.CLOUDFLARED_BIN);
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1');
    if (path.isAbsolute(clean)) candidates.push(path.join(clean, exe));
  }
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    );
  }
  for (const file of candidates) {
    if (file && statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return null;
}

export function lanAddresses() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      const priority = /^192\.168\./.test(info.address) ? 0
        : /^10\./.test(info.address) ? 1
        : /^172\.(?:1[6-9]|2\d|3[01])\./.test(info.address) ? 2 : 3;
      const virtual = /vethernet|wsl|docker|hyper-v|virtualbox|vmware|loopback/i.test(name);
      result.push({ name, address: info.address, priority: priority + (virtual ? 10 : 0) });
    }
  }
  result.sort((a, b) => a.priority - b.priority || a.address.localeCompare(b.address));
  return result.map(({ name, address }) => ({ name, address }));
}

export function parseDeviceLabel(ua = '') {
  const s = String(ua || '');
  const osName = /iPhone/i.test(s) ? 'iPhone'
    : /iPad/i.test(s) ? 'iPad'
    : /Android/i.test(s) ? 'Android 手机'
    : /Macintosh|Mac OS X/i.test(s) ? 'Mac'
    : /Windows/i.test(s) ? 'Windows'
    : /Linux/i.test(s) ? 'Linux' : '远程设备';
  const browser = /Edg\//i.test(s) ? 'Edge'
    : /MicroMessenger/i.test(s) ? '微信浏览器'
    : /CriOS|Chrome\//i.test(s) ? 'Chrome'
    : /Firefox|FxiOS/i.test(s) ? 'Firefox'
    : /Safari\//i.test(s) ? 'Safari' : '';
  return browser ? `${osName} · ${browser}` : osName;
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

async function defaultQrSvg(text) {
  if (!text) return '';
  try {
    const mod = await import('qrcode');
    const qr = mod.default || mod;
    return await qr.toString(text, {
      type: 'svg',
      margin: 2,
      width: 220,
      errorCorrectionLevel: 'M',
      color: { dark: '#1a1420', light: '#ffffff' },
    });
  } catch {
    return '';
  }
}

export class RemoteControl {
  #tunnelProc = null;
  #tunnelSeq = 0;
  #reconnectTimer = null;
  #lastPersistAt = 0;

  constructor({
    port = 3000,
    dataDir = null,
    onChanged = () => {},
    spawn = defaultSpawn,
    findBin = findCloudflared,
    qrSvg = defaultQrSvg,
    getLan = lanAddresses,
    registerDelayMs = 2000,
    sessionTtlMs = defaultSessionTtlMs,
    reconnectDelaysMs = defaultReconnectDelaysMs,
  } = {}) {
    this.port = port;
    this.dataDir = dataDir;
    this.onChanged = onChanged;
    this.spawn = spawn;
    this.findBin = findBin;
    this.qrSvg = qrSvg;
    this.getLan = getLan;
    this.registerDelayMs = registerDelayMs;
    this.sessionTtlMs = sessionTtlMs;
    this.reconnectDelaysMs = reconnectDelaysMs;
    this.enabled = false;
    this.tunnelEnabled = false;
    this.tunnelState = 'idle';
    this.tunnelMode = 'quick';
    this.tunnelUrl = null;
    this.tunnelError = '';
    this.reconnectAttempt = 0;
    this.pairToken = '';
    this.shortCode = '';
    this.pairExpiresAt = 0;
    this.failedShortAttempts = 0;
    this.sessions = new Map();
  }

  stateFile() {
    return this.dataDir ? path.join(this.dataDir, 'remote-state.json') : null;
  }

  pruneExpiredSessions(now = Date.now()) {
    let removed = false;
    for (const [hash, s] of this.sessions) {
      if (s.expiresAt && s.expiresAt <= now) {
        this.sessions.delete(hash);
        removed = true;
      }
    }
    return removed;
  }

  persistState({ force = false } = {}) {
    const file = this.stateFile();
    if (!file) return;
    const now = Date.now();
    if (!force && now - this.#lastPersistAt < 60_000) return;
    this.pruneExpiredSessions(now);
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        enabled: this.enabled,
        tunnelEnabled: this.tunnelEnabled,
        sessions: [...this.sessions.values()].map(d => ({
          hash: d.hash,
          name: d.name,
          ip: d.ip,
          via: d.via,
          createdAt: d.createdAt,
          lastSeenAt: d.lastSeenAt,
          expiresAt: d.expiresAt,
        })),
      }, null, 2);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, payload, 'utf8');
      try {
        renameSync(tmp, file);
      } catch {
        writeFileSync(file, payload, 'utf8');
      }
      this.#lastPersistAt = now;
    } catch {}
  }

  restore() {
    const file = this.stateFile();
    if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (!saved || typeof saved !== 'object' || !saved.enabled) return false;
      const now = Date.now();
      this.sessions.clear();
      for (const s of Array.isArray(saved.sessions) ? saved.sessions : []) {
        if (!s || typeof s.hash !== 'string' || !/^[a-f0-9]{64}$/i.test(s.hash)) continue;
        if (s.expiresAt && s.expiresAt <= now) continue;
        this.sessions.set(s.hash, {
          hash: s.hash,
          name: String(s.name || '远程设备'),
          ip: String(s.ip || ''),
          via: s.via === 'tunnel' ? 'tunnel' : 'lan',
          createdAt: Number(s.createdAt) || now,
          lastSeenAt: Number(s.lastSeenAt) || now,
          expiresAt: Number(s.expiresAt) || (now + this.sessionTtlMs),
        });
      }
      this.enabled = true;
      this.tunnelEnabled = saved.tunnelEnabled !== false;
      this.issueCodes();
      if (this.tunnelEnabled) this.startTunnel();
      this.persistState({ force: true });
      this.onChanged();
      return true;
    } catch {
      return false;
    }
  }

  loadNamedTunnel() {
    if (!this.dataDir) return null;
    const cfgPath = path.join(this.dataDir, 'remote-tunnel.json');
    if (!statSync(cfgPath, { throwIfNoEntry: false })?.isFile()) return null;
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      const hostname = String(cfg?.hostname || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      const tunnel = String(cfg?.tunnel || '').trim();
      const credentialsFile = String(cfg?.credentialsFile || '').trim();
      if (!hostname || !/^[a-z0-9.-]+$/.test(hostname) || !tunnel || !credentialsFile) return null;
      if (!statSync(credentialsFile, { throwIfNoEntry: false })?.isFile()) return null;
      return { hostname, tunnel, credentialsFile };
    } catch {
      return null;
    }
  }

  isTunnelHost(host = '') {
    const h = String(host || '').toLowerCase();
    if (!h) return false;
    if (this.tunnelUrl) {
      try {
        if (new URL(this.tunnelUrl).host.toLowerCase() === h) return true;
      } catch {}
    }
    return h.endsWith('.trycloudflare.com');
  }

  localHosts() {
    return new Set([`localhost:${this.port}`, `127.0.0.1:${this.port}`]);
  }

  isLoopbackIp(ip = '') {
    const s = String(ip || '').toLowerCase();
    return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
  }

  hasProxyHeaders(req) {
    const h = req?.headers || {};
    return Boolean(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-real-ip'] || h['forwarded']);
  }

  isLocalOwner(req) {
    const host = req?.headers?.host?.toLowerCase();
    const remote = req?.socket?.remoteAddress || '';
    return this.isLoopbackIp(remote) && this.localHosts().has(host) && !this.hasProxyHeaders(req);
  }

  isAllowedHost(host = '') {
    const h = String(host || '').toLowerCase();
    if (this.localHosts().has(h)) return true;
    if (!this.enabled) return false;
    if (this.tunnelUrl) {
      try {
        if (new URL(this.tunnelUrl).host.toLowerCase() === h) return true;
      } catch {}
    }
    for (const item of this.getLan()) {
      if (`${item.address}:${this.port}`.toLowerCase() === h) return true;
    }
    return false;
  }

  isAllowedOrigin(origin, host) {
    if (!origin) return true;
    try {
      const u = new URL(origin);
      return ['http:', 'https:'].includes(u.protocol) && u.host.toLowerCase() === String(host || '').toLowerCase();
    } catch {
      return false;
    }
  }

  hasSession(id) {
    if (!id || !this.enabled) return false;
    const s = this.sessions.get(id);
    return Boolean(s && (!s.expiresAt || s.expiresAt > Date.now()));
  }

  logout(req) {
    const sid = parseCookies(req?.headers?.cookie)[cookieName];
    if (sid) {
      const sidHash = hashToken(sid);
      if (this.sessions.delete(sidHash)) {
        this.persistState({ force: true });
        this.onChanged();
      }
    }
    const secure = this.hasProxyHeaders(req) || req?.headers?.['x-forwarded-proto'] === 'https';
    return `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
  }

  authenticate(req) {
    if (this.isLocalOwner(req)) return { ok: true, local: true };
    if (!this.enabled) return { ok: false, reason: '远程控制未开启' };
    const cookies = parseCookies(req?.headers?.cookie);
    const sid = cookies[cookieName];
    if (!sid) return { ok: false, reason: '需要配对登录' };
    const sidHash = hashToken(sid);
    const now = Date.now();
    for (const [hash, session] of this.sessions) {
      if (safeEqual(hash, sidHash)) {
        if (session.expiresAt && session.expiresAt <= now) {
          this.sessions.delete(hash);
          this.persistState({ force: true });
          this.onChanged();
          return { ok: false, reason: '登录已过期，请重新扫码或输入配对码' };
        }
        session.lastSeenAt = now;
        this.persistState({ force: false });
        return { ok: true, local: false, sessionId: hash, session };
      }
    }
    return { ok: false, reason: '登录已失效，请重新扫码或输入配对码' };
  }

  issueCodes() {
    this.pairToken = randomBytes(20).toString('hex');
    this.shortCode = String(randomInt(100_000, 1_000_000));
    this.pairExpiresAt = Date.now() + pairTtlMs;
    this.failedShortAttempts = 0;
  }

  formatShortCode() {
    return this.shortCode ? `${this.shortCode.slice(0, 3)}-${this.shortCode.slice(3)}` : '';
  }

  ensureFreshCodes() {
    if (!this.pairToken || Date.now() >= this.pairExpiresAt) this.issueCodes();
  }

  pair({ code, userAgent = '', ip = '', secure = false, via = 'lan' }) {
    if (!this.enabled) throw Error('电脑端尚未开启远程控制');
    if (!this.pairToken || Date.now() >= this.pairExpiresAt) {
      this.issueCodes();
      this.onChanged();
      throw Error('配对码已过期，已在电脑端刷新，请查看最新配对码');
    }
    const raw = String(code || '').trim();
    if (!raw) throw Error('请输入配对码');
    const normalizedShort = raw.replace(/[\s-]+/g, '');
    const matchToken = safeEqual(raw, this.pairToken);
    const matchShort = /^\d{6}$/.test(normalizedShort) && safeEqual(normalizedShort, this.shortCode);
    if (!matchToken && !matchShort) {
      this.failedShortAttempts++;
      if (this.failedShortAttempts >= maxShortCodeAttempts) {
        this.issueCodes();
        this.onChanged();
        throw Error('配对码多次错误，已自动作废并刷新，请在电脑端重新扫码');
      }
      throw Error('配对码不正确，请核对后重试');
    }

    const rawToken = randomBytes(24).toString('hex');
    const hash = hashToken(rawToken);
    const now = Date.now();
    const device = {
      hash,
      name: parseDeviceLabel(userAgent),
      ip: String(ip || '').replace(/^::ffff:/, ''),
      via,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.sessions.set(hash, device);
    const maxAgeSec = Math.max(60, Math.floor(this.sessionTtlMs / 1000));
    const cookie = `${cookieName}=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
    this.persistState({ force: true });
    this.onChanged();
    return { ok: true, device: this.publicDevice(device), cookie };
  }

  publicDevice(d) {
    return {
      id: d.hash.slice(0, 12),
      name: d.name,
      ip: d.ip,
      via: d.via,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      expiresAt: d.expiresAt,
    };
  }

  revokeDevice(shortId) {
    for (const [hash] of this.sessions) {
      if (hash === shortId || hash.startsWith(shortId)) {
        this.sessions.delete(hash);
        this.persistState({ force: true });
        this.onChanged();
        return { revoked: true };
      }
    }
    throw Error('找不到这台远程设备');
  }

  revokeAllDevices() {
    const count = this.sessions.size;
    this.sessions.clear();
    if (this.enabled) this.issueCodes();
    this.persistState({ force: true });
    this.onChanged();
    return { revokedCount: count };
  }

  refreshCode() {
    if (!this.enabled) throw Error('请先开启远程控制');
    this.issueCodes();
    this.onChanged();
    return { ok: true };
  }

  stopTunnel({ preserveAttempt = false } = {}) {
    this.#tunnelSeq++;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    if (!preserveAttempt) this.reconnectAttempt = 0;
    const proc = this.#tunnelProc;
    this.#tunnelProc = null;
    this.tunnelUrl = null;
    this.tunnelState = 'idle';
    this.tunnelError = '';
    if (proc) {
      try { proc.kill(); } catch {}
    }
  }

  scheduleReconnect(seq, reason) {
    if (seq !== this.#tunnelSeq || !this.enabled || !this.tunnelEnabled) return;
    clearTimeout(this.#reconnectTimer);
    const delays = this.reconnectDelaysMs?.length ? this.reconnectDelaysMs : defaultReconnectDelaysMs;
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt++;
    const sec = Math.max(1, Math.round(delay / 1000));
    this.tunnelUrl = null;
    this.tunnelState = 'reconnecting';
    this.tunnelError = `${reason}，${sec} 秒后自动重连（第 ${this.reconnectAttempt} 次）…`;
    this.onChanged();
    this.#reconnectTimer = setTimeout(() => {
      if (seq !== this.#tunnelSeq || !this.enabled || !this.tunnelEnabled) return;
      this.#reconnectTimer = null;
      this.startTunnel({ preserveAttempt: true });
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  startTunnel({ preserveAttempt = false } = {}) {
    this.stopTunnel({ preserveAttempt });
    const bin = this.findBin();
    if (!bin) {
      this.tunnelState = 'error';
      this.tunnelError = '未检测到 cloudflared，请先安装 Cloudflare Tunnel（仍可使用家里同 Wi-Fi 局域网直连）。';
      this.onChanged();
      return;
    }
    const seq = ++this.#tunnelSeq;
    const named = this.loadNamedTunnel();
    this.tunnelMode = named ? 'named' : 'quick';
    this.tunnelState = preserveAttempt ? 'reconnecting' : 'starting';
    this.tunnelError = preserveAttempt ? `正在自动重连公网隧道（第 ${this.reconnectAttempt} 次）…` : '';
    this.onChanged();

    let args;
    let pendingUrl = null;
    if (named) {
      mkdirSync(this.dataDir, { recursive: true });
      const ymlPath = path.join(this.dataDir, 'cloudflared-workbench.yml');
      const yml = [
        `tunnel: ${JSON.stringify(named.tunnel)}`,
        `credentials-file: ${JSON.stringify(named.credentialsFile)}`,
        'ingress:',
        `  - hostname: ${JSON.stringify(named.hostname)}`,
        `    service: ${JSON.stringify(`http://127.0.0.1:${this.port}`)}`,
        '  - service: http_status:404',
        '',
      ].join('\n');
      writeFileSync(ymlPath, yml, 'utf8');
      args = ['tunnel', '--no-autoupdate', '--config', ymlPath, 'run'];
      pendingUrl = `https://${named.hostname}`;
    } else {
      args = ['tunnel', '--url', `http://127.0.0.1:${this.port}`, '--no-autoupdate'];
    }

    const child = this.spawn(bin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.#tunnelProc = child;

    let readyTimer = null;
    const markConnected = () => {
      if (seq !== this.#tunnelSeq || !pendingUrl || this.tunnelUrl) return;
      clearTimeout(readyTimer);
      readyTimer = null;
      this.reconnectAttempt = 0;
      this.tunnelUrl = pendingUrl;
      this.tunnelState = 'connected';
      this.tunnelError = '';
      this.onChanged();
    };
    const inspect = chunk => {
      if (seq !== this.#tunnelSeq) return;
      const text = chunk.toString('utf8');
      if (!named) {
        const match = tunnelUrlPattern.exec(text);
        if (match && !pendingUrl) {
          pendingUrl = match[0];
          readyTimer = setTimeout(markConnected, 4000);
          readyTimer.unref?.();
        }
      }
      if (pendingUrl && /Registered tunnel connection/i.test(text)) {
        clearTimeout(readyTimer);
        readyTimer = setTimeout(markConnected, named ? Math.min(this.registerDelayMs, 300) : this.registerDelayMs);
        readyTimer.unref?.();
      }
    };
    child.stdout?.on('data', inspect);
    child.stderr?.on('data', inspect);
    child.on('error', err => {
      clearTimeout(readyTimer);
      if (seq !== this.#tunnelSeq) return;
      this.#tunnelProc = null;
      this.scheduleReconnect(seq, '公网隧道启动异常（' + (err?.message || String(err)) + '）');
    });
    child.on('close', code => {
      clearTimeout(readyTimer);
      if (seq !== this.#tunnelSeq) return;
      this.#tunnelProc = null;
      if (this.enabled && this.tunnelEnabled) {
        this.scheduleReconnect(seq, `公网隧道意外断开（退出码 ${code ?? '未知'}）`);
      }
    });
  }

  async enable({ tunnel = true } = {}) {
    const needNewCodes = !this.enabled || !this.pairToken || Date.now() >= this.pairExpiresAt;
    this.enabled = true;
    this.tunnelEnabled = Boolean(tunnel);
    if (needNewCodes) this.issueCodes();
    if (this.tunnelEnabled) {
      if (!['connected', 'starting', 'reconnecting'].includes(this.tunnelState)) this.startTunnel();
    } else {
      this.stopTunnel();
    }
    this.persistState({ force: true });
    this.onChanged();
    return this.status();
  }

  async disable() {
    this.enabled = false;
    this.tunnelEnabled = false;
    this.stopTunnel();
    this.sessions.clear();
    this.pairToken = '';
    this.shortCode = '';
    this.pairExpiresAt = 0;
    this.persistState({ force: true });
    this.onChanged();
    return this.status();
  }

  async status() {
    if (this.enabled) this.ensureFreshCodes();
    const named = this.loadNamedTunnel();
    const lans = this.getLan();
    const primaryLan = lans[0] ? `http://${lans[0].address}:${this.port}` : null;
    const lanPairUrl = this.enabled && primaryLan ? `${primaryLan}/pair?code=${encodeURIComponent(this.pairToken)}` : null;
    const publicPairUrl = this.enabled && this.tunnelUrl ? `${this.tunnelUrl}/pair?code=${encodeURIComponent(this.pairToken)}` : null;
    const [publicQrSvg, lanQrSvg] = await Promise.all([
      publicPairUrl ? this.qrSvg(publicPairUrl) : '',
      lanPairUrl ? this.qrSvg(lanPairUrl) : '',
    ]);
    return {
      enabled: this.enabled,
      tunnelEnabled: this.tunnelEnabled,
      tunnelState: this.tunnelState,
      tunnelMode: named ? 'named' : 'quick',
      customHostname: named?.hostname || null,
      tunnelUrl: this.tunnelUrl,
      tunnelError: this.tunnelError,
      cloudflaredAvailable: Boolean(this.findBin()),
      lanUrl: primaryLan,
      lanAddresses: lans.map(x => `http://${x.address}:${this.port}`),
      lanPairUrl,
      publicPairUrl,
      publicQrSvg,
      lanQrSvg,
      shortCode: this.enabled ? this.formatShortCode() : '',
      pairExpiresAt: this.pairExpiresAt,
      devices: [...this.sessions.values()].map(d => this.publicDevice(d)),
    };
  }

  summary() {
    const named = this.loadNamedTunnel();
    return {
      enabled: this.enabled,
      tunnelEnabled: this.tunnelEnabled,
      tunnelState: this.tunnelState,
      tunnelMode: named ? 'named' : 'quick',
      customHostname: named?.hostname || null,
      tunnelUrl: this.tunnelUrl,
      deviceCount: this.sessions.size,
    };
  }

  async handle(b) {
    switch (b?.op) {
      case 'status': return this.status();
      case 'enable': return this.enable({ tunnel: b.tunnel !== false });
      case 'disable': return this.disable();
      case 'retryTunnel':
        if (!this.enabled) throw Error('请先开启远程控制');
        this.tunnelEnabled = true;
        this.startTunnel();
        return this.status();
      case 'refreshCode':
        this.refreshCode();
        return this.status();
      case 'revokeDevice':
        this.revokeDevice(b.deviceId);
        return this.status();
      case 'revokeAll':
        this.revokeAllDevices();
        return this.status();
      default:
        throw Error('未知的远程控制操作');
    }
  }

  close() {
    this.stopTunnel();
    this.sessions.clear();
  }
}
