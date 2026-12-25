/**
 * Route tests for the review panel: mount the plugin on a stub host context
 * and drive its one HTTP route with fake request and response objects.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Config, apply } from '../index.js'
import { git } from '../git.js'
import { DEFAULT_TEMPLATE } from '../review.js'

/**
 * Mount the plugin on a stub context bound to one directory.
 * @param {string} cwd - directory the fake Session works in.
 * @returns {{call: (method: string, payload?: object) => Promise<object>}} route caller.
 */
function mount(cwd, { editor } = {}) {
  let handler
  let route
  const session = { header: { cwd } }
  const ctx = {
    sessions: { get: (id) => (id === 'session-1' ? session : undefined) },
    get: (name) => {
      if (name === 'workingDirectory') return { get: (target) => target.header.cwd }
      if (name === 'configEditor') return editor
      return undefined
    },
    fiber: { entry: editor?.entry ?? {} },
    effect: (fn) => fn(),
    webServer: { register: (entry) => { route = entry; handler = entry.handler; return () => {} } },
  }
  apply(ctx, Config({}))
  assert.equal(typeof handler, 'function', 'the route was not registered')
  assert.equal(route.auth, 'required', 'the route must require an admitted browser')
  return {
    async call(method, payload = {}) {
      const request = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: `/dsh-review/api/${method}`,
      })
      const response = {}
      const answered = new Promise((resolve) => {
        response.writeHead = (status, headers) => { response.status = status; response.headers = headers }
        response.end = (text) => resolve({ status: response.status, body: JSON.parse(text) })
        response.headersSent = false
      })
      const handled = handler(request, response)
      request.emit('data', Buffer.from(JSON.stringify({ sessionId: 'session-1', ...payload })))
      request.emit('end')
      await handled
      return answered
    },
  }
}

/** Create a repository with one commit. */
async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-api-'))
  for (const args of [
    ['init', '--quiet', '--initial-branch=main'],
    ['config', 'user.email', 'review@example.com'],
    ['config', 'user.name', 'Review Test'],
    ['config', 'commit.gpgsign', 'false'],
  ]) await git(root, args)
  await writeFile(join(root, 'app.js'), 'one\ntwo\n')
  await git(root, ['add', '.'])
  await git(root, ['commit', '--quiet', '-m', 'initial commit'])
  return { root, dispose: () => rm(root, { recursive: true, force: true }) }
}

test('status reports the three groups with counts', async () => {
  const repo = await repository()
  try {
    await writeFile(join(repo.root, 'app.js'), 'one\nTWO\n')
    await writeFile(join(repo.root, 'new.js'), 'alpha\n')
    const api = mount(repo.root)
    const answer = await api.call('status')
    assert.equal(answer.status, 200)
    assert.equal(answer.body.ok, true)
    const value = answer.body.value
    assert.equal(value.branch, 'main')
    assert.equal(value.detached, false)
    assert.deepEqual(value.unstaged.map((entry) => entry.path), ['app.js'])
    assert.deepEqual(value.unstaged[0].added, 1)
    assert.deepEqual(value.unstaged[0].deleted, 1)
    assert.deepEqual(value.untracked.map((entry) => entry.path), ['new.js'])
    assert.equal(value.totals.files, 2)
  } finally {
    await repo.dispose()
  }
})

test('diff returns numbered hunks for the work tree and an untracked file', async () => {
  const repo = await repository()
  try {
    await writeFile(join(repo.root, 'app.js'), 'one\nTWO\n')
    await writeFile(join(repo.root, 'new.js'), 'alpha\nbeta\n')
    const api = mount(repo.root)
    const tracked = await api.call('diff', { scope: 'unstaged' })
    assert.equal(tracked.body.ok, true)
    assert.equal(tracked.body.value.files.length, 1)
    const file = tracked.body.value.files[0]
    assert.equal(file.path, 'app.js')
    assert.equal(file.hunks[0].lines[1].kind, 'del')
    assert.equal(file.hunks[0].lines[1].oldNo, 2)
    assert.equal(file.hunks[0].lines[2].newNo, 2)

    const untracked = await api.call('diff', { scope: 'unstaged', path: 'new.js' })
    assert.equal(untracked.body.ok, true)
    assert.equal(untracked.body.value.files[0].status, 'A')
    assert.deepEqual(untracked.body.value.files[0].hunks[0].lines.map((row) => row.text), ['alpha', 'beta'])
  } finally {
    await repo.dispose()
  }
})

