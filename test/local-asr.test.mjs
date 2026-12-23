import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { LocalAsr, cleanTranscript } from '../lib/local-asr.mjs';

test('cleanTranscript removes SenseVoice tags and spurious CJK spaces while keeping English spacing', () => {
  assert.equal(cleanTranscript('<|zh|><|NEUTRAL|> 话 说 回 来 你 知 道 吗 ？'), '话说回来你知道吗？');
  assert.equal(cleanTranscript('打开 Antigravity Workbench 的 Remote Control 开关'), '打开 Antigravity Workbench 的 Remote Control 开关');
});

test('LocalAsr loads config, warms up persistent worker, transcribes WAV, and cleans up on close', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-asr-'));
  try {
    const fakePy = path.join(dir, 'python.exe');
    const modelDir = path.join(dir, 'model');
    writeFileSync(fakePy, 'fake', 'utf8');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(path.join(modelDir, 'model.int8.onnx'), 'onnx', 'utf8');
    writeFileSync(path.join(modelDir, 'tokens.txt'), 'tokens', 'utf8');
    writeFileSync(path.join(dir, 'local-asr.json'), JSON.stringify({ pythonPath: fakePy, modelDir }), 'utf8');

    let spawned = 0;
    let killed = false;
    const fakeSpawn = () => {
      spawned++;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { killed = true; child.emit('close', 0); };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ ready: true, loadMs: 50 }) + '\n'));
      child.stdin.on('data', chunk => {
        const req = JSON.parse(chunk.toString('utf8').trim());
        child.stdout.write(JSON.stringify({ id: req.id, text: '<|zh|> 测 试 语 音 听 写 。', elapsedMs: 120 }) + '\n');
      });
      return child;
    };

    const asr = new LocalAsr({ root: dir, dataDir: dir, spawn: fakeSpawn, idleMs: 60_000 });
    assert.equal(asr.status().available, true);
    assert.equal(asr.status().engine, 'sensevoice');

    await asr.warmup();
    assert.equal(asr.status().loaded, true);

    const r1 = await asr.transcribe({ wavBase64: Buffer.from('RIFFdemo').toString('base64') });
    assert.equal(r1.text, '测试语音听写。');
    assert.equal(r1.engine, 'sensevoice');
    assert.equal(spawned, 1);

    // Second call reuses warm worker
    const r2 = await asr.transcribe({ wavBase64: Buffer.from('RIFFdemo2').toString('base64') });
    assert.equal(r2.text, '测试语音听写。');
    assert.equal(spawned, 1);

    asr.close();
    assert.equal(killed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
