import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { mkdtemp, mkdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Agent } from '../lib/acp.mjs';

// A real, offline child process exercises the two independent directions of ACP stdio.
const peer = String.raw`import { createInterface } from 'node:readline';
import path from 'node:path';
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...m}) + '\n');
const reply = (id, result) => send({id, result});
const sid = 'fixture-session';
const update = (data, sessionId = sid) => send({method:'session/update', params:{sessionId, update:data}});
const options = [{optionId:'once',kind:'allow_once'}, {optionId:'no',kind:'reject_once'}];
let waiting;
let turn;
let lastAction;
const profile = process.argv[1];
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  const {id,method,params:p} = m;
  if (!method) {
    if (id === 'permission' && waiting) {
      waiting = false;
      reply(turn, {stopReason:lastAction==='cancelPending'?'cancelled':'end_turn', answer:m.result.outcome});
    }
    if (id === 'unsupported') reply(turn,{error:m.error});
    return;
  }
  if (method==='initialize') {
    reply(id,{protocolVersion:1,agentInfo:{name:'fixture'},agentCapabilities:{
      loadSession:true,sessionCapabilities:{list:{}},promptCapabilities:{image:true}
    }});
  } else if (method==='session/new' || method==='session/load') {
    if (method==='session/load') {
      update({sessionUpdate:'user_message_chunk', content:{type:'text',text:'wrong workspace'}}, 'other');
      update({sessionUpdate:'user_message_chunk', content:{type:'text',text:'replay'}});
    }
    const info = {models:{availableModels:[{modelId:'gemini-3.8-flash-medium'}]},modes:{availableModes:[]},mcp:p.mcpServers,
      envInherited:process.env.PATH===undefined?false:true, updaterDisabled:process.env.AGY_CLI_DISABLE_AUTO_UPDATE, cwd:p.cwd, configOptions:[]};
    reply(id, method==='session/new'?{sessionId:sid,...info}:info);
  } else if (method==='session/list') {
    const cwd = process.cwd();
    const listed = process.platform==='win32'?'/'+cwd.replaceAll('\\','/').split('/').map((s,i)=>i?encodeURIComponent(s):s).join('/'):cwd;
    reply(id,{sessions:[{sessionId:p.cursor?'b':'a',cwd:listed},{sessionId:'other',cwd:path.join(cwd,'other')}],
      nextCursor:(!p.cursor||profile==='repeat')?'next':null});
  } else if (method==='session/set_config_option') {
    if(p.configId==='bad')send({id,error:{code:-32602,message:'bad config',data:p.value}});
    else reply(id,{configOptions:[{id:'model',currentValue:'gemini-3.8-flash'},{id:p.configId,currentValue:p.value}]});
  } else if (method==='session/set_model' || method==='session/set_mode') {
    reply(id,p);
  } else if (method==='session/cancel') {
    if(lastAction!=='ignoreCancel' && !waiting) reply(turn,{stopReason:'cancelled'});
  } else if (method==='session/prompt') {
    turn=id;
    lastAction=p.prompt[0].text;
    if(lastAction==='exit')process.exit(7);
    if(lastAction==='corrupt'){process.stdout.write('malformed response\n');return;}
    if(lastAction==='noClientTools'){send({id:'unsupported',method:'terminal/create',params:{sessionId:sid}});return;}
    if(['hang','ignoreCancel'].includes(lastAction))return;
    if(['permission','foreignPermission','cancelPending'].includes(lastAction)){
      waiting=true;
      send({id:'permission',method:'session/request_permission',params:{
        sessionId:lastAction==='foreignPermission'?'other':sid,options,toolCall:{toolCallId:'t',kind:'edit'}}});
    } else {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}});
      reply(id,{stopReason:'end_turn',echo:p.prompt});
    }
  }
});`;

const cwd = process.cwd();
const blocks = text => [{ type: 'text', text }];
const cancelled = { outcome: 'cancelled' };
const selected = { outcome: 'selected', optionId: 'once' };

function agent(t, options = {}, profile = 'normal') {
  const a = new Agent({ cwd, command: process.execPath,
    args: ['--input-type=module', '-e', peer, profile], ...options });
  t.after(() => a.close());
  return a;
}

