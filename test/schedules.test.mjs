import {sampleModels} from '../fixtures/models.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {Store} from '../lib/store.mjs';
import {Schedules} from '../lib/schedules.mjs';
import {scheduleCommands} from '../public/schedules.js';

// local.mjs resolves the executable at import time. No installed CLI, account,
// subprocess, or network is needed for these tests.
const previousBin = process.env.AGY_BIN, previousModels = process.env.WORKBENCH_MODELS;
process.env.AGY_BIN = 'unused-by-schedule-test';
process.env.WORKBENCH_MODELS = 'gemini-3.8-flash';
const {Chats} = await import('../lib/chat.mjs').finally(() => {
  if (previousBin === undefined) delete process.env.AGY_BIN;
  else process.env.AGY_BIN = previousBin;
  if (previousModels === undefined) delete process.env.WORKBENCH_MODELS;
  else process.env.WORKBENCH_MODELS = previousModels;
});

const start = Date.UTC(2030,0,1);
const settle = () => new Promise(resolve => setImmediate(resolve));
const parent = os.tmpdir();

async function fixture(t) {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  await mkdir(parent,{recursive:true});
  const dir = await mkdtemp(path.join(parent,'db-'));
  const log = {opens:[], prompts:[], cancels:[], notices:[]};
  const hooks = {};
  class FakeAgent {
    constructor(options) { Object.assign(this,options); this.thread = path.basename(this.cwd); }
    async open(id) {
      log.opens.push(this.thread);
      await hooks.open?.(this.thread);
      return {sessionId:id || this.thread,configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'low',options:[{value:'low'}]},
        {id:'mode',currentValue:'default',options:[{value:'default'},{value:'plan'}]},
      ]};
    }
    async prompt(blocks) {
      log.prompts.push({thread:this.thread,text:blocks[0].text});
      return await hooks.prompt?.(this.thread,blocks[0].text) || {stopReason:'end_turn'};
    }
    cancel() { log.cancels.push(this.thread); }
    close() { this.onExit(); }
  }
  const f = {log,hooks};
  function open() {
    f.store = new Store(dir);
    f.chats = new Chats(f.store,() => {},{},FakeAgent, sampleModels);
    f.service = new Schedules(f.store,f.chats,event => log.notices.push(event));
  }
  async function close() {
    f.service.close();
    f.chats.close();
    await settle();
    f.store.close();
  }
  open();
  f.thread = f.store.newThread();
  f.create = (options = {}) => f.service.handle({op:'create',threadId:f.thread,text:'计划消息',
    kind:'once',startsAt:Date.now()+1000,...options}).id;
  f.rows = () => f.service.handle({op:'list'}).schedules;
  f.row = id => f.rows().find(row => row.id === id);
  f.tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  f.restart = async () => { await close(); open(); f.service.start(); };
  t.after(async () => { await close(); await rm(dir,{recursive:true,force:true}); });
  return f;
}

test('create validates an existing explicit target, time, interval and opt-in; delete requires confirmation',async t => {
  const f = await fixture(t);
  for (const bad of [{threadId:''},{threadId:'absent'},{text:' '},{text:'x'.repeat(200001)},{kind:'daily'},
    {enabled:'true'},{startsAt:start},{startsAt:'2030-01-01T10:00'},{startsAt:1e16},{intervalMinutes:1},
    {kind:'interval'},{kind:'interval',intervalMinutes:0},{kind:'interval',intervalMinutes:1.5}]) {
    assert.throws(() => f.create(bad));
  }
  assert.deepEqual(f.rows(),[]);
  f.service.start();
  const id = f.create();
  await f.tick(2000);
  assert.equal(f.row(id).status,'paused');
  assert.deepEqual(f.log.opens,[]);
  assert.throws(() => f.service.handle({op:'resume',id}),/时间已过/);
  for (const confirmed of [false,'true',undefined]) assert.throws(() => f.service.handle({op:'delete',id,confirmed}),/确认/);
  f.service.handle({op:'delete',id,confirmed:true});
  assert.deepEqual(f.rows(),[]);
  assert.equal(f.store.threads().length,1);
  assert.deepEqual(scheduleCommands({}).map(({id,group,label,run}) => [id,!!group,!!label,typeof run]),[
    ['schedule.create',true,true,'function'],['schedule.list',true,true,'function'],
  ]);
});

