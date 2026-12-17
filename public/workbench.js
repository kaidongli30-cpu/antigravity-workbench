function node(tag, text, cls) {
  const element=document.createElement(tag);
  if(text!==undefined)element.textContent=text;
  if(cls)element.className=cls;
  return element;
}
function button(label, click) {
  const item=node('button',label,'secondary');
  item.type='button';item.addEventListener('click',click);
  return item;
}
export function palette(ctx, commands) {
  const d=ctx.dialog('工作台操作');
  const search=node('input',undefined,'field'), list=node('div',undefined,'command-list');
  search.type='search';search.placeholder='搜索操作、快捷键或 CLI 指令';search.ariaLabel='搜索操作';
  let selected=0;
  const draw=()=>{
    const query=search.value.trim().toLowerCase().split(/\s+/);
    list.replaceChildren();let last='';
    for(const c of commands.filter(c=>query.every(word=>[c.label,c.description,c.id,c.group,c.shortcut].join(' ').toLowerCase().includes(word))).sort((a,b)=>{const groups=['工作台','对话','当前对话','项目','会话','定时任务','原生 CLI'];return groups.indexOf(a.group)-groups.indexOf(b.group);})) {
      if(c.group!==last){last=c.group;list.append(node('h3',last||'工作台','command-group'));}
      const item=button(c.label,async()=>{
        d.close();
        try{await c.run();}catch(e){ctx.toast(e.message);}
      });
      if(c.description)item.title=c.description;
      if(c.shortcut)item.append(node('kbd',c.shortcut));
      item.disabled=typeof c.enabled==='function'?!c.enabled():c.enabled===false;
      list.append(item);
    }
    if(!list.querySelector('button'))list.append(node('p','没有匹配的操作','empty-info'));
    selected=0;mark(false);
  };
  const options=()=>[...list.querySelectorAll('button:enabled')];
  const mark=scroll=>{const items=options();items.forEach((b,i)=>b.classList.toggle('current',i===selected));if(scroll)items[selected]?.scrollIntoView({block:'nearest'});};
  search.oninput=draw;
  search.onkeydown=e=>{
    const items=options();if(!items.length||e.isComposing)return;
    if(e.key==='Enter'){e.preventDefault();items[selected]?.click();}
    if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();selected=(selected+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;mark(true);}
  };
  d.body.append(search,list);draw();search.focus();
}
export function sessionCommands(ctx) {
  const active=()=>!!ctx.get().thread;
  function queue() {
    const {thread,threadId:id}=ctx.get(),d=ctx.dialog('排队的消息');
    const draw=async()=>{
      const t=await ctx.api('thread?id='+encodeURIComponent(id));
      if(!d.current())return;
      d.body.replaceChildren();
      for(const q of t.queued){
        const row=node('div',undefined,'command-row');
        const ops=node('div',undefined,'dialog-actions');
        ops.append(
          button(t.busy?'立刻引导':'立即发送',async()=>{try{await ctx.api('queue',{id,op:'sendNow',key:q.id});await draw();}catch(e){ctx.toast(e.message);}}),
          button('移除',async()=>{try{await ctx.api('queue',{id,op:'remove',key:q.id});await draw();}catch(e){ctx.toast(e.message);}})
        );
        row.append(node('span',q.text||('附件 · '+(q.imageCount+q.fileCount))),ops);
        d.body.append(row);
      }
      if(!t.queued.length)d.body.append(node('p','目前没有等待发送的消息。'));
      else if(!t.busy)d.body.append(button('继续按顺序发送',async()=>{try{await ctx.api('queue',{id,op:'resume'});d.close();}catch(e){ctx.toast(e.message);}}));
    };
    if(thread)return draw();
  }
  async function activity() {
    const {thread:t}=ctx.get(), d=ctx.dialog('任务、上下文与用量');
    const details=t.details||{}, fmt=n=>Number(n).toLocaleString();
    d.body.append(node('h3','本轮用量'),node('p',details.usage ? Object.entries(details.usage).filter(([k,v])=>typeof v==='number'&&k!=='at').map(([k,v])=>(({inputTokens:'输入',outputTokens:'输出',totalTokens:'总计',thoughtTokens:'思考',cachedReadTokens:'缓存读取',cachedWriteTokens:'缓存写入'})[k]||k)+' '+fmt(v)).join(' · ') || '本轮没有返回词元统计' : 'agy 尚未返回这条对话的用量。'));
    if(details.context?.size)d.body.append(node('p','上下文已用 '+fmt(details.context.used)+' / '+fmt(details.context.size)+' 词元'));
    d.body.append(node('h3','当前计划'));
    if(details.plan?.length){
      const list=node('ol');
      for(const item of details.plan)list.append(node('li',(({completed:'已完成',in_progress:'进行中',pending:'待处理'})[item.status]||item.status)+' · '+item.content));
      d.body.append(list);
    }else d.body.append(node('p','agy 尚未发回任务清单。'));
    const {files}=await ctx.api('artifacts',{id:t.id});if(!d.current())return;
    d.body.append(node('h3','会话文档'));
    if(!files.length)d.body.append(node('p','还没有计划书或成果文档。'));
    for(const file of files){const link=node('a',file,'artifact-link');link.href='/api/artifact?'+new URLSearchParams({id:t.id,file});link.target='_blank';link.rel='noopener';d.body.append(link);}
  }
  function settings() {
    const {thread:t}=ctx.get(), d=ctx.dialog('会话设置'), details=t.details||{};
    const agents=node('input',undefined,'field');agents.placeholder='默认代理';agents.value=details.agent||'';
    const dirs=node('textarea',undefined,'field');dirs.rows=3;dirs.value=(details.directories||[]).join('\n');dirs.disabled=!t.repoId;dirs.placeholder=t.repoId?'每行一个完整文件夹路径':'打开主项目后可添加其他目录';
    const sandbox=node('input');sandbox.type='checkbox';sandbox.checked=!!details.sandbox;
    const field=(text,input)=>{const label=node('label',text,'command-field');label.append(input);return label;};
    const save=button('保存并在下次连接时生效',async()=>{
      save.disabled=true;
      try{await ctx.api('sessionSettings',{id:t.id,agent:agents.value,sandbox:sandbox.checked,...(t.repoId?{directories:dirs.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)}:{})});await ctx.reload();d.close();}
      catch(e){ctx.toast(e.message);}finally{save.disabled=false;}
    });
    d.body.append(field('agy 代理名称',agents),field('额外项目目录',dirs),field('使用 agy 沙盒运行',sandbox),save);
  }
  function prompts() {
    const {thread}=ctx.get(),d=ctx.dialog('复用以前发过的问题');
    const texts=[...new Set((thread.messages||[]).filter(m=>m.type==='user'&&m.text).map(m=>m.text).reverse())];
    for(const text of texts)d.body.append(button(text,()=>{d.close();ctx.insert(text);}));
    if(!texts.length)d.body.append(node('p','还没有发过消息。'));
  }
  return [
    {id:'session-activity',label:'查看任务、上下文和本轮用量',group:'当前对话',enabled:active,run:activity},
    {id:'session-settings',label:'设置代理、沙盒和额外目录',group:'当前对话',enabled:()=>active()&&!ctx.get().thread.busy&&!ctx.get().thread.native,run:settings},
    {id:'session-queue',label:'管理排队的消息',group:'当前对话',enabled:active,run:queue},
    {id:'input-history',label:'复用以前发过的问题',group:'当前对话',shortcut:'Ctrl+↑',enabled:active,run:prompts},
    {id:'notifications',label:'切换完成和审批的桌面提醒',group:'工作台',run:async()=>{
      if(!('Notification' in window))throw Error('当前浏览器没有桌面通知功能');
      if(localStorage.getItem('agy.ui.notify')==='on'){localStorage.removeItem('agy.ui.notify');ctx.toast('已关闭桌面提醒');return;}
      if(await Notification.requestPermission()!=='granted')throw Error('浏览器尚未允许桌面提醒，可以在地址栏的权限设置中开启');
      localStorage.setItem('agy.ui.notify','on');ctx.toast('已开启后台任务完成和审批提醒');
    }},
  ];
}
export function desktopNotice(event,select) {
  if(!['finished','approval'].includes(event.kind)||!document.hidden||localStorage.getItem('agy.ui.notify')!=='on'||!('Notification' in window)||Notification.permission!=='granted')return;
  const notification=new Notification(event.kind==='approval'?'Antigravity 等你确认':'Antigravity 已结束本轮',{body:event.title||'对话',tag:'agy:'+event.threadId});
  notification.onclick=()=>{window.focus();select(event.threadId);notification.close();};
}
