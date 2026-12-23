const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const scopeLabels = {
  personal: '个人与生活',
  preference: '沟通与偏好',
  work: '跨项目工作',
};

const sourceLabels = {
  claude: 'Claude 导入',
  codex: 'Codex 导入',
  curated: '精选整理',
  agent: '对话沉淀',
  manual: '手动添加',
};

let activeModalRefresh = null;

export function notifyMemoryModal() {
  activeModalRefresh?.();
}

function formatDate(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return '';
  }
}

export async function openMemoryHub(ctx, initialTab = 'all') {
  const d = ctx.dialog('全局跨对话记忆 · Memory');
  let tab = initialTab;
  let query = '';
  let data = null;
  let externalItems = null;
  let selectedExternal = new Set();
  let editing = null; // null | { isNew, id, scope, title, summary, content, tags, pinned }
  let busy = false;

  async function refresh(silent = false) {
    if (!d.current()) { activeModalRefresh = null; return; }
    if (!silent && !data) d.body.replaceChildren(el('p', 'empty-info', '正在读取全局记忆…'));
    try {
      data = await ctx.api('memory', { op: 'list', scope: 'all' });
      if (!d.current()) return;
      render();
    } catch (e) {
      if (d.current()) d.body.replaceChildren(el('p', 'dialog-error', e.message));
    }
  }

  async function loadExternal() {
    busy = true;
    render();
    try {
      const res = await ctx.api('memory', { op: 'discoverExternal' });
      externalItems = res.items || [];
    } catch (e) {
      ctx.toast(e.message);
      externalItems = [];
    } finally {
      busy = false;
      if (d.current()) render();
    }
  }

  function renderEditor() {
    const form = el('form', 'connector-form memory-editor');
    form.append(el('h3', '', editing.isNew ? '新建一条全局记忆' : '编辑记忆'));

    const scopeRow = el('label', 'field-label', '分类');
    const scopeSel = el('select', 'field');
    for (const [k, label] of Object.entries(scopeLabels)) {
      const opt = el('option', '', label);
      opt.value = k;
      if (editing.scope === k) opt.selected = true;
      scopeSel.append(opt);
    }
    scopeRow.append(scopeSel);

    const titleRow = el('label', 'field-label', '标题');
    const titleInput = el('input', 'field');
    titleInput.type = 'text';
    titleInput.required = true;
    titleInput.placeholder = '例如：静的个人习惯与情绪边界';
    titleInput.value = editing.title || '';
    titleRow.append(titleInput);

    const sumRow = el('label', 'field-label', '简短摘要（用于新对话自动载入）');
    const sumInput = el('input', 'field');
    sumInput.type = 'text';
    sumInput.placeholder = '1~2 句概括核心要点';
    sumInput.value = editing.summary || '';
    sumRow.append(sumInput);

    const contentRow = el('label', 'field-label', '详细内容');
    const contentInput = el('textarea', 'field');
    contentInput.rows = 6;
    contentInput.required = true;
    contentInput.placeholder = '记录希望跨对话长期记住的背景、偏好或进展…';
    contentInput.value = editing.content || '';
    contentRow.append(contentInput);

    const tagRow = el('label', 'field-label', '标签（用逗号或空格分隔）');
    const tagInput = el('input', 'field');
    tagInput.type = 'text';
    tagInput.placeholder = '如：凛祢、沟通偏好、早稻田';
    tagInput.value = (editing.tags || []).join('、');
    tagRow.append(tagInput);

    const pinRow = el('label', 'remote-opt-row');
    const pinCheck = document.createElement('input');
    pinCheck.type = 'checkbox';
    pinCheck.checked = Boolean(editing.pinned);
    pinRow.append(pinCheck, el('span', '', '常驻新对话自动摘要（核心长期信息建议勾选；其余记忆会保留在索引里按需检索）'));

    const ops = el('div', 'dialog-actions');
    const cancelBtn = el('button', 'secondary', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => { editing = null; render(); });
    const saveBtn = el('button', 'primary', '保存记忆');
    saveBtn.type = 'submit';
    saveBtn.disabled = busy;
    ops.append(cancelBtn, saveBtn);

    form.append(scopeRow, titleRow, sumRow, contentRow, tagRow, pinRow, ops);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      busy = true;
      render();
      try {
        await ctx.api('memory', {
          op: 'save',
          entry: {
            id: editing.isNew ? undefined : editing.id,
            scope: scopeSel.value,
            title: titleInput.value.trim(),
            summary: sumInput.value.trim(),
            content: contentInput.value.trim(),
            tags: tagInput.value,
            pinned: pinCheck.checked,
            source: editing.isNew ? 'manual' : editing.source,
          },
        });
        editing = null;
        ctx.toast('已保存全局记忆');
        await refresh(true);
        await ctx.reload();
      } catch (err) {
        ctx.toast(err.message);
      } finally {
        busy = false;
        if (d.current()) render();
      }
    });
    return form;
  }

  function renderImportTab() {
    const wrap = el('div', 'connector-list');
    const tip = el('div', 'connector-tip');
    tip.append(
      el('span', '', '只读扫描本机 ~/.codex/memories 与 ~/.claude/projects/*/memory，勾选你想要的条目导入，不会改动原文件。'),
      (() => {
        const b = el('button', 'secondary', '重新扫描');
        b.type = 'button';
        b.disabled = busy;
        b.addEventListener('click', () => loadExternal());
        return b;
      })()
    );
    wrap.append(tip);

    if (externalItems === null) {
      wrap.append(el('p', 'empty-info', '正在扫描 Codex / Claude 记忆目录…'));
      return wrap;
    }
    if (!externalItems.length) {
      wrap.append(el('p', 'empty-info', '本机未发现 Codex 或 Claude 记忆文件。'));
      return wrap;
    }

    const bar = el('div', 'remote-inline-ops memory-import-bar');
    const scopeSel = el('select', 'field');
    scopeSel.style.width = 'auto';
    for (const [k, label] of [['auto', '自动识别分类'], ...Object.entries(scopeLabels)]) {
      const opt = el('option', '', label);
      opt.value = k;
      scopeSel.append(opt);
    }
    const importBtn = el('button', 'primary', `导入选中（${selectedExternal.size}）`);
    importBtn.type = 'button';
    importBtn.disabled = busy || !selectedExternal.size;
    importBtn.addEventListener('click', async () => {
      busy = true;
      render();
      try {
        const res = await ctx.api('memory', {
          op: 'importExternal',
          filePaths: [...selectedExternal],
          scope: scopeSel.value === 'auto' ? '' : scopeSel.value,
          pinned: false,
        });
        selectedExternal.clear();
        ctx.toast(`已导入 ${res.importedCount} 条记忆`);
        tab = 'all';
        await refresh(true);
        await ctx.reload();
      } catch (err) {
        ctx.toast(err.message);
      } finally {
        busy = false;
        if (d.current()) render();
      }
    });
    bar.append(scopeSel, importBtn);
    wrap.append(bar);

    const list = el('div', 'connector-list memory-import-list');
    for (const item of externalItems) {
      const card = el('label', 'connector-card memory-import-item');
      const head = el('div', 'connector-card-head');
      const left = el('div', 'connector-card-title');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedExternal.has(item.filePath);
      cb.addEventListener('change', () => {
        if (cb.checked) selectedExternal.add(item.filePath);
        else selectedExternal.delete(item.filePath);
        importBtn.textContent = `导入选中（${selectedExternal.size}）`;
        importBtn.disabled = busy || !selectedExternal.size;
      });
      left.append(
        cb,
        el('strong', '', item.title),
        el('span', 'connector-tag', item.provider === 'codex' ? 'Codex' : 'Claude'),
        el('span', 'connector-tag', item.project)
      );
      head.append(left, el('small', 'connector-meta', formatDate(item.modifiedAt)));
      card.append(head, el('p', 'connector-desc', item.preview || item.name));
      list.append(card);
    }
    wrap.append(list);
    return wrap;
  }

  function render() {
    if (!d.current() || !data) return;
    const frag = document.createDocumentFragment();

    const hero = el('div', 'remote-hero');
    const head = el('div', 'remote-hero-head');
    const info = el('div');
    const counts = data.counts || {};
    info.append(
      el('strong', '', `已存 ${counts.total || 0} 条记忆（常驻摘要 ${counts.pinned || 0} 条）`),
      el('p', 'connector-desc', `保存在本机 ${data.markdownPath || '~/.gemini/memory/MEMORY.md'}，绝不上传 GitHub。开启自动载入后，每次新开对话会自动带上常驻摘要，对话中也能随时主动记下新的重要信息。`)
    );
    const autoBtn = el('button', 'remote-switch' + (data.autoInject ? ' on' : ''));
    autoBtn.type = 'button';
    autoBtn.role = 'switch';
    autoBtn.ariaChecked = String(!!data.autoInject);
    autoBtn.ariaLabel = '新对话自动载入全局记忆';
    autoBtn.disabled = busy;
    autoBtn.addEventListener('click', async () => {
      busy = true;
      render();
      try {
        data = await ctx.api('memory', { op: 'setAutoInject', enabled: !data.autoInject });
        ctx.toast(data.autoInject ? '已开启新对话自动载入记忆' : '已暂停自动载入（仍可手动检索）');
        await ctx.reload();
      } catch (err) {
        ctx.toast(err.message);
      } finally {
        busy = false;
        if (d.current()) render();
      }
    });
    head.append(info, autoBtn);
    hero.append(head);
    frag.append(hero);

    if (editing) {
      frag.append(renderEditor());
      d.body.replaceChildren(frag);
      return;
    }

    const tabs = el('div', 'connector-tabs');
    for (const [id, label] of [
      ['all', `全部 (${counts.total || 0})`],
      ['personal', `个人与生活 (${counts.personal || 0})`],
      ['preference', `沟通与偏好 (${counts.preference || 0})`],
      ['work', `跨项目工作 (${counts.work || 0})`],
      ['import', '从 Codex / Claude 导入'],
    ]) {
      const b = el('button', 'secondary' + (tab === id ? ' active' : ''), label);
      b.type = 'button';
      b.addEventListener('click', () => {
        tab = id;
        if (id === 'import' && externalItems === null) loadExternal();
        else render();
      });
      tabs.append(b);
    }
    frag.append(tabs);

    if (tab === 'import') {
      frag.append(renderImportTab());
      d.body.replaceChildren(frag);
      return;
    }

    const toolbar = el('div', 'remote-inline-ops memory-toolbar');
    const search = el('input', 'field');
    search.type = 'search';
    search.placeholder = '搜索记忆标题、摘要、正文或标签…';
    search.value = query;
    search.style.flex = '1';
    search.addEventListener('input', () => {
      query = search.value;
      renderEntries(entriesHost);
    });
    const addBtn = el('button', 'primary', '+ 新建记忆');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => {
      editing = { isNew: true, scope: tab === 'all' ? 'personal' : tab, title: '', summary: '', content: '', tags: [], pinned: true };
      render();
    });
    toolbar.append(search, addBtn);
    frag.append(toolbar);

    const entriesHost = el('div', 'connector-list');
    renderEntries(entriesHost);
    frag.append(entriesHost);
    d.body.replaceChildren(frag);
  }

  function renderEntries(host) {
    const q = query.trim().toLowerCase();
    const list = (data?.entries || [])
      .filter(e => tab === 'all' || e.scope === tab)
      .filter(e => !q || `${e.title}\n${e.summary}\n${e.content}\n${(e.tags || []).join(' ')}`.toLowerCase().includes(q));

    if (!list.length) {
      host.replaceChildren(el('p', 'empty-info', q ? '没有搜到匹配的记忆。' : '这一类还没有记忆，可以点「+ 新建记忆」或去「从 Codex / Claude 导入」。'));
      return;
    }

    const cards = list.map(entry => {
      const card = el('article', 'connector-card');
      const head = el('div', 'connector-card-head');
      const titleBox = el('div', 'connector-card-title');
      if (entry.pinned) titleBox.append(el('span', 'connector-tag ok', '★ 常驻'));
      titleBox.append(
        el('strong', '', entry.title),
        el('span', 'connector-tag', scopeLabels[entry.scope] || entry.scope),
        el('span', 'connector-tag', sourceLabels[entry.source] || entry.source)
      );
      const ops = el('div', 'connector-card-ops');
      const pinBtn = el('button', 'text-button', entry.pinned ? '取消常驻' : '设常驻');
      const editBtn = el('button', 'text-button', '编辑');
      const delBtn = el('button', 'text-button', '删除');
      pinBtn.type = editBtn.type = delBtn.type = 'button';
      pinBtn.disabled = editBtn.disabled = delBtn.disabled = busy;
      pinBtn.addEventListener('click', async () => {
        busy = true;
        try {
          await ctx.api('memory', { op: 'togglePin', id: entry.id, pinned: !entry.pinned });
          await refresh(true);
          await ctx.reload();
        } catch (err) { ctx.toast(err.message); }
        finally { busy = false; if (d.current()) render(); }
      });
      editBtn.addEventListener('click', () => {
        editing = { isNew: false, ...entry };
        render();
      });
      delBtn.addEventListener('click', async () => {
        if (!confirm(`确定删除记忆「${entry.title}」吗？`)) return;
        busy = true;
        try {
          await ctx.api('memory', { op: 'delete', id: entry.id });
          ctx.toast('已删除记忆');
          await refresh(true);
          await ctx.reload();
        } catch (err) { ctx.toast(err.message); }
        finally { busy = false; if (d.current()) render(); }
      });
      ops.append(pinBtn, editBtn, delBtn);
      head.append(titleBox, ops);

      card.append(head);
      if (entry.summary) card.append(el('p', 'connector-desc', entry.summary));
      if (entry.content && entry.content !== entry.summary) {
        const det = el('details', 'connector-tools');
        det.append(el('summary', '', '查看完整内容'));
        det.append(el('div', 'memory-full-content', entry.content));
        card.append(det);
      }
      const metaParts = [
        `更新 ${formatDate(entry.updatedAt)}`,
        entry.tags?.length ? `标签：${entry.tags.join('、')}` : '',
      ].filter(Boolean);
      card.append(el('small', 'connector-meta', metaParts.join(' · ')));
      return card;
    });
    host.replaceChildren(...cards);
  }

  activeModalRefresh = () => refresh(true);
  await refresh(false);
}

export function memoryCommands(ctx) {
  return [
    {
      id: 'memory-hub',
      label: '全局记忆（个人与跨项目工作记忆 / 导入）',
      group: '工作台',
      run: () => openMemoryHub(ctx, 'all'),
    },
  ];
}