test('log and commit describe history and one commit', async () => {
  const repo = await repository()
  try {
    await writeFile(join(repo.root, 'app.js'), 'one\ntwo\nthree\n')
    await git(repo.root, ['add', '.'])
    await git(repo.root, ['commit', '--quiet', '-m', 'second commit'])
    const api = mount(repo.root)
    const log = await api.call('log', {})
    assert.equal(log.body.value.commits.length, 2)
    assert.equal(log.body.value.commits[0].subject, 'second commit')
    assert.equal(log.body.value.total, 2)

    const sha = log.body.value.commits[1].sha
    const one = await api.call('commit', { sha })
    assert.equal(one.body.ok, true)
    assert.equal(one.body.value.subject, 'initial commit')
    assert.deepEqual(one.body.value.files.map((entry) => entry.path), ['app.js'])
    assert.equal(one.body.value.files[0].status, 'A')
  } finally {
    await repo.dispose()
  }
})

test('branches lists local branches and checkout refuses a dirty tree', async () => {
  const repo = await repository()
  try {
    await git(repo.root, ['branch', 'edit'])
    const api = mount(repo.root)
    const list = await api.call('branches')
    assert.deepEqual(list.body.value.local.map((entry) => entry.name).sort(), ['edit', 'main'])
    assert.equal(list.body.value.current, 'main')
    assert.deepEqual(list.body.value.remote, [])

    await writeFile(join(repo.root, 'app.js'), 'one\ntwo\nchanges\n')
    const refused = await api.call('checkout', { branch: 'edit' })
    assert.equal(refused.body.ok, false)
    assert.equal(refused.body.error.code, 'worktree-dirty')
    assert.deepEqual(refused.body.error.detail.files, ['app.js'])

    await git(repo.root, ['checkout', '--', 'app.js'])
    const switched = await api.call('checkout', { branch: 'edit' })
    assert.equal(switched.body.ok, true)
    assert.equal(switched.body.value.branch, 'edit')
    const after = await api.call('branches')
    assert.equal(after.body.value.current, 'edit')
  } finally {
    await repo.dispose()
  }
})

test('bad requests are answered with a code the client can branch on', async () => {
  const repo = await repository()
  try {
    const api = mount(repo.root)
    const traversal = await api.call('diff', { scope: 'unstaged', path: '../secret' })
    assert.equal(traversal.body.error.code, 'bad-path')

    const scope = await api.call('diff', { scope: 'sideways' })
    assert.equal(scope.body.error.code, 'bad-scope')

    const unknown = await api.call('nope')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error.code, 'unknown-method')

    const outside = await api.call('status', { sessionId: 'missing' })
    assert.equal(outside.body.error.code, 'no-session')
  } finally {
    await repo.dispose()
  }
})

test('a directory outside a repository answers not-a-repository', async () => {
  const plain = await mkdtemp(join(tmpdir(), 'dsh-review-plain-'))
  try {
    const api = mount(plain)
    const answer = await api.call('status')
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.error.code, 'not-a-repository')
  } finally {
    await rm(plain, { recursive: true, force: true })
  }
})

/** Create one repository inside a fresh directory that is not itself a work tree. */
async function nestedRepository() {
  const outer = await mkdtemp(join(tmpdir(), 'dsh-review-nested-'))
  const inner = join(outer, 'packages', 'inner')
  await mkdir(inner, { recursive: true })
  for (const args of [
    ['init', '--quiet', '--initial-branch=main'],
    ['config', 'user.email', 'review@example.com'],
    ['config', 'user.name', 'Review Test'],
    ['config', 'commit.gpgsign', 'false'],
  ]) await git(inner, args)
  await writeFile(join(inner, 'index.js'), 'alpha\n')
  await git(inner, ['add', '.'])
  await git(inner, ['commit', '--quiet', '-m', 'inner commit'])
  return { outer, inner: await realpath(inner), dispose: () => rm(outer, { recursive: true, force: true }) }
}

test('repos lists nested working trees when the session directory is not a repository', async () => {
  const fixture = await nestedRepository()
  try {
    const api = mount(fixture.outer)
    const answer = await api.call('repos')
    assert.equal(answer.status, 200)
    assert.equal(answer.body.ok, true)
    assert.equal(answer.body.value.current, undefined)
    assert.deepEqual(answer.body.value.repos, [fixture.inner])
  } finally {
    await fixture.dispose()
  }
})

