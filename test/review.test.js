/**
 * AI review: the pure layer (line index, anchors, submissions, prompts) and
 * the service lifecycle against stub agent and subagent services, so the
 * whole start → attach → submit → ask → rebuild → cancel path runs without a
 * live Host.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { git } from '../git.js'
import {
  MAX_FAILURES,
  ReviewError,
  ReviewService,
  applySubmission,
  buildAskPrompt,
  buildFeedbackPrompt,
  buildLineIndex,
  buildReviewPrompt,
  checkAnchor,
  digestOf,
  feedbackLabel,
  normalizeSubmission,
  parseScope,
  promptField,
  scopeDiff,
} from '../review.js'

/** A repository with one commit and one uncommitted change. */
async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-ai-'))
  for (const args of [
    ['init', '--quiet', '--initial-branch=main'],
    ['config', 'user.email', 'review@example.com'],
    ['config', 'user.name', 'Review Test'],
    ['config', 'commit.gpgsign', 'false'],
  ]) await git(root, args)
  await writeFile(join(root, 'app.js'), 'one\ntwo\nthree\n')
  await git(root, ['add', '.'])
  await git(root, ['commit', '--quiet', '-m', 'initial'])
  await writeFile(join(root, 'app.js'), 'one\nTWO\nthree\nfour\n')
  await writeFile(join(root, 'new.js'), 'fresh\n')
  return { root, dispose: () => rm(root, { recursive: true, force: true }) }
}

const goodAnchor = { path: 'app.js', side: 'new', startLine: 2, endLine: 2 }
const badAnchor = { path: 'app.js', side: 'new', startLine: 99, endLine: 99 }

/** A valid full submission with one interpretation card and one problem card. */
function fullPayload(overrides = {}) {
  return {
    target: 'full',
    overall: '整体说明',
    interpretations: [{
      id: 'i1',
      title: '一处改动',
      intent: '说明这个功能区域在做什么',
      before: '旧行为',
      after: '新行为',
      blocks: [{ ...goodAnchor, note: '关键代码' }],
    }],
    problems: [{
      id: 'p1',
      severity: 'required',
      title: '一个具体问题',
      impact: '会造成回归',
      evidence: '依据这段代码',
      anchors: [goodAnchor],
      suggestions: [
        { id: 's1', title: '修复方案', detail: '改这里', recommended: true },
        { id: 's2', title: '备用方案', detail: '改那里', tradeoff: '成本高' },
      ],
    }],
    ...overrides,
  }
}

/** A complete replacement problem card for partial updates. */
function problemPayload(title = '更新后的问题') {
  return {
    id: 'p1',
    severity: 'suggestion',
    title,
    impact: '更新后的影响',
    evidence: '更新后的依据',
    anchors: [goodAnchor],
    suggestions: [],
  }
}

test('a volatile config field unwraps its override or falls back when blank', () => {
  assert.equal(promptField('text', 'fallback'), 'text')
  assert.equal(promptField({ get: () => 'ref' }, 'fallback'), 'ref')
  assert.equal(promptField({ get: () => '  ' }, 'fallback'), 'fallback')
  assert.equal(promptField(undefined, 'fallback'), 'fallback')
})

test('scopes validate their shape and fence references', () => {
  assert.deepEqual(parseScope({ kind: 'workspace' }), { kind: 'workspace' })
  assert.deepEqual(parseScope({ kind: 'commit', sha: 'abc123' }), { kind: 'commit', sha: 'abc123' })
  assert.throws(() => parseScope({ kind: 'commit' }), /needs sha/)
  assert.throws(() => parseScope({ kind: 'range', base: 'main; rm', head: 'HEAD' }))
  assert.throws(() => parseScope({ kind: 'nope' }), /unknown review scope/)
  assert.throws(() => parseScope(null), /did not name/)
})

test('the workspace diff covers tracked changes and untracked files, and anchors are checked against it', async () => {
  const repo = await repository()
  try {
    const { files, text, label } = await scopeDiff(repo.root, { kind: 'workspace' }, {})
    assert.match(label, /工作区/)
    assert.deepEqual(files.map((file) => file.path).sort(), ['app.js', 'new.js'])
    const index = buildLineIndex(files)
    /* app.js: 'two' → 'TWO' and a new fourth line; context lines 1 and 3 stay. */
    for (const line of [1, 2, 3, 4]) assert.ok(index.get('app.js').new.has(line), `app.js new ${line}`)
    assert.ok(index.get('app.js').old.has(2))
    assert.ok(!index.get('app.js').old.has(4), 'the old side never shows the added line')
    assert.ok(index.get('new.js').new.has(1))
    assert.equal(index.get('new.js').old.size, 0)

    assert.equal(checkAnchor({ path: 'app.js', side: 'new', startLine: 2, endLine: 3 }, index).ok, true)
    assert.equal(checkAnchor({ path: '/etc/passwd', side: 'new', startLine: 1, endLine: 1 }, index).ok, false)
    assert.equal(checkAnchor({ path: '../x', side: 'new', startLine: 1, endLine: 1 }, index).ok, false)
    assert.equal(checkAnchor({ path: 'app.js', side: 'new', startLine: 4, endLine: 2 }, index).ok, false)
    assert.equal(checkAnchor({ path: 'app.js', side: 'old', startLine: 4, endLine: 4 }, index).ok, false)
    assert.equal(checkAnchor({ path: 'missing.js', side: 'new', startLine: 1, endLine: 1 }, index).ok, false)
    assert.equal(checkAnchor({ path: 'app.js', side: 'both', startLine: 1, endLine: 1 }, index).ok, false)
    assert.match(digestOf(text), /^[0-9a-f]{64}$/)
  } finally {
    await repo.dispose()
  }
})

