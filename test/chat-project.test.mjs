import {sampleModels} from '../fixtures/models.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {mkdtemp, mkdir, stat, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../lib/store.mjs';
import {Chats} from '../lib/chat.mjs';

async function folder(t) {
  const parent=tmpdir();
  await mkdir(parent,{recursive:true});
  const dir=await mkdtemp(path.join(parent,'store-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('upgrade keeps existing project history, adds optional projects and preserves foreign keys', async t=>{
  const dir=await folder(t);
  const legacy=new DatabaseSync(path.join(dir,'workbench.sqlite'));
  legacy.exec("CREATE TABLE repos(id TEXT PRIMARY KEY,path TEXT NOT NULL COLLATE NOCASE UNIQUE);"+
    "CREATE TABLE threads(id TEXT PRIMARY KEY,repoId TEXT NOT NULL REFERENCES repos(id),title TEXT NOT NULL,sessionId TEXT,model TEXT NOT NULL,mode TEXT NOT NULL,auto INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL);"+
    "CREATE TABLE messages(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,threadId TEXT NOT NULL REFERENCES threads(id),data TEXT NOT NULL);"+
    "INSERT INTO repos VALUES('repo','folder'); INSERT INTO threads VALUES('thread','repo','原对话','sid','model','build',0,1);"+
    "INSERT INTO messages VALUES(1,'msg','thread','{\"text\":\"原消息\"}');");
  legacy.close();
  const store=new Store(dir);
  try {
    assert.equal(store.thread('thread').sessionId,'sid');
    assert.equal(store.messages('thread')[0].text,'原消息');
    const id=store.newThread();
    assert.equal(store.thread(id).repoId,null);
    assert.equal(store.repos().length,1);
    assert.throws(()=>store.set(id,{repoId:'missing'}));
    assert.equal(store.db.prepare('PRAGMA foreign_key_check').all().length,0);
  } finally {store.close();}
});

test('attaching an ordinary chat resumes its session in the project. Failure keeps the original binding',async t=>{
  const dir=await folder(t);
  const store=new Store(dir);
  const id=store.newThread();
  assert.notEqual(store.workspace(store.thread(id)),process.cwd());
  assert.equal(await stat(path.join(store.workspace(store.thread(id)),'.git')).catch(()=>null),null);
  const repoId=store.addRepo(dir),opens=[];
  let refuse=true;
  class TestAgent {
    constructor(options){Object.assign(this,options);}
    async open(sessionId){opens.push({path:this.cwd,id:sessionId});if(refuse && this.cwd===dir)throw Error('连接失败');
      return {sessionId:sessionId||'same-session',configOptions:[
        {id:'model',currentValue:'gemini-3.8-flash',options:[{value:'gemini-3.8-flash'}]},
        {id:'thought_level',currentValue:'low',options:[{value:'low'}]},
        {id:'mode',currentValue:'default',options:[{value:'default'},{value:'plan'}]}]};}
    async close(){this.onExit();}
  }
  const chats=new Chats(store,()=>{},{},TestAgent, sampleModels);
  try {
    await chats.load(id);
    assert.equal(store.repos().length,1);
    store.saveMessage(id,{id:'m',type:'text',text:'记住前文'});
    await chats.configure(id,{mode:'build',auto:true});
    assert.equal(store.thread(id).mode,'build');
    assert.equal(store.thread(id).auto,true);
    await assert.rejects(chats.attachProject(id,async()=>({repoId})),/连接失败/);
    assert.equal(store.thread(id).repoId,null);
    refuse=false;
    await chats.attachProject(id,async()=>({repoId}));
    assert.deepEqual(opens.at(-1),{path:dir,id:'same-session'});
    assert.equal(store.thread(id).repoId,repoId);
    assert.equal(store.thread(id).sessionId,'same-session');
    assert.equal(store.messages(id).length,1);
  }finally{chats.close();store.close();}
});
