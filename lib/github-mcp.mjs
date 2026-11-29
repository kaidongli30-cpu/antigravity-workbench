import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Fetch the active gh credential for each connection. Keep it out of the
// Antigravity configuration, process arguments and terminal output.
const proxy = new URL('../node_modules/mcp-remote/dist/proxy.js', import.meta.url);
try {
  const token = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (!token) throw Error();
  process.env.AGY_GITHUB_AUTH = 'Bearer ' + token;
} catch {
  console.error('请先在本机用 gh auth login 登录 github.com。');
  process.exit(1);
}
process.argv = [process.execPath, fileURLToPath(proxy), 'https://api.githubcopilot.com/mcp/',
  '--transport', 'http-only', '--header', 'Authorization:${AGY_GITHUB_AUTH}', '--silent'];
await import(proxy.href);
