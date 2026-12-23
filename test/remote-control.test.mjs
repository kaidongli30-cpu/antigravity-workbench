import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RemoteControl, parseDeviceLabel, parseCookies } from '../lib/remote-control.mjs';

function fakeReq({ host = 'localhost:3000', ip = '127.0.0.1', headers = {} } = {}) {
  return {
    headers: { host, ...headers },
    socket: { remoteAddress: ip },
  };
}

function makeFakeSpawn(emitText = 'https://hello-rinne-test.trycloudflare.com') {
  const spawned = [];
  const fn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit('close', 0);
    };
    spawned.push({ bin, args, opts, child });
    queueMicrotask(() => {
      if (emitText) {
        child.stderr.emit('data', Buffer.from(`INF |  ${emitText}  |\n`));
        child.stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n'));
      }
    });
    return child;
  };
  return { fn, spawned };
}

test('isLocalOwner rejects proxy headers even from loopback 127.0.0.1', () => {
  const rc = new RemoteControl({ port: 3000, getLan: () => [{ name: 'Wi-Fi', address: '192.168.0.2' }] });
  assert.equal(rc.isLocalOwner(fakeReq()), true);
  assert.equal(rc.isLocalOwner(fakeReq({ host: '127.0.0.1:3000', ip: '::ffff:127.0.0.1' })), true);
  assert.equal(rc.isLocalOwner(fakeReq({ headers: { 'cf-connecting-ip': '1.2.3.4' } })), false);
  assert.equal(rc.isLocalOwner(fakeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } })), false);
  assert.equal(rc.isLocalOwner(fakeReq({ headers: { 'cf-ray': 'abc123' } })), false);
  assert.equal(rc.isLocalOwner(fakeReq({ host: '192.168.0.2:3000', ip: '192.168.0.55' })), false);
  assert.equal(rc.isLocalOwner(fakeReq({ host: 'localhost:3000', ip: '192.168.0.55' })), false);
});

test('disabled remote control rejects LAN and external requests', () => {
  const rc = new RemoteControl({ port: 3000, getLan: () => [{ name: 'Wi-Fi', address: '192.168.0.2' }] });
  assert.equal(rc.isAllowedHost('localhost:3000'), true);
  assert.equal(rc.isAllowedHost('192.168.0.2:3000'), false);
  assert.equal(rc.isAllowedHost('evil.example.com'), false);
  assert.equal(rc.authenticate(fakeReq()).ok, true);
  assert.equal(rc.authenticate(fakeReq({ host: '192.168.0.2:3000', ip: '192.168.0.88' })).ok, false);
});