test('pause and resume send once to the selected conversation and a reopened Store never resends',async t => {
  const f = await fixture(t);
  const other = f.store.newThread();
  const id = f.create({threadId:other,startsAt:start+5000});
  f.service.start();
  f.service.start();
  f.service.handle({op:'resume',id});
  f.service.handle({op:'pause',id});
  await f.tick(4000);
  assert.deepEqual(f.log.opens,[]);
  f.service.handle({op:'resume',id});
  await f.tick(999);
  assert.deepEqual(f.log.opens,[]);
  await f.tick(1);
  assert.deepEqual(f.log.prompts,[{thread:other,text:'计划消息'}]);
  assert.equal(f.row(id).status,'sent');
  assert.equal(f.row(id).lastSentAt,start+5000);
  assert.equal(f.row(id).nextAt,null);
  assert.equal(f.store.messages(other).filter(m => m.type === 'user').length,1);
  assert.deepEqual(f.store.messages(f.thread),[]);
  assert.throws(() => f.service.handle({op:'resume',id}));
  await f.restart();
  await f.tick(60_000);
  assert.equal(f.log.prompts.length,1);
  assert.deepEqual(f.chats.sessions.queue(other),[]);
});

test('offline times are skipped; intervals retain their phase after restart and after a pause',async t => {
  const f = await fixture(t);
  f.service.start();
  const once = f.create({enabled:true});
  const repeat = f.create({kind:'interval',intervalMinutes:1,enabled:true});
  f.service.close();
  await f.tick(190_000);
  assert.deepEqual(f.log.opens,[]);
  await f.restart();
  assert.equal(f.row(once).status,'missed');
  assert.equal(f.row(repeat).nextAt,start+241_000);
  await f.tick(50_000);
  assert.deepEqual(f.log.prompts,[]);
  await f.tick(1000);
  assert.equal(f.log.prompts.length,1);
  f.service.handle({op:'pause',id:repeat});
  await f.tick(70_000);
  f.service.handle({op:'resume',id:repeat});
  assert.equal(f.row(repeat).nextAt,start+361_000);
  await f.tick(50_000);
  assert.equal(f.log.prompts.length,2);
  assert.equal(f.row(repeat).nextAt,start+421_000);
});

test('busy chat, approval, native ownership and user queue defer a due message without interrupting',async t => {
  const f = await fixture(t);
  const turn = Promise.withResolvers();
  f.hooks.prompt = (_id,text) => text === '手动消息' ? turn.promise : undefined;
  await f.chats.send(f.thread,{text:'手动消息'});
  await settle();
  f.service.start();
  const id = f.create({enabled:true,kind:'interval',intervalMinutes:1});
  const independent = f.store.newThread();
  f.create({threadId:independent,enabled:true});
  await f.tick(1000);
  assert.match(f.row(id).detail,/空闲/);
  assert.equal(f.log.prompts.at(-1).thread,independent);
  const approval = f.chats.permission(f.thread,{toolCall:{kind:'read',title:'读取文件'},
    options:[{kind:'reject_once',name:'拒绝',optionId:'reject'}]});
  await f.tick(15_000);
  assert.match(f.row(id).detail,/审批/);
  const [request] = f.chats.view(f.thread).permissions;
  await f.chats.answer(f.thread,request.id,'reject');
  await approval;
  turn.resolve({stopReason:'end_turn'});
  await settle();
  await f.chats.takeNative(f.thread);
  await f.tick(15_000);
  assert.match(f.row(id).detail,/原生/);
  await f.chats.releaseNative(f.thread);
  const queued = f.chats.sessions.enqueue(f.thread,{text:'用户保留的消息',files:[],images:[]});
  await f.tick(60_000);
  assert.match(f.row(id).detail,/排队/);
  assert.deepEqual(f.chats.sessions.queue(f.thread).map(item => item.id),[queued]);
  f.chats.queueAction(f.thread,'remove',queued);
  await f.tick(15_000);
  assert.deepEqual(f.log.cancels,[]);
  assert.deepEqual(f.log.prompts.filter(p => p.thread === f.thread).map(p => p.text),['手动消息','计划消息']);
  assert.equal(f.row(id).nextAt,start+121_000);
  assert.deepEqual(f.chats.sessions.queue(f.thread),[]);
});

