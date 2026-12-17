import {sampleModels} from '../fixtures/models.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { setImmediate as nextTick } from 'node:timers/promises';
import { Attention } from '../lib/attention.mjs';
import { Chats } from '../lib/chat.mjs';
import { Store } from '../lib/store.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(process.env.REPO_TEST_TMP || os.tmpdir(), 'attention-'));
  const store = new Store(dir);
  const repoId = store.addRepo(dir);
  const sid = randomUUID(), id = store.newThread(repoId, sid, '合成计划', undefined, 'plan', false);
  const brainDir = path.join(dir,'brain'), sessionDir = path.join(brainDir,sid);
  await mkdir(sessionDir, {recursive:true});
  const sent = [], hooks = {};
  class Peer {
    constructor({onExit}) { this.onExit = onExit; }
    async open(sessionId) {
      if (hooks.open) await hooks.open();
      this.mode = {id:'mode', currentValue:'plan', options:[{value:'plan'},{value:'default'}]};
      return {sessionId:sessionId ?? randomUUID(), configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'low',options:[{value:'low'}]}, this.mode,
      ]};
    }
    async configure(key, value) {
      if (key === 'mode') this.mode.currentValue = value;
    }
    async prompt(blocks) { sent.push({mode:this.mode.currentValue,blocks}); return {stopReason:'end_turn'}; }
    close() { this.onExit(); }
  }
  const review = {before:async()=>{}, begin:async()=>{if (hooks.beforePrompt) await hooks.beforePrompt();}, end:async()=>{}};
  const chats = new Chats(store, () => {}, review, Peer, sampleModels);
  const attention = new Attention(store, chats, {brainDir});
  const preview = source => attention.handle({op:'preview',id,source});
  const approve = plan => attention.handle({op:'approve',id,source:plan.source,version:plan.version});
  t.after(async () => {
    chats.close(); store.close();
    await rm(dir, {recursive:true, force:true});
  });
  return {id,repoId,sid,chats,store,attention,sessionDir,hooks,sent,preview,approve};
}

async function settled(chats,id) {
  for (let i=0; i<1000; i++) {
    const s = chats.runtime(id);
    if (!s.busy && !s.settingsBusy) return;
    await nextTick();
  }
  assert.fail('approval lock did not settle');
}

test('versioned artifact uses exact disk contents, dispatches once and rejects an older review',async t => {
  const f = await fixture(t);
  const file = path.join(f.sessionDir,'implementation_plan.md');
  await writeFile(path.join(f.sessionDir,'walkthrough.md'),'unrelated');
  await writeFile(file,'A\r\n');
  const old = await f.preview();
  const text = '# 实施计划\r\n\r\n1. 保留手工修改。  \r\n2. 运行测试。\r\n';
  await writeFile(file,text);
  await assert.rejects(f.approve(old), /重新|变化/);
  assert.equal(f.store.thread(f.id).mode,'plan');
  assert.deepEqual(f.sent,[]);
  const plan = await f.preview();
  assert.equal(plan.text,text);
  assert.deepEqual(plan.sources.map(s=>s.label),['implementation_plan.md']);
  const result = await f.attention.handle({op:'approve', id:f.id, source:plan.source,
    version:plan.version, text:'client supplied replacement'});
  await settled(f.chats,f.id);
  assert.equal(result.accepted,true);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].mode,'default');
  const dispatched = f.sent[0].blocks[0].text;
  assert.ok(dispatched.endsWith(text));
  assert.ok(!dispatched.includes('client supplied replacement'));
  assert.equal(f.store.messages(f.id).at(-1).text,dispatched);
  assert.equal(f.chats.sessions.details(f.id).approvedPlan.messageId,result.messageId);
  assert.equal((await f.approve(plan)).alreadyApproved,true);
  assert.equal(f.sent.length,1);
});

test('the current planning reply can be approved without a file; superseded turns and plain chat cannot',async t => {
  const f = await fixture(t);
  f.chats.message(f.id,'user','写一个方案');
  const reply = f.chats.message(f.id,'text','先修改按钮，再运行测试。');
  const a = await f.preview();
  assert.equal(a.source,'reply');
  f.store.saveMessage(f.id,{...reply,text:'先修改工具栏，再运行测试。'});
  await assert.rejects(f.approve(a),/变化/);
  const b = await f.preview();
  f.chats.message(f.id,'user','能解释一下吗？');
  f.chats.message(f.id,'text','你想了解哪部分？');
  await assert.rejects(f.approve(b),/计划|步骤/);
  await assert.rejects(f.preview(),/步骤/);
  f.chats.message(f.id,'user','给我修改方案');
  const text = '1. 改按钮\n2. 跑测试';
  f.chats.message(f.id,'text',text);
  await f.approve(await f.preview());
  await settled(f.chats,f.id);
  assert.ok(f.sent[0].blocks[0].text.endsWith(text));
});

test('a locally stored proposal is dispatched on the first approval of a fresh ACP session',async t => {
  const f = await fixture(t);
  const id = f.store.newThread(f.repoId, null, '新对话', undefined, 'plan', false);
  const text = '把提交按钮放在标题右侧，窄屏时放在下一行。';
  f.chats.message(id,'text',text);
  const plan = await f.attention.handle({op:'preview',id});
  assert.equal(f.store.thread(id).sessionId,null);
  await f.attention.handle({op:'approve',id,version:plan.version,source:plan.source});
  await settled(f.chats,id);
  assert.ok(f.store.thread(id).sessionId);
  assert.equal(f.sent.length,1);
  assert.ok(f.sent[0].blocks[0].text.endsWith(text));
});

