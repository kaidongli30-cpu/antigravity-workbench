
// agy 1.5.19 /help, commands tab. Optional entries also appear in the official CLI reference.
const builtins = [
  ['help', '命令和快捷键', '查看当前终端实际提供的命令。'],
  ['btw', '顺便问一句', '输入旁支问题，保留主对话。', '问题'],
  ['context', '上下文占用', '查看本次对话已使用多少上下文。'],
  ['usage', '模型用量', '查看账号的模型配额。别名 /quota。'],
  ['credits', '积分余额', '打开账号积分和购买入口。'],
  ['rewind', '回退对话', '在原生面板选择回到哪一条消息。别名 /undo。'],
  ['fork', '分叉对话', '从当前位置建立另一条会话。别名 /branch。'],
  ['tasks', '后台任务', '查看后台任务和命令输出。'],
  ['agents', '代理管理', '切换自定义代理或查看后台代理。'],
  ['hooks', '事件脚本', '查看工具运行前后触发的脚本。'],
  ['skills', '技能列表', '浏览已加载的技能，输入 /skills reload 可重新加载。'],
  ['permissions', '工具权限', '查看或修改 agy 工具的审批规则。'],
  ['voice', '语音模式', '选择听写或实时语音，可在原生面板开启麦克风。'],
  ['config', '工具设置', '打开 agy 设置编辑器。别名 /settings。'],
  ['mcp', 'MCP 服务', '管理向 agy 提供外部工具的服务。'],
  ['projects', '项目管理', '创建或编辑 agy 项目。'],
  ['thinking', '思考过程显示', '切换终端中思考过程的显示。'],
  ['record', '麦克风听写', '使用本机麦克风听写提示词。'],
  ['remote-control', '远程控制', '输入 on 或 off 设置此终端的远程访问。', 'on/off'],
  ['add-dir', '添加工作目录', '输入额外工作目录的完整路径。', '路径'],
  ['artifact', '审阅产物', '打开 agy 的产物审阅面板。'],
  ['changelog', '版本更新记录', '浏览此 CLI 的发布记录。'],
  ['clear', '新建对话', '清屏并开始新的原生会话。别名 /new。'],
  ['codesearch', '搜索代码', '在工作区中查找代码。别名 /cs、/search。', '查询'],
  ['copy', '复制回复', '复制最近的回复，支持序号或 btw。'],
  ['diff', '查看文件差异', '比较未提交的文件和每轮改动。'],
  ['effort', '推理强度', '查看或设置当前模型的思考强度。'],
  ['exit', '退出终端', '结束 agy 并交还原会话。别名 /quit。'],
  ['feedback', '提交反馈', '由你填写和发送产品反馈。'],
  ['keybindings', '键盘快捷键', '打开原生快捷键编辑器。'],
  ['logout', '退出账号', '登出本机的 agy 账号。'],
  ['model', '模型选择', '查看原生 CLI 提供的模型。'],
  ['open', '打开文件', '选取文件或输入路径，在默认编辑器打开。'],
  ['rename', '重命名会话', '输入此原生会话的新名称。', '名称'],
  ['resume', '恢复历史会话', '切换原生会话。别名 /switch、/conversation。'],
  ['statusline', '状态栏', '打开终端状态栏设置。'],
  ['title', '终端标题', '设置终端标题更新。'],
  ['agy-customizations', '自定义 agy', '询问规则、技能、插件和钩子的配置方式。', '需求'],
  ['antigravity-guide', '产品使用指南', '向 agy 询问产品用法。', '问题'],
  ['automation', '创建自动化', '在原生会话中设计定时自动化。', '需求'],
  ['migrate-agent-settings', '迁移代理配置', '在原生会话中选择要迁移的工具和设置。'],
  ['migrate-workflows', '迁移工作流', '将旧版工作流迁移到技能。'],
  ['run-workflow', '运行工作流', '编写或运行动态工作流。', '任务'],
];
const documented = [
  ['plugin', '插件管理', '在原生插件面板浏览、安装和管理插件。'],
  ['schedule', '定时任务', '设定一次或重复执行的任务。', '时间和任务'],
  ['goal', '持续执行目标', '让 agy 持续工作，直至验证目标。', '目标'],
  ['teamwork', '团队协作', '付费方案可用，让多个代理协作完成项目。', '任务'],
  ['swarm', '代理群组', '启动分工协作的代理，参数 board 可打开协作看板。', '任务或 board'],
  ['boost', '多代理深度推理', '由多个代理共同推理。', '任务'],
  ['browser', '浏览器任务', '交给浏览器代理操作网页。', '任务'],
  ['compact', '压缩上下文', '将对话整理为摘要，可附加后续消息。'],
  ['grill-me', '逐题澄清需求', '请 agy 逐项询问任务要求。', '任务'],
  ['learn', '保存规则或技能', '将纠正内容整理成可审阅的持久规则。', '指示'],
  ['plan', '制定计划', '探索项目并拟定可审阅的实施计划。', '任务'],
];
export const nativeFeatures = [...builtins, ...documented].map(([name, label, description, argument], i) => ({
  name, label, description, argument, optional: i >= builtins.length,
}));
const optionalNote = '工作台会先核对当前版本是否提供此项。';
export function terminalArguments(fragment) {
  const raw = new URLSearchParams(fragment.replace(/^#/, '')).get('args') || '';
  // Only printable argument text may travel from the link into an interactive terminal.
  return raw.replace(/[\r\n\t\u0085\u2028\u2029]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
}

function node(tag, text, css) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (css) element.className = css;
  return element;
}
function button(label, run, css = 'secondary') {
  const b = node('button', label, css);
  b.type = 'button';
  b.onclick = run;
  return b;
}

export function renderNativeMenu(host, pick) {
  const search = node('input', '', 'field');
  search.type = 'search';
  search.placeholder = '搜索中文、命令或用途';
  search.setAttribute('aria-label', search.placeholder);
  const list = node('div', '', 'entries');
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const rows = nativeFeatures.filter(f => ('/' + f.name + f.label + f.description).toLowerCase().includes(q))
      .map(f => {
        const row = button('', () => pick(f), 'path-entry');
        row.append(node('strong', f.label + '  /' + f.name), node('small', f.description + (f.optional ? '  ·  依版本而定' : '')));
        return row;
      });
    list.replaceChildren(...(rows.length ? rows : [node('p', '没有匹配的命令。')]));
  };
  search.oninput = draw;
  host.replaceChildren(search, list);
  draw();
  return search;
}

function openTerminal(ctx, kind) {
  const { repoId, threadId } = ctx.get();
  const params = new URLSearchParams({ kind });
  if (repoId) params.set('repoId', repoId);
  if (kind === 'agy' && threadId) params.set('threadId', threadId);
  else if (kind === 'agy' && ctx.get().model) params.set('model', ctx.get().model);
  window.open('/native.html?' + params, '_blank', 'noopener');
}

function menu(ctx) {
  const d = ctx.dialog('agy 原生功能');
  renderNativeMenu(d.body, f => {
    d.close();
    Promise.resolve(ctx.openFeature(f.name)).catch(error => ctx.toast(error.message));
  }).focus();
}

async function manage(ctx) {
  const { repoId, repo } = ctx.get();
  const d = ctx.dialog('CLI 工具管理');
  const loading = node('p', '正在读取 agy 清单…', 'empty-info');
  d.body.append(loading);
  const request = (operation, fields) => ctx.api('cliTools', { operation, repoId, ...fields });
  async function refresh() {
    if (!d.current()) return;
    d.body.replaceChildren(loading);
    try {
      const data = await request('inventory');
      if (!d.current()) return;
      const header = node('div', '', 'dialog-actions');
      header.append(node('strong', 'agy ' + (data.version || '版本未知')), button('刷新', refresh));
      d.body.replaceChildren(header, node('p', repo?.path || '无项目 · 独立工作目录', 'empty-info'));
      if (data.errors.version) d.body.append(node('p', data.errors.version, 'dialog-error'));
      for (const [section, title] of [['plugins', '插件'], ['agents', '自定义代理'], ['mcp', 'MCP 服务']]) {
        const group = node('section');
        group.append(node('h3', title));
        if (data.errors[section]) group.append(node('p', data.errors[section], 'dialog-error'));
        else if (!data[section].length) group.append(node('p', 'agy 未列出条目。', 'empty-info'));
        for (const item of data[section]) {
          const row = node('div', '', 'dialog-actions');
          row.append(node('span', [item.name, item.version, item.type,
            typeof item.enabled === 'boolean' ? (item.enabled ? '已启用' : '已停用') : ''].filter(Boolean).join(' · ')));
          if (typeof item.enabled === 'boolean') {
            const verb = item.enabled ? '停用' : '启用';
            row.append(button(verb, async () => {
              if (!window.confirm('在 agy 配置中' + verb + '「' + item.name + '」？')) return;
              for (const b of d.body.querySelectorAll('button')) b.disabled = true;
              try {
                await request('toggle', { section, name: item.name, enabled: !item.enabled });
                ctx.toast('agy 已' + verb + '「' + item.name + '」');
                await ctx.reload();
              } catch (err) { ctx.toast(err.message); }
              await refresh();
            }));
          }
          group.append(row);
        }
        d.body.append(group);
      }
    } catch (err) {
      if (d.current()) d.body.replaceChildren(node('p', err.message, 'dialog-error'), button('重新读取', refresh));
    }
  }
  await refresh();
}

export function cliCommands(ctx) {
  const idle = () => {
    const { thread, threadId } = ctx.get();
    return !threadId || !(thread?.busy || thread?.native || thread?.settingsBusy);
  };
  const group = '原生 CLI';
  return [
    { id: 'cli-native', label: '打开 agy 原生终端', group, enabled: idle, run: () => openTerminal(ctx, 'agy') },
    { id: 'cli-menu', label: '搜索 agy 原生功能', group, run: () => menu(ctx) },
    { id: 'cli-tools', label: 'CLI 工具设置与管理', group, description: '版本、插件、代理和 MCP 启停', run: () => manage(ctx) },
    { id: 'cli-powershell', label: '打开项目 PowerShell', group, description: '在项目目录中手动输入命令',
      enabled: () => !!ctx.get().repoId, run: () => openTerminal(ctx, 'powershell') },
    { id: 'cli-slash-usage', label: '账号配额  /usage  /quota', group: '工作台',
      description: '查看 agy 当前账号的剩余额度与刷新时间', run: () => ctx.openFeature('usage') },
    { id: 'switch-account', label: '切换 Google 账号', group: '工作台', run: () => ctx.openFeature('account') },
    ...nativeFeatures.filter(f => f.name !== 'usage').map(f => ({
      id: 'cli-slash-' + f.name, label: f.label + '  /' + f.name, group,
      description: f.description + (f.optional ? ' ' + optionalNote : ''),
      run: () => ctx.openFeature(f.name),
    })),
  ];
}

export { optionalNote };
