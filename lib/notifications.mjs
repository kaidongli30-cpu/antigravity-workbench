import { spawn as defaultSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as webPushMod from 'web-push';
import { parseDeviceLabel } from './remote-control.mjs';

const defaultPushClient = webPushMod.default || webPushMod;

const vapidSubject = 'https://github.com/kaidongli30-cpu/antigravity-workbench';
const psAppId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const toastPsScript = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$esc = { param($s) [System.Security.SecurityElement]::Escape([string]$s) }
$t = & $esc $env:WORKBENCH_TOAST_TITLE
$b = & $esc $env:WORKBENCH_TOAST_BODY
$icon = $env:WORKBENCH_TOAST_ICON
$launch = $env:WORKBENCH_TOAST_URL
$logoXml = if ($icon) { '<image placement="appLogoOverride" hint-crop="circle" src="' + (& $esc $icon) + '"/>' } else { '' }
$launchAttr = if ($launch) { ' activationType="protocol" launch="' + (& $esc $launch) + '"' } else { '' }
$xmlStr = '<toast' + $launchAttr + '><visual><binding template="ToastGeneric">' + $logoXml + '<text>' + $t + '</text><text>' + $b + '</text></binding></visual></toast>'
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml($xmlStr)
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${psAppId}')
$notifier.Show($toast)
`.trim();

const encodedToastScript = Buffer.from(toastPsScript, 'utf16le').toString('base64');

function subId(endpoint) {
  return createHash('sha256').update(String(endpoint || '')).digest('hex').slice(0, 12);
}

export function cleanSnippet(text = '', maxLen = 110) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return '';
  return plain.length > maxLen ? plain.slice(0, maxLen - 1) + '…' : plain;
}

export class Notifications {
  #pendingTimers = new Set();

  constructor({
    root,
    dataDir,
    port = 3000,
    onChanged = () => {},
    spawn = defaultSpawn,
    pushClient = defaultPushClient,
    platform = process.platform,
  } = {}) {
    this.root = root;
    this.dataDir = dataDir;
    this.port = port;
    this.onChanged = onChanged;
    this.spawn = spawn;
    this.pushClient = pushClient;
    this.platform = platform;
    this.state = this.#load();
    this.#configureVapid();
  }

  configFile() {
    return this.dataDir ? path.join(this.dataDir, 'notifications.json') : null;
  }

  #load() {
    const file = this.configFile();
    let parsed = null;
    if (file && statSync(file, { throwIfNoEntry: false })?.isFile()) {
      try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch {}
    }
    const vapid = parsed?.vapid?.publicKey && parsed?.vapid?.privateKey
      ? parsed.vapid
      : this.pushClient.generateVAPIDKeys();
    const state = {
      version: 1,
      desktopEnabled: parsed?.desktopEnabled !== false,
      pushEnabled: parsed?.pushEnabled !== false,
      vapid,
      subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions.filter(s => s?.endpoint && s?.keys?.p256dh && s?.keys?.auth) : [],
    };
    if (!parsed?.vapid?.publicKey) this.#save(state);
    return state;
  }

  #save(next = this.state) {
    const file = this.configFile();
    if (!file) return;
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const text = JSON.stringify(next, null, 2);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, text, 'utf8');
      try { renameSync(tmp, file); } catch { writeFileSync(file, text, 'utf8'); }
    } catch {}
  }

  #configureVapid() {
    try {
      this.pushClient.setVapidDetails(vapidSubject, this.state.vapid.publicKey, this.state.vapid.privateKey);
    } catch {}
  }

  iconUrl() {
    if (!this.root) return '';
    const png = path.join(this.root, 'public', 'icon-192.png');
    if (statSync(png, { throwIfNoEntry: false })?.isFile()) return pathToFileURL(png).href;
    return '';
  }

  summary() {
    return {
      desktopEnabled: this.state.desktopEnabled,
      pushEnabled: this.state.pushEnabled,
      subscriptionCount: this.state.subscriptions.length,
      desktopSupported: this.platform === 'win32',
    };
  }

  status() {
    return {
      ...this.summary(),
      publicKey: this.state.vapid.publicKey,
      subscriptions: this.state.subscriptions.map(s => ({
        id: s.id,
        label: s.label,
        endpointHost: (() => { try { return new URL(s.endpoint).host; } catch { return ''; } })(),
        createdAt: s.createdAt,
        lastSuccessAt: s.lastSuccessAt || null,
        lastError: s.lastError || '',
      })),
    };
  }

  setSettings({ desktopEnabled, pushEnabled } = {}) {
    if (typeof desktopEnabled === 'boolean') this.state.desktopEnabled = desktopEnabled;
    if (typeof pushEnabled === 'boolean') this.state.pushEnabled = pushEnabled;
    this.#save();
    this.onChanged();
    return this.status();
  }

  subscribe(subscription, { userAgent = '', label = '' } = {}) {
    const endpoint = String(subscription?.endpoint || '').trim();
    const p256dh = String(subscription?.keys?.p256dh || '').trim();
    const auth = String(subscription?.keys?.auth || '').trim();
    if (!endpoint || !p256dh || !auth) throw Error('无效的推送订阅信息');
    try {
      const u = new URL(endpoint);
      if (u.protocol !== 'https:') throw Error('推送端点必须为 HTTPS');
    } catch (e) {
      throw Error('推送端点地址无效：' + e.message);
    }

    const id = subId(endpoint);
    const now = Date.now();
    const cleanLabel = String(label || '').trim().slice(0, 60) || parseDeviceLabel(userAgent);
    const existing = this.state.subscriptions.find(s => s.endpoint === endpoint);
    if (existing) {
      existing.keys = { p256dh, auth };
      existing.label = cleanLabel;
      existing.lastError = '';
    } else {
      this.state.subscriptions.unshift({
        id,
        endpoint,
        keys: { p256dh, auth },
        label: cleanLabel,
        createdAt: now,
        lastSuccessAt: null,
        lastError: '',
      });
    }
    this.#save();
    this.onChanged();
    return { subscribed: true, id, status: this.status() };
  }

  unsubscribe({ endpoint = '', id = '' } = {}) {
    const before = this.state.subscriptions.length;
    this.state.subscriptions = this.state.subscriptions.filter(s =>
      (endpoint ? s.endpoint !== endpoint : true) && (id ? s.id !== id : true)
    );
    if (this.state.subscriptions.length !== before) {
      this.#save();
      this.onChanged();
    }
    return { removed: before - this.state.subscriptions.length, status: this.status() };
  }

  sendDesktop({ title, body, threadId = '' }) {
    if (this.platform !== 'win32') return Promise.resolve({ ok: false, skipped: true });
    const url = threadId ? `http://localhost:${this.port}/?thread=${encodeURIComponent(threadId)}` : `http://localhost:${this.port}/`;
    return new Promise(resolve => {
      try {
        const child = this.spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
          '-EncodedCommand', encodedToastScript,
        ], {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            ...process.env,
            WORKBENCH_TOAST_TITLE: String(title || 'Antigravity 工作台').slice(0, 140),
            WORKBENCH_TOAST_BODY: String(body || '任务已完成').slice(0, 260),
            WORKBENCH_TOAST_ICON: this.iconUrl(),
            WORKBENCH_TOAST_URL: url,
          },
        });
        let errText = '';
        child.stderr?.on('data', c => { errText = (errText + c.toString('utf8')).slice(-400); });
        child.on('error', err => resolve({ ok: false, error: err?.message || String(err) }));
        child.on('close', code => resolve(code === 0 ? { ok: true } : { ok: false, error: errText.trim() || `exit ${code}` }));
      } catch (err) {
        resolve({ ok: false, error: err?.message || String(err) });
      }
    });
  }

  async sendPush({ title, body, threadId = '', tag = '' }) {
    if (!this.state.subscriptions.length) return { sent: 0, failed: 0, errors: [] };
    const payload = JSON.stringify({
      title: String(title || 'Antigravity 工作台').slice(0, 120),
      body: String(body || '任务已完成').slice(0, 240),
      threadId: String(threadId || ''),
      url: threadId ? `/?thread=${encodeURIComponent(threadId)}` : '/',
      tag: tag || (threadId ? `agy-${threadId}` : 'agy-workbench'),
    });

    let sent = 0;
    let failed = 0;
    const errors = [];
    const staleEndpoints = new Set();
    let dirty = false;

    await Promise.all(this.state.subscriptions.map(async sub => {
      try {
        await this.pushClient.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          payload,
          { TTL: 3600, urgency: 'high' }
        );
        sent++;
        sub.lastSuccessAt = Date.now();
        sub.lastError = '';
        dirty = true;
      } catch (err) {
        failed++;
        const code = err?.statusCode;
        const msg = err?.body || err?.message || String(err);
        if (code === 404 || code === 410) {
          staleEndpoints.add(sub.endpoint);
          dirty = true;
        } else {
          sub.lastError = `${code || ''} ${String(msg).slice(0, 120)}`.trim();
          dirty = true;
        }
        errors.push({ id: sub.id, label: sub.label, statusCode: code || null, error: String(msg).slice(0, 160) });
      }
    }));

    if (staleEndpoints.size) {
      this.state.subscriptions = this.state.subscriptions.filter(s => !staleEndpoints.has(s.endpoint));
    }
    if (dirty) {
      this.#save();
      this.onChanged();
    }
    return { sent, failed, pruned: staleEndpoints.size, errors };
  }

  notifyEvent(event, { store, mesh } = {}) {
    if (!event || !['finished', 'approval'].includes(event.kind)) return;
    if (!this.state.desktopEnabled && (!this.state.pushEnabled || !this.state.subscriptions.length)) return;

    // Avoid duplicate notifications for nested child threads that report back to their parent
    if (event.kind === 'finished' && event.threadId && mesh) {
      try {
        if (mesh.meta(event.threadId)?.parentThreadId) return;
      } catch {}
    }

    let threadTitle = event.title || '对话';
    let snippet = '';
    if (event.threadId && store) {
      try {
        const row = store.thread(event.threadId);
        if (row?.title) threadTitle = row.title;
        if (event.kind === 'finished') {
          const msgs = store.messages(event.threadId);
          const last = msgs.findLast(m => (m.type === 'text' || m.type === 'notice') && m.text?.trim());
          snippet = cleanSnippet(last?.text || '', 110);
        }
      } catch {}
    }

    const isApproval = event.kind === 'approval';
    const title = isApproval ? `Antigravity 等你审批 · ${threadTitle}` : `Antigravity 已完成 · ${threadTitle}`;
    const body = isApproval ? '有一项操作正在等待你的确认，点击立即处理。' : (snippet || '本轮任务已执行完毕，点击查看结果。');
    const tag = `${event.kind}:${event.threadId || 'main'}`;

    if (this.state.desktopEnabled) {
      this.sendDesktop({ title, body, threadId: event.threadId || '' }).catch(() => {});
    }
    if (this.state.pushEnabled && this.state.subscriptions.length) {
      this.sendPush({ title, body, threadId: event.threadId || '', tag }).catch(() => {});
    }
  }

  async handle(b, { userAgent = '' } = {}) {
    switch (b?.op) {
      case 'status': return this.status();
      case 'setSettings': return this.setSettings(b);
      case 'subscribe': return this.subscribe(b.subscription, { userAgent, label: b.label });
      case 'unsubscribe': return this.unsubscribe(b);
      case 'testDesktop': {
        const res = await this.sendDesktop({
          title: 'Antigravity 工作台 · 桌面提醒测试',
          body: '看到右下角这张卡片，说明以后任务完成或需要审批都能第一时间提醒你！',
        });
        if (!res.ok) throw Error('发送 Windows 桌面弹窗失败：' + (res.error || '未知错误'));
        return { ok: true };
      }
      case 'testPush': {
        if (!this.state.subscriptions.length) throw Error('还没有任何设备订阅手机推送，请先在手机端开启锁屏推送');
        const delay = Math.max(0, Math.min(15, Number(b.delaySeconds) || 0));
        const sendNow = () => this.sendPush({
          title: 'Antigravity 工作台 · 手机推送测试',
          body: delay ? `这是延迟 ${delay} 秒发来的测试推送，锁屏也能稳稳收到！` : '收到这条推送，说明锁屏提醒已经打通啦！',
          tag: 'agy-test-' + Date.now(),
        });
        if (delay > 0) {
          const timer = setTimeout(() => {
            this.#pendingTimers.delete(timer);
            sendNow().catch(() => {});
          }, delay * 1000);
          timer.unref?.();
          this.#pendingTimers.add(timer);
          return { ok: true, scheduledSeconds: delay };
        }
        const result = await sendNow();
        if (result.sent === 0 && result.failed > 0) {
          throw Error('手机推送发送失败：' + (result.errors[0]?.error || '请重新开启推送'));
        }
        return { ok: true, ...result };
      }
      default:
        throw Error('未知的通知操作');
    }
  }

  close() {
    for (const t of this.#pendingTimers) clearTimeout(t);
    this.#pendingTimers.clear();
  }
}
