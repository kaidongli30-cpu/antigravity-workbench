const labels = {
  paused:'已暂停', scheduled:'已启用', waiting:'等待对话空闲', preparing:'正在准备投递',
  retry:'等待重试', failed:'投递前失败，已停用', sent:'已投递到对话', missed:'已错过',
};
const localTime = ms => new Date(ms).toLocaleString();
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function field(label, input) {
  const node = element('label',label,'field-label');
  node.append(input);
  return node;
}
function option(value,label) {
  const node = element('option',label);
  node.value = value;
  return node;
}
function button(ctx,dialog,label,run) {
  const node = element('button',label,'secondary');
  node.type = 'button';
  node.onclick = async () => {
    if (node.disabled || !dialog.current()) return;
    node.disabled = true;
    try { await run(); } catch (error) { ctx.toast(error.message); }
    finally { node.disabled = false; }
  };
  return node;
}

// datetime-local has no offset. Interpret it in the browser's local zone, and
// reject spring-forward gaps instead of silently moving a user's chosen hour.
function timestamp(value) {
  const date = new Date(value);
  const [year,month,day,hour,minute] = value.split(/[-T:]/).map(Number);
  if (![date.getFullYear(),date.getMonth()+1,date.getDate(),date.getHours(),date.getMinutes()]
    .every((part,index) => part === [year,month,day,hour,minute][index])) throw Error('这个本地时间不存在，请重新选择');
  if (date.getTime() <= Date.now()) throw Error('请选择未来的时间');
  return date.getTime();
}

function createDialog(ctx) {
  const {state, threadId} = ctx.get();
  const dialog = ctx.dialog('新建定时计划');
  if (!state.threads.length) {
    dialog.body.append(element('p','先在工作台创建对话，再为它安排消息。'));
    return;
  }
  const form = element('form');
  const target = element('select',undefined,'field');
  target.required = true;
  target.append(option('','请选择对话'));
  for (const thread of state.threads) {
    const repo = state.repos.find(repo => repo.id === thread.repoId);
    const label = [thread.id === threadId && '当前对话',thread.title,repo?.name || '独立对话',thread.id.slice(0,8)].filter(Boolean);
    target.append(option(thread.id,label.join(' · ')));
  }
  const prompt = element('textarea',undefined,'field');
  prompt.rows = 4;
  prompt.required = true;
  prompt.maxLength = 200_000;
  const kind = element('select',undefined,'field');
  kind.append(option('once','一次'),option('interval','固定间隔'));
  const first = element('input',undefined,'field');
  first.type = 'datetime-local';
  first.required = true;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const interval = element('input',undefined,'field');
  interval.type = 'number';
  interval.min = '1';
  interval.step = '1';
  interval.value = '60';
  const cadence = field('间隔（分钟）',interval);
  const changeKind = () => {
    const repeat = kind.value === 'interval';
    cadence.hidden = !repeat;
    interval.disabled = !repeat;
    interval.required = repeat;
  };
  kind.onchange = changeKind;
  changeKind();
  const enabled = element('input');
  enabled.type = 'checkbox';
  const submit = element('button','保存计划','primary');
  submit.type = 'submit';
  form.append(field('目标对话',target),field('要发送的内容',prompt),field('重复方式',kind),
    field('首次投递时间（本地' + (zone ? ' · ' + zone : '') + '）',first),cadence,
    field('启用，到点自动发送',enabled),
    element('p','仅在工作台运行时投递。关闭期间错过的时间会跳过。','empty-info'),submit);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || !dialog.current()) return;
    submit.disabled = true;
    try {
      const data = {op:'create',threadId:target.value,text:prompt.value,kind:kind.value,startsAt:timestamp(first.value),enabled:enabled.checked};
      if (kind.value === 'interval') data.intervalMinutes = interval.valueAsNumber;
      await ctx.api('schedules',data);
      if (dialog.current()) await manageDialog(ctx);
    } catch (error) { ctx.toast(error.message); }
    finally { submit.disabled = false; }
  };
  dialog.body.append(form);
  target.focus();
}

async function manageDialog(ctx) {
  const dialog = ctx.dialog('定时计划');
  const call = body => ctx.api('schedules',body);
  const actions = element('div',undefined,'dialog-actions');
  actions.append(button(ctx,dialog,'新建计划',() => createDialog(ctx)),button(ctx,dialog,'刷新状态',() => manageDialog(ctx)));
  dialog.body.append(actions);
  const {schedules} = await call({op:'list'});
  if (!dialog.current()) return;
  if (!schedules.length) dialog.body.append(element('p','还没有定时计划。','empty-info'));
  for (const row of schedules) {
    const card = element('section');
    card.append(element('h3',row.threadTitle + ' · ' + labels[row.status]),
      element('p',row.text),element('p',(row.kind === 'once' ? '一次' : '每 ' + row.intervalMinutes + ' 分钟') +
        ' · 原定首次 ' + localTime(row.startsAt)));
    if (row.enabled && row.nextAt !== null) {
      const delayed = row.status === 'retry' || row.status === 'waiting';
      card.append(element('p',(delayed ? '本次原定 ' : '下次投递 ') + localTime(row.nextAt) +
        (delayed && row.wakeAt !== null ? ' · 下次检查 ' + localTime(row.wakeAt) : '')));
    }
    if (row.lastSentAt !== null) card.append(element('p','上次投递到对话 ' + localTime(row.lastSentAt)));
    if (row.detail) card.append(element('p',row.detail,'empty-info'));
    const controls = element('div',undefined,'dialog-actions');
    const action = async (op,extra) => {
      await call({op,id:row.id,...extra});
      if (dialog.current()) await manageDialog(ctx);
    };
    if (row.enabled) controls.append(button(ctx,dialog,'暂停',() => action('pause')));
    if (['paused','failed'].includes(row.status) && (row.intervalMinutes || row.nextAt >= Date.now())) {
      controls.append(button(ctx,dialog,'启用 / 恢复',() => action('resume')));
    } else if (['paused','failed'].includes(row.status)) {
      card.append(element('p','原定时间已过，如需投递请新建计划。','empty-info'));
    }
    controls.append(button(ctx,dialog,'删除',() => {
      if (window.confirm('删除发往「' + row.threadTitle + '」的这个计划？\n' + row.text.slice(0,120))) return action('delete',{confirmed:true});
    }));
    card.append(controls);
    dialog.body.append(card);
  }
}

export function scheduleCommands(ctx) {
  return [
    {id:'schedule.create',label:'新建定时计划',group:'定时任务',run:() => createDialog(ctx)},
    {id:'schedule.list',label:'管理定时计划',group:'定时任务',run:() => manageDialog(ctx)},
  ];
}
