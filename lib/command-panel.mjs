import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/xterm';

const cols = 160, rows = 52, quietMs = 90;
const idleMs = 60_000, transitionMs = 3200;
const keyBytes = new Map(Object.entries({
  up:'\x1b[A', down:'\x1b[B', right:'\x1b[C', left:'\x1b[D', tab:'\t', shiftTab:'\x1b[Z',
  enter:'\r', escape:'\x1b', space:' ', pageUp:'\x1b[5~', pageDown:'\x1b[6~',
}));
const restricted = /^(?:log-?(?:in|out)|sign-?(?:in|out)|switch-?account(?:s)?|accounts?|auth(?:enticate)?|shell|terminal|powershell|pwsh|cmd|bash|sh)$/i;
const sensitive = /(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|passphrase|private[ _-]?key|authorization code|verification code|one[- ]time (?:code|password)|密码|验证码|密钥)/i;
const secretValue = /-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:sk-(?:proj-)?|gh[pousr]_|AIza|ya29\.)[\w.-]{12,}|(?:token|secret|api[_ -]?key|password)\s*[:=]\s*\S+/i;
const gates = /choose your color scheme|terms of service (&|and) data use|do you trust|trust this (?:folder|directory|workspace)|sign in (?:to|with)|please (?:log|sign) in|(?:login|authentication) required|switch (?:your )?account\?|allow (?:once|always)|do you (?:want to )?allow|requires (?:your )?(?:approval|permission)|permission (?:request|required)|是否信任|是否允许|登录以继续/i;
const unsafeItem = /^(?:\/?(?:log[ -]?(?:in|out)|sign[ -]?(?:in|out)|switch[ -]?accounts?|authenticate|open shell|run shell)\b|(?:登录|登出|退出账号|切换账号))/i;
const policyItem = /^(?:Agent Mode|Tool Permission|Permissions?|Approval Mode|Auto Mode|Sandbox|Non-Workspace Access|Artifact Review|Editor(?=\s{2,}|$)|Use AI Credits|Remote Control|Trusted Workspaces?)\b/i;
const toolApproval = /(?:allow|approve) (?:this |the |once|always)|always allow|run (?:this|the following) command\?|permission (?:is )?required|(?:yes,?\s+(?:proceed|allow|approve)|yes.*don.t ask again)|\[y\/n\]|请求(?:授权|批准)|允许本次|总是允许/i;
// These commands are local TUI surfaces. Skills/workflows can run tools without ever
// painting a permission dialog. In plan mode their execution must stay with Chats/ACP.
const planPanels = new Set(('help config settings skills agents tasks hooks permissions mcp plugin plugins projects context usage quota credits diff artifact changelog statusline title keybindings models model effort thinking resume switch conversation rewind undo fork branch copy search cs codesearch open rename add-dir exit quit clear new').split(' '));
const border = /^[\s┌┐└┘╭╮╯╰│─━┄┈═╔╗╚╝║╠╣┝┥┤├┬┴]+$/u;
const promptMark = /^[>❯›]\s*/u;
const blankPrompt = /^[>❯›]\s*(?:Plan mode:.*)?$/iu;
const optionMark = /^(\s*)([>›❯▶▸])\s+(.*\S)\s*$/u;
const noControls = {options:[],tabs:[],keys:[],field:null};

function printable(value, empty = false) {
  return typeof value === 'string' && (empty || !!value.trim()) && value.length <= 2048 &&
    !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value) && !secretValue.test(value);
}

// NativeTerminals publishes complete SSE frames to each reader, including replay before attachment.
// Using its stream preserves its replay bounds, exit notification and detached-session ownership.
class ScreenStream extends Writable {
  constructor(onFrame) {
    super();
    this.req = {headers:{}};
    this.onFrame = onFrame;
    this.remaining = '';
  }
  writeHead() {}
  _write(chunk, _encoding, done) {
    try {
      this.remaining += chunk.toString();
      let end;
      while ((end = this.remaining.indexOf('\n\n')) >= 0) {
        const fields = this.remaining.slice(0,end).split('\n');
        this.remaining = this.remaining.slice(end+2);
        const name = fields.find(f=>f.startsWith('event: '))?.slice(7);
        if (name) this.onFrame(name, JSON.parse(fields.find(f=>f.startsWith('data: ')).slice(6)));
      }
      done();
    } catch (e) { done(e); }
  }
}