test('submissions split interpretations and problems, drop bad blocks, and keep stable ids', () => {
  const index = new Map([
    ['a.js', { new: new Set([1, 2]), old: new Set([1]) }],
    ['b.js', { new: new Set([7]), old: new Set() }],
  ])
  const pending = { target: 'full' }
  assert.throws(() => normalizeSubmission({ target: 'problem' }, pending, index), /target 必须是 full/)
  assert.throws(() => normalizeSubmission({ target: 'full', overall: 'x', interpretations: [] }, pending, index), /interpretations 不能为空/)

  const good = { path: 'a.js', side: 'new', startLine: 1, endLine: 2 }
  const otherFile = { path: 'b.js', side: 'new', startLine: 7, endLine: 7 }
  const bad = { path: 'a.js', side: 'new', startLine: 1, endLine: 9 }
  const accepted = normalizeSubmission({
    target: 'full',
    overall: '整体',
    interpretations: [
      {
        id: 'i1', title: '一处改动', intent: '解释一个功能区域', before: '旧', after: '新',
        blocks: [{ ...good, note: '这块代码负责接入' }, otherFile, bad, { path: 'nope.js', side: 'new', startLine: 1, endLine: 1 }],
      },
    ],
    problems: [
      {
        id: 'p1', severity: 'required', title: '问题', impact: '影响', evidence: '依据',
        anchors: [good, bad],
        suggestions: [{ id: 's1', title: '建议一', detail: '具体做法' }, { id: 's2', title: '建议二', recommended: true }],
      },
    ],
  }, pending, index)
  assert.equal(accepted.kind, 'full')
  assert.equal(accepted.interpretations[0].id, 'i1')
  assert.equal(accepted.interpretations[0].blocks.length, 2, 'valid blocks from different files survive; bad ones are dropped')
  assert.equal(accepted.interpretations[0].blocks[0].note, '这块代码负责接入')
  assert.equal(accepted.interpretations[0].blocks[1].path, 'b.js')
  assert.equal(accepted.problems.length, 1)
  assert.equal(accepted.problems[0].id, 'p1')
  assert.equal(accepted.problems[0].anchors.length, 1)
  assert.equal(accepted.problems[0].suggestions.length, 2)
  assert.equal(accepted.problems[0].suggestions[1].recommended, true)
  assert.equal(accepted.dropped.length, 3)

  const base = {
    target: 'full', overall: '整体',
    interpretations: [{ id: 'i1', title: 't', intent: 'i', blocks: [good] }],
    problems: [{
      id: 'p1', severity: 'required', title: 't', impact: 'i', evidence: 'e',
      anchors: [good],
    }],
  }
  assert.throws(() => normalizeSubmission({
    ...base, interpretations: [{ ...base.interpretations[0], blocks: [bad] }],
  }, pending, index), /没有有效的代码块/)
  assert.throws(() => normalizeSubmission({
    ...base, problems: [{ ...base.problems[0], anchors: [bad] }],
  }, pending, index), /没有有效的 anchor/)
  assert.throws(() => normalizeSubmission({
    ...base, problems: [{ ...base.problems[0], severity: 'urgent' }],
  }, pending, index), /severity/)
  assert.throws(() => normalizeSubmission({
    ...base, interpretations: [base.interpretations[0], base.interpretations[0]],
  }, pending, index), /解读卡 id 重复/)

  normalizeSubmission(base, pending, index)
  const problemUpdate = normalizeSubmission(
    { target: 'problem', id: 'p1', problem: { ...problemPayload('新的问题'), anchors: [good] } },
    { target: 'problem', id: 'p1' }, index,
  )
  assert.equal(problemUpdate.problem.title, '新的问题')
  /* a new id is accepted: the card is upserted, not bound to the request id */
  const insertedProblem = normalizeSubmission(
    { target: 'problem', id: 'p2', problem: { ...problemPayload('新的问题'), id: 'p2', anchors: [good] } },
    { target: 'problem', id: 'p1' }, index,
  )
  assert.equal(insertedProblem.problem.id, 'p2')
  assert.throws(() => normalizeSubmission(
    { target: 'full', overall: 'x' },
    { target: 'problem', id: 'p1' }, index,
  ), /target 必须是 problem/)
})