test('approval holds the send/settings lock during validation and through actual dispatch', async t => {
  const f = await fixture(t);
  const file = path.join(f.sessionDir,'plan.md');
  await writeFile(file,'执行方案');
  const plan = await f.preview();
  const opening = Promise.withResolvers(), opened = Promise.withResolvers();
  const preparing = Promise.withResolvers(), ready = Promise.withResolvers();
  f.hooks.open = () => { opening.resolve(); return opened.promise; };
  f.hooks.beforePrompt = () => { preparing.resolve(); return ready.promise; };
  const approved = f.approve(plan);
  await opening.promise;
  try {
    await assert.rejects(f.approve(plan), /正在/);
    await assert.rejects(f.chats.send(f.id,{text:'插队'}), /设置/);
    await assert.rejects(f.chats.configure(f.id,{auto:true}), /停止|设置/);
    assert.equal(f.store.thread(f.id).mode,'plan');
  } finally { opened.resolve(); }
  await preparing.promise;
  try {
    await assert.rejects(f.chats.send(f.id,{text:'在交付前插队'}), /设置/);
    assert.deepEqual(f.sent,[]);
  } finally { ready.resolve(); }
  await approved;
  await settled(f.chats,f.id);
  assert.equal(f.sent.length,1);
  assert.equal(f.chats.runtime(f.id).settingsBusy,false);
});

test('changed file during mode negotiation or failed connection leaves the thread in plan mode', async t => {
  const f = await fixture(t);
  const file = path.join(f.sessionDir,'plan.md');
  await writeFile(file,'approved candidate');
  const before = await f.preview();
  f.hooks.open = () => writeFile(file,'changed while connecting');
  await assert.rejects(f.approve(before),/变化/);
  assert.equal(f.store.thread(f.id).mode,'plan');
  assert.equal(f.chats.runtime(f.id).agent,null);
  const after = await f.preview();
  f.hooks.open = () => { throw Error('synthetic offline'); };
  await assert.rejects(f.approve(after),/synthetic offline/);
  assert.deepEqual(f.sent,[]);
  assert.equal(f.chats.runtime(f.id).settingsBusy,false);
  assert.equal(f.chats.sessions.details(f.id).approvedPlan,undefined);
});

test('a file belongs to this session and a version to this thread and execution settings',async t => {
  const f = await fixture(t);
  const text = '先修改输入框，再运行测试。';
  f.chats.message(f.id,'text',text);
  await writeFile(path.join(f.sessionDir,'walkthrough.md'),'结果');
  const first = await f.preview();
  await assert.rejects(f.preview('file:../walkthrough.md'),/变化/);
  f.chats.sessions.update(f.id,{directories:['synthetic-folder']});
  await assert.rejects(f.approve(first),/变化/);
  const other = f.store.newThread(f.repoId,randomUUID(),'第二个线程',undefined,'plan',false);
  f.chats.message(other,'text',text);
  const updated = await f.preview();
  await assert.rejects(f.attention.handle({op:'approve',id:other,source:'reply',version:updated.version}),/变化/);
  const otherId = randomUUID(), unsafe = f.store.newThread(f.repoId,otherId,'不安全',undefined,'plan',false);
  await symlink(f.sessionDir,path.join(path.dirname(f.sessionDir),otherId),'junction');
  await assert.rejects(f.attention.handle({op:'preview',id:unsafe}),/目录位置/);
  assert.deepEqual(f.sent,[]);
});

test('inbox resolves requests by their owning thread and never scans inactive transcripts', async t => {
  const f = await fixture(t);
  const other = f.store.newThread(null,null,'待审批',undefined,'build',false), idle = f.store.newThread(null);
  f.chats.runtime(f.id).busy = true;
  f.chats.runtime(other).busy = true;
  const makeRequest = id => f.chats.permission(id,{toolCall:{kind:'read',title:'读取示例'},options:[
    {optionId:'yes',kind:'allow_once',name:'仅本次允许'},{optionId:'no',kind:'reject_once',name:'拒绝'},
  ]});
  const first = makeRequest(f.id), second = makeRequest(other);
  f.store.messages = () => { throw Error('should not read transcripts'); };
  const list = () => f.attention.handle({op:'list'});
  const {threads} = await list();
  const a = threads.find(th=>th.id===f.id).permissions[0], b = threads.find(th=>th.id===other).permissions[0];
  assert.ok(!threads.some(th=>th.id===idle));
  assert.ok(!f.chats.live.has(idle));
  await assert.rejects(f.chats.answer(f.id,b.id,'yes'),/结束/);
  await f.chats.answer(other,b.id,'no');
  assert.equal((await second).optionId,'no');
  assert.equal((await list()).threads.find(th=>th.id===f.id).permissions.length,1);
  await f.chats.answer(f.id,a.id,'yes');
  assert.equal((await first).optionId,'yes');
  await assert.rejects(f.chats.answer(f.id,a.id,'yes'),/结束/);
  f.chats.runtime(f.id).busy = f.chats.runtime(other).busy = false;
  assert.deepEqual(await list(),{threads:[]});
});
