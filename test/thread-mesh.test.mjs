import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { Store } from '../lib/store.mjs';
import { Chats } from '../lib/chat.mjs';
import { ThreadMesh, resolveModelAlias } from '../lib/thread-mesh.mjs';

const delay = (ms = 10) => new Promise(r => setTimeout(r, ms));
async function until(fn) {
  for (let i = 0; i < 400; i++) {
    if (fn()) return;
    await delay(10);
  }
  assert.fail('timed out');
}

const richModels = async () => [
  { id: 'gemini-4-neon-high', base: 'gemini-4-neon', family: 'Gemini 4 Neon', name: 'Gemini 4 Neon (High)', effort: 'high', available: true },
  { id: 'gemini-4-hydrogen-low', base: 'gemini-4-hydrogen', family: 'Gemini 4 Hydrogen', name: 'Gemini 4 Hydrogen (Low)', effort: 'low', available: true },
  { id: 'gemini-4-hydrogen-medium', base: 'gemini-4-hydrogen', family: 'Gemini 4 Hydrogen', name: 'Gemini 4 Hydrogen (Medium)', effort: 'medium', available: true },
];

test('resolveModelAlias resolves exact IDs, family aliases like hydrogen, and rejects unknown models', async () => {
  const models = await richModels();
  assert.equal(resolveModelAlias(models, 'hydrogen', 'gemini-4-neon-high').id, 'gemini-4-hydrogen-medium');
  assert.equal(resolveModelAlias(models, 'gemini-4-hydrogen-low', 'gemini-4-neon-high').id, 'gemini-4-hydrogen-low');
  assert.equal(resolveModelAlias(models, '', 'gemini-4-neon-high').id, 'gemini-4-neon-high');
  assert.throws(() => resolveModelAlias(models, 'nonexistent-model'), /找不到匹配/);
});

test('nested child spawn, auto-callback to parent on completion, and cross-thread peer messaging', async t => {
  const parentDir = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parentDir, { recursive: true });
  const dir = await mkdtemp(path.join(parentDir, 'mesh-'));
  const store = new Store(dir);
  const received = [];

  class MockAgent {
    constructor(opts) { Object.assign(this, opts); }
    async open(sid) {
      return {
        sessionId: sid || 'mock-' + Math.random().toString(36).slice(2),
        configOptions: [
          { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
          { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
        ],
      };
    }
    async configure(key, val) {
      this._cfg ||= {};
      this._cfg[key] = val;
    }
    async prompt(blocks) {
      const text = blocks[0].text;
      received.push({ cwd: this.cwd, text });
      this.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE:' + text.slice(0, 40) } });
      return { stopReason: 'end_turn' };
    }
    async steer(blocks) { return this.prompt(blocks); }
    cancel() {}
    close() { this.onExit?.(); }
  }

  // Override applyModel check via simple config sync
  const origOpen = MockAgent.prototype.open;
  MockAgent.prototype.open = async function (sid) {
    this.info = await origOpen.call(this, sid);
    return this.info;
  };
  MockAgent.prototype.configure = async function (key, val) {
    const opt = this.info.configOptions.find(o => o.id === key);
    if (opt) opt.currentValue = val;
  };

  const chats = new Chats(store, () => {}, {}, MockAgent, richModels);
  const mesh = new ThreadMesh(store, chats, () => {}, richModels);
  chats.mesh = mesh;
  t.after(async () => { chats.close(); store.close(); await delay(50); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  const mainId = store.newThread(null, null, '主规划对话', 'gemini-4-neon-high', 'build', true);
  const peerId = store.newThread(null, null, '另一条独立对话', 'gemini-4-neon-high', 'build', true);

  // 1. Spawn a Hydrogen child under mainId with notifyParent=true
  const child = await mesh.spawnChild({
    parentThreadId: mainId,
    title: 'Hydrogen 执行员',
    model: 'hydrogen',
    role: '执行员',
    prompt: '请执行验证步骤 A',
    notifyParent: true,
  });
  assert.equal(child.model, 'gemini-4-hydrogen-medium');
  assert.equal(child.parentThreadId, mainId);

  // Wait until child completes AND parent receives auto-callback report & finishes
  await until(() => store.messages(mainId).some(m => m.type === 'user' && m.fromThread?.id === child.threadId && /已完成任务/.test(m.text)));
  await until(() => !chats.view(child.threadId).busy && !chats.view(mainId).busy);

  // 2. Nested grandchild under child
  const grand = await mesh.spawnChild({
    parentThreadId: child.threadId,
    title: '孙会话调研',
    model: 'gemini-4-hydrogen-low',
    prompt: '',
  });
  assert.equal(grand.parentThreadId, child.threadId);
  assert.equal(mesh.childrenOf(child.threadId).length, 1);

  // 3. Cross-thread message between two completely independent top-level threads
  const sent = await mesh.sendMessage({
    senderThreadId: mainId,
    targetThreadId: peerId,
    message: '顺便帮你同步一下最新进度',
  });
  assert.equal(sent.ok, true);
  await until(() => !chats.view(peerId).busy && store.messages(peerId).some(m => m.type === 'text'));
  const peerMsg = store.messages(peerId).find(m => m.type === 'user');
  assert.equal(peerMsg.fromThread.id, mainId);
  assert.equal(peerMsg.fromThread.relation, 'peer');

  // 4. Prevent self-messaging loop
  await assert.rejects(mesh.sendMessage({ senderThreadId: mainId, targetThreadId: mainId, message: 'loop' }), /不能向当前对话自己/);

  // 5. Enrich threads includes nested parentThreadId and role
  const enriched = mesh.enrichThreads(store.threads());
  assert.equal(enriched.find(x => x.id === child.threadId).parentThreadId, mainId);
  assert.equal(enriched.find(x => x.id === child.threadId).role, '执行员');

  // 6. postUpdate posts a visible progress text message into the active thread
  const upd = await mesh.handleBridge('postUpdate', { message: '正在验证进度播报' }, mainId);
  assert.equal(upd.ok, true);
  assert.ok(store.messages(mainId).some(m => m.id === upd.messageId && m.type === 'text' && m.progress === true && m.text === '正在验证进度播报'));
});