test('applying a submission upserts exactly its target', () => {
  const full = applySubmission(null, {
    kind: 'full', overall: 'o',
    interpretations: [{ id: 'i1', title: '解读一' }, { id: 'i2', title: '解读二' }],
    problems: [{ id: 'p1', title: '问题一' }],
  })
  assert.equal(full.interpretations[1].title, '解读二')
  const interpretation = applySubmission(full, { kind: 'interpretation', id: 'i2', interpretation: { id: 'i2', title: '新解读' } })
  assert.equal(interpretation.interpretations[1].title, '新解读')
  assert.equal(interpretation.interpretations[0].title, '解读一')
  const problem = applySubmission(interpretation, { kind: 'problem', id: 'p1', problem: { id: 'p1', title: '新问题' } })
  assert.equal(problem.problems[0].title, '新问题')
  assert.equal(problem.interpretations[1].title, '新解读')
  /* a new id inserts a card instead of failing */
  const insertedProblem = applySubmission(problem, { kind: 'problem', id: 'p2', problem: { id: 'p2', title: '新问题二' } })
  assert.equal(insertedProblem.problems.length, 2)
  assert.equal(insertedProblem.problems[1].title, '新问题二')
  const insertedInterpretation = applySubmission(insertedProblem, { kind: 'interpretation', id: 'i3', interpretation: { id: 'i3', title: '新解读三' } })
  assert.equal(insertedInterpretation.interpretations.length, 3)
  assert.equal(insertedInterpretation.interpretations[2].title, '新解读三')
})

test('the review prompt carries the trigger, repository, scope, template, and supplement', () => {
  const prompt = buildReviewPrompt({ root: '/repo', label: '工作区', template: '## 模板\n正文', supplement: ' 重点看安全 ' })
  const lines = prompt.split('\n')
  assert.match(lines[0], /^请审核当前仓库/)
  assert.equal(lines[2], '仓库目录：/repo')
  assert.equal(lines[3], '审核范围：工作区')
  assert.ok(prompt.includes('## 模板\n正文'))
  assert.ok(prompt.endsWith('重点看安全'))
  assert.ok(!buildReviewPrompt({ root: '/r', label: 'l', template: 't' }).includes('补充要求'))
  const followUp = buildAskPrompt({
    target: { kind: 'problem', id: 'p1', title: '一个具体问题' },
    question: '这里呢？',
    dropped: [{ where: 'interpretations[0].blocks', reason: '越界' }],
  })
  assert.match(followUp, /问题卡「一个具体问题」/)
  assert.match(followUp, /p1/)
  assert.match(followUp, /丢弃了以下无效的 anchors/)
  assert.match(followUp, /这里呢？$/)
  const feedback = buildFeedbackPrompt({
    target: { kind: 'problem', id: 'p1', title: '一个具体问题' },
    suggestion: { id: 's1', title: '修复方案', detail: '改这里' },
    note: '顺便补测试',
    dropped: [{ where: 'problems[0].anchors', reason: '越界' }],
  })
  assert.match(feedback, /选择建议「修复方案」/)
  assert.match(feedback, /顺便补测试/)
  assert.match(feedback, /丢弃了以下无效的 anchors/, 'a feedback prompt also names anchors dropped by the previous submission')
  assert.equal(feedbackLabel({ id: 's1', title: '修复方案' }, '补充'), '处理方式：修复方案 · 补充说明：补充')
})

/**
 * A stub Host: agent registry, subagent runtime, and event bus.
 * @returns {object} the stub and its records.
 */
function stubHost() {
  const listeners = new Map()
  const live = new Map()
  const starts = []
  const delivered = []
  const cancels = []
  const parent = { session: { id: 'session-1' } }
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    on: (name, listener) => { listeners.set(name, listener); return () => {} },
  }
  const agents = { get: (id) => (id === 'session-1' ? parent : live.get(id)) }
  const subagents = {
    async startActivation(spec) {
      starts.push(spec)
      live.set(spec.childId, { cancel: (cause) => cancels.push([spec.childId, cause]) })
      const result = new Promise(() => {})
      return { childId: spec.childId, name: spec.childId, result, dispose: async () => {} }
    },
    async sendMessage(parent, childId, content, options) {
      delivered.push({ parent, childId, content, options })
      /* A delivery to a cold child resumes it before the next turn. */
      if (!live.has(childId)) live.set(childId, { cancel: (cause) => cancels.push([childId, cause]) })
      return `m-${delivered.length}`
    },
  }
  /** The published child agent, with scoped registries that record contributions. */
  const published = (childId) => {
    const registered = { restrict: null, sections: {}, tools: {} }
    const actx = {
      effect: (fn) => { fn(); return () => {} },
      tools: {
        restrict: (filter) => { registered.restrict = filter; return () => {} },
        register: (definition) => { registered.tools[definition.name] = definition; return () => {} },
      },
      systemPrompt: { section: (section) => { registered.sections[section.name] = section.text; return () => {} } },
    }
    return { agent: { session: { id: childId }, ctx: actx }, registered }
  }
  /** Simulate an activation settling: the child leaves the live registry and `subagent/end` fires. */
  const end = (childId, stopReason = 'completed') => {
    live.delete(childId)
    listeners.get('subagent/end')?.({ id: childId, local: true, stopReason })
  }
  return { ctx, agents, subagents, listeners, live, starts, delivered, cancels, published, end }
}

const OPTIONS = {
  template: '模板内容',
  tools: ['read', 'grep', 'bash'],
  settings: {},
}

