const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let activeModalRefresh = null;

export function notifyRemoteModal() {
  activeModalRefresh?.();
}

export function remoteSummaryText(summary) {
  if (!summary?.enabled) return '已关闭 · 仅本机可访问';
  const devs = summary.deviceCount ? ` · ${summary.deviceCount} 台手机在线` : '';
  if (summary.tunnelEnabled) {
    if (summary.tunnelState === 'connected') return (summary.customHostname || '公网 + 局域网就绪') + devs;
    if (summary.tunnelState === 'starting') return '正在建立公网隧道…' + devs;
    if (summary.tunnelState === 'reconnecting') return '公网隧道断线重连中…' + devs;
    if (summary.tunnelState === 'error') return '公网隧道异常（局域网可用）' + devs;
  }
  return '局域网 Wi-Fi 就绪' + devs;
}

function qrDataUrl(svg) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function formatTime(ts) {
  if (!ts) return '';
  try { return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }); }
  catch { return ''; }
}

async function copyText(ctx, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    ctx.toast('已复制' + label);
  } catch {
    ctx.toast('复制失败，请手动选中复制');
  }
}

export async function openRemoteControlModal(ctx) {
  const d = ctx.dialog('手机远程控制 · Remote Control');
  let mode = 'public';
  let busy = false;
  let data = null;

  async function refresh(silent = false) {
    if (!d.current()) { activeModalRefresh = null; return; }
    if (!silent && !data) d.body.replaceChildren(el('p', 'empty-info', '正在读取远程控制状态…'));
    try {
      data = await ctx.api('remote');
      if (!d.current()) return;
      if (mode === 'public' && data.enabled && !data.tunnelEnabled && data.lanPairUrl) mode = 'lan';
      render();
    } catch (e) {
      if (d.current()) d.body.replaceChildren(el('p', 'dialog-error', e.message));
    }
  }

  async function runOp(payload, okMsg) {
    if (busy) return;
    busy = true;
    render();
    try {
      data = await ctx.api('remote', payload);
      if (okMsg) ctx.toast(okMsg);
      await ctx.reload();
    } catch (e) {
      ctx.toast(e.message);
    } finally {
      busy = false;
      if (d.current()) render();
    }
  }

  function render() {
    if (!d.current() || !data) return;
    const frag = document.createDocumentFragment();

    const intro = el('div', 'remote-hero');
    const head = el('div', 'remote-hero-head');
    const info = el('div');
    info.append(
      el('strong', '', data.enabled ? '远程控制已开启' : '远程控制已关闭'),
      el('p', 'connector-desc', data.enabled
        ? '已登录手机 7 天内免重新扫码（工作台重启也会自动恢复）；隧道断线会自动重连。关闭开关后会立刻踢出所有手机并停止公网隧道。'
        : '开启后，你可以用手机扫码或输 6 位配对码连接这台电脑上的工作台，在家 Wi-Fi 或出门 4G/5G 都能随时聊天、引导和审批。')
    );
    const toggleBtn = el('button', 'remote-switch' + (data.enabled ? ' on' : ''));
    toggleBtn.type = 'button';
    toggleBtn.role = 'switch';
    toggleBtn.ariaChecked = String(!!data.enabled);
    toggleBtn.ariaLabel = data.enabled ? '关闭远程控制' : '开启远程控制';
    toggleBtn.disabled = busy;
    toggleBtn.addEventListener('click', () => runOp(
      data.enabled ? { op: 'disable' } : { op: 'enable', tunnel: tunnelCheck.checked },
      data.enabled ? '已关闭远程控制并断开所有手机' : '已开启远程控制'
    ));
    head.append(info, toggleBtn);
    intro.append(head);

    const optRow = el('label', 'remote-opt-row');
    const tunnelCheck = document.createElement('input');
    tunnelCheck.type = 'checkbox';
    tunnelCheck.checked = data.enabled ? !!data.tunnelEnabled : !!data.cloudflaredAvailable;
    tunnelCheck.disabled = busy || !data.cloudflaredAvailable;
    tunnelCheck.addEventListener('change', () => {
      if (data.enabled) {
        runOp({ op: 'enable', tunnel: tunnelCheck.checked }, tunnelCheck.checked ? '正在开启公网加密隧道…' : '已切回仅局域网模式');
      }
    });
    const optLabel = el('span', '', data.cloudflaredAvailable
      ? (data.customHostname
        ? `同时开启专属固定公网隧道（https://${data.customHostname} · 校园网与 4G/5G 均可直连）`
        : '同时开启公网加密隧道（出门 4G/5G 也能连 · Cloudflare 免费临时通道）')
      : '未检测到 cloudflared（当前仅支持家里同 Wi-Fi 局域网直连）');
    optRow.append(tunnelCheck, optLabel);
    intro.append(optRow);
    frag.append(intro);

    if (data.enabled) {
      const tabs = el('div', 'connector-tabs');
      const pubTab = el('button', 'secondary' + (mode === 'public' ? ' active' : ''), '公网扫码（出门用）');
      const lanTab = el('button', 'secondary' + (mode === 'lan' ? ' active' : ''), '局域网扫码（家里 Wi-Fi）');
      pubTab.type = lanTab.type = 'button';
      pubTab.addEventListener('click', () => { mode = 'public'; render(); });
      lanTab.addEventListener('click', () => { mode = 'lan'; render(); });
      tabs.append(pubTab, lanTab);
      frag.append(tabs);

      const panel = el('section', 'remote-qr-panel');
      if (mode === 'public') {
        if (!data.tunnelEnabled) {
          panel.append(el('p', 'empty-info', '当前未勾选「公网加密隧道」。勾选上方开关即可免费生成临时公网 HTTPS 地址。'));
        } else if (data.tunnelState === 'starting') {
          panel.append(el('p', 'empty-info', '正在连接 Cloudflare 加密隧道，通常需要 2 到 5 秒，连上后会自动显示二维码…'));
        } else if (data.tunnelState === 'reconnecting') {
          panel.append(el('p', 'empty-info', data.tunnelError || '公网隧道已断开，正在自动重连…'));
          const retry = el('button', 'secondary', '立即重试');
          retry.type = 'button';
          retry.disabled = busy;
          retry.addEventListener('click', () => runOp({ op: 'retryTunnel' }, '正在立即重连公网隧道…'));
          panel.append(retry);
        } else if (data.tunnelState === 'error') {
          panel.append(el('p', 'dialog-error', data.tunnelError || '公网隧道启动失败'));
          const retry = el('button', 'secondary', '重试公网隧道');
          retry.type = 'button';
          retry.disabled = busy;
          retry.addEventListener('click', () => runOp({ op: 'retryTunnel' }, '正在重新建立公网隧道…'));
          panel.append(retry);
        } else if (data.publicPairUrl) {
          const grid = el('div', 'remote-qr-grid');
          if (data.publicQrSvg) {
            const img = el('img', 'remote-qr-img');
            img.alt = '公网扫码登录二维码';
            img.src = qrDataUrl(data.publicQrSvg);
            grid.append(img);
          }
          const side = el('div', 'remote-qr-info');
          side.append(
            el('strong', '', data.tunnelMode === 'named' ? '专属固定域名 · 手机相机扫码直连' : '手机相机直接扫码，一键进入工作台'),
            el('p', 'connector-desc', data.tunnelMode === 'named'
              ? '校园网、家里 Wi-Fi 和出门 4G/5G 均可直接访问，添加到手机主屏幕后长期固定可用；关闭远程开关后隧道立即停机。'
              : '出门在外用 4G/5G 也能直接连这台电脑（若校园/公司 Wi-Fi 拦截了临时域名，切到手机流量或改用「局域网扫码」即可）。关闭开关后地址即刻作废。'),
            el('code', 'remote-url mono', data.tunnelUrl)
          );
          const ops = el('div', 'remote-inline-ops');
          const copyPair = el('button', 'primary', '复制一键登录链接');
          const copyBase = el('button', 'secondary', '复制网址');
          copyPair.type = copyBase.type = 'button';
          copyPair.addEventListener('click', () => copyText(ctx, data.publicPairUrl, '公网一键登录链接'));
          copyBase.addEventListener('click', () => copyText(ctx, data.tunnelUrl, '公网网址'));
          ops.append(copyPair, copyBase);
          side.append(ops);
          grid.append(side);
          panel.append(grid);
        }
      } else {
        if (!data.lanPairUrl) {
          panel.append(el('p', 'empty-info', '未检测到本机局域网 IPv4 地址，请检查电脑网络连接。'));
        } else {
          const grid = el('div', 'remote-qr-grid');
          if (data.lanQrSvg) {
            const img = el('img', 'remote-qr-img');
            img.alt = '局域网扫码登录二维码';
            img.src = qrDataUrl(data.lanQrSvg);
            grid.append(img);
          }
          const side = el('div', 'remote-qr-info');
          side.append(
            el('strong', '', '家里同 Wi-Fi 直连（延迟最低）'),
            el('p', 'connector-desc', '手机和电脑连同一个路由器时推荐使用；如果首次连不上，请在 Windows 防火墙弹窗里勾选「专用网络」允许 Node.js。'),
            el('code', 'remote-url mono', data.lanUrl)
          );
          const ops = el('div', 'remote-inline-ops');
          const copyPair = el('button', 'primary', '复制局域网登录链接');
          const copyBase = el('button', 'secondary', '复制局域网网址');
          copyPair.type = copyBase.type = 'button';
          copyPair.addEventListener('click', () => copyText(ctx, data.lanPairUrl, '局域网登录链接'));
          copyBase.addEventListener('click', () => copyText(ctx, data.lanUrl, '局域网网址'));
          ops.append(copyPair, copyBase);
          side.append(ops);
          grid.append(side);
          panel.append(grid);
        }
      }
      frag.append(panel);

      const codeBox = el('section', 'remote-code-box');
      const codeLeft = el('div');
      codeLeft.append(
        el('small', 'field-label', '手动配对码（打开网址后输入，30 分钟内有效）'),
        el('div', 'remote-code mono', data.shortCode || '—')
      );
      const codeOps = el('div', 'remote-inline-ops');
      const copyCode = el('button', 'secondary', '复制配对码');
      const refreshBtn = el('button', 'secondary', '刷新配对码');
      copyCode.type = refreshBtn.type = 'button';
      copyCode.addEventListener('click', () => copyText(ctx, data.shortCode, '配对码'));
      refreshBtn.disabled = busy;
      refreshBtn.addEventListener('click', () => runOp({ op: 'refreshCode' }, '已刷新配对码与二维码'));
      codeOps.append(copyCode, refreshBtn);
      codeBox.append(codeLeft, codeOps);
      frag.append(codeBox);

      const devSec = el('section', 'remote-devices');
      const devHead = el('div', 'section-heading');
      devHead.append(el('h2', '', `已连接的远程设备（${data.devices.length}）`));
      if (data.devices.length) {
        const kickAll = el('button', 'text-button end', '全部断开');
        kickAll.type = 'button';
        kickAll.disabled = busy;
        kickAll.addEventListener('click', () => runOp({ op: 'revokeAll' }, '已断开所有远程设备并刷新配对码'));
        devHead.append(kickAll);
      }
      devSec.append(devHead);
      if (!data.devices.length) {
        devSec.append(el('p', 'empty-info', '还没有手机连上来。用手机相机扫上面的二维码就能立刻进入当前对话；加入手机主屏幕后还能像 App 一样全屏打开。'));
      } else {
        const list = el('div', 'remote-device-list');
        for (const dev of data.devices) {
          const row = el('div', 'remote-device-row');
          const meta = el('div');
          const viaTag = dev.via === 'tunnel' ? '公网隧道' : '局域网';
          meta.append(
            el('strong', '', dev.name),
            el('small', 'connector-meta', `${viaTag}${dev.ip ? ' · ' + dev.ip : ''} · 最近活跃 ${formatTime(dev.lastSeenAt)}`)
          );
          const kick = el('button', 'secondary', '断开');
          kick.type = 'button';
          kick.disabled = busy;
          kick.addEventListener('click', () => runOp({ op: 'revokeDevice', deviceId: dev.id }, `已断开 ${dev.name}`));
          row.append(meta, kick);
          list.append(row);
        }
        devSec.append(list);
      }
      frag.append(devSec);
    }

    d.body.replaceChildren(frag);
  }

  activeModalRefresh = () => refresh(true);
  await refresh(false);
}

export function remoteCommands(ctx) {
  return [
    {
      id: 'remote-control',
      label: '手机远程控制（扫码连接 / 开关隧道）',
      group: '工作台',
      enabled: () => ctx.get().state.isLocal !== false,
      run: () => openRemoteControlModal(ctx),
    },
  ];
}
