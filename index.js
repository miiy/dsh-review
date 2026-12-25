/**
 * Host half of the AI review panel.
 *
 * Serves one POST route, `/dsh-review/api/<method>`, over the Host
 * `webServer` service. Every method reads a Session's working directory, runs a
 * read-only git command inside it, and answers with the panel's JSON envelope
 * `{ ok: true, value }` or `{ ok: false, error: { code, message, detail? } }`.
 *
 * The only mutating command is `checkout`, and it refuses a work tree with
 * tracked modifications instead of stashing or forcing.
 */

import z from '@deepseek-ai/schemastery'
import { isAbsolute } from 'node:path'
import {
  GitError,
  assertRef,
  assertRelPath,
  commitComparison,
  diffAgainstEmpty,
  diffArguments,
  git,
  isInside,
  listRepos,
  realPathOf,
  parseBranches,
  parseLog,
  parseNameStatus,
  parseNumstat,
  parsePatch,
  parseStatus,
  resolveCommit,
  repoRootOf,
  runGit,
  scopeDiffArgs,
} from './git.js'
import {
  DEFAULT_TEMPLATE,
  READONLY_TOOLS,
  ReviewError,
  ReviewService,
  parseScope,
  promptField,
} from './review.js'

/** Stable loader identity. */
export const name = 'dsh-review'

/** Services this plugin cannot work without. */
export const inject = ['webServer', 'sessions']

/** Route prefix; unique so it never collides with another plugin's mount. */
export const ROUTE_PREFIX = '/dsh-review/api'

/** Largest JSON request body accepted, in bytes. */
const REQUEST_MAX_BYTES = 256 * 1024

/** Longest review key a client may send. */
const REVIEW_KEY_MAX = 512

/** Bounds applied to every git command. Invalid values fail plugin load. */
export const Config = z.object({
  /** Milliseconds one git command may run before it is killed. */
  timeoutMs: z.number().step(1).min(100).default(30000),
  /** Bytes of diff output retained per request; a larger diff is refused. */
  maxDiffBytes: z.number().step(1).min(16384).default(2097152),
  /** Commits per `log` page. */
  logPageSize: z.number().step(1).min(10).max(200).default(60),
  /** Directory levels searched for nested repositories. */
  scanDepth: z.number().step(1).min(1).max(8).default(4),
  /** User override of the review template; empty uses the shipped default. */
  reviewTemplate: z.string().volatile().default(''),
  /** Inherited tools a review subagent may keep. `bash` stays because git runs through it. */
  reviewTools: z.array(z.string()).default(READONLY_TOOLS),
})

/**
 * Register the review route and, when the Host provides them, the
 * AI review service.
 * @param {object} ctx - host context with `webServer` and `sessions`.
 * @param {object} config - validated bounds.
 * @returns {void}
 */
export function apply(ctx, config) {
  const settings = { timeoutMs: config.timeoutMs, maxBytes: config.maxDiffBytes }
  const options = {
    ...config,
    settings,
    review: null,
    reviewOptions: () => ({
      template: promptField(config.reviewTemplate, DEFAULT_TEMPLATE),
      tools: Array.isArray(config.reviewTools) ? config.reviewTools : READONLY_TOOLS,
      settings,
    }),
  }
  /* AI review needs the agent registry and the subagent runtime; a Host
     without them (or a stub context) still serves the git routes. */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents', 'subagents'], (scoped) => {
      scoped.effect(() => {
        options.review = new ReviewService({
          ctx: scoped,
          agents: scoped.agents,
          subagents: scoped.subagents,
          options: options.reviewOptions,
        })
        return () => { options.review = null }
      }, 'dsh-review: ai review service')
    })
  }
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      auth: 'required',
      handler: (request, response) => handleRequest(ctx, options, request, response),
    }),
    'dsh-review: /dsh-review/api git routes',
  )
}

