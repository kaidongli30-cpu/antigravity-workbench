function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function panel(ctx,title) {
  const {repoId,threadId} = ctx.get();
  if (!repoId) { ctx.toast('请先打开项目'); return null; }
  const dialog = ctx.dialog(title);
  const body = dialog.body;
  const current = () => dialog.current() && ctx.get().repoId === repoId && ctx.get().threadId === threadId;
  const error = el('p','','dialog-error');
  error.setAttribute('role','alert');
  function showError(e) {
    if (current()) {
      error.textContent = e.message || String(e);
      body.append(error);
    } else ctx.toast(e.message || String(e));
  }
  function button(label,fn,className = 'secondary') {
    const node = el('button',label,className);
    node.type = 'button';
    node.addEventListener('click',async () => {
      if (node.disabled || !current()) return;
      node.disabled = true;
      try { await fn(); } catch (e) { showError(e); }
      finally { node.disabled = false; }
    });
    return node;
  }
  const call = (operation,params = {}) => ctx.api('projectTools',{repoId,operation,...params});
  return {body,current,close:dialog.close,button,call,showError};
}
function note(text) { return el('p',text,'empty-info'); }
function toolbar(...buttons) {
  const bar = el('div','','dialog-actions');
  bar.append(...buttons);
  return bar;
}
function fieldForm(view,{label,value = '',submit,run,multiline = false,extra}) {
  const form = el('form'), caption = el('label','','field-label');
  const field = el(multiline ? 'textarea' : 'input','','field');
  if (multiline) field.rows = 4;
  else field.type = 'text';
  field.value = value;
  field.required = true;
  caption.append(document.createTextNode(label),field);
  const ok = el('button',submit,'primary');
  ok.type = 'submit';
  form.append(caption);
  if (extra) form.append(extra);
  form.append(toolbar(ok));
  form.addEventListener('submit',async e => {
    e.preventDefault();
    const value = field.value.trim();
    if (!view.current() || ok.disabled || !value) return;
    ok.disabled = true;
    try { await run(value); } catch (err) { view.showError(err); }
    finally { ok.disabled = false; }
  });
  view.body.append(form);
  return field;
}

// Each page owns its dialog ticket. A slow response cannot overwrite a newer selection.
async function showList(ctx, spec, cursor = null, previous = []) {
  const view = panel(ctx,spec.title);
  if (!view) return;
  spec.header?.(view);
  const loading = note('正在读取…');
  view.body.append(loading);
  try {
    const data = await spec.fetch(view,cursor);
    if (!view.current()) return;
    loading.remove();
    const list = el('div','','entries');
    const backHere = () => showList(ctx,spec,cursor,previous);
    for (const row of data.items) list.append(spec.row(view,row,backHere));
    if (data.items.length) view.body.append(list);
    else view.body.append(note(data.next != null ? '本页没有匹配项，可继续搜索下一页。' : spec.empty));
    if (data.skipped) view.body.append(note('本页跳过了 ' + data.skipped + ' 个无法读取的文件或目录。'));
    if (data.clipped) view.body.append(note('本页有 ' + data.clipped + ' 个大文件只搜索了开头 2 MiB。'));
    const nav = toolbar();
    if (previous.length) nav.append(view.button('上一页',() => showList(ctx,spec,previous.at(-1),previous.slice(0,-1))));
    if (data.next != null) nav.append(view.button('下一页',() => showList(ctx,spec,data.next,[...previous,cursor])));
    if (nav.childElementCount) view.body.append(nav);
  } catch (e) { loading.remove(); view.showError(e); }
}

