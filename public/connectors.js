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

function parseLinesToMap(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    const colon = line.indexOf(':');
    const sep = eq > 0 && (colon < 0 || eq < colon) ? eq : colon;
    if (sep > 0) {
      const k = line.slice(0, sep).trim();
      const v = line.slice(sep + 1).trim();
      if (k) out[k] = v;
    }
  }
  return out;
}

function mapToLines(obj) {
  return Object.entries(obj || {}).map(([k, v]) => `${k}=${v}`).join('\n');
}

export async function openConnectorHub(ctx, initialTab = 'market') {
  const d = ctx.dialog('连接器中心 · MCP 服务');
  let activeTab = initialTab;
  let category = '全部';
  let query = '';
  let editingServer = null;
  let data = null;

  const tabs = [
    ['installed', '已安装'],
    ['market', '推荐市场'],
    ['import', '从本机导入'],
    ['custom', '自定义 / JSON'],
  ];

  async function refresh() {
    if (!d.current()) return;
    d.body.replaceChildren(el('p', 'empty-info', '正在读取连接器配置与本机工具…'));
    try {
      data = await ctx.api('connectors', { op: 'list' });
      if (d.current()) render();
    } catch (e) {
      if (d.current()) d.body.replaceChildren(el('p', 'dialog-error', e.message), btn('重试', 'secondary', refresh));
    }
  }

  async function afterMutation(message) {
    ctx.toast(message);
    await ctx.reload();
    await refresh();
  }

  function renderPresetForm(preset) {
    const wrap = el('form', 'connector-form');
    wrap.append(el('h3', '', '安装 · ' + preset.name), el('p', 'empty-info', preset.description));
    const nameField = el('input', 'field');
    nameField.value = preset.id;
    nameField.required = true;
    const nameLabel = el('label', 'command-field', '连接器名称');
    nameLabel.append(nameField);
    wrap.append(nameLabel);

    const inputs = new Map();
    for (const f of preset.fields) {
      const label = el('label', 'command-field', f.label);
      const input = f.multiline ? el('textarea', 'field') : el('input', 'field');
      if (f.multiline) input.rows = 3;
      else input.type = f.secret ? 'password' : 'text';
      input.placeholder = f.placeholder || '';
      if (f.required) input.required = true;
      inputs.set(f.key, input);
      label.append(input);
      wrap.append(label);
    }

    const actions = el('div', 'dialog-actions');
    const submit = el('button', 'primary', '确认安装');
    actions.append(btn('返回列表', 'secondary', () => render()), submit);
    wrap.append(actions);

    wrap.onsubmit = async e => {
      e.preventDefault();
      submit.disabled = true;
      try {
        const values = Object.fromEntries([...inputs].map(([k, node]) => [k, node.value]));
        await ctx.api('connectors', { op: 'installPreset', presetId: preset.id, name: nameField.value.trim(), values });
        activeTab = 'installed';
        await afterMutation('已安装连接器「' + nameField.value.trim() + '」，新对话或重连后立即生效');
      } catch (err) {
        ctx.toast(err.message);
      } finally {
        submit.disabled = false;
      }
    };
    return wrap;
  }

  function renderInstalled(container) {
    const stateMcp = ctx.get().state?.mcp || [];
    const { threadId, thread } = ctx.get();
    if (threadId && !thread?.busy && !thread?.native) {
      const bar = el('div', 'connector-tip');
      bar.append(
        el('span', '', '新增或启停连接器后，点右侧按钮即可让当前对话立刻加载最新工具：'),
        btn('重连当前对话', 'secondary', async () => {
          try {
            await ctx.api('reconnect', { id: threadId });
            ctx.toast('当前对话已重新连接，最新连接器工具已加载');
            await ctx.reload();
          } catch (e) { ctx.toast(e.message); }
        })
      );
      container.append(bar);
    }
    if (!data.installed.length) {
      container.append(el('p', 'empty-info', '还没有配置连接器。去「推荐市场」一键安装，或去「从本机导入」同步 Claude Code / Codex 里已有的工具吧。'));
      return;
    }
    const list = el('div', 'connector-list');
    for (const s of data.installed) {
      const live = stateMcp.find(m => m.name === s.name);
      const card = el('article', 'connector-card');
      const head = el('div', 'connector-card-head');
      const title = el('div', 'connector-card-title');
      title.append(el('strong', '', s.name), el('span', 'connector-tag', s.transport.toUpperCase()), el('span', 'connector-tag ' + (s.enabled ? 'ok' : 'off'), s.enabled ? '已启用' : '已停用'));
      const ops = el('div', 'connector-card-ops');
      if (s.enabled) {
        ops.append(btn('检测与工具', 'text-button', async e => {
          const b = e.currentTarget; b.disabled = true; b.textContent = '检测中…';
          try {
            const res = await ctx.api('checkMcp', { name: s.name });
            ctx.toast(s.name + '：' + res.status);
            await ctx.reload();
            render();
          } catch (err) { ctx.toast(err.message); }
          finally { b.disabled = false; b.textContent = '检测与工具'; }
        }));
      }
      ops.append(
        btn(s.enabled ? '停用' : '启用', 'text-button', async () => {
          try {
            await ctx.api('connectors', { op: 'toggle', name: s.name, enabled: !s.enabled });
            await afterMutation((s.enabled ? '已停用 ' : '已启用 ') + s.name);
          } catch (err) { ctx.toast(err.message); }
        }),
        btn('编辑', 'text-button', () => { editingServer = s; activeTab = 'custom'; render(); }),
        btn('删除', 'text-button del', async () => {
          if (!window.confirm('确认从 agy 配置中移除连接器「' + s.name + '」？')) return;
          try {
            await ctx.api('connectors', { op: 'remove', name: s.name });
            await afterMutation('已移除连接器 ' + s.name);
          } catch (err) { ctx.toast(err.message); }
        })
      );
      head.append(title, ops);
      card.append(head);
      const target = s.transport === 'http' ? s.url : [s.command, ...s.args].join(' ');
      const meta = el('p', 'connector-meta mono', target);
      meta.title = target;
      card.append(meta);
      if (live?.check) card.append(el('p', 'connector-status', live.check));
      if (live?.tools?.length) {
        const det = el('details', 'connector-tools');
        det.append(el('summary', '', '查看工具清单（' + live.tools.length + ' 个）'));
        const ul = el('ul');
        for (const t of live.tools) {
          const li = el('li');
          li.append(el('code', '', t.name));
          if (t.description) li.append(el('span', '', ' — ' + t.description));
          ul.append(li);
        }
        det.append(ul);
        card.append(det);
      }
      list.append(card);
    }
    container.append(list);
  }

  function renderMarket(container) {
    const categories = ['全部', ...new Set(data.catalog.map(c => c.category))];
    const controls = el('div', 'connector-filters');
    const search = el('input', 'field');
    search.type = 'search';
    search.placeholder = '搜索连接器（如 Playwright、文档、记忆、Notion、数据库…）';
    search.value = query;
    search.oninput = () => { query = search.value; drawGrid(); };
    const chips = el('div', 'connector-cats');
    for (const cat of categories) {
      const b = btn(cat, 'secondary' + (cat === category ? ' active' : ''), () => { category = cat; render(); });
      chips.append(b);
    }
    controls.append(search, chips);
    const grid = el('div', 'connector-grid');
    container.append(controls, grid);

    function drawGrid() {
      const q = query.trim().toLowerCase();
      const items = data.catalog.filter(item =>
        (category === '全部' || item.category === category) &&
        (!q || (item.id + ' ' + item.name + ' ' + item.description + ' ' + item.category).toLowerCase().includes(q))
      );
      grid.replaceChildren(...items.map(item => {
        const card = el('article', 'connector-card');
        const head = el('div', 'connector-card-head');
        const title = el('div', 'connector-card-title');
        title.append(el('strong', '', item.name), el('span', 'connector-tag', item.category));
        if (item.zeroConfig) title.append(el('span', 'connector-tag ok', '免配置'));
        const actionBtn = btn(item.installed ? '已安装 · 重装' : (item.fields.length ? '配置并安装' : '一键安装'),
          item.installed ? 'secondary' : 'primary', async e => {
            if (item.fields.length) {
              container.replaceChildren(renderPresetForm(item));
              return;
            }
            const b = e.currentTarget; b.disabled = true; b.textContent = '安装中…';
            try {
              await ctx.api('connectors', { op: 'installPreset', presetId: item.id, name: item.id });
              await afterMutation('已安装 ' + item.name + '（新对话或重连后立即生效）');
            } catch (err) { ctx.toast(err.message); }
            finally { b.disabled = false; }
          });
        head.append(title, actionBtn);
        card.append(head, el('p', 'connector-desc', item.description));
        return card;
      }));
      if (!items.length) grid.append(el('p', 'empty-info', '没有匹配的连接器，试试切到「自定义 / JSON」直接添加。'));
    }
    drawGrid();
  }

  function renderImport(container) {
    container.append(el('p', 'empty-info', '自动扫描本机 Claude Code（~/.claude.json）、Codex（~/.codex/config.toml）和 Cursor（~/.cursor/mcp.json）里已装好的连接器，一键同步到 Antigravity。'));
    if (!data.external.length) {
      container.append(el('p', 'empty-info', '未在其他工具中发现可导入的 MCP 服务。'));
      return;
    }
    const list = el('div', 'connector-list');
    for (const item of data.external) {
      const card = el('article', 'connector-card');
      const head = el('div', 'connector-card-head');
      const title = el('div', 'connector-card-title');
      title.append(el('strong', '', item.name), el('span', 'connector-tag', item.sourceLabel), el('span', 'connector-tag', item.transport.toUpperCase()));
      const importBtn = btn(item.installed ? '已存在 · 覆盖导入' : '一键导入', item.installed ? 'secondary' : 'primary', async e => {
        const b = e.currentTarget; b.disabled = true;
        try {
          await ctx.api('connectors', { op: 'importExternal', source: item.source, name: item.name });
          await afterMutation('已从 ' + item.sourceLabel + ' 导入「' + item.name + '」');
        } catch (err) { ctx.toast(err.message); }
        finally { b.disabled = false; }
      });
      head.append(title, importBtn);
      card.append(head);
      const target = item.transport === 'http' ? item.url : [item.command, ...item.args].join(' ');
      card.append(el('p', 'connector-meta mono', target));
      if (item.internalHint) card.append(el('p', 'connector-warn', '提示：' + item.internalHint));
      list.append(card);
    }
    container.append(list);
  }

  function renderCustom(container) {
    const s = editingServer;
    const form = el('form', 'connector-form');
    form.append(el('h3', '', s ? '编辑连接器 · ' + s.name : '添加自定义连接器'));
    const nameIn = el('input', 'field'); nameIn.value = s?.name || ''; nameIn.placeholder = '例如 obsidian / my-api'; nameIn.required = true;
    const typeSel = el('select', 'field');
    typeSel.append(new Option('本地命令（Stdio）', 'stdio'), new Option('远程服务（Streamable HTTP）', 'http'));
    typeSel.value = s?.transport || 'stdio';
    const cmdIn = el('input', 'field'); cmdIn.value = s?.command || ''; cmdIn.placeholder = '例如 npx.cmd / python / node';
    const argsIn = el('textarea', 'field'); argsIn.rows = 2; argsIn.value = (s?.args || []).join('\n'); argsIn.placeholder = '每行一个参数，例如：\n-y\n@modelcontextprotocol/server-memory';
    const cwdIn = el('input', 'field'); cwdIn.value = s?.cwd || ''; cwdIn.placeholder = '工作目录（可选）';
    const envIn = el('textarea', 'field'); envIn.rows = 2; envIn.value = mapToLines(s?.envPreview); envIn.placeholder = '环境变量（可选），每行 KEY=VALUE';
    const urlIn = el('input', 'field'); urlIn.value = s?.url || ''; urlIn.placeholder = 'https://example.com/mcp';
    const headersIn = el('textarea', 'field'); headersIn.rows = 2; headersIn.value = mapToLines(s?.headerPreview); headersIn.placeholder = 'HTTP 请求头（可选），每行 Header: Value';

    const wrapField = (label, node) => { const l = el('label', 'command-field', label); l.append(node); return l; };
    const stdioBox = el('div'); stdioBox.append(wrapField('启动命令', cmdIn), wrapField('参数（每行一个）', argsIn), wrapField('工作目录（可选）', cwdIn), wrapField('环境变量（KEY=VALUE）', envIn));
    const httpBox = el('div'); httpBox.append(wrapField('远程 MCP URL', urlIn), wrapField('请求头（Header: Value）', headersIn));
    const syncType = () => { stdioBox.hidden = typeSel.value !== 'stdio'; httpBox.hidden = typeSel.value !== 'http'; };
    typeSel.onchange = syncType; syncType();

    const saveBtn = el('button', 'primary', s ? '保存修改' : '添加连接器');
    const actions = el('div', 'dialog-actions');
    if (s) actions.append(btn('取消编辑', 'secondary', () => { editingServer = null; activeTab = 'installed'; render(); }));
    actions.append(saveBtn);
    form.append(wrapField('名称', nameIn), wrapField('传输方式', typeSel), stdioBox, httpBox, actions);
    form.onsubmit = async e => {
      e.preventDefault();
      saveBtn.disabled = true;
      try {
        const payload = typeSel.value === 'http'
          ? { op: 'saveCustom', name: nameIn.value.trim(), url: urlIn.value.trim(), headers: parseLinesToMap(headersIn.value), disabled: s?.disabled ?? false }
          : { op: 'saveCustom', name: nameIn.value.trim(), command: cmdIn.value.trim(), args: argsIn.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean), cwd: cwdIn.value.trim(), env: parseLinesToMap(envIn.value), disabled: s?.disabled ?? false };
        await ctx.api('connectors', payload);
        editingServer = null; activeTab = 'installed';
        await afterMutation('已保存连接器「' + payload.name + '」');
      } catch (err) { ctx.toast(err.message); }
      finally { saveBtn.disabled = false; }
    };

    const jsonBox = el('form', 'connector-form');
    jsonBox.append(el('h3', '', '或直接粘贴标准 MCP JSON'));
    const jsonIn = el('textarea', 'field mono');
    jsonIn.rows = 5;
    jsonIn.placeholder = '{\n  "mcpServers": {\n    "my-tool": { "command": "npx.cmd", "args": ["-y", "some-mcp"] }\n  }\n}';
    const jsonBtn = el('button', 'secondary', '导入 JSON');
    const jsonAct = el('div', 'dialog-actions'); jsonAct.append(jsonBtn);
    jsonBox.append(jsonIn, jsonAct);
    jsonBox.onsubmit = async e => {
      e.preventDefault();
      jsonBtn.disabled = true;
      try {
        const res = await ctx.api('connectors', { op: 'importJson', json: jsonIn.value });
        activeTab = 'installed';
        await afterMutation('已导入 ' + res.imported.join('、'));
      } catch (err) { ctx.toast(err.message); }
      finally { jsonBtn.disabled = false; }
    };
    container.append(form, jsonBox);
  }

  function render() {
    if (!d.current() || !data) return;
    const tabBar = el('div', 'connector-tabs');
    for (const [id, label] of tabs) {
      const count = id === 'installed' ? ` (${data.installed.length})` : id === 'import' ? ` (${data.external.length})` : '';
      const b = btn(label + count, 'secondary' + (activeTab === id ? ' active' : ''), () => {
        if (id !== 'custom') editingServer = null;
        activeTab = id;
        render();
      });
      tabBar.append(b);
    }
    const content = el('div', 'connector-panel');
    if (activeTab === 'installed') renderInstalled(content);
    else if (activeTab === 'market') renderMarket(content);
    else if (activeTab === 'import') renderImport(content);
    else renderCustom(content);
    d.body.replaceChildren(tabBar, content);
  }

  await refresh();
}

export function connectorCommands(ctx) {
  return [
    { id: 'connectors.hub', label: '打开连接器中心（安装/导入 MCP）', group: '工作台', description: '浏览推荐连接器、导入 Claude/Codex 配置或添加自定义 MCP', run: () => openConnectorHub(ctx, 'market') },
    { id: 'connectors.import', label: '从 Claude Code / Codex 导入连接器', group: '工作台', run: () => openConnectorHub(ctx, 'import') },
  ];
}