test('a review runs start → attach → submit → ask → rebuild → cancel against stub services', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })

    /* Start: a fresh child under the reviewed root, with the review prompt. */
    const first = await service.start({ key: 'k1', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' }, supplement: '重点看安全' })
    assert.equal(first.status, 'pending')
    assert.equal(first.pending.target, 'full')
    await assert.rejects(
      service.start({ key: 'k1', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } }),
      /正在审核中/,
    )
    assert.equal(host.starts.length, 1)
    assert.equal(host.starts[0].cwd, repo.root, 'the subagent runs in the reviewed repository, not the session directory')
    assert.equal(host.starts[0].delivery, 'caller')
    assert.match(host.starts[0].prompt[0].text, /重点看安全/)
    await assert.rejects(
      service.start({ key: 'k1', sessionId: 'session-1', root: repo.root, scope: { kind: 'commit', sha: 'deadbeef' } }),
      /no commit matches/,
    )

    /* DSH publishes the child; the service wires scope, prompts, and tools. */
    const firstChild = host.starts[0].childId
    const { agent, registered } = host.published(firstChild)
    host.listeners.get('agent/created')({ agent, source: 'startup' })
    assert.deepEqual(registered.restrict, { allow: ['read', 'grep', 'bash'] })
    assert.ok(registered.sections['dsh-review:role'] && registered.sections['dsh-review:protocol'])
    const submit = registered.tools.submit_review
    const answer = registered.tools.submit_answer
    assert.equal(submit.parameters.required[0], 'target')
    assert.deepEqual(Object.keys(answer.parameters.properties), ['answer'], 'an answer has no field that can change results')

    /* Structural failures come back as tool errors and count toward the cap. */
    let concluded = 0
    const exec = { concludeTurn: () => { concluded += 1 } }
    await assert.rejects(submit.execute({ target: 'problem' }, exec), /target 必须是 full/)
    assert.equal(service.states.get('k1').failures, 1)
    await assert.rejects(answer.execute({ answer: 'hi' }, exec), /完整审核/)
    assert.equal(service.states.get('k1').failures, 2)

    /* An accepted full submission lands, ends the turn, and clears the count. */
    const value = await submit.execute(fullPayload({
      interpretations: [{
        ...fullPayload().interpretations[0],
        blocks: [{ ...goodAnchor, note: '关键代码' }, badAnchor],
      }],
      problems: [{ ...fullPayload().problems[0], anchors: [goodAnchor, badAnchor] }],
    }), exec)
    assert.equal(value.ok, true)
    assert.equal(value.droppedAnchors.length, 2)
    assert.equal(concluded, 1)
    const done = await service.state({ key: 'k1', sessionId: 'session-1' })
    assert.equal(done.status, 'done')
    assert.equal(done.result.overall, '整体说明')
    assert.equal(done.result.interpretations[0].blocks.length, 1)
    assert.equal(done.result.interpretations[0].blocks[0].note, '关键代码')
    assert.equal(done.result.problems[0].anchors.length, 1)
    assert.equal(done.result.problems[0].suggestions.length, 2)
    assert.equal(done.stale, false)

    /* Summaries let the panel mark reviewed scopes without opening each one. */
    const listed = await service.list({ sessionId: 'session-1', root: repo.root })
    assert.deepEqual(listed, [{
      key: 'k1',
      scope: { kind: 'workspace' },
      status: 'done',
      stale: false,
      problems: done.result.problems.length,
      interpretations: done.result.interpretations.length,
    }], 'one summary per state with something to show')
    assert.deepEqual(await service.list({ sessionId: 'session-1', root: '/elsewhere' }), [], 'another repository sees nothing')
    assert.deepEqual(await service.list({ sessionId: 'session-2', root: repo.root }), [], 'another Session sees nothing')

    /* A question on one problem card uses sendMessage; DSH may cold-resume the same child. */    const asking = await service.ask({ key: 'k1', sessionId: 'session-1', target: 'problem', id: 'p1', question: '为什么？' })
    assert.equal(asking.status, 'pending')
    assert.equal(asking.qa['problem:p1'][0].answer, null)
    assert.equal(host.delivered.length, 1)
    assert.equal(host.delivered[0].childId, firstChild)
    assert.equal(host.delivered[0].parent.session.id, 'session-1')
    assert.match(host.delivered[0].content[0].text, /为什么？/)
    await answer.execute({ answer: '因为如此' }, exec)
    const answered = await service.state({ key: 'k1', sessionId: 'session-1' })
    assert.equal(answered.status, 'done')
    assert.equal(answered.qa['problem:p1'][0].answer, '因为如此')
    assert.equal(answered.result.problems[0].title, '一个具体问题', 'an answer leaves the result alone')

    /* A problem-card update is bound to its id, even if the model names another id. */
    await service.ask({ key: 'k1', sessionId: 'session-1', target: 'problem', id: 'p1', question: '重新审核这条' })
    await submit.execute({ target: 'problem', id: 'p999', problem: problemPayload('新问题标题') }, exec)
    const updated = await service.state({ key: 'k1', sessionId: 'session-1' })
    assert.equal(updated.result.problems[0].title, '新问题标题')
    assert.equal(updated.result.problems[0].severity, 'suggestion')
    assert.equal(updated.qa['problem:p1'][1].kind, 'update')
    assert.equal(updated.qa['problem:p1'][1].answer, '已更新该卡片。')

    /* The subagent can go cold; the next question still uses the same durable child. */
    host.live.clear()
    await service.ask({ key: 'k1', sessionId: 'session-1', target: 'interpretation', id: 'i1', question: '这块在做什么？' })
    assert.equal(host.starts.length, 1)
    assert.equal(host.delivered.length, 3)
    assert.equal(host.delivered.at(-1).childId, firstChild)
    assert.match(host.delivered.at(-1).content[0].text, /这块在做什么？/)
    const second = host.published(firstChild)
    host.listeners.get('agent/created')({ agent: second.agent, source: 'resume' })
    assert.ok(second.registered.tools.submit_review)

    /* Cancel keeps results, marks the open question, and stops the turn. */
    const cancelled = service.cancelRequest('k1', 'session-1')
    assert.equal(cancelled.status, 'done')
    assert.equal(cancelled.result.problems[0].title, '新问题标题')
    assert.equal(cancelled.qa['interpretation:i1'][0].answer, '已取消。')
    assert.equal(host.cancels.length, 1)
    assert.deepEqual(host.cancels[0], [firstChild, { kind: 'user' }], 'DSH expects a structured cancel cause')

    /* The diff moved: the stored result is stale, and code changing during a
       request makes its submission refused. */
    const reviewed = 'one\nTWO\nthree\nfour\n'
    await writeFile(join(repo.root, 'app.js'), 'changed again\n')
    assert.equal((await service.state({ key: 'k1', sessionId: 'session-1' })).stale, true)
    await assert.rejects(
      service.ask({ key: 'k1', sessionId: 'session-1', target: 'problem', id: 'p1', question: 'q' }),
      /请重新审核/,
      'a stale result cannot be used as the base of a partial update',
    )
    await writeFile(join(repo.root, 'app.js'), reviewed)
    await service.ask({ key: 'k1', sessionId: 'session-1', target: 'problem', id: 'p1', question: 'q' })
    await writeFile(join(repo.root, 'app.js'), 'changed once more\n')
    const resumed = second.registered.tools.submit_review
    await assert.rejects(resumed.execute({ target: 'problem', problem: problemPayload('x') }, exec), /代码发生了变化/)
    assert.equal(service.states.get('k1').error, '审核期间代码发生了变化，本次结果已丢弃，请重新审核')
    assert.equal(service.states.get('k1').pending, null)

    /* Too many structural failures fail the request instead of looping forever. */
    await service.start({ key: 'k2', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const thirdHost = host.published(host.starts.at(-1).childId)
    host.listeners.get('agent/created')({ agent: thirdHost.agent, source: 'startup' })
    const third = thirdHost.registered.tools.submit_review
    for (let attempt = 1; attempt < MAX_FAILURES; attempt += 1) {
      await assert.rejects(third.execute({ target: 'problem' }, exec), new RegExp(`第 ${attempt} 次`))
    }
    await assert.rejects(third.execute({ target: 'problem' }, exec), /已达失败上限/)
    assert.equal(service.states.get('k2').pending, null)
    assert.match(service.states.get('k2').error, /连续 3 次/)
    assert.equal((await service.state({ key: 'k2', sessionId: 'session-1' })).status, 'error')

    /* A turn that ends without any accepted submission fails; unknown keys are idle. */
    await writeFile(join(repo.root, 'app.js'), reviewed)
    await service.start({ key: 'k3', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    host.end(host.starts.at(-1).childId, 'aborted')
    assert.equal(service.states.get('k3').error, '审核已中止')
    assert.equal((await service.state({ key: 'k3', sessionId: 'session-1' })).status, 'error')
    await service.start({ key: 'k4', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const fourthHost = host.published(host.starts.at(-1).childId)
    host.listeners.get('agent/created')({ agent: fourthHost.agent, source: 'startup' })
    await fourthHost.registered.tools.submit_review.execute(fullPayload({ overall: '保留结果' }), exec)
    host.end(host.starts.at(-1).childId, 'aborted')
    assert.equal((await service.state({ key: 'k4', sessionId: 'session-1' })).result.overall, '保留结果')
    assert.equal(service.states.get('k4').error, null)
    assert.equal((await service.state({ key: 'k4', sessionId: 'session-1' })).status, 'done')
    assert.equal((await service.state({ key: 'nope', sessionId: 'session-1' })).status, 'idle')
    await assert.rejects(service.ask({ key: 'nope', sessionId: 'session-1', target: 'problem', id: 'p1', question: 'q' }), /还没有审核结果/)
    assert.ok(host.cancels.length > 0 && host.cancels.every(([, cause]) => cause?.kind === 'user'))
  } finally {
    await repo.dispose()
  }
})

test('a review turn that ends in error reports the provider message from the child session', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const childEvents = []
    host.ctx.sessions = { get: (id) => (host.starts.length > 0 && id === host.starts.at(-1).childId ? { snapshotEvents: () => childEvents } : undefined) }
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    const started = await service.start({ key: 'k', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    assert.equal(started.status, 'pending')
    const childId = host.starts.at(-1).childId
    childEvents.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '503: {"code":"no_healthy_account"}' } } } })
    host.end(childId, 'error')
    const failed = await service.state({ key: 'k', sessionId: 'session-1' })
    assert.equal(failed.status, 'error')
    assert.equal(failed.result, null)
    assert.match(failed.error, /审核 subagent 以 error 结束/)
    assert.match(failed.error, /no_healthy_account/, 'the provider message is kept, not just the stop reason')
    const listed = await service.list({ sessionId: 'session-1', root: repo.root })
    assert.equal(listed.length, 1, 'a failed first review is listed so its error can be reopened')
    assert.equal(listed[0].status, 'error')
    assert.equal(listed[0].scope.kind, 'workspace')
    /* Retrying from the error state reuses that subagent: the retry message
       goes to the existing child, and no new activation is started. */
    const startsBefore = host.starts.length
    const again = await service.start({ key: 'k', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' }, supplement: '只看安全' })
    assert.equal(again.status, 'pending')
    assert.equal(again.error, null)
    assert.equal(host.starts.length, startsBefore, 'no new subagent is spawned')
    assert.equal(host.delivered.length, 1, 'the retry message goes to the existing child')
    assert.equal(host.delivered[0].childId, childId)
    assert.match(host.delivered[0].content[0].text, /错误中断/)
    assert.match(host.delivered[0].content[0].text, /只看安全/, 'a supplement typed for the retry is sent with it')

    /* DSH cold-resumes the child; attach() puts the review tools back and the retry can submit. */
    const resumed = host.published(childId)
    host.listeners.get('agent/created')({ agent: resumed.agent, source: 'resume' })
    const exec = { concludeTurn: () => {} }
    await resumed.registered.tools.submit_review.execute(fullPayload({ overall: '重试后的结果' }), exec)
    const done = await service.state({ key: 'k', sessionId: 'session-1' })
    assert.equal(done.status, 'done')
    assert.equal(done.result.overall, '重试后的结果')
  } finally {
    await repo.dispose()
  }
})

test('a retry whose child cannot be resumed falls back to a fresh subagent on the next attempt', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    const start = { key: 'k', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } }
    await service.start(start)
    const childId = host.starts.at(-1).childId
    host.end(childId, 'error')
    const realSend = host.subagents.sendMessage
    host.subagents.sendMessage = async () => { throw new Error('child session is gone') }
    await assert.rejects(service.start(start), /child session is gone/)
    const failed = await service.state({ key: 'k', sessionId: 'session-1' })
    assert.equal(failed.status, 'error')
    host.subagents.sendMessage = realSend
    const fresh = await service.start(start)
    assert.equal(fresh.status, 'pending')
    assert.equal(host.starts.length, 2, 'the next attempt spawns a fresh child')
    assert.notEqual(host.starts.at(-1).childId, childId)
    assert.equal(host.delivered.length, 0, 'no message goes to the abandoned child')
  } finally {
    await repo.dispose()
  }
})

