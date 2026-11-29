import {sampleModels} from '../fixtures/models.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { Chats } from '../lib/chat.mjs';

const options=[{kind:'allow_once',optionId:'once'}, {kind:'reject_once',optionId:'no'}];
const shell={toolCallId:'tool',name:'run_command',kind:'execute',title:'列出文件',rawInput:{CommandLine:'Get-ChildItem -Force'}};
const rejected={outcome:'selected',optionId:'no'};
const end={stopReason:'end_turn'};
const reply=(agent,text)=>agent.onUpdate({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
const ask=(agent,toolCall=shell,offered=options,source)=>agent.onPermission({toolCall,options:offered},source);

async function fixture(t,run,{mode='plan',auto=false,project=true}={}) {
  const parent=process.env.REPO_TEST_TMP || (os.tmpdir());
  await mkdir(parent,{recursive:true});
  const dir=await mkdtemp(path.join(parent,'turn-'));
  const store=new Store(dir), id=store.newThread(project?store.addRepo(dir):null);
  store.set(id,{mode,auto});
  const finished=Promise.withResolvers(), calls=[], opens=[], before=[];
  let cancels=0;
  class LocalAgent {
    constructor(settings) {Object.assign(this,settings);}
    async open(sessionId) {
      opens.push({cwd:this.cwd,sessionId});
      return {sessionId:sessionId??'synthetic',capabilities:{promptCapabilities:{image:true}},configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'low',options:[{value:'low'}]},
        {id:'mode',currentValue:mode==='plan'?'plan':'default',options:[{value:'plan'},{value:'default'}]},
      ]};
    }
    prompt(blocks) {
      calls.push(blocks);
      return run(this,calls.length);
    }
    cancel() {cancels++; this.cancelled?.();}
    close() {}
  }
  const chats=new Chats(store,e=>{if(e.kind==='finished' && e.threadId===id)finished.resolve();},
    {begin:async()=>{},end:async()=>{},event:()=>{},before:async(...args)=>before.push(args)},LocalAgent, sampleModels);
  t.after(async()=>{chats.close();store.close();await rm(dir,{recursive:true,force:true});});
  return {dir,store,id,chats,calls,opens,before,finished:finished.promise,cancels:()=>cancels,
    send:async input=>{await chats.send(id,input);await finished.promise;return store.messages(id);}};
}

test('project Plan puts guidance before the intact request, passes cwd natively, and preserves attached paths and image bytes',async t=>{
  const f=await fixture(t,agent=>{reply(agent,'可见答复');return end;});
  await writeFile(path.join(f.dir,'notes.md'),'fixture');
  const input={text:'你好，看看我选择的笔记和图。',files:['notes.md'],images:[{mimeType:'image/png',data:'YWJj'}]};
  const messages=await f.send(input);
  assert.deepEqual(f.opens,[{cwd:f.dir,sessionId:undefined}]);
  assert.equal(f.calls.length,1);
  const [text,file,image]=f.calls[0];
  assert.match(text.text,/专用只读/);
  assert.ok(text.text.endsWith('\n\n'+input.text));
  assert.equal(f.calls[0].length,3);
  assert.ok(file.text.endsWith(path.join(f.dir,'notes.md')));
  assert.deepEqual(image,{type:'image',...input.images[0]});
  assert.deepEqual(messages.filter(m=>m.type==='user').map(m=>[m.text,m.files,m.images]),[[input.text,input.files,input.images]]);
  assert.deepEqual(messages.filter(m=>m.type==='text').map(m=>m.text),['可见答复']);
});

test('policy denial followed only by private updates gets one same-session continuation and an actual agent reply',async t=>{
  const decisions=[];
  const f=await fixture(t,async (agent,n)=>{
    if(n===1) {
      reply(agent,'我看一下。');
      decisions.push(await ask(agent));
      agent.onUpdate({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'synthetic'}});
      agent.onUpdate({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'  '}});
      return {...end,usage:{inputTokens:7,outputTokens:1}};
    }
    reply(agent,'你好，有什么想聊的？');
    return {...end,usage:{inputTokens:11,outputTokens:4}};
  });
  const records=await f.send({text:'你好'});
  assert.deepEqual(decisions,[rejected]);
  assert.equal(f.opens.length,1);
  assert.equal(f.calls.length,2);
  assert.match(f.calls[1][0].text,/用户上一条消息/);
  assert.doesNotMatch(f.calls[1][0].text,/Get-ChildItem/);
  assert.deepEqual(records.filter(m=>m.type==='user').map(m=>m.text),['你好']);
  assert.equal(records.at(-1).type,'text');
  assert.equal(records.at(-1).text.trim(),'你好，有什么想聊的？');
  assert.deepEqual([f.chats.view(f.id).details.usage.inputTokens,f.chats.view(f.id).details.usage.outputTokens],[18,5]);
});

test('denial with a subsequent visible answer never triggers a redundant turn',async t=>{
  const f=await fixture(t,async agent=>{await ask(agent);reply(agent,'根据你提供的信息就能回答。');return end;});
  const records=await f.send({text:'用我给的信息说明'});
  assert.equal(f.calls.length,1);
  assert.equal(records.at(-1).type,'text');
});

