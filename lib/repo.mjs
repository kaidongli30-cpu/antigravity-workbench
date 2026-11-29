import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, watch } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveTool } from './executables.mjs'

const exec = promisify(execFile)
const gitExe = resolveTool('git')
const windows = process.platform === 'win32'
const key = value => windows ? value.toLowerCase() : value
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const nul = value => value.split('\0').filter(Boolean)
const cleanLine = value => value.replace(/\r?\n$/, '')
const MAX_EDIT = 16 * 1024 * 1024

function fail(message, code = 'UNSAFE') {
  throw Object.assign(new Error(message), { code })
}

function safePart(part) {
  return part && part !== '.' && part !== '..' &&
    !/[\x00-\x1f<>:"|?*\\/]/u.test(part) && !/[. ]$/.test(part) &&
    !/^(\.git|git~\d+|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
}

function relativePath(input, allowEmpty = false) {
  if (allowEmpty && (input === '' || input === '.')) return ''
  if (typeof input !== 'string' || !input.length) fail('需要工作区内的相对路径。')
  const parts = input.replaceAll('\\', '/').split('/')
  if (!parts.every(safePart)) fail('路径含上级目录、绝对路径、Git 管理目录或无效名称。')
  return parts.join('/')
}

function absolute(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.includes('\0') ||
      /^[/\\]{2}[?.][/\\]/.test(input)) fail('需要普通绝对路径。')
  const tail = input.slice(path.parse(input).root.length)
  if (tail.split(windows ? /[\\/]/ : '/').filter(Boolean).some(p => !safePart(p))) {
    fail('路径包含不允许访问的名称。')
  }
  return path.resolve(input)
}

async function maybeStat(file, bigint = false) {
  try { return await fs.lstat(file, { bigint }) }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null }
}

async function git(root, args, options = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, { GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C', ...options.env })
  try {
    const task = exec(gitExe, ['-c', 'core.fsmonitor=false', ...args], {
      cwd: root, env, windowsHide: true, timeout: options.timeout ?? 60000,
      maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
    })
    task.child.stdin.on('error', () => {}) // Early child exits are reported by execFile.
    task.child.stdin.end(options.input)
    return (await task).stdout
  } catch (error) {
    if (options.accept?.includes(error.code)) return error.stdout
    throw Object.assign(new Error(error.stderr?.trim() || error.message), { code: 'GIT', exitCode: error.code })
  }
}

/** Open an absolute directory or file. File names returned by this module are root-relative with '/'. */
export async function open(input) {
  const wanted = absolute(input)
  const real = absolute(await fs.realpath(wanted))
  if (key(real) !== key(wanted)) fail('请选择真实目录或文件，不能通过目录链接或别名打开。')
  const stat = await fs.lstat(real)
  if (!stat.isDirectory() && !stat.isFile()) fail('请选择普通目录或文件。')
  const dir = stat.isDirectory() ? real : path.dirname(real)
  let root = dir
  let isRepo = true
  try { root = absolute(await fs.realpath(cleanLine(await git(dir, ['rev-parse', '--show-toplevel'])))) }
  catch (error) {
    if (error.code !== 'GIT' || !/not a git repository/i.test(error.message)) throw error
    isRepo = false
  }
  return { root, file: stat.isFile() ? relativePath(path.relative(root, real)) : null, isRepo }
}

async function rootDirectory(input) {
  const dir = absolute(input)
  if (key(absolute(await fs.realpath(dir))) !== key(dir) || !(await fs.lstat(dir)).isDirectory()) {
    fail('工作区必须是真实目录。')
  }
  return dir
}

async function gitRoot(input) {
  const result = await open(input)
  if (!result.isRepo || result.file || key(result.root) !== key(path.resolve(input))) fail('需要 Git 工作区根目录。')
  return result.root
}

// Check every component, including junctions, before using any caller-provided file name.
async function resolveEntry(root, relative, { missing = false, empty = false, nested = false } = {}) {
  const base = await rootDirectory(root)
  const name = relativePath(relative, empty)
  let file = base
  let stat = await fs.lstat(file)
  const parts = name ? name.split('/') : []
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part)
    stat = await maybeStat(file)
    if (!stat && missing && i === parts.length - 1) break
    if (!stat || stat.isSymbolicLink()) fail('路径缺失或经过文件链接。')
    if (key(await fs.realpath(file)) !== key(file)) fail('路径包含目录链接或别名。')
    if (i < parts.length - 1 && !stat.isDirectory()) fail('父路径必须是目录。')
    if (!nested && stat.isDirectory() && await maybeStat(path.join(file, '.git'))) fail('路径跨入了另一个仓库。')
  }
  return { name, file, stat }
}

