import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import os from 'node:os';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Store } from './lib/store.mjs';
import { serveMessageFile } from './lib/message-file.mjs';
import { Chats } from './lib/chat.mjs';
import {requireModel, defaultModel, ModelSelectionError} from './lib/model-catalog.mjs';
import { currentModels, discover, invalidateDiscovery } from './lib/local.mjs';
import * as repo from './lib/repo.mjs';
import { Reviews } from './lib/reviews.mjs';
import { Attention } from './lib/attention.mjs';
import { Schedules } from './lib/schedules.mjs';
import { ThreadLibrary } from './lib/thread-library.mjs';
import { ProjectTools } from './lib/project-tools.mjs';
import { CliTools } from './lib/cli-tools.mjs';
import { NativeTerminals } from './lib/native.mjs';
import { AccountSwitch } from './lib/account-switch.mjs';
import { CommandPanels } from './lib/command-panel.mjs';
import { AccountUsage } from './lib/usage.mjs';
import { checkMcp, clearMcpCheck, withChecks } from './lib/mcp-status.mjs';
import { Connectors } from './lib/connectors.mjs';
import { Checkpoints } from './lib/checkpoints.mjs';
import { runShellCommand } from './lib/shell-cmd.mjs';
import { Customizations } from './lib/customizations.mjs';
import { ThreadMesh } from './lib/thread-mesh.mjs';
import { RemoteControl } from './lib/remote-control.mjs';
import { MemoryBank } from './lib/memory.mjs';
import { LocalAsr } from './lib/local-asr.mjs';
import { Notifications } from './lib/notifications.mjs';
import { AutoTitler } from './lib/auto-title.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
const port=Number(process.env.WORKBENCH_PORT || 3000);
const dataDir=path.resolve(process.env.WORKBENCH_DATA || path.join(root,'data'));
const chatDir=process.env.WORKBENCH_DATA ? path.join(dataDir,'chat-workspaces') : path.join(path.dirname(root),'.antigravity-workbench-chats');
const store=new Store(dataDir,chatDir);
const events=new Map();
let notifications=null;
function notify(event) {
  const line='data: '+JSON.stringify(event)+'\n\n';
  for (const res of events.keys()) res.write(line);
  notifications?.notifyEvent(event,{store,mesh});
}
function pruneRemoteStreams() {
  for (const [res, meta] of [...events]) {
    if (!meta.local && !remote.hasSession(meta.sessionId)) {
      events.delete(res);
      try { res.end(); } catch {}
    }
  }
}
const remote=new RemoteControl({ port, dataDir, onChanged:()=>{ pruneRemoteStreams(); notify({kind:'remote'}); } });
const review=new Reviews(dataDir);
const chats=new Chats(store,notify,review);
const bridgeToken=randomBytes(24).toString('hex');
const bridgeTokenBuf=Buffer.from(bridgeToken,'utf8');
const bridgeScript=path.join(root,'lib','workbench-mcp.mjs');
const mesh=new ThreadMesh(store,chats,notify,currentModels);
chats.mesh=mesh;
chats.mcpServersForThread=threadId=>[{
  name:'workbench',
  command:process.execPath,
  args:[bridgeScript],
  env:[
    {name:'WORKBENCH_BRIDGE_URL',value:`http://127.0.0.1:${port}/api/bridge`},
    {name:'WORKBENCH_BRIDGE_TOKEN',value:bridgeToken},
    {name:'WORKBENCH_THREAD_ID',value:threadId},
  ],
}];
const checkpoints=new Checkpoints(store,dataDir);
chats.checkpoints=checkpoints;
const memory=new MemoryBank({ onChanged:()=>notify({kind:'memory'}) });
chats.memory=memory;
const localAsr=new LocalAsr({ root, dataDir });
notifications=new Notifications({ root, dataDir, port, onChanged:()=>notify({kind:'notifications'}) });
const customizations=new Customizations(store);
const library=new ThreadLibrary(store,chats,notify);
const attention=new Attention(store,chats);
const native=new NativeTerminals(id=>store.repo(id).path);
const accountUsage=new AccountUsage(chatDir);
const accountSwitch=new AccountSwitch({
  chats, readAccount:async () => (await accountUsage.read()).account,
  notify:event=>{invalidateDiscovery();notify(event);}, hasNative:() => native.hasActiveAgy
});
const schedules=new Schedules(store,chats,notify,work =>
  accountSwitch.active ? Promise.resolve() : accountSwitch.withAgentAccess(work));
