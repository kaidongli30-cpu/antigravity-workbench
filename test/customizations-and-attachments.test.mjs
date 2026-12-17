import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Store } from '../lib/store.mjs';
import { Chats } from '../lib/chat.mjs';
import { Customizations } from '../lib/customizations.mjs';
import { sampleModels } from '../fixtures/models.mjs';

test('customizations read/write rules, discover skills/hooks, edit settings.json permissions, and manage snippets', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'custom-'));
  const homeDir = path.join(dir, 'home');
  const repoDir = path.join(dir, 'repo');
  await mkdir(path.join(homeDir, '.agents', 'skills', 'demo-skill'), { recursive: true });
  await mkdir(path.join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true });
  await mkdir(path.join(repoDir, '.agents', 'rules'), { recursive: true });

  await writeFile(path.join(homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: A demo skill\n---\n# Demo\n');
  await writeFile(path.join(homeDir, '.gemini', 'AGENTS.md'), '# Global Agents\n');
  await writeFile(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini 4 Neon', allowNonWorkspaceAccess: true }));
  await writeFile(path.join(repoDir, '.agents', 'rules', 'style.md'), 'Use 2 spaces.');

  const store = new Store(path.join(dir, 'data'));
  const repoId = store.addRepo(repoDir);
  const custom = new Customizations(store, { homeDir });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  const overview = await custom.handle({ op: 'overview', repoId });
  assert.ok(overview.rules.some(r => r.id === 'global-root-agents' && r.exists));
  assert.ok(overview.rules.some(r => r.id === 'repo-rule:style.md' && r.exists));
  assert.equal(overview.skills.length, 1);
  assert.equal(overview.skills[0].name, 'demo-skill');
  assert.equal(overview.permissions.allowNonWorkspaceAccess, true);

  await custom.handle({ op: 'saveRule', repoId, ruleId: 'repo-agents', content: '# Project Agents Rules\n' });
  const readBack = await custom.handle({ op: 'readRule', repoId, ruleId: 'repo-agents' });
  assert.equal(readBack.content, '# Project Agents Rules\n');

  await custom.handle({ op: 'savePermissions', allowNonWorkspaceAccess: true, allow: ['Read(*)'], ask: ['Bash(git push*)'], deny: ['Bash(rm -rf *)'] });
  const settings = JSON.parse(await readFile(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'Gemini 4 Neon'); // unrelated keys preserved!
  assert.deepEqual(settings.permissions.allow, ['Read(*)']);
  assert.deepEqual(settings.permissions.deny, ['Bash(rm -rf *)']);

  const saved = await custom.handle({ op: 'saveSnippet', title: '我的模板', text: '测试内容' });
  assert.ok(custom.listSnippets().some(s => s.id === saved.id && s.title === '我的模板'));
  await custom.handle({ op: 'deleteSnippet', id: saved.id });
  assert.equal(custom.listSnippets().some(s => s.id === saved.id), false);
});

test('multimodal attachments produce ACP resource (PDF), audio, and inline text blocks', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'attach-'));
  const store = new Store(dir);
  const chats = new Chats(store, () => {}, {}, undefined, sampleModels);
  t.after(async () => { chats.close(); store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  const row = store.thread(store.newThread());
  const blocks = await chats.blocks(row, '看这几个文件', [], [], [
    { kind: 'pdf', name: 'spec.pdf', mimeType: 'application/pdf', data: 'JVBERi0xLjQK' },
    { kind: 'audio', name: 'voice.mp3', mimeType: 'audio/mp3', data: 'SUQz' },
    { kind: 'text', name: 'notes.md', mimeType: 'text/markdown', text: '# Hello' },
  ]);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[1].type, 'resource');
  assert.equal(blocks[1].resource.mimeType, 'application/pdf');
  assert.equal(blocks[2].type, 'audio');
  assert.equal(blocks[2].mimeType, 'audio/mpeg');
  assert.match(blocks[3].text, /notes\.md/);
});
