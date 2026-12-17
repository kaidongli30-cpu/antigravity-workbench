function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function btn(label, cls, fn) {
  const node = el('button', cls, label);
  node.type = 'button';
  node.addEventListener('click', fn);
  return node;
}

export function shortModelTag(modelId, models = []) {
  if (!modelId) return '';
  const found = models.find(m => m.id === modelId);
  const raw = found ? found.family : modelId;
  return raw
    .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '')
    .replace(/^Claude\s+/i, '')
    .replace(/\s*\(.*?\)\s*/g, '')
    .trim()
    .slice(0, 18);
}

export function openSpawnChildDialog(ctx, explicitParentId = null) {
  const state = ctx.get().state;
  const parentId = explicitParentId || ctx.get().threadId;
  if (!parentId) {
    ctx.toast('请先进入一条对话，再在其下创建嵌套子会话');
    return;
  }
  const parent = state.threads.find(t => t.id === parentId);
  const d = ctx.dialog('新建嵌套子会话');
  const form = el('form', 'connector-form');
  form.append(el('p', 'empty-info', `父对话：「${parent?.title || parentId}」。子会话会挂在侧栏父对话下方，你可以随时点进去看进度、插话，完成后默认自动把结果汇报给父对话。`));

  const titleIn = el('input', 'field');
  titleIn.placeholder = '子会话标题（可选，如：Hydrogen 执行测试）';
  const roleIn = el('input', 'field');
  roleIn.placeholder = '角色标签（可选，如：执行员 / 调研员 / 审查员）';

  const modelSel = el('select', 'field');
  const available = (state.models || []).filter(m => m.available);
  // Default to a fast Hydrogen variant if available, else parent's model
  const hydrogenDefault = available.find(m => /hydrogen/i.test(m.id) && m.effort === 'medium')
    || available.find(m => /hydrogen/i.test(m.id))
    || available.find(m => m.id === parent?.model)
    || available[0];
  for (const m of available) {
    modelSel.append(new Option(m.name, m.id));
  }
  if (hydrogenDefault) modelSel.value = hydrogenDefault.id;

  const promptIn = el('textarea', 'field');
  promptIn.rows = 4;
  promptIn.placeholder = '要派发给这个子会话的任务内容（留空则仅创建空子会话）…';

  const notifyLabel = el('label', 'command-field');
  const notifyCheck = el('input');
  notifyCheck.type = 'checkbox';
  notifyCheck.checked = true;
  notifyLabel.append(notifyCheck, document.createTextNode(' 完成后自动把结果汇报给父对话'));

  const jumpLabel = el('label', 'command-field');
  const jumpCheck = el('input');
  jumpCheck.type = 'checkbox';
  jumpCheck.checked = false;
  jumpLabel.append(jumpCheck, document.createTextNode(' 创建后立刻切换到子会话观看'));

  const field = (label, node) => { const l = el('label', 'command-field', label); l.append(node); return l; };
  const submit = el('button', 'primary', '派发子会话');
  const acts = el('div', 'dialog-actions');
  acts.append(btn('取消', 'secondary', () => d.close()), submit);

  form.append(
    field('执行模型', modelSel),
    field('标题（可选）', titleIn),
    field('角色标签（可选）', roleIn),
    field('任务指令', promptIn),
    notifyLabel,
    jumpLabel,
    acts
  );
  d.body.append(form);

  form.onsubmit = async e => {
    e.preventDefault();
    submit.disabled = true;
    try {
      const res = await ctx.api('mesh', {
        op: 'spawnChild',
        threadId: parentId,
        payload: {
          parentThreadId: parentId,
          title: titleIn.value.trim(),
          role: roleIn.value.trim(),
          model: modelSel.value,
          prompt: promptIn.value.trim(),
          notifyParent: notifyCheck.checked,
        },
      });
      d.close();
      await ctx.reload();
      if (jumpCheck.checked || !promptIn.value.trim()) {
        ctx.select(res.repoId, res.threadId);
      }
      ctx.toast(`已创建子会话「${res.title}」（${res.modelName}）`);
    } catch (err) {
      ctx.toast(err.message);
    } finally {
      submit.disabled = false;
    }
  };
  promptIn.focus();
}

export function openCrossSendDialog(ctx, explicitSenderId = null) {
  const state = ctx.get().state;
  const senderId = explicitSenderId || ctx.get().threadId || null;
  const targets = (state.threads || []).filter(t => !t.archived && t.id !== senderId);
  const d = ctx.dialog('跨对话发送消息');
  if (!targets.length) {
    d.body.append(el('p', 'empty-info', '目前没有其他可接收消息的活跃对话。'));
    return;
  }
  const form = el('form', 'connector-form');
  form.append(el('p', 'empty-info', '向任意另一条对话（父对话、子会话或独立顶层对话）发消息；对方正在干活时会以温柔引导方式送达。'));

  const targetSel = el('select', 'field');
  for (const t of targets) {
    const repoName = state.repos.find(r => r.id === t.repoId)?.name || '普通聊天';
    const tag = t.busy ? ' [运行中]' : '';
    targetSel.append(new Option(`${repoName} / ${t.title}${tag}`, t.id));
  }

  const deliverySel = el('select', 'field');
  deliverySel.append(
    new Option('温柔引导（对方忙碌时直接送入当前回合）', 'steer'),
    new Option('排队等待（等对方本轮结束后再送达）', 'queue')
  );

  const msgIn = el('textarea', 'field');
  msgIn.rows = 4;
  msgIn.required = true;
  msgIn.placeholder = '输入要发给目标对话的消息或跟进说明…';

  const field = (label, node) => { const l = el('label', 'command-field', label); l.append(node); return l; };
  const submit = el('button', 'primary', '发送跨对话消息');
  const acts = el('div', 'dialog-actions');
  acts.append(btn('取消', 'secondary', () => d.close()), submit);

  form.append(field('目标对话', targetSel), field('投递方式', deliverySel), field('消息内容', msgIn), acts);
  d.body.append(form);

  form.onsubmit = async e => {
    e.preventDefault();
    submit.disabled = true;
    try {
      const res = await ctx.api('mesh', {
        op: 'sendMessage',
        threadId: senderId,
        payload: {
          targetThreadId: targetSel.value,
          message: msgIn.value.trim(),
          delivery: deliverySel.value,
        },
      });
      d.close();
      await ctx.reload();
      ctx.toast(`已发送给「${res.targetTitle}」`);
    } catch (err) {
      ctx.toast(err.message);
    } finally {
      submit.disabled = false;
    }
  };
  msgIn.focus();
}

export function meshCommands(ctx) {
  return [
    {
      id: 'mesh.spawnChild',
      label: '新建嵌套子会话（可指定 Hydrogen 等模型）',
      group: '当前对话',
      description: '在当前对话下派生一个可指定模型的子会话，支持双向发消息和自动汇报',
      enabled: () => Boolean(ctx.get().threadId),
      run: () => openSpawnChildDialog(ctx),
    },
    {
      id: 'mesh.sendOther',
      label: '发消息给另一条对话（跨对话协作）',
      group: '对话',
      description: '向父对话、子会话或任意其他独立对话发送引导或排队消息',
      enabled: () => (ctx.get().state?.threads || []).filter(t => !t.archived).length > 1,
      run: () => openCrossSendDialog(ctx),
    },
  ];
}