test('failed or cancelled full re-reviews keep the completed result and Q&A', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    const start = { key: 'keep', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } }
    await service.start(start)
    const firstId = host.starts.at(-1).childId
    const first = host.published(firstId)
    host.listeners.get('agent/created')({ agent: first.agent, source: 'startup' })
    const exec = { concludeTurn: () => {} }
    await first.registered.tools.submit_review.execute(fullPayload({
      overall: '旧结果',
      interpretations: [{ ...fullPayload().interpretations[0], title: '旧解读' }],
      problems: [{ ...fullPayload().problems[0], title: '旧问题' }],
    }), exec)
    await service.ask({ key: 'keep', sessionId: 'session-1', target: 'interpretation', id: 'i1', question: '旧问题' })
    await first.registered.tools.submit_answer.execute({ answer: '旧回答' }, exec)

    /* The activation is refused before the replacement child exists. */
    const realStart = host.subagents.startActivation
    host.subagents.startActivation = async () => {
      throw Object.assign(new Error('subagent capacity reached'), { code: 'ACTIVATION_LIMIT_REACHED' })
    }
    await assert.rejects(service.start(start), /subagent capacity reached/)
    let kept = await service.state({ key: 'keep', sessionId: 'session-1' })
    assert.equal(kept.result.overall, '旧结果')
    assert.equal(kept.result.interpretations[0].title, '旧解读')
    assert.equal(kept.qa['interpretation:i1'][0].answer, '旧回答')
    assert.match(kept.error, /subagent capacity reached/)
    host.subagents.startActivation = realStart

    /* The replacement starts but ends without submitting anything. */
    await service.start(start)
    const secondId = host.starts.at(-1).childId
    host.end(secondId, 'completed')
    kept = await service.state({ key: 'keep', sessionId: 'session-1' })
    assert.equal(kept.status, 'done')
    assert.equal(kept.result.overall, '旧结果')
    assert.equal(kept.qa['interpretation:i1'][0].answer, '旧回答')
    assert.match(kept.error, /没有调用审核工具/)

    /* Cancelling a running replacement restores the previous review too. */
    await service.start(start)
    const cancelled = service.cancelRequest('keep', 'session-1')
    assert.equal(cancelled.result.overall, '旧结果')
    assert.equal(cancelled.result.interpretations[0].title, '旧解读')
    assert.equal(cancelled.qa['interpretation:i1'][0].answer, '旧回答')
  } finally {
    await repo.dispose()
  }
})

