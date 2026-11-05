/**
 * Parser and command tests for the git review panel, run with `node --test`.
 *
 * Every parser is exercised against real git output captured from a throwaway
 * repository, so the argument lists in this file are the same ones the plugin
 * uses at runtime.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  GitError,
  assertRef,
  assertRelPath,
  git,
  parseBranches,
  parseDecoration,
  parseLog,
  parseNumstat,
  parsePatch,
  parseStatus,
  repoRootOf,
  runGit,
} from '../git.js'

/**
 * Create a throwaway repository with one commit and an `edit` branch.
 * @returns {Promise<{root: string, dispose: () => Promise<void>}>} repository root and cleanup.
 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-'))
  const setup = [
    ['init', '--quiet', '--initial-branch=main'],
    ['config', 'user.email', 'review@example.com'],
    ['config', 'user.name', 'Review Test'],
    ['config', 'commit.gpgsign', 'false'],
  ]
  for (const args of setup) await git(root, args)
  await writeFile(join(root, 'kept.txt'), 'one\ntwo\nthree\n')
  await writeFile(join(root, 'removed.txt'), 'gone\n')
  await git(root, ['add', '.'])
  await git(root, ['commit', '--quiet', '-m', 'initial'])
  await git(root, ['branch', 'edit'])
  return { root, dispose: () => rm(root, { recursive: true, force: true }) }
}

test('status groups staged, unstaged, and untracked paths', async () => {
  const repo = await fixture()
  try {
    await writeFile(join(repo.root, 'kept.txt'), 'one\nTWO\nthree\n')
    await writeFile(join(repo.root, 'staged.txt'), 'new\n')
    await git(repo.root, ['add', 'staged.txt'])
    await writeFile(join(repo.root, 'loose.txt'), 'untracked\n')
    await git(repo.root, ['mv', 'removed.txt', 'renamed.txt'])

    const porcelain = await git(repo.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const groups = parseStatus(porcelain)

    assert.deepEqual(groups.staged.map((entry) => entry.path).sort(), ['renamed.txt', 'staged.txt'])
    assert.deepEqual(groups.unstaged.map((entry) => entry.path), ['kept.txt'])
    assert.deepEqual(groups.untracked.map((entry) => entry.path), ['loose.txt'])
    const rename = groups.staged.find((entry) => entry.path === 'renamed.txt')
    assert.equal(rename.origPath, 'removed.txt')
  } finally {
    await repo.dispose()
  }
})

test('numstat counts lines and keeps rename sides aligned', async () => {
  const repo = await fixture()
  try {
    await writeFile(join(repo.root, 'kept.txt'), 'one\nTWO\nthree\nfour\n')
    const unstaged = await git(repo.root, ['diff', '--numstat', '-z', '--no-color'])
    const totals = parseNumstat(unstaged)
    assert.deepEqual(totals.get('kept.txt'), { added: 2, deleted: 1, binary: false })
  } finally {
    await repo.dispose()
  }
})

test('patch parsing numbers rows and marks a new file', async () => {
  const repo = await fixture()
  try {
    await writeFile(join(repo.root, 'kept.txt'), 'one\nTWO\nthree\nfour\n')
    await writeFile(join(repo.root, 'added.txt'), 'alpha\nbeta\n')
    await git(repo.root, ['add', 'added.txt'])
    const text = await git(repo.root, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '-U3'])
    const files = parsePatch(text)

    assert.equal(files.length, 1)
    const added = files[0]
    assert.equal(added.path, 'added.txt')
    assert.equal(added.status, 'A')
    assert.equal(added.hunks.length, 1)
    assert.deepEqual(added.hunks[0].lines.map((row) => row.kind), ['add', 'add'])
    assert.deepEqual(added.hunks[0].lines.map((row) => row.newNo), [1, 2])

    const worktree = await git(repo.root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U3'])
    const changed = parsePatch(worktree)[0]
    assert.equal(changed.path, 'kept.txt')
    assert.equal(changed.status, 'M')
    const kinds = changed.hunks[0].lines.map((row) => row.kind)
    assert.deepEqual(kinds, ['ctx', 'del', 'add', 'ctx', 'add'])
    const numbers = changed.hunks[0].lines.map((row) => [row.oldNo, row.newNo])
    assert.deepEqual(numbers, [[1, 1], [2, undefined], [undefined, 2], [3, 3], [undefined, 4]])
  } finally {
    await repo.dispose()
  }
})

test('an untracked file diffs against an empty side', async () => {
  const repo = await fixture()
  try {
    await writeFile(join(repo.root, 'loose.txt'), 'alpha\nbeta\n')
    const result = await runGit(repo.root, [
      'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '-U3', '--', '/dev/null', 'loose.txt',
    ])
    assert.equal(result.code, 1)
    const files = parsePatch(result.stdout)
    assert.equal(files.length, 1)
    assert.equal(files[0].path, 'loose.txt')
    assert.equal(files[0].status, 'A')
    assert.deepEqual(files[0].hunks[0].lines.map((row) => row.text), ['alpha', 'beta'])
  } finally {
    await repo.dispose()
  }
})

test('a binary file is marked, not decoded', async () => {
  const repo = await fixture()
  try {
    await writeFile(join(repo.root, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 255]))
    await git(repo.root, ['add', 'blob.bin'])
    const text = await git(repo.root, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '-U3'])
    const files = parsePatch(text)
    assert.equal(files[0].path, 'blob.bin')
    assert.equal(files[0].binary, true)
    assert.equal(files[0].hunks.length, 0)
  } finally {
    await repo.dispose()
  }
})

test('branches and log parse their NUL-separated formats', async () => {
  const repo = await fixture()
  try {
    const branchFormat = '%(refname:short)%00%(objectname:short)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:iso-strict)%00%(contents:subject)'
    const branchText = await git(repo.root, ['for-each-ref', '--sort=-committerdate', `--format=${branchFormat}`, 'refs/heads'])
    const branches = parseBranches(branchText)
    assert.deepEqual(branches.map((branch) => branch.name).sort(), ['edit', 'main'])
    assert.equal(branches[0].subject, 'initial')

    const logFormat = '%H%x00%h%x00%an%x00%ae%x00%aI%x00%s%x00%P%x00%D'
    const logText = await git(repo.root, ['log', `--format=${logFormat}`, '-n5', 'HEAD', '--'])
    const commits = parseLog(logText)
    assert.equal(commits.length, 1)
    assert.equal(commits[0].subject, 'initial')
    assert.equal(commits[0].parents.length, 0)

    const numstat = await git(repo.root, ['show', '--numstat', '-M', '-z', '--format=', 'HEAD', '--'])
    const files = [...parseNumstat(numstat).keys()]
    assert.deepEqual(files.sort(), ['kept.txt', 'removed.txt'])
  } finally {
    await repo.dispose()
  }
})

test('references and paths are fenced before reaching git', () => {
  assert.equal(assertRef('main'), 'main')
  assert.equal(assertRef('feature/review-panel'), 'feature/review-panel')
  assert.equal(assertRelPath('src/app.js'), 'src/app.js')
  for (const bad of ['--exec=rm', 'main^{commit}', 'a b', '', 'a..b', '-x']) {
    assert.throws(() => assertRef(bad), GitError)
  }
  for (const bad of ['../etc/passwd', '/etc/passwd', '--output=/tmp/x', 'a/../../b', '']) {
    assert.throws(() => assertRelPath(bad), GitError)
  }
})

test('a directory outside a repository resolves to no root', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-review-plain-'))
  try {
    assert.equal(await repoRootOf(outside), undefined)
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test('decorations label head, local, remote, and tag references', () => {
  const refs = parseDecoration('HEAD -> main, origin/main, origin/HEAD, tag: v1.0, feature/x', ['origin'])
  assert.deepEqual(refs, [
    { name: 'main', kind: 'local', head: true },
    { name: 'origin/main', kind: 'remote', head: false },
    { name: 'v1.0', kind: 'tag', head: false },
    { name: 'feature/x', kind: 'local', head: false },
  ])
  assert.deepEqual(parseDecoration('', ['origin']), [])
})
