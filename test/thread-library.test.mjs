import {sampleModels} from '../fixtures/models.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Agent } from '../lib/acp.mjs';
import { Chats } from '../lib/chat.mjs';
import { Store } from '../lib/store.mjs';
import { ThreadLibrary } from '../lib/thread-library.mjs';
import { threadCommands, jumpToMessage } from '../public/thread-library.js';

function fixture(t) {
  const parent = tmpdir();
  mkdirSync(parent, {recursive:true});
  const dir = mkdtempSync(path.join(parent, 'test-'));
  const events = [], chats = {blocks:Chats.prototype.blocks, runtime:() => ({info:{capabilities:{promptCapabilities:{image:true}}}})};
  const env = {dir, events, chats};
  function open() {
    env.store = new Store(dir);
    chats.store = env.store;
    env.lib = new ThreadLibrary(env.store, chats, event => events.push(event));
  }
  open();
  env.reopen = () => { env.store.close(); open(); };
  t.after(() => { env.store.close(); rmSync(dir, {recursive:true, force:true}); });
  return env;
}

function sample(env) {
  const repo = env.store.addRepo(env.dir);
  const id = env.store.newThread(repo, 'original-session', '设计 100%_方案');
  const messages = [
    {id:'first', type:'user', text:'记住青苹果', files:['目录/笔记.md'], imageCount:1},
    {id:'tool', type:'tool', title:'读取文件', name:'Read', status:'completed', input:{path:'笔记.md'}, output:{result:'检索码 Äpfel'}},
    {id:'chosen', type:'text', text:'答案是青苹果。'},
    {id:'later', type:'user', text:'分叉点之后的秘密'},
  ];
  for (const m of messages) env.store.saveMessage(id, m);
  return {id, repo, messages};
}

test('existing threads, idempotent pin/archive, persistence and restore preserve the original session and transcript', async t => {
  const env = fixture(t), {id, messages} = sample(env);
  const row = env.store.thread(id);
  assert.deepEqual(env.lib.threads().map(t => [t.pinned, t.archived]), [[false,false]]);
  for (let i = 0; i < 2; i++) await env.lib.handle({operation:'pin', id, pinned:true});
  await env.lib.handle({operation:'archive', id, archived:true});
  env.reopen();
  assert.deepEqual(env.lib.threads().map(t => [t.pinned, t.archived]), [[true,true]]);
  await env.lib.handle({operation:'archive', id, archived:false});
  assert.deepEqual(env.lib.threads().map(t => [t.pinned, t.archived]), [[true,false]]);
  await env.lib.handle({operation:'pin', id, pinned:false});
  assert.deepEqual(env.store.thread(id), row);
  assert.deepEqual(env.store.messages(id), messages);
  assert.deepEqual(env.events.at(-1), {kind:'state',threadId:id});
  await assert.rejects(env.lib.handle({operation:'delete', id}), /未知/);
  await assert.rejects(env.lib.handle({operation:'archive', id, archived:'false'}), /明确/);
  await assert.rejects(env.lib.handle({operation:'pin', id:'absent', pinned:true}), /找不到/);
});

test('literal search covers project, unbound and archived threads, titles, messages, tool data and files', async t => {
  const env = fixture(t), {id} = sample(env);
  const second = env.store.newThread(null, null, '青苹果计划');
  env.store.saveMessage(second, {id:'other', type:'thought', text:'查找青苹果'});
  await env.lib.handle({operation:'archive', id:second, archived:true});
  const search = args => env.lib.handle({operation:'search', ...args});
  const hits = (await search({query:' 青苹果 '})).results;
  assert.deepEqual(hits.map(h => h.messageId || h.kind), ['title','other','chosen','first']);
  assert.deepEqual(hits.filter(h => h.archived).map(h => h.threadId), [second,second]);
  assert.deepEqual((await search({id, query:'青苹果'})).results.map(h => h.messageId), ['chosen','first']);
  assert.equal((await search({query:'äPFEL'})).results[0].messageId, 'tool');
  assert.equal((await search({query:'目录/笔记'})).results[0].messageId, 'first');
  assert.equal((await search({query:'100%_'})).results[0].kind, 'title');
  assert.deepEqual((await search({query:"%' OR 1=1 --"})).results, []);
  await assert.rejects(search({query:' '}), /查找/);
  await assert.rejects(search({query:'x', id:''}), /对话编号/);
  await assert.rejects(search({id, query:'x', cursor:{kind:'title',seq:3}}), /游标/);
  await assert.rejects(search({query:'x', limit:3000}), /每页/);
});