/**
 * Answer one admitted panel request: dispatch and write the envelope.
 * WebServer's `required` route policy has already verified the browser and
 * Connection's Host/Origin fence before this handler runs.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} request - node request.
 * @param {object} response - node response.
 * @returns {Promise<void>} resolves after the response is written.
 */
async function handleRequest(ctx, options, request, response) {
  if (request.method !== 'POST') {
    sendJson(response, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST required' } })
    return
  }
  const method = methodOf(request.url)
  if (!Object.hasOwn(METHODS, method)) {
    sendJson(response, 404, { ok: false, error: { code: 'unknown-method', message: `unknown method "${method}"` } })
    return
  }
  try {
    const payload = await readJsonBody(request)
    const value = await METHODS[method](ctx, options, payload)
    sendJson(response, 200, { ok: true, value })
  } catch (error) {
    if (error instanceof GitError) {
      sendJson(response, 200, {
        ok: false,
        error: { code: error.code, message: error.message, detail: error.detail },
      })
      return
    }
    sendJson(response, 500, {
      ok: false,
      error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
    })
  }
}

/** Extract the method name from a `/dsh-review/api/<method>` URL. */
function methodOf(url) {
  const pathname = new URL(url === undefined ? '/' : url, 'http://dsh.internal').pathname
  return pathname.startsWith(`${ROUTE_PREFIX}/`) ? pathname.slice(ROUTE_PREFIX.length + 1) : ''
}

/**
 * Write one JSON response.
 * @param {object} response - node response.
 * @param {number} status - HTTP status.
 * @param {object} body - envelope.
 * @returns {void}
 */
function sendJson(response, status, body) {
  if (response.headersSent) return
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  response.end(text)
}

/**
 * Read and parse a bounded JSON body.
 * @param {object} request - node request.
 * @returns {Promise<object>} the parsed object, or an empty object for an empty body.
 */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > REQUEST_MAX_BYTES) {
        reject(new GitError('request-too-large', 'request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return resolve({})
      try {
        const parsed = JSON.parse(text)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new GitError('bad-request', 'request body is not valid JSON'))
      }
    })
    request.on('error', (error) => reject(new GitError('bad-request', error.message)))
  })
}

/**
 * Resolve the repository a Session works in.
 * @param {object} ctx - host context.
 * @param {object} payload - the request payload; `sessionId` selects the Session.
 * @param {object} options - config plus command bounds.
 * @returns {Promise<{root: string, sessionId: string}>} absolute repository root.
 * @throws {GitError} when the Session is unknown, has no directory, or sits outside a repository.
 */
async function workingCopyOf(ctx, payload, options) {
  const { sessionId, cwd } = await sessionCwdOf(ctx, payload)
  const root = payload.root === undefined
    ? await repoRootOf(cwd, options.settings)
    : await pinnedRoot(cwd, payload.root, options.settings)
  if (root === undefined) {
    const scan = await listRepos(cwd, options.settings, { maxDepth: options.scanDepth })
    throw new GitError('not-a-repository', `${cwd} is not inside a git working tree`, scan)
  }
  return { root, sessionId }
}

/**
 * Session id and working directory of one request.
 * @param {object} ctx - host context.
 * @param {object} payload - request payload.
 * @returns {Promise<{sessionId: string, cwd: string}>} the session's directory.
 */
async function sessionCwdOf(ctx, payload) {
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new GitError('no-session', 'the request did not name a session')
  }
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) throw new GitError('no-session', 'this session is no longer live')
  const cwd = ctx.get('workingDirectory').get(session)
  if (typeof cwd !== 'string' || cwd === '') {
    throw new GitError('no-session', 'this session has no working directory')
  }
  return { sessionId, cwd }
}

/**
 * Validate a repository the client picked.
 *
 * Allowed: the working tree the session directory sits in, or any working tree
 * inside it. Everything else is refused, so the route cannot read repositories
 * outside the session's scope.
 * @param {string} cwd - the session working directory.
 * @param {string} requested - absolute path the client asked for.
 * @param {object} settings - command bounds.
 * @returns {Promise<string>} the validated working-tree root.
 */
