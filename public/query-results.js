const titles = new Map([
  ['help', '命令帮助'], ['usage', '账号配额'], ['quota', '账号配额'], ['context', '当前对话的上下文'],
]);
const commandName = value => String(value || '').trim().replace(/^\//, '').toLowerCase();

function element(tag, text, css) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (css) node.className = css;
  return node;
}
function button(label, action, css = 'text-button') {
  const node = element('button', label, css);
  node.type = 'button';
  node.onclick = action;
  return node;
}
const note = text => element('p', text, 'empty-info');

function queryHost() {
  let host = document.getElementById('query-results');
  if (!host) {
    const messages = document.getElementById('messages');
    if (!messages || messages.parentElement?.id !== 'conversation') throw Error('找不到聊天画布中的查询结果区域');
    host = element('div');
    host.id = 'query-results';
    messages.after(host);
  }
  return host;
}

export function clearQueries() {
  const host = document.getElementById('query-results');
  if (host) {
    const focusedInside = host.contains(document.activeElement);
    host.replaceChildren();
    host.hidden = true;
    if (focusedInside) document.getElementById('prompt')?.focus({preventScroll:true});
  }
}

function help(ctx, thread, filter, current) {
  const advertised = new Set((thread?.commands || []).map(c => commandName(c.name)));
  const groups = new Map();
  const query = filter.toLowerCase();
  for (const feature of ctx.features || []) {
    const name = commandName(feature.name);
    const label = '/' + name + (name === 'usage' ? ' · /quota' : '') + '　' + feature.label;
    if (!label.toLowerCase().includes(query) && !feature.description?.toLowerCase().includes(query)) continue;
    const group = titles.has(name) ? '工作台只读查询'
      : advertised.has(name) ? '当前对话的 agy 已列出'
      : feature.optional ? '文档列出，需确认本机可用性' : '原生 CLI 帮助列出，当前对话未确认';
    if (!groups.has(group)) groups.set(group, element('div', null, 'command-list'));
    const entry = typeof ctx.openFeature === 'function' ? button(label, async () => {
      if (!current()) return;
      try { await ctx.openFeature(name); } catch (error) { if (current()) ctx.toast?.(error.message); }
    }, 'secondary') : element('p', label);
    entry.title = feature.description || feature.label;
    groups.get(group).append(entry);
  }
  return groups.size ? Array.from(groups, ([title,list]) => [element('h4',title,'command-group'),list]).flat()
    : [note(filter ? '没有与「' + filter + '」匹配的命令。' : '工作台尚未提供命令目录。')];
}

function statusText(status) {
  if (status === 'Quota available') return '额度可用';
  return status.replace(/^Refreshes in (.+)$/, (_, time) =>
    time.replace(/(\d+)d\b/g, '$1 天').replace(/(\d+)h\b/g, '$1 小时').replace(/(\d+)m\b/g, '$1 分钟') + '后刷新');
}
function quota(data, compact = false) {
  const checked = Date.parse(data.checkedAt);
  const rows = compact ? [] : [note([data.account, 'agy /usage', Number.isFinite(checked) && new Date(checked).toLocaleString()]
    .filter(Boolean).join(' · '))];
  const names = {'GEMINI MODELS':'Gemini 模型', 'CLAUDE AND GPT MODELS':'Claude 和 GPT 模型'};
  const labels = {'Weekly Limit Remaining':'每周剩余', 'Five Hour Limit Remaining':'五小时剩余'};
  for (const group of data.groups) {
    const section = element('section');
    section.append(element('h4', names[group.name] || group.name));
    if (group.models && !compact) section.append(note(group.models));
    if (compact) section.title = group.models || group.name;
    for (const limit of group.limits) {
      const status = limit.status ? '　' + statusText(limit.status) : '';
      section.append(element('p', (labels[limit.label] || limit.label) + '　' + (limit.remaining ?? 'agy 未返回百分比') + status));
    }
    for (const [key,label] of Object.entries(compact && group.limits.length ? {} : labels)) {
      if (!group.limits.some(limit => limit.label === key)) section.append(note(label + '　agy 本次未列出'));
    }
    rows.push(section);
  }
  for (const line of data.notes) rows.push(note(line));
  if (!data.groups.length && !data.notes.length) rows.push(note('agy 配额面板本次没有列出额度。'));
  return rows;
}