test('keyset pagination spans title and message results and can reach early hits in long histories', async t => {
  const {lib,store} = fixture(t), id = store.newThread(null,null,'命中');
  for (let i = 0; i < 113; i++) store.saveMessage(id, {id:'m' + i, type:'text', text:'命中 ' + i});
  const all = [];
  let cursor;
  do {
    const page = await lib.handle({operation:'search',query:'命中',cursor,limit:1});
    all.push(...page.results.map(r => r.messageId || r.kind));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(all, ['title', ...Array.from({length:113}, (_,i) => 'm' + (112-i))]);
  store.db.prepare('INSERT INTO messages(threadId,id,data) VALUES (?,?,?)')
    .run(id, 'legacy', JSON.stringify({type:'user', text:'老消息'}));
  assert.equal((await lib.handle({operation:'search',query:'老消息'})).results[0].messageIndex, 113);
  assert.deepEqual(await lib.handle({operation:'copy',id,messageIndex:113}), {text:'老消息'});
  await assert.rejects(lib.handle({operation:'copy',id,messageIndex:0}), /编号/);
});

test('Markdown, JSON and copy preserve order and tool data, including capture metadata', async t => {
  const env = fixture(t), {id, messages} = sample(env);
  env.store.set(id, {title:'CON'});
  const run = (operation, opts = {}) => env.lib.handle({id, operation, ...opts});
  const md = await run('export', {format:'markdown'});
  assert.equal(md.filename, '_CON.md');
  assert.match(md.content, /^# CON[\s\S]*记住青苹果[\s\S]*附图 1 张[\s\S]*检索码 Äpfel[\s\S]*答案是青苹果[\s\S]*分叉点之后的秘密/);
  const json = await run('export', {format:'json'});
  assert.deepEqual(JSON.parse(json.content).messages, messages);
  assert.equal(JSON.parse(json.content).thread.sessionId, 'original-session');
  assert.deepEqual(await run('copy'), {text:md.content});
  assert.deepEqual(await run('copy', {messageId:'chosen'}), {text:messages[2].text});
  assert.match((await run('copy',{messageId:'tool'})).text, /检索码 Äpfel/);
  await assert.rejects(run('export', {format:'html'}), /Markdown/);
  const other = env.store.newThread();
  await assert.rejects(env.lib.handle({operation:'copy', id:other, messageId:'chosen'}), /不在/);
});

test('fork is atomic and inclusive, keeps a frozen snapshot and never assigns the parent session', async t => {
  const env = fixture(t), {id,repo,messages} = sample(env);
  const {lib,store} = env;
  const other = store.newThread();
  const clone = () => lib.handle({operation:'fork', id, messageId:'chosen'});
  await assert.rejects(lib.handle({operation:'fork', id:other, messageId:'chosen'}), /不在/);
  const save = store.saveMessage.bind(store);
  let writes = 0;
  store.saveMessage = (...args) => { if (++writes === 2) throw Error('写入中断'); save(...args); };
  await assert.rejects(clone(), /写入中断/);
  store.saveMessage = save;
  assert.equal(store.threads().length, 2);
  assert.equal(env.events.length, 0);
  const child = await clone();
  assert.equal(child.repoId,repo);
  assert.equal(store.thread(child.id).sessionId,null);
  assert.equal(store.thread(child.id).model,'gemini-3.8-flash-low');
  const copies = store.messages(child.id);
  assert.deepEqual(copies.map(({id,...m})=>m), messages.slice(0,3).map(({id,...m})=>m));
  assert.equal(new Set([...copies,...messages].map(m=>m.id)).size, copies.length + messages.length);
  store.saveMessage(id, {...messages[2],text:'原线程后来又输出了文字'});
  assert.deepEqual(store.messages(child.id),copies);
  const grandchild = await lib.handle({operation:'fork',id:child.id,messageId:copies[0].id});
  assert.equal(store.messages(grandchild.id).length,1);
  assert.equal(store.thread(grandchild.id).sessionId,null);
});

test('ACP prompt boundary receives the actual frozen prefix and user blocks once per independent session, including after restart', async t => {
  const env = fixture(t), {id} = sample(env);
  const {id:child} = await env.lib.handle({operation:'fork', id, messageId:'chosen'});
  const blocks = [{type:'text',text:'那个答案是什么？'}, {type:'text',text:'项目目录'}];
  const calls = [];
  const send = async contents => { calls.push(contents); return {stopReason:'end_turn',usage:{totalTokens:15}}; };
  await assert.rejects(env.lib.prompt(child,blocks,send), /独立/);
  assert.throws(()=>env.lib.assertNativeReady(child), /分叉前文/);
  env.lib.assertNativeReady(id);
  env.store.set(child,{sessionId:'child-session'});
  env.store.saveMessage(child, {id:'new-question', type:'user', text:'那个答案是什么？'});
  const reply = await env.lib.prompt(child,blocks,send);
  env.lib.assertNativeReady(child);
  assert.equal(reply.usage.totalTokens,15);
  const prefix = calls[0][0].text;
  for (const value of ['记住青苹果','答案是青苹果','检索码 Äpfel','目录/笔记.md']) assert.ok(prefix.includes(value));
  assert.doesNotMatch(prefix,/分叉点之后的秘密|那个答案是什么/);
  assert.deepEqual(calls[0].slice(1),blocks);
  env.reopen();
  await env.lib.prompt(child,blocks,send);
  assert.strictEqual(calls[1],blocks);
  await env.lib.prompt(id,blocks,send);
  assert.strictEqual(calls[2],blocks);
  env.store.set(child,{sessionId:'replacement'});
  assert.throws(()=>env.lib.assertNativeReady(child), /分叉前文/);
  await env.lib.prompt(child,blocks,send);
  assert.deepEqual(calls[3],calls[0]);
});

test('shared sessions receive no prompt and failures/cancellation keep history available for retry', async t => {
  const env = fixture(t);
  const id = env.store.newThread(null,'same','线索');
  env.store.saveMessage(id,{id:'m',type:'text',text:'真实关键词'});
  const {id:child} = await env.lib.handle({operation:'fork',id,messageId:'m'});
  const blocks = [{type:'text',text:'新输入'}], sent = [];
  env.store.set(child,{sessionId:'same'});
  await assert.rejects(env.lib.prompt(child,blocks,async b=>sent.push(b)), /独立/);
  assert.deepEqual(sent,[]);
  env.store.set(child,{sessionId:'different'});
  await assert.rejects(env.lib.prompt(child,blocks,async b=>{ sent.push(b); throw Error('断开'); }), /断开/);
  await env.lib.prompt(child,blocks,async b=>{ sent.push(b); return {stopReason:'cancelled'}; });
  env.reopen();
  await env.lib.prompt(child,blocks,async b=>{ sent.push(b); return {stopReason:'end_turn'}; });
  assert.equal(sent.length,3);
  for (const call of sent) assert.match(call[0].text, /真实关键词/);
});

for (const operation of ['fork','editResend','regenerate']) test(operation + ' opens a fresh ACP session and sends the question and history on stdio', {timeout:8000}, async t => {
  const {store} = fixture(t);
  const source = store.newThread(null, 'source-native-id', '原会话');
  store.saveMessage(source,{id:'start',type:'user',text:'第一句的暗号'});
  store.saveMessage(source,{id:'cut',type:'text',text:'截止位置的答复'});
  store.saveMessage(source,{id:'after',type:'user',text:'截止之后的消息'});
  store.saveMessage(source,{id:'response',type:'text',text:'旧答案不应重放'});
  store.saveMessage(source,{id:'last',type:'user',text:'更晚的问题'});
  const peer = String.raw`import {createInterface} from 'node:readline';
    const send = obj => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...obj})+'\n');
    createInterface({input:process.stdin}).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      if (method === 'initialize') send({id,result:{protocolVersion:1,agentCapabilities:{}}});
      else if (method === 'session/new') send({id,result:{sessionId:'fresh-native-id',configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'low',options:[{value:'low'}]},
        {id:'mode',currentValue:'default',options:[{value:'default'},{value:'plan'}]}]}});
      else if (method === 'session/prompt') {
        send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',
          content:{type:'text',text:JSON.stringify(params)}}}});
        send({id,result:{stopReason:'end_turn'}});
      } else send({id,error:{code:-32601,message:'Unexpected '+method}});
    });`;
  const agents = [];
  class OfflineAgent extends Agent {
    constructor(settings) {
      super({...settings, command:process.execPath, args:['--input-type=module','-e',peer]});
      agents.push(this);
    }
  }
  let done;
  const drained = new Promise(resolve => { done = resolve; });
  const chats = new Chats(store, event => { if (event.kind === 'repo') done(); }, {}, OfflineAgent, sampleModels);
  const library = new ThreadLibrary(store, chats, () => {});
  const messageId = {fork:'cut',editResend:'after',regenerate:'response'}[operation];
  const {id,draft} = await library.handle({operation,id:source,messageId});
  try {
    assert.equal(agents.length,0);
    const text = operation === 'regenerate' ? draft.text : '分叉后的提问';
    await chats.send(id,{...draft,text});
    await drained;
    assert.equal(store.thread(id).sessionId,'fresh-native-id');
    assert.equal(store.thread(source).sessionId,'source-native-id');
    const reply = store.messages(id).at(-1);
    assert.equal(reply.type,'text',reply.text);
    const wire = JSON.parse(reply.text);
    assert.equal(wire.sessionId,'fresh-native-id');
    assert.match(wire.prompt[0].text,/第一句的暗号/);
    assert.match(wire.prompt[0].text,/截止位置的答复/);
    assert.doesNotMatch(wire.prompt[0].text,/截止之后的消息|分叉后的提问|旧答案不应重放|更晚的问题/);
    assert.equal(wire.prompt[1].text,operation === 'regenerate' ? '截止之后的消息' : '分叉后的提问');
    assert.equal(wire.prompt.length,2);
    assert.equal(store.messages(source).length,5);
    library.assertNativeReady(id);
  } finally { await Promise.all(agents.map(agent => agent.close())); }
});

test('retained images reach the prompt as image blocks; unsupported image input prevents a partial replay', async t => {
  const env = fixture(t);
  const id = env.store.newThread();
  env.store.saveMessage(id,{id:'image',type:'user',text:'图',images:[{mimeType:'image/png',data:'YWJj'}]});
  const {id:child} = await env.lib.handle({operation:'fork',id,messageId:'image'});
  env.store.set(child,{sessionId:'child'});
  env.chats.runtime = () => ({});
  const input = [{type:'text',text:'继续'}];
  await assert.rejects(env.lib.prompt(child,input,() => assert.fail('must not send')), /无法接收图片/);
  env.chats.runtime = () => ({info:{capabilities:{promptCapabilities:{image:true}}}});
  await env.lib.prompt(child,input,async blocks => {
    assert.deepEqual(blocks.slice(1),[{type:'image',mimeType:'image/png',data:'YWJj'}, ...input]);
    assert.doesNotMatch(blocks[0].text, /YWJj/);
    return {stopReason:'end_turn'};
  });
});

test('palette commands track selection, while context actions operate on the clicked thread and message', async t => {
  const env = fixture(t), {id,repo} = sample(env);
  let current = env.store.newThread(), selected, reloads = 0;
  const ctx = {get:() => ({threadId:current,state:{threads:env.lib.threads()}}),
    api:(route,b) => { assert.equal(route,'threadLibrary'); return env.lib.handle(b); },
    select:(...args) => { selected = args; }, reload:async()=>{ reloads++; }, toast(){}};
  const palette = threadCommands(ctx);
  const cmd = (items,id) => items.find(c=>c.id===id);
  const menu = threadCommands(ctx,{threadId:id,messageId:'chosen'});
  await cmd(menu,'thread.pin').run();
  assert.equal(cmd(menu,'thread.pin').enabled(),false);
  assert.equal(cmd(palette,'thread.pin').enabled(),true);
  current = id;
  assert.equal(cmd(palette,'thread.unpin').enabled(),true);
  await cmd(menu,'thread.fork').run();
  assert.equal(selected[0],repo);
  assert.equal(env.store.messages(selected[1]).length,3);
  assert.equal(reloads,2);
});

test('jump waits for the target thread card, expands the trace and focuses the actual hit', async t => {
  const previousDoc = globalThis.document, previousObserver = globalThis.MutationObserver;
  t.after(() => { globalThis.document = previousDoc; globalThis.MutationObserver = previousObserver; });
  const list = {children:[]}, details = {open:false};
  let selected, attached, focused = 0, scrolled = 0;
  globalThis.document = {getElementById:key => key === 'messages' ? list : null};
  globalThis.MutationObserver = class {
    constructor(fn) { this.fn = fn; }
    observe(container) { assert.equal(container,list); attached = this.fn; }
    disconnect() { attached = null; }
  };
  const ctx = {select:(_repo,id)=>{ selected=id; },get:()=>({threadId:selected})};
  const done = jumpToMessage(ctx,{repoId:null,threadId:'target',messageId:'m',type:'tool'});
  assert.equal(selected,'target');
  list.children.push({dataset:{key:'tool:m'},querySelectorAll:()=>[details],focus:()=>{focused++;},scrollIntoView:()=>{scrolled++;}});
  attached();
  await done;
  assert.deepEqual([focused,scrolled,details.open,attached],[1,1,true,null]);
});

test('edit and regenerate branch before the exact user turn, restore available attachments and inherit only the selected model', async t => {
  const env = fixture(t), {store,lib} = env, {id} = sample(env);
  writeFileSync(path.join(env.dir,'notes.txt'),'fixture');
  const image = {name:'截图.png',mimeType:'image/png',data:'YWJj'};
  const question = {id:'later',type:'user',text:'请看第二问',files:['notes.txt','missing.txt'],images:[image],imageCount:3};
  store.saveMessage(id,question);
  store.saveMessage(id,{id:'trace',type:'tool',title:'读第二问附件'});
  store.saveMessage(id,{id:'reply',type:'text',text:'第二问答复'});
  store.saveMessage(id,{id:'newest',type:'user',text:'第三问'});
  store.set(id,{model:'gemini-3.8-flash-high',mode:'build',auto:true});
  const original = store.messages(id);
  for (const [operation,messageId] of [['editResend','later'],['regenerate','reply']]) {
    const branch = await lib.handle({operation,id,messageId});
    assert.deepEqual(branch.draft,{text:question.text,files:['notes.txt'],images:[image]});
    assert.deepEqual(branch.omitted,{files:1,images:2});
    const row = store.thread(branch.id);
    assert.deepEqual([row.model,row.mode,row.auto,row.sessionId],['gemini-3.8-flash-high','build',true,null]);
    assert.deepEqual(store.messages(branch.id).map(m=>m.text),original.slice(0,3).map(m=>m.text));
  }
  const regular = await lib.handle({operation:'fork',id,messageId:'reply'});
  assert.equal(store.thread(regular.id).model,'gemini-3.8-flash-high');
  assert.deepEqual(store.messages(id),original);
  assert.deepEqual([store.thread(id).auto,store.thread(id).mode,store.thread(id).sessionId],[true,'build','original-session']);
});

test('first user can be an attachment-only legacy message, with an empty independent fork and no artificial history', async t => {
  const {store,lib} = fixture(t);
  const id = store.newThread(null,'original','初次提问');
  const image = {mimeType:'image/png',data:'YWJj'};
  store.db.prepare('INSERT INTO messages(threadId,id,data) VALUES (?,?,?)')
    .run(id,'legacy-id',JSON.stringify({type:'user',text:'',images:[image]}));
  store.saveMessage(id,{id:'answer',type:'text',text:'第一问的答复'});
  for (const opts of [{operation:'editResend',messageIndex:0},{operation:'regenerate',messageId:'answer'}]) {
    const branch = await lib.handle({id,...opts});
    assert.deepEqual(branch.draft,{text:'',files:[],images:[{...image,name:'截图 1'}]});
    assert.deepEqual(store.messages(branch.id),[]);
    assert.equal(store.thread(branch.id).sessionId,null);
    store.set(branch.id,{sessionId:'original'});
    await assert.rejects(lib.prompt(branch.id,[],()=>assert.fail('shared session')),/独立/);
    store.set(branch.id,{sessionId:branch.id});
    const blocks = [{type:'image', ...image}];
    await lib.prompt(branch.id,blocks,async actual=>{ assert.strictEqual(actual,blocks); return {stopReason:'end_turn'}; });
  }
});

test('invalid replay targets and lost attachment-only retries create no branch or model request', async t => {
  const {store,lib} = fixture(t), id = store.newThread();
  store.saveMessage(id,{id:'orphan',type:'text',text:'无前文的回答'});
  store.saveMessage(id,{id:'empty',type:'user',text:'',imageCount:1});
  store.saveMessage(id,{id:'reply',type:'text',text:'回答'});
  for (const [operation,messageId,error] of [['regenerate','orphan',/没有用户问题/],['regenerate','reply',/没有可重发/],
    ['regenerate','empty',/助手消息/],['editResend','reply',/用户消息/]]) {
    await assert.rejects(lib.handle({operation,id,messageId}),error);
  }
  assert.equal(store.threads().length,1);
  const branch = await lib.handle({operation:'editResend',id,messageId:'empty'});
  assert.deepEqual(branch.draft,{text:'',files:[],images:[]});
  assert.equal(branch.omitted.images,1);
});

function toolbarFixture(t) {
  const env = fixture(t), {id} = sample(env);
  let selected = id, loaded = id, creates = 0;
  const restored = [], notices = [];
  const ctx = {
    get:()=>({threadId:selected,thread:loaded && {id:loaded,messages:env.store.messages(loaded)},state:{threads:env.lib.threads()}}),
    api:(route,b)=>{ assert.equal(route,'threadLibrary'); creates++; return env.lib.handle(b); },
    select:(_repo,id)=>{ selected = id; loaded = null; },
    reload:async()=>{ const requested = selected; setImmediate(()=>{ if (selected === requested) loaded = requested; }); },
    restorePrompt:async(draft,opts)=>{
      assert.equal(loaded,selected,'must finish loading the selected fork before restoring');
      assert.notEqual(selected,id,'never restore to the original thread');
      restored.push({selected,draft,...opts});
    },
    toast:text=>notices.push(text),
  };
  const command = (messageId,op) => threadCommands(ctx,{threadId:id,messageId}).find(c=>c.id===op);
  return {ctx,env,id,restored,notices,command,creates:()=>creates};
}

test('toolbar restores an editable draft or requests exactly one resend, only after selecting and loading the fork', async t => {
  for (const [op,mid,send] of [['thread.editResend','first',false],['thread.regenerate','chosen',true]]) {
    const {command,env,id,restored,creates,notices} = toolbarFixture(t);
    assert.equal(command('tool',op).enabled(),false);
    assert.equal(command(send?'first':'chosen',op).enabled(),false);
    const action = command(mid,op);
    assert.equal(action.enabled(),true);
    const original = env.store.messages(id);
    await Promise.all([action.run(),action.run()]);
    assert.equal(creates(),1);
    assert.equal(restored.length,1);
    assert.deepEqual(restored[0].draft,{text:'记住青苹果',files:[],images:[]});
    assert.equal(restored[0].send,send);
    assert.deepEqual(env.store.messages(restored[0].selected),[]);
    assert.deepEqual(env.store.messages(id),original);
    assert.ok(notices.some(text=>text.includes('1 张图片')));
  }
});

test('switching away during the creation, selection or loading of a fork never fills or sends a different draft', async t => {
  for (const phase of ['create','select','load']) {
    const {ctx,env,restored,command,notices} = toolbarFixture(t);
    const other = env.store.newThread();
    const select = ctx.select;
    if (phase === 'create') {
      const api = ctx.api;
      ctx.api = async (...args) => { const result = await api(...args); select(null,other); return result; };
    } else if (phase === 'select') {
      ctx.select = async (...args) => { select(...args); await Promise.resolve(); select(null,other); };
    } else ctx.reload = async () => { setImmediate(()=>select(null,other)); };
    await command('chosen','thread.regenerate').run();
    assert.deepEqual(restored,[]);
    assert.equal(ctx.get().threadId,other);
    assert.ok(notices.some(text=>text.includes('切换对话')));
  }
});

test('aside snapshots a streaming reply, completes on an independent plan session and never cancels or rewrites the busy main turn', {timeout:5000}, async t => {
  const {store,dir} = fixture(t);
  const repo = store.addRepo(dir), main = store.newThread(repo,'main-session','主对话');
  store.set(main,{model:'gemini-3.8-flash-medium',mode:'build',auto:true});
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const mainDone = Promise.withResolvers(), asideDone = Promise.withResolvers();
  const opens = [], requests = [], cancels = [];
  class StreamingAgent {
    constructor(options) { this.update = options.onUpdate; }
    async open(sessionId) {
      opens.push(sessionId);
      this.sessionId = sessionId ?? 'aside-session';
      return {sessionId:this.sessionId, configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'medium',options:[{value:'medium'}]},
        {id:'mode',currentValue:sessionId ? 'default' : 'plan',options:[{value:'default'},{value:'plan'}]},
      ]};
    }
    async prompt(blocks) {
      const chunk = text => this.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
      requests.push({id:this.sessionId,blocks});
      if (this.sessionId === 'main-session') {
        chunk('主线前半句');
        started.resolve();
        await resume.promise;
        chunk('，以及后来才写的后半句');
      } else chunk('旁问单独回答');
      return {stopReason:'end_turn'};
    }
    cancel() { cancels.push(this.sessionId); }
    close() {}
  }
  const chats = new Chats(store, event => {
    if (event.kind === 'repo') (event.threadId === main ? mainDone : asideDone).resolve();
  }, {begin:async()=>{},end:async()=>{}}, StreamingAgent, sampleModels);
  const lib = new ThreadLibrary(store,chats,()=>{});
  try {
    await chats.send(main,{text:'继续主任务'});
    await started.promise;
    const snapshot = store.messages(main);
    const branch = await lib.handle({operation:'aside',id:main,text:'  为什么这样设计？  '});
    await asideDone.promise;
    assert.deepEqual(Object.keys(branch).sort(),['id','repoId']);
    assert.equal(branch.repoId,repo);
    const row = store.thread(branch.id);
    assert.deepEqual([row.title,row.sessionId,row.mode,row.auto,row.model],
      ['旁问 · 为什么这样设计？','aside-session','plan',false,'gemini-3.8-flash-medium']);
    assert.deepEqual(opens,['main-session',undefined]);
    assert.deepEqual(requests.map(r=>r.id),['main-session','aside-session']);
    const blocks = requests[1].blocks;
    assert.match(blocks[0].text,/继续主任务/);
    assert.match(blocks[0].text,/主线前半句/);
    assert.doesNotMatch(blocks[0].text,/后来才写|为什么这样设计/);
    assert.equal(blocks[1].text,'为什么这样设计？');
    assert.equal(chats.runtime(main).busy,true);
    assert.deepEqual(cancels,[]);
    assert.deepEqual(store.messages(main),snapshot);
    resume.resolve();
    await mainDone.promise;
    assert.equal(chats.runtime(main).busy,false);
    assert.deepEqual(cancels,[]);
    assert.deepEqual(store.messages(main).map(m=>m.text),['继续主任务','主线前半句，以及后来才写的后半句']);
    assert.deepEqual(store.messages(branch.id).map(m=>m.text),['继续主任务','主线前半句','为什么这样设计？','旁问单独回答']);
  } finally { resume.resolve(); chats.close(); }
});

