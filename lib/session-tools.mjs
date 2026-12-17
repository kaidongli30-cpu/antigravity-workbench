import { randomUUID } from 'node:crypto';
import { realpath, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export class SessionTools {
  constructor(store) {
    this.store=store;
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS session_details(threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, data TEXT NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS queued_messages(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL, threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, data TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS queued_thread ON queued_messages(threadId,seq);'
    );
  }
  details(id) {
    const row=this.store.db.prepare('SELECT data FROM session_details WHERE threadId=?').get(id);
    return row?JSON.parse(row.data):{};
  }
  update(id,changes) {
    const data={...this.details(id),...changes};
    this.store.db.prepare('INSERT INTO session_details VALUES(?,?) ON CONFLICT(threadId) DO UPDATE SET data=excluded.data').run(id,JSON.stringify(data));
    return data;
  }
  args(id) {
    const {directories=[],agent='',sandbox=false}=this.details(id);
    return [...(sandbox?['--sandbox']:[]),...(agent?['--agent',agent]:[]),...directories.flatMap(dir=>['--add-dir',dir])];
  }
  async settings(id,input) {
    const changes={};
    if('agent' in input) {
      if(typeof input.agent!=='string'||input.agent.length>160||input.agent.startsWith('-')||/[\x00-\x1f]/.test(input.agent))throw Error('无效的代理名称');
      changes.agent=input.agent.trim();
    }
    if('sandbox' in input) changes.sandbox=input.sandbox===true;
    if('directories' in input) {
      if(!this.store.thread(id).repoId)throw Error('请先选择主项目');
      if(!Array.isArray(input.directories)||input.directories.length>24)throw Error('额外目录数量无效');
      const directories=[];
      for(const dir of input.directories) {
        if(typeof dir!=='string'||!path.isAbsolute(dir))throw Error('请填写完整目录路径');
        const actual=await realpath(dir);
        if(!(await stat(actual)).isDirectory())throw Error('只能添加文件夹');
        if(!directories.some(p=>p.toLowerCase()===actual.toLowerCase()))directories.push(actual);
      }
      changes.directories=directories;
    }
    return this.update(id,changes);
  }
  enqueue(id,payload) {
    const key=randomUUID();
    this.store.db.prepare('INSERT INTO queued_messages(id,threadId,data) VALUES(?,?,?)').run(key,id,JSON.stringify(payload));
    return key;
  }
  queue(id) {
    return this.store.db.prepare("SELECT id,json_extract(data,'$.text') AS text,json_array_length(data,'$.files') AS fileCount,json_array_length(data,'$.images') AS imageCount FROM queued_messages WHERE threadId=? ORDER BY seq").all(id);
  }
  peek(id) {
    const row=this.store.db.prepare('SELECT id,data FROM queued_messages WHERE threadId=? ORDER BY seq LIMIT 1').get(id);
    return row?{id:row.id,...JSON.parse(row.data)}:null;
  }
  getQueued(id,key) {
    const row=this.store.db.prepare('SELECT id,data FROM queued_messages WHERE threadId=? AND id=?').get(id,key);
    return row?{id:row.id,...JSON.parse(row.data)}:null;
  }
  updateQueued(id,key,text) {
    if(typeof text!=='string'||!text.trim()||text.length>200000)throw Error('请输入 1 至 200000 字的消息');
    const item=this.getQueued(id,key);
    if(!item)throw Error('这条消息已出队');
    const {id:_drop,...payload}=item;
    payload.text=text.trim();
    this.store.db.prepare('UPDATE queued_messages SET data=? WHERE threadId=? AND id=?').run(JSON.stringify(payload),id,key);
    return payload;
  }
  remove(id,key) {
    if(!this.store.db.prepare('DELETE FROM queued_messages WHERE threadId=? AND id=?').run(id,key).changes)throw Error('这条消息已出队');
  }
  async artifacts(id) {
    const sid=this.store.thread(id).sessionId;
    if(!sid||!/^[\da-f-]{36}$/i.test(sid))return [];
    const dir=path.join(os.homedir(),'.gemini','antigravity-cli','brain',sid);
    const files=await readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    return files.filter(f=>f.isFile()&&/^[\p{L}\p{N} _.-]+\.md$/u.test(f.name)).map(f=>f.name);
  }
}
