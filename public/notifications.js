const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let activeModalRefresh = null;
let swRegPromise = null;

export function notifyModalRefresh() {
  activeModalRefresh?.();
}

export function notifyBadgeText(summary) {
  if (!summary) return '开';
  const parts = [];
  if (summary.desktopEnabled) parts.push('电脑');
  if (summary.pushEnabled && summary.subscriptionCount) parts.push(`手机 ${summary.subscriptionCount}`);
  return parts.length ? parts.join(' · ') : '关';
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function isIosDevice() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent || '')
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandalonePwa() {
  return window.matchMedia?.('(display-mode: standalone)')?.matches || navigator.standalone === true;
}

function formatTime(ts) {
  if (!ts) return '';
  try { return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  catch { return ''; }
}

export function registerPushWorker(onOpenThread) {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
  if (!swRegPromise) {
    swRegPromise = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => null);
  }
  navigator.serviceWorker.addEventListener('message', ev => {
    if (ev.data?.type === 'open-thread' && ev.data.threadId) onOpenThread?.(ev.data.threadId);
  });
  return swRegPromise;
}

async function currentBrowserSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const reg = await (swRegPromise || navigator.serviceWorker.register('/sw.js', { scope: '/' }));
  if (!reg?.pushManager) return null;
  return reg.pushManager.getSubscription();
}