function viewport(screen) {
  const b = screen.buffer.active, result = [];
  for (let i=0; i<rows; i++) {
    const line = b.getLine(b.viewportY+i);
    if (!line) continue;
    const raw = line.translateToString(true);
    if (!raw.trim()) continue;
    // xterm cell offsets, unlike UTF-16 string offsets, account for wide CJK characters.
    const activeRuns = [];
    let run = '';
    for (let col=0; col<Math.min(cols,line.length); col++) {
      const cell = line.getCell(col);
      if (cell && (cell.isInverse() || !cell.isBgDefault() || cell.isUnderline())) run += cell.getChars() || (cell.getWidth() ? ' ' : '');
      else if (run) { if (run.trim()) activeRuns.push(run.trim()); run=''; }
    }
    if (run.trim()) activeRuns.push(run.trim());
    if (line.isWrapped && result.length) {
      const prior = result.at(-1);
      prior.raw += raw; prior.text = prior.raw.trim(); prior.active.push(...activeRuns);
    } else result.push({raw,text:raw.trim(),active:activeRuns,y:i});
  }
  return result;
}

function controlsFrom(footer) {
  const keys = [];
  for (const [key,pattern] of [
    ['up',/↑|\bup\b/i], ['down',/↓|\bdown\b/i], ['left',/←|\bleft\b/i], ['right',/→|\bright\b/i],
    ['shiftTab',/shift\s*\+\s*tab/i], ['tab',/\btab\b/i], ['enter',/\benter\b|↵/i],
    ['escape',/\besc(?:ape)?\b/i], ['space',/\bspace\b/i], ['pageUp',/\b(?:pgup|page\s*up)\b/i],
    ['pageDown',/\b(?:pgdn|pgdown|page\s*down)\b/i],
  ]) if (pattern.test(key==='tab' ? footer.replace(/shift\s*\+\s*tab/ig,'') : footer)) keys.push(key);
  return keys;
}

const footerLine = s => /(?:\besc(?:ape)?\b|↑\s*\/\s*↓|←\s*\/\s*→|\benter\b|↵|\btab\b)\s*(?:[·|:：/]|\s+(?:close|back|cancel|navigate|scroll|select|switch|apply|confirm|submit|save|toggle|next|open|choose|done|return|move|tabs?))/iu.test(s) ||
  /(?:↑↓|←→)\s*(?:move|select|navigate|switch)/iu.test(s);

