import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Notifications, cleanSnippet } from '../lib/notifications.mjs';

test('cleanSnippet strips markdown syntax and truncates cleanly', () => {
  assert.equal(cleanSnippet('### 标题\n`code` 和 [链接](https://a.b) 完成啦！'), '标题 code 和 链接 完成啦！');
  assert.equal(cleanSnippet('a'.repeat(120), 20).length, 20);
});

test('Notifications persists VAPID keys & subscriptions, dispatches desktop toast and web push, and prunes 410 subscriptions', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-notify-'));
  try {
    const toastCalls = [];
    const pushCalls = [];
    const fakeSpawn = (cmd, args, opts) => {
      toastCalls.push({ cmd, args, env: opts.env });
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    };
    const fakePush = {
      generateVAPIDKeys: () => ({ publicKey: 'PUB_KEY_123', privateKey: 'PRIV_KEY_456' }),
      setVapidDetails: () => {},
      sendNotification: async (sub, payload, opts) => {
        pushCalls.push({ sub, payload: JSON.parse(payload), opts });
        if (sub.endpoint.includes('expired')) {
          const err = new Error('Gone');
          err.statusCode = 410;
          throw err;
        }
      },
    };

    const n = new Notifications({ root: dir, dataDir: dir, port: 3000, spawn: fakeSpawn, pushClient: fakePush, platform: 'win32' });
    assert.equal(n.status().publicKey, 'PUB_KEY_123');
    assert.equal(n.status().desktopEnabled, true);

    // Subscribe two devices (one valid, one that will return 410)
    n.subscribe(
      { endpoint: 'https://web.push.apple.com/Q_valid', keys: { p256dh: 'k1', auth: 'a1' } },
      { userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1', label: 'iPhone · 主屏幕 App' }
    );
    n.subscribe(
      { endpoint: 'https://web.push.apple.com/Q_expired', keys: { p256dh: 'k2', auth: 'a2' } },
      { userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1', label: '旧手机' }
    );
    assert.equal(n.status().subscriptions.length, 2);

    // Notify on finished event -> triggers desktop toast + pushes to both + prunes 410
    const fakeStore = {
      thread: () => ({ id: 't1', title: '测试任务' }),
      messages: () => [{ type: 'text', text: '**全部通过**啦！' }],
    };
    const fakeMesh = { meta: () => ({ parentThreadId: null }) };
    n.notifyEvent({ kind: 'finished', threadId: 't1' }, { store: fakeStore, mesh: fakeMesh });
    await new Promise(r => setTimeout(r, 40));

    assert.equal(toastCalls.length, 1);
    assert.match(toastCalls[0].env.WORKBENCH_TOAST_TITLE, /测试任务/);
    assert.equal(toastCalls[0].env.WORKBENCH_TOAST_BODY, '全部通过 啦！');
    assert.equal(pushCalls.length, 2);
    assert.equal(pushCalls[0].opts.urgency, 'high');
    assert.equal(pushCalls[0].payload.url, '/?thread=t1');
    // Expired 410 subscription was automatically pruned!
    assert.equal(n.status().subscriptions.length, 1);
    assert.equal(n.status().subscriptions[0].label, 'iPhone · 主屏幕 App');

    // Nested child thread finish should NOT spam notifications
    n.notifyEvent({ kind: 'finished', threadId: 't-child' }, {
      store: fakeStore,
      mesh: { meta: () => ({ parentThreadId: 't1' }) },
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(toastCalls.length, 1);

    // Persistence across reload keeps exact VAPID keys & remaining subscription
    const saved = JSON.parse(readFileSync(path.join(dir, 'notifications.json'), 'utf8'));
    assert.equal(saved.vapid.publicKey, 'PUB_KEY_123');
    const n2 = new Notifications({ root: dir, dataDir: dir, port: 3000, spawn: fakeSpawn, pushClient: fakePush, platform: 'win32' });
    assert.equal(n2.status().subscriptions.length, 1);
    n.close();
    n2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