export async function disks() {
  if (!windows) return ['/']
  const drives = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i) + ':\\')
  const present = await Promise.all(drives.map(async drive => {
    try { return (await fs.stat(drive)).isDirectory() ? drive : null }
    catch { return null }
  }))
  return present.filter(Boolean)
}

export async function browse(root, relative = '') {
  const { name, file, stat } = await resolveEntry(root, relative, { empty: true, nested: true })
  if (!stat.isDirectory()) fail('只能浏览目录。')
  const entries = (await fs.readdir(file, { withFileTypes: true })).filter(e => safePart(e.name))
    .map(e => ({ name: e.name, path: path.posix.join(name, e.name),
      type: e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other' }))
  return entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name))
}

export async function mkdir(root, relative) {
  const { file, name, stat } = await resolveEntry(root, relative, { missing: true, nested: true })
  if (stat) fail('同名文件或目录已存在。', 'EXISTS')
  await fs.mkdir(file)
  return { name: path.basename(file), path: name, type: 'directory' }
}

export async function init(root) {
  const dir = await rootDirectory(root)
  if (dir === path.parse(dir).root) fail('不能在磁盘根目录初始化 Git。')
  const current = await open(dir)
  if (current.isRepo) {
    if (key(current.root) !== key(dir)) fail('所选目录已经属于上级仓库。')
    return current
  }
  if (await maybeStat(path.join(dir, '.git'))) fail('目录已有 Git 管理文件。')
  await git(dir, ['init'])
  return open(dir)
}

export async function complete(root, prefix = '', limit = 50) {
  if (typeof prefix !== 'string' || !Number.isInteger(limit) || limit < 1 || limit > 500) fail('无效的补全参数。')
  const query = prefix.replace(/^@/, '').replaceAll('\\', '/').toLowerCase()
  const dir = await rootDirectory(root)
  const scope = await open(dir)
  const matches = [], queue = ['']
  for (let i = 0; i < queue.length && matches.length < limit; i++) {
    const entries = (await browse(dir, queue[i])).filter(e => e.type === 'file' || e.type === 'directory')
    const ignored = new Set()
    if (scope.isRepo && entries.length) {
      const input = entries.map(e => e.path).join('\0') + '\0'
      for (const name of nul(await git(dir, ['check-ignore', '-z', '--stdin'], {
        input, accept: [1], env: { GIT_LITERAL_PATHSPECS: '0' },
      }))) ignored.add(name)
    }
    for (const entry of entries) {
      if (ignored.has(entry.path) || entry.name === 'node_modules') continue
      if (entry.type === 'directory') {
        if (await maybeStat(path.join(dir, entry.path, '.git'))) continue
        queue.push(entry.path)
      }
      if ((entry.path + (entry.type === 'directory' ? '/' : '')).toLowerCase().includes(query)) {
        matches.push({ path: entry.path, type: entry.type })
        if (matches.length === limit) break
      }
    }
  }
  return matches
}

function numstats(raw) {
  const rows = new Map()
  for (const item of nul(raw)) {
    const [, add, del, name] = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(item) ?? []
    if (!name) fail('无法解析 Git 行数统计。')
    rows.set(name, { added: Number(add) || 0, deleted: Number(del) || 0, binary: add === '-' })
  }
  return rows
}

const diffFlags = ['--no-color', '--no-renames', '--no-ext-diff', '--no-textconv']
const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']
const zero = () => ({ added: 0, deleted: 0, binary: false })
const gitDiff = (root, args) => git(root, ['diff', ...diffFlags, ...args])

async function newDiff(root, name, stats) {
  // Git's no-index mode understands /dev/null on Windows and uses its own binary/attribute rules.
  const parent = path.posix.dirname(name)
  await resolveEntry(root, parent, { empty: true })
  const st = await fs.lstat(path.join(root, name))
  if (!st.isFile() && !st.isSymbolicLink()) fail('只读取普通文件或 Git 链接差异。')
  const args = ['diff', '--no-index', ...diffFlags, ...(stats ? ['--numstat', '-z'] : []), '--', '/dev/null', name]
  return git(root, args, { accept: [1] })
}

export async function status(root) {
  const dir = await gitRoot(root)
  const [raw, stagedRaw, unstagedRaw, branch] = await Promise.all([
    git(dir, statusArgs), gitDiff(dir, ['--cached', '--numstat', '-z']), gitDiff(dir, ['--numstat', '-z']),
    git(dir, ['symbolic-ref', '-q', '--short', 'HEAD'], { accept: [1] }),
  ])
  const stagedStats = numstats(stagedRaw), workStats = numstats(unstagedRaw)
  const files = []
  let added = 0, deleted = 0
  for (const item of nul(raw)) {
    const name = item.slice(3), xy = item.slice(0, 2), untracked = xy === '??'
    let worktree = workStats.get(name) ?? zero()
    if (untracked && !name.endsWith('/')) {
      const [add, del] = (await newDiff(dir, name, true)).split('\t', 2)
      worktree = { added: Number(add) || 0, deleted: Number(del) || 0, binary: add === '-' }
    }
    const staged = stagedStats.get(name) ?? zero()
    const row = { path: name, xy, untracked, staged, worktree,
      added: staged.added + worktree.added, deleted: staged.deleted + worktree.deleted,
      binary: staged.binary || worktree.binary }
    files.push(row)
    added += row.added
    deleted += row.deleted
  }
  return { branch: cleanLine(branch) || null, files, added, deleted }
}

export async function diff(root, relative) {
  const dir = await gitRoot(root)
  const name = relative == null ? null : relativePath(relative)
  const args = name === null ? [] : ['--', name]
  const [staged, worktree, raw] = await Promise.all([
    gitDiff(dir, ['--cached', ...args]), gitDiff(dir, args), git(dir, [...statusArgs, ...args]),
  ])
  const patches = []
  for (const row of nul(raw)) {
    if (row.startsWith('?? ') && !row.endsWith('/')) patches.push(await newDiff(dir, row.slice(3), false))
  }
  const untracked = patches.join('')
  return { staged, worktree, untracked, patch: staged + worktree + untracked }
}

/** Local deterministic suggestion, including only the selected files when paths are supplied. */
export async function suggestCommit(root, paths) {
  const selection = paths == null ? null : new Set(paths.map(p => key(relativePath(p))))
  const files = (await status(root)).files.filter(f => !selection || selection.has(key(f.path)))
  if (!files.length) return ''
  const names = files.slice(0, 3).map(f => f.path).join('、')
  const verb = files.every(f => ['??', 'A ', 'AM'].includes(f.xy)) ? '新增' :
    files.every(f => f.xy.trim() === 'D') ? '删除' : '更新'
  return verb + ' ' + names + (files.length > 3 ? ' 等 ' + files.length + ' 个文件' : '')
}

/** Without paths commit the index. With paths commit exactly those files' current working copies. */
export async function commit(root, { message, paths } = {}) {
  const dir = await gitRoot(root)
  if (typeof message !== 'string' || !message.trim() || message.includes('\0')) fail('提交说明不能为空。')
  if (paths === undefined) await git(dir, ['commit', '-m', message])
  else {
    if (!Array.isArray(paths) || !paths.length) fail('请选择要提交的文件。')
    const names = [...new Set(paths.map(p => relativePath(p)))]
    for (const name of names) {
      const { stat } = await resolveEntry(dir, name, { missing: true })
      if (stat && !stat.isFile()) fail('只能逐文件提交。')
    }
    // Prepare a private index under the real index lock. Failed commits never leave half-staged files.
    const index = cleanLine(await git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']))
    const lock = index + '.lock', scratch = index + '.workbench-' + randomUUID()
    const owner = await fs.open(lock, 'wx', 0o600)
    let published = false, committed = false
    try {
      if (await maybeStat(index)) await fs.copyFile(index, scratch)
      const options = { env: { GIT_INDEX_FILE: scratch } }
      await git(dir, ['add', '-A', '--', ...names], options)
      await git(dir, ['commit', '--only', '-m', message, '--', ...names], options)
      committed = true
      await owner.close()
      await fs.rename(scratch, index)
      published = true
    } catch (error) {
      if (committed) fail('提交已生成，索引发布失败。保留索引锁与恢复副本 ' + scratch, 'INDEX_RECOVERY')
      throw error
    } finally {
      await owner.close()
      if (!committed || published) {
        await fs.rm(scratch, { force: true })
        await fs.unlink(lock)
      }
    }
  }
  return { oid: cleanLine(await git(dir, ['rev-parse', 'HEAD'])) }
}

export async function push(root) {
  const dir = await gitRoot(root)
  const branch = cleanLine(await git(dir, ['symbolic-ref', '--short', 'HEAD']))
  const upstream = cleanLine(await git(dir, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads/' + branch]))
  const [configured, dest] = upstream.split('\0')
  const remotes = cleanLine(await git(dir, ['remote'])).split(/\r?\n/).filter(Boolean)
  const remote = configured || (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '')
  if (!remote || !remotes.includes(remote)) fail('需要一个明确的 Git 远端。')
  const ref = dest || 'refs/heads/' + branch
  if (!ref.startsWith('refs/heads/')) fail('上游目标不是分支。')
  const output = await git(dir, ['push', '--porcelain', ...(!configured ? ['--set-upstream'] : []), '--', remote,
    'refs/heads/' + branch + ':' + ref], { timeout: 120000 })
  return { remote, ref, output }
}

const identity = stat => [stat.dev, stat.ino].join(':')
const stamp = stat => [identity(stat), stat.size, stat.mode, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':')
const same = (a, b) => a.parent === b.parent && a.stamp === b.stamp && a.hash === b.hash

async function snapshot(root, name) {
  const { file, stat } = await resolveEntry(root, name, { missing: true })
  const parent = identity(await fs.stat(path.dirname(file), { bigint: true }))
  if (!stat) return { mark: { parent, stamp: null, hash: null }, bytes: null }
  return readRegular(file, parent)
}

async function readRegular(file, parent) {
  const initial = await fs.lstat(file, { bigint: true })
  if (!initial.isFile() || initial.nlink !== 1n || !initial.ino || initial.size > BigInt(MAX_EDIT)) {
    fail('仅支持有唯一文件身份、无硬链接且不超过 16 MiB 的普通文件。')
  }
  const handle = await fs.open(file, 'r')
  try {
    if (stamp(initial) !== stamp(await handle.stat({ bigint: true }))) fail('文件打开时已变化。')
    const bytes = await handle.readFile()
    const final = await fs.lstat(file, { bigint: true })
    if (stamp(initial) !== stamp(final) || stamp(initial) !== stamp(await handle.stat({ bigint: true }))) {
      fail('读取期间文件发生变化。')
    }
    return { bytes, mark: { parent, stamp: stamp(final), hash: hash(bytes), id: identity(final),
      mtime: String(final.mtimeNs), mode: Number(final.mode) } }
  } finally { await handle.close() }
}

async function head(root) {
  const [ref, oid] = await Promise.all([
    git(root, ['symbolic-ref', '-q', 'HEAD'], { accept: [1] }),
    git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { accept: [1] }),
  ])
  return ref + '\0' + oid
}

function expectedHash(value) {
  if (value === null) return null
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) fail('工具未提供可独立核对的完整写入内容。')
  return hash(value)
}

// Record intermediate file identities while a trusted tool owns a marker. A later expected
// result does not erase evidence of another save in the interval. The ACP adapter also
// checks the tool's actual old/new text where available; notifications alone prove no author.
function observeEdits(file) {
  const seen = []
  let uncertain = false
  const watcher = watch(path.dirname(file), { persistent: false }, (_event, changed) => {
    if (!changed) { uncertain = true; return }
    if (key(changed) !== key(path.basename(file))) return
    try {
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      let digest = null, id = null
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_EDIT)) { uncertain = true; return }
        const fd = openSync(file, 'r')
        try {
          if (identity(stat) !== identity(fstatSync(fd, { bigint: true }))) { uncertain = true; return }
          digest = hash(readFileSync(fd))
          id = identity(stat)
        } finally { closeSync(fd) }
      }
      const previous = seen.at(-1)
      if (!previous || previous.hash !== digest || previous.id !== id) seen.push({ hash: digest, id })
      if (seen.length > 16) { uncertain = true; watcher.close() }
    } catch { uncertain = true }
  })
  watcher.on('error', () => { uncertain = true })
  return { close: () => watcher.close(), check(before, after) {
    // writeFile may publish a transient empty inode between opening with O_TRUNC and writing bytes.
    // Accept only the forward sequence: old version, optional truncation of that inode, declared result.
    let phase = 0
    for (const s of seen) {
      if (s.hash === after.hash && s.id === (after.id ?? null)) phase = 2
      else if (phase === 0 && s.hash === before.hash && s.id === (before.id ?? null)) continue
      else if (phase < 2 && s.hash === hash('') && (s.id === before.id || s.id === after.id)) phase = 1
      else uncertain = true
    }
    if (uncertain || (before.hash !== after.hash && phase !== 2)) fail('未能完整核对工具调用期间的文件变化。')
  } }
}

