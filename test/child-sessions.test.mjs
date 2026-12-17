import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../lib/acp.mjs';
import { ChildSessions } from '../lib/child-sessions.mjs';
import { Store } from '../lib/store.mjs';
import { childCommands } from '../public/child-sessions.js';

// This process only speaks synthetic JSON-RPC on stdio; it has no model client.
async function syntheticPeer() {
  const { createInterface } = await import('node:readline');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const profile = process.argv[1];
  const send = frame => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...frame }) + '\n');
  const reply = (id, result) => send({ id, result });
  const update = (sessionId, u) => send({ method:'session/update', params:{ sessionId, update:u } });
  const announce = (owner, child, meta = {}) => update(owner, { sessionUpdate:'subagent_update', sessionId:child, ...meta });
  const msg = (session, text) => update(session, { sessionUpdate:'agent_message_chunk', content:{ type:'text', text } });
  const root = 'root', a = 'child', b = 'grand';
  const waiters = new Map(), cancellations = [];
  let caps, seq = 0;
  function ask(owner, kind) {
    const id = 'q' + seq++;
    return new Promise(resolve => {
      waiters.set(id, resolve);
      send({ id, method:'session/request_permission', params:{ sessionId:owner, toolCall:{ toolCallId:'same', kind, title:'操作' },
        options:[{ optionId:'once', kind:'allow_once', name:'允许一次' },{ optionId:'no', kind:'reject_once', name:'拒绝' }] } });
    });
  }
  function history() {
    announce(root, a, { title:'调查员', capabilities:{ cancel:{} }, state:{ state:'running' } });
    announce(a, b);
    for (const text of ['你','好']) msg(a, text);
    update(a, { sessionUpdate:'tool_call', toolCallId:'same', title:'文件', kind:'read' });
    update(a, { sessionUpdate:'tool_call_update', toolCallId:'same', status:'completed' });
    msg(a, '你好');
    for (const owner of [a,b]) {
      update(owner, { sessionUpdate:'session_message', messageId:'m', senderSessionId:root });
      for (const text of ['给',owner]) update(owner, { sessionUpdate:'session_message_chunk', messageId:'m', content:{ type:'text', text } });
    }
    update(root, { sessionUpdate:'session_message', messageId:'tx', recipientSessionId:a, content:[{ type:'text', text:'交办' }] });
  }
  createInterface({ input:process.stdin }).on('line', async line => {
    const { id, method, params:p, result } = JSON.parse(line);
    if (!method) { waiters.get(id)?.(result.outcome); waiters.delete(id); return; }
    if (method === 'initialize') {
      caps = p.clientCapabilities;
      return reply(id, { protocolVersion:1, agentCapabilities:{ loadSession:true, sessionCapabilities:
        profile === 'noDirs' ? {} : { additionalDirectories:{}, list:{} } } });
    }
    if (method === 'session/list') {
      const dir = process.cwd(), native = path.join(dir,'native');
      const row = (sessionId,cwd) => ({ sessionId,cwd,receivedCwd:p.cwd ?? null });
      const listed = new URL(pathToFileURL(path.join(dir,'历史 20%')).href);
      const found = !p.cursor ? [row('root',dir),row('foreign',path.join(dir+'-else','x')),
        row('deep',path.join(native,'nested')),row('historical',listed.href),row('missing',null)]
        : [row('native',native),row('relative','native'),row('broken','file://%bad')];
      return reply(id,{sessions:p.cwd ? found.filter(r=>r.cwd===p.cwd) : found,nextCursor:p.cursor?null:'second'});
    }
    if (method === 'session/new' || method === 'session/load') {
      if (profile === 'early') {
        msg('foreign','不可见');
        announce('foreign','impostor');
        msg('impostor','不可见');
        msg(root, '家长');
        history();
      }
      if (['replay','grant','fail'].includes(profile)) history();
      if (profile === 'child-config') {
        announce(root,a);
        update(a,{sessionUpdate:'config_option_update',configOptions:[{id:'model',currentValue:'old-model'}]});
      }
      if (profile === 'fail') return send({ id, error:{ code:-32000,message:'载入失败' } });
      reply(id, { sessionId:root, caps, params:p, cli:process.argv.slice(2), openedBy:method });
      if (profile === 'grant') announce(root, a, { capabilities:{cancel:{}}, state:{state:'requires_action'} });
      return;
    }
    if (method === 'session/cancel') { cancellations.push(p.sessionId); return; }
    if (method !== 'session/prompt') return;
    const [action, owner, kind] = p.prompt[0].text.split(' ');
    if (action === 'tree') {
      msg(a, '丢弃');
      announce('foreign','impostor');
      announce(root,a,{title:'调查员',capabilities:{cancel:{}},state:{state:'running'}});
      announce(a,b,{title:'核查员',capabilities:{cancel:{}},state:{state:'running'}});
      announce(a,a); announce(b,root); announce(b,a); announce(root,b,{title:'错误归属'});
      msg(a,'孩子'); msg(b,'孙辈'); msg('impostor','丢弃'); msg(root,'主回答');
      update(b,{sessionUpdate:'current_mode_update',currentModeId:'rogue'});
    }
    if (action === 'config') update(a,{sessionUpdate:'config_option_update',configOptions:[
      {id:'model',currentValue:'gemini-4-hydrogen'}, {id:'thought_level',currentValue:'xhigh'}]});
    if (action === 'history') history();
    if (action === 'ask') return reply(id, await ask(owner,kind));
    if (action === 'parallel') {
      const answers = Promise.all([ask(a,'read'),ask(b,'read')]);
      // The parent turn ends while its children's approvals remain pending.
      reply(id,{stopReason:'end_turn'});
      update(root,{sessionUpdate:'peer_answers',answers:await answers});
      return;
    }
    if (action === 'background') {
      reply(id,{stopReason:'end_turn'});
      setTimeout(async()=>update(root,{sessionUpdate:'peer_answers',answers:[await ask(owner,'edit')]}),15);
      return;
    }
    if (action === 'patch') announce(root,a,JSON.parse(owner));
    if (action === 'stopped') announce(a,b,{state:{state:'idle',stopReason:'cancelled'}});
    reply(id, { stopReason:'end_turn', cancellations });
  });
}

