import { nativeFeatures, optionalNote, renderNativeMenu, terminalArguments } from './cli-tools.js';

const statusLine = document.querySelector('#status');
const closeButton = document.querySelector('#close-session');
const host = document.querySelector('#terminal');
const params = new URLSearchParams(location.search);
const repoId = params.get('repoId');
const threadId = params.get('threadId');
const kind = params.get('kind') || 'agy';
const shell = kind === 'powershell';
const name = shell ? '项目 PowerShell' : 'agy 原生终端';
const startButton = document.querySelector('#start-session');
const insertButton = document.querySelector('#insert');
const scope = document.querySelector('#scope');
const picker = document.querySelector('#picker');
const openMenu = document.querySelector('#menu-open');
let selected;
let argumentText = '';
let insert;
document.title = name + ' · Antigravity 工作台';
document.querySelector('#title').textContent = name;
scope.textContent = shell ? '在项目目录中手动输入 PowerShell 命令。' :
  threadId ? '终端将接管当前对话。如果这条对话还没有 agy 会话，工作台会先创建一个。退出后可回到图形聊天继续。' :
  repoId ? '在当前项目打开独立 agy 会话。' : '在无项目工作目录打开独立 agy 会话。';
openMenu.hidden = shell;
if (shell && !repoId) {
  startButton.disabled = true;
  statusLine.textContent = '请从已打开的项目启动 PowerShell。';
}

function selectFeature(feature, initial = false) {
  if (!feature || shell) return;
  if (initial && params.get('command') === feature.name) {
    argumentText = terminalArguments(location.hash);
  } else if (selected?.name !== feature.name) {
    argumentText = '';
    const url = new URL(location.href);
    url.searchParams.set('command', feature.name);
    url.hash = '';
    history.replaceState(null, '', url);
  }
  selected = feature;
  document.querySelector('#selection').hidden = false;
  document.querySelector('#command').textContent = '/' + feature.name + '  ' + feature.label;
  document.querySelector('#description').textContent = feature.description + (feature.optional ? ' ' + optionalNote : '') +
    ' 请在 agy 空输入框中填入，' + (feature.argument && !argumentText ? '补充' + feature.argument + '后' : '检查后') + '按回车。';
  const preview = document.querySelector('#arguments');
  preview.textContent = argumentText ? '待填入参数　' + argumentText : '';
  preview.hidden = !argumentText;
}
selectFeature(nativeFeatures.find(f => f.name === params.get('command')), true);
openMenu.onclick = () => {
  picker.showModal();
  renderNativeMenu(document.querySelector('#menu'), f => { selectFeature(f); picker.close(); }).focus();
};
document.querySelector('#menu-close').onclick = () => picker.close();
insertButton.onclick = () => {
  if (!selected || !insert) return;
  const suffix = argumentText || selected.argument ? ' ' + argumentText : '';
  insert('/' + selected.name + suffix);
};

async function post(action, body, keepalive = false) {
  const res = await fetch('/api/native' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive,
  });
  const result = await res.json();
  if (!res.ok || result?.error) throw Error(result?.error || `工作台返回 HTTP ${res.status}`);
  return result;
}