function view(entry, restarted = false) {
  const stale = restarted && !['kept', 'reverted', 'blocked'].includes(entry.state)
  return { path: entry.path, state: stale ? 'blocked' : entry.state,
    canRevert: !stale && entry.state === 'verified',
    reason: stale ? '工作台已重启，无法续用上次运行的编辑证据。' : entry.reason || '',
    ...(entry.recovery ? { recovery: entry.recovery } : {}) }
}

async function requireHardlinks(folder) {
  // An unsupported volume must fail before we displace the only working copy.
  const source = path.join(folder, 'probe'), dest = path.join(folder, 'probe-link')
  await fs.writeFile(source, '', { flag: 'wx', mode: 0o600 })
  try {
    await fs.link(source, dest)
    await fs.unlink(dest)
  } catch (error) {
    fail('目标目录无法创建独占硬链接，已停止回退：' + error.message)
  } finally { await fs.unlink(source) }
}

/** Construct once per workbench process. Call proof APIs only from a trusted, ordered ACP adapter.
 * expectedAfter must come from the successful tool operation itself, never from rereading the file.
 * Changes from an unknown tool, a patch with unknown base, or an unordered event use unproven().
 * Journals and before-images live under dataDir/repo-turns. On a conflicting final save,
 * changes() identifies the displaced version's recovery path next to the target.
 */