test('aside accepts an empty timeline, sends only to the child and rejects an empty or oversized question before forking', async t => {
  const {store,lib,chats} = fixture(t);
  const main = store.newThread(), calls = [];
  chats.send = async (id,input) => { calls.push({id,input}); };
  for (const text of ['  ',null,'x'.repeat(200001)]) {
    await assert.rejects(lib.handle({operation:'aside',id:main,text}),/旁问问题/);
  }
  assert.equal(store.threads().length,1);
  const branch = await lib.handle({operation:'aside',id:main,text:'首个旁问'});
  assert.equal(branch.repoId,null);
  assert.notEqual(branch.id,main);
  assert.deepEqual(calls,[{id:branch.id,input:{text:'首个旁问'}}]);
  assert.deepEqual(store.messages(main),[]);
  store.set(branch.id,{sessionId:'empty-side-session'});
  const blocks = [{type:'text',text:'首个旁问'}];
  await lib.prompt(branch.id,blocks,async actual=>{ assert.strictEqual(actual,blocks); return {stopReason:'end_turn'}; });
  chats.send = async id=>{ assert.notEqual(id,main); throw Error('无法发送'); };
  await assert.rejects(lib.handle({operation:'aside',id:main,text:'发送出错的旁问'}),/旁问分支已创建，发送失败/);
  assert.deepEqual(store.messages(main),[]);
});