async function pinnedRoot(cwd, requested, settings) {
  if (typeof requested !== 'string' || !isAbsolute(requested)) {
    throw new GitError('bad-root', 'the root must be an absolute path')
  }
  const base = await realPathOf(cwd)
  const target = await realPathOf(requested).catch(() => {
    throw new GitError('bad-root', `${requested} does not exist`, { cwd: base })
  })
  if (!isInside(base, target)) {
    const own = await repoRootOf(base, settings)
    const ownRoot = own === undefined ? undefined : await realPathOf(own)
    if (ownRoot !== target) {
      throw new GitError('forbidden-root', `${target} is outside the session working directory`, { cwd: base })
    }
  }
  const top = await repoRootOf(target, settings)
  if (top === undefined || (await realPathOf(top)) !== target) {
    throw new GitError('not-a-repository', `${target} is not a git working tree root`, { cwd: base })
  }
  return target
}

/**
 * Repositories the panel may switch to.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload.
 * @returns {Promise<{cwd: string, current: string|undefined, repos: string[]}>} the scan.
 */
async function reposMethod(ctx, options, payload) {
  const { cwd } = await sessionCwdOf(ctx, payload)
  return listRepos(cwd, options.settings, { maxDepth: options.scanDepth })
}

/**
 * Read the branch name of `HEAD`.
 * @param {string} root - repository root.
 * @param {object} settings - command bounds.
 * @returns {Promise<{branch: string, detached: boolean}>} branch name, empty when detached.
 */
async function currentBranch(root, settings) {
  const result = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'], settings)
  const branch = result.stdout.trim()
  return branch === '' ? { branch: '', detached: true } : { branch, detached: false }
}

/**
 * Upstream name, ahead, and behind for the current branch.
 * @param {string} root - repository root.
 * @param {object} settings - command bounds.
 * @returns {Promise<{upstream?: string, ahead: number, behind: number}>} tracking state.
 */
async function trackingState(root, settings) {
  const name = await runGit(root, ['rev-parse', '--abbrev-ref', '--quiet', '@{upstream}'], settings)
  const upstream = name.stdout.trim()
  if (name.code !== 0 || upstream === '') return { ahead: 0, behind: 0 }
  const counts = await runGit(root, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], settings)
  if (counts.code !== 0) return { upstream, ahead: 0, behind: 0 }
  const [behind, ahead] = counts.stdout.trim().split(/\s+/).map((value) => Number.parseInt(value, 10) || 0)
  return { upstream, ahead, behind }
}

/** Status letter for one file, from the staged and unstaged porcelain columns. */
function letterOf(staged, unstaged) {
  const order = ['U', 'R', 'C', 'A', 'D', 'M', 'T']
  for (const letter of order) {
    if (staged === letter || unstaged === letter) return letter
  }
  return 'M'
}

/** One entry of the changed-file lists, with counts when git reported them. */
function fileEntry(entry, totals) {
  const counts = totals.get(entry.path)
  return {
    path: entry.path,
    origPath: entry.origPath,
    status: letterOf(entry.x, entry.y),
    added: counts?.added ?? 0,
    deleted: counts?.deleted ?? 0,
    binary: counts?.binary === true,
  }
}

/**
 * Repository state plus the three review groups of the working tree.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload.
 * @returns {Promise<object>} status value.
 */