function panelControls(content,command,plan) {
  const footerAt = content.findLastIndex(r=>footerLine(r.text));
  if (footerAt < 0) return {...noControls,identity:''};
  let firstFooter = footerAt;
  while (firstFooter > 0 && footerLine(content[firstFooter-1].text)) firstFooter--;
  const footer = content.slice(firstFooter,footerAt+1).map(r=>r.text).join(' · ');
  const body = content.slice(0,firstFooter);
  const keys = controlsFrom(footer);
  const marked = body.findIndex(r=>optionMark.test(r.raw));
  const options = [];
  if (marked >= 0 && keys.includes('up') && keys.includes('down')) {
    const match = optionMark.exec(body[marked].raw), indent = match[1].length + match[2].length + 1;
    const label = r => {
      const marker = optionMark.exec(r.raw);
      if (marker) return marker[3].trim();
      const leading = r.raw.length-r.raw.trimStart().length;
      return leading===indent && !border.test(r.raw) ? r.text : '';
    };
    let from=marked, to=marked;
    while (from>0 && body[from].y-body[from-1].y===1 && label(body[from-1]) && !footerLine(body[from-1].text)) from--;
    while (to+1<body.length && body[to+1].y-body[to].y===1 && label(body[to+1]) && !footerLine(body[to+1].text)) to++;
    for (let i=from;i<=to;i++) options.push({id:'row-'+i,label:label(body[i]),selected:i===marked});
  }
  const skills = command==='skills' && body.some(r=>r.text==='Skills') && body.some(r=>/^\d+ skills?$/i.test(r.text));
  if (skills) {
    const firstGroup=body.findIndex(r=>/\s·\s(?:Built-in|Workspace|Global|Shared|Plugin)\b/i.test(r.text) && !/^\s{2,}/.test(r.raw));
    if(firstGroup>=0) {
      options.length=0;
      for(let i=firstGroup+1;i<body.length;i++){
        const r=body[i], label=r.text.replace(promptMark,'');
        if(/^(?:\s{2,}|[›❯>]\s)/u.test(r.raw) && /^[^:]{1,100}:\s+\S/u.test(label)) {
          options.push({id:'row-'+i,label,selected:optionMark.test(r.raw)});
        }
      }
    }
  }
  const tabs = [];
  // In Windows' plain terminal color scheme the help tabs have no SGR selection
  // attributes. Its three distinct page headings still identify the selected tab.
  const helpTabs=command==='help' && body.find(r=>/^Antigravity CLI\s+general\s+commands\s+shortcuts\s+\(←\/→ or tab to cycle\)$/i.test(r.text));
  if(helpTabs) {
    const pages=[['general','Quick Reference'],['commands','Available Commands'],['shortcuts','Keyboard Shortcuts']];
    const selected=pages.findIndex(([,heading])=>body.some(r=>r.text===heading));
    if(selected>=0) {
      pages.forEach(([label],i)=>tabs.push({id:'tab-'+i,label,selected:i===selected}));
      if(!keys.includes('tab'))keys.push('tab');
    }
  }
  if (!tabs.length && (keys.includes('tab') || keys.includes('right'))) {
    for (const row of body.slice(0,5)) {
      const text = row.text.replace(/^tabs?\s*:\s*/i,'');
      const parts = text.split(/\s*[│|]\s*|\s{2,}/u).map(s=>s.trim()).filter(Boolean);
      if (parts.length<2 || parts.length>12) continue;
      const labels = parts.map(s=>s.replace(/^\[([^\]]+)\]$/u,'$1'));
      const active = parts.map((s,i)=>s!==labels[i] || row.active.includes(labels[i]));
      if (active.filter(Boolean).length!==1 || labels.some(v=>v.length>40)) continue;
      labels.forEach((label,i)=>tabs.push({id:'tab-'+i,label,selected:active[i]}));
      break;
    }
  }
  const fieldRow = body.findLast(r=>/^(?:[>›❯]\s*)?((?:(?:enter|new|edit|set|type)\s+)?(?:name|title|query|search|filter|path|directory|pattern|description)|名称|标题|搜索|路径)\s*[:：]\s*$/iu.test(r.text));
  const field = fieldRow && keys.includes('enter') ? {label:fieldRow.text,secret:false} : null;
  const focused = options.find(o=>o.selected);
  const forbidden = item=>unsafeItem.test(item.label) || (['settings','config'].includes(command) && policyItem.test(item.label));
  const indirectExecution = plan && ['agents','help','artifact','hooks','mcp','plugins','plugin','projects','skills'].includes(command)
    && !/enter\s+(?:view|inspect|details)\b/i.test(footer);
  const readOnly = command==='permissions' || (['settings','config'].includes(command) && (!focused || forbidden(focused)));
  const safeKeys = readOnly || (focused && forbidden(focused)) ? keys.filter(k=>['up','down','escape','pageUp','pageDown','tab','shiftTab'].includes(k)) : keys;
  const allowedKeys=indirectExecution ? safeKeys.filter(k=>!['enter','space'].includes(k)) : safeKeys;
  return {keys:allowedKeys,options:command==='permissions'?[]:options.filter(o=>!forbidden(o)),allOptions:options,tabs,field:readOnly||indirectExecution?null:field,
    identity:[body.find(r=>!optionMark.test(r.raw) && !border.test(r.raw))?.text || '',footer].join('\n')};
}

