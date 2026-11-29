import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createRepoService } from '../lib/repo.mjs'

const exec = promisify(execFile)
const sandbox = path.resolve(process.env.REPO_TEST_TMP || (os.tmpdir()))
const git = async (cwd, ...args) => (await exec('git', args, { cwd, windowsHide: true })).stdout.trimEnd()

async function fixture(t) {
  await fs.mkdir(sandbox, { recursive: true })
  const temp = await fs.mkdtemp(path.join(sandbox, 'repo-test-'))
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(temp)), await fs.realpath(sandbox))
    assert.ok(path.basename(temp).startsWith('repo-test-'))
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = path.join(temp, 'repo'), dataDir = path.join(temp, 'data')
  const service = createRepoService({ dataDir })
  await fs.mkdir(root)
  await git(root, 'init', '-b', 'main')
  for (const [k, v] of Object.entries({ 'user.name': 'Repo Test', 'user.email': 'test@localhost',
    'core.autocrlf': 'false', 'core.hooksPath': path.join(temp, 'no-hooks'), 'commit.gpgSign': 'false' })) {
    await git(root, 'config', k, v)
  }
  const write = (p, value) => fs.writeFile(path.join(root, p), value)
  const read = p => fs.readFile(path.join(root, p), 'utf8')
  await write('a.txt', 'one\ntwo\n')
  await write('b.txt', 'keep\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-qm', 'fixture')
  const edit = async (id, name, callId, after) => {
    const token = await service.beforeEdit(id, name, { callId })
    if (after === null) await fs.unlink(path.join(root, name))
    else await write(name, after)
    return service.afterEdit(token, { callId, expectedAfter: after })
  }
  return { root, dataDir, temp, service, write, read, edit }
}