test('enable, QR generation, pairing by token and 6-digit code, auth, revoke and disable', async () => {
  const fake = makeFakeSpawn('https://rinne-mobile-test.trycloudflare.com');
  const rc = new RemoteControl({
    port: 3000,
    spawn: fake.fn,
    findBin: () => 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    getLan: () => [{ name: 'Ethernet', address: '192.168.0.2' }],
    registerDelayMs: 5,
  });

  await rc.enable({ tunnel: true });
  await new Promise(r => setTimeout(r, 15));

  const st = await rc.status();
  assert.equal(st.enabled, true);
  assert.equal(st.tunnelState, 'connected');
  assert.equal(st.tunnelUrl, 'https://rinne-mobile-test.trycloudflare.com');
  assert.match(st.shortCode, /^\d{3}-\d{3}$/);
  assert.match(st.publicQrSvg, /<svg\b/);
  assert.match(st.lanQrSvg, /<svg\b/);
  assert.equal(rc.isAllowedHost('rinne-mobile-test.trycloudflare.com'), true);
  assert.equal(rc.isAllowedHost('192.168.0.2:3000'), true);
  assert.equal(rc.isAllowedOrigin('https://rinne-mobile-test.trycloudflare.com', 'rinne-mobile-test.trycloudflare.com'), true);
  assert.equal(rc.isAllowedOrigin('https://evil.example.com', 'rinne-mobile-test.trycloudflare.com'), false);

  // Unauthenticated tunnel request must fail even though socket IP is 127.0.0.1
  const unauth = rc.authenticate(fakeReq({
    host: 'rinne-mobile-test.trycloudflare.com',
    ip: '127.0.0.1',
    headers: { 'cf-connecting-ip': '203.0.113.9' },
  }));
  assert.equal(unauth.ok, false);

  // Pair using 6-digit code with spaces/dashes
  const paired1 = rc.pair({
    code: st.shortCode.replace('-', ' '),
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    ip: '203.0.113.9',
    secure: true,
    via: 'tunnel',
  });
  assert.equal(paired1.ok, true);
  assert.equal(paired1.device.name, 'iPhone · Safari');
  assert.match(paired1.cookie, /^agy_remote=[a-f0-9]+;.*HttpOnly;.*SameSite=Lax;.*Secure$/);
  const cookieHeader = paired1.cookie.split(';')[0];

  const authed = rc.authenticate(fakeReq({
    host: 'rinne-mobile-test.trycloudflare.com',
    ip: '127.0.0.1',
    headers: { 'cf-connecting-ip': '203.0.113.9', cookie: cookieHeader },
  }));
  assert.equal(authed.ok, true);
  assert.equal(authed.local, false);
  assert.equal(rc.hasSession(authed.sessionId), true);

  // Pair second device using full QR token
  const paired2 = rc.pair({
    code: rc.pairToken,
    userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/130.0.0.0 Mobile',
    ip: '192.168.0.99',
    secure: false,
    via: 'lan',
  });
  assert.equal(paired2.device.name, 'Android 手机 · Chrome');
  assert.equal(rc.sessions.size, 2);

  // Revoke first device only
  rc.revokeDevice(paired1.device.id);
  assert.equal(rc.authenticate(fakeReq({
    host: 'rinne-mobile-test.trycloudflare.com',
    headers: { 'cf-connecting-ip': '203.0.113.9', cookie: cookieHeader },
  })).ok, false);
  assert.equal(rc.sessions.size, 1);

  // Disable clears all sessions and kills tunnel process
  await rc.disable();
  assert.equal(rc.enabled, false);
  assert.equal(rc.sessions.size, 0);
  assert.equal(fake.spawned[0].child.killed, true);
});

test('5 wrong short-code attempts rotate pairing code automatically', async () => {
  const rc = new RemoteControl({ port: 3000, getLan: () => [] });
  await rc.enable({ tunnel: false });
  const initialCode = rc.shortCode;
  for (let i = 0; i < 4; i++) {
    assert.throws(() => rc.pair({ code: '000000' }), /配对码不正确/);
  }
  assert.throws(() => rc.pair({ code: '000000' }), /自动作废并刷新/);
  assert.notEqual(rc.shortCode, initialCode);
  rc.close();
});

test('parseDeviceLabel and parseCookies helpers', () => {
  assert.equal(parseDeviceLabel('MicroMessenger iPhone'), 'iPhone · 微信浏览器');
  assert.deepEqual(parseCookies('foo=bar; agy_remote=abc123; x=1=2'), { foo: 'bar', agy_remote: 'abc123', x: '1=2' });
});