export async function openNotificationsModal(ctx) {
  const d = ctx.dialog('消息提醒 · 电脑弹窗与手机推送');
  let data = null;
  let localSub = null;
  let busy = false;

  async function refresh(silent = false) {
    if (!d.current()) { activeModalRefresh = null; return; }
    if (!silent && !data) d.body.replaceChildren(el('p', 'empty-info', '正在读取提醒设置…'));
    try {
      [data, localSub] = await Promise.all([
        ctx.api('notifications', { op: 'status' }),
        currentBrowserSubscription().catch(() => null),
      ]);
      if (!d.current()) return;
      render();
    } catch (e) {
      if (d.current()) d.body.replaceChildren(el('p', 'dialog-error', e.message));
    }
  }

  async function enableDevicePush() {
    if (!window.isSecureContext) throw Error('需要通过 HTTPS（如 https://agy.sonogamirinne.com）或 localhost 打开才能开启推送');
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      if (isIosDevice() && !isStandalonePwa()) {
        throw Error('请从 iPhone 桌面上的「Antigravity」主屏幕图标打开后再开启锁屏推送（普通浏览器标签页不支持 iOS 推送）');
      }
      throw Error('当前浏览器不支持 Web Push 推送');
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw Error('通知权限未获准，请在手机「设置 → 通知 → Antigravity」里允许通知后重试');
    const reg = await (swRegPromise || navigator.serviceWorker.register('/sw.js', { scope: '/' }));
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(data.publicKey),
      });
    }
    const label = isIosDevice()
      ? (isStandalonePwa() ? 'iPhone · 主屏幕 App' : 'iPhone · 浏览器')
      : '';
    const res = await ctx.api('notifications', {
      op: 'subscribe',
      subscription: sub.toJSON(),
      label,
    });
    data = res.status;
    localSub = sub;
    ctx.toast('已为当前设备开启锁屏推送！可以点「5 秒后测试」锁屏试一下');
    await ctx.reload();
  }

  async function disableDevicePush() {
    const endpoint = localSub?.endpoint || '';
    try { await localSub?.unsubscribe(); } catch {}
    if (endpoint) {
      const res = await ctx.api('notifications', { op: 'unsubscribe', endpoint });
      data = res.status;
    }
    localSub = null;
    ctx.toast('已关闭当前设备的推送订阅');
    await ctx.reload();
  }

  function render() {
    if (!d.current() || !data) return;
    const frag = document.createDocumentFragment();

    // 1. Windows Desktop Toast card
    const deskCard = el('section', 'remote-hero');
    const deskHead = el('div', 'remote-hero-head');
    const deskInfo = el('div');
    deskInfo.append(
      el('strong', '', '电脑端 · Windows 右下角原生弹窗'),
      el('p', 'connector-desc', '任务完成或等你审批时，由电脑后台直接弹出系统右下角卡片（带提示音）；就算你最小化或关掉网页也会弹，点卡片直接回到对应对话。')
    );
    const deskSwitch = el('button', 'remote-switch' + (data.desktopEnabled ? ' on' : ''));
    deskSwitch.type = 'button';
    deskSwitch.role = 'switch';
    deskSwitch.ariaChecked = String(!!data.desktopEnabled);
    deskSwitch.ariaLabel = '开启或关闭 Windows 桌面弹窗';
    deskSwitch.disabled = busy;
    deskSwitch.addEventListener('click', async () => {
      busy = true; render();
      try {
        data = await ctx.api('notifications', { op: 'setSettings', desktopEnabled: !data.desktopEnabled });
        ctx.toast(data.desktopEnabled ? '已开启 Windows 右下角弹窗' : '已关闭 Windows 右下角弹窗');
        await ctx.reload();
      } catch (e) { ctx.toast(e.message); }
      finally { busy = false; if (d.current()) render(); }
    });
    deskHead.append(deskInfo, deskSwitch);
    deskCard.append(deskHead);

    const deskOps = el('div', 'remote-inline-ops');
    const deskTest = el('button', 'secondary', '发一条桌面测试弹窗');
    deskTest.type = 'button';
    deskTest.disabled = busy || !data.desktopSupported;
    deskTest.addEventListener('click', async () => {
      busy = true; render();
      try {
        await ctx.api('notifications', { op: 'testDesktop' });
        ctx.toast('已发出桌面测试弹窗，看电脑右下角！');
      } catch (e) { ctx.toast(e.message); }
      finally { busy = false; if (d.current()) render(); }
    });
    deskOps.append(deskTest);
    deskCard.append(deskOps);
    frag.append(deskCard);

    // 2. Mobile / iPhone Web Push card
    const pushCard = el('section', 'remote-hero');
    const pushHead = el('div', 'remote-hero-head');
    const pushInfo = el('div');
    pushInfo.append(
      el('strong', '', '手机端 · iPhone 主屏幕锁屏推送（Web Push）'),
      el('p', 'connector-desc', '通过 Apple 官方推送通道直接发到你桌面的 Antigravity 主屏幕 App；手机锁屏揣兜里、甚至把 App 划掉也能叮咚弹窗，点通知直接跳进对话。')
    );
    const pushSwitch = el('button', 'remote-switch' + (data.pushEnabled ? ' on' : ''));
    pushSwitch.type = 'button';
    pushSwitch.role = 'switch';
    pushSwitch.ariaChecked = String(!!data.pushEnabled);
    pushSwitch.ariaLabel = '开启或关闭手机锁屏推送总开关';
    pushSwitch.disabled = busy;
    pushSwitch.addEventListener('click', async () => {
      busy = true; render();
      try {
        data = await ctx.api('notifications', { op: 'setSettings', pushEnabled: !data.pushEnabled });
        ctx.toast(data.pushEnabled ? '已开启手机锁屏推送' : '已暂停手机锁屏推送');
        await ctx.reload();
      } catch (e) { ctx.toast(e.message); }
      finally { busy = false; if (d.current()) render(); }
    });
    pushHead.append(pushInfo, pushSwitch);
    pushCard.append(pushHead);

    const iosNeedHome = isIosDevice() && !isStandalonePwa();
    const hasPushApi = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
    const isThisDeviceSubscribed = Boolean(localSub);

    if (iosNeedHome) {
      pushCard.append(el('p', 'connector-tip', '提示：检测到你在普通浏览器标签页里打开。请点手机桌面上你添加好的「Antigravity」图标进去，再点下方按钮即可开启 iPhone 锁屏推送。'));
    }

    const pushOps = el('div', 'remote-inline-ops');
    const subBtn = el('button', isThisDeviceSubscribed ? 'secondary' : 'primary',
      isThisDeviceSubscribed ? '已开启本机推送（点击关闭）' : '在此设备开启锁屏推送');
    subBtn.type = 'button';
    subBtn.disabled = busy || (!isThisDeviceSubscribed && !hasPushApi && !iosNeedHome);
    subBtn.addEventListener('click', async () => {
      busy = true; render();
      try {
        if (isThisDeviceSubscribed) await disableDevicePush();
        else await enableDevicePush();
      } catch (e) { ctx.toast(e.message); }
      finally { busy = false; if (d.current()) render(); }
    });
    pushOps.append(subBtn);

    if (data.subscriptions.length) {
      const testNow = el('button', 'secondary', '立刻测试手机推送');
      const testDelay = el('button', 'secondary', '5 秒后测试（方便锁屏）');
      testNow.type = testDelay.type = 'button';
      testNow.disabled = testDelay.disabled = busy;
      testNow.addEventListener('click', async () => {
        busy = true; render();
        try {
          const r = await ctx.api('notifications', { op: 'testPush' });
          ctx.toast(`已向 ${r.sent} 台设备发送推送！`);
          await refresh(true);
        } catch (e) { ctx.toast(e.message); }
        finally { busy = false; if (d.current()) render(); }
      });
      testDelay.addEventListener('click', async () => {
        busy = true; render();
        try {
          await ctx.api('notifications', { op: 'testPush', delaySeconds: 5 });
          ctx.toast('已预约 5 秒后推送——现在立刻按电源键锁屏看看效果！');
        } catch (e) { ctx.toast(e.message); }
        finally { busy = false; if (d.current()) render(); }
      });
      pushOps.append(testNow, testDelay);
    }
    pushCard.append(pushOps);
    frag.append(pushCard);

    // 3. Subscribed push devices list
    const devSec = el('section', 'remote-devices');
    const devHead = el('div', 'section-heading');
    devHead.append(el('h2', '', `已开启推送的设备（${data.subscriptions.length}）`));
    devSec.append(devHead);
    if (!data.subscriptions.length) {
      devSec.append(el('p', 'empty-info', '还没有手机订阅推送。在 iPhone 上点桌面「Antigravity」图标打开，进右侧栏「消息提醒 → 在此设备开启锁屏推送」允许通知即可。'));
    } else {
      const list = el('div', 'remote-device-list');
      for (const sub of data.subscriptions) {
        const row = el('div', 'remote-device-row');
        const meta = el('div');
        const infoParts = [
          sub.endpointHost,
          sub.lastSuccessAt ? `最近送达 ${formatTime(sub.lastSuccessAt)}` : `订阅于 ${formatTime(sub.createdAt)}`,
          sub.lastError ? `异常：${sub.lastError}` : '',
        ].filter(Boolean);
        meta.append(el('strong', '', sub.label), el('small', 'connector-meta', infoParts.join(' · ')));
        const del = el('button', 'secondary', '移除');
        del.type = 'button';
        del.disabled = busy;
        del.addEventListener('click', async () => {
          busy = true; render();
          try {
            const res = await ctx.api('notifications', { op: 'unsubscribe', id: sub.id });
            data = res.status;
            ctx.toast('已移除推送设备');
            await ctx.reload();
          } catch (e) { ctx.toast(e.message); }
          finally { busy = false; if (d.current()) render(); }
        });
        row.append(meta, del);
        list.append(row);
      }
      devSec.append(list);
    }
    frag.append(devSec);

    d.body.replaceChildren(frag);
  }

  activeModalRefresh = () => refresh(true);
  await refresh(false);
}

export function notifyCommands(ctx) {
  return [
    {
      id: 'notifications-hub',
      label: '消息提醒（Windows 右下角弹窗与 iPhone 锁屏推送）',
      group: '工作台',
      run: () => openNotificationsModal(ctx),
    },
  ];
}
