import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Connectors, parseCodexMcpToml } from '../lib/connectors.mjs';

async function sandbox(t) {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const homeDir = await mkdtemp(path.join(parent, 'connectors-'));
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let changes = 0;
  const hub = new Connectors({ homeDir, onChanged: () => { changes++; } });
  return { homeDir, hub, changes: () => changes };
}

test('parses Codex TOML mcp_servers with single-quoted Windows paths, arrays, and env tables', () => {
  const toml = `
[mcp_servers.dsh-origin]
command = "G:\\\\AI\\\\tools\\\\Origin-MCP\\\\.venv\\\\Scripts\\\\python.exe"
args = ["-B", "G:\\\\AI\\\\tools\\\\Origin-MCP\\\\run_windows_mcp.py"]
cwd = 'G:\\AI\\tools\\Origin-MCP' # inline comment

[mcp_servers.dsh-origin.env]
PYTHONUTF8 = "1"
TEMP = 'G:/tmp/origin'

[mcp_servers.remote_docs]
url = "https://mcp.example.com/mcp"
`;
  const parsed = parseCodexMcpToml(toml);
  assert.equal(parsed['dsh-origin'].command, 'G:\\AI\\tools\\Origin-MCP\\.venv\\Scripts\\python.exe');
  assert.deepEqual(parsed['dsh-origin'].args, ['-B', 'G:\\AI\\tools\\Origin-MCP\\run_windows_mcp.py']);
  assert.equal(parsed['dsh-origin'].cwd, 'G:\\AI\\tools\\Origin-MCP');
  assert.deepEqual(parsed['dsh-origin'].env, { PYTHONUTF8: '1', TEMP: 'G:/tmp/origin' });
  assert.equal(parsed.remote_docs.url, 'https://mcp.example.com/mcp');
});

test('installs catalog presets, edits with masked secret preservation, imports JSON, toggles and removes', async t => {
  const { hub, changes } = await sandbox(t);
  await hub.handle({ op: 'installPreset', presetId: 'context7' });
  await hub.handle({ op: 'installPreset', presetId: 'brave-search', values: { apiKey: 'BSA_SECRET_123' } });

  let view = await hub.handle({ op: 'list' });
  assert.equal(view.installed.length, 2);
  const brave = view.installed.find(s => s.name === 'brave-search');
  assert.equal(brave.envPreview.BRAVE_API_KEY, '••••••••');
  assert.equal(view.catalog.find(c => c.id === 'context7').installed, true);

  // Editing without retyping masked secret preserves the real secret on disk
  await hub.handle({
    op: 'saveCustom', name: 'brave-search', command: brave.command, args: brave.args,
    env: { BRAVE_API_KEY: '••••••••', EXTRA: 'yes' },
  });
  const onDisk = JSON.parse(await readFile(hub.configPath, 'utf8'));
  assert.equal(onDisk.mcpServers['brave-search'].env.BRAVE_API_KEY, 'BSA_SECRET_123');
  assert.equal(onDisk.mcpServers['brave-search'].env.EXTRA, 'yes');

  // Toggle and JSON import
  await hub.handle({ op: 'toggle', name: 'context7', enabled: false });
  view = await hub.handle({ op: 'list' });
  assert.equal(view.installed.find(s => s.name === 'context7').enabled, false);

  await hub.handle({ op: 'importJson', json: JSON.stringify({ mcpServers: { docs: { url: 'https://mcp.deepwiki.com/mcp' } } }) });
  await hub.handle({ op: 'remove', name: 'context7' });
  view = await hub.handle({ op: 'list' });
  assert.deepEqual(view.installed.map(s => s.name).sort(), ['brave-search', 'docs']);
  assert.ok(changes() >= 5);
});

test('discovers and imports MCP servers from local Claude Code and Codex configs', async t => {
  const { homeDir, hub } = await sandbox(t);
  await writeFile(path.join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: {
      'dsh-origin': { command: 'python.exe', args: ['origin.py'], env: { API_TOKEN: 'supersecret' } }
    }
  }));
  await mkdir(path.join(homeDir, '.codex'), { recursive: true });
  await writeFile(path.join(homeDir, '.codex', 'config.toml'), `
[mcp_servers.my_remote]
url = "https://mcp.linear.app/mcp"
`);

  const view = await hub.handle({ op: 'list' });
  assert.equal(view.external.length, 2);
  const origin = view.external.find(e => e.name === 'dsh-origin');
  assert.equal(origin.source, 'claude');
  assert.equal(origin.envPreview.API_TOKEN, '••••••••');

  await hub.handle({ op: 'importExternal', source: 'claude', name: 'dsh-origin' });
  await hub.handle({ op: 'importExternal', source: 'codex', name: 'my_remote' });

  const onDisk = JSON.parse(await readFile(hub.configPath, 'utf8'));
  assert.equal(onDisk.mcpServers['dsh-origin'].env.API_TOKEN, 'supersecret');
  assert.equal(onDisk.mcpServers.my_remote.url, 'https://mcp.linear.app/mcp');
});
