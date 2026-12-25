/**
 * Git execution and output parsing for the review panel.
 *
 * Everything here is pure apart from `runGit`: no cordis context, no HTTP, so
 * the parsers can be exercised against a throwaway repository. Paths are always
 * repository-relative and slash-separated; refs are validated before they reach
 * a command line.
 */

import { spawn } from 'node:child_process'
import { readdir, realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

/** Milliseconds one git command may run before it is killed. */
const COMMAND_TIMEOUT_MS = 30000

/** Bytes of stdout retained per command; a larger result is abandoned. */
const COMMAND_MAX_BYTES = 4 * 1024 * 1024

/** Context lines around each change, the unified-diff default. */
const CONTEXT_LINES = 3

/** A failure with a stable code the client can branch on. */
export class GitError extends Error {
  /**
   * @param {string} code - stable machine-readable code.
   * @param {string} message - message shown to the user.
   * @param {object} [detail] - extra payload for the client.
   */
  constructor(code, message, detail) {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.detail = detail
  }
}

/** Environment for every git invocation: no prompts, no optional index locks. */
function gitEnvironment() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
}

/**
 * Run one git command in `cwd`.
 * @param {string} cwd - absolute directory the command runs in.
 * @param {string[]} args - arguments, never a shell string.
 * @param {{timeoutMs?: number, maxBytes?: number}} [settings] - bounds.
 * @returns {Promise<{stdout: string, stderr: string, code: number}>} raw result; exit 1 is data for some commands.
 * @throws {GitError} when git cannot start, runs out of time, or overruns the byte cap.
 */