function files(ctx,dir = '') {
  return showList(ctx,{
    title:'项目文件', empty:'这个目录里没有可浏览的文件。',
    fetch:(v,offset) => v.call('files',{path:dir,offset}),
    header(v) {
      v.body.append(el('strong',dir || ctx.get().repo?.name || '项目根目录'));
      const actions = toolbar(v.button('搜索项目',() => searchDialog(ctx)));
      if (dir) actions.prepend(v.button('上一级',() => files(ctx,dir.split('/').slice(0,-1).join('/'))));
      v.body.append(actions);
    },
    row:(v,e,back) => e.type === 'directory'
      ? v.button(e.name + '/',() => files(ctx,e.path),'path-entry')
      : v.button(e.name,() => openProjectFile(ctx,e.path,1,back),'path-entry'),
  });
}
function searchDialog(ctx,query = '',mode = 'content') {
  const v = panel(ctx,'搜索项目');
  if (!v) return;
  searchForm(ctx,v,query,mode).focus();
}
function searchForm(ctx,v,query,mode) {
  const select = el('select');
  select.setAttribute('aria-label','搜索范围');
  for (const [value,label] of [['content','代码内容'],['name','文件名或路径']]) {
    const option = el('option',label); option.value = value; select.append(option);
  }
  select.value = mode;
  return fieldForm(v,{label:'搜索文字',value:query,extra:select,submit:'搜索',
    run:value => searchResults(ctx,value,select.value)});
}
function searchResults(ctx,query,mode) {
  return showList(ctx,{
    title:'搜索项目', empty:'没有找到匹配项。',
    header:v => searchForm(ctx,v,query,mode),
    fetch:(v,cursor) => v.call('search',{query,mode,cursor}),
    row:(v,r,back) => v.button(r.path + (r.line ? ':' + r.line + '　' + r.text : ''),
      () => openProjectFile(ctx,r.path,r.line || 1,back),'path-entry'),
  });
}

/** Open the read-only working file. Line numbers are one-based and paths are project-relative. */
export async function openProjectFile(ctx,path,line = 1,back) {
  const v = panel(ctx,'文件预览');
  if (!v) return;
  const limit = 60;
  v.body.append(el('strong',path));
  if (back) v.body.append(toolbar(v.button('返回列表',back)));
  const loading = note('正在读取…');
  v.body.append(loading);
  try {
    const [data,editors] = await Promise.all([v.call('preview',{path,line,limit}),v.call('editors')]);
    if (!v.current()) return;
    loading.remove();
    const locate = (label,target) => v.button(label,async () => {
      await v.call('locate',{path,line,target});
      ctx.toast('已请求' + label);
    });
    const actions = toolbar(locate('在资源管理器中定位','explorer'));
    for (const editor of editors.items) actions.append(locate('在 ' + editor.label + ' 中打开',editor.id));
    v.body.append(actions);
    if (data.binary) { v.body.append(note('二进制或不支持的文本编码（' + data.size + ' 字节）。')); return; }
    if (data.items.length) {
      v.body.append(note('点行号或代码，写下对这一行的反馈。'));
      const list = el('div','','entries');
      for (const item of data.items) {
        const row = v.button('',() => commentProjectLine(ctx,path,item.line,
          () => openProjectFile(ctx,path,line,back)),'path-entry');
        row.title = '评论第 ' + item.line + ' 行';
        const code = el('code',item.text);
        code.style.whiteSpace = 'pre-wrap';
        row.append(el('span',String(item.line)),code);
        list.append(row);
      }
      v.body.append(list);
    } else v.body.append(note(data.size ? '此处没有可预览的行。' : '空文件。'));
    if (data.truncated) v.body.append(note('大文件只预览开头 2 MiB。'));
    const nav = toolbar();
    if (line > 1) nav.append(v.button('上一页',() => openProjectFile(ctx,path,Math.max(1,line - limit),back)));
    if (data.next != null) nav.append(v.button('下一页',() => openProjectFile(ctx,path,data.next,back)));
    v.body.append(nav);
  } catch (e) { loading.remove(); v.showError(e); }
}

/** Can also be invoked directly by a file/line context button on the main page. */
export function commentProjectLine(ctx,path,line,back) {
  if (typeof path !== 'string' || !path || !Number.isSafeInteger(line) || line < 1) {
    ctx.toast('请选择文件和有效行号'); return;
  }
  const v = panel(ctx,'逐行评论');
  if (!v) return;
  v.body.append(el('strong',path + ':' + line));
  const field = fieldForm(v,{label:'对这一行的反馈',submit:'插入当前输入框',multiline:true,
    run:feedback => {
      v.close();
      ctx.insert(path + ':' + line + ' — ' + feedback);
    }});
  if (back) v.body.append(toolbar(v.button('返回文件',back)));
  field.focus();
}