async function statusMethod(ctx, options, payload) {
  const { root } = await workingCopyOf(ctx, payload, options)
  const { settings } = options
  const [porcelain, branch, head, tracking, stagedCounts, unstagedCounts] = await Promise.all([
    git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], settings),
    currentBranch(root, settings),
    runGit(root, ['rev-parse', '--short', 'HEAD'], settings),
    trackingState(root, settings),
    runGit(root, ['diff', '--cached', '--numstat', '-z', '--no-color'], settings),
    runGit(root, ['diff', '--numstat', '-z', '--no-color'], settings),
  ])
  const groups = parseStatus(porcelain)
  const stagedTotals = parseNumstat(stagedCounts.stdout)
  const unstagedTotals = parseNumstat(unstagedCounts.stdout)
  const staged = groups.staged.map((entry) => fileEntry(entry, stagedTotals))
  const unstaged = groups.unstaged.map((entry) => fileEntry(entry, unstagedTotals))
  const untracked = groups.untracked.map((entry) => ({ path: entry.path }))
  const everything = [...staged, ...unstaged]
  return {
    root,
    branch: branch.branch,
    detached: branch.detached,
    head: head.stdout.trim(),
    upstream: tracking.upstream,
    ahead: tracking.ahead,
    behind: tracking.behind,
    staged,
    unstaged,
    untracked,
    totals: {
      files: everything.length + untracked.length,
      added: everything.reduce((sum, entry) => sum + entry.added, 0),
      deleted: everything.reduce((sum, entry) => sum + entry.deleted, 0),
    },
  }
}

/**
 * Local branches with their tracking state and last commit.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload.
 * @returns {Promise<object>} branches value.
 */