async function start() {
  if (!window.Terminal || !window.FitAddon) throw Error('终端资源加载失败，请检查工作台的静态资源路由。');

  const terminal = new Terminal({
    cursorBlink: true,
    disableStdin: true,
    fontFamily: 'Consolas, "Microsoft YaHei UI", monospace',
    fontSize: 14,
    scrollback: 5000,
    theme: { background: '#10151c', foreground: '#e2e9f2', cursor: '#bddcff' },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  function fitWindow() {
    const size = fit.proposeDimensions();
    if (size) terminal.resize(Math.max(2, Math.min(size.cols, 1000)), Math.max(1, Math.min(size.rows, 500)));
  }
  fitWindow();

  let result;
  try {
    result = await post('Create', { repoId, threadId, kind, model:params.get('model') ?? undefined, cols: terminal.cols, rows: terminal.rows });
  } catch (error) {
    terminal.dispose();
    throw error;
  }
  const { id } = result;
  if (!id) throw Error('工作台未返回终端会话 ID。');
  scope.textContent = shell ? '手动 PowerShell · 当前项目目录' : result.scope === 'conversation'
    ? '原会话已交接。终端退出后，图形聊天会重新读取此会话的记录。'
    : '独立 agy 会话 · ' + (result.repoId || repoId ? '当前项目目录' : '无项目工作目录');
  document.querySelector('.model').textContent = result.model ? '启动设置 · ' + result.model : '';
  closeButton.hidden = false;
  startButton.hidden = true;

  const stream = new EventSource('/api/nativeStream?' + new URLSearchParams({ id }));
  const observer = new ResizeObserver(fitWindow);
  const queue = [];
  let sending = false;
  let stopped = false;
  let ended = false;
  let closing = false;
  let inputError = '';

  // One request in flight preserves keystroke, paste and resize order.
  async function sendQueue() {
    if (sending || stopped || closing || inputError) return;
    sending = true;
    try {
      while (queue.length) {
        const { action, body } = queue.shift();
        await post(action, { id, ...body });
      }
    } catch (error) {
      queue.length = 0;
      if (!stopped && !closing) {
        inputError = '输入已暂停，上一次操作是否送达尚未确认。' + error.message;
        terminal.options.disableStdin = true;
        statusLine.textContent = inputError;
      }
    } finally {
      sending = false;
    }
  }

  function sendText(data) {
    if (terminal.options.disableStdin) return;
    // Keep POSTs small even for large pastes. Keep UTF-16 surrogate pairs together.
    for (let start = 0; start < data.length;) {
      let end = Math.min(start + 8192, data.length);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      const piece = data.slice(start, end);
      const tail = queue.at(-1);
      if (tail?.action === 'Input' && tail.body.data.length + piece.length <= 8192) tail.body.data += piece;
      else queue.push({ action: 'Input', body: { data: piece } });
      start = end;
    }
    void sendQueue();
  }
  terminal.onData(sendText);
  insert = text => { sendText(text); terminal.focus(); };
  function sendSize({ cols, rows }) {
    if (terminal.options.disableStdin) return;
    if (queue.at(-1)?.action === 'Resize') queue.pop();
    queue.push({ action: 'Resize', body: { cols, rows } });
    void sendQueue();
  }
  terminal.onResize(sendSize);
  observer.observe(host);
  closeButton.disabled = false;
  statusLine.textContent = '正在连接' + name + '…';

  function stop(message, canClose = false) {
    stopped = true;
    ended = !canClose;
    queue.length = 0;
    stream.close();
    observer.disconnect();
    terminal.options.disableStdin = true;
    insertButton.disabled = true;
    closeButton.disabled = !canClose;
    statusLine.textContent = message;
  }

  stream.onopen = () => {
    if (closing || inputError) return;
    statusLine.textContent = '已连接';
    terminal.options.disableStdin = false;
    insertButton.disabled = false;
    sendSize(terminal);
    terminal.focus();
  };
  stream.addEventListener('output', event => terminal.write(JSON.parse(event.data)));
  stream.addEventListener('exit', event => {
    const { closed, exitCode, error } = JSON.parse(event.data);
    stop(error || (closed ? '会话已结束' : name + '已退出（退出码 ' + (exitCode ?? '未知') + '）'));
  });
  stream.addEventListener('expired', () => stop('会话已过期。重新打开此页可创建新会话。'));
  stream.addEventListener('gap', () => stop('断线期间的输出已超过缓存。请结束会话，再重新打开此页。', true));
  stream.onerror = () => {
    terminal.options.disableStdin = true;
    insertButton.disabled = true;
    if (stream.readyState === EventSource.CLOSED) {
      stop('终端连接已关闭。', true);
    } else if (!closing && !inputError) {
      statusLine.textContent = '连接中断，正在重连…';
    }
  };
  closeButton.onclick = async () => {
    closing = true;
    queue.length = 0;
    closeButton.disabled = true;
    terminal.options.disableStdin = true;
    statusLine.textContent = '正在结束会话…';
    try {
      await post('Close', { id });
      if (ended) return;
      if (stream.readyState !== EventSource.OPEN) stop('已请求结束会话');
    } catch (error) {
      if (ended) return;
      closing = false;
      closeButton.disabled = false;
      statusLine.textContent = '未能确认会话已结束，可重试。' + error.message;
    }
  };

  window.addEventListener('pagehide', () => {
    stream.close();
    if (!ended) void post('Close', { id }, true).catch(() => {});
  }, { once: true });
}

window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
startButton.onclick = async () => {
  if (startButton.disabled) return;
  startButton.disabled = true;
  statusLine.textContent = '正在启动' + name + '…';
  try { await start(); }
  catch (error) {
    statusLine.textContent = error.message;
    startButton.disabled = false;
  }
};
