import {sampleModels} from '../fixtures/models.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { CliTools } from '../lib/cli-tools.mjs';
import { NativeTerminals } from '../lib/native.mjs';
import { CommandPanels } from '../lib/command-panel.mjs';

const idle = ['> Plan mode: research & plan only','────────','? for shortcuts'];
const menu = name => ['> /'+name,'────────','> /'+name+'  Open the native panel','↑/↓ Navigate · enter Select · tab Complete'];
const rows = index => ['Skills',...['Alpha','Beta','Gamma'].map((x,i)=>(i===index?'> ':'  ')+x),'↑/↓ Navigate · enter View · esc Close'];
const trust = cwd => ['Accessing workspace:',cwd,'Do you trust the contents of this project?',
  'Antigravity CLI requires permission to read, edit, and execute files here.','> Yes, I trust this folder','  No, exit','↑/↓ Navigate · enter Confirm'];
async function fixture(t) {
  const tmp = await mkdtemp(path.join(process.env.REPO_TEST_TMP || os.tmpdir(),'command-panel-'));
  const children=[], calls=[];
  const native=new NativeTerminals(()=>tmp,(_file,_args,{cwd})=>{
    const c={writes:[],cwd,killed:false,write(s){this.writes.push(s);this.receive?.(s);},
      onData(fn){this.output=fn;},onExit(fn){this.exit=fn;},kill(){if(!this.killed){this.killed=true;queueMicrotask(()=>this.exit({exitCode:0}));}},
      draw(lines){this.output('\x1b[2J\x1b[H'+lines.join('\r\n'));}};
    children.push(c);return c;
  });
  const store={chatDir:tmp,repo:()=>({path:tmp}),thread:id=>({id,repoId:'repo',mode:'plan',sessionId:'session'})};
  const chats={takeNative:async id=>{calls.push(['take',id]);return {cwd:tmp,sessionId:'session',model:'gemini-3.8-flash-low',mode:'plan',args:[]};},
    releaseNative:async id=>{calls.push(['release',id]);}};
  const cli=new CliTools(store,chats,native,()=>{}, undefined, sampleModels);
  const api=new CommandPanels(cli,native);
  t.after(async()=>{await api.dispose();await native.dispose();await rm(tmp,{recursive:true,force:true});});
  async function start(command,extra={}) {
    const snapshot=await api.start({command,...extra}), id=snapshot.id, c=children.at(-1);
    const read=()=>api.read({id});
    const until=async pred=>{
      const end=Date.now()+5000;
      while(Date.now()<end){const s=read();if(pred(s))return s;await wait(15);}
      assert.fail('Unexpected panel '+JSON.stringify(read()));
    };
    const input=(v,action)=>api.input({id,revision:v.revision,...action});
    return {id,c,until,input,read};
  }
  return {api,start,calls,children,cli,native};
}
async function open(f, view, command='skills', extra={}) {
  const p=await f.start(command,extra);
  p.c.receive=s=>{if(s==='/'+command)p.c.draw(menu(command));else if(s==='\r')p.c.draw(view);};
  p.c.draw(idle);
  const snapshot=await p.until(s=>s.state==='ready');
  return {...p,snapshot};
}

test('exact live candidate, ANSI repaint, validated multi-step selection and thread handback',async t=>{
  const f=await fixture(t),p=await open(f,rows(0),'skills',{threadId:'thread',repoId:'repo'});
  assert.deepEqual(f.calls,[['take','thread']]);
  assert.deepEqual(p.c.writes,['/skills','\r']);
  assert.equal(p.snapshot.threadId,'thread');
  assert.equal(p.snapshot.repoId,'repo');
  await assert.rejects(f.api.start({command:'skills',threadId:'thread'}),/已打开/);
  let selected=0;
  p.c.receive=s=>{if(s==='\x1b[B')p.c.draw(rows(++selected));else if(s==='\r')p.c.draw(['opened Gamma',...idle]);};
  const target=p.snapshot.options.find(o=>o.label==='Gamma');
  await p.input(p.snapshot,{optionId:target.id});
  await assert.rejects(p.input(p.snapshot,{key:'enter'}),/刷新/);
  await p.until(s=>s.state==='done');
  assert.deepEqual(p.c.writes,['/skills','\r','\x1b[B','\x1b[B','\r']);
  assert.deepEqual(f.api.close({id:p.id}),{ok:true});
  assert.deepEqual(f.api.close({id:p.id}),{ok:true});
  await f.native.dispose();
  assert.deepEqual(f.calls,[['take','thread'],['release','thread']]);
});

test('unadvertised optional command and a similar suggestion never submit ordinary text',async t=>{
  const f=await fixture(t),p=await f.start('optional');
  p.c.receive=()=>p.c.draw(['> /optional','────────','> /optional-other  Something else','↑/↓ Navigate · enter Select']);
  p.c.draw(['previous chat: /optional','> /optional  Older transcript text',...idle]);
  const s=await p.until(v=>v.state==='unavailable');
  assert.deepEqual(s.keys,[]);assert.deepEqual(p.c.writes,['/optional']);
  assert.equal(p.c.killed,true);
});

