import { randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ChildSessions } from './child-sessions.mjs';
import { captureReplay, replayKey } from './native-replay.mjs';
import { Agent } from './acp.mjs';
import { SessionTools } from './session-tools.mjs';
import {currentModels} from './local.mjs';
import {applyModel, confirmModel, ModelSelectionError, optionValues, requireModel} from './model-catalog.mjs';

const reason = e => e?.message || String(e);
const projectPlanGuide = '工作台指引（规划模式）：工作目录已经设定。请根据用户实际提出的问题作答。对于问候、闲聊和无需本地资料的问题，直接用文字回复，无需检查项目或列举目录。只有任务确实需要查看项目时，才使用会话提供的专用只读目录、文件读取或搜索工具。不要用终端命令或脚本代替这些工具。';
const afterPlanRefusal = '刚才的工具请求被工作台的规划模式拒绝。请继续回答用户上一条消息。问候和普通对话请直接回复。确需查看文件时，请使用会话提供的专用只读目录、文件读取或搜索工具；不要改用命令、脚本或写入工具。若缺少必要信息，请在回复中说明。';

function withPlanGuide(blocks) {
  const [first,...rest]=blocks;
  if (first?.type==='text') return [{...first,text:projectPlanGuide+'\n\n'+first.text},...rest];
  return [{type:'text',text:projectPlanGuide},...blocks];
}

function isCommandRequest(name,input) {
  return name==='run_command' || Object.keys(input || {}).some(key => /^(command(line)?|cmd|argv|script)$/i.test(key));
}

function planCanReview(call, announced) {
  if (!['read','search','think'].includes(call?.kind)) return false;
  // Permission frames may omit the name/input from the preceding tool_call.
  // Use that information only to deny, never to infer permission from a label.
  if (announced?.kind && !['read','search','think'].includes(announced.kind)) return false;
  return !isCommandRequest(call.name,call.rawInput) && !isCommandRequest(announced?.name,announced?.input);
}