const base = path.join(tmpdir(),'agy-child-sessions');
async function workspace(t) {
  await mkdir(base,{recursive:true});
  const dir = await mkdtemp(path.join(base,'fixture-'));
  t.after(async () => {
    assert.equal(path.dirname(dir),path.normalize(base));
    await rm(dir,{recursive:true,force:true});
  });
  return dir;
}
function peer(cwd, opts = {}, profile = 'normal', flags = []) {
  return new Agent({ cwd, command:process.execPath, args:['--input-type=module','-e','(' + syntheticPeer.toString() + ')()','--',profile,...flags],
    requestTimeoutMs:3000, promptTimeoutMs:3000, ...opts });
}
const prompt = (agent, text) => agent.prompt([{ type:'text', text }]);
const yes = { outcome:'selected', optionId:'once' };
const no = { outcome:'cancelled' };

test('opt-in, pre-new identity, nested announcements, isolated updates and irrevocable parentage', async t => {
  const dir = await workspace(t);
  const events = [], main = [];
  const agent = peer(dir, { onChild:e=>events.push(e), onUpdate:u=>main.push(u) },'early');
  try {
    assert.deepEqual((await agent.open()).caps,{subagents:{}});
    assert.deepEqual(main.map(u=>u.content.text),['家长']);
    const initial = events.length;
    await prompt(agent,'tree');
    assert.deepEqual(events.slice(initial).filter(e=>e.update.sessionUpdate==='subagent_update').map(e=>[e.sessionId,e.update.sessionId]),
      [['root','child'],['child','grand']]);
    assert.equal(main.at(-1).content.text,'主回答');
    assert.equal(main.length,2);
    assert.equal(agent.childStatus('impostor'),null);
    assert.equal(agent.cancelChild('root'),false);
    assert.equal(agent.cancelChild('impostor'),false);
  } finally { await agent.close(); }
  const legacy = peer(dir, { onUpdate:u=>main.push(u), onPermission:()=>yes });
  try {
    assert.deepEqual((await legacy.open()).caps,{});
    await prompt(legacy,'tree');
    assert.deepEqual(await prompt(legacy,'ask child read'),no);
    assert.equal(legacy.childStatus('child'),null);
    assert.equal(legacy.cancelChild('grand'),false);
    assert.ok(!main.some(u=>u.content?.text==='孙辈'));
  } finally { await legacy.close(); }
});