function onboarding(full) {
  const text=full.map(r=>r.text);
  const trust=text.findIndex(line=>/^Do you trust the contents of this project\?$/i.test(line));
  if (trust>=0 && /^Accessing workspace:$/i.test(text[0]) && text.slice(trust+1).some(line=>/enter\s+Confirm/i.test(line))) {
    const choices=full.filter(r=>/^(?:[>❯›]\s*)?(?:Yes, I trust this folder|No, exit)$/i.test(r.text));
    if (choices.length!==2 || !choices.some(r=>optionMark.test(r.raw))) return null;
    return {kind:'trust', lines:full.filter(r=>r.y<=choices.at(-1).y).map(r=>r.raw),
      message:'agy 首次访问此目录。请核对上方路径，选择信任或离开。',
      options:choices.map(r=>({id:/No, exit/i.test(r.text)?'leave':'trust',label:r.text.replace(promptMark,''),
        selected:optionMark.test(r.raw)})), keys:['up','down','enter']};
  }
  const theme=text.findIndex(line=>/^Choose your color scheme:/i.test(line));
  if (theme>=0 && text.some(line=>/^Welcome to Antigravity CLI/i.test(line))) {
    const items=full.slice(theme+1).map(r=>r.raw.split('│')[0].trim()).filter(s=>s && !border.test(s) && !/^\[|Navigate|^plan$/i.test(s));
    return {kind:'theme',lines:['Choose your color scheme:',...items],message:'请选择 agy 的终端配色。',
      options:items.filter(s=>!/[╭╮╯╰]/u.test(s)).map(s=>({id:'theme-'+s.replace(promptMark,''),label:s.replace(promptMark,''),selected:promptMark.test(s)})),
      keys:['up','down','enter']};
  }
  const terms=text.findIndex(line=>/^Terms of Service & Data Use$/i.test(line));
  if (terms>=0 && text.some(s=>s.includes('Previous') && s.includes('Done'))) {
    return {kind:'terms',lines:full.slice(terms).map(r=>r.raw),message:'请自行核对数据使用选项。用 Tab 切换焦点，回车操作当前项。',
      options:[],keys:['up','down','tab','enter']};
  }
  if (text.some(s=>/^(?:introducing auto mode|auto mode (?:is here|tip|is now available)|try auto mode)[!.:]?$/i.test(s))) {
    const safe=full.find(r=>/^(?:[>❯›]\s*)?(?:not now|dismiss|stay in (?:plan|default) mode|skip for now)$/i.test(r.text));
    const escape=text.some(s=>/esc(?:ape)?\s+(?:dismiss|close|skip)/i.test(s));
    return {kind:'tip',lines:text,message:'可以关闭提示并保留当前执行模式。',
      options:safe && optionMark.test(safe.raw)?[{id:'dismiss',label:safe.text.replace(promptMark,''),selected:true}]:[],
      keys:escape?['escape']:[]};
  }
  return null;
}

function liveComposer(lines) {
  const foot = lines.findLastIndex(r=>/\? for shortcuts/i.test(r.text));
  if (foot<0 || lines.length-foot>3) return -1;
  for (let i=foot-1; i>=0 && i>=foot-6; i--) if (promptMark.test(lines[i].text)) return i;
  return -1;
}

function safeScope(value) {
  return value == null || (typeof value==='string' && value.length>0 && value.length<=256 && !/[\x00-\x1f]/.test(value));
}

export class CommandPanels {
  #panels = new Map();
  #disposed = false;

  constructor(cliTools,native) { this.cliTools=cliTools; this.native=native; }

  async start({command,args='',repoId=null,threadId=null,model}) {
    if (typeof command!=='string' || !/^\/?[a-z][a-z0-9-]{0,63}$/.test(command)) throw Error('请输入单个原生斜杠命令名。');
    command=command.replace(/^\//,'');
    if (restricted.test(command)) throw Error('账号操作或系统终端请使用专用入口。');
    if (!printable(args,true) || !safeScope(repoId) || !safeScope(threadId)) throw Error('命令参数或会话范围无效。');
    if (this.#disposed) throw Error('工作台正在关闭。');
    const live = [...this.#panels.values()].filter(p=>!p.terminal);
    if (threadId && live.some(p=>p.view.threadId===threadId)) throw Error('该对话已打开一个命令面板。');
    if (live.length>=16) throw Error('请先关闭不用的命令面板。');
    const id = randomUUID(), owner = threadId ? this.cliTools.store?.thread(threadId) : null;
    if (repoId && owner && repoId!==owner.repoId) throw Error('对话所属项目已改变。');
    const p = {stage:'prompt', plan:owner?.mode!=='build' || !!owner?.auto,
      received:0, parsed:0, bytes:0, baseline:new Set(), args:args.trim(),
      screen:new xterm.Terminal({cols,rows,allowProposedApi:true,scrollback:0}),
      view:{id,command,repoId:repoId || owner?.repoId || null,threadId,revision:1,state:'starting',message:'等待 agy 就绪。',lines:[],...noControls}};
    this.#panels.set(id,p);
    this.#touch(p);
    try {
      p.opening=Promise.resolve(this.cliTools.create({kind:'agy',repoId,threadId,model,cols,rows}));
      const terminal=await p.opening;
      p.nativeId=terminal.id;
      if (p.terminal || this.#disposed) { this.native.close({id:p.nativeId}); throw Error('面板已关闭。'); }
      this.#deadline(p,'原生输入框未就绪。',12_000);
      p.sink=new ScreenStream((event,data)=>this.#frame(p,event,data));
      p.sink.on('error',()=>this.#finish(p,'error','终端输出流已中断。'));
      this.native.stream({id:p.nativeId},p.sink);
      return this.#snapshot(p);
    } catch(e) {
      this.#finish(p,'error','无法接管当前终端。');
      this.#forget(p);
      throw e;
    }
  }

  #touch(p) {
    clearTimeout(p.idle);
    p.idle=setTimeout(()=>{ this.#finish(p,'closed','面板已超时关闭。'); this.#forget(p); },idleMs).unref();
  }
  #deadline(p,reason,ms=transitionMs) {
    clearTimeout(p.deadline);
    p.deadline=setTimeout(()=>this.#finish(p,p.stage==='advert'?'unavailable':'error',reason),ms).unref();
  }
  #set(p,patch) {
    const next={...p.view,...patch};
    if (JSON.stringify(p.view)!==JSON.stringify(next)) p.view={...next,revision:p.view.revision+1};
  }
  #pending(p,message) { this.#set(p,{state:'starting',message,...noControls}); }
  #send(p,data) { this.native.input({id:p.nativeId,data}); }

  #frame(p,event,data) {
    if (p.terminal) return;
    if (event==='exit') {
      p.exit=data; this.#schedule(p); return;
    }
    if (event!=='output') { this.#finish(p,'error','终端记录不完整，请重新打开。'); return; }
    const size=Buffer.byteLength(data);
    p.bytes+=size;
    if (p.bytes>2*1024*1024) {this.#finish(p,'error','终端输出过快，请重新打开。');return;}
    p.received++;
    clearTimeout(p.timer);
    p.screen.write(data,()=>{
      if(p.terminal)return;
      p.bytes-=size; p.parsed++; this.#schedule(p);
    });
  }
  #schedule(p) {
    if(p.parsed!==p.received || p.terminal)return;
    clearTimeout(p.timer);
    p.timer=setTimeout(()=>{
      p.timer=null;
      if(p.terminal || p.received!==p.parsed)return;
      try {this.#render(p);} catch {this.#finish(p,'error','无法继续核对当前终端画面。');}
    },quietMs).unref();
  }
  #render(p) {
    const full=viewport(p.screen), command=p.view.command, composer=liveComposer(full);
    const changed=full.filter(r=>!p.baseline.has(r.text) && !border.test(r.text));
    const gateRows=composer>=0 ? full.slice(composer) : p.stage==='prompt' ? full.slice(-18) : changed;
    const setup=p.stage==='prompt' && composer<0 && !p.exit && onboarding(full);
    if(setup && !full.some(r=>toolApproval.test(r.text) || secretValue.test(r.text))) {
      clearTimeout(p.deadline);
      p.waiting=0;
      const {kind,...view}=setup;
      p.setup=kind;
      p.identity='setup:'+kind;
      p.allOptions=view.options;
      if(p.target && !this.#advance(p,view,p.identity))return;
      this.#set(p,{state:'ready',...noControls,...view});
      return;
    }
    if(p.setup) {p.setup=null;p.target=null;this.#pending(p,'等待 agy 输入框。');this.#deadline(p,'引导后未出现命令输入框。',7500);}
    const choices=gateRows.map(r=>r.text.replace(/^(?:[>›❯]\s*)?(?:\d+[.)]\s*)?/u,''));
    const confirmation=choices.some(s=>/^(?:yes|allow|approve)(?:$|[, :])/i.test(s)) &&
      choices.some(s=>/^(?:no|deny|reject)(?:$|[, :])/i.test(s));
    if (confirmation || changed.some(r=>secretValue.test(r.text)) || gateRows.some(r=>gates.test(r.text) || toolApproval.test(r.text) ||
      (sensitive.test(r.text) && /[:：?？]|enter|paste|type|provide|input|输入/i.test(r.text)))) {
      this.#finish(p,'blocked','agy 正在请求登录、信任、授权或敏感信息。请使用对应的专用入口。',[]);return;
    }
    if (p.exit) {
      this.#finish(p,p.exit.error || p.exit.exitCode ? 'error' : 'done',
        p.exit.error ? '终端交还会话时出错。' : '原生终端已结束。',changed.map(r=>r.text));return;
    }
    if (p.stage==='prompt') {
      if (composer<0)return;
      if (!blankPrompt.test(full[composer].text)) {
        this.#finish(p,'blocked','原生输入框已有内容，已保留并停止。');return;
      }
      p.baseline=new Set(full.map(r=>r.text));
      p.stage='advert';
      this.#pending(p,'正在核对 /'+command+' 的原生命令候选。');
      this.#deadline(p,'当前终端未列出 /'+command+'，已取消。',1800);
      this.#send(p,'/'+command);return;
    }
    const expected='/'+command;
    if (p.stage==='advert') {
      const choice=full.findLastIndex(r=>{
        if(!changed.includes(r))return false;
        const match=/^[>›❯]\s*(\/[a-z][a-z\d-]*)\s{2,}(\S.*)$/iu.exec(r.text);
        return match?.[1]===expected && !match[2].startsWith('/');
      });
      // 1.5.20 paints a ghost suffix (e.g. "/skills reload") in the editor. Enter
      // is only safe with a separate, selected exact command and the live Select legend.
      const candidate=composer<0 && choice>=0 && full.slice(Math.max(0,choice-5),choice).some(r=>{
        const value=r.text.replace(promptMark,'');
        return promptMark.test(r.text) && (value===expected || value.startsWith(expected+' '));
      }) && full.slice(choice+1).some(r=>/enter\s+Select/i.test(r.text));
      if(!candidate)return;
      if (p.plan && !planPanels.has(command)) {
        this.#finish(p,'blocked','此指令可能启动代理工具。请在工作台对话中使用，以保留规划审批。');return;
      }
      if (p.args && /^(?:config|settings|permissions|agents|model|models|mcp|plugin|plugins|hooks|keybindings|projects|resume|switch|conversation)$/.test(command)) {
        this.#finish(p,'blocked','请打开无参数的原生面板并选择操作。');return;
      }
      if(p.args) {
        p.stage='args';
        this.#deadline(p,'未能核对参数在当前命令输入框中的完整回显。');
        this.#send(p,' '+p.args); return;
      }
      this.#submit(p);return;
    }
    if(p.stage==='args') {
      const echo=full.findLastIndex(r=>changed.includes(r) && promptMark.test(r.text) && r.text.replace(promptMark,'')===expected+' '+p.args);
      if(echo<0 || (composer>=0 && composer!==echo) || !full.slice(echo+1).some(r=>border.test(r.text)) ||
          full.slice(echo+1).some(r=>/no (?:matching|available) commands|unknown command/i.test(r.text)))return;
      if (full.slice(echo+1).some(r=>/enter\s+select/i.test(r.text)) &&
          !full.slice(echo+1).some(r=>r.text.match(/^[>›❯]\s*(\/[a-z][a-z\d-]*)\s{2,}\S/iu)?.[1]===expected))return;
      this.#submit(p);return;
    }
    const newRows=changed.filter(r=>!blankPrompt.test(r.text) && !r.text.startsWith('> '+expected) && !r.text.startsWith('› '+expected));
    const ctrl=panelControls(newRows,command,p.plan);
    // The terminal can briefly redraw an empty composer before producing the command result.
    if(composer>=0) {
      if(newRows.some(r=>/esc to interrupt|working…|generating|thinking…/i.test(r.text))) {
        this.#set(p,{state:'ready',message:'agy 正在处理。',lines:newRows.map(r=>r.raw),...noControls});return;
      }
      if(!p.doneAt){p.doneAt=Date.now();p.timer=setTimeout(()=>this.#schedule(p),350).unref();return;}
      if(Date.now()-p.doneAt<320){this.#schedule(p);return;}
      this.#finish(p,'done','命令已结束。',newRows.map(r=>r.raw));return;
    }
    p.doneAt=0;
    if(p.stagedText) {
      const {text,label,footer}=p.stagedText;
      const echo=newRows.some((r,i)=>r.text===label+' '+text || r.text===label+text ||
        (r.text===label && newRows[i+1]?.text.replace(promptMark,'')===text));
      if(echo && ctrl.keys.includes('enter') && ctrl.identity.endsWith(footer)){
        p.stagedText=null;this.#key(p,'enter');
      }
      return;
    }
    if(!newRows.length) return;
    if(p.waiting && p.received<=p.waiting) return;
    p.waiting=0;
    const lines=newRows.map(r=>r.raw);
    clearTimeout(p.deadline);
    const {identity,allOptions,...controls}=ctrl;
    p.identity=identity;
    p.allOptions=allOptions || [];
    if (p.target) {
      if(!this.#advance(p,controls,identity))return;
    }
    this.#set(p,{state:'ready',message:'',lines,...controls});
  }
  #submit(p) {
    p.stage='panel';
    this.#pending(p,'正在打开 /'+p.view.command+'。');
    this.#deadline(p,'agy 没有返回可辨认的命令结果。',7500);
    this.#send(p,'\r');
  }
  #key(p,key) {
    p.waiting=p.received;
    this.#pending(p,'等待终端更新。');
    this.#deadline(p,'终端没有确认这次输入。');
    this.#send(p,keyBytes.get(key));
  }
  #advance(p,controls,identity) {
    const t=p.target,list=t.group==='options'?p.allOptions:controls.tabs, pos=list.findIndex(v=>v.selected);
    const at=list.findIndex(v=>v.id===t.id && v.label===t.label);
    if (pos<0 && !t.focusRequested && at>=0 && t.identity===identity && p.view.command==='skills' &&
        t.group==='options' && !p.setup && controls.keys.includes('down')) {
      t.focusRequested=true;this.#key(p,'down');return false;
    }
    if(identity!==t.identity || at<0 || pos<0 || JSON.stringify(list.map(v=>v.label))!==t.labels ||
        pos===t.previous || --t.remaining<0) {
      p.target=null;
      this.#set(p,{state:'ready',message:'选项已变化，请重新选择。',...controls});
      return true;
    }
    if(pos===at) {
      p.target=null;
      if(t.group==='options' && controls.keys.includes('enter')) {this.#key(p,'enter');return false;}
      return true;
    }
    const key=t.group==='options' ? (pos<at?'down':'up') :
      controls.keys.includes('right') && pos<at?'right' : controls.keys.includes('left') && pos>at?'left':'tab';
    if(!controls.keys.includes(key)) {p.target=null;return true;}
    t.previous=pos;this.#key(p,key);return false;
  }
  #snapshot(p) {
    const v=p.view;
    if (v.state==='ready' && (p.received!==p.parsed || p.timer)) {
      return structuredClone({...v,state:'starting',message:'正在核对终端画面。',...noControls});
    }
    return structuredClone(v);
  }
  read({id}) {
    const p=this.#panels.get(id);
    if(!p)throw Error('面板已过期，请重新打开。');
    this.#touch(p);
    return this.#snapshot(p);
  }
  async input({id,revision,...action}) {
    const p=this.#panels.get(id);
    // A cursor repaint can be in flight when the browser clicks an unchanged
    // control. Wait for that paint once and revalidate before sending any key.
    const end=Date.now()+400;
    while (p && !p.terminal && p.view.revision===revision && p.view.state==='ready' &&
      (p.received!==p.parsed || p.timer) && Date.now()<end) await delay(20);
    if(!p || p.terminal || p.view.state!=='ready' || revision!==p.view.revision ||
       p.received!==p.parsed || p.timer) throw Error('面板已变化，请刷新。');
    if(Object.keys(action).length!==1)throw Error('请选择一个面板操作。');
    const v=p.view;
    this.#touch(p);
    if(p.setup==='trust' && (action.optionId==='leave' || action.key==='enter' && v.options.some(o=>o.id==='leave'&&o.selected))) {
      this.#finish(p,'closed','已离开此目录。');return this.#snapshot(p);
    }
    if(Object.hasOwn(action,'key') && v.keys.includes(action.key)) this.#key(p,action.key);
    else if(Object.hasOwn(action,'text') && v.field && printable(action.text) && !sensitive.test(action.text) && !/^\s*[!\/]/u.test(action.text)) {
      p.stagedText={text:action.text,label:v.field.label,footer:p.identity.split('\n').at(-1)};
      p.waiting=p.received;this.#pending(p,'正在核对字段回显。');
      this.#deadline(p,'未能核对字段回显，请重新打开。');this.#send(p,action.text);
    } else if(Object.hasOwn(action,'optionId') || Object.hasOwn(action,'tabId')) {
      const group=Object.hasOwn(action,'optionId')?'options':'tabs';
      const item=v[group].find(o=>o.id===(action.optionId??action.tabId));
      if(!item || unsafeItem.test(item.label))throw Error('这个选项已失效。');
      const list=group==='options'?p.allOptions:v.tabs;
      p.target={group,id:item.id,label:item.label,labels:JSON.stringify(list.map(o=>o.label)),
        identity:p.identity,previous:-1,remaining:list.length+1};
      this.#advance(p,v,p.identity);
    } else throw Error('当前画面不支持此操作。');
    return this.#snapshot(p);
  }
  #finish(p,state,message,lines=[]) {
    if(p.terminal)return;
    p.terminal=true;
    clearTimeout(p.timer);clearTimeout(p.deadline);
    this.#set(p,{state,message,lines,...noControls});
    p.sink?.destroy();p.screen.dispose();
    if(p.nativeId && !p.exit)this.native.close({id:p.nativeId});
  }
  #forget(p) {
    clearTimeout(p.idle);
    this.#panels.delete(p.view.id);
  }
  close({id}) {
    const p=this.#panels.get(id);
    if(p){this.#finish(p,'closed','面板已关闭。');this.#forget(p);}
    return {ok:true};
  }
  async dispose() {
    this.#disposed=true;
    const panels=[...this.#panels.values()];
    for(const p of panels)this.close({id:p.view.id});
    await Promise.allSettled(panels.map(p=>p.opening));
  }
}