test('status without a repository answers the candidates it found', async () => {
  const fixture = await nestedRepository()
  try {
    const api = mount(fixture.outer)
    const answer = await api.call('status')
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.error.code, 'not-a-repository')
    assert.deepEqual(answer.body.error.detail.repos, [fixture.inner])
  } finally {
    await fixture.dispose()
  }
})

test('status accepts a nested repository the client picked', async () => {
  const fixture = await nestedRepository()
  try {
    const api = mount(fixture.outer)
    const answer = await api.call('status', { root: fixture.inner })
    assert.equal(answer.body.ok, true)
    assert.equal(answer.body.value.root, fixture.inner)
    assert.equal(answer.body.value.branch, 'main')
  } finally {
    await fixture.dispose()
  }
})

test('a repository outside the session directory is refused', async () => {
  const inside = await nestedRepository()
  const outside = await repository()
  try {
    const api = mount(inside.outer)
    const answer = await api.call('status', { root: await realpath(outside.root) })
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.error.code, 'forbidden-root')
  } finally {
    await inside.dispose()
    await outside.dispose()
  }
})

test('a directory inside the session that is not a working tree root is refused', async () => {
  const fixture = await nestedRepository()
  try {
    const api = mount(fixture.outer)
    const answer = await api.call('status', { root: fixture.outer })
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.error.code, 'not-a-repository')
  } finally {
    await fixture.dispose()
  }
})

/** Repository with a bare remote, one pushed commit, and one commit still local. */
async function repositoryWithRemote() {
  const repo = await repository()
  const bare = await mkdtemp(join(tmpdir(), 'dsh-review-bare-'))
  await git(bare, ['init', '--quiet', '--bare', '--initial-branch=main'])
  await git(repo.root, ['remote', 'add', 'origin', bare])
  await git(repo.root, ['push', '--quiet', '-u', 'origin', 'main'])
  await writeFile(join(repo.root, 'app.js'), 'one\ntwo\nthree\n')
  await git(repo.root, ['commit', '--quiet', '-am', 'local only'])
  return {
    root: repo.root,
    dispose: async () => {
      await repo.dispose()
      await rm(bare, { recursive: true, force: true })
    },
  }
}

test('branches separate local from remote and count unpushed commits', async () => {
  const fixture = await repositoryWithRemote()
  try {
    const api = mount(fixture.root)
    const answer = await api.call('branches')
    assert.equal(answer.body.ok, true)
    const value = answer.body.value
    const main = value.local.find((entry) => entry.name === 'main')
    assert.equal(main.upstream, 'origin/main')
    assert.equal(main.unpushed, 1)
    assert.deepEqual(value.remote.map((entry) => entry.name), ['origin/main'])
  } finally {
    await fixture.dispose()
  }
})

test('a branch that tracks nothing counts against every remote', async () => {
  const fixture = await repositoryWithRemote()
  try {
    await git(fixture.root, ['checkout', '--quiet', '-b', 'topic'])
    await writeFile(join(fixture.root, 'topic.txt'), 'topic\n')
    await git(fixture.root, ['add', '.'])
    await git(fixture.root, ['commit', '--quiet', '-m', 'topic work'])
    await git(fixture.root, ['checkout', '--quiet', 'main'])
    const api = mount(fixture.root)
    const answer = await api.call('branches')
    const topic = answer.body.value.local.find((entry) => entry.name === 'topic')
    assert.equal(topic.upstream, undefined)
    assert.equal(topic.unpushed, 2)
  } finally {
    await fixture.dispose()
  }
})

test('a remote symbolic HEAD is not listed as a branch', async () => {
  const fixture = await repositoryWithRemote()
  try {
    await git(fixture.root, ['remote', 'set-head', 'origin', 'main'])
    const api = mount(fixture.root)
    const answer = await api.call('branches')
    assert.deepEqual(answer.body.value.remote.map((entry) => entry.name), ['origin/main'])
  } finally {
    await fixture.dispose()
  }
})