export function watchSidebarUsage(api) {
  const pane = document.getElementById('sidebar-usage');
  const refresh = document.getElementById('usage-refresh');
  const status = document.getElementById('usage-status');
  const groups = document.getElementById('usage-groups');
  let inView = false, busy = false, due = 0, timer, checked = '';
  const visible = () => inView && pane.open && !document.hidden;
  function schedule() {
    clearTimeout(timer);
    if (visible() && !busy) timer = setTimeout(read, Math.max(0, due - Date.now()));
  }
  async function read() {
    if (busy || !visible()) return;
    clearTimeout(timer);
    busy = refresh.disabled = true;
    due = Infinity;
    status.textContent = '正在刷新…';
    try {
      const data = await api('accountUsage', {});
      checked = new Date(data.checkedAt).toLocaleTimeString();
      groups.replaceChildren(...quota(data, true));
      status.textContent = checked + ' 更新';
      status.title = data.account || '';
    } catch (error) {
      status.textContent = (checked ? '上次成功 ' + checked + ' · ' : '') + '刷新失败：' + error.message;
    } finally {
      busy = refresh.disabled = false;
      due = Math.min(due, Date.now() + 60_000);
      schedule();
    }
  }
  new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; schedule(); }).observe(pane);
  document.addEventListener('visibilitychange', schedule);
  pane.addEventListener('toggle', schedule);
  refresh.onclick = read;
  return () => { due = Math.min(due, Date.now() + 1500); schedule(); };
}

function contextUsage(thread) {
  const {used, size} = thread.details?.context || {};
  const reported = n => Number.isSafeInteger(n) && n >= 0;
  if (!reported(used) && !reported(size)) return [note('agy 尚未上报这条对话的上下文占用。')];
  const count = n => reported(n) ? n.toLocaleString('zh-CN') + ' 词元' : 'agy 未报告';
  const rows = [element('p','已用 ' + count(used)), element('p','容量 ' + count(size))];
  if (reported(used) && reported(size) && size > 0) {
    const share = (used / size).toLocaleString('zh-CN',{style:'percent',maximumFractionDigits:1});
    rows.push(element('p','占上下文容量 ' + share));
  }
  rows.push(note('来自 agy 最近一次对这条对话的上下文报告。'));
  return rows;
}

/** Resolves true for a handled read command, false for an unrelated feature. */
export async function showQuery(ctx, feature, args = '') {
  const name = commandName(typeof feature === 'string' ? feature : feature?.name);
  if (!titles.has(name)) return false;
  const {threadId, repoId} = ctx.get();
  const host = queryHost();
  const card = element('article', null, 'query-result message');
  card.dataset.query = name;
  const title = titles.get(name) + '　/' + name;
  card.setAttribute('aria-label', title);
  const header = element('header', null, 'query-header command-row');
  const controls = element('div', null, 'query-actions');
  const body = element('div', null, 'query-body markdown');
  body.setAttribute('aria-live','polite');
  const current = () => {
    const selected = ctx.get();
    return card.parentElement === host && host.isConnected && selected.threadId === threadId && selected.repoId === repoId;
  };
  const dismiss = () => {
    if (!current()) return;
    const focusedInside = card.contains(document.activeElement);
    card.remove();
    host.hidden = !host.childElementCount;
    if (focusedInside) document.getElementById('prompt')?.focus({preventScroll:true});
  };
  card.onmousedown = event => {
    if (event.button === 0 && event.target.closest('button') && document.activeElement?.id === 'prompt') event.preventDefault();
  };
  controls.append(button('刷新', () => refresh(true)), button('关闭结果', dismiss));
  header.append(element('h3',title), controls);
  card.append(header, body);
  host.hidden = false;
  host.append(card);

  // The card is permanent during refresh. Replacing just its body preserves
  // keyboard focus on its controls. A removed card can never become current again.
  let revision = 0;
  async function refresh(readLatest = false) {
    if (!current()) return;
    const ticket = ++revision;
    const valid = () => ticket === revision && current();
    const argument = args.trim();
    const selected = ctx.get().thread;
    const thread = threadId && selected?.id === threadId ? selected : null;
    body.setAttribute('aria-busy','true');
    if (!body.childElementCount) body.append(note('正在读取…'));
    try {
      let rows;
      if (name === 'help') rows = help(ctx, thread, argument, current);
      else if (argument) rows = [note('此查询无需参数，请输入 /' + name + '。')];
      else if (name !== 'context') rows = quota(await ctx.api('accountUsage', {}));
      else if (!threadId) rows = [note('当前是新对话，还没有可读取的上下文报告。')];
      else {
        const snapshot = !readLatest && thread ? thread : await ctx.api('thread?id=' + encodeURIComponent(threadId));
        if (snapshot?.id !== threadId) throw Error('未取得所选对话的上下文报告。');
        rows = contextUsage(snapshot);
      }
      if (valid()) body.replaceChildren(...rows);
    } catch (error) {
      if (valid()) body.replaceChildren(element('p',error?.message || String(error),'dialog-error'));
    } finally {
      if (valid()) body.setAttribute('aria-busy','false');
    }
  }
  const ready = refresh();
  card.scrollIntoView({block:'start'});
  await ready;
  return true;
}
