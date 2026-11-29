import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const checked=new Map();
const checking=new Map();
export function withChecks(services) {
  return services.map(s=>checked.has(s.name)?{...s,check:checked.get(s.name)}:s);
}
function expand(value) {
  return String(value).replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g,(_,name)=>{
    if(process.env[name]===undefined)throw Error('需要由 agy 提供登录环境');
    return process.env[name];
  });
}
export async function handshake(entry) {
  const client=new Client({name:'agy-workbench-connection-check',version:'1.0'},{capabilities:{}});
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),8000);
  let transport;
  try {
    if(entry.command) transport=new StdioClientTransport({
      command:expand(entry.command),args:(entry.args||[]).map(expand),cwd:entry.cwd?expand(entry.cwd):os.homedir(),stderr:'ignore',
      env:{...process.env,...Object.fromEntries(Object.entries(entry.env||{}).map(([k,v])=>[k,expand(v)]))}
    });
    else {
      const url=new URL(expand(entry.serverUrl||entry.url));
      const headers=Object.fromEntries(Object.entries(entry.headers||{}).map(([k,v])=>[k,expand(v)]));
      const options={requestInit:{headers,signal:controller.signal}};
      transport=entry.type==='sse'||(!entry.serverUrl && url.pathname.endsWith('/sse'))?new SSEClientTransport(url,options):new StreamableHTTPClientTransport(url,options);
    }
    await client.connect(transport,{signal:controller.signal,timeout:8000});
    if(!client.getServerCapabilities()?.tools) return '连接成功 · 未声明工具';
    const result=await client.listTools({},{signal:controller.signal,timeout:8000});
    return '连接成功 · '+result.tools.length+(result.nextCursor?' 个以上工具':' 个工具');
  } finally {
    clearTimeout(timer);controller.abort();
    await client.close().catch(()=>{});
  }
}
export async function checkMcp(name,services) {
  const record=services.find(s=>s.name===name);
  if(!record || record.status==='已停用') throw Error('服务未启用');
  if(checking.has(name))return checking.get(name);
  const work=(async()=>{
    let entry;
    for(const rel of ['config/mcp_config.json','antigravity-cli/settings.json']) {
      const config=await readFile(path.join(os.homedir(),'.gemini',rel),'utf8').then(JSON.parse).catch(()=>null);
      if(config?.mcpServers && Object.hasOwn(config.mcpServers,name)){entry=config.mcpServers[name];break;}
    }
    let status;
    if(!entry) status='仅能由 agy 检测';
    else if(entry.disabled) status='已停用';
    else {try {status=await handshake(entry);} catch {status='连接检查未通过，请在原生 CLI 核对服务与登录';}}
    status+=' · '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
    checked.set(name,status);
    return {status};
  })().finally(()=>checking.delete(name));
  checking.set(name,work);
  return work;
}