test('session/new and session/load forward every --add-dir and negotiate before opening', async t => {
  const dir = await workspace(t);
  const dirs = [path.join(dir,'项目 A'),path.join(dir,'B %')];
  const flags = ['--sandbox','--add-dir',dirs[0],'--agent','helper','--add-dir',dirs[1]];
  for (const sessionId of [undefined,'root']) {
    for (const [profile,args] of [['normal',flags],['noDirs',[]],['noDirs',flags],['normal',['--add-dir']]]) {
      const agent = peer(dir,{},profile,args);
      try {
        if (profile==='noDirs' && args.length) await assert.rejects(agent.open(sessionId),/sessionCapabilities.additionalDirectories/);
        else if (args.length===1) await assert.rejects(agent.open(sessionId),/完整的目录/);
        else {
          const info = await agent.open(sessionId);
          assert.equal(info.openedBy,sessionId?'session/load':'session/new');
          assert.deepEqual(info.cli,args);
          if (args.length) assert.deepEqual(info.params.additionalDirectories,dirs);
          else assert.equal(Object.hasOwn(info.params,'additionalDirectories'),false);
        }
      } finally { await agent.close(); }
    }
  }
});

test('list scopes all pages to direct workbench children using reported cwd, without sending a cwd filter', async t => {
  const dir = await workspace(t);
  const agent = peer(dir);
  try {
    const exact = await agent.list();
    assert.deepEqual(exact.map(s=>s.sessionId),['root']);
    assert.equal(exact[0].receivedCwd,dir);
    const rows = await agent.list({workbenchRoot:dir});
    assert.deepEqual(rows.map(s=>s.sessionId),['historical','native']);
    for (const [i,name] of ['历史 20%','native'].entries()) {
      const normalized = path.join(dir,name);
      assert.equal(rows[i].workbenchCwd,process.platform==='win32'?normalized.toLowerCase():normalized);
      assert.equal(rows[i].receivedCwd,null);
    }
    await assert.rejects(agent.list({workbenchRoot:'relative'}),/无效/);
  } finally { await agent.close(); }
});

