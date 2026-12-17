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

export async function openCustomizationsHub(ctx, initialTab = 'rules') {
  const d = ctx.dialog('记忆规则 · 技能 · 权限 · 模板');
  let activeTab = initialTab;
  let data = null;
  let editingRule = null;

  const tabs = [
    ['rules', '记忆与规则'],
    ['skills', 'Skills 技能'],
    ['permissions', '权限规则'],
    ['snippets', '提示词模板'],
  ];

  async function refresh() {
    if (!d.current()) return;
    d.body.replaceChildren(el('p', 'empty-info', '正在读取规则、技能与权限配置…'));
    try {
      data = await ctx.api('customizations', { op: 'overview', repoId: ctx.get().repoId });
      if (d.current()) render();
    } catch (e) {
      if (d.current()) d.body.replaceChildren(el('p', 'dialog-error', e.message), btn('重试', 'secondary', refresh));
    }
  }

  function renderRules(container) {
    if (editingRule) {
      const form = el('form', 'connector-form');
      form.append(el('h3', '', `${editingRule.scope} · ${editingRule.label}`), el('p', 'connector-meta mono', editingRule.file));
      const area = el('textarea', 'field mono');
      area.rows = 14;
      area.value = editingRule.content || '';
      area.placeholder = '在这里写下希望 AI 长期遵守的规则、项目约定或记忆…';
      const saveBtn = el('button', 'primary', '保存规则文件');
      const acts = el('div', 'dialog-actions');
      acts.append(btn('返回列表', 'secondary', () => { editingRule = null; render(); }), saveBtn);
      form.append(area, acts);
      form.onsubmit = async e => {
        e.preventDefault();
        saveBtn.disabled = true;
        try {
          await ctx.api('customizations', { op: 'saveRule', repoId: ctx.get().repoId, ruleId: editingRule.id, content: area.value });
          ctx.toast('已保存 ' + editingRule.label);
          editingRule = null;
          await refresh();
        } catch (err) { ctx.toast(err.message); }
        finally { saveBtn.disabled = false; }
      };
      container.append(form);
      area.focus();
      return;
    }

    container.append(el('p', 'empty-info', '类似 Claude Code 的 CLAUDE.md / /memory：直接在这里查看和编辑全局或项目规则文件，保存后新轮对话即可生效。'));
    const list = el('div', 'connector-list');
    for (const r of data.rules) {
      const card = el('article', 'connector-card');
      const head = el('div', 'connector-card-head');
      const title = el('div', 'connector-card-title');
      title.append(el('strong', '', r.label), el('span', 'connector-tag', r.scope), el('span', 'connector-tag ' + (r.exists ? 'ok' : ''), r.exists ? `${r.size} 字节` : '尚未创建'));
      const openBtn = btn(r.exists ? '编辑' : '新建', r.exists ? 'secondary' : 'primary', async e => {
        e.currentTarget.disabled = true;
        try {
          editingRule = await ctx.api('customizations', { op: 'readRule', repoId: ctx.get().repoId, ruleId: r.id });
          render();
        } catch (err) { ctx.toast(err.message); }
        finally { e.currentTarget.disabled = false; }
      });
      head.append(title, openBtn);
      card.append(head, el('p', 'connector-meta mono', r.file));
      list.append(card);
    }
    container.append(list);

    if (data.hooks?.length) {
      container.append(el('h3', 'command-group', '已配置的事件钩子（Hooks）'));
      for (const h of data.hooks) {
        const det = el('details', 'connector-card');
        det.append(el('summary', '', `${h.scope} · ${h.file}`), el('pre', 'shell-out', JSON.stringify(h.data, null, 2)));
        container.append(det);
      }
    }
  }

  function renderSkills(container) {
    container.append(el('p', 'empty-info', '这里列出本机全局与当前项目发现的所有自定义 Skills（~/.agents/skills 与 .agents/skills）。'));
    if (!data.skills.length) {
      container.append(el('p', 'empty-info', '尚未发现自定义 Skills。'));
      return;
    }
    const list = el('div', 'connector-list');
    for (const s of data.skills) {
      const card = el('details', 'connector-card');
      const sum = el('summary', 'connector-card-head');
      const title = el('div', 'connector-card-title');
      title.append(el('strong', '', s.name), el('span', 'connector-tag', s.scope));
      sum.append(title);
      card.append(sum);
      if (s.description) card.append(el('p', 'connector-desc', s.description));
      card.append(el('p', 'connector-meta mono', s.file), el('pre', 'shell-out', s.preview));
      list.append(card);
    }
    container.append(list);
  }

  function renderPermissions(container) {
    const p = data.permissions;
    const form = el('form', 'connector-form');
    form.append(el('p', 'empty-info', '直接读写 agy 原生配置文件 ' + p.settingsPath + '。每行一条规则。'));
    const globalLabel = el('label', 'command-field');
    const globalCheck = el('input');
    globalCheck.type = 'checkbox';
    globalCheck.checked = p.allowNonWorkspaceAccess;
    globalLabel.append(globalCheck, document.createTextNode(' 允许 AI 阅读与访问工作区之外的本机文件（allowNonWorkspaceAccess）'));

    const mkArea = (label, values, placeholder) => {
      const l = el('label', 'command-field', label);
      const a = el('textarea', 'field mono');
      a.rows = 3; a.value = (values || []).join('\n'); a.placeholder = placeholder;
      l.append(a);
      return { l, a };
    };
    const allow = mkArea('总是允许（Allow 规则）', p.allow, '例如 Bash(git status) 或 Read(*)');
    const ask = mkArea('每次询问（Ask 规则）', p.ask, '例如 Bash(git push*)');
    const deny = mkArea('禁止执行（Deny 规则）', p.deny, '例如 Bash(rm -rf *)');

    const saveBtn = el('button', 'primary', '保存权限配置');
    const acts = el('div', 'dialog-actions'); acts.append(saveBtn);
    form.append(globalLabel, allow.l, ask.l, deny.l, acts);
    form.onsubmit = async e => {
      e.preventDefault();
      saveBtn.disabled = true;
      const lines = v => v.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      try {
        await ctx.api('customizations', {
          op: 'savePermissions',
          allowNonWorkspaceAccess: globalCheck.checked,
          allow: lines(allow.a.value),
          ask: lines(ask.a.value),
          deny: lines(deny.a.value),
        });
        ctx.toast('已保存 agy 权限配置');
        await refresh();
      } catch (err) { ctx.toast(err.message); }
      finally { saveBtn.disabled = false; }
    };
    container.append(form);
  }

  function renderSnippets(container) {
    const form = el('form', 'connector-form');
    form.append(el('h3', '', '新建常用提示词模板'));
    const titleIn = el('input', 'field'); titleIn.placeholder = '模板名称（如：发版前检查）'; titleIn.required = true;
    const textIn = el('textarea', 'field'); textIn.rows = 3; textIn.placeholder = '输入常用的提示词内容…'; textIn.required = true;
    const addBtn = el('button', 'primary', '保存为模板');
    const acts = el('div', 'dialog-actions'); acts.append(addBtn);
    form.append(titleIn, textIn, acts);
    form.onsubmit = async e => {
      e.preventDefault();
      addBtn.disabled = true;
      try {
        await ctx.api('customizations', { op: 'saveSnippet', title: titleIn.value.trim(), text: textIn.value.trim() });
        ctx.toast('已保存提示词模板');
        await refresh();
      } catch (err) { ctx.toast(err.message); }
      finally { addBtn.disabled = false; }
    };

    const list = el('div', 'connector-list');
    for (const s of data.snippets) {
      const card = el('article', 'connector-card');
      const head = el('div', 'connector-card-head');
      const title = el('div', 'connector-card-title');
      title.append(el('strong', '', s.title));
      if (s.builtin) title.append(el('span', 'connector-tag', '内置'));
      const ops = el('div', 'connector-card-ops');
      ops.append(btn('插入输入框', 'primary', () => {
        d.close();
        ctx.insert(s.text);
      }));
      if (!s.builtin) {
        ops.append(btn('删除', 'text-button del', async () => {
          await ctx.api('customizations', { op: 'deleteSnippet', id: s.id });
          ctx.toast('已删除模板');
          await refresh();
        }));
      }
      head.append(title, ops);
      card.append(head, el('p', 'connector-desc', s.text));
      list.append(card);
    }
    container.append(list, form);
  }

  function render() {
    if (!d.current() || !data) return;
    const tabBar = el('div', 'connector-tabs');
    for (const [id, label] of tabs) {
      tabBar.append(btn(label, 'secondary' + (activeTab === id ? ' active' : ''), () => {
        editingRule = null;
        activeTab = id;
        render();
      }));
    }
    const content = el('div', 'connector-panel');
    if (activeTab === 'rules') renderRules(content);
    else if (activeTab === 'skills') renderSkills(content);
    else if (activeTab === 'permissions') renderPermissions(content);
    else renderSnippets(content);
    d.body.replaceChildren(tabBar, content);
  }

  await refresh();
}

export function customizationCommands(ctx) {
  return [
    { id: 'custom.rules', label: '记忆与规则编辑器（AGENTS.md / GEMINI.md）', group: '工作台', run: () => openCustomizationsHub(ctx, 'rules') },
    { id: 'custom.skills', label: '查看自定义 Skills 与 Hooks', group: '工作台', run: () => openCustomizationsHub(ctx, 'skills') },
    { id: 'custom.permissions', label: '管理 agy 权限规则（Allow / Ask / Deny）', group: '工作台', run: () => openCustomizationsHub(ctx, 'permissions') },
    { id: 'custom.snippets', label: '提示词模板库', group: '工作台', run: () => openCustomizationsHub(ctx, 'snippets') },
  ];
}