test('named cloudflare tunnel config generates ingress yaml and exposes fixed custom hostname', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-named-tunnel-'));
  try {
    const credPath = path.join(dir, 'cred.json');
    writeFileSync(credPath, '{"AccountTag":"t","TunnelID":"tid","TunnelSecret":"s"}', 'utf8');
    writeFileSync(path.join(dir, 'remote-tunnel.json'), JSON.stringify({
      provider: 'named-cloudflare',
      hostname: 'agy.example.com',
      tunnel: 'tid-123',
      credentialsFile: credPath,
    }), 'utf8');

    const fake = makeFakeSpawn('');
    const spawnWithReg = (bin, args, opts) => {
      const child = fake.fn(bin, args, opts);
      queueMicrotask(() => child.stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n')));
      return child;
    };
    const rc = new RemoteControl({
      port: 3096,
      dataDir: dir,
      spawn: spawnWithReg,
      findBin: () => 'cloudflared.exe',
      getLan: () => [],
      registerDelayMs: 5,
    });
    await rc.enable({ tunnel: true });
    await new Promise(r => setTimeout(r, 20));
    const st = await rc.status();
    assert.equal(st.tunnelMode, 'named');
    assert.equal(st.customHostname, 'agy.example.com');
    assert.equal(st.tunnelState, 'connected');
    assert.equal(st.tunnelUrl, 'https://agy.example.com');
    assert.equal(rc.isTunnelHost('agy.example.com'), true);
    assert.equal(rc.isAllowedHost('agy.example.com'), true);
    const yml = readFileSync(path.join(dir, 'cloudflared-workbench.yml'), 'utf8');
    assert.match(yml, /hostname: "agy\.example\.com"/);
    assert.match(yml, /service: "http:\/\/127\.0\.0\.1:3096"/);
    await rc.disable();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persists enabled state and hashed 7-day sessions across workbench restart, and clears on disable', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-remote-persist-'));
  try {
    const fake1 = makeFakeSpawn('https://persist-one.trycloudflare.com');
    const rc1 = new RemoteControl({
      port: 3000,
      dataDir: dir,
      spawn: fake1.fn,
      findBin: () => 'cloudflared.exe',
      getLan: () => [{ name: 'Ethernet', address: '192.168.0.2' }],
      registerDelayMs: 5,
    });
    await rc1.enable({ tunnel: true });
    await new Promise(r => setTimeout(r, 20));
    const paired = rc1.pair({
      code: rc1.shortCode,
      userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1',
      ip: '203.0.113.5',
      secure: true,
      via: 'tunnel',
    });
    assert.match(paired.cookie, /Max-Age=604800/);
    const rawCookie = paired.cookie.split(';')[0];
    const rawToken = rawCookie.split('=')[1];

    // On-disk file must NOT contain raw cookie token
    const savedText = readFileSync(path.join(dir, 'remote-state.json'), 'utf8');
    assert.equal(savedText.includes(rawToken), false);
    assert.match(savedText, /"enabled": true/);

    // Simulate workbench restart: close() stops tunnel without wiping persisted state
    rc1.close();
    assert.equal(fake1.spawned[0].child.killed, true);

    const fake2 = makeFakeSpawn('https://persist-two.trycloudflare.com');
    const rc2 = new RemoteControl({
      port: 3000,
      dataDir: dir,
      spawn: fake2.fn,
      findBin: () => 'cloudflared.exe',
      getLan: () => [{ name: 'Ethernet', address: '192.168.0.2' }],
      registerDelayMs: 5,
    });
    assert.equal(rc2.restore(), true);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(rc2.enabled, true);
    assert.equal(rc2.tunnelState, 'connected');

    // Previously paired phone cookie STILL works after restart!
    const auth = rc2.authenticate(fakeReq({
      host: 'persist-two.trycloudflare.com',
      ip: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.5', cookie: rawCookie },
    }));
    assert.equal(auth.ok, true);
    assert.equal(auth.local, false);

    // Explicit disable persists disabled state and clears sessions
    await rc2.disable();
    const rc3 = new RemoteControl({ port: 3000, dataDir: dir, findBin: () => 'cloudflared.exe', getLan: () => [] });
    assert.equal(rc3.restore(), false);
    assert.equal(rc3.enabled, false);
    assert.equal(rc3.authenticate(fakeReq({
      host: 'persist-two.trycloudflare.com',
      headers: { 'cf-connecting-ip': '203.0.113.5', cookie: rawCookie },
    })).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-reconnects when cloudflared exits unexpectedly and cancels retry on disable', async () => {
  const fake = makeFakeSpawn('https://reconnect-test.trycloudflare.com');
  const rc = new RemoteControl({
    port: 3000,
    spawn: fake.fn,
    findBin: () => 'cloudflared.exe',
    getLan: () => [],
    registerDelayMs: 5,
    reconnectDelaysMs: [20, 40],
  });
  await rc.enable({ tunnel: true });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(rc.tunnelState, 'connected');
  assert.equal(fake.spawned.length, 1);

  // Simulate unexpected tunnel disconnect
  fake.spawned[0].child.emit('close', 1);
  assert.equal(rc.tunnelState, 'reconnecting');
  assert.equal(rc.reconnectAttempt, 1);

  // Wait for automatic reconnect to spawn second child and reconnect
  await new Promise(r => setTimeout(r, 60));
  assert.equal(fake.spawned.length, 2);
  assert.equal(rc.tunnelState, 'connected');
  assert.equal(rc.reconnectAttempt, 0);

  // Simulate another drop and immediately disable -> no 3rd spawn should occur
  fake.spawned[1].child.emit('close', 1);
  assert.equal(rc.tunnelState, 'reconnecting');
  await rc.disable();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(fake.spawned.length, 2);
});