const autoTitler=new AutoTitler({
  store, chats, notify, models:currentModels,
  withAccess:work => accountSwitch.active ? Promise.resolve() : accountSwitch.withAgentAccess(work),
});
chats.autoTitler=autoTitler;
const cliTools=new CliTools(store,chats,native,event=>{discover(true).finally(()=>notify(event)).catch(()=>{});});
const connectors=new Connectors({
  onChanged:()=>{clearMcpCheck();invalidateDiscovery();discover(true).finally(()=>notify({kind:'state'})).catch(()=>{});}
});
const commandPanels=new CommandPanels(cliTools,native);
const statusCache=new Map();
const projects=new ProjectTools(store,e=>{if(e.repoId)statusCache.delete(e.repoId);notify(e);});
const watchers=new Map();
function observe(id,cwd) {
  if(watchers.has(id))return;
  let timer;
  const changed=()=>{
    if(timer)return;
    timer=setTimeout(()=>{timer=null;statusCache.delete(id);notify({kind:'repo',repoId:id});},300);
    timer.unref();
  };
  try {
    const watcher=watch(cwd,{recursive:true,persistent:false},(_,name)=>{
      const rel=String(name || '').replaceAll('\\','/');
      if(/^(?:node_modules|\.venv)\//.test(rel) || (/^\.git\//.test(rel) && !/^\.git\/(?:HEAD$|index$|refs\/)/.test(rel)))return;
      if(path.resolve(cwd,rel).startsWith(dataDir+path.sep))return;
      changed();
    });
    watcher.on('error',()=>{watcher.close();watchers.delete(id);changed();});
    watchers.set(id,watcher);
  } catch { /* The browser refresh action also works for unsupported volumes. */ }
}
const vendor={
  'marked.js':'marked/lib/marked.esm.js','purify.js':'dompurify/dist/purify.es.mjs',
  'xterm.js':'@xterm/xterm/lib/xterm.js','xterm.css':'@xterm/xterm/css/xterm.css',
  'addon-fit.js':'@xterm/addon-fit/lib/addon-fit.js',
};
const staticFiles=new Set(['index.html','rinne-light.svg','rinne-dark.svg','app.js','style.css','native.html','native.js','native.css','workbench.js','thread-library.js','project-tools.js','cli-tools.js','attention.js','schedules.js','child-sessions.js','login.html','login.js','manifest.json','icon.svg','icon-192.png','sw.js']);
const mime={'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.json':'application/json','.png':'image/png'};
for (const file of ['usage.js','query-results.js','command-panel.js','account-switch.js','connectors.js','terminal-dock.js','customizations.js','thread-mesh.js','remote-control.js','memory.js','dictation.js','notifications.js']) staticFiles.add(file);
function json(res,code,data) {
  res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));
}
async function body(req) {
  if(!(req.headers['content-type']||'').toLowerCase().startsWith('application/json')) throw Error('需要 JSON 请求');
  const chunks=[]; let length=0;
  for await(const chunk of req) {
    length+=chunk.length;
    if(length>32*1024*1024) throw Error('消息太大，请缩小截图后重试');
    chunks.push(chunk);
  }
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(!result || typeof result!=='object'||Array.isArray(result)) throw Error('无效请求');
  return result;
}
async function browse(input) {
  if(!input) return {path:'',parent:null,entries:(await repo.disks()).map(d=>({name:d,path:d,kind:'drive'}))};
  const entries=await repo.browse(input);
  return {path:input,parent:path.dirname(input)===input?'':path.dirname(input),
    entries:entries.filter(e=>['file','directory'].includes(e.type)).map(e=>({name:e.name,path:path.join(input,e.name),kind:e.type==='file'?'file':'dir'}))};
}
async function getStatus(repoId) {
  const old=statusCache.get(repoId);
  if(old && Date.now()-old.at<800) return old.value;
  const cwd=store.repo(repoId).path;
  observe(repoId,cwd);
  const value=(async()=>{
    const location=await repo.open(cwd);
    if(!location.isRepo)return {isRepo:false,branch:null,files:[],added:0,deleted:0};
    const data=await repo.status(cwd);
    const markers=await review.states(cwd,data.files);
    return {...data,isRepo:true,files:data.files.map(f=>({...f,status:f.xy,...markers.get(f.path)}))};
  })();
  statusCache.set(repoId,{at:Date.now(),value});
  try {return await value;} catch(e){statusCache.delete(repoId);throw e;}
}
// Admit CLI work before it opens or resumes a process with the cached Google identity.
const agentOperations=new Set(['newThread','send','configure','sessionSettings','queue','children','history','importThread',
  'openRepo','threadLibrary','attention','commandStart','nativeCreate','cliTools','accountUsage','mesh']);