test('a problem handling choice is sent to the review subagent and recorded on that card', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    await service.start({ key: 'fb', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const childId = host.starts.at(-1).childId
    const child = host.published(childId)
    host.listeners.get('agent/created')({ agent: child.agent, source: 'startup' })
    const exec = { concludeTurn: () => {} }
    await child.registered.tools.submit_review.execute(fullPayload(), exec)

    await assert.rejects(
      service.feedback({ key: 'fb', sessionId: 'session-1', problemId: 'p1' }),
      /请选择建议或填写处理方式/,
    )
    await assert.rejects(
      service.feedback({ key: 'fb', sessionId: 'session-1', problemId: 'p1', suggestionId: 'missing', note: '' }),
      /找不到指定的处理建议/,
    )
    const pending = await service.feedback({
      key: 'fb', sessionId: 'session-1', problemId: 'p1', suggestionId: 's1', note: '顺便补测试',
    })
    assert.equal(pending.status, 'pending')
    assert.equal(pending.pending.target, 'problem')
    assert.equal(pending.qa['problem:p1'][0].kind, 'feedback')
    assert.equal(pending.qa['problem:p1'][0].answer, null)
    assert.match(pending.qa['problem:p1'][0].question, /处理方式：修复方案/)
    assert.match(host.delivered.at(-1).content[0].text, /用户选择建议「修复方案」/)
    assert.match(host.delivered.at(-1).content[0].text, /顺便补测试/)
    await child.registered.tools.submit_answer.execute({ answer: '这条建议可行，按该方式处理。' }, exec)
    const answered = await service.state({ key: 'fb', sessionId: 'session-1' })
    assert.equal(answered.status, 'done')
    assert.equal(answered.qa['problem:p1'][0].answer, '这条建议可行，按该方式处理。')
    assert.equal(answered.result.problems[0].title, '一个具体问题', 'feedback answers do not rewrite the card')

    /* Custom handling without a preset suggestion is allowed. */
    await service.feedback({
      key: 'fb', sessionId: 'session-1', problemId: 'p1', note: '我先不改，准备补一条说明',
    })
    assert.match((await service.state({ key: 'fb', sessionId: 'session-1' })).qa['problem:p1'][1].question, /我先不改/)
  } finally {
    await repo.dispose()
  }
})

