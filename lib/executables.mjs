import {statSync} from 'node:fs';
import path from 'node:path';

// Resolve against the launcher's PATH before entering a user-selected repo.
export function resolveTool(name) {
  const file=process.platform==='win32'?name+'.exe':name;
  for(const dir of (process.env.PATH||'').split(path.delimiter)) {
    const base=dir.trim().replace(/^"(.*)"$/,'$1');
    if(!path.isAbsolute(base))continue;
    const candidate=path.join(base,file);
    if(statSync(candidate,{throwIfNoEntry:false})?.isFile())return candidate;
  }
  throw Error('启动工作台的 PATH 中缺少 '+file);
}

// Every workbench-managed agy process skips the updater that opens a Windows console.
export function agyEnvironment(env = process.env) {
  return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
}