function combinedUsage(first, second) {
  const total = {...first,...second};
  for (const [key,value] of Object.entries(second)) {
    if (key.endsWith('Tokens') && Number.isFinite(first?.[key]) && Number.isFinite(value)) total[key] += first[key];
  }
  return total;
}
export class Chats {
  constructor(store, emit, review, AgentType=Agent, models=currentModels) {
    this.models=models;
    this.store=store; this.emit=emit; this.review=review; this.AgentType=AgentType;
    this.live=new Map();
    this.mcpCalls=new Map();
    this.sessions=new SessionTools(store);
    this.children=new ChildSessions(store);
  }
  runtime(id) {
    if (!this.live.has(id)) {
      this.store.thread(id);
      this.live.set(id,{queue:[], busy:false, settingsBusy:false, permissions:new Map(), tools:new Map(), commands:[], suppress:false, token:0, edits:new Map(), steerCount:0, activePrompts:[], aside:null, asideAgent:null});
    }
    return this.live.get(id);
  }
  change(id,kind='thread') { this.emit({kind,threadId:id}); }
  activeChildren(id) {
    const agent=this.live.get(id)?.agent;
    return !!agent?.childStatus && this.children.action({id,op:'list'},agent).items.some(c=>c.live&&c.state?.state==='running');
  }
  view(id) {
    const s=this.runtime(id);
    const {nativeBaseline,...details}=this.sessions.details(id);
    const mesh=this.mesh ? { ...this.mesh.meta(id), children: this.mesh.childrenOf(id) } : null;
    return {...this.store.thread(id),details,mesh,native:!!s.native,settingsBusy:s.settingsBusy,childrenRunning:this.activeChildren(id),queued:this.sessions.queue(id),messages:this.store.messages(id),busy:s.busy,steering:s.steerCount>0,steerCount:s.steerCount||0,aside:s.aside||null,permissions:[...s.permissions.values()].map(p=>p.view),commands:s.commands,options:s.info?.configOptions||[]};
  }
  message(id,type,text,extra={}) {
    const s=this.runtime(id);
    const item={id:randomUUID(),type,text,...extra};
    this.store.saveMessage(id,item);
    s.chunk=null;
    this.change(id);
    return item;
  }
  update(id,u) {
    const s=this.runtime(id);
    if(u.sessionUpdate==='usage_update') {
      this.sessions.update(id,{context:{used:u.used,size:u.size,cost:u.cost}});
      this.change(id);return;
    }
    if (u.sessionUpdate==='available_commands_update') { s.commands=u.availableCommands||[]; this.change(id); return; }
    if (u.sessionUpdate==='config_option_update' && s.info) { s.info.configOptions=u.configOptions; return; }
    if (s.suppress || (u.sessionUpdate==='user_message_chunk' && s.inPrompt)) return;
    const type={agent_message_chunk:'text',agent_thought_chunk:'thought',user_message_chunk:'user'}[u.sessionUpdate];
    if (type && u.content?.type==='text') {
      if (type==='text' && s.reply && u.content.text?.trim()) {
        s.reply.visible=true;
        s.reply.awaitingAfterDenial=false;
      }
      if (s.chunk?.type!==type || (u.messageId && s.chunk?.acpMessageId && s.chunk.acpMessageId!==u.messageId)) {
        s.chunk={id:randomUUID(),type,text:'',...(u.messageId?{acpMessageId:u.messageId}:{})};
      } else if (u.messageId && !s.chunk.acpMessageId) {
        s.chunk.acpMessageId=u.messageId;
      }
      s.chunk.text+=u.content.text;
      this.store.saveMessage(id,s.chunk); this.change(id);
    } else if (['tool_call','tool_call_update'].includes(u.sessionUpdate)) {
      this.tool(id,u);
    } else if (u.sessionUpdate==='plan' && u.entries?.length) {
      this.sessions.update(id,{plan:u.entries});
      this.message(id,'notice',u.entries.map(e=>(e.status==='completed'?'✓ ':'· ')+e.content).join('\n'));
    }
  }
  tool(id,u) {
    const s=this.runtime(id);
    const old=s.tools.get(u.toolCallId) || {id:randomUUID(),type:'tool',started:Date.now(),text:''};
    const tool={...old,name:u.name||old.name,title:(u.name && u.title && !u.title.toLowerCase().includes(u.name.toLowerCase()) ? u.name+' · '+u.title : u.title)||old.title||u.kind||'调用工具',status:u.status||old.status||'pending',elapsed:Date.now()-old.started};
    if (!tool.kind && u.kind) tool.kind=u.kind;
    if (u.rawInput!==undefined) tool.input=u.rawInput;
    if (u.content?.some(part=>part.type==='diff')) tool.output={result:u.rawOutput,changes:u.content};
    else if(u.rawOutput!==undefined || u.content?.length) tool.output=u.rawOutput??u.content;
    s.tools.set(u.toolCallId,tool);
    const named=((u.name||'')+' '+tool.title+' '+(u.rawInput?.toolName||'')).match(/\bmcp__([\w.-]+?)__/i);
    const rawName=(u.name||old.name||'').toLowerCase();
    if(rawName.startsWith('mcp_') || named) {
      const source=named?.[1]||rawName;
      if(['in_progress','failed','completed'].includes(tool.status)) {
        this.mcpCalls.set(source,tool.status);this.change(id,'state');
      }
    }
    this.store.saveMessage(id,tool);
    s.chunk=null; this.change(id);
    const {repoId}=this.store.thread(id);
    if(repoId) this.review.event(this.store.repo(repoId).path,s,u,tool);
  }
  async permission(id,params,source) {
    const s=this.runtime(id), row=this.store.thread(id);
    const options=params.options || [];
    const denied={outcome:'cancelled'};
    if (s.stopping || s.suppress || (!s.busy && !source) || source?.signal?.aborted) return denied;
    if(row.mode==='plan' && !planCanReview(params.toolCall,!source && s.tools.get(params.toolCall?.toolCallId))) {
      if (!source && s.reply) s.reply.awaitingAfterDenial=true;
      this.message(id,'notice','规划模式已拒绝这次工具调用：'+(params.toolCall?.title || '工具请求'));
      const reject=!source && options.find(o=>o.kind==='reject_once' && typeof o.optionId==='string' && o.optionId);
      if (reject && options.filter(o=>o.optionId===reject.optionId).length===1) return {outcome:'selected',optionId:reject.optionId};
      return denied;
    }
    const allow=options.find(o=>o.kind==='allow_once') || options.find(o=>o.kind==='allow_always');
    if(row.mode!=='plan' && row.auto && allow) {
      if(row.repoId) await this.review.before(this.store.repo(row.repoId).path,s,params.toolCall||{});
      return {outcome:'selected',optionId:allow.optionId};
    }
    const requestId=randomUUID();
    const view={id:requestId,title:params.toolCall?.title || '工具请求许可',input:params.toolCall?.rawInput,options};
    // Keep "always allow" out of read-only plan mode, but offer it in manual execution modes.
    if (row.mode==='plan') view.options=view.options.filter(o=>o.kind!=='allow_always');
    if (!view.options.some(o=>o.kind?.startsWith('reject'))) view.options.push({optionId:'cancel',name:'拒绝',kind:'reject_once'});
    if(!source && (params.toolCall?.rawInput!==undefined || params.toolCall?.content))this.tool(id,params.toolCall);
    return new Promise(resolve=>{
      s.permissions.set(requestId,{view,resolve,source,call:params.toolCall||{}});
      source?.signal?.addEventListener('abort',()=>{if(s.permissions.delete(requestId)){resolve(denied);this.change(id);}}, {once:true});
      this.emit({kind:'approval',threadId:id,title:row.title});
      this.change(id);
    });
  }
  async answer(id,requestId,optionId) {
    const s=this.runtime(id), p=s.permissions.get(requestId);
    if (!p) throw Error('这个请求已经结束');
    const option=p.view.options.find(o=>o.optionId===optionId);
    if(!option) throw Error('无效的许可选项');
    if (!p.source && s.reply && (optionId==='cancel' || option.kind?.startsWith('reject'))) s.reply.userDeclined=true;
    s.permissions.delete(requestId);this.change(id,'permissionChanged');
    try {
      const {repoId}=this.store.thread(id);
      if(repoId && option.kind?.startsWith('allow')) await this.review.before(this.store.repo(repoId).path,s,p.call);
      p.resolve(optionId==='cancel'?{outcome:'cancelled'}:{outcome:'selected',optionId});
    } catch(e) { p.resolve({outcome:'cancelled'}); throw e; }
    finally { this.change(id); }
  }
  rejectPending(s,keepChildren=false) {
    for(const [key,p] of s.permissions){if(keepChildren && p.source)continue;s.permissions.delete(key);p.resolve({outcome:'cancelled'});}
  }
  async takeNative(id) {
    this.threadLibrary?.assertNativeReady(id);
    const s=this.runtime(id);
    if(s.native||s.busy||s.settingsBusy||this.activeChildren(id)) throw Error('请先结束这条对话或子会话正在进行的操作');
    s.settingsBusy=true;
    try {
      let row=this.store.thread(id);
      if(!row.sessionId || this.sessions.details(id).nativeBaseline) await this.connect(id,row);
      row=this.store.thread(id);
      if(s.agent) await s.agent.close();
      const capture=captureReplay();
      const probe=new this.AgentType({cwd:this.workspace(row),args:['acp',...this.sessions.args(id)],onUpdate:capture.update,onPermission:async()=>({outcome:'cancelled'}),onExit:()=>{}});
      try {await probe.open(row.sessionId);} finally {await probe.close();}
      this.sessions.update(id,{nativeBaseline:capture.items.map(replayKey)});
      s.native=true;
      return {cwd:this.workspace(row),sessionId:row.sessionId,model:row.model,mode:row.mode,auto:row.auto,args:this.sessions.args(id)};
    } finally {s.settingsBusy=false;this.change(id);}
  }
  async releaseNative(id) {
    const s=this.runtime(id);
    if(!s.native||this.closed)return;
    s.native=false;s.settingsBusy=true;
    try {await this.connect(id);}
    catch(e){this.message(id,'notice','原生会话的记录暂时无法同步。下次连接会重试。'+reason(e));}
    finally {s.settingsBusy=false;this.change(id);}
  }
  finishReplay(id,baseline,items) {
    let offset=0;
    while(offset<baseline.length && offset<items.length && baseline[offset]===replayKey(items[offset]))offset++;
    const db=this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if(offset<baseline.length)this.message(id,'notice','原生 CLI 更改了对话历史。上方保留原记录，接下来沿 CLI 当前的对话继续。');
      for(const item of items.slice(offset))this.store.saveMessage(id,{...item,id:randomUUID()});
      this.sessions.update(id,{nativeBaseline:null});
      db.exec('COMMIT');
    } catch(e){db.exec('ROLLBACK');throw e;}
  }
  async connect(id,row=this.store.thread(id)) {
    const s=this.runtime(id);
    if(s.agent && s.info) {
      await this.apply(row,s.agent,s.info);
      return s.info;
    }
    const baseline=this.sessions.details(id).nativeBaseline;
    let capture=baseline ? captureReplay() : null;
    const mcpServers=this.mcpServersForThread ? this.mcpServersForThread(id,row) : [];
    const agent=new this.AgentType({cwd:this.workspace(row),args:['acp',...this.sessions.args(id)],mcpServers,onUpdate:u=>{
      if(capture && !['usage_update','available_commands_update','config_option_update'].includes(u.sessionUpdate)) capture.update(u);
      else this.update(id,u);
    },onChild:event=>{this.children.record(id,event);this.change(id);},onPermission:(p,source)=>this.permission(id,p,source),onExit:()=>{
      if(s.agent===agent) { s.agent=null; s.info=null; this.rejectPending(s); this.change(id); }
    }});
    s.agent=agent;
    const existing=this.store.messages(id);
    s.suppress=Boolean(row.sessionId && existing.some(m=>m.type==='user'||m.type==='text'));
    try {
      const info=await agent.open(row.sessionId||undefined);
      if(s.agent!==agent) throw Error('连接已停止');
      s.info=info;
      if(!row.sessionId) this.store.set(id,{sessionId:info.sessionId});
      // An imported CLI session has no saved Workbench choice yet.
      if (row.sessionId && row.model === '') {
        const model = info.models?.currentModelId;
        if (!model) throw new ModelSelectionError('agy 没有报告导入会话的型号，请手动选择模型。');
        this.store.set(id,{model});
        row={...row,model};
      }
      await this.apply(row,agent,info);
      if(capture)this.finishReplay(id,baseline,capture.items);
      capture=null;
      return info;
    } catch(e) { agent.close(); if(s.agent===agent) {s.agent=null;s.info=null;} throw e; }
    finally { s.suppress=false; s.chunk=null; }
  }
  async apply(row,agent,info) {
    const selection=requireModel(await this.models(), row.model);
    await applyModel(agent,info,selection);
    const modeOpt=info.configOptions?.find(c=>c.category==='mode'||c.id==='mode');
    const modes=[...optionValues(modeOpt).map(x=>({id:x.value,name:x.name})),...(info.modes?.availableModes||[])];
    const ids=row.mode==='plan'?['plan','planning']:row.mode==='accept-edits'?['accept-edits','default','ask','build','normal']:['default','ask','build','normal','accept-edits'];
    const mode=ids.map(v=>modes.find(m=>m.id===v)).find(Boolean);
    if(!mode) throw Error('当前 agy 会话没有提供可确认的'+(row.mode==='plan'?'规划':'执行')+'模式。');
    if(modeOpt && optionValues(modeOpt).some(v=>v.value===mode.id)) {
      if(modeOpt.currentValue!==mode.id) await agent.configure(modeOpt.id,mode.id);
    } else await agent.setMode(mode.id);
    confirmModel(info,selection.id);
  }
  async attachProject(id,openProject) {
    const row=this.store.thread(id), s=this.runtime(id);
    if(row.repoId) throw Error('这条对话已经有项目了');
    if(s.native)throw Error('这条对话正在原生 CLI 中使用');
    if(s.busy || s.settingsBusy || this.activeChildren(id)) throw Error('等当前回复和子任务结束，或点停止后再选项目');
    s.settingsBusy=true;
    try {
      const project=await openProject();
      if(row.sessionId) {
        // agy opens tools relative to the process workspace. Resume the same
        // conversation in a new process rooted in the selected directory.
        if(s.agent) await s.agent.close();
        await this.connect(id,{...row,repoId:project.repoId});
      }
      this.store.set(id,{repoId:project.repoId});
      this.change(id,'state');
      return project;
    } catch(e) {
      if(s.agent)await s.agent.close();
      throw e;
    } finally {s.settingsBusy=false;this.change(id);}
  }
  async configure(id,settings) {
    const s=this.runtime(id), row=this.store.thread(id);
    if(s.native)throw Error('这条对话正在原生 CLI 中使用');
    if(s.busy || s.settingsBusy || this.activeChildren(id)) throw Error('请先停止当前步骤或子任务，再切换设置');
    s.settingsBusy=true;
    try {
      const changes={};
      if(settings.model!==undefined) {
        changes.model=requireModel(await this.models(),settings.model).id;
      }
      if(settings.mode!==undefined) {
        if(!['plan','build','accept-edits'].includes(settings.mode)) throw Error('请选择自由、自动改文件、逐步审批或规划模式');
        changes.mode=settings.mode;
      }
      if(settings.auto!==undefined) changes.auto=settings.auto===true;
      if (s.agent && s.info) {
        try { await this.apply({...row,...changes},s.agent,s.info); }
        catch(e) {s.agent.close();s.agent=null;s.info=null;throw e;}
      }
      this.store.set(id,changes);this.change(id);
    } finally {s.settingsBusy=false;}
  }
  async blocks(row,text,files,images,attachments=[]) {
    const blocks=[];
    if(typeof text!=='string' || text.length>200000) throw Error('消息过长');
    if(!Array.isArray(files)||files.length>32||!Array.isArray(images)||images.length>8||!Array.isArray(attachments)||attachments.length>8) {
      throw Error('一次最多附上 32 个路径、8 张图片和 8 个拖入附件');
    }
    for(const item of files) {
      if(typeof item!=='string') throw Error('无效路径');
      if(!row.repoId && !path.isAbsolute(item))throw Error('请先选项目，或添加文件的完整路径');
      const file=await realpath(path.isAbsolute(item)?item:path.resolve(this.store.repo(row.repoId).path,item));
      const f=await stat(file);
      if(!f.isDirectory()&&!f.isFile()) throw Error('请选择普通文件或文件夹');
      blocks.push({type:'text',text:'用户选作上下文的本地'+(f.isDirectory()?'目录':'文件')+'：'+file});
    }
    for(const img of images) {
      if(!['image/png','image/jpeg','image/webp','image/gif'].includes(img.mimeType)|| typeof img.data!=='string' || !/^[a-zA-Z0-9+/]+=*$/.test(img.data)||img.data.length>12*1024*1024) throw Error('图片格式或大小不支持');
      blocks.push({type:'image',mimeType:img.mimeType,data:img.data});
    }
    for(const att of attachments) {
      if(!att || typeof att!=='object') throw Error('无效附件');
      const name=String(att.name||'附件').replace(/[\x00-\x1f]/g,'').slice(0,120) || '附件';
      const mime=String(att.mimeType||'').toLowerCase();
      if(att.kind==='text' && typeof att.text==='string') {
        if(att.text.length>512*1024) throw Error('文本附件过大（上限 512KB）：'+name);
        blocks.push({type:'text',text:'用户拖入的文件「'+name+'」：\n```\n'+att.text+'\n```'});
      } else if(mime==='application/pdf') {
        if(typeof att.data!=='string' || !/^[a-zA-Z0-9+/]+=*$/.test(att.data) || att.data.length>20*1024*1024) throw Error('PDF 大小或格式不支持：'+name);
        blocks.push({type:'resource',resource:{uri:'attachment://'+encodeURIComponent(name),mimeType:'application/pdf',blob:att.data}});
      } else if(/^audio\/(wav|mpeg|mp3|ogg|webm|mp4|flac|aac|x-wav)$/i.test(mime)) {
        if(typeof att.data!=='string' || !/^[a-zA-Z0-9+/]+=*$/.test(att.data) || att.data.length>16*1024*1024) throw Error('音频大小或格式不支持：'+name);
        blocks.push({type:'audio',mimeType:mime==='audio/mp3'?'audio/mpeg':mime,data:att.data});
      } else {
        throw Error('暂不支持此拖入文件类型：'+name);
      }
    }
    if(text.trim()) blocks.unshift({type:'text',text});
    if(!blocks.length) throw Error('请先输入消息');
    return blocks;
  }
  async send(id,input) {
    const row=this.store.thread(id),s=this.runtime(id);
    if(s.native) throw Error('请先结束这条对话的原生终端，工作台会恢复聊天');
    if(s.settingsBusy) throw Error('正在切换设置，请稍后发送');
    if(this.sessions.details(id).nativeBaseline)await this.load(id);
    const text=(input.text||'').trim();
    const attachments=Array.isArray(input.attachments)?input.attachments:[];
    const attachmentNames=attachments.map(a=>String(a?.name||'附件'));
    const fromThread=input.fromThread && typeof input.fromThread==='object' ? input.fromThread : null;
    const extraMeta={files:input.files||[],images:input.images||[],imageCount:input.images?.length||0,attachmentNames,...(fromThread?{fromThread}:{})};
    const blocks=await this.blocks(row,text,input.files||[],input.images||[],attachments);
    if(s.native || s.settingsBusy || this.store.thread(id).repoId!==row.repoId) throw Error('正在接入项目，请稍后发送');
    if(input.delivery==='queue' && s.busy) {
      const queueId=this.sessions.enqueue(id,{text,files:input.files||[],images:input.images||[],attachments,...(fromThread?{fromThread}:{})});
      s.runQueue=true;this.change(id);
      return {queued:true,queueId};
    }
    if(row.title==='新对话') {
      const initialTitle=(text||attachmentNames[0]||'附件对话').slice(0,45);
      this.store.set(id,{title:initialTitle});
      this.change(id,'state');
      if(this.autoTitler && text && !text.startsWith('/')) {
        const projectName=row.repoId ? this.store.repo(row.repoId).name : '';
        this.autoTitler.schedule({threadId:id,text,initialTitle,projectName});
      }
    }
    if(s.busy) {
      const delivery=input.delivery||'steer';
      if(delivery==='interrupt') {
        this.message(id,'user',text,extraMeta);
        s.queue.push({blocks,text,imageCount:input.images?.length||0});
        this.interrupt(id);
        return {interrupted:true};
      }
      // Mid-turn steering: inject directly into the running ACP turn without canceling in-flight work.
      if(s.inPrompt && s.agent && typeof s.agent.steer==='function' && !s.stopping) {
        if((input.images?.length||0) && !s.info?.capabilities?.promptCapabilities?.image) {
          throw Error('这个 agy 会话未声明支持图片输入');
        }
        this.message(id,'user',text,{steered:true,...extraMeta});
        const guide=row.repoId && row.mode==='plan' && !text.startsWith('/');
        const payload=guide ? withPlanGuide(blocks) : blocks;
        s.steerCount=(s.steerCount||0)+1;
        const promise=s.agent.steer(payload);
        promise.catch(()=>{});
        s.activePrompts.push({promise,blocks,text,imageCount:input.images?.length||0,steered:true});
        this.change(id);
        return {steered:true};
      }
      this.message(id,'user',text,{steered:true,...extraMeta});
      s.queue.push({blocks,text,imageCount:input.images?.length||0});
      this.change(id);
      return {queued:true};
    }
    const userMsg=this.message(id,'user',text,extraMeta);
    if(this.checkpoints) await this.checkpoints.capture(id,userMsg.id,row.repoId?this.store.repo(row.repoId).path:null).catch(()=>{});
    s.queue.push({blocks,text,imageCount:input.images?.length||0});
    this.drain(id).catch(e=>this.message(id,'notice',reason(e)));
    return {};
  }
  interrupt(id) {
    const s=this.runtime(id);
    s.stopping=true; this.rejectPending(s);
    if(s.inPrompt && !s.cancelSent) {
      s.cancelSent=true;
      try {Promise.resolve(s.agent?.cancel()).catch(()=>{});}catch{}
    }
    if(!s.timer && s.busy) s.timer=setTimeout(()=>{
      if(s.busy && s.stopping) { s.agent?.close(); this.message(id,'notice','agy 未及时回应，已关闭本次连接。继续发送时将恢复原对话。'); }
    },5500);
    this.change(id);
  }
  stop(id) {const s=this.runtime(id);s.queue=[];s.runQueue=false;if(s.busy)this.interrupt(id);else if(this.activeChildren(id)){s.agent.cancel();this.rejectPending(s);this.change(id);}return {};}
  async drain(id) {
    const s=this.runtime(id);
    s.busy=true; this.change(id); this.change(id,'state');
    let wasStopped=false;
    try {
      while(s.queue.length || s.runQueue) {
        if(!s.queue.length) {
          const job=this.sessions.peek(id);
          if(!job)break;
          const row=this.store.thread(id);
          const blocks=await this.blocks(row,job.text,job.files,job.images,job.attachments||[]);
          if(!s.runQueue)break;
          if(s.queue.length||this.sessions.peek(id)?.id!==job.id)continue;
          this.sessions.remove(id,job.id);
          this.message(id,'user',job.text,{files:job.files,images:job.images,imageCount:job.images.length,attachmentNames:(job.attachments||[]).map(a=>a.name),...(job.fromThread?{fromThread:job.fromThread}:{})});
          s.queue.push({text:job.text,blocks,imageCount:job.images.length});
        }
        const waiting=s.queue.splice(0);
        const next=waiting.length===1 ? waiting[0] : {
          text:waiting.map(x=>x.text).join('\n\n'),
          blocks:waiting.flatMap(x=>x.blocks),
          imageCount:waiting.reduce((n,x)=>n+x.imageCount,0)
        };
        s.stopping=false; s.cancelSent=false; s.inPrompt=false; s.chunk=null;
        try {
          const info=await this.connect(id);
          if(s.stopping) continue;
          if(next.imageCount && !info.capabilities?.promptCapabilities?.image) throw Error('这个 agy 会话未声明支持图片输入');
          const slash=next.text.match(/^\/(compact|review|pr)(?:\s|$)/)?.[1];
          if(slash && !s.commands.some(c=>c.name===slash)) {
            if(slash==='compact') throw Error('当前图形接口未提供 /compact。请在原生 CLI 中使用该命令。');
            if(slash==='pr' && this.store.thread(id).mode==='plan') throw Error('创建 PR 需要先切换到执行模式');
            next.blocks[0]={type:'text',text:({review:'审查当前仓库改动，按严重程度列出文件、行号和原因。请只读并勿修改文件。',pr:'根据当前仓库和差异，用现有 GitHub 工具创建拉取请求，提交和推送等操作按当前审批设置执行。'})[slash]+'\n'+next.text.slice(slash.length+1).trim()};
          }
          const row=this.store.thread(id);
          if(row.repoId) {
            const cwd=this.store.repo(row.repoId).path;
            // ACP new/load already carries cwd. A second user text block here
            // makes the workspace look like the latest task, even for a greeting.
            await this.review.begin(cwd,s);
          }
          if(s.stopping) continue;
          s.inPrompt=true;
          s.steerCount=0;
          s.activePrompts=[];
          const agent=s.agent;
          const reply=s.reply={visible:false,awaitingAfterDenial:false,userDeclined:false};
          const guide=row.repoId && row.mode==='plan' && !next.text.startsWith('/');
          const dispatch=blocks=>{
            confirmModel(info,row.model);
            return agent.prompt(blocks);
          };
          const prompt=blocks=>dispatch(guide ? withPlanGuide(blocks) : blocks);
          let outboundBlocks=next.blocks;
          const projectPath=row.repoId ? this.store.repo(row.repoId).path : null;
          const memKey=projectPath ? 'project:'+projectPath.toLowerCase() : 'global';
          const prevMemKey=s.memoryInjectedKey ?? this.sessions.details(id).memoryInjectedKey ?? (this.sessions.details(id).memoryInjected ? 'global' : null);
          const injectMem=Boolean(this.memory?.autoInjectEnabled(projectPath) && prevMemKey!==memKey && !next.text.startsWith('/'));
          if(injectMem) {
            const briefing=this.memory.buildBriefing({projectPath});
            if(briefing) {
              outboundBlocks=[{type:'text',text:briefing},...next.blocks];
              s.memoryInjectedKey=memKey;
              this.sessions.update(id,{memoryInjected:true,memoryInjectedKey:memKey});
            }
          }
          const pending=this.threadLibrary ? this.threadLibrary.prompt(id,outboundBlocks,prompt) : prompt(outboundBlocks);
          pending.catch(()=>{});
          s.activePrompts.push({promise:pending,steered:false});
          next.onDispatched?.();
          let answer=null, totalUsage=null;
          while(s.activePrompts.length) {
            const current=s.activePrompts.shift();
            try {
              const res=await current.promise;
              if(res?.usage) totalUsage=totalUsage ? combinedUsage(totalUsage,res.usage) : res.usage;
              answer=res;
            } catch(err) {
              if(current.steered && !s.stopping && !this.closed && s.agent===agent) {
                // Peer rejected concurrent steering; run the message immediately as the next turn.
                s.queue.push({blocks:current.blocks,text:current.text,imageCount:current.imageCount});
                continue;
              }
              throw err;
            }
          }
          const saveUsage=usage=>this.sessions.update(id,{usage:{...usage,model:row.model,at:Date.now()}});
          if(totalUsage)saveUsage(totalUsage);
          if(reply.awaitingAfterDenial && !reply.userDeclined && answer?.stopReason==='end_turn' &&
              !this.closed && !s.stopping && s.agent===agent) {
            // One continuation on the same native session; the original request,
            // attachments and tool results are already there. Do not replay actions.
            const firstUsage=totalUsage;
            answer=await dispatch([{type:'text',text:afterPlanRefusal}]);
            if(answer?.usage)saveUsage(firstUsage ? combinedUsage(firstUsage,answer.usage) : answer.usage);
          }
          if(s.stopping) { wasStopped=true; this.message(id,'notice','已停止本轮，保留对话和已经落盘的改动。'); }
          else if(answer?.stopReason==='cancelled') this.message(id,'notice','agy 已中止本轮回复。');
          else if(answer?.stopReason && answer.stopReason!=='end_turn') this.message(id,'notice','本轮结束 · '+answer.stopReason);
          else if(reply.awaitingAfterDenial) this.message(id,'notice','工具调用被规划模式拒绝后，agy 已结束本轮，没有继续给出文字回复。');
          else if(row.mode==='plan' && !next.text.startsWith('/') && !reply.visible) this.message(id,'notice','agy 已结束本轮，没有返回可见文字回复。');
        } catch(e) { this.message(id,'notice',reason(e)); }
        finally {
          clearTimeout(s.timer);s.timer=null;s.inPrompt=false;s.reply=null;s.steerCount=0;s.activePrompts=[];this.rejectPending(s,true);
          const {repoId}=this.store.thread(id);
          if(repoId) await this.review.end(this.store.repo(repoId).path,s);
          for(const item of s.tools.values()) {
            if(['pending','in_progress'].includes(item.status)) {item.status=s.stopping?'cancelled':'ended';this.store.saveMessage(id,item);}
          }
          s.tools.clear();s.chunk=null;
        }
      }
    } finally {
      s.busy=false;s.runQueue=false;s.stopping=false;
      this.change(id);this.change(id,'state');this.change(id,'repo');
      this.emit({kind:'finished',threadId:id,title:this.store.thread(id).title});
      if(!wasStopped && !this.closed) this.mesh?.onThreadFinished(id);
    }
  }
  async queueAction(id,op,key,payload={}) {
    const s=this.runtime(id);
    if(op==='remove')this.sessions.remove(id,key);
    else if(op==='edit')this.sessions.updateQueued(id,key,payload.text);
    else if(op==='sendNow') {
      const item=this.sessions.getQueued(id,key);
      if(!item)throw Error('这条消息已出队');
      this.sessions.remove(id,key);
      await this.send(id,{text:item.text,files:item.files||[],images:item.images||[],delivery:'steer'});
      return {sent:true};
    }
    else if(op==='resume') {
      if(s.native||s.settingsBusy)throw Error('当前会话暂时不可接收消息');
      s.runQueue=true;
      if(!s.busy)this.drain(id).catch(e=>this.message(id,'notice',reason(e)));
    } else throw Error('无效的排队操作');
    this.change(id);return {};
  }
  async asideInline(id, inputText) {
    const text = typeof inputText === 'string' ? inputText.trim() : '';
    if (!text || text.length > 200000) throw Error('请输入 1 至 200000 字的旁问问题');
    const row = this.store.thread(id), s = this.runtime(id);
    await this.closeAside(id);
    const asideId = randomUUID();
    s.aside = { id: asideId, question: text, text: '', status: 'running', error: '' };
    this.change(id);
    const runAside = async () => {
      let agent;
      try {
        let forkedSessionId;
        if (s.agent?.canFork && row.sessionId) {
          try {
            const forked = await s.agent.fork({ cwd: this.workspace(row) });
            if (forked?.sessionId) forkedSessionId = forked.sessionId;
          } catch { /* Fall back to lightweight read-only snapshot */ }
        }
        if (s.aside?.id !== asideId) return;
        agent = new this.AgentType({
          cwd: this.workspace(row),
          args: ['acp', ...this.sessions.args(id)],
          onUpdate: u => {
            if (s.aside?.id !== asideId) return;
            if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
              s.aside.text += u.content.text;
              this.change(id);
            }
          },
          onPermission: async () => ({ outcome: 'cancelled' }),
          onExit: () => {},
        });
        s.asideAgent = agent;
        const info = await agent.open(forkedSessionId);
        if (s.aside?.id !== asideId) return;
        const selection = requireModel(await this.models(), row.model);
        await applyModel(agent, info, selection);
        const modeOpt = info.configOptions?.find(c => c.category === 'mode' || c.id === 'mode');
        const modes = [...optionValues(modeOpt).map(x => ({ id: x.value })), ...(info.modes?.availableModes || [])];
        const planMode = ['plan', 'planning'].map(v => modes.find(m => m.id === v)).find(Boolean);
        if (planMode) {
          if (modeOpt && optionValues(modeOpt).some(v => v.value === planMode.id)) {
            if (modeOpt.currentValue !== planMode.id) await agent.configure(modeOpt.id, planMode.id);
          } else await agent.setMode(planMode.id);
        }
        const recent = forkedSessionId ? '' : this.store.messages(id).slice(-12)
          .filter(m => ['user', 'text'].includes(m.type) && m.text)
          .map(m => (m.type === 'user' ? '用户：' : '助手：') + m.text.slice(0, 1500)).join('\n\n');
        const promptText = '这是一个不打断主任务的快速旁问（/btw）。请只读、简洁直接回答，不要修改文件或调用需要权限的工具。\n' +
          (recent ? '\n当前主对话近期上下文：\n' + recent + '\n' : '') + '\n旁问问题：' + text;
        await agent.prompt([{ type: 'text', text: promptText }]);
        if (s.aside?.id === asideId) {
          s.aside.status = 'done';
          if (!s.aside.text.trim()) s.aside.text = '（没有返回文字回复）';
          this.change(id);
        }
      } catch (e) {
        if (s.aside?.id === asideId) {
          s.aside.status = 'error';
          s.aside.error = reason(e);
          this.change(id);
        }
      } finally {
        if (agent) await agent.close().catch(() => {});
        if (s.asideAgent === agent) s.asideAgent = null;
      }
    };
    runAside();
    return { aside: s.aside };
  }
  async closeAside(id) {
    const s = this.runtime(id);
    s.aside = null;
    const agent = s.asideAgent;
    s.asideAgent = null;
    if (agent) await agent.close().catch(() => {});
    this.change(id);
    return { ok: true };
  }
  async sessionSettings(id,input) {
    const s=this.runtime(id);
    if(s.busy||s.native||s.settingsBusy||this.activeChildren(id))throw Error('请先结束当前步骤或子任务');
    s.settingsBusy=true;
    try {
      await this.sessions.settings(id,input);
      if(s.agent)await s.agent.close();
      this.change(id);return {};
    } finally {s.settingsBusy=false;}
  }
  workspace(row) {
    return (!row.repoId && this.sessions.details(row.id).importDir) || this.store.workspace(row);
  }
  async catalog(repoId) {
    const cwd=repoId?this.store.repo(repoId).path:path.join(this.store.chatDir,'native');
    if(!repoId)await mkdir(cwd,{recursive:true});
    const a=new this.AgentType({cwd,onUpdate:()=>{},onPermission:async()=>({outcome:'cancelled'}),onExit:()=>{}});
    try {return (await a.list(repoId?{}:{workbenchRoot:this.store.chatDir})).map(r=>({id:r.sessionId,title:r.title||r.sessionId,cwd:r.workbenchCwd}));} finally {await a.close();}
  }
  async load(id) {
    const s=this.runtime(id);
    if(s.busy||s.settingsBusy||s.native) return;
    s.settingsBusy=true;
    try {await this.connect(id);} finally {s.settingsBusy=false;this.change(id);}
  }
  async reconnect(id) {
    const s=this.runtime(id);
    if(s.busy||s.settingsBusy||s.native||this.activeChildren(id)) throw Error('当前对话正在忙碌，结束后再重新连接');
    s.settingsBusy=true;
    try {
      if(s.agent) { await s.agent.close(); s.agent=null; s.info=null; }
      await this.connect(id);
      return {ok:true};
    } finally {s.settingsBusy=false;this.change(id);}
  }
  async releaseIdleForAccountSwitch() {
    for (const [id, s] of this.live) {
      if (s.busy || s.native || s.settingsBusy || s.stopping || s.queue.length || s.permissions.size || this.activeChildren(id)) {
        throw Error('还有对话、审批、子任务或原生终端正在工作，请等它结束后再切换账号。');
      }
    }
    const results = await Promise.allSettled([...this.live.entries()].map(async ([id, s]) => {
      const agent = s.agent;
      if (agent) await agent.close();
      if (s.agent === agent) { s.agent = null; s.info = null; }
      s.commands = [];
      this.change(id);
    }));
    if (results.some(result => result.status === 'rejected')) throw Error('旧账号的连接尚未全部关闭，请重试。');
  }
  close() {this.closed=true;for(const s of this.live.values()) {s.queue=[];clearTimeout(s.timer);this.rejectPending(s);s.agent?.close();s.asideAgent?.close();}}
}