test('the overall thread can answer a question or submit a whole-review update', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    await service.start({ key: 'overall', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const childId = host.starts.at(-1).childId
    const child = host.published(childId)
    host.listeners.get('agent/created')({ agent: child.agent, source: 'startup' })
    const exec = { concludeTurn: () => {} }
    await child.registered.tools.submit_review.execute(fullPayload({ overall: '旧整体' }), exec)

    /* A whole-review question takes no card id and is answered in the overall thread. */
    const asked = await service.ask({ key: 'overall', sessionId: 'session-1', target: 'overall', id: '', question: '整体风险？' })
    assert.equal(asked.status, 'pending')
    assert.equal(asked.qa.overall[0].question, '整体风险？')
    assert.match(host.delivered.at(-1).content[0].text, /整体结果/)
    await child.registered.tools.submit_answer.execute({ answer: '风险集中在这里' }, exec)
    const answered = await service.state({ key: 'overall', sessionId: 'session-1' })
    assert.equal(answered.qa.overall[0].answer, '风险集中在这里')

    /* Asking for a re-review lets the model submit a complete new result (target full). */
    await service.ask({ key: 'overall', sessionId: 'session-1', target: 'overall', id: '', question: '重新审核，增加风险方面的审核' })
    await child.registered.tools.submit_review.execute(fullPayload({ overall: '新整体' }), exec)
    const updated = await service.state({ key: 'overall', sessionId: 'session-1' })
    assert.equal(updated.result.overall, '新整体')
    assert.equal(updated.qa.overall[1].kind, 'update')
    assert.equal(updated.qa.overall[1].answer, '已更新审核结果。')
  } finally {
    await repo.dispose()
  }
})

test('a stale overall chat refreshes the snapshot so the model can submit a new full result', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    await service.start({ key: 'overall-stale', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const childId = host.starts.at(-1).childId
    const child = host.published(childId)
    host.listeners.get('agent/created')({ agent: child.agent, source: 'startup' })
    const exec = { concludeTurn: () => {} }
    await child.registered.tools.submit_review.execute(fullPayload({ overall: '旧整体' }), exec)

    /* The code moves after the review: a card chat would be refused, the overall thread is not. */
    await writeFile(join(repo.root, 'app.js'), 'one\nTWO\nthree\nfour\nfive\n')
    await assert.rejects(
      service.ask({ key: 'overall-stale', sessionId: 'session-1', target: 'problem', id: 'p1', question: '这里呢？' }),
      /请重新审核/,
    )
    const asked = await service.ask({ key: 'overall-stale', sessionId: 'session-1', target: 'overall', id: '', question: '重新审核' })
    assert.equal(asked.status, 'pending')
    assert.equal(asked.stale, true, 'an answer-only request would leave it stale')
    await child.registered.tools.submit_review.execute(fullPayload({ overall: '新整体' }), exec)
    const updated = await service.state({ key: 'overall-stale', sessionId: 'session-1' })
    assert.equal(updated.result.overall, '新整体')
    assert.equal(updated.stale, false)
    assert.equal(updated.qa.overall[0].kind, 'update')
  } finally {
    await repo.dispose()
  }
})