test('a second denial with no reply is reported as a workbench notice, without repeated prompts or a manufactured assistant answer',async t=>{
  const f=await fixture(t,async agent=>{await ask(agent);return end;});
  const records=await f.send({text:'你好'});
  assert.equal(f.calls.length,2);
  assert.equal(records.at(-1).type,'notice');
  assert.match(records.at(-1).text,/没有继续给出文字回复/);
  assert.equal(records.some(m=>m.type==='text'),false);
});

test('a transport failure or engine cancellation after denial is not silently retried',async t=>{
  for(const scenario of ['failure','cancelled']) {
    const f=await fixture(t,async agent=>{await ask(agent);if(scenario==='failure')throw Error('fixture connection lost');return {stopReason:'cancelled'};});
    const records=await f.send({text:'你好'});
    assert.equal(f.calls.length,1);
    assert.equal(records.at(-1).type,'notice');
    assert.match(records.at(-1).text,scenario==='failure'?/fixture connection lost/:/agy 已中止/);
  }
});

test('user stop cancels the active prompt and suppresses further continuations at either stage',async t=>{
  for(const stopAt of [1,2]) {
    const waiting=Promise.withResolvers(), result=Promise.withResolvers();
    const f=await fixture(t,async(agent,n)=>{
      await ask(agent);
      if(n!==stopAt)return end;
      agent.cancelled=()=>result.resolve({stopReason:'cancelled'});
      waiting.resolve();return result.promise;
    });
    await f.chats.send(f.id,{text:'你好'});
    await waiting.promise;
    f.chats.stop(f.id);await f.finished;
    assert.equal(f.cancels(),1);
    assert.equal(f.calls.length,stopAt);
    assert.match(f.store.messages(f.id).at(-1).text,/已停止本轮/);
  }
});

test('Plan refuses shell commands even under read labels and aliases, and keeps genuine read requests behind one-time approval',async t=>{
  const decisions=[];
  const f=await fixture(t,async agent=>{
    for(const cmd of ['Get-ChildItem -Force','ls','project-reader']) {
      decisions.push(await ask(agent,{...shell,name:'read',kind:'read',title:'只读',rawInput:{CommandLine:cmd}}));
    }
    agent.onUpdate({sessionUpdate:'tool_call',...shell,status:'pending'});
    decisions.push(await ask(agent,{toolCallId:shell.toolCallId,kind:'search',title:'查看目录'}));
    decisions.push(await ask(agent,shell,[{optionId:'allow',kind:'allow_once'}]));
    decisions.push(await ask(agent,shell,[{optionId:'shared',kind:'allow_once'},{optionId:'shared',kind:'reject_once'}]));
    const p=ask(agent,{toolCallId:'safe',name:'view_file',kind:'read',title:'读笔记',rawInput:{path:'notes.md'}},
      [...options,{optionId:'always',kind:'allow_always'}]);
    const [view]=f.chats.view(f.id).permissions;
    decisions.push(view.options.map(o=>o.kind));
    await f.chats.answer(f.id,view.id,'once');
    decisions.push(await p);
    reply(agent,'这是文件中的内容。');return end;
  },{auto:true});
  await f.send({text:'看笔记'});
  assert.deepEqual(decisions,[rejected,rejected,rejected,rejected,{outcome:'cancelled'},{outcome:'cancelled'},['allow_once','reject_once'],{outcome:'selected',optionId:'once'}]);
  assert.equal(f.calls.length,1);
  assert.equal(f.before.length,1);
  assert.equal(f.before[0][2].toolCallId,'safe');
});

test('a human refusal or a child-session refusal never starts an automatic parent prompt',async t=>{
  for(const scenario of ['user','child']) {
    const f=await fixture(t,async agent=>{
      if(scenario==='child')await ask(agent,shell,options,{sessionId:'child'});
      else {
        await ask(agent);
        const p=ask(agent,{toolCallId:'file',kind:'read',title:'读文件'});
        await f.chats.answer(f.id,f.chats.view(f.id).permissions[0].id,'no');
        await p;
      }
      return end;
    });
    await f.send({text:'查看记录'});
    assert.equal(f.calls.length,1);
  }
});

test('Build approval and native slash commands preserve their existing dispatch semantics',async t=>{
  const decisions=[];
  const build=await fixture(t,async agent=>{decisions.push(await ask(agent));reply(agent,'完成');return end;},{mode:'build',auto:true});
  await build.send({text:'检查项目'});
  assert.deepEqual(build.calls,[[{type:'text',text:'检查项目'}]]);
  assert.deepEqual(decisions,[{outcome:'selected',optionId:'once'}]);
  assert.equal(build.before.length,1);
  const native=await fixture(t,()=>end);
  native.chats.runtime(native.id).commands=[{name:'compact'}];
  await native.send({text:'/compact'});
  assert.deepEqual(native.calls,[[{type:'text',text:'/compact'}]]);
});