test('fresh directory trust requires a user choice; leave closes and yes resumes the original target',async t=>{
  const f=await fixture(t);
  for (const optionId of ['leave','trust']) {
    const p=await f.start('skills');
    let trusted=false;
    p.c.receive=s=>{
      if(!trusted && s==='\r'){trusted=true;p.c.draw(idle);}
      else if(s==='/skills')p.c.draw(['> /skills reload','────────','> /skills  List available skills','↑/↓ Navigate · enter Select · tab Complete']);
      else if(s==='\r')p.c.draw(rows(0));
    };
    p.c.draw(trust(p.c.cwd));
    const choice=await p.until(s=>s.state==='ready');
    assert.deepEqual(choice.options.map(o=>o.id),['trust','leave']);
    assert.deepEqual(p.c.writes,[]);
    await p.input(choice,{optionId});
    if(optionId==='leave'){assert.equal(p.read().state,'closed');assert.deepEqual(p.c.writes,[]);}
    else {await p.until(s=>s.state==='ready' && s.lines.includes('Skills'));assert.deepEqual(p.c.writes,['\r','/skills','\r']);}
  }
});

test('tool permission, account and secret gates reject input and redact their body',async t=>{
  const f=await fixture(t);
  for(const name of ['logout','/login','switch-account','auth','shell']) await assert.rejects(f.api.start({command:name}));
  for(const extra of [{command:'foo\rbar'},{command:'help',args:'x\x1b[A'},{command:'help',args:'password=hunter2'}]) await assert.rejects(f.api.start(extra));
  assert.equal(f.children.length,0);
  for(const gate of ['Permission required: execute shell command','Enter API key: fake','Please sign in to continue']) {
    const p=await open(f,rows(0),'agents',{threadId:'thread'});
    p.c.draw([gate,'> Yes, allow once','  No','↑/↓ Navigate · enter Confirm']);
    const s=await p.until(v=>v.state==='blocked');assert.deepEqual(s.lines,[]);
    await assert.rejects(p.input(p.snapshot,{key:'enter'}));
    assert.deepEqual(p.c.writes,['/agents','\r']);
    await wait(1);
  }
  const p=await f.start('teamwork',{threadId:'thread'});
  p.c.receive=()=>p.c.draw(menu('teamwork'));p.c.draw(idle);
  await p.until(s=>s.state==='blocked');assert.deepEqual(p.c.writes,['/teamwork']);
});

test('revalidate a clicked option after every arrow; changing rows never receives Enter',async t=>{
  const f=await fixture(t),p=await open(f,rows(0));
  const beta=p.snapshot.options.find(o=>o.label==='Beta');
  p.c.receive=()=>p.c.draw(['Other view','> unrelated','  dangerous','↑/↓ Navigate · enter Select · esc Close']);
  await p.input(p.snapshot,{optionId:beta.id});await p.until(s=>s.state==='ready'&&s.lines.includes('Other view'));
  assert.deepEqual(p.c.writes,['/skills','\r','\x1b[B']);
  await assert.rejects(p.input(p.snapshot,{optionId:beta.id}));
});

test('only announced keys and non-secret fields; echo before submit and no chat-composer submission',async t=>{
  const f=await fixture(t),header='Rename session',footer='enter Submit · esc Cancel';
  const p=await open(f,[header,'Name:',footer],'rename');
  assert.equal(p.snapshot.field.secret,false);
  await assert.rejects(p.input(p.snapshot,{text:'bad\nline'}));
  await assert.rejects(p.input(p.snapshot,{key:'tab'}));
  await assert.rejects(p.input(p.snapshot,{data:'cmd.exe'}));
  p.c.receive=s=>{if(s==='Fresh')p.c.draw([header,'Name: Fresh',footer]);else if(s==='\r')p.c.draw(['Saved',...idle]);};
  await p.input(p.snapshot,{text:'Fresh'});await p.until(s=>s.state==='done');
  assert.deepEqual(p.c.writes,['/rename','\r','Fresh','\r']);
  const q=await open(f,[header,'Name:',footer],'rename');
  q.c.receive=()=>q.c.draw(['Name: Fresh',footer,...idle]);
  await q.input(q.snapshot,{text:'Fresh'});await q.until(s=>s.state==='done');
  assert.deepEqual(q.c.writes,['/rename','\r','Fresh']);
});

test('same-revision repaint may settle before input; changed revision is rejected without replay',async t=>{
  const f=await fixture(t),p=await open(f,rows(0));
  p.c.draw(rows(0));assert.equal(p.read().state,'starting');
  await p.input(p.snapshot,{key:'down'});
  assert.equal(p.c.writes.at(-1),'\x1b[B');
  p.c.draw(rows(1));const moved=await p.until(s=>s.state==='ready');
  p.c.draw(rows(2));
  await assert.rejects(p.input(moved,{key:'enter'}),/刷新/);
  assert.equal(p.c.writes.filter(s=>s==='\r').length,1);
});