test('new, configuration, exact legacy model, raw updates and multimodal prompt', async t => {
  const updates = [];
  const mcpServers = [{ name: 'example', command: 'example', args: [], env: [] }];
  const a = agent(t, { mcpServers, onUpdate: update => updates.push(update) });
  const info = await a.open();
  assert.equal(info.sessionId, 'fixture-session');
  assert.equal(info.capabilities.promptCapabilities.image, true);
  assert.equal(info.envInherited, true);
  assert.equal(info.updaterDisabled, 'true');
  assert.equal(info.cwd, path.resolve(cwd));
  assert.deepEqual(info.mcp, mcpServers);
  await a.setModel('gemini-3.8-flash-low');
  assert.equal(info.models.currentModelId, 'gemini-3.8-flash-low');
  await a.setMode('plan');
  assert.equal(info.modes.currentModeId, 'plan');
  await a.configure('thought_level', 'medium');
  assert.deepEqual(info.configOptions, [{id:'model',currentValue:'gemini-3.8-flash'},{id:'thought_level',currentValue:'medium'}]);
  assert.equal(info.models.currentModelId, 'gemini-3.8-flash-medium');
  await assert.rejects(a.configure('bad', 'example'), { code: -32602, data: 'example' });
  const content = [...blocks('hello'), {type:'image',mimeType:'image/png',data:'AQ=='}];
  assert.deepEqual((await a.prompt(content)).echo, content);
  assert.deepEqual(updates, [{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}]);
  assert.equal(a.cancel(), false);
});

test('catalog is paginated and scoped to cwd, and load forwards replay before its reply', async t => {
  const updates = [];
  const a = agent(t, {onUpdate: u => updates.push(u)});
  assert.deepEqual((await a.list()).map(s => s.sessionId), ['a','b']);
  assert.equal((await a.open('fixture-session')).sessionId, 'fixture-session');
  assert.deepEqual(updates.map(u => u.content.text), ['replay']);
  await assert.rejects(a.open(), /已有会话/);
  const bad = agent(t, {}, 'repeat');
  await assert.rejects(bad.list(), /重复/);
});

test('history matches URL-encoded Windows names containing Chinese, spaces and a literal percent', async t=>{
  const base=tmpdir();
  await mkdir(base,{recursive:true});
  const folder=await mkdtemp(path.join(base,'测试 20% '));
  const a=new Agent({cwd:folder,command:process.execPath,args:['--input-type=module','-e',peer,'normal']});
  try {assert.deepEqual((await a.list()).map(s=>s.sessionId),['a','b']);}
  finally {await a.close(); await rmdir(folder);}
});

test('permission replies require an explicit offered option and a matching active session', async t => {
  for (const [name, callback, action, expected] of [
    ['missing handler', undefined, 'permission', cancelled],
    ['rejected handler', () => Promise.reject(Error('dialog closed')), 'permission', cancelled],
    ['invalid option', () => ({outcome:'selected',optionId:'fake'}), 'permission', cancelled],
    ['timeout', () => new Promise(() => {}), 'permission', cancelled],
    ['selected', () => selected, 'permission', selected],
    ['another session', () => selected, 'foreignPermission', cancelled],
  ]) {
    await t.test(name, async t => {
      const a = agent(t, {onPermission:callback, permissionTimeoutMs:50});
      await a.open();
      assert.deepEqual((await a.prompt(blocks(action))).answer, expected);
    });
  }
});

test('cancel settles an outstanding permission, ignores a stale approval and allows the next turn', async t => {
  const presented = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const a = agent(t, {onPermission: p => { presented.resolve(p); return answer.promise; }});
  await a.open();
  const turn = a.prompt(blocks('cancelPending'));
  assert.equal((await presented.promise).toolCall.kind, 'edit');
  await assert.rejects(a.prompt(blocks('overlap')), /正忙/);
  await assert.rejects(a.setMode('plan'), /正忙/);
  assert.equal(a.cancel(), true);
  assert.equal(a.cancel(), false);
  answer.resolve(selected);
  assert.deepEqual(await turn, {stopReason:'cancelled',answer:cancelled});
  assert.equal((await a.prompt(blocks('again'))).stopReason, 'end_turn');
  assert.equal((await a.prompt(blocks('noClientTools'))).error.code, -32601);
});

test('disconnects, invalid frames, timeouts and intentional close settle all outstanding work', async t => {
  for (const action of ['exit','corrupt','hang','ignoreCancel','close']) {
    await t.test(action, async t => {
      const exits = [];
      const a = agent(t, {onExit:e => exits.push(e), promptTimeoutMs:500, cancelTimeoutMs:80});
      await a.open();
      const turn = a.prompt(blocks(action));
      const outcome = assert.rejects(turn, action==='ignoreCancel'?/取消超时/:action==='hang'?/请求超时/:Error);
      if (action==='ignoreCancel') a.cancel();
      if (action==='close') await a.close();
      await outcome;
      await a.close();
      await assert.rejects(a.prompt(blocks('later')));
      assert.equal(exits.length, 1);
      if (action==='close') assert.equal(exits[0], null);
      else assert.ok(exits[0] instanceof Error);
    });
  }
});

test('spawn failure rejects every waiter, including a concurrent catalog request', async t => {
  const a = agent(t, {command:path.join(cwd,'missing-acp-fixture-executable')});
  const results = await Promise.allSettled([a.open(), a.list()]);
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    assert.equal(r.reason.code, 'ENOENT');
  }
});