export function runGit(cwd, args, settings = {}) {
  const timeoutMs = settings.timeoutMs ?? COMMAND_TIMEOUT_MS
  const maxBytes = settings.maxBytes ?? COMMAND_MAX_BYTES
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', '--no-pager', ...args], {
      cwd,
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const out = []
    const err = []
    let outBytes = 0
    let settled = false
    // One settle path so a timeout, an overrun, and an exit cannot both answer.
    const finish = (action, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      action(value)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(reject, new GitError('timeout', `git ${args[0]} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length
      if (outBytes > maxBytes) {
        child.kill('SIGKILL')
        finish(reject, new GitError('output-too-large', `git ${args[0]} produced more than ${maxBytes} bytes`))
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (err.length < 64) err.push(chunk)
    })
    child.on('error', (error) => {
      finish(reject, new GitError('git-missing', `git could not start: ${error.message}`))
    })
    child.on('close', (code) => {
      finish(resolve, {
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        code: code ?? 1,
      })
    })
  })
}

/**
 * Run one git command and fail on a non-zero exit.
 * @param {string} cwd - absolute directory the command runs in.
 * @param {string[]} args - arguments.
 * @param {{timeoutMs?: number, maxBytes?: number}} [settings] - bounds.
 * @returns {Promise<string>} trimmed stdout.
 * @throws {GitError} with git's own stderr when the command fails.
 */
export async function git(cwd, args, settings) {
  const result = await runGit(cwd, args, settings)
  if (result.code !== 0) {
    const message = result.stderr.trim() || `git ${args[0]} failed with code ${result.code}`
    throw new GitError('git-failed', message)
  }
  return result.stdout
}

/** A branch or commit reference: no whitespace, no revsyntax, no leading dash. */
const REF_PATTERN = /^[\w][\w./-]*$/

/**
 * Reject a reference that could smuggle a flag or a revision expression.
 * @param {string} ref - candidate reference.
 * @returns {string} the reference unchanged.
 * @throws {GitError} when the reference is not a plain branch, tag, or sha.
 */
export function assertRef(ref) {
  if (typeof ref !== 'string' || ref === '' || ref.length > 255 || !REF_PATTERN.test(ref) || ref.includes('..')) {
    throw new GitError('bad-ref', `not a usable reference: ${String(ref)}`)
  }
  return ref
}

/**
 * Reject a path that is absolute, escapes the repository, or looks like a flag.
 * @param {string} path - repository-relative path.
 * @returns {string} the path unchanged.
 * @throws {GitError} when the path is not safely relative.
 */
export function assertRelPath(path) {
  const segments = typeof path === 'string' ? path.split('/') : []
  const bad = typeof path !== 'string'
    || path === ''
    || path.startsWith('/')
    || path.startsWith('-')
    || path.includes('\0')
    || segments.includes('..')
  if (bad) throw new GitError('bad-path', `not a repository-relative path: ${String(path)}`)
  return path
}

/**
 * Resolve the repository root that contains a directory.
 * @param {string} cwd - absolute directory.
 * @param {object} [settings] - command bounds.
 * @returns {Promise<string | undefined>} absolute root, or undefined outside a repository.
 */
export async function repoRootOf(cwd, settings) {
  const result = await runGit(cwd, ['rev-parse', '--show-toplevel'], settings)
  if (result.code !== 0) return undefined
  const root = result.stdout.trim()
  return root === '' ? undefined : root
}

/** Directory names never descended into while looking for repositories. */
const SCAN_SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', '.cache'])

/** Directory reads one scan may spend before it stops. */
const SCAN_MAX_DIRS = 4000

/**
 * Resolve an absolute path, following symlinks.
 * @param {string} path - absolute path.
 * @returns {Promise<string>} the real path.
 */
export async function realPathOf(path) {
  return realpath(resolve(path))
}

/**
 * Whether a path is the parent itself or sits inside it.
 * @param {string} parent - absolute parent path.
 * @param {string} child - absolute child path.
 * @returns {boolean} true when `child` is inside `parent`.
 */
export function isInside(parent, child) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/** Diff arguments shared by every scope: no colour, no external drivers, no textconv. */
export function diffArguments() {
  return ['--no-color', '--no-ext-diff', '--no-textconv', `-U${CONTEXT_LINES}`]
}

/**
 * Resolve a commitish to its full sha.
 * @param {string} root - repository root.
 * @param {string} ref - branch, tag, or abbreviated sha.
 * @param {object} settings - command bounds.
 * @returns {Promise<string>} the full sha.
 * @throws {GitError} `bad-ref` or `unknown-ref` when nothing resolves.
 */
export async function resolveCommit(root, ref, settings) {
  assertRef(ref)
  const result = await runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], settings)
  const sha = result.stdout.trim()
  if (result.code !== 0 || sha === '') throw new GitError('unknown-ref', `no commit matches ${ref}`)
  return sha
}

/**
 * The comparison behind one commit's changes: its first parent, or the
 * empty tree for a root commit. `git show` alone prints nothing for a clean
 * merge, so every caller that needs the changes goes through here.
 * @param {string} root - repository root.
 * @param {string} sha - full commit id.
 * @param {object} settings - command bounds.
 * @returns {Promise<{root: boolean, parent?: string}>} comparison description.
 */
export async function commitComparison(root, sha, settings) {
  const line = await git(root, ['rev-list', '--parents', '-n', '1', sha], settings)
  const [, ...parents] = line.trim().split(/\s+/)
  return parents.length === 0 ? { root: true } : { root: false, parent: parents[0] }
}

/**
 * Diff one untracked file against an empty side. `--no-index` exits 1
 * whenever the sides differ, which is the normal case.
 * @param {string} root - repository root.
 * @param {string} path - repository-relative path.
 * @param {object} settings - command bounds.
 * @returns {Promise<string>} unified diff text.
 */
export async function diffAgainstEmpty(root, path, settings) {
  const result = await runGit(root, ['diff', '--no-index', ...diffArguments(), '--', '/dev/null', path], settings)
  if (result.code !== 0 && result.code !== 1) throw new GitError('git-failed', result.stderr.trim())
  return result.stdout
}

/**
 * The `git diff` command for one review scope: the working tree against
 * `HEAD`, one commit against its first parent, or a branch range. The panel
 * and the Host-side line index both run it, so both see identical rows and
 * every anchor the panel marks is one the Host can verify.
 * @param {string} root - repository root.
 * @param {object} scope - `{ kind: 'workspace' }`, `{ kind: 'commit', sha }`, or `{ kind: 'range', base, head }`.
 * @param {object} settings - command bounds.
 * @returns {Promise<{args: string[], scope: object}>} the command, and the scope with full shas.
 */
export async function scopeDiffArgs(root, scope, settings) {
  if (scope.kind === 'workspace') return { args: ['diff', 'HEAD', ...diffArguments()], scope }
  if (scope.kind === 'commit') {
    const sha = await resolveCommit(root, scope.sha, settings)
    const comparison = await commitComparison(root, sha, settings)
    const args = comparison.root
      ? ['show', '--format=', '--root', sha, ...diffArguments(), '--']
      : ['diff', comparison.parent, sha, ...diffArguments(), '--']
    return { args, scope: { ...scope, sha } }
  }
  const [base, head] = await Promise.all([resolveCommit(root, scope.base, settings), resolveCommit(root, scope.head, settings)])
  return { args: ['diff', `${base}...${head}`, ...diffArguments(), '--'], scope: { ...scope, base, head } }
}

/**
 * Repositories reachable from one directory: its own working tree when that
 * directory sits inside one, plus every nested working tree within `maxDepth`.
 * A working tree is not descended into, so a submodule's own subrepos are out.
 * @param {string} cwd - absolute directory to scan from.
 * @param {object} settings - command bounds.
 * @param {{maxDepth?: number, limit?: number}} [bounds] - scan bounds.
 * @returns {Promise<{cwd: string, current: string|undefined, repos: string[]}>} the scan.
 */
export async function listRepos(cwd, settings, bounds = {}) {
  const maxDepth = bounds.maxDepth ?? 4
  const limit = bounds.limit ?? 50
  const base = await realPathOf(cwd)
  const current = await repoRootOf(base, settings)
  const repos = []
  const seen = new Set()
  if (current !== undefined) {
    const root = await realPathOf(current)
    repos.push(root)
    seen.add(root)
  }

  /* Breadth-first, one readdir per directory, and a hard cap on both. */
  const queue = [[base, 0]]
  let visited = 0
  while (queue.length > 0 && repos.length < limit && visited < SCAN_MAX_DIRS) {
    const [dir, depth] = queue.shift()
    visited += 1
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    if (dir !== base && entries.some((entry) => entry.name === '.git')) {
      const root = await realPathOf(dir)
      if (!seen.has(root)) {
        repos.push(root)
        seen.add(root)
      }
      continue
    }
    if (depth >= maxDepth) continue
    for (const entry of entries) {
      if (!entry.isDirectory() || SCAN_SKIP.has(entry.name)) continue
      queue.push([join(dir, entry.name), depth + 1])
    }
  }
  return { cwd: base, current, repos }
}

/**
 * Parse `git status --porcelain=v1 -z` into its three review groups.
 * @param {string} stdout - NUL-separated porcelain output.
 * @returns {{staged: object[], unstaged: object[], untracked: object[]}} entries with `x`, `y`, `path`, `origPath`.
 */
export function parseStatus(stdout) {
  const staged = []
  const unstaged = []
  const untracked = []
  const fields = stdout.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field.length < 4) continue
    const x = field[0]
    const y = field[1]
    const path = field.slice(3)
    let origPath
    // A rename or copy carries the source path in the next NUL-separated field.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      index += 1
      origPath = fields[index]
    }
    if (x === '?' && y === '?') {
      untracked.push({ x, y, path })
      continue
    }
    if (x !== ' ') staged.push({ x, y, path, origPath })
    if (y !== ' ') unstaged.push({ x, y, path, origPath })
  }
  return { staged, unstaged, untracked }
}

/**
 * Parse `git diff --numstat -z` (or its `--cached` form) into per-path totals.
 * @param {string} stdout - NUL-separated numstat output.
 * @returns {Map<string, {added: number, deleted: number, binary: boolean}>} counts keyed by the new path.
 */
export function parseNumstat(stdout) {
  const totals = new Map()
  const fields = stdout.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field === '') continue
    const [added, deleted, path] = field.split('\t')
    // A rename leaves the path empty and carries both sides in the next fields.
    if (path === '' || path === undefined) {
      const from = fields[index + 1]
      const to = fields[index + 2]
      index += 2
      if (to !== undefined) totals.set(to, { added: count(added), deleted: count(deleted), binary: added === '-' })
      continue
    }
    totals.set(path, { added: count(added), deleted: count(deleted), binary: added === '-' })
  }
  return totals
}

/** A numstat column: a number, or '-' for a binary side. */
function count(value) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Parse a unified diff into files with numbered hunks.
 * @param {string} text - `git diff` / `git show` output.
 * @returns {object[]} files with `path`, `oldPath`, `status`, `binary`, `hunks`.
 */
export function parsePatch(text) {
  const files = []
  let file
  let hunk
  // Hunk header: @@ -oldStart,oldLines +newStart,newLines @@ section
  const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/
  // File header: diff --git a/path b/path — the only source of a path for a
  // binary file or a pure rename, which carry no ---/+++ lines.
  const FILE_PATTERN = /^diff --git (a\/.+?) (b\/.+)$/
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const header = FILE_PATTERN.exec(line)
      file = {
        path: header === null ? '' : stripDiffPath(header[2]),
        oldPath: header === null ? undefined : stripDiffPath(header[1]),
        status: 'M',
        binary: false,
        hunks: [],
      }
      files.push(file)
      hunk = undefined
      continue
    }
    if (file === undefined) continue
    // A git diff body prefixes every hunk row, so an empty line only ends the text.
    if (line === '') continue
    if (line.startsWith('new file mode ')) { file.status = 'A'; file.oldPath = undefined; continue }
    if (line.startsWith('deleted file mode ')) { file.status = 'D'; continue }
    if (line.startsWith('rename from ')) { file.oldPath = line.slice(12); file.status = 'R'; continue }
    if (line.startsWith('rename to ')) { continue }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) { file.binary = true; continue }
    if (line.startsWith('--- ')) {
      const path = stripDiffPath(line.slice(4))
      if (path !== '/dev/null') file.oldPath = file.oldPath ?? path
      continue
    }
    if (line.startsWith('+++ ')) {
      const path = stripDiffPath(line.slice(4))
      if (path !== '/dev/null') file.path = path
      continue
    }
    const header = HUNK_PATTERN.exec(line)
    if (header !== null) {
      hunk = {
        header: header[5] ?? '',
        oldStart: Number.parseInt(header[1], 10),
        oldLines: header[2] === undefined ? 1 : Number.parseInt(header[2], 10),
        newStart: Number.parseInt(header[3], 10),
        newLines: header[4] === undefined ? 1 : Number.parseInt(header[4], 10),
        lines: [],
      }
      file.hunks.push(hunk)
      continue
    }
    if (hunk === undefined) continue
    if (line.startsWith('\\')) {
      hunk.lines.push({ kind: 'meta', text: line })
      continue
    }
    const marker = line[0]
    if (marker === '+' || marker === '-' || marker === ' ') {
      hunk.lines.push({ kind: marker === '+' ? 'add' : marker === '-' ? 'del' : 'ctx', text: line.slice(1) })
    }
  }
  for (const entry of files) {
    if (entry.path === '' && entry.oldPath !== undefined) entry.path = entry.oldPath
    numberLines(entry)
  }
  return files.filter((entry) => entry.path !== '')
}

/** Derive old/new line numbers for every row of every hunk. */
function numberLines(file) {
  for (const hunk of file.hunks) {
    let oldNo = hunk.oldStart
    let newNo = hunk.newStart
    for (const row of hunk.lines) {
      if (row.kind === 'add') { row.newNo = newNo; newNo += 1 }
      else if (row.kind === 'del') { row.oldNo = oldNo; oldNo += 1 }
      else if (row.kind === 'ctx') { row.oldNo = oldNo; row.newNo = newNo; oldNo += 1; newNo += 1 }
    }
  }
}

/** Strip the `a/`, `b/` prefix and any surrounding quotes from a diff path. */
function stripDiffPath(value) {
  const raw = value.trim()
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1)
  if (raw === '/dev/null') return raw
  return raw.replace(/^[ab]\//, '')
}

/**
 * Parse `git for-each-ref` output produced with NUL-separated fields.
 * @param {string} stdout - one branch per line, six NUL-separated fields.
 * @returns {object[]} branches with `name`, `sha`, `upstream`, `ahead`, `behind`, `date`, `subject`.
 */
export function parseBranches(stdout) {
  const branches = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const [name, sha, upstream, track, date, subject, symref] = line.split('\0')
    const ahead = /ahead (\d+)/.exec(track ?? '')
    const behind = /behind (\d+)/.exec(track ?? '')
    branches.push({
      name,
      sha,
      upstream: upstream === '' ? undefined : upstream,
      ahead: ahead === null ? 0 : Number.parseInt(ahead[1], 10),
      behind: behind === null ? 0 : Number.parseInt(behind[1], 10),
      date,
      subject,
      /* Set only on a remote's symbolic HEAD, which `refname:short` names `origin`. */
      symref: symref === undefined || symref === '' ? undefined : symref,
    })
  }
  return branches
}

/**
 * Parse `git log` output produced with NUL-separated fields.
 * @param {string} stdout - one commit per line, eight NUL-separated fields.
 * @returns {object[]} commits with `sha`, `short`, `author`, `email`, `date`, `subject`, `parents`, `refs`.
 */
/**
 * Split one `%D` decoration into labelled references.
 * @param {string} decoration - comma separated decorations, empty when none.
 * @param {string[]} remotes - remote names, so `origin/main` is not read as local.
 * @returns {Array<{name: string, kind: string, head: boolean}>} refs at this commit.
 */
export function parseDecoration(decoration, remotes) {
  const refs = []
  for (const token of decoration.split(',')) {
    const text = token.trim()
    if (text === '' || text === 'HEAD') continue
    if (text.startsWith('HEAD -> ')) {
      refs.push({ name: text.slice('HEAD -> '.length), kind: 'local', head: true })
      continue
    }
    if (text.startsWith('tag: ')) {
      refs.push({ name: text.slice('tag: '.length), kind: 'tag', head: false })
      continue
    }
    /* `<remote>/HEAD` points at a branch; the branch itself is decorated too. */
    if (text.endsWith('/HEAD')) continue
    const remote = remotes.some((name) => text === name || text.startsWith(`${name}/`))
    refs.push({ name: text, kind: remote ? 'remote' : 'local', head: false })
  }
  return refs
}

export function parseLog(stdout, remotes = []) {
  const commits = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const [sha, short, author, email, date, subject, parents, refs] = line.split('\0')
    commits.push({
      sha,
      short,
      author,
      email,
      date,
      subject,
      parents: parents === '' ? [] : parents.split(' '),
      refs: parseDecoration(refs ?? '', remotes),
    })
  }
  return commits
}

/**
 * Parse `git show --name-status -M -z` into one status letter per path.
 * @param {string} stdout - NUL-separated name-status output.
 * @returns {Map<string, string>} letters keyed by the new path: A, D, M, R, C, T.
 */
export function parseNameStatus(stdout) {
  const letters = new Map()
  const fields = stdout.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index]
    if (status === '') continue
    const letter = status[0]
    if (letter === 'R' || letter === 'C') {
      const to = fields[index + 2]
      index += 2
      if (to !== undefined) letters.set(to, letter)
      continue
    }
    const path = fields[index + 1]
    index += 1
    if (path !== undefined) letters.set(path, letter)
  }
  return letters
}