test('review settings save the template through the editor form', async () => {
  const repo = await repository()
  try {
    const writes = []
    const editor = {
      edit: async (entry, change) => {
        assert.equal(entry, editor.entry, 'the plugin entry is passed to the Host editor')
        writes.push(change({ reviewTemplate: '' }, {}))
      },
    }
    editor.entry = {}
    const api = mount(repo.root, { editor })
    const answer = await api.call('reviewSave', { template: '新模板' })
    assert.equal(answer.body.ok, true, JSON.stringify(answer.body))
    assert.equal(writes.length, 1)
    assert.equal(writes[0].reviewTemplate, '新模板')
    assert.equal('auditPrompts' in writes[0], false, 'the prompt lists are gone from the saved config')
  } finally {
    await repo.dispose()
  }
})

test('review settings carry the shipped default template for the reset action', async () => {
  const repo = await repository()
  try {
    const api = mount(repo.root)
    const answer = await api.call('reviewSettings')
    assert.equal(answer.body.ok, true, JSON.stringify(answer.body))
    assert.equal(answer.body.value.usingDefault, true)
    assert.equal(answer.body.value.template, DEFAULT_TEMPLATE)
    assert.equal(answer.body.value.defaults.template, DEFAULT_TEMPLATE)
  } finally {
    await repo.dispose()
  }
})

test('the workspace diff combines staged and unstaged changes for a partially staged file', async () => {
  const repo = await repository()
  try {
    await writeFile(join(repo.root, 'app.js'), 'ONE\ntwo\nthree\n')
    await git(repo.root, ['add', 'app.js'])
    await writeFile(join(repo.root, 'app.js'), 'ONE\nTWO\nthree\n')
    const api = mount(repo.root)
    const answer = await api.call('diff', { scope: 'workspace', path: 'app.js' })
    assert.equal(answer.body.ok, true, JSON.stringify(answer.body))
    const file = answer.body.value.files[0]
    assert.ok(file)
    const lines = file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text))
    assert.ok(lines.includes('ONE') && lines.includes('TWO'), 'both the staged and unstaged edits are present')
    assert.equal(file.added, 3)
    assert.equal(file.deleted, 2)

    await writeFile(join(repo.root, 'new.js'), 'fresh\n')
    const untracked = await api.call('diff', { scope: 'workspace', path: 'new.js' })
    assert.equal(untracked.body.value.files[0].path, 'new.js')
  } finally {
    await repo.dispose()
  }
})

test('a merge commit lists and diffs its changes against the first parent', async () => {
  const repo = await repository()
  try {
    await git(repo.root, ['checkout', '--quiet', '-b', 'feature'])
    await writeFile(join(repo.root, 'feature.js'), 'merged\n')
    await git(repo.root, ['add', '.'])
    await git(repo.root, ['commit', '--quiet', '-m', 'feature work'])
    await git(repo.root, ['checkout', '--quiet', 'main'])
    await writeFile(join(repo.root, 'main.js'), 'main\n')
    await git(repo.root, ['add', '.'])
    await git(repo.root, ['commit', '--quiet', '-m', 'main work'])
    await git(repo.root, ['merge', '--quiet', '--no-ff', '--no-edit', 'feature'])
    const sha = (await git(repo.root, ['rev-parse', 'HEAD'])).trim()
    const api = mount(repo.root)
    const detail = await api.call('commit', { sha })
    assert.equal(detail.body.ok, true, JSON.stringify(detail.body))
    assert.ok(detail.body.value.files.some((file) => file.path === 'feature.js'))
    assert.equal(detail.body.value.parents.length, 2)
    const diff = await api.call('diff', { scope: 'commit', sha })
    assert.equal(diff.body.ok, true, JSON.stringify(diff.body))
    assert.ok(diff.body.value.files.some((file) => file.path === 'feature.js'))
  } finally {
    await repo.dispose()
  }
})

test('the review-list route is dispatched and reports a Host without subagents', async () => {
  const repo = await repository()
  try {
    const api = mount(repo.root)
    const answer = await api.call('reviewList')
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.error.code, 'review-unavailable')
  } finally {
    await repo.dispose()
  }
})

test('the problem-feedback route is dispatched and reports a Host without subagents', async () => {
  const repo = await repository()
  try {
    const api = mount(repo.root)
    const answer = await api.call('reviewFeedback', { key: 'k', problemId: 'p1', note: '自定义处理' })
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.error.code, 'review-unavailable')
  } finally {
    await repo.dispose()
  }
})
