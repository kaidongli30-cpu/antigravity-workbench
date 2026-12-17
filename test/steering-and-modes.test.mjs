import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { Agent } from '../lib/acp.mjs';
import { Chats } from '../lib/chat.mjs';
import { Store } from '../lib/store.mjs';
import { ThreadLibrary } from '../lib/thread-library.mjs';
import { sampleModels } from '../fixtures/models.mjs';

const delay = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
  for (let i = 0; i < 600; i++) {
    if (fn()) return;
    await delay(5);
  }
  assert.fail('timed out');
}

const steerPeer = String.raw`import { createInterface } from 'node:readline';
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const sid = 'steer-session';
let active = null;
let count = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {
      loadSession: true, sessionCapabilities: { fork: {}, close: {} }, promptCapabilities: { image: true }
    } } });
  } else if (method === 'session/new' || method === 'session/load') {
    send({ id, result: { sessionId: params.sessionId || sid, configOptions: [
      { id: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash' }] },
      { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }] },
      { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'accept-edits' }, { value: 'plan' }] },
    ] } });
  } else if (method === 'session/set_config_option') {
    send({ id, result: { configOptions: [
      { id: 'model', currentValue: 'gemini-3.8-flash' },
      { id: 'thought_level', currentValue: 'low' },
      { id: 'mode', currentValue: params.configId === 'mode' ? params.value : 'default' },
    ] } });
  } else if (method === 'session/fork') {
    send({ id, result: { sessionId: 'forked-' + (params._meta?.jetbrains?.air?.fork?.messageId || 'tail') } });
  } else if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    count++;
    if (active) {
      // Simulate real agy 1.5.32 steering handoff: previous prompt resolves cleanly without cancel!
      const prev = active;
      active = { id, text };
      send({ id: prev.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', messageId: 'm-' + count, content: { type: 'text', text: 'steered:' + text }
      } } });
      if (text !== 'hold2') {
        active = null;
        send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8 } } });
      }
      return;
    }
    if (text === 'hold') {
      active = { id, text };
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'working...' }
      } } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', messageId: 'm-' + count, content: { type: 'text', text: 'reply:' + text }
    } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } } });
  } else if (method === 'session/cancel') {
    if (active) {
      const prev = active;
      active = null;
      send({ id: prev.id, result: { stopReason: 'cancelled' } });
    }
  } else if (method === 'session/close') {
    send({ id, result: {} });
  }
});`;

test('ACP steer delivers mid-turn guidance without canceling active turn, accumulates usage, and supports native fork', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'steer-'));
  const store = new Store(dir);
  class LocalAgent extends Agent {
    constructor(opts) {
      super({ ...opts, command: process.execPath, args: ['--input-type=module', '-e', steerPeer] });
    }
  }
  const chats = new Chats(store, () => {}, { begin: async () => {}, end: async () => {}, event: () => {}, before: async () => {} }, LocalAgent, sampleModels);
  const lib = new ThreadLibrary(store, chats, () => {});
  t.after(async () => { chats.close(); store.close(); await delay(120); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

  // New threads default to free global mode (build + auto) even without a project
  const id = store.newThread();
  const initial = store.thread(id);
  assert.equal(initial.mode, 'build');
  assert.equal(initial.auto, true);

  await chats.send(id, { text: 'hold' });
  await until(() => store.messages(id).some(m => m.text === 'working...'));
  assert.equal(chats.view(id).busy, true);

  // Send a mid-turn steer message (default delivery) — should NOT cancel!
  const steered = await chats.send(id, { text: 'keep going with X' });
  assert.equal(steered.steered, true);
  await until(() => !chats.view(id).busy);

  const msgs = store.messages(id);
  assert.equal(msgs.some(m => m.type === 'notice' && /已停止/.test(m.text)), false);
  assert.equal(msgs.some(m => m.type === 'user' && m.text === 'keep going with X' && m.steered === true), true);
  assert.equal(msgs.some(m => m.type === 'text' && m.text.includes('steered:keep going with X')), true);
  assert.equal(chats.view(id).details.usage.inputTokens, 30);

  // Native ACP session/fork from tail and from a specific assistant message
  const lastAssistant = msgs.findLast(m => m.type === 'text');
  assert.ok(lastAssistant.acpMessageId);
  const forked = await lib.handle({ operation: 'fork', id, messageId: lastAssistant.id });
  assert.equal(store.thread(forked.id).sessionId, 'forked-tail');
});

test('inline queue edit and sendNow promote queued items into live steering', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'queue-steer-'));
  const store = new Store(dir);
  class LocalAgent extends Agent {
    constructor(opts) {
      super({ ...opts, command: process.execPath, args: ['--input-type=module', '-e', steerPeer] });
    }
  }
  const chats = new Chats(store, () => {}, {}, LocalAgent, sampleModels);
  t.after(async () => { chats.close(); store.close(); await delay(120); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

  const id = store.newThread();
  await chats.send(id, { text: 'hold' });
  await until(() => store.messages(id).some(m => m.text === 'working...'));

  const q = await chats.send(id, { text: 'draft note', delivery: 'queue' });
  assert.equal(chats.view(id).queued.length, 1);

  await chats.queueAction(id, 'edit', q.queueId, { text: 'edited note' });
  assert.equal(chats.view(id).queued[0].text, 'edited note');

  await chats.queueAction(id, 'sendNow', q.queueId);
  assert.equal(chats.view(id).queued.length, 0);
  await until(() => !chats.view(id).busy);
  assert.equal(store.messages(id).some(m => m.type === 'text' && m.text.includes('steered:edited note')), true);
});

test('in-place /btw aside streams into current thread without creating a new thread or interrupting main turn', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'aside-inline-'));
  const store = new Store(dir);
  class LocalAgent extends Agent {
    constructor(opts) {
      super({ ...opts, command: process.execPath, args: ['--input-type=module', '-e', steerPeer] });
    }
  }
  const chats = new Chats(store, () => {}, {}, LocalAgent, sampleModels);
  t.after(async () => { chats.close(); store.close(); await delay(120); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

  const id = store.newThread();
  await chats.send(id, { text: 'hold' });
  await until(() => store.messages(id).some(m => m.text === 'working...'));
  assert.equal(store.threads().length, 1);

  await chats.asideInline(id, 'quick side question');
  await until(() => chats.view(id).aside?.status === 'done');

  assert.equal(store.threads().length, 1); // No new thread created!
  assert.equal(chats.view(id).busy, true); // Main turn untouched!
  assert.match(chats.view(id).aside.text, /quick side question/);

  await chats.closeAside(id);
  assert.equal(chats.view(id).aside, null);
  chats.stop(id);
  await until(() => !chats.view(id).busy);
});

test('unbound global chat auto-approves permissions in free mode without crashing on missing repoId', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'global-free-'));
  const store = new Store(dir);
  const chats = new Chats(store, () => {}, { before: async () => { throw Error('should not call repo review when repoId is null'); } }, Agent, sampleModels);
  t.after(async () => { chats.close(); store.close(); await delay(120); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

  const id = store.newThread();
  chats.runtime(id).busy = true;
  const decision = await chats.permission(id, {
    toolCall: { toolCallId: 't1', kind: 'edit', title: 'Write global file' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  });
  assert.deepEqual(decision, { outcome: 'selected', optionId: 'allow' });
});