test('a manual turn that wins the last handoff takes precedence and creates no durable scheduled queue entry',async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers(), manual = Promise.withResolvers();
  const original = f.chats.blocks.bind(f.chats);
  f.chats.blocks = async (row,text,...args) => {
    if (text === '计划消息') await gate.promise;
    return original(row,text,...args);
  };
  f.hooks.prompt = (_id,text) => text === '我先说' ? manual.promise : undefined;
  f.service.start();
  const id = f.create({enabled:true});
  await f.tick(1000);
  await f.chats.send(f.thread,{text:'我先说'});
  gate.resolve();
  await settle();
  assert.equal(f.row(id).status,'waiting');
  assert.deepEqual(f.log.cancels,[]);
  assert.deepEqual(f.chats.sessions.queue(f.thread),[]);
  manual.resolve({stopReason:'end_turn'});
  await settle();
  await f.tick(15_000);
  assert.deepEqual(f.log.prompts.map(p => p.text),['我先说','计划消息']);
});

test('pause, delete, and close invalidate asynchronous work before it can enqueue a prompt',async t => {
  const f = await fixture(t);
  f.service.start();
  for (const op of ['pause','delete','close']) {
    const gate = Promise.withResolvers();
    const threadId = f.store.newThread();
    f.hooks.open = () => gate.promise;
    const id = f.create({threadId,enabled:true});
    await f.tick(1000);
    assert.equal(f.row(id).status,'preparing');
    if (op === 'close') f.service.close();
    else f.service.handle({op,id,confirmed:true});
    gate.resolve();
    await settle();
    assert.deepEqual(f.store.messages(threadId),[]);
    assert.deepEqual(f.chats.sessions.queue(threadId),[]);
    if (op === 'close') {
      await f.restart();
      assert.equal(f.row(id).status,'missed');
    }
  }
  await f.tick(120_000);
  assert.deepEqual(f.log.prompts,[]);
});

test('pre-delivery connection failures retry with backoff and stop after three attempts',async t => {
  const f = await fixture(t);
  f.hooks.open = () => { throw Error('模拟连接失败'); };
  const id = f.create({enabled:true});
  f.service.start();
  await f.tick(1000);
  assert.equal(f.row(id).status,'retry');
  assert.equal(f.row(id).wakeAt,start+16_000);
  await f.tick(14_000);
  assert.equal(f.log.opens.length,1);
  await f.tick(1000);
  assert.equal(f.row(id).wakeAt,start+76_000);
  await f.tick(60_000);
  assert.equal(f.row(id).status,'failed');
  assert.match(f.row(id).detail,/模拟连接失败/);
  assert.equal(f.row(id).enabled,false);
  await f.tick(120_000);
  assert.equal(f.log.opens.length,3);
  assert.deepEqual(f.store.messages(f.thread),[]);
  assert.deepEqual(f.log.prompts,[]);
});

test('a safe retry can recover; an error after prompt admission stays in chat and never replays',async t => {
  const f = await fixture(t);
  f.hooks.open = () => { delete f.hooks.open; throw Error('首次连接失败'); };
  f.hooks.prompt = () => { throw Error('模型已收到请求，回复中断'); };
  const id = f.create({enabled:true});
  f.service.start();
  await f.tick(1000);
  assert.equal(f.row(id).status,'retry');
  await f.tick(15_000);
  assert.equal(f.row(id).status,'sent');
  assert.equal(f.log.prompts.length,1);
  assert.ok(f.store.messages(f.thread).some(m => m.type === 'notice' && m.text.includes('回复中断')));
  await f.restart();
  await f.tick(120_000);
  assert.equal(f.log.prompts.length,1);
  assert.deepEqual(f.chats.sessions.queue(f.thread),[]);
});

test('database failure rolls back both the occurrence and the conversation message',async t => {
  const f = await fixture(t);
  const id = f.create({enabled:true});
  f.store.db.exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'模拟写入失败'); END");
  f.service.start();
  await f.tick(1000);
  assert.equal(f.row(id).status,'failed');
  assert.match(f.row(id).detail,/模拟写入失败/);
  assert.equal(f.row(id).lastSentAt,null);
  assert.equal(f.store.thread(f.thread).title,'新对话');
  assert.deepEqual(f.store.messages(f.thread),[]);
  assert.deepEqual(f.log.prompts,[]);
});
