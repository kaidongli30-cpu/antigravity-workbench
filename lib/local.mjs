import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveTool, agyEnvironment } from './executables.mjs';
import os from 'node:os';
import {parseModels, defaultModel} from './model-catalog.mjs';

const exec = promisify(execFile);
export const cli = process.env.AGY_BIN || resolveTool('agy');
const run = async args => (await exec(cli, args, { windowsHide:true, env:agyEnvironment(), timeout:20000, maxBuffer:4*1024*1024 })).stdout;
export async function readModels() {
  const output = await run(['models']).catch(() => { throw Error('无法读取 agy 模型列表，请检查登录和网络后重试。'); });
  return parseModels(output, process.env.WORKBENCH_MODELS);
}
let cached;
let pending;
export function invalidateDiscovery() { cached = pending = undefined; }
export async function discover(force=false) {
  if (!force && cached && Date.now()-cached.at < 60000) return cached.result;
  if (pending) return pending;
  const request = (async()=>{
    const [version, choices, servers] = await Promise.allSettled([run(['--version']),readModels(),run(['mcp','list'])]);
    const models = choices.value ?? [];
    const mcp = await configuredMcp(servers.value || '');
    const result={version:version.value?.trim()||'不可用',models,defaultModel:defaultModel(models),mcp,diagnostics:[]};
    if (choices.status==='rejected' || !models.length) result.diagnostics.push('暂时无法读取模型列表，请检查 agy 登录和网络后刷新。');
    if (servers.status==='rejected') result.diagnostics.push('暂时无法读取 MCP 配置。');
    if (pending === request) cached={at:Date.now(),result};
    return result;
  })().finally(()=>{ if (pending === request) pending=null; });
  pending=request;
  return pending;
}
export async function currentModels() { return (await discover()).models; }
async function configuredMcp(output) {
  if (/no (?:mcp )?servers configured/i.test(output)) return [];
  const result=new Map();
  for(const line of output.split(/\r?\n/)) {
    const cols=line.trim().split(/\s{2,}/);
    if(cols.length>=3 && /^(?:enabled|disabled)$/i.test(cols[2])) {
      const [name,type,status]=cols;
      result.set(name,{name,type,status:status==='disabled'?'已停用':'已启用 · 尚未观察到调用'});
    }
  }
  if(result.size) return [...result.values()];
  // Inspect only service names and enable flags. Credentials and URLs stay on disk.
  for (const rel of ['config/mcp_config.json','antigravity-cli/settings.json']) {
    try {
      const cfg=JSON.parse(await readFile(path.join(os.homedir(),'.gemini',rel),'utf8'));
      for(const [name,entry] of Object.entries(cfg.mcpServers || {}))
        result.set(name,{name,status:entry?.disabled ? '已停用':'已配置 · 等待连接证据'});
    } catch {}
  }
  for (const line of output.split(/\r?\n/)) {
    const match=line.match(/^\s*(?:[-*•]\s*)?([\w.-]+)(?:\s*[:(]|\s{2,}|\s*$)/);
    if (match && !/^(name|configured|server|servers|mcp|fetching)$/i.test(match[1]) && !result.has(match[1]))
      result.set(match[1],{name:match[1],status:'已配置 · 等待连接证据'});
  }
  return [...result.values()];
}