function action(op,b) {
  if (op === 'accountSwitch') return accountSwitch.handle(b);
  if (agentOperations.has(op)) return accountSwitch.withAgentAccess(() => dispatch(op,b));
  return dispatch(op,b);
}
async function dispatch(op,b) {
  const cwd=()=>store.repo(b.repoId).path;
  switch(op) {
    case 'checkMcp': {const result=await checkMcp(b.name,(await discover(true)).mcp);notify({kind:'state'});return result;}
    case 'connectors': return connectors.handle(b);
    case 'customizations': return customizations.handle(b);
    case 'memory': {
      const projectPath=b.repoId ? store.repo(b.repoId).path : null;
      return memory.handle(b,{projectPath});
    }
    case 'asr': return localAsr.handle(b);
    case 'mesh': return mesh.handleBridge(b.op,b.payload ?? b,b.threadId ?? b.senderThreadId ?? null);
    case 'reconnect': return chats.reconnect(b.id);
    case 'checkpointPreview': return checkpoints.preview(b.id,b.messageId);
    case 'checkpointRewind': return checkpoints.rewind(b.id,b.messageId,{restoreFiles:b.restoreFiles===true,chats});
    case 'runShell': {
      const row=store.thread(b.id);
      const item=await runShellCommand(b.command,chats.workspace(row));
      if(row.title==='新对话') {store.set(row.id,{title:('!'+item.command).slice(0,45)});chats.change(row.id,'state');}
      store.saveMessage(row.id,item);
      chats.change(row.id);
      if(row.repoId) {statusCache.delete(row.repoId);notify({kind:'repo',repoId:row.repoId});}
      return item;
    }
    case 'browse': return browse(b.path);
    case 'mkdir': {const child=await repo.mkdir(b.path,b.name);return {path:path.join(b.path,child.path)};}
    case 'openRepo': {
      const open=async()=>{
        let item=await repo.open(b.path);
        if(!item.isRepo && b.init) {const ready=await repo.init(item.root);item={...item,root:ready.root,isRepo:true};}
        return {repoId:store.addRepo(item.root),file:item.file};
      };
      const project=b.threadId ? await chats.attachProject(b.threadId,open) : await open();
      statusCache.delete(project.repoId);
      notify({kind:'state'});return project;
    }
    case 'newThread': {
      const models=await currentModels();
      const {id:model}=requireModel(models,b.model ?? defaultModel(models));
      const mode=['plan','build','accept-edits'].includes(b.mode)?b.mode:'build';
      const auto=typeof b.auto==='boolean'?b.auto:mode==='build';
      const id=store.newThread(b.repoId,null,'新对话',model,mode,auto);
      notify({kind:'state'});return {id};
    }
    case 'rename': {
      store.thread(b.id);if(typeof b.title!=='string'||!b.title.trim()||b.title.length>240)throw Error('请输入 1 至 240 字的标题');
      store.set(b.id,{title:b.title.trim()});notify({kind:'state',threadId:b.id});chats.change(b.id);return {};
    }
    case 'history': return {sessions:await chats.catalog(b.repoId)};
    case 'importThread': {
      const list=await chats.catalog(b.repoId);
      const item=list.find(t=>(t.id||t.sessionId)===b.sessionId);
      if(!item)throw Error('所选对话不在这个仓库的 CLI 历史中');
      const id=store.newThread(b.repoId??null,b.sessionId,item.title||'导入的对话','');
      if(!b.repoId && item.cwd)chats.sessions.update(id,{importDir:item.cwd});
      try { await chats.load(id); }
      catch (e) {
        if (!(e instanceof ModelSelectionError)) throw e;
        chats.message(id,'notice',e.message);
      }
      notify({kind:'state'});return {id};
    }
    case 'configure': await chats.configure(b.id,b);return {};
    case 'children': return chats.children.action(b,chats.runtime(b.id).agent);
    case 'attention': return attention.handle(b);
    case 'schedules': return schedules.handle(b);
    case 'threadLibrary': return library.handle(b);
    case 'projectTools': {
      if(['switchBranch','createBranch'].includes(b.operation) && [...chats.live].some(([id,s])=>(s.busy||s.native||s.settingsBusy||chats.activeChildren(id))&&store.thread(id).repoId===b.repoId))throw Error('该项目还有会话正在工作，请等它结束再切换分支');
      return projects.handle(b);
    }
    case 'sessionSettings': return chats.sessionSettings(b.id,b);
    case 'queue': return chats.queueAction(b.id,b.op,b.key,b);
    case 'artifacts': return {files:await chats.sessions.artifacts(b.id)};
    case 'send': return chats.send(b.id,b);
    case 'stop': return chats.stop(b.id);
    case 'permission': await chats.answer(b.id,b.requestId,b.optionId);return {};
    case 'complete': return {paths:await repo.complete(cwd(),b.query||'')};
    case 'status': return getStatus(b.repoId);
    case 'diff': {const d=await repo.diff(cwd(),b.path);return {diff:d.patch,...await review.preview(cwd(),b.path,d.patch)};}
    case 'accept': case 'reject': {
      await review.decide(op,cwd(),b.path,b.token);statusCache.delete(b.repoId);notify({kind:'repo'});return {};
    }
    case 'suggest': return {message:await repo.suggestCommit(cwd(),b.paths)};
    case 'commit': case 'push': {
      const result=op==='push'?await repo.push(cwd()):await repo.commit(cwd(),{message:b.message,paths:b.paths});
      statusCache.delete(b.repoId);notify({kind:'repo'});return result;
    }
    case 'cliTools': return cliTools.handle(b);
    case 'commandStart': return commandPanels.start(b);
    case 'commandRead': return commandPanels.read(b);
    case 'commandInput': return commandPanels.input(b);
    case 'commandClose': return commandPanels.close(b);
    case 'accountUsage': return accountUsage.read();
    case 'nativeCreate': return cliTools.create(b);
    case 'nativeInput': return native.input(b) || {};
    case 'nativeResize': return native.resize(b) || {};
    case 'nativeClose': return native.close(b) || {};
    default: throw Error('未知操作');
  }
}
const server=http.createServer(async(req,res)=>{
  try {
    const host=req.headers.host?.toLowerCase();
    const url=new URL(req.url,'http://'+(host||'127.0.0.1:'+port));
    const name=url.pathname.slice(1)||'index.html';
    const isLocal=remote.isLocalOwner(req);
    if(req.method==='POST' && name==='api/bridge') {
      const supplied=String(req.headers['x-workbench-bridge-token']||'');
      const ok=supplied.length===bridgeTokenBuf.length && timingSafeEqual(Buffer.from(supplied,'utf8'),bridgeTokenBuf);
      if(!isLocal || !ok) return json(res,403,{error:'无效的桥接令牌'});
      const b=await body(req);
      let bridgeProjectPath=null;
      if(b.threadId) {
        try {
          const tRow=store.thread(b.threadId);
          if(tRow.repoId) bridgeProjectPath=store.repo(tRow.repoId).path;
        } catch {}
      }
      const memResult=memory.handleBridge(b.op,b.payload,{projectPath:bridgeProjectPath});
      if(memResult!==null) return json(res,200,memResult);
      return json(res,200,await accountSwitch.withAgentAccess(()=>mesh.handleBridge(b.op,b.payload,b.threadId)));
    }
    const crossNav=req.method==='GET' && ['index.html','pair','login'].includes(name);
    if(!remote.isAllowedHost(host) || !remote.isAllowedOrigin(req.headers.origin,host) || (req.headers['sec-fetch-site']==='cross-site' && !crossNav)) {
      return json(res,403,{error:'仅接受本机工作台或已开启远程控制页面的请求'});
    }
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('Cache-Control','no-store');
    const pairMeta=()=>({
      userAgent:req.headers['user-agent']||'',
      ip:String(req.headers['cf-connecting-ip']||req.headers['x-forwarded-for']||req.socket?.remoteAddress||'').split(',')[0].trim(),
      via:(remote.hasProxyHeaders(req) || remote.isTunnelHost(host)) ? 'tunnel' : 'lan',
      secure:remote.hasProxyHeaders(req) || req.headers['x-forwarded-proto']==='https' || remote.isTunnelHost(host),
    });
    if(remote.enabled) {
      if(req.method==='GET' && name==='pair') {
        try {
          const paired=remote.pair({code:url.searchParams.get('code')||'',...pairMeta()});
          res.writeHead(302,{'Set-Cookie':paired.cookie,'Location':'/'});res.end();return;
        } catch(e) {
          res.writeHead(302,{'Location':'/login?error='+encodeURIComponent(e.message||'配对失败')});res.end();return;
        }
      }
      if(req.method==='POST' && name==='api/remote/pair') {
        const b=await body(req);
        const paired=remote.pair({code:b.code||'',...pairMeta()});
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Set-Cookie':paired.cookie});
        res.end(JSON.stringify({ok:true,device:paired.device}));return;
      }
      if(req.method==='GET' && name==='login') {
        const buf=await readFile(path.join(root,'public','login.html'));
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(buf);return;
      }
      if(req.method==='GET' && ['login.js','style.css','manifest.json','icon.svg','icon-192.png','sw.js'].includes(name)) {
        const buf=await readFile(path.join(root,'public',name));
        const ext=path.extname(name);
        const headers={'Content-Type':ext==='.png'?mime[ext]:mime[ext]+'; charset=utf-8'};
        if(name==='sw.js') headers['Service-Worker-Allowed']='/';
        res.writeHead(200,headers);res.end(buf);return;
      }
      if(req.method==='GET' && name==='theme.svg') {
        res.setHeader('Content-Type',mime['.svg']);res.end(await readScene(url.searchParams.get('scheme')));return;
      }
    }
    const auth=remote.authenticate(req);
    if(!auth.ok) {
      if(!remote.enabled) return json(res,403,{error:'仅接受本机工作台页面的请求'});
      if(req.method==='GET' && !name.startsWith('api/') && (name==='index.html' || (req.headers.accept||'').includes('text/html'))) {
        res.writeHead(302,{'Location':'/login'});res.end();return;
      }
      return json(res,401,{error:auth.reason||'需要配对登录',authRequired:true});
    }
    if(req.method==='POST' && name==='api/remote/logout') {
      const clearCookie=remote.logout(req);
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Set-Cookie':clearCookie});
      res.end(JSON.stringify({ok:true}));return;
    }
    if(name==='api/notifications' && req.method==='POST') {
      return json(res,200,await notifications.handle(await body(req),{userAgent:req.headers['user-agent']||''}));
    }
    if(name==='api/remote') {
      if(!auth.local) return json(res,403,{error:'仅限电脑本机管理远程控制设置'});
      if(req.method==='GET') return json(res,200,await remote.status());
      if(req.method==='POST') return json(res,200,await remote.handle(await body(req)));
    }
    if(req.method==='GET' && name==='api/health') return json(res,200,{app:'antigravity-workbench'});
    if(req.method==='GET' && name==='api/events') {
      res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive'});
      res.write(': connected\n\n');
      const meta={local:Boolean(auth.local),sessionId:auth.sessionId||null};
      events.set(res,meta);
      const heartbeat=setInterval(()=>res.write(': heartbeat\n\n'),20000);
      res.on('close',()=>{clearInterval(heartbeat);events.delete(res);});return;
    }
    if(req.method==='GET' && name==='api/nativeStream') return native.stream({id:url.searchParams.get('id')},res);
    if(req.method==='GET' && name==='api/state') {
      const info=await discover();
      const repos=store.repos();
      return json(res,200,{...info,isLocal:Boolean(auth.local),remote:remote.summary(),memory:memory.summary(repos),asr:localAsr.status(),notifications:notifications.summary(),mcp:withChecks(info.mcp).map(m=>{
        const key=m.name.toLowerCase(), matches=[...chats.mcpCalls].filter(([k])=>k===key||k.startsWith('mcp_'+key+'_'));
        const state=matches.at(-1)?.[1];
        return state?{...m,status:({completed:'最近调用成功',failed:'最近调用失败',in_progress:'正在调用'})[state]}:m;
      }),repos,threads:mesh.enrichThreads(library.threads()),pendingApprovals:[...chats.live.values()].reduce((sum,s)=>sum+s.permissions.size,0)});
    }
    if(req.method==='GET' && name==='api/messageFile') return await serveMessageFile(req,res,url.searchParams,store,row=>chats.workspace(row));
    if(req.method==='GET' && name==='api/artifact') {
      const row=store.thread(url.searchParams.get('id')), file=url.searchParams.get('file')||'';
      if(!/^[a-f\d-]{36}$/i.test(row.sessionId||'') || !/^[\p{L}\p{N} _.-]+\.md$/u.test(file))throw Error('无效的计划文档');
      const dir=path.join(os.homedir(),'.gemini','antigravity-cli','brain',row.sessionId);
      const target=path.join(dir,file);
      if((await realpath(target)).toLowerCase()!==target.toLowerCase()) throw Error('文档路径发生变化');
      res.setHeader('Content-Type','text/plain; charset=utf-8');res.end(await readFile(target));return;
    }
    if(req.method==='GET' && name==='api/thread') return json(res,200,chats.view(url.searchParams.get('id')));
    if(req.method==='POST' && name.startsWith('api/')) return json(res,200,await action(name.slice(4),await body(req)));
    if(req.method==='GET') {
      const file=staticFiles.has(name)?path.join(root,'public',name):name.startsWith('vendor/') && Object.hasOwn(vendor,name.slice(7))?path.join(root,'node_modules',vendor[name.slice(7)]):null;
      if(file) {
        const buf=await readFile(file);
        const ext=path.extname(name);
        const headers={'Content-Type':ext==='.png'?mime[ext]:mime[ext]+'; charset=utf-8'};
        if(name==='sw.js') headers['Service-Worker-Allowed']='/';
        res.writeHead(200,headers);res.end(buf);return;
      }
    }
    json(res,404,{error:'页面不存在'});
  } catch(e) {
    if(!res.headersSent) json(res,400,{error:e.message||String(e)});else res.end();
  }
});
function openBrowser() {
  const child=spawn('rundll32.exe',['url.dll,FileProtocolHandler','http://localhost:'+port],{windowsHide:true,detached:true,stdio:'ignore'});child.unref();
}
server.on('error',async e=>{
  if(e.code==='EADDRINUSE' && process.argv.includes('--open')) {
    const other=await fetch('http://127.0.0.1:'+port+'/api/health').then(r=>r.json()).catch(()=>({}));
    if(other.app==='antigravity-workbench'){openBrowser();store.close();return;}
  }
  console.error(e.code==='EADDRINUSE'?'端口 '+port+' 已被占用。':e.message);process.exitCode=1;
});
const listenHost=process.env.WORKBENCH_HOST || '0.0.0.0';
server.listen(port,listenHost,()=>{schedules.start();remote.restore();console.log('Antigravity 工作台  http://localhost:'+port);if(process.argv.includes('--open'))openBrowser();});
async function close(){autoTitler.close();notifications.close();localAsr.close();remote.close();schedules.close();await accountSwitch.close();chats.close();await commandPanels.dispose();await Promise.all([native.dispose(),accountUsage.close()]);for(const res of events.keys())res.end();server.closeAllConnections();server.close(()=>process.exit(0));}
process.on('SIGINT',close);process.on('SIGTERM',close);