test('a review key is private to the Session that created it', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    const getAgent = host.agents.get
    host.agents.get = (id) => id === 'session-2' ? { session: { id: 'session-2' } } : getAgent(id)
    await service.start({ key: 'private', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })

    assert.equal((await service.state({ key: 'private', sessionId: 'session-2' })).status, 'idle')
    assert.equal(service.cancelRequest('private', 'session-2').status, 'idle')
    assert.equal(host.cancels.length, 0)
    await assert.rejects(
      service.ask({ key: 'private', sessionId: 'session-2', target: 'problem', id: 'p1', question: '偷看' }),
      /还没有审核结果/,
    )
    await assert.rejects(
      service.start({ key: 'private', sessionId: 'session-2', root: repo.root, scope: { kind: 'workspace' } }),
      /another Session or repository/,
    )
    assert.equal((await service.state({ key: 'private', sessionId: 'session-1' })).status, 'pending')
  } finally {
    await repo.dispose()
  }
})

test('overlapping starts for one key accept only one activation', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    const start = { key: 'once', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } }
    const results = await Promise.allSettled([service.start(start), service.start(start)])
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1)
    assert.match(String(results.find((result) => result.status === 'rejected').reason), /正在审核中/)
    assert.equal(host.starts.length, 1, 'only one review subagent is activated')
    assert.equal((await service.state({ key: 'once', sessionId: 'session-1' })).status, 'pending')
  } finally {
    await repo.dispose()
  }
})

test('a clean merge commit is reviewed against its first parent', async () => {
  const repo = await repository()
  try {
    await git(repo.root, ['checkout', '--quiet', '-b', 'feature'])
    await writeFile(join(repo.root, 'feature.js'), 'merged\n')
    await git(repo.root, ['add', '.'])
    await git(repo.root, ['commit', '--quiet', '-m', 'feature'])
    await git(repo.root, ['checkout', '--quiet', 'main'])
    await writeFile(join(repo.root, 'main.js'), 'main\n')
    await git(repo.root, ['add', '.'])
    await git(repo.root, ['commit', '--quiet', '-m', 'main'])
    await git(repo.root, ['merge', '--quiet', '--no-ff', '--no-edit', 'feature'])
    const sha = (await git(repo.root, ['rev-parse', 'HEAD'])).trim()
    const { files, text } = await scopeDiff(repo.root, { kind: 'commit', sha }, {})
    assert.ok(files.some((file) => file.path === 'feature.js'), 'the merged feature file is visible')
    assert.match(text, /merged/)

    const rootSha = (await git(repo.root, ['rev-list', '--max-parents=0', 'HEAD'])).trim()
    const root = await scopeDiff(repo.root, { kind: 'commit', sha: rootSha }, {})
    assert.ok(root.files.some((file) => file.path === 'app.js'), 'a root commit compares against the empty tree')
  } finally {
    await repo.dispose()
  }
})

test('a review subagent settlement notice is dropped from the owning conversation', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    await service.start({ key: 'notice', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const childId = host.starts[0].childId
    const removed = []
    const owner = { inbox: { remove: (id) => { removed.push(id); return true } } }
    const inserted = host.listeners.get('agent/inbox/inserted')
    inserted({ agent: owner, message: { id: 'n1', source: { kind: 'subagent-settled', senderSessionId: childId } } })
    assert.deepEqual(removed, ['n1'], 'the review child settlement notice is removed')
    inserted({ agent: owner, message: { id: 'n2', source: { kind: 'subagent-settled', senderSessionId: 'another-child' } } })
    inserted({ agent: owner, message: { id: 'n3', source: { kind: 'user' } } })
    assert.deepEqual(removed, ['n1'], 'other agents’ notices and ordinary messages stay')
  } finally {
    await repo.dispose()
  }
})

test('a disposed Session releases the reviews it owned', async () => {
  const repo = await repository()
  const host = stubHost()
  try {
    const service = new ReviewService({ ctx: host.ctx, agents: host.agents, subagents: host.subagents, options: () => OPTIONS })
    await service.start({ key: 'gone', sessionId: 'session-1', root: repo.root, scope: { kind: 'workspace' } })
    const childId = host.starts[0].childId
    assert.equal(service.states.size, 1)
    assert.ok(service.children.has(childId))
    host.listeners.get('session/disposed')({ id: 'session-1' })
    assert.equal(service.states.size, 0)
    assert.equal(service.children.size, 0)
    assert.equal((await service.state({ key: 'gone', sessionId: 'session-1' })).status, 'idle')
  } finally {
    await repo.dispose()
  }
})

test('ReviewError is a GitError so routes answer with its stable code', () => {
  const error = new ReviewError('bad-key', 'nope', { x: 1 })
  assert.equal(error.code, 'bad-key')
  assert.equal(error.detail.x, 1)
})
