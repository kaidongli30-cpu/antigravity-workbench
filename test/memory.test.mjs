import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryBank } from '../lib/memory.mjs';
import { Store } from '../lib/store.mjs';
import { Chats } from '../lib/chat.mjs';

test('MemoryBank CRUD, search, briefing generation, and markdown export', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-mem-'));
  try {
    let changes = 0;
    const bank = new MemoryBank({ memoryDir: dir, onChanged: () => { changes++; } });
    assert.equal(bank.autoInjectEnabled(), false);

    const { entry: p1 } = bank.saveEntry({
      scope: 'personal',
      title: '个人背景',
      summary: '早稻田在读硕士，喜欢简洁中文回复。',
      content: '详细个人背景内容。',
      tags: ['个人', '早稻田'],
      pinned: true,
      source: 'curated',
    });
    const { entry: w1 } = bank.saveEntry({
      scope: 'work',
      title: '红警项目进展',
      summary: '离线回归与实战验收分开。',
      content: '位于 G:\\红色警戒\\Projects\\RinneRA3Runtime',
      tags: ['RA3'],
      pinned: false,
      source: 'codex',
    });
    assert.equal(bank.autoInjectEnabled(), true);
    assert.equal(changes, 2);

    const found = bank.search({ query: '红警' });
    assert.equal(found.total, 1);
    assert.equal(found.entries[0].id, w1.id);
    const full = bank.read({ id: w1.id });
    assert.match(full.entries[0].content, /RinneRA3Runtime/);

    const brief = bank.buildBriefing();
    assert.match(brief, /<workbench_global_memory>/);
    assert.match(brief, /详细个人背景内容/);
    assert.match(brief, /红警项目进展/);

    const md = readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    assert.match(md, /★ 个人背景/);
    const bank2 = new MemoryBank({ memoryDir: dir });
    assert.equal(bank2.summary().total, 2);
    assert.equal(bank2.summary().pinned, 1);

    bank2.setAutoInject(false);
    assert.equal(bank2.buildBriefing(), '');
    bank2.deleteEntry(p1.id);
    assert.equal(bank2.summary().total, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MemoryBank discovers and selectively imports Codex & Claude files while blocking path traversal', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-mem-ext-'));
  try {
    const home = path.join(root, 'home');
    const memDir = path.join(root, 'mem');
    const claudeDir = path.join(home, '.claude', 'projects', 'demo-proj', 'memory');
    const codexDir = path.join(home, '.codex', 'memories_v2');
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    const claudeFile = path.join(claudeDir, 'user-note.md');
    writeFileSync(claudeFile, '---\nname: 用户习惯\ndescription: 喜欢先说结论\ntype: user\n---\n\n先给答案，不要铺垫太长。\n', 'utf8');
    const codexFile = path.join(codexDir, 'memory_summary.md');
    writeFileSync(codexFile, '# Summary\n\n项目状态摘要。\n', 'utf8');

    const bank = new MemoryBank({ memoryDir: memDir, homeDir: home });
    const ext = bank.discoverExternal();
    assert.equal(ext.items.length, 2);

    const res = bank.importExternal({ filePaths: [claudeFile, codexFile], scope: '' });
    assert.equal(res.importedCount, 2);
    const list = bank.list().entries;
    const importedClaude = list.find(e => e.title === '用户习惯');
    assert.equal(importedClaude.scope, 'personal');
    assert.equal(importedClaude.source, 'claude');
    assert.match(importedClaude.content, /先给答案/);

    const evilFile = path.join(root, 'secret.txt');
    writeFileSync(evilFile, 'nope', 'utf8');
    assert.throws(() => bank.importExternal({ filePaths: [evilFile] }), /只允许从本机 Codex \/ Claude/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Chats injects global memory briefing once on first turn without polluting stored user bubble', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-mem-chat-'));
  const dataDir = path.join(root, 'data');
  const chatDir = path.join(root, 'chats');
  const memDir = path.join(root, 'mem');
  const store = new Store(dataDir, chatDir);
  const promptedBlocks = [];

  class FakeAgent {
    constructor({ onUpdate }) { this.onUpdate = onUpdate; }
    async open() { return { sessionId: 'sess-mem-1', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1' }] }, modes: { availableModes: [{ id: 'build', name: 'Build' }] } }; }
    async setMode() {}
    async prompt(blocks) {
      promptedBlocks.push(blocks);
      this.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到啦' } });
      return { stopReason: 'end_turn' };
    }
    close() {}
  }

  const bank = new MemoryBank({ memoryDir: memDir });
  bank.saveEntry({ scope: 'personal', title: '核心记忆', summary: '叫用户静', content: '称呼用户为静。', pinned: true });
  const chats = new Chats(
    store,
    () => {},
    { begin: async () => {}, before: async () => {}, end: async () => {} },
    FakeAgent,
    async () => [{ id: 'm1', name: 'M1', available: true }]
  );
  chats.memory = bank;

  try {
    const id = store.newThread(null, null, '新对话', 'm1', 'build', true);
    await chats.send(id, { text: '你好' });
    await new Promise(r => setTimeout(r, 80));
    await chats.send(id, { text: '第二句' });
    await new Promise(r => setTimeout(r, 80));

    assert.equal(promptedBlocks.length, 2);
    assert.equal(promptedBlocks[0].length, 2);
    assert.match(promptedBlocks[0][0].text, /<workbench_global_memory>/);
    assert.equal(promptedBlocks[0][1].text, '你好');
    assert.equal(promptedBlocks[1].length, 1);
    assert.equal(promptedBlocks[1][0].text, '第二句');
    const savedUsers = store.messages(id).filter(m => m.type === 'user');
    assert.equal(savedUsers[0].text, '你好');
  } finally {
    chats.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