function branches(ctx) {
  return showList(ctx,{
    title:'本地分支', empty:'尚无本地分支。',
    header:v => v.body.append(toolbar(v.button('新建并切换分支',() => branchForm(ctx,false)))),
    fetch:(v,offset) => v.call('branches',{offset}),
    row(v,row) {
      if (row.current || row.worktree) return el('div',row.name + (row.current ? ' · 当前分支' : ' · 使用中 ' + row.worktree),'path-entry');
      return v.button('切换到 ' + row.name,async () => {
        if (ctx.get().thread?.busy) throw Error('请先等当前回复结束，再切换分支');
        await v.call('switchBranch',{branch:row.name});
        if (v.current()) v.close();
        await ctx.reload();
        ctx.toast('已切换到 ' + row.name);
      },'path-entry');
    },
  });
}
async function selectTree(ctx,v,result) {
  await ctx.reload();
  if (v.current()) {
    v.close();
    ctx.select(result.repoId,'');
  }
}
function branchForm(ctx,tree) {
  const v = panel(ctx,tree ? '新建独立工作树' : '新建本地分支');
  if (!v) return;
  if (tree) v.body.append(note('从当前提交建立独立分支，在项目旁创建新目录，并打开新对话。未提交的改动留在原目录。'));
  const field = fieldForm(v,{label:'新分支名',submit:tree ? '创建并打开新对话' : '创建并切换',
    run:async branch => {
      if (!tree && ctx.get().thread?.busy) throw Error('请先等当前回复结束，再新建分支');
      const result = await v.call(tree ? 'createWorktree' : 'createBranch',{branch});
      if (tree) await selectTree(ctx,v,result);
      else {
        if (v.current()) v.close();
        await ctx.reload();
        ctx.toast('已切换到新分支 ' + branch);
      }
    }});
  field.focus();
}
function worktrees(ctx) {
  return showList(ctx,{
    title:'Git 工作树', empty:'没有工作树。',
    header:v => v.body.append(toolbar(v.button('新建独立工作树',() => branchForm(ctx,true)))),
    fetch:(v,offset) => v.call('worktrees',{offset}),
    row(v,w) {
      const label = [w.branch || '无分支',w.path,w.locked && '已锁定',w.prunable && '目录已失效',
        w.bare && '裸仓库',w.current && '当前工作树'].filter(Boolean).join(' · ');
      if (w.prunable || w.bare || w.current) return el('div',label,'path-entry');
      return v.button(label,async () => selectTree(ctx,v,await v.call('openWorktree',{path:w.path})),'path-entry');
    },
  });
}
function history(ctx) {
  return showList(ctx,{
    title:'提交历史', empty:'当前分支还没有提交。',
    fetch:(v,offset) => v.call('history',{offset}),
    row:(v,r,back) => v.button([r.oid.slice(0,8),r.subject,r.author,r.date.slice(0,10)].join(' · '),
      () => showCommit(ctx,r,back),'path-entry'),
  });
}
async function showCommit(ctx,r,back) {
  const v = panel(ctx,'提交差异');
  if (!v) return;
  v.body.append(el('strong',r.subject),note(r.oid),toolbar(v.button('返回历史',back)));
  const loading = note('正在读取差异…');
  v.body.append(loading);
  try {
    const data = await v.call('commitDiff',{oid:r.oid});
    if (!v.current()) return;
    loading.remove();
    const patch = el('pre',data.patch || '这个提交没有文件差异。');
    patch.style.overflowX = 'auto';
    v.body.append(patch);
    if (data.truncated) v.body.append(note('差异较大，只显示开头 256 KiB。'));
  } catch (e) { loading.remove(); v.showError(e); }
}

export function projectCommands(ctx) {
  return [
    ['project.files','浏览项目文件',files],['project.search','搜索文件和代码',searchDialog],
    ['project.worktrees','管理 Git 工作树',worktrees],['project.branches','切换或新建分支',branches],
    ['project.history','查看提交历史',history],
  ].map(([id,label,open]) => ({id,label,group:'项目',enabled:() => Boolean(ctx.get().repoId),run:() => open(ctx)}));
}
