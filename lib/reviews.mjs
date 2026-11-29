import { createHash } from 'node:crypto';
import { readFile, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createRepoService, diff } from './repo.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function nameOf(root,value) {
  if(typeof value!=='string') return null;
  if(/^\/[a-z]:\//i.test(value) && /%[0-9a-f]{2}/i.test(value)) {
    try { value=decodeURI(value); } catch { return null; }
  }
  const file=path.resolve(root,value.replace(/^\/(?=[a-z]:[\\/])/i,''));
  const name=path.relative(root,file);
  if(!name || name.startsWith('..'+path.sep) || name==='..' || path.isAbsolute(name)) return null;
  return name.split(path.sep).join('/');
}
async function contents(root,name) {
  const file=path.join(root,name);
  try {
    const st=await lstat(file);
    if(!st.isFile() || st.size>16*1024*1024 || path.resolve(await realpath(file)).toLowerCase()!==file.toLowerCase()) throw Error('无法核对文件内容');
    return await readFile(file);
  } catch(e) {if(e.code==='ENOENT')return null;throw e;}
}
// ACP edit_file describes a fragment when approval is requested, then sends the
// complete old/new text on success. Read once while approval is still pending.
export class Reviews {
  constructor(dataDir) {this.service=createRepoService({dataDir});this.latest=new Map();this.accepted=new Map();}
  key(cwd,file){return path.join(cwd,file).toLowerCase();}
  async begin(cwd,s) {
    s.turn=await this.service.beginTurn(cwd);s.edits=new Map();s.reviewWork=Promise.resolve();
  }
  async before(cwd,s,call) {
    if(!s.turn || call.kind!=='edit')return;
    const input=call.rawInput||call.args||{};
    const name=nameOf(cwd,input.Path||input.TargetFile||call.locations?.[0]?.path);
    if(!name)return;
    try {
      await s.reviewWork;
      const previous=await contents(cwd,name);
      const token=await this.service.beforeEdit(s.turn,name,{callId:call.toolCallId,expectedBefore:previous});
      this.latest.set(this.key(cwd,name),{turn:s.turn,name});
      s.edits.set(call.toolCallId,{name,previous,token});
    } catch { /* An unprovable edit can still run; it receives no one-click rollback. */ }
  }
  event(cwd,s,u) {
    if(!s.turn || !['completed','failed'].includes(u.status))return;
    const edit=s.edits.get(u.toolCallId);
    if(!edit)return;
    s.edits.delete(u.toolCallId);
    const finish=async()=>{
      const d=u.content?.find(d=>d.type==='diff' && nameOf(cwd,d.path)?.toLowerCase()===edit.name.toLowerCase());
      let expected;
      const old=edit.previous;
      if(d && typeof d.newText==='string') {
        // For creation ACP may omit oldText. With an existing file insist on
        // matching the full old bytes, allowing only known uniform CRLF input.
        if(old===null && !d.oldText) expected=d.newText;
        if(old!==null && typeof d.oldText==='string') {
          if(old.equals(Buffer.from(d.oldText))) expected=d.newText;
          else if(old.equals(Buffer.from(d.oldText.replace(/(?<!\r)\n/g,'\r\n')))) expected=d.newText.replace(/(?<!\r)\n/g,'\r\n');
        }
      }
      if(expected===undefined && old===null && typeof (u.rawInput?.CodeContent??u.rawInput?.Content)==='string')
        expected=u.rawInput.CodeContent??u.rawInput.Content;
      await this.service.afterEdit(edit.token,{callId:u.toolCallId,expectedAfter:expected,success:u.status==='completed'});
    };
    s.reviewWork=s.reviewWork.then(finish).catch(()=>{});
  }
  async end(cwd,s) {
    await s.reviewWork;
    for(const edit of s.edits.values()) await this.service.unproven(s.turn,edit.name,'该工具没有返回可核对的完整写入结果。').catch(()=>{});
    s.edits.clear();s.turn=null;
  }
  async states(cwd,files) {
    const result=new Map(), turns=new Map();
    for(const {path:file} of files) {
      const key=this.key(cwd,file),entry=this.latest.get(key);
      if(entry) {
        if(!turns.has(entry.turn)) turns.set(entry.turn,await this.service.changes(entry.turn));
        const r=turns.get(entry.turn).find(r=>r.path===entry.name);
        result.set(file,{reviewable:!!r?.canRevert,accepted:r?.state==='kept',reason:r?.reason});
      } else if(this.accepted.has(key)) {
        const same=this.accepted.get(key)===digest((await diff(cwd,file)).patch);
        result.set(file,{accepted:same,reviewable:false});
      }
    }
    return result;
  }
  async preview(cwd,file,patch) {
    const r=(await this.states(cwd,[{path:file}])).get(file)||{};
    return {token:digest(patch),reviewable:!!r.reviewable,reason:r.reason||''};
  }
  async decide(op,cwd,file,token) {
    const patch=(await diff(cwd,file)).patch;
    if(!patch || token!==digest(patch)) throw Error('文件差异已变化，请重新查看后再操作');
    const key=this.key(cwd,file),reference=this.latest.get(key);
    if(op==='accept') {
      if(reference) await this.service.keep(reference.turn,reference.name);
      this.accepted.set(key,digest(patch));return;
    }
    if(!reference) throw Error('无法确认这次改动来自工作台，已保留文件。');
    await this.service.revert(reference.turn,reference.name);
    this.latest.delete(key);this.accepted.delete(key);
  }
}
