let xtermLoaded = null;

async function ensureXterm() {
  if (xtermLoaded) return xtermLoaded;
  xtermLoaded = (async () => {
    if (!document.querySelector('link[href="/vendor/xterm.css"]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/vendor/xterm.css';
      document.head.append(link);
    }
    const loadScript = src => new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(Error('无法加载终端组件 ' + src));
      document.head.append(s);
    });
    await loadScript('/vendor/xterm.js');
    await loadScript('/vendor/addon-fit.js');
    return { Terminal: window.Terminal, FitAddon: window.FitAddon.FitAddon };
  })();
  return xtermLoaded;
}

export function createTerminalDock(ctx) {
  const dock = document.getElementById('terminal-dock');
  const host = document.getElementById('terminal-dock-body');
  const statusEl = document.getElementById('terminal-dock-status');
  const toggleBtn = document.getElementById('terminal-toggle');
  const restartBtn = document.getElementById('terminal-dock-restart');
  const closeBtn = document.getElementById('terminal-dock-close');
  const resizer = document.getElementById('terminal-dock-resizer');

  let open = false;
  let term = null;
  let fit = null;
  let sessionId = null;
  let stream = null;
  let lastRepoId = null;
  let starting = false;

  const palette = () => {
    const dark = document.documentElement.dataset.theme === 'dark';
    return dark
      ? { background: '#16121F', foreground: '#F4ECF4', cursor: '#F08AAE', selectionBackground: '#443546' }
      : { background: '#FAF2E8', foreground: '#3D2A24', cursor: '#D97AA5', selectionBackground: '#f8e2e8' };
  };

  function cleanupSession() {
    if (stream) { stream.close(); stream = null; }
    if (sessionId) {
      const id = sessionId;
      sessionId = null;
      ctx.api('nativeClose', { id }).catch(() => {});
    }
  }

  function resizeNow() {
    if (!open || !fit || !term) return;
    try {
      fit.fit();
      if (sessionId) ctx.api('nativeResize', { id: sessionId, cols: term.cols, rows: term.rows }).catch(() => {});
    } catch {}
  }

  async function startSession() {
    if (starting) return;
    starting = true;
    statusEl.textContent = '正在启动 PowerShell…';
    try {
      cleanupSession();
      const { Terminal, FitAddon } = await ensureXterm();
      if (!term) {
        term = new Terminal({
          cursorBlink: true,
          fontSize: 12,
          fontFamily: "'IBM Plex Mono', Consolas, 'Microsoft YaHei UI', monospace",
          theme: palette(),
        });
        fit = new FitAddon();
        term.loadAddon(fit);
        term.open(host);
        term.onData(data => {
          if (sessionId) ctx.api('nativeInput', { id: sessionId, data }).catch(() => {});
        });
      } else {
        term.options.theme = palette();
        term.reset();
      }
      fit.fit();
      const { repoId, repo } = ctx.get();
      lastRepoId = repoId;
      const created = await ctx.api('nativeCreate', {
        kind: 'powershell',
        repoId,
        allowGlobal: true,
        cols: Math.max(20, term.cols || 80),
        rows: Math.max(4, term.rows || 14),
      });
      sessionId = created.id;
      statusEl.textContent = 'PowerShell · ' + (repo?.name || '本地工作区');
      stream = new EventSource('/api/nativeStream?id=' + encodeURIComponent(sessionId));
      stream.addEventListener('output', e => {
        try { term.write(JSON.parse(e.data)); } catch {}
      });
      stream.addEventListener('exit', () => {
        statusEl.textContent = '终端已退出（点「重启」重新打开）';
        stream?.close(); stream = null; sessionId = null;
      });
      stream.addEventListener('expired', () => {
        statusEl.textContent = '终端已超时（点「重启」重新打开）';
        stream?.close(); stream = null; sessionId = null;
      });
      term.focus();
    } catch (e) {
      statusEl.textContent = '启动失败：' + e.message;
      ctx.toast(e.message);
    } finally {
      starting = false;
    }
  }

  async function setOpen(next) {
    open = next;
    dock.hidden = !open;
    toggleBtn?.setAttribute('aria-pressed', String(open));
    if (open) {
      requestAnimationFrame(() => resizeNow());
      if (!sessionId || lastRepoId !== ctx.get().repoId) await startSession();
      else term?.focus();
    }
  }

  if (restartBtn) restartBtn.onclick = () => startSession();
  if (closeBtn) closeBtn.onclick = () => setOpen(false);

  // Drag handle to resize dock height
  if (resizer) {
    resizer.onpointerdown = e => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = dock.getBoundingClientRect().height;
      const onMove = ev => {
        const h = Math.max(130, Math.min(window.innerHeight * 0.65, startH + (startY - ev.clientY)));
        dock.style.height = h + 'px';
        resizeNow();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };
  }

  new ResizeObserver(() => resizeNow()).observe(dock);
  window.addEventListener('pagehide', cleanupSession);

  return {
    toggle: () => setOpen(!open),
    open: () => setOpen(true),
    close: () => setOpen(false),
    isOpen: () => open,
    syncTheme: () => { if (term) term.options.theme = palette(); },
  };
}