async function branchesMethod(ctx, options, payload) {
  const { root } = await workingCopyOf(ctx, payload, options)
  const format = '%(refname:short)%00%(objectname:short)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:iso-strict)%00%(contents:subject)%00%(symref)'
  const [localListing, remoteListing, branch] = await Promise.all([
    git(root, ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads'], options.settings),
    git(root, ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/remotes'], options.settings),
    currentBranch(root, options.settings),
  ])
  const local = parseBranches(localListing)
  /* `refs/remotes` also holds each remote's symbolic HEAD, which is not a branch. */
  const remote = parseBranches(remoteListing).filter((entry) => entry.symref === undefined)

  /* A branch without an upstream counts its commits against every remote ref. */
  let budget = UNPUSHED_COUNT_LIMIT
  const counted = await Promise.all(local.map((entry) => {
    if (entry.upstream !== undefined) return entry.ahead
    if (remote.length === 0 || budget <= 0) return undefined
    budget -= 1
    return unpushedCount(root, entry.name, options.settings)
  }))
  return {
    root,
    current: branch.branch,
    detached: branch.detached,
    local: local.map((entry, index) => ({ ...entry, unpushed: counted[index] })),
    remote,
  }
}

/** How many local branches get an exact unpushed count when they track nothing. */
const UNPUSHED_COUNT_LIMIT = 30

/**
 * Commits on one branch that no remote reference contains.
 * @param {string} root - working-tree root.
 * @param {string} branch - local branch name.
 * @param {object} settings - command bounds.
 * @returns {Promise<number|undefined>} the count, or undefined when git refused.
 */
async function unpushedCount(root, branch, settings) {
  assertRef(branch)
  const result = await runGit(root, ['rev-list', '--count', branch, '--not', '--remotes'], settings)
  if (result.code !== 0) return undefined
  const count = Number.parseInt(result.stdout.trim(), 10)
  return Number.isFinite(count) ? count : undefined
}

/**
 * Commit history of one reference.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload with optional `ref`, `skip`.
 * @returns {Promise<object>} log value.
 */
async function logMethod(ctx, options, payload) {
  const { root } = await workingCopyOf(ctx, payload, options)
  const { settings } = options
  const ref = payload.ref === undefined || payload.ref === '' ? 'HEAD' : resolveCommit(root, payload.ref, settings)
  const limit = Number.isInteger(payload.limit) && payload.limit > 0
    ? Math.min(payload.limit, options.logPageSize)
    : options.logPageSize
  const skip = Number.isInteger(payload.skip) && payload.skip > 0 ? payload.skip : 0
  const format = '%H%x00%h%x00%an%x00%ae%x00%aI%x00%s%x00%P%x00%D'
  const [listing, total, remoteNames] = await Promise.all([
    git(root, ['log', `--format=${format}`, `-n${limit + 1}`, `--skip=${skip}`, ref, '--'], settings),
    git(root, ['rev-list', '--count', ref], settings),
    git(root, ['remote'], settings),
  ])
  const remotes = remoteNames.split('\n').map((name) => name.trim()).filter((name) => name !== '')
  const commits = parseLog(listing, remotes)
  const hasMore = commits.length > limit
  return {
    root,
    ref,
    skip,
    pageSize: limit,
    total: Number.parseInt(total.trim(), 10) || 0,
    hasMore,
    commits: hasMore ? commits.slice(0, limit) : commits,
  }
}

/**
 * One commit: metadata, message body, and its file list.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload with `sha`.
 * @returns {Promise<object>} commit value.
 */
async function commitMethod(ctx, options, payload) {
  const { root } = await workingCopyOf(ctx, payload, options)
  const { settings } = options
  const sha = await resolveCommit(root, payload.sha, settings)
  const format = '%H%x00%h%x00%an%x00%ae%x00%aI%x00%P%x00%D%x00%s%x00%B'
  const header = await git(root, ['show', '-s', `--format=${format}`, sha], settings)
  const [full, short, author, email, date, parents, refs, subject, body] = header.split('\0')
  const comparison = await commitComparison(root, sha, settings)
  const numstatArgs = comparison.root
    ? ['show', '--numstat', '-M', '-z', '--format=', '--root', sha, '--']
    : ['diff', '--numstat', '-M', '-z', comparison.parent, sha, '--']
  const statusArgs = comparison.root
    ? ['show', '--name-status', '-M', '-z', '--format=', '--root', sha, '--']
    : ['diff', '--name-status', '-M', '-z', comparison.parent, sha, '--']
  const [numstat, nameStatus] = await Promise.all([
    git(root, numstatArgs, settings),
    git(root, statusArgs, settings),
  ])
  const letters = parseNameStatus(nameStatus)
  const files = []
  for (const [path, counts] of parseNumstat(numstat)) {
    files.push({ path, added: counts.added, deleted: counts.deleted, binary: counts.binary, status: letters.get(path) ?? 'M' })
  }
  return {
    root,
    sha: full,
    short,
    author,
    email,
    date,
    parents: parents === '' ? [] : parents.split(' '),
    refs: refs === '' ? [] : refs.split(', ').map((value) => value.trim()).filter((value) => value !== ''),
    subject,
    body: (body ?? '').replace(/\n+$/, ''),
    files,
    totals: {
      files: files.length,
      added: files.reduce((sum, entry) => sum + entry.added, 0),
      deleted: files.reduce((sum, entry) => sum + entry.deleted, 0),
    },
  }
}

/**
 * Unified diff for one scope: work tree, index, one commit, or a range.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload: `scope`, plus `path`, `sha`, `base`, `head`.
 * @returns {Promise<object>} diff value.
 */
async function diffMethod(ctx, options, payload) {
  const { root } = await workingCopyOf(ctx, payload, options)
  const { settings } = options
  const path = payload.path === undefined ? undefined : assertRelPath(payload.path)
  const scope = payload.scope
  let args
  let label
  if (scope === 'unstaged') {
    args = ['diff', ...diffArguments()]
    label = 'working tree'
  } else if (scope === 'workspace') {
    /* The review scope: HEAD against the whole working tree, including the
       staged layer. Individual staged/unstaged diffs cannot carry an anchor
       for a partially staged file. */
    args = ['diff', 'HEAD', ...diffArguments()]
    label = 'workspace'
  } else if (scope === 'staged') {
    args = ['diff', '--cached', ...diffArguments()]
    label = 'index'
  } else if (scope === 'commit') {
    const resolved = await scopeDiffArgs(root, { kind: 'commit', sha: payload.sha }, settings)
    args = resolved.args
    label = resolved.scope.sha.slice(0, 7)
  } else if (scope === 'range') {
    args = (await scopeDiffArgs(root, { kind: 'range', base: payload.base, head: payload.head ?? 'HEAD' }, settings)).args
    label = `${payload.base}...${payload.head ?? 'HEAD'}`
  } else {
    throw new GitError('bad-scope', `unknown diff scope: ${String(scope)}`)
  }
  if (path !== undefined) args.push(path)
  // An untracked file has no index entry, so it is compared against an empty side.
  const fromWorktree = scope === 'unstaged' || scope === 'workspace'
  const tracked = !fromWorktree || path === undefined
    ? true
    : (await runGit(root, ['ls-files', '--error-unmatch', '--', path], settings)).code === 0
  const text = tracked ? await git(root, args, settings) : await diffAgainstEmpty(root, path, settings)
  const files = parsePatch(text)
  for (const file of files) {
    let added = 0
    let deleted = 0
    for (const hunk of file.hunks) {
      for (const row of hunk.lines) {
        if (row.kind === 'add') added += 1
        else if (row.kind === 'del') deleted += 1
      }
    }
    file.added = added
    file.deleted = deleted
  }
  return { root, scope, label: path ?? label, files }
}

/**
 * Switch the work tree to a local branch, refusing a dirty one.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - request payload with `branch`.
 * @returns {Promise<object>} checkout value.
 * @throws {GitError} with code `worktree-dirty` and the offending files when tracked content changed.
 */
async function checkoutMethod(ctx, options, payload) {
  const { root } = await workingCopyOf(ctx, payload, options)
  const { settings } = options
  const branch = assertRef(payload.branch)
  const existing = await runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], settings)
  if (existing.code !== 0) throw new GitError('unknown-branch', `no local branch named ${branch}`)
  const current = await currentBranch(root, settings)
  if (current.branch === branch) return { root, branch, changed: false }
  const porcelain = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], settings)
  const groups = parseStatus(porcelain)
  const blocking = [...groups.staged, ...groups.unstaged]
  if (blocking.length > 0) {
    throw new GitError('worktree-dirty', 'the work tree has uncommitted changes; commit, stash, or revert them before switching', {
      files: blocking.map((entry) => entry.path),
      target: branch,
    })
  }
  await git(root, ['checkout', '--quiet', branch], settings)
  return { root, branch, changed: true }
}

