import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const maxOutputBytes = 256 * 1024;
const defaultTimeoutMs = 60_000;

export function runShellCommand(command, cwd, { timeoutMs = defaultTimeoutMs } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.length > 8000) {
    return Promise.reject(Error('请输入 1 至 8000 字的本地命令'));
  }
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const exe = isWin
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : (process.env.SHELL || '/bin/sh');
    const args = isWin
      ? ['-NoLogo', '-NoProfile', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + command]
      : ['-lc', command];

    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, truncated = false, timedOut = false;

    const append = (which, chunk) => {
      const str = chunk.toString('utf8');
      const len = Buffer.byteLength(str);
      if (bytes + len > maxOutputBytes) {
        const remain = Math.max(0, maxOutputBytes - bytes);
        if (remain > 0) {
          if (which === 'out') stdout += str.slice(0, remain);
          else stderr += str.slice(0, remain);
        }
        bytes = maxOutputBytes;
        truncated = true;
        return;
      }
      bytes += len;
      if (which === 'out') stdout += str;
      else stderr += str;
    };

    child.stdout.on('data', chunk => append('out', chunk));
    child.stderr.on('data', chunk => append('err', chunk));
    child.on('error', err => { clearTimeout(timer); reject(err); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    child.on('close', exitCode => {
      clearTimeout(timer);
      resolve({
        id: randomUUID(),
        type: 'shell',
        command: command.trim(),
        cwd,
        stdout,
        stderr,
        exitCode: timedOut ? 124 : (exitCode ?? 0),
        timedOut,
        truncated,
        elapsed: Date.now() - started,
        text: `$ ${command.trim()}\n${[stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')}`,
      });
    });
  });
}