test('tab click follows rendered tab selection; no arbitrary tab keys or second submission',async t=>{
  const f=await fixture(t),footer='tab Next · esc Close';
  const p=await open(f,['Help','[Commands] | Keybindings',footer],'help');
  const target=p.snapshot.tabs.find(o=>o.label==='Keybindings');
  p.c.receive=s=>{if(s==='\t')p.c.draw(['Help','Commands | [Keybindings]',footer]);};
  await p.input(p.snapshot,{tabId:target.id});await p.until(s=>s.tabs.some(o=>o.id===target.id&&o.selected));
  assert.deepEqual(p.c.writes,['/help','\r','\t']);
});

test('dispose during lease acquisition closes the late native terminal and releases the original thread',async t=>{
  const f=await fixture(t),enter=Promise.withResolvers(),release=Promise.withResolvers();
  const original=f.cli.chats.takeNative;
  f.cli.chats.takeNative=async id=>{enter.resolve();await release.promise;return original(id);};
  const start=f.api.start({command:'config',threadId:'thread'});
  const rejected=assert.rejects(start,/关闭/);
  await enter.promise;
  const disposed=f.api.dispose();release.resolve();
  await disposed;await rejected;await f.native.dispose();
  assert.deepEqual(f.calls,[['take','thread'],['release','thread']]);
  assert.ok(f.children[0].killed);
});

test('theme, optional data choice and auto-mode dismissal wait for explicit user input',async t=>{
  const f=await fixture(t),p=await f.start('config');
  const theme=['Welcome to Antigravity CLI!','Choose your color scheme:    ╭─────╮','  > terminal  │ preview','    dark      │ preview','↑/↓ Navigate · enter Confirm'];
  const terms=['Terms of Service & Data Use','> [x] Yes, I agree to help improve Antigravity CLI by allowing',
    ' [Previous]  [Done]','↑/↓ Navigate · enter Toggle'];
  p.c.draw(theme);
  const colors=await p.until(s=>s.state==='ready');assert.equal(p.c.writes.length,0);
  p.c.receive=()=>p.c.draw(terms);
  await p.input(colors,{optionId:'theme-terminal'});
  const policy=await p.until(s=>s.state==='ready'&&s.lines.includes(terms[0]));
  assert.equal(p.c.writes.length,1);assert.ok(policy.keys.includes('tab'));
  p.c.receive=()=>p.c.draw(['Auto mode tip','Use Auto Mode','Not now','esc Dismiss']);
  await p.input(policy,{key:'enter'});
  const tip=await p.until(s=>s.state==='ready'&&s.lines.includes('Auto mode tip'));
  assert.deepEqual(tip.keys,['escape']);await assert.rejects(p.input(tip,{key:'enter'}));
  p.c.receive=s=>{if(s==='\x1b')p.c.draw(idle);else if(s==='/config')p.c.draw(menu('config'));else if(s==='\r')p.c.draw(rows(0));};
  await p.input(tip,{key:'escape'});await p.until(s=>s.state==='ready'&&s.lines.includes('Skills'));
  assert.deepEqual(p.c.writes,['\r','\r','\x1b','/config','\r']);
});

test('config cannot change agent mode or tool policy; a subsequent generic yes/no tool prompt is blocked',async t=>{
  const f=await fixture(t),p=await open(f,['Settings','Search:','> Agent Mode   default','  Color Scheme    dark',
    '  Tool Permission   request-review','Keyboard: ↑/↓ Navigate  ←/→ Change  enter Select  esc Exit'],'config');
  for(const key of ['enter','left','right'])await assert.rejects(p.input(p.snapshot,{key}));
  assert.equal(p.snapshot.options.length,1);assert.match(p.snapshot.options[0].label,/Color Scheme/);
  p.c.receive=()=>p.c.draw(['Run the requested operation?','> Yes','  No','↑/↓ Navigate · enter Confirm']);
  await p.input(p.snapshot,{key:'down'});await p.until(s=>s.state==='blocked');
  assert.deepEqual(p.c.writes,['/config','\r','\x1b[B']);
});

test('args require the advertised command and an exact separately rendered command echo',async t=>{
  const f=await fixture(t),p=await f.start('rename',{args:'new title'});
  p.c.receive=s=>{
    if(s==='/rename')p.c.draw(menu('rename'));
    if(s===' new title')p.c.draw(['> /rename new title','────────','? for shortcuts']);
    if(s==='\r')p.c.draw(['Renamed',...idle]);
  };
  p.c.draw(idle);
  await p.until(s=>s.state==='done');
  assert.deepEqual(p.c.writes,['/rename',' new title','\r']);
  const q=await f.start('help');
  q.c.draw(['> preserved ordinary draft','────────','? for shortcuts']);
  await q.until(s=>s.state==='blocked');assert.deepEqual(q.c.writes,[]);
});