/** Method dispatch table; keys are the names in the route path. */
const METHODS = {
  repos: reposMethod,
  status: statusMethod,
  branches: branchesMethod,
  log: logMethod,
  commit: commitMethod,
  diff: diffMethod,
  checkout: checkoutMethod,
  reviewStart: reviewStartMethod,
  reviewAsk: reviewAskMethod,
  reviewFeedback: reviewFeedbackMethod,
  reviewCancel: reviewCancelMethod,
  reviewState: reviewStateMethod,
  reviewList: reviewListMethod,
  reviewSettings: reviewSettingsMethod,
  reviewSave: reviewSaveMethod,
}

/** The AI review service, or a stable error on a Host without subagents. */
function reviewServiceOf(options) {
  if (options.review === null) throw new ReviewError('review-unavailable', 'this Host provides no subagent runtime, so AI review is unavailable')
  return options.review
}

/** Validate a client-chosen review key. */
function reviewKeyOf(key) {
  if (typeof key !== 'string' || key === '' || key.length > REVIEW_KEY_MAX || /[\u0000-\u001f]/.test(key)) {
    throw new ReviewError('bad-key', 'the review key must be a short printable string')
  }
  return key
}

/**
 * Start or fully re-review one scope: a fresh subagent per review key.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `key`, `scope`, optional `supplement`.
 * @returns {Promise<object>} the state snapshot.
 */
async function reviewStartMethod(ctx, options, payload) {
  const service = reviewServiceOf(options)
  const { root, sessionId } = await workingCopyOf(ctx, payload, options)
  return service.start({
    key: reviewKeyOf(payload.key),
    sessionId,
    root,
    scope: parseScope(payload.scope),
    supplement: typeof payload.supplement === 'string' ? payload.supplement.slice(0, 8000) : '',
  })
}

