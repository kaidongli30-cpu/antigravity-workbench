function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const states = new Map([['running','运行中'],['requires_action','等待操作'],['idle','空闲'],['unknown','活动未知']]);
function stateLabel(state) {
  if (!state?.state) return '活动尚未确认';
  return [states.get(state.state) ?? state.state, state.stopReason, state.error?.message].filter(Boolean).join(' · ');
}
function activity(row) {
  if (row.stopping) return '已请求停止 · 等待确认';
  if (row.state) return stateLabel(row.state);
  const last = row.lastState ? ' · 上次记录为' + stateLabel(row.lastState) : '';
  return (row.live ? '活动尚未确认' : '历史记录') + last;
}
function modelLabel(row) {
  const config = row.selection ?? row.lastSelection;
  if (!config?.model && !config?.effort) return '型号尚未报告';
  const label = [config.model?.name, config.effort?.name].filter(Boolean).join(' · ');
  return (row.selection ? '当前配置 · ' : '上次记录 · ') + label;
}
function pre(value) {
  const box = el('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  box.style.whiteSpace = 'pre-wrap';
  box.style.overflowWrap = 'anywhere';
  return box;
}
function renderItem(item) {
  const labels = { agent:'子会话发言', thought:'思考', user:'用户消息', directed:'会话间消息', plan:'计划',
    state:'工作状态', config_option_update:'配置记录', usage_update:'用量' };
  const block = el('article', null, 'path-entry');
  if (item.kind === 'tool') {
    const details = el('details');
    details.append(el('summary', [item.title || item.toolCallId, item.status].filter(Boolean).join(' · ')), pre(item));
    block.append(details);
  } else if (['agent','user','thought','directed'].includes(item.kind)) {
    let label = labels[item.kind];
    if (item.kind === 'directed') label += ' · ' + (item.senderSessionId || '来源未报告') + ' → ' + (item.recipientSessionId || '收件方未报告');
    block.append(el('strong', label));
    for (const part of item.content ?? []) {
      if (part.type === 'text') block.append(pre(part.text));
      else if (part.type === 'image' || part.type === 'audio') block.append(el('p', '附件 · ' + (part.mimeType || part.type)));
      else block.append(pre(part));
    }
  } else if (item.kind === 'state') {
    block.append(el('span', '工作状态 · ' + stateLabel(item.update.state)));
  } else {
    const details = el('details');
    details.append(el('summary', labels[item.kind] || item.kind), pre(item.update));
    block.append(details);
  }
  return block;
}

async function openChildren(ctx, sessionId = null, before = null) {
  const { threadId: id } = ctx.get();
  if (!id) return;
  const d = ctx.dialog(sessionId === null ? '子会话' : '子会话记录');
  const current = () => d.current() && ctx.get().threadId === id;
  const call = (op, fields = {}) => ctx.api('children', { id, op, ...fields });
  const button = (label, fn) => {
    const b = el('button', label, 'secondary');
    b.type = 'button';
    b.addEventListener('click', async () => {
      if (!current() || b.disabled) return;
      b.disabled = true;
      try { await fn(); } catch (e) { if (current()) ctx.toast(e.message); }
      finally { b.disabled = false; }
    });
    return b;
  };
  let prior;
  const loading = el('p', '正在读取…', 'empty-info');
  d.body.append(loading);

  function tree(data) {
    const list = el('div', null, 'entries');
    const branches = new Map();
    for (const row of data.items) {
      if (!branches.has(row.parentSessionId)) branches.set(row.parentSessionId, []);
      branches.get(row.parentSessionId).push(row);
    }
    const stack = (branches.get(data.rootSessionId) || []).map(row => ({ row, depth: 0 })).reverse();
    while (stack.length) {
      const { row, depth } = stack.pop();
      const b = button([row.title || row.sessionId, activity(row), modelLabel(row)].join(' · '), () => openChildren(ctx, row.sessionId));
      b.style.marginInlineStart = Math.min(depth, 8) + 'em';
      b.title = row.sessionId + ' ← ' + row.parentSessionId;
      if (depth) b.prepend(document.createTextNode('↳ '));
      list.append(b);
      const kids = branches.get(row.sessionId) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ row: kids[i], depth: depth + 1 });
    }
    if (!data.items.length) list.append(el('p', '这条对话还没有收到 ACP 子会话声明。', 'empty-info'));
    if (data.rootMessages) list.append(button('主会话的会话间消息', () => openChildren(ctx, data.rootSessionId)));
    return list;
  }

  function detail(data, page) {
    const area = el('div'), bar = el('div', null, 'dialog-actions');
    bar.append(button('返回子会话', () => openChildren(ctx)));
    const row = data.items.find(r => r.sessionId === sessionId);
    if (row) {
      area.append(el('strong', row.title || row.sessionId),
        el('p', '会话 ' + sessionId + ' · 父会话 ' + row.parentSessionId), el('p', activity(row)), el('p', modelLabel(row)));
      if (row.description) area.append(el('p', row.description));
      if (row.cwd) area.append(el('p', '工作目录 ' + row.cwd));
      if (row.additionalDirectories?.length) area.append(el('p', '额外目录 ' + row.additionalDirectories.join('、')));
      if (row.canCancel && !row.stopping && row.state?.state !== 'idle') {
        bar.append(button('停止这个子会话', async () => {
          await call('cancel', { sessionId });
          if (current()) { ctx.toast('已向这个子会话发送停止请求'); await openChildren(ctx, sessionId, before); }
        }));
      }
    } else area.append(el('strong', '主会话的会话间消息'));
    if (page.before) bar.append(button('更早的记录', () => openChildren(ctx, sessionId, page.before)));
    if (before) bar.append(button('回到最新', () => openChildren(ctx, sessionId)));
    area.append(bar);
    if (!page.items.length) area.append(el('p', '尚未收到这个会话的记录。', 'empty-info'));
    for (const item of page.items) area.append(renderItem(item));
    return area;
  }

  async function refresh() {
    if (!current()) return;
    try {
      const [data, page] = await Promise.all([call('list'), sessionId === null ? null : call('history', { sessionId, before })]);
      if (!current()) return;
      const snapshot = JSON.stringify([data, page]);
      if (snapshot !== prior) {
        d.body.replaceChildren(sessionId === null ? tree(data) : detail(data, page));
        prior = snapshot;
      }
    } catch (e) {
      if (current()) d.body.replaceChildren(el('p', e.message, 'dialog-error'), button('重试', () => openChildren(ctx, sessionId, before)));
      return;
    }
    if (current() && !before) setTimeout(refresh, 1500);
  }
  await refresh();
}

export function childCommands(ctx) {
  return [{ id: 'session.children', label: '查看子会话', group: '会话',
    enabled: () => Boolean(ctx.get().threadId), run: () => openChildren(ctx) }];
}