test('child permission reaches the same parent Plan/Build checks and manual approval displays its source', async t => {
  // Chats resolves a CLI at import time. This suite also runs on machines
  // without agy and never needs the user's configured executable.
  const savedBin = process.env.AGY_BIN;
  process.env.AGY_BIN = process.execPath;
  let Chats;
  try { ({ Chats } = await import('../lib/chat.mjs')); }
  finally {
    if (savedBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = savedBin;
  }
  const dir = await workspace(t), store = new Store(dir);
  const id = store.newThread(store.addRepo(dir),'root','子会话测试',undefined,'plan',false);
  let manual, reviewed = [], sources = [];
  const chats = new Chats(store, e => { if (e.kind==='approval') manual.resolve(); }, {
    before:async (...args)=>reviewed.push(args),
  });
  chats.runtime(id).busy = true;
  const agent = peer(dir,{ onChild:()=>{}, onPermission:(p,source)=>{
    sources.push(source);
    return chats.permission(id,p,source);
  } });
  try {
    await agent.open();
    await prompt(agent,'tree');
    assert.deepEqual(await prompt(agent,'ask foreign edit'),no);
    assert.equal(sources.length,0);
    assert.deepEqual(await prompt(agent,'ask grand edit'),no);
    assert.match(store.messages(id).at(-1).text,/核查员.*grand/);
    assert.equal(sources.at(-1).parentSessionId,'child');
    assert.equal(sources.at(-1).rootSessionId,'root');
    manual = Promise.withResolvers();
    const turn = prompt(agent,'ask child read');
    await manual.promise;
    const [pending] = chats.view(id).permissions;
    assert.match(pending.title,/调查员.*child/);
    await chats.answer(id,pending.id,'once');
    assert.deepEqual(await turn,yes);
    store.set(id,{mode:'build',auto:true});
    assert.deepEqual(await prompt(agent,'ask grand edit'),yes);
    assert.match(reviewed.at(-1)[2].title,/核查员.*grand/);
  } finally { await agent.close(); store.close(); }
});

test('cancel is scoped, requires an object capability, and preserves descendants and post-turn requests', async t => {
  const dir = await workspace(t);
  const ready = Promise.withResolvers(), replies = new Map(), answers = [], signals = [];
  let waiter;
  const agent = peer(dir,{ onChild:()=>{}, onUpdate:u=>{
    if (u.sessionUpdate === 'peer_answers') { answers.push(u.answers); waiter.resolve(); }
  }, onPermission:(p,source)=>{
    if (!source?.parentSessionId) return yes;
    signals.push(source.signal);
    const pending = Promise.withResolvers();
    replies.set(source.sessionId,pending);
    if (replies.size===2) ready.resolve();
    return pending.promise;
  } });
  try {
    await agent.open(); await prompt(agent,'tree');
    for (const cap of [null, {}, {cancel:null}, {cancel:true}, {cancel:[]}]) {
      await prompt(agent,'patch ' + JSON.stringify({capabilities:cap}));
      assert.equal(agent.cancelChild('child'),false);
    }
    await prompt(agent,'patch {"capabilities":{"cancel":{}}}');
    await prompt(agent,'patch {"description":"changed"}');
    waiter = Promise.withResolvers();
    await prompt(agent,'parallel'); await ready.promise;
    assert.equal(agent.cancelChild('child'),true);
    assert.equal(agent.cancelChild('child'),false);
    assert.equal(signals[0].aborted,true);
    assert.equal(signals[1].aborted,false);
    assert.equal(agent.childStatus('child').state.state,'running');
    replies.get('child').resolve(yes);
    replies.get('grand').resolve(yes);
    await waiter.promise;
    assert.deepEqual(answers.pop(),[no,yes]);
    assert.deepEqual((await prompt(agent,'check')).cancellations,['child']);
    await prompt(agent,'patch {"state":{"state":"idle","stopReason":"cancelled"}}');
    assert.equal(agent.childStatus('child').stopping,false);
    assert.equal(agent.childStatus('child').state.stopReason,'cancelled');
    waiter = Promise.withResolvers();
    await prompt(agent,'background root');
    await waiter.promise;
    assert.deepEqual(answers.pop(),[yes]);
  } finally { await agent.close(); }
});

test('SQLite live history, partial/repeated loads, wire boundary, failed load and process restart', async t => {
  const dir = await workspace(t);
  let store = new Store(dir), children = new ChildSessions(store);
  const id = store.newThread(null,'root');
  const other = store.newThread();
  const events = [];
  const opts = { onChild:e=>{ events.push(e.type); children.record(id,e); } };
  const list = agent=>children.action({id,op:'list'},agent);
  const history = (sessionId,thread=id)=>children.action({id:thread,op:'history',sessionId}).items;
  let agent = peer(dir,opts);
  try {
    await agent.open(); await prompt(agent,'history');
    const original = history('child');
    assert.deepEqual(original.map(r=>r.kind),['state','agent','tool','agent','directed']);
    assert.equal(original[2].toolKind,'read');
    assert.equal(original[2].status,'completed');
    assert.deepEqual(original.filter(r=>r.kind==='agent').map(r=>r.content[0].text),['你好','你好']);
    assert.equal(original.at(-1).content[0].text,'给child');
    assert.equal(history('grand').at(-1).content[0].text,'给grand');
    assert.equal(history('root')[0].recipientSessionId,'child');
    assert.equal(list(agent).items[0].canCancel,true);
    assert.equal(list(agent).rootMessages,true);
    assert.deepEqual(store.messages(id),[]);
    assert.deepEqual(children.action({id:other}).items,[]);
    assert.throws(()=>history('child',other),/找不到/);
    await agent.close(); store.close();
    store = new Store(dir); children = new ChildSessions(store);
    assert.equal(list().items[0].live,false);
    for (const profile of ['replay','replay','fail','grant']) {
      events.length = 0;
      agent = peer(dir,opts,profile);
      if (profile==='fail') {
        await assert.rejects(agent.open('root'),/载入失败/);
        assert.deepEqual(events,[]);
        assert.equal(agent.childStatus('child'),null);
      } else {
        await agent.open('root');
        await prompt(agent,'check'); // Drain the peer's post-response pipe write.
        assert.equal(events[0],'replay');
        const child = list(agent).items[0];
        assert.equal(child.canCancel,profile==='grant');
        assert.deepEqual(child.state,profile==='grant'?{state:'requires_action'}:null);
        if (profile==='replay') assert.throws(()=>children.action({id,op:'cancel',sessionId:'child'},agent),/不能停止/);
        else {
          assert.deepEqual(children.action({id,op:'cancel',sessionId:'child'},agent),{requested:true});
          assert.deepEqual((await prompt(agent,'check')).cancellations,['child']);
        }
      }
      if (profile!=='grant') assert.deepEqual(history('child'),original);
      assert.equal(history('root').length,1);
      await agent.close();
    }
    const pre = history('child');
    const invalid = { type:'replay', rootSessionId:'root', updates:[
      {sessionId:'child',update:{sessionUpdate:'notice',message:'不应写入'}},
      {sessionId:'root',update:{sessionUpdate:'subagent_update',sessionId:'grand'}},
    ] };
    assert.throws(()=>children.record(id,invalid),/其他父会话/);
    assert.deepEqual(history('child'),pre);
    assert.throws(()=>children.action({id,op:'cancel',sessionId:'root'},agent),/不能停止/);
  } finally { await agent.close(); store.close(); }
});

test('partial replay retains missing and repeated items, later tool outcome, and stable message IDs across chunk boundaries', async t => {
  const dir = await workspace(t), store = new Store(dir), children = new ChildSessions(store);
  const id = store.newThread(null,'root');
  const a = (sessionId,update)=>({sessionId,update});
  const state = state=>a('root',{sessionUpdate:'subagent_update',sessionId:'child',state:{state}});
  const text = (text,messageId)=>a('child',{sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text}});
  const tool = status=>a('child',{sessionUpdate:'tool_call_update',toolCallId:'t',status});
  const save = f=>children.record(id,{type:'update',rootSessionId:'root',...f});
  const replay = updates=>children.record(id,{type:'replay',rootSessionId:'root',updates});
  const read = ()=>children.action({id,op:'history',sessionId:'child'}).items;
  try {
    for (const f of [state('running'),text('相'),text('同'),tool('completed'),text('相同'),text('一','m'),text('二','m'),state('idle')]) save(f);
    const original = read();
    replay([state('running'),text('相同'),tool('pending'),text('一','m')]);
    assert.deepEqual(read(),original);
    assert.deepEqual(children.action({id}).items[0].lastState,{state:'idle'});
    const extended = [state('running'),text('相同'),tool('completed'),text('相同'),text('一二三','m'),state('idle'),
      a('child',{sessionUpdate:'session_message',messageId:'dm',senderSessionId:'external',content:[{type:'text',text:'第一版'}]}),
      a('child',{sessionUpdate:'session_message',messageId:'dm',senderSessionId:null,recipientSessionId:'child',content:null}),
      a('child',{sessionUpdate:'session_message_chunk',messageId:'dm',content:{type:'text',text:'第二版'}})];
    replay(extended); const latest = read(); replay(extended);
    assert.deepEqual(read(),latest);
    assert.equal(latest.find(x=>x.messageId==='m').content[0].text,'一二三');
    assert.deepEqual(latest.at(-1).content,[{type:'text',text:'第二版'}]);
    assert.equal(latest.at(-1).senderSessionId,null);
    replay([a('child',{sessionUpdate:'session_message',messageId:'dm',senderMessageId:'other-view'})]);
    assert.deepEqual(read().at(-1).content,[{type:'text',text:'第二版'}]);
    assert.equal(children.action({id}).items.length,1);
    for (let i=0;i<115;i++) save(text(String(i),'page-'+i));
    const api = before=>children.action({id,op:'history',sessionId:'child',before});
    const page = api(); assert.equal(page.items.length,100);
    const first = api(page.before); assert.equal(first.before,null);
    assert.equal(new Set([...first.items,...page.items].map(i=>i.seq)).size,latest.length+115);
  } finally { store.close(); }
});

