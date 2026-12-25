import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AutoTitler,
  extractLinearIssueIds,
  isAllowedTitleToolPermission,
  pickHeliumModel,
  sanitizeGeneratedTitle,
} from '../lib/auto-title.mjs';
import { Store } from '../lib/store.mjs';
import { Chats } from '../lib/chat.mjs';

test('extractLinearIssueIds detects issue keys while ignoring technical tokens', () => {
  assert.deepEqual(extractLinearIssueIds('昨晚派了 MON-204 和 ENG-12，用 UTF-8 和 HTTP-2 与 SHA-256'), ['MON-204', 'ENG-12']);
  assert.deepEqual(extractLinearIssueIds('普通聊天没有工单号'), []);
});

test('pickHeliumModel prefers lightest available Helium variant', () => {
  const picked = pickHeliumModel([
    { id: 'gemini-neon-high', name: 'Gemini Neon (High)', available: true, effort: 'high' },
    { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium)', available: true, effort: 'medium' },
    { id: 'gemini-helium-low', name: 'Gemini Helium (Low)', available: true, effort: 'low' },
  ]);
  assert.equal(picked?.id, 'gemini-helium-low');
});

test('isAllowedTitleToolPermission allows ONLY read-only Linear MCP tools when issue IDs exist', () => {
  const linearRead = {
    toolCall: {
      name: 'call_mcp_tool',
      title: 'MCP Tool RetrieveEntities',
      rawInput: { ServerName: 'linear', ToolName: 'RetrieveEntities' },
    },
  };
  const linearWrite = {
    toolCall: {
      name: 'call_mcp_tool',
      title: 'MCP Tool UpdateIssue',
      rawInput: { ServerName: 'linear', ToolName: 'UpdateIssue' },
    },
  };
  const shellCall = {
    toolCall: { name: 'run_command', title: 'Run shell', rawInput: { CommandLine: 'rm -rf /' } },
  };
  assert.equal(isAllowedTitleToolPermission(linearRead, { allowLinear: false }), false);
  assert.equal(isAllowedTitleToolPermission(linearRead, { allowLinear: true }), true);
  assert.equal(isAllowedTitleToolPermission(linearWrite, { allowLinear: true }), false);
  assert.equal(isAllowedTitleToolPermission(shellCall, { allowLinear: true }), false);
});

test('sanitizeGeneratedTitle strips quotes, prefixes and trailing punctuation', () => {
  assert.equal(sanitizeGeneratedTitle('标题：「MON-204 · 凛祢个人背景」。'), 'MON-204 · 凛祢个人背景');
  assert.equal(sanitizeGeneratedTitle('好的，我帮你生成标题'), '');
});

test('AutoTitler updates thread title asynchronously on first turn and respects manual rename', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-titler-'));
  const store = new Store(path.join(root, 'data'), path.join(root, 'chats'));
  const events = [];

  class FakeMainAgent {
    constructor({ onUpdate }) { this.onUpdate = onUpdate; }
    async open() { return { sessionId: 'main-1', models: { currentModelId: 'gemini-neon-high', availableModels: [{ modelId: 'gemini-neon-high' }] }, modes: { availableModes: [{ id: 'build', name: 'Build' }] } }; }
    async setMode() {}
    async prompt() {
      this.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到' } });
      return { stopReason: 'end_turn' };
    }
    close() {}
  }

  let titlePromptSeen = '';
  let permChecked = null;
  class FakeTitleAgent {
    constructor({ onUpdate, onPermission }) { this.onUpdate = onUpdate; this.onPermission = onPermission; }
    async open() { return { sessionId: 'title-1', models: { currentModelId: 'gemini-helium-low', availableModels: [{ modelId: 'gemini-helium-low' }] } }; }
    async prompt(blocks) {
      titlePromptSeen = blocks[0].text;
      permChecked = await this.onPermission({
        toolCall: { name: 'call_mcp_tool', title: 'MCP Tool RetrieveEntities', rawInput: { ServerName: 'linear', ToolName: 'RetrieveEntities' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      this.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MON-204 · 凛祢个人背景' } });
      return { stopReason: 'end_turn' };
    }
    close() {}
  }

  const models = async () => [
    { id: 'gemini-neon-high', name: 'Gemini Neon (High)', available: true, effort: 'high' },
    { id: 'gemini-helium-low', name: 'Gemini Helium (Low)', available: true, effort: 'low' },
  ];
  const chats = new Chats(store, e => events.push(e), { begin: async () => {}, before: async () => {}, end: () => {} }, FakeMainAgent, models);
  const titler = new AutoTitler({
    store,
    chats,
    notify: e => events.push(e),
    models,
    AgentType: FakeTitleAgent,
    workDir: path.join(root, 'titler-cwd'),
  });
  chats.autoTitler = titler;

  try {
    const t1 = store.newThread(null, null, '新对话', 'gemini-neon-high', 'build', true);
    await chats.send(t1, { text: '帮我处理一下 MON-204' });
    await new Promise(r => setTimeout(r, 80));
    assert.match(titlePromptSeen, /MON-204/);
    assert.equal(permChecked?.outcome, 'selected');
    assert.equal(store.thread(t1).title, 'MON-204 · 凛祢个人背景');

    // Manual rename before titler finishes must NOT be overwritten
    const t2 = store.newThread(null, null, '新对话', 'gemini-neon-high', 'build', true);
    store.set(t2, { title: '静手写的标题' });
    await titler.schedule({ threadId: t2, text: '帮我查 MON-204', initialTitle: '帮我查 MON-204' });
    assert.equal(store.thread(t2).title, '静手写的标题');
  } finally {
    titler.close();
    chats.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
