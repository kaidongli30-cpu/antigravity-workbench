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
  'claude-live': 'Claude 实时直连',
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

export async function openMemoryHub(ctx, initialTab = '') {
  const d = ctx.dialog('记忆中心 · 全局与项目记忆');
  const activeRepoId = () => ctx.get().repoId || null;
  let tab = initialTab || (activeRepoId() ? 'project' : 'all');
  let query = '';
  let data = null;
  let externalItems = null;
  let selectedExternal = new Set();
  let editing = null; // null | { isNew, layer, id, scope, title, summary, content, tags, pinned, source }
  let busy = false;

  async function refresh(silent = false) {
    if (!d.current()) { activeModalRefresh = null; return; }
    if (!silent && !data) d.body.replaceChildren(el('p', 'empty-info', '正在读取记忆…'));
    try {
      const repoId = activeRepoId();
      data = await ctx.api('memory', { op: 'list', scope: 'all', ...(repoId ? { repoId } : {}) });
      if (!d.current()) return;
      if (tab === 'project' && !data.project) tab = 'all';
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
    const isProject = editing.layer === 'project';
    const form = el('form', 'connector-form memory-editor');
    form.append(el('h3', '', editing.isNew
      ? (isProject ? `新建当前项目记忆（${data?.project?.projectName || '工作区'}）` : '新建一条全局记忆')
      : (isProject ? '编辑项目记忆' : '编辑全局记忆')));

    const scopeRow = el('label', 'field-label', '分类');
    const scopeSel = el('select', 'field');
    for (const [k, label] of Object.entries(scopeLabels)) {
      const opt = el('option', '', isProject && k === 'work' ? '本项目工作' : label);
      opt.value = k;
      if (editing.scope === k) opt.selected = true;
      scopeSel.append(opt);
    }
    scopeRow.append(scopeSel);

    const titleRow = el('label', 'field-label', '标题');
    const titleInput = el('input', 'field');
    titleInput.type = 'text';
    titleInput.required = true;
    titleInput.placeholder = isProject ? '例如：本项目的测试红线或关键架构' : '例如：静的个人习惯与情绪边界';
    titleInput.value = editing.title || '';
    titleRow.append(titleInput);

    const sumRow = el('label', 'field-label', '简短摘要（用于新对话自动载入）');
    const sumInput = el('input', 'field');
    sumInput.type = 'text';
    sumInput.placeholder = '1-2 句概括核心要点';
    sumInput.value = editing.summary || '';
    sumRow.append(sumInput);

    const contentRow = el('label', 'field-label', '详细内容');
    const contentInput = el('textarea', 'field');
    contentInput.rows = 6;
    contentInput.required = true;
    contentInput.placeholder = isProject ? '记录仅在这个工作区生效的经验、约束或进度…' : '记录希望跨对话长期记住的背景、偏好或进展…';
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
    pinRow.append(pinCheck, el('span', '', isProject
      ? '常驻本项目新对话摘要（否则只放进本项目索引按需检索）'
      : '常驻新对话自动摘要（核心长期信息建议勾选；其余记忆会保留在索引里按需检索）'));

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
        const repoId = activeRepoId();
        await ctx.api('memory', {
          op: 'save',
          layer: editing.layer,
          ...(repoId ? { repoId } : {}),
          entry: {
            id: editing.isNew ? undefined : editing.id,
            layer: editing.layer,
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
        ctx.toast(isProject ? '已保存当前项目记忆' : '已保存全局记忆');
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
      el('span', '', '只读扫描本机 ~/.codex/memories 与 ~/.claude/projects/*/memory。打开对应项目时 Claude 项目记忆已自动直连，这里也可手动把任意文件导入到全局或当前项目记忆。'),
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
    const layerSel = el('select', 'field');
    layerSel.style.width = 'auto';
    layerSel.append(Object.assign(el('option', '', '导入到：全局记忆'), { value: 'global' }));
    if (data?.project) {
      layerSel.append(Object.assign(el('option', '', `导入到：当前项目（${data.project.projectName}）`), { value: 'project' }));
    }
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
        const repoId = activeRepoId();
        const res = await ctx.api('memory', {
          op: 'importExternal',
          layer: layerSel.value,
          ...(repoId ? { repoId } : {}),
          filePaths: [...selectedExternal],
          scope: scopeSel.value === 'auto' ? '' : scopeSel.value,
          pinned: false,
        });
        selectedExternal.clear();
        ctx.toast(`已导入 ${res.importedCount} 条记忆`);
        tab = layerSel.value === 'project' ? 'project' : 'all';
        await refresh(true);
        await ctx.reload();
      } catch (err) {
        ctx.toast(err.message);
      } finally {
        busy = false;
        if (d.current()) render();
      }
    });
    bar.append(layerSel, scopeSel, importBtn);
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
    const projTotal = data.project ? (data.project.localCount + data.project.claudeCount) : 0;
    info.append(
      el('strong', '', data.project
        ? `全局 ${counts.total || 0} 条 · 当前项目「${data.project.projectName}」${projTotal} 条`
        : `已存全局记忆 ${counts.total || 0} 条（常驻摘要 ${counts.pinned || 0} 条）`),
      el('p', 'connector-desc', '普通聊天只载入全局记忆；打开项目时会自动带上「全局记忆 + 当前工作区项目记忆（含直连的 Claude Code 项目记忆）」，互不串台、绝不上传 GitHub。')
    );
    const autoBtn = el('button', 'remote-switch' + (data.autoInject ? ' on' : ''));
    autoBtn.type = 'button';
    autoBtn.role = 'switch';
    autoBtn.ariaChecked = String(!!data.autoInject);
    autoBtn.ariaLabel = '新对话自动载入记忆';
    autoBtn.disabled = busy;
    autoBtn.addEventListener('click', async () => {
      busy = true;
      render();
      try {
        const repoId = activeRepoId();
        data = await ctx.api('memory', { op: 'setAutoInject', enabled: !data.autoInject, ...(repoId ? { repoId } : {}) });
        ctx.toast(data.autoInject ? '已开启新对话自动载入记忆' : '已暂停自动载入（仍可手动检索）');
        await refresh(true);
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

    const tabDefs = [];
    if (data.project) {
      tabDefs.push(['project', `当前项目 (${projTotal})`]);
    }
    tabDefs.push(
      ['all', `全局全部 (${counts.total || 0})`],
      ['personal', `个人 (${counts.personal || 0})`],
      ['preference', `偏好 (${counts.preference || 0})`],
      ['work', `跨项目 (${counts.work || 0})`],
      ['import', '从 Codex / Claude 导入']
    );

    const tabs = el('div', 'connector-tabs');
    for (const [id, label] of tabDefs) {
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

    if (tab === 'project' && data.project) {
      const linkTip = el('div', 'connector-tip');
      if (data.project.claudeLinked) {
        linkTip.append(el('span', '', `已自动直连 Claude Code 本项目记忆（${data.project.claudeCount} 份专题 · ${data.project.claudeLinked.memDir}），只读实时同步，不会改动原文件。`));
      } else {
        linkTip.append(el('span', '', `当前工作区「${data.project.projectName}」在 Claude Code 中暂无对应 memory 目录，你可以直接新建专属项目记忆（存于 ~/.gemini/memory/projects/，不污染代码仓）。`));
      }
      frag.append(linkTip);
    }

    const toolbar = el('div', 'remote-inline-ops memory-toolbar');
    const search = el('input', 'field');
    search.type = 'search';
    search.placeholder = tab === 'project' ? '搜索当前项目记忆（含直连 Claude 专题）…' : '搜索全局记忆标题、摘要、正文或标签…';
    search.value = query;
    search.style.flex = '1';
    search.addEventListener('input', () => {
      query = search.value;
      renderEntries(entriesHost);
    });
    const addBtn = el('button', 'primary', tab === 'project' ? '+ 新建本项目记忆' : '+ 新建全局记忆');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => {
      const isProject = tab === 'project';
      editing = {
        isNew: true,
        layer: isProject ? 'project' : 'global',
        scope: isProject ? 'work' : (tab === 'all' ? 'personal' : tab),
        title: '',
        summary: '',
        content: '',
        tags: [],
        pinned: true,
      };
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
    const isProject = tab === 'project';
    const rawList = isProject ? (data?.project?.entries || []) : (data?.entries || []);
    const list = rawList
      .filter(e => isProject || tab === 'all' || e.scope === tab)
      .filter(e => !q || `${e.title}\n${e.summary}\n${e.content}\n${(e.tags || []).join(' ')}`.toLowerCase().includes(q));

    if (!list.length) {
      host.replaceChildren(el('p', 'empty-info', q
        ? '没有搜到匹配的记忆。'
        : isProject
          ? '这个工作区还没有项目记忆，点「+ 新建本项目记忆」即可添加（或聊天时让我自动记下来）。'
          : '这一类还没有记忆，可以点「+ 新建全局记忆」或去「从 Codex / Claude 导入」。'));
      return;
    }

    const cards = list.map(entry => {
      const card = el('article', 'connector-card');
      const head = el('div', 'connector-card-head');
      const titleBox = el('div', 'connector-card-title');
      if (entry.pinned) titleBox.append(el('span', 'connector-tag ok', '★ 常驻'));
      if (entry.readOnly) titleBox.append(el('span', 'connector-tag ok', 'Claude 直连'));
      titleBox.append(
        el('strong', '', entry.title),
        el('span', 'connector-tag', isProject && entry.scope === 'work' ? '本项目' : (scopeLabels[entry.scope] || entry.scope)),
        !entry.readOnly ? el('span', 'connector-tag', sourceLabels[entry.source] || entry.source) : ''
      );
      const ops = el('div', 'connector-card-ops');
      if (entry.readOnly) {
        const copyBtn = el('button', 'text-button', '复制为可编辑');
        copyBtn.type = 'button';
        copyBtn.disabled = busy;
        copyBtn.addEventListener('click', () => {
          editing = {
            isNew: true,
            layer: 'project',
            scope: entry.scope || 'work',
            title: entry.title,
            summary: entry.summary,
            content: entry.content,
            tags: ['Claude导入'],
            pinned: true,
            source: 'claude',
          };
          render();
        });
        ops.append(copyBtn);
      } else {
        const pinBtn = el('button', 'text-button', entry.pinned ? '取消常驻' : '设常驻');
        const editBtn = el('button', 'text-button', '编辑');
        const delBtn = el('button', 'text-button', '删除');
        pinBtn.type = editBtn.type = delBtn.type = 'button';
        pinBtn.disabled = editBtn.disabled = delBtn.disabled = busy;
        pinBtn.addEventListener('click', async () => {
          busy = true;
          try {
            const repoId = activeRepoId();
            await ctx.api('memory', { op: 'togglePin', layer: entry.layer, ...(repoId ? { repoId } : {}), id: entry.id, pinned: !entry.pinned });
            await refresh(true);
            await ctx.reload();
          } catch (err) { ctx.toast(err.message); }
          finally { busy = false; if (d.current()) render(); }
        });
        editBtn.addEventListener('click', () => {
          editing = { isNew: false, layer: entry.layer, ...entry };
          render();
        });
        delBtn.addEventListener('click', async () => {
          if (!confirm(`确定删除记忆「${entry.title}」吗？`)) return;
          busy = true;
          try {
            const repoId = activeRepoId();
            await ctx.api('memory', { op: 'delete', layer: entry.layer, ...(repoId ? { repoId } : {}), id: entry.id });
            ctx.toast('已删除记忆');
            await refresh(true);
            await ctx.reload();
          } catch (err) { ctx.toast(err.message); }
          finally { busy = false; if (d.current()) render(); }
        });
        ops.append(pinBtn, editBtn, delBtn);
      }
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
        entry.fileName ? `文件：${entry.fileName}` : '',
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
      label: '记忆中心（全局记忆 + 当前工作区项目记忆）',
      group: '工作台',
      run: () => openMemoryHub(ctx),
    },
  ];
}