/**
 * Continue a review with a question or update request on one target.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `key`, `target` (`problem` or `interpretation`), card `id`, `question`.
 * @returns {Promise<object>} the state snapshot.
 */
async function reviewAskMethod(ctx, options, payload) {
  const service = reviewServiceOf(options)
  const { sessionId } = await sessionCwdOf(ctx, payload)
  return service.ask({
    key: reviewKeyOf(payload.key),
    sessionId,
    target: payload.target,
    id: typeof payload.id === 'string' ? payload.id : '',
    question: typeof payload.question === 'string' ? payload.question.slice(0, 8000) : '',
  })
}

/**
 * Submit a chosen suggestion or a custom handling note for one problem card.
 * The same review subagent answers or updates that card in place.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `key`, `problemId`, optional `suggestionId`, `note`.
 * @returns {Promise<object>} the state snapshot.
 */
async function reviewFeedbackMethod(ctx, options, payload) {
  const service = reviewServiceOf(options)
  const { sessionId } = await sessionCwdOf(ctx, payload)
  return service.feedback({
    key: reviewKeyOf(payload.key),
    sessionId,
    problemId: typeof payload.problemId === 'string' ? payload.problemId : '',
    suggestionId: typeof payload.suggestionId === 'string' && payload.suggestionId !== '' ? payload.suggestionId : undefined,
    note: typeof payload.note === 'string' ? payload.note.slice(0, 4000) : '',
  })
}

/**
 * Cancel the pending request of one review key.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `key`.
 * @returns {Promise<object>} the state snapshot.
 */
async function reviewCancelMethod(ctx, options, payload) {
  const service = reviewServiceOf(options)
  const { sessionId } = await sessionCwdOf(ctx, payload)
  return service.cancelRequest(reviewKeyOf(payload.key), sessionId)
}

/**
 * Current snapshot of one review key, with staleness recomputed.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `key`.
 * @returns {Promise<object>} the snapshot.
 */
async function reviewStateMethod(ctx, options, payload) {
  const service = reviewServiceOf(options)
  const { sessionId } = await sessionCwdOf(ctx, payload)
  return service.state({ key: reviewKeyOf(payload.key), sessionId })
}

/**
 * Summaries of every review this Session owns in one repository, so the panel
 * can mark reviewed scopes without opening them.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `root`.
 * @returns {Promise<object>} `{ reviews }`.
 */
async function reviewListMethod(ctx, options, payload) {
  const service = reviewServiceOf(options)
  const { sessionId, root } = await workingCopyOf(ctx, payload, options)
  return { reviews: await service.list({ sessionId, root }) }
}

/**
 * The effective prompt settings and their defaults.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `sessionId`.
 * @returns {Promise<object>} settings value.
 */
async function reviewSettingsMethod(ctx, options, payload) {
  await sessionCwdOf(ctx, payload)
  const current = options.reviewOptions()
  return {
    template: current.template,
    usingDefault: promptField(options.reviewTemplate, '') === '',
    defaults: { template: DEFAULT_TEMPLATE },
  }
}

/**
 * Save the template override through the Host config editor; volatile fields
 * update in place, so nothing restarts.
 * @param {object} ctx - host context.
 * @param {object} options - config plus command bounds.
 * @param {object} payload - `sessionId`, `template`.
 * @returns {Promise<object>} the saved settings.
 */
async function reviewSaveMethod(ctx, options, payload) {
  await sessionCwdOf(ctx, payload)
  const entry = ctx.fiber?.entry
  const editor = ctx.get('configEditor')
  if (entry === undefined || editor === undefined) throw new ReviewError('no-editor', 'this profile cannot save plugin configuration')
  const next = { reviewTemplate: typeof payload.template === 'string' ? payload.template : '' }
  if (next.reviewTemplate.trim() === '') next.reviewTemplate = ''
  await editor.edit(entry, (current) => ({ ...current, ...next }))
  return reviewSettingsMethod(ctx, options, payload)
}