export function createRepoService({ dataDir } = {}) {
  const storage = path.join(absolute(dataDir), 'repo-turns')
  const live = new Map(), tokens = new Map()
  let tail = Promise.resolve()
  function serial(fn) {
    return (...args) => {
      const job = tail.then(() => fn(...args))
      tail = job.catch(() => {})
      return job
    }
  }
  function turnDir(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) fail('无效的轮次标识。')
    return path.join(storage, id)
  }
  function active(id) {
    const turn = live.get(id)
    if (!turn) fail('轮次已结束或工作台已重启。')
    return turn
  }
  async function persist(turn) {
    const file = path.join(turnDir(turn.id), 'turn.json')
    const temporary = file + '.' + randomUUID()
    await fs.writeFile(temporary, JSON.stringify({ id: turn.id, root: turn.root, head: turn.head,
      files: [...turn.entries.values()].map(entry => ({ ...view(entry), backup: entry.backup,
        before: entry.before, after: entry.after, index: entry.index })) }), { flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, file)
  }
  function entryFor(turn, name) {
    const k = key(name)
    if (!turn.entries.has(k)) turn.entries.set(k, { path: name, state: 'new' })
    return turn.entries.get(k)
  }
  async function block(turn, entry, error) {
    entry.state = 'blocked'
    entry.reason = error instanceof Error ? error.message : String(error)
    await persist(turn)
  }
  async function indexRow(turn, name) {
    if (turn.head === null) return null
    return git(turn.root, ['ls-files', '-v', '--stage', '-z', '--', name])
  }
  async function baseCheck(turn, entry) {
    const scope = await open(turn.root)
    if (scope.isRepo !== (turn.head !== null) || key(scope.root) !== key(turn.root) ||
        (scope.isRepo && await head(turn.root) !== turn.head)) fail('仓库、分支或 HEAD 已变化。')
    if (await indexRow(turn, entry.path) !== entry.index) fail('这个文件的暂存区已变化。')
    if (identity(await fs.stat(turn.root, { bigint: true })) !== turn.rootId) fail('工作区根目录身份已变化。')
  }
  function claimFile(turn, entry) {
    return path.join(storage, 'claims', hash(key(path.join(turn.root, entry.path))))
  }
  async function claim(turn, entry) {
    const name = claimFile(turn, entry)
    try { await fs.writeFile(name, turn.id, { flag: 'wx', mode: 0o600 }) }
    catch (error) {
      if (error.code === 'EEXIST') fail('此文件已有尚未核清的写入或回退。')
      throw error
    }
  }
  async function release(turn, entry) {
    const file = claimFile(turn, entry)
    if (await fs.readFile(file, 'utf8') !== turn.id) fail('逐文件操作凭据已变化。')
    await fs.unlink(file)
  }
  async function beginTurn(root) {
    const dir = await rootDirectory(root), info = await open(dir)
    if (info.isRepo && key(info.root) !== key(dir)) fail('请传入 open() 返回的仓库根目录。')
    await fs.mkdir(path.join(storage, 'claims'), { recursive: true, mode: 0o700 })
    await rootDirectory(storage)
    const revision = info.isRepo ? await head(dir) : null
    const id = randomUUID()
    const turn = { id, root: dir, rootId: identity(await fs.stat(dir, { bigint: true })), head: revision,
      entries: new Map(), calls: new Set() }
    await fs.mkdir(turnDir(id), { mode: 0o700 })
    await persist(turn)
    live.set(id, turn)
    return id
  }
  async function beforeEdit(id, relative, { callId, expectedBefore } = {}) {
    const turn = active(id), name = relativePath(relative), entry = entryFor(turn, name)
    let owned = false, observer
    try {
      const callKey = JSON.stringify([callId, key(name)])
      if (typeof callId !== 'string' || !callId.trim() || turn.calls.has(callKey)) fail('缺少唯一的逐文件工具调用 ID。')
      turn.calls.add(callKey)
      if (!['new', 'verified', 'unchanged'].includes(entry.state)) fail(entry.reason || '该文件有重叠操作或已完成审核。')
      const target = key(path.join(turn.root, name)), data = key(path.dirname(storage))
      if (target === data || target.startsWith(data + path.sep)) fail('工作台数据目录不能作为本轮编辑目标。')
      await claim(turn, entry)
      owned = true
      if (entry.state === 'new') {
        entry.index = await indexRow(turn, name)
        if (entry.index && !/^H 100(?:644|755) [0-9a-f]+ 0\t[^\0]+\0$/.test(entry.index)) {
          fail('索引含冲突、特殊文件或跳过检查的标记。')
        }
        if (turn.head !== null && await git(turn.root, ['check-ignore', '--', name], { accept: [1], env: { GIT_LITERAL_PATHSPECS: '0' } })) {
          fail('该文件受 Git 忽略规则保护。')
        }
      }
      await baseCheck(turn, entry)
      const { bytes, mark } = await snapshot(turn.root, name)
      if (expectedBefore !== undefined && expectedHash(expectedBefore) !== mark.hash) fail('工具声明的旧内容与磁盘不一致。')
      if (entry.state !== 'new' && !same(mark, entry.after)) fail('上次受信任写入后文件已变化。')
      if (entry.state === 'new') {
        entry.before = mark
        if (bytes !== null) {
          entry.backup = path.join(turnDir(id), randomUUID() + '.before')
          await fs.writeFile(entry.backup, bytes, { flag: 'wx', mode: 0o600 })
        }
      }
      entry.previous = mark
      entry.state = 'pending'
      observer = observeEdits(path.join(turn.root, name))
      const token = randomUUID()
      await persist(turn)
      if (!same((await snapshot(turn.root, name)).mark, mark)) fail('工具开始前文件又发生了变化。')
      tokens.set(token, { turn, entry, callId, observer })
      return token
    } catch (error) {
      observer?.close()
      await block(turn, entry, error)
      if (owned) await release(turn, entry)
      throw error
    }
  }
  async function afterEdit(token, evidence = {}) {
    const pending = tokens.get(token)
    if (!pending) fail('写入前令牌无效或已用过。')
    tokens.delete(token)
    const { turn, entry, callId, observer } = pending
    try {
      if (entry.state !== 'pending' || evidence.callId !== callId || evidence.success === false) fail('缺少匹配的成功工具调用。')
      const expected = expectedHash(evidence.expectedAfter)
      if (evidence.expectedBefore !== undefined && expectedHash(evidence.expectedBefore) !== entry.previous.hash) {
        fail('工具实际使用的旧内容与写入前快照不一致。')
      }
      await baseCheck(turn, entry)
      const { mark } = await snapshot(turn.root, entry.path)
      observer.check(entry.previous, mark)
      if (mark.hash !== expected || mark.parent !== entry.previous.parent) fail('写入结果与可信工具声明或父目录身份不符。')
      if (mark.hash !== null && entry.previous.hash !== null && mark.mode !== entry.previous.mode) fail('文件权限同时发生了变化。')
      entry.after = mark
      entry.state = entry.before.hash === mark.hash ? 'unchanged' : 'verified'
      await persist(turn)
      return view(entry)
    } catch (error) { await block(turn, entry, error); throw error }
    finally { observer.close(); await release(turn, entry) }
  }
  async function unproven(id, relative, reason = '缺少可信的逐文件写入证据。') {
    const turn = active(id), entry = entryFor(turn, relativePath(relative))
    await block(turn, entry, reason)
    for (const [token, pending] of tokens) {
      if (pending.turn === turn && pending.entry === entry) {
        pending.observer.close()
        tokens.delete(token)
        await release(turn, entry)
      }
    }
    return view(entry)
  }
  async function verify(turn, entry) {
    if (entry.state !== 'verified') fail(entry.reason || '该文件尚无完整的逐文件证据。')
    await baseCheck(turn, entry)
    if (!same((await snapshot(turn.root, entry.path)).mark, entry.after)) fail('可信写入后文件已被改动，已停止回退。')
  }
  async function changes(id) {
    const turn = live.get(id)
    if (!turn) {
      const saved = JSON.parse(await fs.readFile(path.join(turnDir(id), 'turn.json'), 'utf8'))
      return saved.files.map(entry => view(entry, true))
    }
    for (const entry of turn.entries.values()) {
      if (entry.state !== 'verified') continue
      try { await verify(turn, entry) }
      catch (error) { await block(turn, entry, error) }
    }
    return [...turn.entries.values()].map(entry => view(entry))
  }
  async function keep(id, relative) {
    const turn = active(id), entry = turn.entries.get(key(relativePath(relative)))
    if (!entry || !['verified', 'blocked'].includes(entry.state)) fail('该文件无法执行保留。')
    if (entry.state === 'verified') await verify(turn, entry)
    entry.state = 'kept'
    await persist(turn)
    return view(entry)
  }
  async function revert(id, relative) {
    const turn = active(id), entry = turn.entries.get(key(relativePath(relative)))
    if (!entry || entry.state !== 'verified') fail(entry?.reason || '缺少本轮可回退的逐文件证据。')
    const target = path.join(turn.root, entry.path)
    await claim(turn, entry)
    let folder, staged, parked = false, preserveRecovery = false
    try {
      await verify(turn, entry)
      // Always stage next to the target. The data directory may live on an entirely different volume.
      folder = await fs.mkdtemp(path.join(path.dirname(target), '.agy-revert-'))
      await requireHardlinks(folder)
      if (entry.before.hash !== null) {
        const bytes = await fs.readFile(entry.backup)
        if (hash(bytes) !== entry.before.hash) fail('保存的旧内容校验失败。')
        staged = path.join(folder, 'restore')
        await fs.writeFile(staged, bytes, { flag: 'wx', mode: 0o600 })
        await fs.chmod(staged, entry.before.mode & 0o777)
      }
      entry.state = 'reverting'
      if (entry.after.hash !== null) entry.recovery = path.join(folder, 'displaced')
      await persist(turn)
      if (!same((await snapshot(turn.root, entry.path)).mark, entry.after)) fail('文件在回退前已变化。')
      if (entry.after.hash !== null) {
        // Move the current inode aside; validate what actually moved. Never rename over a user file.
        await fs.rename(target, entry.recovery)
        parked = true
        const { mark } = await readRegular(entry.recovery, '')
        if (mark.id !== entry.after.id || mark.hash !== entry.after.hash || mark.mtime !== entry.after.mtime ||
            mark.mode !== entry.after.mode) fail('移动时文件发生变化，停止回退。')
      }
      await baseCheck(turn, entry)
      const vacant = (await snapshot(turn.root, entry.path)).mark
      if (vacant.parent !== entry.after.parent || vacant.hash !== null) fail('回退期间目标路径已变化。')
      // link() installs complete bytes only into a vacant name; racing editor saves always win.
      if (staged) await fs.link(staged, target)
      if (staged) {
        const installed = await fs.lstat(target, { bigint: true })
        const prepared = await fs.lstat(staged, { bigint: true })
        if (!installed.isFile() || identity(installed) !== identity(prepared) ||
            hash(await fs.readFile(staged)) !== entry.before.hash) fail('安装旧内容时发生了并发保存。')
      } else if (await maybeStat(target)) fail('回退期间该路径又被创建了。')
      if (parked) {
        const { mark } = await readRegular(entry.recovery, '')
        if (mark.id !== entry.after.id || mark.hash !== entry.after.hash || mark.mtime !== entry.after.mtime ||
            mark.mode !== entry.after.mode) fail('回退期间旧文件仍有写入，已保留恢复副本。')
        await fs.unlink(entry.recovery)
      }
      entry.state = 'reverted'
      parked = false
      delete entry.recovery
      await persist(turn)
      return view(entry)
    } catch (error) {
      if (parked) {
        preserveRecovery = true
        try {
          const vacant = (await snapshot(turn.root, entry.path)).mark
          if (vacant.parent === entry.after.parent && vacant.hash === null) {
            await fs.link(entry.recovery, target)
            await fs.unlink(entry.recovery)
            preserveRecovery = false
            delete entry.recovery
          }
        } catch { /* A concurrent owner has priority. The displaced object remains in dataDir. */ }
      } else if (entry.state !== 'reverted') delete entry.recovery
      const problem = preserveRecovery
        ? new Error(error.message + '。已保留同时写入的版本：' + entry.recovery, { cause: error })
        : error
      await block(turn, entry, problem)
      throw problem
    } finally {
      try {
        if (staged) await fs.rm(staged, { force: true })
        if (folder && !preserveRecovery) await fs.rmdir(folder)
      } finally { await release(turn, entry) }
    }
  }
  return { disks, browse, mkdir, init, open, complete, status, diff, commit, push, suggestCommit,
    beginTurn: serial(beginTurn), beforeEdit: serial(beforeEdit), afterEdit: serial(afterEdit),
    changes: serial(changes), keep: serial(keep), revert: serial(revert), unproven: serial(unproven) }
}