test('viewer command follows selection, and a late list response cannot replace another thread dialog', async t => {
  let threadId = null, painted = false, requested;
  const gate = Promise.withResolvers();
  t.mock.method(globalThis,'setTimeout',()=>{ throw Error('stale dialog scheduled another refresh'); });
  globalThis.document = {createElement:()=>({})};
  t.after(()=>{ delete globalThis.document; });
  const ctx = {get:()=>({threadId}), dialog:()=>({current:()=>true,body:{append(){},replaceChildren(){painted=true;}}}),
    api:(op,b)=>{requested=[op,b];return gate.promise;}};
  const [command] = childCommands(ctx);
  assert.equal(command.enabled(),false);
  threadId='thread-1'; assert.equal(command.enabled(),true);
  const opened = command.run();
  assert.deepEqual(requested,['children',{id:threadId,op:'list'}]);
  threadId='thread-2';
  gate.resolve({rootSessionId:'root',items:[],rootMessages:false});
  await opened; assert.equal(painted,false);
});

test('child configuration is read-only and historical until the child reports after load', async t => {
  const dir=await workspace(t), store=new Store(dir), children=new ChildSessions(store);
  const id=store.newThread(null,'root'), agent=peer(dir,{onChild:e=>children.record(id,e)},'child-config');
  const list=()=>children.action({id},agent).items[0];
  try {
    await agent.open('root');
    assert.equal(list().lastSelection.model.value,'old-model');
    assert.equal(list().selection,null);
    await prompt(agent,'config');
    assert.equal(list().selection.model.value,'gemini-4-hydrogen');
    assert.equal(list().selection.effort.value,'xhigh');
    assert.throws(()=>children.action({id,op:'configure',sessionId:'child'},agent),/无效/);
    await agent.close();
    assert.equal(list().selection,null);
    assert.equal(list().lastSelection.effort.value,'xhigh');
  } finally { await agent.close(); store.close(); }
});
