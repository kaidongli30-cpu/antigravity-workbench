import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Store } from '../lib/store.mjs';
import { Chats } from '../lib/chat.mjs';
import { ThreadLibrary } from '../lib/thread-library.mjs';
import { Checkpoints } from '../lib/checkpoints.mjs';
import { runShellCommand } from '../lib/shell-cmd.mjs';
import { sampleModels } from '../fixtures/models.mjs';

const exec = promisify(execFile);

test('checkpoints capture dirty/clean Git state and cleanly rewind conversation + files', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'cp-'));
  const repoDir = path.join(dir, 'repo');
  await mkdir(repoDir, { recursive: true });

  await exec('git', ['init'], { cwd: repoDir });
  await exec('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await exec('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await writeFile(path.join(repoDir, 'clean.txt'), 'original clean\n');
  await writeFile(path.join(repoDir, 'dirty.txt'), 'committed\n');
  await exec('git', ['add', '.'], { cwd: repoDir });
  await exec('git', ['commit', '-m', 'init'], { cwd: repoDir });
  // Make dirty.txt already modified BEFORE the turn!
  await writeFile(path.join(repoDir, 'dirty.txt'), 'hand-edited before turn\n');

  const store = new Store(path.join(dir, 'data'));
  const chats = new Chats(store, () => {}, {}, undefined, sampleModels);
  new ThreadLibrary(store, chats, () => {});
  const cp = new Checkpoints(store, path.join(dir, 'data'));
  t.after(async () => { chats.close(); store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  const repoId = store.addRepo(repoDir);
  const tid = store.newThread(repoId);
  chats.message(tid, 'user', 'turn 1');
  chats.message(tid, 'text', 'reply 1');
  const u2 = chats.message(tid, 'user', 'turn 2 edit files');
  await cp.capture(tid, u2.id, repoDir);
  chats.message(tid, 'text', 'reply 2');

  // Simulate agent edits during turn 2
  await writeFile(path.join(repoDir, 'clean.txt'), 'mutated clean\n');
  await writeFile(path.join(repoDir, 'dirty.txt'), 'mutated dirty\n');
  await writeFile(path.join(repoDir, 'created.txt'), 'new file\n');

  const preview = await cp.preview(tid, u2.id);
  assert.equal(preview.dropCount, 2);
  assert.equal(preview.canRestoreFiles, true);
  assert.deepEqual(preview.changedFiles.map(f => f.path).sort(), ['clean.txt', 'created.txt', 'dirty.txt']);

  const res = await cp.rewind(tid, u2.id, { restoreFiles: true, chats });
  assert.equal(res.promptText, 'turn 2 edit files');
  assert.equal(res.droppedMessages, 2);
  assert.equal(res.restoredFiles, 3);
  assert.equal(store.messages(tid).length, 2);
  assert.equal(await readFile(path.join(repoDir, 'clean.txt'), 'utf8'), 'original clean\n');
  assert.equal(await readFile(path.join(repoDir, 'dirty.txt'), 'utf8'), 'hand-edited before turn\n');
  assert.equal(await stat(path.join(repoDir, 'created.txt')).catch(() => null), null);
});

test('inline !shell command executes in workspace and captures stdout, stderr and exit code', async t => {
  const parent = process.platform === 'win32' ? 'G:/tmp/workbench-tests' : os.tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'shell-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const ok = await runShellCommand('Write-Output "HELLO_SHELL_OK"', dir);
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /HELLO_SHELL_OK/);
  assert.equal(ok.type, 'shell');

  const fail = await runShellCommand('exit 3', dir);
  assert.equal(fail.exitCode, 3);
});