test('open, browse, mkdir, init, @file and @folder use the selected root', async t => {
  const { root, temp, service, write } = await fixture(t)
  assert.ok((await service.disks()).includes(path.parse(root).root))
  await service.mkdir(root, '资料')
  await service.mkdir(root, '空目录')
  await write('资料/说明.txt', '内容')
  await write('.gitignore', 'ignored/\n')
  await service.mkdir(root, 'ignored')
  await write('ignored/secret', 'secret')
  const file = path.join(root, '资料', '说明.txt')
  assert.deepEqual(await service.open(file), { root, file: '资料/说明.txt', isRepo: true })
  assert.equal((await service.open(path.dirname(file))).root, root)
  assert.deepEqual(await service.complete(root, '@资料'), [
    { type: 'directory', path: '资料' }, { type: 'file', path: '资料/说明.txt' },
  ])
  assert.deepEqual(await service.complete(root, '@空'), [{ type: 'directory', path: '空目录' }])
  assert.deepEqual(await service.complete(root, 'secret'), [])
  assert.ok(!(await service.browse(root)).some(e => e.name === '.git'))
  for (const bad of ['../escape', 'sub/../escape', '/absolute', '.git/bad', 'a.txt:stream', 'bad.']) {
    await assert.rejects(service.mkdir(root, bad))
  }
  await assert.rejects(service.mkdir(root, 'a.txt'))
  const plain = path.join(temp, 'plain')
  await fs.mkdir(plain)
  assert.equal((await service.open(plain)).isRepo, false)
  assert.equal((await service.init(plain)).isRepo, true)
  await assert.rejects(service.init(path.dirname(file)))
  const junction = path.join(root, 'alias')
  await fs.symlink(plain, junction, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(service.mkdir(root, 'alias/oops'))
  await assert.rejects(service.open(junction))
  assert.equal((await fs.readdir(plain)).includes('oops'), false)
})

test('staged, unstaged and untracked diffs and line counts, binary and detached HEAD', async t => {
  const { root, service, write } = await fixture(t)
  await write('a.txt', 'one\nstaged\n')
  await git(root, 'add', 'a.txt')
  await write('a.txt', 'one\nstaged\nwork\n')
  await write('new 中文.txt', 'new\nlast')
  await write('binary.bin', Buffer.from([0, 1, 10]))
  await fs.unlink(path.join(root, 'b.txt'))
  const status = await service.status(root)
  assert.equal(status.branch, 'main')
  assert.equal(status.added, 4)
  assert.equal(status.deleted, 2)
  const files = new Map(status.files.map(f => [f.path, f]))
  assert.deepEqual(files.get('a.txt').staged, { added: 1, deleted: 1, binary: false })
  assert.deepEqual(files.get('a.txt').worktree, { added: 1, deleted: 0, binary: false })
  assert.equal(files.get('binary.bin').binary, true)
  const all = await service.diff(root)
  assert.match(all.staged, /\+staged/)
  assert.match(all.worktree, /\+work/)
  assert.match(all.untracked, /\+last/)
  assert.doesNotMatch((await service.diff(root, 'b.txt')).patch, /staged|last/)
  assert.match(await service.suggestCommit(root, ['new 中文.txt']), /new 中文.txt/)
  await git(root, 'checkout', '--detach', '-q')
  assert.equal((await service.status(root)).branch, null)
})

test('selected commit preserves unrelated staging, handles new and deleted files, pushes to local bare remote', async t => {
  const { root, temp, service, write } = await fixture(t)
  await write('b.txt', 'staged separately\n')
  await git(root, 'add', 'b.txt')
  await write('b.txt', 'still unstaged\n')
  const name = '-new [1].txt'
  await write(name, 'new\n')
  await fs.unlink(path.join(root, 'a.txt'))
  const committed = await service.commit(root, { paths: ['a.txt', name], message: 'selected files' })
  assert.equal(committed.oid, await git(root, 'rev-parse', 'HEAD'))
  assert.equal(await git(root, 'show', 'HEAD:b.txt'), 'keep')
  assert.equal(await git(root, 'show', ':b.txt'), 'staged separately')
  assert.equal(await git(root, 'status', '--porcelain'), 'MM b.txt')
  await assert.rejects(service.commit(root, { paths: ['a-missing-file'], message: 'fail' }))
  assert.equal(await git(root, 'status', '--porcelain'), 'MM b.txt')
  await service.commit(root, { message: 'staged only' })
  assert.equal(await git(root, 'show', 'HEAD:b.txt'), 'staged separately')
  const remote = path.join(temp, 'remote.git')
  await git(temp, 'init', '--bare', remote)
  await git(root, 'remote', 'add', 'origin', remote)
  assert.equal((await service.push(root)).ref, 'refs/heads/main')
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/main'), await git(root, 'rev-parse', 'HEAD'))
  assert.equal((await service.push(root)).remote, 'origin')
})

test('restore only agent edits on a dirty file, leave the ten handwritten lines and the index intact', async t => {
  const { root, service, write, read, edit } = await fixture(t)
  await write('a.txt', 'user staged\n')
  await git(root, 'add', 'a.txt')
  const mine = Array.from({ length: 10 }, (_, i) => '手写 ' + (i + 1)).join('\r\n') + '\r\n'
  await write('a.txt', mine)
  const id = await service.beginTurn(root)
  await edit(id, 'a.txt', '1', mine + 'agent 1\r\n')
  await edit(id, 'a.txt', '2', mine + 'agent 1\r\nagent 2\r\n')
  await edit(id, 'b.txt', '2', 'agent keep\n')
  await service.keep(id, 'b.txt')
  assert.deepEqual((await service.changes(id)).map(e => e.state), ['verified', 'kept'])
  await service.revert(id, 'a.txt')
  assert.equal(await read('a.txt'), mine)
  assert.equal(await git(root, 'show', ':a.txt'), 'user staged')
  assert.equal(await read('b.txt'), 'agent keep\n')
  assert.ok(!(await fs.readdir(root)).some(n => n.startsWith('.agy-revert-')))
  assert.deepEqual((await service.changes(id)).map(e => e.state), ['reverted', 'kept'])
  await assert.rejects(service.revert(id, 'b.txt'))
})

test('revert creation/deletion and untracked pre-existing bytes without adding to the index', async t => {
  const { root, service, write, read, edit } = await fixture(t)
  await write('mine.tmp', 'personal')
  const id = await service.beginTurn(root)
  await edit(id, 'new.txt', 'create', 'agent')
  await edit(id, 'a.txt', 'delete', null)
  await edit(id, 'mine.tmp', 'replace', 'replaced')
  for (const p of ['new.txt', 'a.txt', 'mine.tmp']) await service.revert(id, p)
  await assert.rejects(read('new.txt'), { code: 'ENOENT' })
  assert.equal(await read('a.txt'), 'one\ntwo\n')
  assert.equal(await read('mine.tmp'), 'personal')
  assert.equal(await git(root, 'status', '--porcelain'), '?? mine.tmp')
})

test('mismatching evidence, overlapping calls, missing before events, and restart fail closed', async t => {
  const { root, service, dataDir, write, read, edit } = await fixture(t)
  const id = await service.beginTurn(root)
  const wrong = await service.beforeEdit(id, 'a.txt', { callId: '1' })
  await write('a.txt', 'hand edit')
  await assert.rejects(service.afterEdit(wrong, { callId: '1', expectedAfter: 'agent' }))
  await assert.rejects(service.revert(id, 'a.txt'))
  const overlap = await service.beforeEdit(id, 'b.txt', { callId: '2' })
  await assert.rejects(service.beforeEdit(id, 'b.txt', { callId: '3' }))
  await assert.rejects(service.afterEdit(overlap, { callId: '2', expectedAfter: 'keep\n' }))
  await service.unproven(id, 'outside.txt', '仅有事后通知')
  await assert.rejects(service.revert(id, 'outside.txt'))
  const turn2 = await service.beginTurn(root)
  await edit(turn2, 'b.txt', '1', 'agent b')
  const restarted = createRepoService({ dataDir })
  assert.equal((await restarted.changes(turn2))[0].canRevert, false)
  await assert.rejects(restarted.revert(turn2, 'b.txt'))
  assert.equal(await read('a.txt'), 'hand edit')
  assert.equal(await read('b.txt'), 'agent b')
})

test('manual save after preview, replacement with identical bytes, staging and HEAD movement all stop undo', async t => {
  const { root, service, write, read, edit } = await fixture(t)
  const id = await service.beginTurn(root)
  await edit(id, 'a.txt', '1', 'agent bytes')
  await edit(id, 'b.txt', '2', 'agent b')
  assert.ok((await service.changes(id)).every(e => e.canRevert))
  await write('a.txt', 'mine now')
  await write('replacement', 'agent b')
  await fs.rename(path.join(root, 'replacement'), path.join(root, 'b.txt'))
  await assert.rejects(service.revert(id, 'a.txt'))
  await assert.rejects(service.revert(id, 'b.txt'))
  assert.equal(await read('a.txt'), 'mine now')
  const id2 = await service.beginTurn(root)
  await edit(id2, 'b.txt', '3', 'new agent')
  await git(root, 'add', 'b.txt')
  await assert.rejects(service.revert(id2, 'b.txt'))
  const id3 = await service.beginTurn(root)
  await edit(id3, 'a.txt', '4', 'last agent')
  await git(root, 'commit', '-qm', 'index moved')
  await assert.rejects(service.revert(id3, 'a.txt'))
  assert.equal(await read('a.txt'), 'last agent')
})

test('concurrent save between markers is not erased by a later matching tool result', async t => {
  const { root, service, write, read } = await fixture(t)
  const id = await service.beginTurn(root)
  const token = await service.beforeEdit(id, 'a.txt', { callId: '1' })
  await write('a.txt', 'somebody saved while the tool was active')
  await new Promise(r => setTimeout(r, 80))
  await write('a.txt', 'declared agent output')
  await assert.rejects(service.afterEdit(token, { callId: '1', expectedAfter: 'declared agent output' }))
  await assert.rejects(service.revert(id, 'a.txt'))
  assert.equal(await read('a.txt'), 'declared agent output')
})

test('cross-volume restore performs every rename/link within one volume and cleans adjacent staging', async t => {
  const { root, temp, write, read } = await fixture(t)
  let dataDir = path.join(temp, 'data')
  if (process.env.REPO_TEST_SECOND_VOLUME) {
    const other = await fs.realpath(process.env.REPO_TEST_SECOND_VOLUME)
    dataDir = await fs.mkdtemp(path.join(other, 'repo-cross-test-'))
    t.after(async () => {
      assert.equal(path.dirname(await fs.realpath(dataDir)), other)
      await fs.rm(dataDir, { recursive: true, force: true })
    })
    assert.notEqual((await fs.stat(root)).dev, (await fs.stat(dataDir)).dev, 'requires genuinely different filesystems')
  }
  const volume = file => path.relative(root, file).split(path.sep)[0] === '..' ? 'data' : 'workspace'
  const fileOps = []
  for (const op of ['rename', 'link']) {
    const real = fs[op]
    t.mock.method(fs, op, async (source, dest, ...args) => {
      fileOps.push({ op, source, dest })
      if (volume(source) !== volume(dest)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
      return real(source, dest, ...args)
    })
  }
  const service = createRepoService({ dataDir })
  const id = await service.beginTurn(root)
  const token = await service.beforeEdit(id, 'a.txt', { callId: '1' })
  await write('a.txt', 'agent')
  await service.afterEdit(token, { callId: '1', expectedAfter: 'agent' })
  await service.revert(id, 'a.txt')
  assert.equal(await read('a.txt'), 'one\ntwo\n')
  assert.ok(fileOps.some(o => o.op === 'link' && path.dirname(path.dirname(o.source)) === root))
  assert.deepEqual((await fs.readdir(root)).sort(), ['.git', 'a.txt', 'b.txt'])
  assert.ok((await fs.readdir(path.join(dataDir, 'repo-turns', id))).some(p => p.endsWith('.before')))
})

test('manual edit in the final rename window is reattached, never replaced by the baseline', async t => {
  const { root, service, edit, read, write } = await fixture(t)
  const id = await service.beginTurn(root)
  await edit(id, 'a.txt', '1', 'agent')
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (old, next) => {
    if (old === path.join(root, 'a.txt')) await write('a.txt', 'last instant manual edit')
    return rename(old, next)
  })
  await assert.rejects(service.revert(id, 'a.txt'))
  assert.equal(await read('a.txt'), 'last instant manual edit')
  assert.equal((await service.changes(id))[0].canRevert, false)
  assert.ok(!(await fs.readdir(root)).some(n => n.startsWith('.agy-revert-')))
})

test('a concurrent save into the final destination wins, displaced bytes remain recoverable', async t => {
  const { root, service, edit, read } = await fixture(t)
  const id = await service.beginTurn(root)
  await edit(id, 'a.txt', '1', 'agent')
  const link = fs.link
  t.mock.method(fs, 'link', async (source, dest) => {
    if (path.basename(source) === 'restore') await fs.writeFile(dest, 'mine wins', { flag: 'wx' })
    return link(source, dest)
  })
  await assert.rejects(service.revert(id, 'a.txt'))
  assert.equal(await read('a.txt'), 'mine wins')
  const [entry] = await service.changes(id)
  assert.equal(entry.canRevert, false)
  assert.equal(await fs.readFile(entry.recovery, 'utf8'), 'agent')
})

test('baseline-only file, unavailable write results and hardlinked input have no undo', async t => {
  const { root, service, write, read } = await fixture(t)
  const id = await service.beginTurn(root)
  await write('a.txt', 'my pre-existing work')
  const known = await service.beforeEdit(id, 'a.txt', { callId: '1', expectedBefore: 'my pre-existing work' })
  const result = await service.afterEdit(known, { callId: '1', expectedAfter: 'my pre-existing work' })
  assert.equal(result.canRevert, false)
  await assert.rejects(service.revert(id, 'a.txt'))
  const unknown = await service.beforeEdit(id, 'b.txt', { callId: '2' })
  await write('b.txt', 'unknown author')
  await assert.rejects(service.afterEdit(unknown, { callId: '2' }))
  await assert.rejects(service.revert(id, 'b.txt'))
  await fs.link(path.join(root, 'a.txt'), path.join(root, 'alias.txt'))
  await assert.rejects(service.beforeEdit(id, 'alias.txt', { callId: '3' }))
  assert.equal(await read('a.txt'), 'my pre-existing work')
})

test('unsupported filesystem fails before moving the working file', async t => {
  const { root, service, edit, read } = await fixture(t)
  const id = await service.beginTurn(root)
  await edit(id, 'a.txt', '1', 'agent')
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }) })
  await assert.rejects(service.revert(id, 'a.txt'), /硬链接/)
  assert.equal(await read('a.txt'), 'agent')
  assert.ok(!(await fs.readdir(root)).some(n => n.startsWith('.agy-revert-')))
})
