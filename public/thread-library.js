const roles = {user:'你', text:'Antigravity', thought:'思考', tool:'工具', notice:'提示'};
const request = (ctx, operation, args) => ctx.api('threadLibrary', {operation, ...args});

function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function button(ctx, label, action, cls = 'path-entry') {
  const node = element('button', cls, label);
  node.type = 'button';
  node.onclick = async () => {
    if (node.disabled) return;
    node.disabled = true;
    try { await action(); } catch (e) { ctx.toast(e.message); }
    finally { node.disabled = false; }
  };
  return node;
}

async function setFlag(ctx, id, field, value) {
  await request(ctx, field === 'pinned' ? 'pin' : 'archive', {id, [field]:value});
  await ctx.reload();
}

async function copy(ctx, id, selection) {
  const {text} = await request(ctx, 'copy', {id, ...selection});
  await navigator.clipboard.writeText(text);
  ctx.toast(selection ? '已复制消息' : '已复制对话');
}

async function download(ctx, id, format) {
  const {filename, mime, content} = await request(ctx, 'export', {id, format});
  const url = URL.createObjectURL(new Blob([content], {type:mime + ';charset=utf-8'}));
  const link = element('a');
  try {
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function fork(ctx, id, selection) {
  const before = ctx.get().threadId;
  const result = await request(ctx, 'fork', {id, ...selection});
  await ctx.reload();
  if (ctx.get().threadId === before) ctx.select(result.repoId, result.id);
  ctx.toast('已分叉。下次发送时会带上截至这条消息的记录。');
}

const restoring = new WeakSet();

async function restoreQuestion(ctx, operation, id, selection) {
  if (restoring.has(ctx) || ctx.get().threadId !== id) return;
  if (typeof ctx.restorePrompt !== 'function') throw Error('工作台尚未接入草稿恢复');
  restoring.add(ctx);
  try {
    const branch = await request(ctx, operation, {id, ...selection});
    const switched = '已创建分支。你已切换对话，草稿恢复已停止。';
    if (ctx.get().threadId !== id) return ctx.toast(switched);
    await ctx.select(branch.repoId, branch.id);
    if (ctx.get().threadId !== branch.id) return ctx.toast(switched);
    await ctx.reload();
    // The original select() returns void and starts loadThread asynchronously.
    // Even an empty first-turn fork must have its own loaded thread/model before restoring.
    const deadline = Date.now() + 10000;
    while (ctx.get().threadId === branch.id && ctx.get().thread?.id !== branch.id) {
      if (Date.now() >= deadline) throw Error('新分支未能载入，草稿尚未恢复');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    if (ctx.get().threadId !== branch.id) return ctx.toast(switched);
    const missing = [];
    if (branch.omitted.files) missing.push(branch.omitted.files + ' 个路径');
    if (branch.omitted.images) missing.push(branch.omitted.images + ' 张图片');
    if (missing.length) ctx.toast('原问题有 ' + missing.join('、') + ' 无法恢复');
    await ctx.restorePrompt(branch.draft, {send:operation === 'regenerate'});
  } finally { restoring.delete(ctx); }
}

// select() starts an asynchronous render. Wait for the identified card, then
// open collapsed traces before scrolling. Navigation to another thread cancels the jump.
export async function jumpToMessage(ctx, hit) {
  ctx.select(hit.repoId, hit.threadId);
  if (hit.messageId == null) return;
  const list = document.getElementById('messages');
  if (!list) throw Error('找不到消息列表');
  const key = hit.type + ':' + (hit.messageIndex ?? hit.messageId);
  await new Promise((resolve, reject) => {
    const observer = new MutationObserver(locate);
    const timer = setTimeout(() => finish(ctx.get().threadId === hit.threadId ? Error('消息尚未载入，请重新定位') : null), 10000);
    function finish(error) {
      clearTimeout(timer);
      observer.disconnect();
      if (error) reject(error); else resolve();
    }
    function locate() {
      if (ctx.get().threadId !== hit.threadId) return finish();
      const candidates = [...list.children, ...(typeof list.querySelectorAll === 'function' ? list.querySelectorAll('.message') : [])];
      const card = candidates.find(node => node.dataset?.key === key || node.dataset?.messageId === hit.messageId);
      if (!card) return;
      for (let parent = card.parentElement; parent && parent !== list; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS') parent.open = true;
      }
      for (const details of card.querySelectorAll('details')) details.open = true;
      card.tabIndex = -1;
      card.focus({preventScroll:true});
      card.scrollIntoView({block:'center'});
      finish();
    }
    observer.observe(list, {childList:true});
    locate();
  });
}

function searchDialog(ctx, id) {
  const dialog = ctx.dialog(id == null ? '搜索所有对话' : '在对话内查找');
  const input = element('input', 'field'), entries = element('div', 'entries');
  const status = element('p', 'empty-info'), actions = element('div', 'dialog-actions');
  const form = element('form');
  input.type = 'search';
  input.maxLength = 500;
  input.placeholder = id == null ? '输入标题或消息内容' : '输入消息内容';
  input.setAttribute('aria-label', input.placeholder);
  status.setAttribute('role', 'status');
  form.append(input);
  dialog.body.append(form, status, entries, actions);
  let version = 0, timer;

  async function page(query, cursor, ticket) {
    if (!dialog.current() || ticket !== version) return;
    actions.replaceChildren();
    status.textContent = '正在查找…';
    try {
      const {results, nextCursor} = await request(ctx, 'search', {id, query, cursor});
      if (!dialog.current() || ticket !== version) return;
      for (const hit of results) {
        const prefix = (hit.archived ? '已归档 · ' : '') + (id == null ? hit.title + ' · ' : '');
        const label = hit.kind === 'title' ? prefix + '标题' : prefix + (roles[hit.type] || '消息') + ' · ' + hit.snippet;
        entries.append(button(ctx, label, () => { dialog.close(); return jumpToMessage(ctx, hit); }));
      }
      status.textContent = entries.childElementCount ? '找到 ' + entries.childElementCount + ' 项' + (nextCursor ? '，还有更多结果' : '') : '没有找到匹配内容';
      if (nextCursor) actions.append(button(ctx, '更多结果', () => page(query, nextCursor, ticket), 'secondary'));
    } catch (err) {
      if (dialog.current() && ticket === version) status.textContent = err.message;
    }
  }
  function start(immediate) {
    clearTimeout(timer);
    const ticket = ++version, query = input.value.trim();
    entries.replaceChildren();
    actions.replaceChildren();
    status.textContent = '';
    if (query) {
      if (immediate) return page(query, null, ticket);
      timer = setTimeout(() => page(query, null, ticket), 180);
    }
  }
  input.oninput = () => start(false);
  form.onsubmit = event => { event.preventDefault(); return start(true); };
  input.focus();
}

function archiveDialog(ctx) {
  const dialog = ctx.dialog('已归档对话');
  function render() {
    if (!dialog.current()) return;
    const archived = ctx.get().state.threads.filter(t => t.archived);
    const list = element('div', 'entries');
    for (const t of archived) {
      const row = element('div', 'path-line');
      row.append(button(ctx, t.title, () => { dialog.close(); ctx.select(t.repoId, t.id); }),
        button(ctx, '恢复', async () => { await setFlag(ctx, t.id, 'archived', false); render(); }, 'secondary'));
      list.append(row);
    }
    dialog.body.replaceChildren(archived.length ? list : element('p', 'empty-info', '没有已归档的对话'));
  }
  render();
}

async function chooseMessage(ctx, id, title, action) {
  const dialog = ctx.dialog(title);
  dialog.body.append(element('p', 'empty-info', '正在读取消息…'));
  const current = ctx.get().thread;
  let thread;
  try { thread = current?.id === id ? current : await ctx.api('thread?id=' + encodeURIComponent(id)); }
  catch (e) { if (dialog.current()) dialog.body.replaceChildren(element('p', 'dialog-error', e.message)); return; }
  if (!dialog.current()) return;
  const list = element('div', 'entries');
  for (const [index, m] of thread.messages.entries()) {
    const snippet = m.text || m.title || m.files?.join('、') || (m.imageCount ? '附图 ' + m.imageCount + ' 张' : '');
    const label = (roles[m.type] || '消息') + ' · ' + snippet.slice(0, 130);
    const selection = m.id == null ? {messageIndex:index} : {messageId:m.id};
    list.append(button(ctx, label, () => { dialog.close(); return action(ctx, id, selection); }));
  }
  dialog.body.replaceChildren(list.childElementCount ? list : element('p', 'empty-info', '没有可选择的消息'));
}

// A context menu may target an unselected thread or message. The palette can
// retain its commands across selections, so resolve the default target at run time.
export function threadCommands(ctx, target = {}) {
  const id = () => target.threadId ?? ctx.get().threadId;
  const row = () => ctx.get().state.threads.find(t => t.id === id());
  const hasThread = () => !!row();
  const command = (id, label, run, enabled = hasThread) => ({id, label, group:'对话', run, enabled});
  const message = (title, action) => target.messageId == null && target.messageIndex == null ? chooseMessage(ctx, id(), title, action)
    : action(ctx, id(), {messageId:target.messageId, messageIndex:target.messageIndex});
  const selection = {messageId:target.messageId, messageIndex:target.messageIndex};
  const selectedType = () => {
    const {thread,threadId} = ctx.get();
    if (!thread || threadId !== id() || thread.id !== threadId) return;
    const msg = target.messageId == null ? thread.messages[target.messageIndex] : thread.messages.find(m => m.id === target.messageId);
    return msg?.type;
  };
  return [
    command('thread.search', '搜索所有对话', () => searchDialog(ctx), () => true),
    command('thread.find', '在对话内查找', () => searchDialog(ctx, id())),
    command('thread.pin', '置顶对话', () => setFlag(ctx, id(), 'pinned', true), () => hasThread() && !row().pinned),
    command('thread.unpin', '取消置顶', () => setFlag(ctx, id(), 'pinned', false), () => !!row()?.pinned),
    command('thread.archive', '归档对话', () => setFlag(ctx, id(), 'archived', true), () => hasThread() && !row().archived),
    command('thread.restore', '恢复对话', () => setFlag(ctx, id(), 'archived', false), () => !!row()?.archived),
    command('thread.archives', '查看已归档对话', () => archiveDialog(ctx), () => true),
    command('thread.exportMarkdown', '导出 Markdown', () => download(ctx, id(), 'markdown')),
    command('thread.exportJson', '导出 JSON', () => download(ctx, id(), 'json')),
    command('thread.copy', '复制对话', () => copy(ctx, id())),
    command('thread.copyMessage', '复制消息', () => message('选择要复制的消息', copy)),
    command('thread.fork', '从消息分叉', () => message('选择分叉点（包含这条消息）', fork)),
    command('thread.editResend', '改写后重发', () => restoreQuestion(ctx, 'editResend', id(), selection), () => selectedType() === 'user'),
    command('thread.regenerate', '重新回答', () => restoreQuestion(ctx, 'regenerate', id(), selection), () => selectedType() === 'text'),
  ];
}
