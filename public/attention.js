function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, run, primary = false) {
  const node = element('button', label, primary ? 'primary' : 'secondary');
  node.type = 'button';
  node.addEventListener('click', run);
  return node;
}

function field(label, control) {
  const wrapper = element('label', label, 'command-field');
  wrapper.append(control);
  return wrapper;
}

async function showAttention(ctx) {
  const d = ctx.dialog('待审批与忙碌对话');
  const list = element('div'), error = element('p', '', 'dialog-error');
  error.setAttribute('role','status');
  let last = '', ticket = 0, resolving = false, decisionError = '';
  d.body.append(button('刷新', () => { decisionError = ''; return refresh(); }), error, list);

  async function decide(id, requestId, optionId) {
    if (resolving || !d.current()) return;
    resolving = true;
    ticket++;
    for (const node of list.querySelectorAll('button')) node.disabled = true;
    try {
      await ctx.api('permission', {id, requestId, optionId});
      decisionError = '';
    } catch (e) {
      decisionError = e.message;
    } finally {
      resolving = false;
      last = '';
      if (d.current()) await refresh();
    }
  }

  async function refresh() {
    if (resolving || !d.current()) return;
    const stamp = ++ticket;
    try {
      const {threads} = await ctx.api('attention', {op:'list'});
      if (!d.current() || stamp !== ticket) return;
      error.textContent = decisionError;
      const state = JSON.stringify(threads);
      if (last === state) return;
      last = state;
      list.replaceChildren();
      for (const thread of threads) {
        const group = element('section');
        const repo = ctx.get().state?.repos?.find(item => item.id === thread.repoId);
        group.append(element('h3', thread.title), element('p', [
          repo?.name || (thread.repoId ? '项目对话' : '普通聊天'),
          thread.permissions.length ? '待审批 ' + thread.permissions.length + ' 项' :
            thread.native ? '原生终端中' : thread.busy ? '正在处理' : '正在切换设置',
        ].join(' · ')));
        for (const request of thread.permissions) {
          const block = element('div');
          block.append(element('strong', request.title));
          if (request.input !== undefined) {
            const details = element('details');
            details.append(element('summary','查看请求参数'), element('pre', JSON.stringify(request.input, null, 2)));
            block.append(details);
          }
          const actions = element('div', undefined, 'dialog-actions');
          for (const opt of request.options) {
            actions.append(button(opt.name || opt.optionId, () => decide(thread.id, request.id, opt.optionId)));
          }
          block.append(actions);
          group.append(block);
        }
        group.append(button('打开对话', () => { d.close(); ctx.select(thread.repoId, thread.id); }));
        list.append(group);
      }
      if (!threads.length) list.append(element('p', '目前没有待审批请求或正在处理的对话。'));
    } catch (e) {
      if (d.current() && stamp === ticket) error.textContent = e.message;
    }
  }
  await refresh();
  async function poll() {
    if (!d.current()) return;
    await refresh();
    if (d.current()) setTimeout(poll, 2500);
  }
  if (d.current()) setTimeout(poll, 2500);
}

export async function confirmVersionedPlan(ctx) {
  const {threadId:id, repoId} = ctx.get();
  if (!id || !repoId) return ctx.toast('请先选择项目中的规划对话。');
  const d = ctx.dialog('审阅并批准计划');
  const here = () => d.current() && ctx.get().threadId === id && ctx.get().repoId === repoId;
  let epoch = 0;
  async function load(source) {
    if (!here()) return;
    const stamp = ++epoch;
    d.body.replaceChildren(element('p', '正在读取计划…'));
    try {
      const plan = await ctx.api('attention', {op:'preview', id, source});
      if (here() && stamp === epoch) draw(plan);
    } catch (e) {
      if (here() && stamp === epoch) d.body.replaceChildren(element('p',e.message,'dialog-error'),
        button('重新读取计划', () => load()));
    }
  }

  function draw(plan) {
    const picker = element('select', undefined, 'field');
    for (const source of plan.sources) picker.add(new Option(source.label, source.id));
    picker.value = plan.source;
    picker.onchange = () => load(picker.value);
    const lines = plan.text.split(/\r\n|\n|\r/);
    const preview = element('textarea', undefined, 'field');
    preview.readOnly = true;
    preview.rows = Math.min(14, Math.max(4, lines.length));
    preview.value = lines.map((line,i) => (i + 1) + '  ' + line).join('\n');
    const number = element('input', undefined, 'field');
    number.type = 'number'; number.min = '1'; number.max = String(lines.length); number.value = '1';
    const editor = element('textarea', undefined, 'field');
    editor.rows = 2;
    const notes = new Map();
    let currentLine = 1, submitting = false;
    const error = element('p', '', 'dialog-error');
    error.setAttribute('role', 'status');
    const draft = button('把逐行评语放入草稿', () => {
      if (!here() || !notes.size || submitting) return;
      const text = ['关于' + plan.label + '（版本 ' + plan.version.slice(0,12) + '）的评语'];
      for (const [line, note] of [...notes].sort((a,b) => a[0] - b[0])) {
        text.push('第 ' + line + ' 行「' + lines[line-1] + '」\n' + note.trim());
      }
      d.close();
      ctx.insert(text.join('\n\n'));
    });
    const approve = button(plan.source === 'reply' ? '将这段回复作为计划批准并执行' : '批准此版本并执行', async () => {
      if (!here() || submitting || notes.size) return;
      submitting = true; controls(); error.textContent = '';
      let result;
      try {
        result = await ctx.api('attention', {op:'approve', id, source:plan.source, version:plan.version});
      } catch (e) {
        if (here()) { error.textContent = e.message; submitting = false; controls(); }
        return;
      }
      if (d.current()) d.close();
      ctx.toast(result.alreadyApproved ? '这一版计划已经获批。' : '已批准，执行消息已交给当前对话。');
      try { await ctx.reload(); } catch (e) { ctx.toast(e.message); }
    }, true);
    const reload = button('重新读取计划', () => load());
    function controls() {
      draft.disabled = submitting || !notes.size;
      approve.disabled = reload.disabled = picker.disabled = submitting || notes.size > 0;
      editor.disabled = submitting || !currentLine;
      number.disabled = submitting;
    }
    function choose(line) {
      currentLine = Number.isInteger(line) && line >= 1 && line <= lines.length ? line : 0;
      editor.value = notes.get(currentLine) || '';
      controls();
    }
    number.oninput = () => choose(number.valueAsNumber);
    preview.onclick = () => {
      const line = preview.value.slice(0, preview.selectionStart).split('\n').length;
      number.value = String(line); choose(line);
    };
    editor.oninput = () => {
      if (!currentLine) return;
      if (editor.value.trim()) notes.set(currentLine, editor.value); else notes.delete(currentLine);
      controls();
    };
    const actions = element('div', undefined, 'dialog-actions');
    actions.append(draft, reload, approve);
    controls();
    d.body.replaceChildren(field('计划来源',picker), element('p','版本 ' + plan.version.slice(0,12)),
      field('计划正文（含行号）',preview), field('评语行号',number), field('该行评语',editor), error, actions);
  }
  await load();
}

export function attentionCommands(ctx) {
  return [
    {id:'attention-inbox', label:'查看所有待审批与忙碌对话', group:'工作台', run:() => showAttention(ctx)},
    {id:'attention-plan', label:'审阅计划、逐行评语与批准', group:'当前对话', enabled:() => {
      const {thread,repoId} = ctx.get();
      return !!repoId && thread?.mode === 'plan' && !thread.busy && !thread.native;
    }, run:() => confirmVersionedPlan(ctx)},
  ];
}
