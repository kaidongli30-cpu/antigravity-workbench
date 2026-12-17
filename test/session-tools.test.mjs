import {sampleModels} from '../fixtures/models.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import os from 'node:os';
import {Chats} from '../lib/chat.mjs';
import {Store} from '../lib/store.mjs';

const delay=()=>new Promise(resolve=>setTimeout(resolve,5));
async function until(fn){for(let i=0;i<1000;i++){if(fn())return;await delay();}assert.fail('timed out');}
async function fixture(t){
  const parent=process.env.REPO_TEST_TMP||(os.tmpdir());
  await mkdir(parent,{recursive:true});const dir=await mkdtemp(path.join(parent,'agy-session-'));
  const log=[],pending=[],history=[],events=[];
  class MockAgent{
    constructor(options){Object.assign(this,options);}
    open(id){
      for(const [role,text] of history)this.onUpdate({sessionUpdate:role+'_message_chunk',content:{type:'text',text}});
      return {sessionId:id||'original',configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'low',options:[{value:'low'}]},
        {id:'mode',currentValue:'default',options:[{value:'default'},{value:'plan'}]}]};
    }
    async prompt(blocks){log.push(blocks[0].text);return new Promise(resolve=>pending.push(resolve));}
    cancel(){pending.shift()?.({stopReason:'cancelled'});}
    close(){this.onExit();}
  }
  const store=new Store(dir);const chat=new Chats(store,e=>events.push(e),{},MockAgent, sampleModels);const id=store.newThread();
  t.after(async()=>{chat.close();store.close();await rm(dir,{recursive:true,force:true});});
  return {chat,id,log,pending,history,events,store};
}
test('queued follow-ups wait for their own turn; removed or stopped messages stay unsent',async t=>{
  const {chat,id,log,pending,events}=await fixture(t);
  await chat.send(id,{text:'one'});await until(()=>pending.length===1);
  await chat.send(id,{text:'two',delivery:'queue'});
  const third=await chat.send(id,{text:'three',delivery:'queue'});
  assert.deepEqual(log,['one']);chat.queueAction(id,'remove',third.queueId);
  pending.shift()({stopReason:'end_turn',usage:{inputTokens:12}});
  await until(()=>log.length===2);assert.deepEqual(log,['one','two']);
  await chat.send(id,{text:'four',delivery:'queue'});chat.stop(id);await until(()=>!chat.view(id).busy);
  assert.equal(chat.view(id).queued.length,1);assert.equal(chat.view(id).details.usage.inputTokens,12);
  chat.queueAction(id,'resume');await until(()=>pending.length===1);
  assert.deepEqual(log,['one','two','four']);pending.shift()({stopReason:'end_turn'});await until(()=>!chat.view(id).busy);
  assert.ok(events.some(e=>e.kind==='finished'));assert.equal(chat.view(id).queued.length,0);
});
test('native terminal keeps the exact session, excludes concurrent sends and appends only new replay',async t=>{
  const {chat,id,history,store}=await fixture(t);
  history.push(['user','past'],['agent','before']);
  await chat.load(id);
  const earlier=store.messages(id);
  const handoff=await chat.takeNative(id);assert.equal(handoff.sessionId,'original');
  await assert.rejects(chat.send(id,{text:'conflict'}),/原生/);
  history.push(['user','now'],['agent','after']);
  await chat.releaseNative(id);const result=chat.view(id);
  assert.equal(result.native,false);
  assert.deepEqual(result.messages.slice(0,2),earlier);
  assert.deepEqual(result.messages.map(m=>m.text),['past','before','now','after']);
  assert.equal(result.sessionId,'original');assert.ok(!('nativeBaseline' in result.details));
});
