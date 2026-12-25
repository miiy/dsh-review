/**
 * AI review: the Host half.
 *
 * Two layers live here. The pure layer builds the line index of a diff,
 * validates and normalizes what the model submits, and assembles prompts; it
 * has no dependencies on the running Host and is what the tests cover. The
 * `ReviewService` layer owns the review
 * subagents: it starts one per review key with the reviewed repository as
 * its `cwd`, registers `submit_review` / `submit_answer` on the child's own
 * scope when DSH publishes it (`agent/created`, which also fires on cold
 * resume), validates every submission against the Host-side diff, and keeps
 * the results, Q&A threads, and pending state per key.
 *
 * Nothing here writes to the current Session: the child is started with
 * `delivery: 'caller'`, so only this service reads its result.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GitError, assertRef, diffAgainstEmpty, git, parsePatch, parseStatus, scopeDiffArgs } from './git.js'

/** A request the review service refuses; `code` is stable and client-visible. */
export class ReviewError extends GitError {}

/** Where the editable review template ships. */
const TEMPLATE_FILE = join(dirname(fileURLToPath(import.meta.url)), 'docs', 'review-prompt.md')

/** The default template; a user override replaces it whole. */
export const DEFAULT_TEMPLATE = readFileSync(TEMPLATE_FILE, 'utf8')

/** Fixed trigger sentence; the first line of every review request. */
export const TRIGGER = '请审核当前仓库和比较范围内的改动：先给出解读，让读者看懂代码，再给出审核发现，并通过审核工具提交结果。'

/** Inherited tools a review subagent may keep. `bash` stays because git runs through it. */
export const READONLY_TOOLS = ['read', 'read_image', 'glob', 'grep', 'bash']

/** Submissions a single request may reject before the request fails. */
export const MAX_FAILURES = 3

/** System prompt sections fixed by the Host; the editable template travels as user content. */
export const SYSTEM_ROLE = [
  '你是只读的代码审核 subagent。只能用只读工具查看仓库：不要修改、创建或删除任何文件，不要改变 git 状态。',
  '最终结果必须通过审核工具提交；不要在回答里输出 LGTM / Request changes 等最终审批结论。',
].join('\n')

export const SYSTEM_PROTOCOL = [
  '提交规则：首次审核、完整重审或整体更新调用 `submit_review`，`target` 为 `full`，提交 `overall`、解读卡 `interpretations` 和问题卡 `problems`（整表替换）。局部更新用 `target: "interpretation"` 加 `interpretation`，或 `target: "problem"` 加 `problem`：按 `id` upsert —— 沿用已有 id 是更新那张卡，给一个新 id 就是插入一张新卡。`target` 必须与本次请求一致。',
  '解读卡表示一个功能区域，可包含多个文件中的多个代码块；问题卡只表示一个问题，必须有主 anchor、影响与依据，可给出多个互斥的处理建议。',
  '回答用户的提问或确认处理反馈用 `submit_answer`，它不会改动解读卡或问题卡。',
  '每个 anchor 使用仓库内相对路径 `path`、`side`（`old` / `new`）和起止行号 `startLine` / `endLine`，只能引用当前范围 diff 内可见的行。',
  '工具返回错误时，在同一轮里按错误说明修正后重新调用同一个工具。',
  '这些固定规则优先于用户模板中的相反描述。',
].join('\n')

/**
 * Options for a review request: which template, tools, and git bounds apply.
 * @typedef {object} ReviewOptions
 * @property {string} template - the effective template.
 * @property {string[]} tools - inherited tools the subagent may keep.
 * @property {object} settings - git command bounds.
 */

/**
 * Read the user's override for one prompt field, falling back to a default.
 * Volatile schemastery fields are references read with `.get()`; plain
 * values pass through, so tests can hand either shape.
 * @param {unknown} field - configured value or reference.
 * @param {string} fallback - the default.
 * @returns {string} the effective text.
 */
export function promptField(field, fallback) {
  const value = typeof field?.get === 'function' ? field.get() : field
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

/**
 * Parse one scope descriptor.
 * @param {unknown} scope - `{ kind: 'workspace' }`, `{ kind: 'commit', sha }`, or `{ kind: 'range', base, head }`.
 * @returns {{kind: string, sha?: string, base?: string, head?: string}} the scope.
 * @throws {ReviewError} `bad-scope` for anything else.
 */
export function parseScope(scope) {
  if (scope === null || typeof scope !== 'object') throw new ReviewError('bad-scope', 'the request did not name a review scope')
  if (scope.kind === 'workspace') return { kind: 'workspace' }
  if (scope.kind === 'commit') {
    if (typeof scope.sha !== 'string' || scope.sha === '') throw new ReviewError('bad-scope', 'a commit scope needs sha')
    return { kind: 'commit', sha: assertRef(scope.sha) }
  }
  if (scope.kind === 'range') {
    if (typeof scope.base !== 'string' || scope.base === '' || typeof scope.head !== 'string' || scope.head === '') {
      throw new ReviewError('bad-scope', 'a range scope needs base and head')
    }
    return { kind: 'range', base: assertRef(scope.base), head: assertRef(scope.head) }
  }
  throw new ReviewError('bad-scope', `unknown review scope: ${String(scope.kind)}`)
}

/**
 * The Host-side diff of one review scope, including untracked files for the
 * workspace. It feeds the line index, the digest, and nothing else: the
 * model reads the diff itself.
 * @param {string} root - repository root.
 * @param {object} scope - parsed scope.
 * @param {object} settings - command bounds.
 * @returns {Promise<{files: object[], text: string, label: string, scope: object}>} parsed files, raw text, and the scope with full shas.
 */
export async function scopeDiff(root, scope, settings) {
  const { args, scope: resolved } = await scopeDiffArgs(root, scope, settings)
  let text = await git(root, args, settings)
  const files = parsePatch(text)
  /* The workspace also covers untracked files, which have no index entry
     and are compared against an empty side. */
  if (resolved.kind === 'workspace') {
    const porcelain = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], settings)
    for (const path of parseStatus(porcelain).untracked.map((entry) => entry.path)) {
      const patch = await diffAgainstEmpty(root, path, settings)
      text += `\n${patch}`
      files.push(...parsePatch(patch))
      if (settings.maxBytes !== undefined && Buffer.byteLength(text) > settings.maxBytes) {
        throw new ReviewError('output-too-large', `the review diff exceeded ${settings.maxBytes} bytes`)
      }
    }
  }
  return { files, text, label: scopeLabel(resolved), scope: resolved }
}

/** The scope as the model reads it in 审核范围. */
function scopeLabel(scope) {
  if (scope.kind === 'workspace') return '工作区（HEAD ↔ 工作区，包含已暂存、未暂存和未跟踪文件）'
  if (scope.kind === 'commit') return `提交 ${scope.sha.slice(0, 7)}（父提交 ↔ 该提交）`
  return `分支 ${scope.base}...${scope.head}（基线 ↔ 分支头）`
}

/**
 * SHA-256 of the raw diff text; the Host-computed staleness token.
 * @param {string} text - raw diff text.
 * @returns {string} hex digest.
 */
export function digestOf(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Which line numbers each side of each path shows in the diff.
 * @param {object[]} files - parsed patch files.
 * @returns {Map<string, {new: Set<number>, old: Set<number>}>} path → side → lines.
 */
export function buildLineIndex(files) {
  const index = new Map()
  const side = (path, name) => {
    let entry = index.get(path)
    if (entry === undefined) {
      entry = { new: new Set(), old: new Set() }
      index.set(path, entry)
    }
    return entry[name]
  }
  for (const file of files) {
    const newPath = file.path
    const oldPath = file.oldPath ?? file.path
    for (const hunk of file.hunks) {
      for (const row of hunk.lines) {
        if (row.kind === 'add') side(newPath, 'new').add(row.newNo)
        else if (row.kind === 'del') side(oldPath, 'old').add(row.oldNo)
        else if (row.kind === 'ctx') {
          side(newPath, 'new').add(row.newNo)
          side(oldPath, 'old').add(row.oldNo)
        }
      }
    }
  }
  return index
}

/**
 * Check one anchor against the line index. Anchors are only ever dropped,
 * never repaired: no path fixing, no line clamping.
 * @param {unknown} anchor - `{ path, side, startLine, endLine }`.
 * @param {Map} index - line index of the current diff.
 * @returns {{ok: true, anchor: object} | {ok: false, reason: string}} the outcome.
 */
export function checkAnchor(anchor, index) {
  if (anchor === null || typeof anchor !== 'object') return { ok: false, reason: 'anchor 不是对象' }
  const { path, side: anchorSide, startLine, endLine } = anchor
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.startsWith('..')) {
    return { ok: false, reason: 'path 必须是仓库内相对路径' }
  }
  if (anchorSide !== 'old' && anchorSide !== 'new') return { ok: false, reason: 'side 必须是 old 或 new' }
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
    return { ok: false, reason: '行号必须是正整数且 startLine ≤ endLine' }
  }
  const lines = index.get(path)?.[anchorSide]
  if (lines === undefined) return { ok: false, reason: `路径 ${path} 不在当前 diff 的 ${anchorSide} 侧` }
  for (let line = startLine; line <= endLine; line += 1) {
    if (!lines.has(line)) return { ok: false, reason: `${path}:${anchorSide}:${line} 不在当前 diff 可见的行里` }
  }
  return { ok: true, anchor: { path, side: anchorSide, startLine, endLine } }
}

/** Keep valid anchors, list the dropped ones. */
function filterAnchors(anchors, index, dropped, where) {
  if (anchors === undefined) return undefined
  if (!Array.isArray(anchors)) {
    dropped.push({ where, reason: 'anchors 不是数组' })
    return []
  }
  const kept = []
  for (const anchor of anchors) {
    const checked = checkAnchor(anchor, index)
    if (checked.ok) kept.push(checked.anchor)
    else dropped.push({ where, reason: checked.reason })
  }
  return kept
}

const SEVERITIES = ['required', 'suggestion', 'question']

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeId(value, where) {
  const id = text(value)
  if (id === '' || id.length > 160 || /[\u0000-\u001f]/.test(id)) {
    throw new ReviewError('bad-submission', `${where}.id 必须是非空的稳定字符串（不超过 160 字符）`)
  }
  return id
}

/**
 * Normalize one interpretation card's code blocks. Invalid blocks are dropped;
 * the card must still contain at least one valid block to be useful.
 * @param {unknown} rawBlocks - submitted code blocks.
 * @param {string} where - field path for messages.
 * @param {Map} lineIndex - line index of the current diff.
 * @param {object[]} dropped - collects dropped anchors.
 * @returns {object[]} normalized blocks.
 */
function normalizeBlocks(rawBlocks, where, lineIndex, dropped) {
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
    throw new ReviewError('bad-submission', `${where} 至少要有一个代码块`)
  }
  const blocks = []
  for (const raw of rawBlocks) {
    if (raw === null || typeof raw !== 'object') throw new ReviewError('bad-submission', `${where} 的代码块不是对象`)
    const checked = checkAnchor(raw, lineIndex)
    if (!checked.ok) {
      dropped.push({ where, reason: checked.reason })
      continue
    }
    const block = { ...checked.anchor }
    const note = text(raw.note)
    if (note !== '') block.note = note
    blocks.push(block)
  }
  if (blocks.length === 0) {
    throw new ReviewError('bad-submission', `${where} 没有有效的代码块，至少保留一个可定位的代码块`)
  }
  return blocks
}

/** Normalize one interpretation card (a functional change area). */
export function normalizeInterpretation(raw, where, lineIndex, dropped) {
  if (raw === null || typeof raw !== 'object') throw new ReviewError('bad-submission', `${where} 不是对象`)
  const id = normalizeId(raw.id, where)
  const title = text(raw.title)
  const intent = text(raw.intent)
  if (title === '') throw new ReviewError('bad-submission', `${where}.title 不能为空`)
  if (intent === '') throw new ReviewError('bad-submission', `${where}.intent 不能为空`)
  const interpretation = { id, title, intent }
  const before = text(raw.before)
  const after = text(raw.after)
  if (before !== '') interpretation.before = before
  if (after !== '') interpretation.after = after
  interpretation.blocks = normalizeBlocks(raw.blocks, `${where}.blocks`, lineIndex, dropped)
  return interpretation
}

/** Normalize one problem's suggested handling options. */
function normalizeSuggestions(rawSuggestions, where) {
  if (rawSuggestions === undefined) return []
  if (!Array.isArray(rawSuggestions)) throw new ReviewError('bad-submission', `${where} 不是数组`)
  if (rawSuggestions.length > 5) throw new ReviewError('bad-submission', `${where} 最多 5 个建议`)
  const ids = new Set()
  return rawSuggestions.map((raw, index) => {
    const at = `${where}[${index}]`
    if (raw === null || typeof raw !== 'object') throw new ReviewError('bad-submission', `${at} 不是对象`)
    const id = normalizeId(raw.id, at)
    if (ids.has(id)) throw new ReviewError('bad-submission', `${at}.id 重复`)
    ids.add(id)
    const title = text(raw.title)
    if (title === '') throw new ReviewError('bad-submission', `${at}.title 不能为空`)
    const suggestion = { id, title }
    const detail = text(raw.detail)
    const tradeoff = text(raw.tradeoff)
    if (detail !== '') suggestion.detail = detail
    if (tradeoff !== '') suggestion.tradeoff = tradeoff
    if (raw.recommended === true) suggestion.recommended = true
    return suggestion
  })
}

/** Normalize one problem card. At least one valid anchor is mandatory. */
export function normalizeProblem(raw, where, lineIndex, dropped) {
  if (raw === null || typeof raw !== 'object') throw new ReviewError('bad-submission', `${where} 不是对象`)
  const id = normalizeId(raw.id, where)
  if (!SEVERITIES.includes(raw.severity)) {
    throw new ReviewError('bad-submission', `${where}.severity 必须是 required / suggestion / question`)
  }
  const title = text(raw.title)
  const impact = text(raw.impact)
  const evidence = text(raw.evidence)
  if (title === '') throw new ReviewError('bad-submission', `${where}.title 不能为空`)
  if (impact === '') throw new ReviewError('bad-submission', `${where}.impact 不能为空`)
  if (evidence === '') throw new ReviewError('bad-submission', `${where}.evidence 不能为空`)
  if (raw.anchors === undefined) throw new ReviewError('bad-submission', `${where}.anchors 至少要有一个 anchor`)
  const anchors = filterAnchors(raw.anchors, lineIndex, dropped, `${where}.anchors`) ?? []
  if (anchors.length === 0) throw new ReviewError('bad-submission', `${where} 没有有效的 anchor，至少保留一个可定位的代码位置`)
  return {
    id,
    severity: raw.severity,
    title,
    impact,
    evidence,
    /* The first anchor is the problem's primary target. */
    anchors,
    suggestions: normalizeSuggestions(raw.suggestions, `${where}.suggestions`),
  }
}

/**
 * Validate and normalize one `submit_review` call against the request it
 * answers. Structural problems throw; anchor problems only trim.
 * @param {unknown} args - the tool arguments.
 * @param {{target: string}} pending - the target the Host bound to this request.
 * @param {Map} lineIndex - line index of the current diff.
 * @returns {{kind: string, dropped: object[]}} the accepted submission.
 * @throws {ReviewError} `bad-submission` for a structural failure.
 */
export function normalizeSubmission(args, pending, lineIndex) {
  if (args === null || typeof args !== 'object') throw new ReviewError('bad-submission', '参数不是对象')
  if (args.target !== pending.target) {
    throw new ReviewError('bad-submission', `target 必须是 ${pending.target}，与本次请求一致`)
  }
  const dropped = []
  if (args.target === 'interpretation') {
    const interpretation = normalizeInterpretation(args.interpretation, 'interpretation', lineIndex, dropped)
    return { kind: 'interpretation', id: interpretation.id, interpretation, dropped }
  }
  if (args.target === 'problem') {
    const problem = normalizeProblem(args.problem, 'problem', lineIndex, dropped)
    return { kind: 'problem', id: problem.id, problem, dropped }
  }
  const overall = text(args.overall)
  if (overall === '') throw new ReviewError('bad-submission', 'overall 不能为空')
  if (!Array.isArray(args.interpretations) || args.interpretations.length === 0) {
    throw new ReviewError('bad-submission', 'interpretations 不能为空')
  }
  const interpretations = args.interpretations.map((raw, index) => normalizeInterpretation(raw, `interpretations[${index}]`, lineIndex, dropped))
  const seenInterpretationIds = new Set()
  for (const interpretation of interpretations) {
    if (seenInterpretationIds.has(interpretation.id)) throw new ReviewError('bad-submission', `解读卡 id 重复：${interpretation.id}`)
    seenInterpretationIds.add(interpretation.id)
  }
  const rawProblems = args.problems === undefined ? [] : args.problems
  if (!Array.isArray(rawProblems)) throw new ReviewError('bad-submission', 'problems 不是数组')
  const problems = rawProblems.map((raw, index) => normalizeProblem(raw, `problems[${index}]`, lineIndex, dropped))
  const problemIds = new Set()
  for (const problem of problems) {
    if (problemIds.has(problem.id)) throw new ReviewError('bad-submission', `问题卡 id 重复：${problem.id}`)
    problemIds.add(problem.id)
  }
  return { kind: 'full', overall, interpretations, problems, dropped }
}

/**
 * The first message a review subagent receives.
 * @param {object} input - repository, scope label, template, supplement.
 * @returns {string} the message text.
 */
export function buildReviewPrompt({ root, label, template, supplement }) {
  const lines = [TRIGGER, '', `仓库目录：${root}`, `审核范围：${label}`, '', template.trim()]
  const extra = text(supplement)
  if (extra !== '') lines.push('', '补充要求：', extra)
  return lines.join('\n')
}

/**
 * The message a retry of a failed first review carries to the same subagent.
 * Its Session already holds the original review prompt, the scope, and the
 * tools attach() re-registers when the child is resumed; the retry only has
 * to say that the previous request was interrupted and must be completed.
 * @param {object} input - optional supplement typed for the retry.
 * @returns {string} the message text.
 */
export function buildRetryPrompt({ supplement }) {
  const lines = [
    '上一次审核请求因错误中断，没有提交结果。',
    '请按本会话中已有的审核要求与审核范围，重新检查需要确认的 diff 和上下文，然后调用 `submit_review`、target 为 `full` 提交完整结果（overall、interpretations、problems）。',
  ]
  const extra = text(supplement)
  if (extra !== '') lines.push('', '补充要求：', extra)
  return lines.join('\n')
}

/**
 * The message a follow-up question or update request carries.
 * @param {object} input - target and question.
 * @returns {string} the message text.
 */
export function buildAskPrompt({ target, question, dropped = [] }) {
  const noun = target.kind === 'problem' ? '问题卡' : '解读卡'
  const where = `${noun}「${target.title}」（id: ${target.id}）`
  const lines = [
    `用户在「${where}」下继续追问或提出修改要求。`,
    `如果这是提问，用 \`submit_answer\` 回答；如果要修改或新增该${noun}，用 \`submit_review\`、target 为 \`${target.kind}\`：沿用原 id 更新当前${noun}，或给一个新 id 插入一张新${noun}，都必须提交完整卡片。`,
  ]
  if (Array.isArray(dropped) && dropped.length > 0) {
    lines.push('', '上一次提交丢弃了以下无效的 anchors；不要再次引用它们，必要时读取当前 diff 后修正：', JSON.stringify(dropped))
  }
  lines.push('', text(question))
  return lines.join('\n')
}

/**
 * The message a question about the whole review carries. The model may
 * answer it, or re-submit the complete result (target full) when the user
 * asks for a re-review or another angle of review.
 * @param {object} input - the user's text and anchors previously dropped.
 * @returns {string} the message text.
 */
export function buildOverallPrompt({ question, dropped = [] }) {
  const lines = [
    '用户对本次审核的整体结果继续追问，或要求整体重审 / 补充某方面的审核。',
    '如果只是提问，用 \`submit_answer\` 回答；如果要按用户的要求更新整体结果（例如重新审核、增加某个方面的审核），用 \`submit_review\`、target 为 \`full\`，并提交更新后的完整结果（overall、interpretations、problems），可以沿用、修改或新增现有卡片。所有 anchor 仍必须在当前 diff 内。',
  ]
  if (Array.isArray(dropped) && dropped.length > 0) {
    lines.push('', '上一次提交丢弃了以下无效的 anchors；不要再次引用它们，必要时读取当前 diff 后修正：', JSON.stringify(dropped))
  }
  lines.push('', text(question))
  return lines.join('\n')
}

/**
 * A structured handling choice (or free-form note) the user gives for one
 * problem card. The answer may confirm the approach or update that card.
 * @param {object} input - problem target, chosen suggestion, and custom note.
 * @returns {string} the prompt text.
 */
export function buildFeedbackPrompt({ target, suggestion, note, dropped = [] }) {
  const lines = [`用户对问题卡「${target.title}」（id: ${target.id}）给出了处理反馈。`]
  if (suggestion !== null && suggestion !== undefined) {
    const detail = text(suggestion.detail)
    lines.push(`用户选择建议「${suggestion.title}」（id: ${suggestion.id}）${detail === '' ? '' : `：${detail}`}。`)
  }
  const custom = text(note)
  if (custom !== '') lines.push(`用户的补充说明或自定义处理：${custom}`)
  if (Array.isArray(dropped) && dropped.length > 0) {
    lines.push('', '上一次提交丢弃了以下无效的 anchors；不要再次引用它们，必要时读取当前 diff 后修正：', JSON.stringify(dropped))
  }
  lines.push(
    '',
    '请判断这个处理方式是否可行。如果只是确认或补充说明，用 `submit_answer` 回答；如果需要更新问题卡（例如调整建议、改变等级或排除问题），用 `submit_review`、target 为 `problem` 提交该卡的新版本（沿用原 id），或用新 id 插入一张新问题卡。不要改动其他卡片。',
  )
  return lines.join('\n')
}

/** The user-facing record of a feedback turn, shown under the problem card. */
export function feedbackLabel(suggestion, note) {
  const parts = []
  if (suggestion !== null && suggestion !== undefined && suggestion.id !== '') {
    parts.push(`处理方式：${suggestion.title}`)
  }
  const custom = text(note)
  if (custom !== '') parts.push(parts.length === 0 ? custom : `补充说明：${custom}`)
  return parts.join(' · ')
}

/** Q&A threads live under a stable card kind + id. */
export function threadKeyOf(kind, id) {
  return `${kind}:${id}`
}

/**
 * Apply an accepted submission to a result. `full` replaces everything;
 * `interpretation` and `problem` upsert one card by id — an existing id
 * replaces that card, a new id appends a new card.
 * @param {object|null} current - the stored result.
 * @param {object} accepted - a normalized submission.
 * @returns {object} the new result.
 */
export function applySubmission(current, accepted) {
  if (accepted.kind === 'full') {
    return { overall: accepted.overall, interpretations: accepted.interpretations, problems: accepted.problems }
  }
  const base = current ?? { overall: '', interpretations: [], problems: [] }
  if (accepted.kind === 'interpretation') {
    const interpretations = [...base.interpretations]
    const index = interpretations.findIndex((entry) => entry.id === accepted.id)
    if (index < 0) interpretations.push(accepted.interpretation)
    else interpretations[index] = accepted.interpretation
    return { ...base, interpretations }
  }
  if (accepted.kind === 'problem') {
    const problems = [...base.problems]
    const index = problems.findIndex((entry) => entry.id === accepted.id)
    if (index < 0) problems.push(accepted.problem)
    else problems[index] = accepted.problem
    return { ...base, problems }
  }
  throw new ReviewError('bad-submission', `未知的提交目标：${String(accepted.kind)}`)
}

/** Register one scoped contribution; registrations may or may not return a disposer. */
function scoped(ctx, register, label) {
  ctx.effect(() => {
    const dispose = register()
    return typeof dispose === 'function' ? dispose : () => {}
  }, label)
}

/**
 * The review service: one subagent per review key, scoped tools, validation.
 */
export class ReviewService {
  /**
   * @param {object} deps
   * @param {object} deps.ctx - host context.
   * @param {object} deps.agents - the Host agent registry.
   * @param {object} deps.subagents - the Host subagent runtime.
   * @param {() => ReviewOptions} deps.options - current template, prompts, tools, and git bounds.
   */
  constructor({ ctx, agents, subagents, options }) {
    this.ctx = ctx
    this.agents = agents
    this.subagents = subagents
    this.options = options
    /** review key → state */
    this.states = new Map()
    /** child Session id → the review state that owns it (stable across cold resumes) */
    this.children = new Map()
    /** Every review child Session id minted here, retired ones included. */
    this.reviewChildren = new Set()
    ctx.effect(() => ctx.on('agent/created', (payload) => this.attach(payload.agent)), 'dsh-review: review subagent tools')
    ctx.effect(() => ctx.on('subagent/end', (info) => this.ended(info)), 'dsh-review: review subagent turns')
    /* A disposed owning Session can never reach its reviews again. */
    ctx.effect(() => ctx.on('session/disposed', (session) => this.forget(session.id)), 'dsh-review: reviews of a disposed Session')
    /*
     * A follow-up goes through sendMessage(), which cold-resumes the review
     * child with DSH's default "parent" settlement delivery. Its closing
     * notice would then be injected into the owning conversation and wake it,
     * although the review flow owns every result and follow-up itself. Drop
     * that notice before it enters a turn.
     */
    ctx.effect(() => ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (message.source?.kind !== 'subagent-settled') return
      if (!this.reviewChildren.has(message.source.senderSessionId)) return
      agent.inbox.remove(message.id)
    }), 'dsh-review: review subagent settlement notices')
  }

  /**
   * Register tools, prompt sections, and the read-only restriction on a review
   * subagent's own scope. Runs for fresh children and cold resumes alike.
   * @param {object} agent - the published agent.
   * @returns {void}
   */
  attach(agent) {
    const state = this.children.get(agent.session.id)
    if (state === undefined || this.states.get(state.key) !== state) return
    const key = state.key
    const actx = agent.ctx
    scoped(actx, () => actx.tools.restrict({ allow: this.options().tools }), 'dsh-review: read-only tools')
    scoped(actx, () => actx.systemPrompt.section({ name: 'dsh-review:role', order: 10, text: SYSTEM_ROLE }), 'dsh-review: role')
    scoped(actx, () => actx.systemPrompt.section({ name: 'dsh-review:protocol', order: 900, text: SYSTEM_PROTOCOL }), 'dsh-review: protocol')
    scoped(actx, () => actx.tools.register(submitReviewTool(this, state)), 'dsh-review: submit_review')
    scoped(actx, () => actx.tools.register(submitAnswerTool(this, state)), 'dsh-review: submit_answer')
  }

  /** Drop every review a Session owned; its subagents are gone with the Session. */
  forget(sessionId) {
    for (const [key, state] of this.states) {
      if (state.sessionId !== sessionId) continue
      this.states.delete(key)
      if (state.childId !== null) this.children.delete(state.childId)
    }
  }

  /** Read a line index for a key, computing it once per pending request. */
  lineIndexFor(state) {
    if (state.lineIndex === null) state.lineIndex = buildLineIndex(state.files)
    return state.lineIndex
  }

  /**
   * Reject a submission; after `MAX_FAILURES` the request fails.
   * @param {object} state - the review state.
   * @param {string} message - what was wrong.
   * @returns {void}
   * @throws {ReviewError} always, so the tool returns the error to the model.
   */
  reject(state, message) {
    state.failures += 1
    if (state.failures >= MAX_FAILURES) {
      this.fail(state, `模型连续 ${state.failures} 次提交无效结果：${message}`)
      throw new ReviewError('bad-submission', `${message}（已达失败上限，本次请求终止）`)
    }
    throw new ReviewError('bad-submission', `${message}（第 ${state.failures} 次，连续 ${MAX_FAILURES} 次失败将终止请求）`)
  }

  /** Fail the pending request; old results stay. */
  fail(state, message) {
    if (state.pending === null) return
    state.pending = null
    state.error = message
    state.failures = 0
    this.restoreFallback(state)
    this.settleAsking(state, `请求失败：${message}`)
    this.cancel(state)
  }

  /** Close the open Q&A entry with `answer`, unless one already arrived. */
  settleAsking(state, answer) {
    if (state.asking === undefined) return
    if (state.asking.entry.answer === null) state.asking.entry.answer = answer
    state.asking = undefined
  }

  /**
   * A full re-review keeps the completed result aside until its replacement is
   * accepted. If the replacement fails or is cancelled, that result and its
   * Q&A become current again instead of leaving an empty panel.
   */
  restoreFallback(state) {
    const fallback = state.fallback
    if (state.result !== null || fallback === null || fallback.result === null) return
    state.result = fallback.result
    state.qa = new Map([...fallback.qa].map(([key, thread]) => [key, thread.map((entry) => ({ ...entry }))]))
    state.digest = fallback.digest
    state.stale = fallback.stale
    state.dropped = fallback.dropped
    state.fallback = null
  }

  /** Stop the subagent's current turn (or its not-yet-accepted follow-up). */
  cancel(state) {
    state.controller?.abort()
    state.deliveryController?.abort()
    const agent = this.agents.get(state.childId)
    if (agent !== undefined) agent.cancel({ kind: 'user' })
  }

  /**
   * A subagent activation ended. If it belongs to a review with a pending
   * request, the turn ended without an accepted submission. User aborts are
   * cancellation, not failures; an already accepted result remains visible.
   * @param {object} info - the `subagent/end` payload.
   * @returns {void}
   */
  ended(info) {
    const state = this.children.get(info.id)
    if (state === undefined || state.pending === null || this.states.get(state.key) !== state) return
    if (info.stopReason === 'aborted' || info.stopReason === 'cancelled' || info.stopReason === 'canceled' || info.stopReason === 'interrupted') {
      this.abort(state, state.result === null ? '审核已中止' : null, '已中止。')
      return
    }
    if (info.stopReason === 'completed') {
      this.fail(state, '模型没有调用审核工具提交结果就结束了')
      return
    }
    /* The stop reason alone (`error`) tells the reader nothing; the child's
       own last turn/end carries the provider's message (a 503, a timeout…). */
    const detail = this.turnError(state)
    this.fail(state, detail === ''
      ? `审核 subagent 以 ${info.stopReason} 结束`
      : `审核 subagent 以 ${info.stopReason} 结束：${detail.slice(0, 300)}`)
  }

  /**
   * The error message recorded by the review child's last turn, when that
   * turn ended in error. Empty when the Session or event is not readable.
   * @param {object} state - the review state.
   * @returns {string} the last `turn/end` error message, or ''.
   */
  turnError(state) {
    const session = this.ctx.sessions?.get?.(state.childId)
    if (session === undefined || typeof session.snapshotEvents !== 'function') return ''
    const end = session.snapshotEvents().findLast((event) => event.type === 'turn/end')
    const reason = end?.data?.reason
    if (reason?.kind !== 'error') return ''
    const message = reason.error?.message
    return typeof message === 'string' ? message : ''
  }

  /** Settle a pending request the user stopped; results and Q&A stay. */
  abort(state, error, answer) {
    state.pending = null
    state.failures = 0
    this.restoreFallback(state)
    if (error !== null) state.error = error
    this.settleAsking(state, answer)
  }

  /**
   * Cancel the pending request of one key; results and Q&A stay.
   * @param {string} key - review key.
   * @param {string} sessionId - owning Session.
   * @returns {object} the state snapshot.
   */
  cancelRequest(key, sessionId) {
    const state = this.owned(key, sessionId)
    if (state === undefined) return { key, status: 'idle', result: null, qa: {}, stale: false, error: null }
    if (state.pending !== null) {
      this.cancel(state)
      this.abort(state, null, '已取消。')
    }
    return this.snapshot(state)
  }

  /**
   * Accept a normalized submission for the pending request.
   * @param {object} state - the review state.
   * @param {object} accepted - the normalized submission.
   * @param {number} digest - the digest the request started with.
   * @returns {object} the tool result.
   */
  accept(state, accepted, digest) {
    /*
     * A partial update is accepted only against the exact snapshot it was
     * requested on (checked by the caller). Never turn a missing base into
     * an empty result: a partial card update would erase other cards.
     */
    state.result = applySubmission(state.result, accepted)
    if (accepted.kind === 'full') state.fallback = null
    state.digest = digest
    state.stale = false
    state.error = null
    state.failures = 0
    state.pending = null
    state.dropped = accepted.dropped
    if (accepted.dropped.length > 0 && typeof this.ctx.logger?.warn === 'function') {
      this.ctx.logger.warn('dsh-review: dropped invalid review anchors', accepted.dropped)
    }
    return { ok: true, droppedAnchors: accepted.dropped }
  }

  /** State visible only to the Session that created it. */
  owned(key, sessionId) {
    const state = this.states.get(key)
    return state !== undefined && state.sessionId === sessionId ? state : undefined
  }

  /**
   * Start a review or full re-review: a fresh subagent, a fresh result slot.
   * @param {object} input
   * @param {string} input.key - client-chosen review key.
   * @param {string} input.sessionId - the Session whose repository is reviewed.
   * @param {string} input.root - repository root.
   * @param {object} input.scope - parsed scope.
   * @param {string} input.supplement - optional extra instructions.
   * @returns {Promise<object>} the state snapshot.
   */
  async start({ key, sessionId, root, scope, supplement }) {
    const parent = this.agents.get(sessionId)
    if (parent === undefined) throw new ReviewError('no-session', 'this session is no longer live')
    const { files, text, label, scope: resolved } = await scopeDiff(root, scope, this.options().settings)
    if (files.length === 0) throw new ReviewError('empty-diff', '当前范围没有可审核的改动')
    const previous = this.states.get(key)
    if (previous !== undefined && (previous.sessionId !== sessionId || previous.root !== root)) {
      throw new ReviewError('forbidden-key', 'this review key belongs to another Session or repository')
    }
    if (previous !== undefined && previous.pending !== null) {
      throw new ReviewError('busy', '该范围正在审核中，不能重复启动审核')
    }
    const digest = digestOf(text)
    /*
     * A first review whose subagent turn ended in error (or was aborted) can
     * be retried on that same subagent: its Session still holds the review
     * prompt, the scope and whatever it already read, and attach() puts the
     * review tools back when the child is resumed. Only a child that really
     * started qualifies — a failed activation leaves an id but no child.
     */
    if (previous !== undefined && previous.pending === null && previous.result === null
      && previous.error !== null && previous.childId !== null && previous.spawned === true) {
      previous.files = files
      previous.lineIndex = null
      previous.digest = digest
      previous.scope = resolved
      previous.stale = false
      previous.error = null
      previous.dropped = []
      previous.failures = 0
      try {
        await this.launch(previous, buildRetryPrompt({ supplement }), 'full', {}, previous.digest)
      } catch (error) {
        /* The child could not be resumed (gone or disposed): forget it so the
           next attempt starts a fresh subagent instead of retrying forever. */
        this.children.delete(previous.childId)
        previous.childId = null
        previous.spawned = false
        throw error
      }
      return this.snapshot(previous)
    }
    /* A full re-review starts over: fresh subagent, fresh result, no Q&A. */
    const state = {
      key, sessionId, root, scope: resolved,
      files, lineIndex: null,
      digest, result: null, stale: false, error: null,
      qa: new Map(),
      fallback: previous?.result === null || previous?.result === undefined
        ? null
        : {
            result: previous.result,
            qa: new Map(previous.qa),
            digest: previous.digest,
            stale: previous.stale,
            dropped: previous.dropped,
          },
      childId: null, spawned: false, pending: null, failures: 0, dropped: [],
      controller: undefined, deliveryController: undefined, asking: undefined,
    }
    this.states.set(key, state)
    try {
      await this.launch(state, buildReviewPrompt({ root, label, template: this.options().template, supplement }), 'full', {}, state.digest)
    } catch (error) {
      /* A re-review that never started must not destroy the previous result. */
      if (this.states.get(key) === state) {
        if (previous === undefined) this.states.delete(key)
        else this.states.set(key, previous)
      }
      this.children.delete(state.childId)
      if (previous !== undefined) previous.error = error instanceof Error ? error.message : String(error)
      throw error
    }
    if (previous?.childId !== null && previous?.childId !== undefined) this.children.delete(previous.childId)
    return this.snapshot(state)
  }

  /**
   * Send one request to the key's subagent, creating it when the key has none.
   * The first request creates a fresh child under a Host-minted Session id
   * (so `agent/created` can wire its tools before the first prompt is
   * processed). Follow-ups go to that same child through the public
   * `sendMessage()`, which lets DSH cold-resume it with its conversation intact.
   * @param {object} state - the review state.
   * @param {string} message - the user message.
   * @param {string} target - `full`, `interpretation`, or `problem`.
   * @param {object} extra - `{ index }` for an item target.
   * @param {string} digest - digest of the snapshot this request belongs to.
   * @returns {Promise<void>} after the message is accepted.
   */
  async launch(state, message, target, extra, digest) {
    state.error = null
    state.failures = 0
    state.dropped = []
    state.pending = { target, ...extra, digest }
    const parent = this.agents.get(state.sessionId)
    if (parent === undefined) {
      const message = 'this session is no longer live'
      this.fail(state, message)
      throw new ReviewError('no-session', message)
    }
    const content = [{ type: 'text', text: message }]
    try {
      if (state.childId === null) {
        const childId = randomUUID()
        state.childId = childId
        this.reviewChildren.add(childId)
        /* Register before the child exists: `agent/created` fires during
           startActivation, and that listener is what installs its tools. */
        this.children.set(childId, state)
        state.controller = new AbortController()
        const activation = await this.subagents.startActivation({
          provider: 'spawn',
          childId,
          label: '代码审核',
          prompt: content,
          parent,
          signal: state.controller.signal,
          delivery: 'caller',
          cwd: state.root,
        })
        /* The result promise is only observed for unhandled rejections; the
           turn outcome arrives through `subagent/end`. */
        void activation.result.catch(() => {})
        state.spawned = true
      } else {
        state.deliveryController = new AbortController()
        await this.subagents.sendMessage(parent, state.childId, content, {
          signal: state.deliveryController.signal,
        })
      }
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      this.fail(state, failure)
      throw new ReviewError('review-failed', failure, { code: error?.code })
    }
  }

  /** The digest of the diff right now; only the working tree can move, a commit or range is fixed by full shas. */
  async currentDigest(state) {
    if (state.scope.kind !== 'workspace') return state.digest
    const { text } = await scopeDiff(state.root, state.scope, this.options().settings)
    return digestOf(text)
  }

  /**
   * Continue a review with a question or update request on one target.
   * @param {object} input
   * @param {string} input.key - review key.
   * @param {string} input.sessionId - owning Session.
   * @param {string} input.target - `interpretation` or `problem`.
   * @param {string} input.id - card id.
   * @param {string} input.question - the user's text.
   * @returns {Promise<object>} the state snapshot.
   */
  async ask({ key, sessionId, target, id, question }) {
    const state = this.owned(key, sessionId)
    if (state === undefined || state.result === null) throw new ReviewError('no-review', '该范围还没有审核结果')
    if (state.pending !== null) throw new ReviewError('busy', '该范围正在审核中')
    const overall = target === 'overall'
    if (!overall && target !== 'interpretation' && target !== 'problem') throw new ReviewError('bad-target', '目标必须是解读卡、问题卡或整体说明')
    const card = overall ? undefined : (target === 'problem' ? state.result.problems : state.result.interpretations)
      .find((entry) => entry.id === id)
    if (!overall && card === undefined) throw new ReviewError('bad-target', '找不到指定的卡片')
    const threadKey = overall ? 'overall' : threadKeyOf(target, id)
    const entry = { question: text(question), answer: null, kind: 'ask' }
    if (entry.question === '') throw new ReviewError('bad-question', '问题不能为空')
    /* A partial update addresses the reviewed snapshot. If the diff moved,
       it cannot reuse old anchors or erase untouched cards; require a full
       re-review instead of applying it to an empty base. */
    let digest = await this.currentDigest(state)
    if (digest !== state.digest) {
      if (!overall) {
        state.stale = true
        throw new ReviewError('stale', '代码已变化，请重新审核后再提问或修改（在整体说明里让 AI 重新审核）')
      }
      /* The overall thread is where a re-review is asked for now: read the
         current diff so the model submits against it. The stored digest only
         moves when that submission is accepted (answer-only leaves it stale). */
      const fresh = await scopeDiff(state.root, state.scope, this.options().settings)
      state.files = fresh.files
      state.lineIndex = null
      state.scope = fresh.scope
      digest = digestOf(fresh.text)
    } else {
      state.stale = false
    }
    state.qa.set(threadKey, [...(state.qa.get(threadKey) ?? []), entry])
    state.asking = { entry }
    if (overall) {
      /* A whole-review request lands as a full submission, so it can reuse the
         ordinary "submit_review target full" validation and replacement. */
      await this.launch(state, buildOverallPrompt({ question: entry.question, dropped: state.dropped }), 'full', { overall: true }, digest)
    } else {
      const where = { kind: target, id, title: card.title }
      await this.launch(state, buildAskPrompt({ target: where, question: entry.question, dropped: state.dropped }), target, { id }, state.digest)
    }
    return this.snapshot(state)
  }

  /**
   * Send the user's chosen suggestion or custom handling note for one problem
   * to the same review subagent. The answer may confirm it or update that card.
   * @param {object} input
   * @param {string} input.key - review key.
   * @param {string} input.sessionId - owning Session.
   * @param {string} input.problemId - target problem card id.
   * @param {string|undefined} input.suggestionId - chosen suggested handling.
   * @param {string} input.note - optional custom note or complementary detail.
   * @returns {Promise<object>} the state snapshot.
   */
  async feedback({ key, sessionId, problemId, suggestionId, note }) {
    const state = this.owned(key, sessionId)
    if (state === undefined || state.result === null) throw new ReviewError('no-review', '该范围还没有审核结果')
    if (state.pending !== null) throw new ReviewError('busy', '该范围正在审核中')
    const problem = state.result.problems.find((entry) => entry.id === problemId)
    if (problem === undefined) throw new ReviewError('bad-target', '找不到指定的问题卡')
    const empty = { id: '', title: '', detail: '' }
    let suggestion = null
    if (suggestionId !== undefined && suggestionId !== null) {
      suggestion = (problem.suggestions ?? []).find((entry) => entry.id === suggestionId)
      if (suggestion === undefined) throw new ReviewError('bad-target', '找不到指定的处理建议')
    }
    const custom = text(note)
    if (suggestion === null && custom === '') throw new ReviewError('bad-question', '请选择建议或填写处理方式')
    const digest = await this.currentDigest(state)
    if (digest !== state.digest) {
      state.stale = true
      throw new ReviewError('stale', '代码已变化，请重新审核后再提问或修改')
    }
    state.stale = false
    const question = feedbackLabel(suggestion ?? empty, custom)
    const entry = {
      question,
      answer: null,
      kind: 'feedback',
      suggestionId: suggestion?.id ?? null,
      suggestionTitle: suggestion?.title ?? null,
      note: custom,
    }
    const threadKey = threadKeyOf('problem', problemId)
    state.qa.set(threadKey, [...(state.qa.get(threadKey) ?? []), entry])
    state.asking = { entry }
    const where = { kind: 'problem', id: problemId, title: problem.title }
    await this.launch(
      state,
      buildFeedbackPrompt({ target: where, suggestion, note: custom, dropped: state.dropped }),
      'problem',
      { id: problemId },
      state.digest,
    )
    return this.snapshot(state)
  }

  /**
   * The current snapshot of a key, marking the result stale when the diff moved.
   * @param {object} input
   * @param {string} input.key - review key.
   * @returns {Promise<object>} the snapshot.
   */
  async state({ key, sessionId }) {
    const state = this.owned(key, sessionId)
    if (state === undefined) return { key, status: 'idle', result: null, qa: {}, stale: false, error: null }
    if (state.result !== null && state.pending === null) {
      state.stale = (await this.currentDigest(state)) !== state.digest
    }
    return this.snapshot(state)
  }

  /**
   * Compact summaries of every review this Session owns in one repository, so
   * the panel can mark reviewed scopes without opening each one. Only states
   * with something to show are listed: a result, or a request in flight.
   * Staleness is reported as last computed, not re-checked here.
   * @param {object} input
   * @param {string} input.sessionId - owning Session.
   * @param {string} input.root - repository root.
   * @returns {Promise<Array<{key: string, scope: object, status: string, stale: boolean, problems: number, interpretations: number}>>}
   */
  async list({ sessionId, root }) {
    const out = []
    for (const state of this.states.values()) {
      if (state.sessionId !== sessionId || state.root !== root) continue
      /* A failed first review has no result and no pending request, but its
         error is something to show; a plain idle key has nothing. */
      if (state.result === null && state.pending === null && state.error === null) continue
      out.push({
        key: state.key,
        scope: state.scope,
        status: state.pending === null ? (state.result === null ? 'error' : 'done') : 'pending',
        stale: state.stale,
        problems: state.result?.problems?.length ?? 0,
        interpretations: state.result?.interpretations?.length ?? 0,
      })
    }
    return out
  }

  /** Serializable view of one state. */
  snapshot(state) {
    const qa = {}
    for (const [bound, thread] of state.qa) qa[bound] = thread
    return {
      key: state.key,
      status: state.pending === null ? (state.result === null ? (state.error === null ? 'idle' : 'error') : 'done') : 'pending',
      pending: state.pending === null ? null : { target: state.pending.target, id: state.pending.id ?? null },
      result: state.result,
      qa,
      stale: state.stale,
      error: state.error,
      dropped: state.dropped,
    }
  }
}

/** Tool parameter schema for `submit_review`; DSH validates against it. */
const ANCHOR_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string', description: '仓库内相对路径。' },
    side: { type: 'string', enum: ['old', 'new'] },
    startLine: { type: 'integer' },
    endLine: { type: 'integer' },
  },
  required: ['path', 'side', 'startLine', 'endLine'],
  additionalProperties: false,
}

const BLOCK_SCHEMA = {
  ...ANCHOR_SCHEMA,
  properties: {
    ...ANCHOR_SCHEMA.properties,
    note: { type: 'string', description: '这块代码在做什么，可选。' },
  },
}

const SUGGESTION_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    detail: { type: 'string', description: '具体怎么做。' },
    tradeoff: { type: 'string', description: '代价或风险，可选。' },
    recommended: { type: 'boolean', description: '是否是推荐方案。' },
  },
  required: ['id', 'title'],
  additionalProperties: false,
}

const INTERPRETATION_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    intent: { type: 'string', description: '这个功能区域在做什么、为什么改，用简短人话。' },
    before: { type: 'string', description: '改动前的行为，可选。' },
    after: { type: 'string', description: '改动后的行为，可选。' },
    blocks: {
      type: 'array',
      items: BLOCK_SCHEMA,
      description: '这个功能区域涉及的代码块；可跨文件、多块。第一个是主 block。',
    },
  },
  required: ['id', 'title', 'intent', 'blocks'],
  additionalProperties: false,
}

const PROBLEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    severity: {
      type: 'string',
      enum: ['required', 'suggestion', 'question'],
      description: 'required 需要处理，suggestion 建议，question 待确认。',
    },
    title: { type: 'string' },
    impact: { type: 'string', description: '这个问题会造成什么影响。' },
    evidence: { type: 'string', description: '问题成立的代码/行为依据。' },
    anchors: { type: 'array', items: ANCHOR_SCHEMA, description: '问题涉及的代码位置；第一个是主 anchor。' },
    suggestions: {
      type: 'array',
      items: SUGGESTION_SCHEMA,
      description: '可选的处理建议，互斥，最多 5 个。',
    },
  },
  required: ['id', 'severity', 'title', 'impact', 'evidence', 'anchors'],
  additionalProperties: false,
}

const REVIEW_PARAMETERS = {
  type: 'object',
  properties: {
    target: {
      type: 'string',
      enum: ['full', 'interpretation', 'problem'],
      description: '与本次请求一致的目标：full 为整份结果（首次审核/完整重审/整体更新），interpretation 或 problem 对单张卡按 id upsert（已有 id 替换，新 id 插入）。',
    },
    id: { type: 'string', description: '部分更新时的卡片 id：已有 id 替换该卡，新 id 插入一张新卡。' },
    overall: { type: 'string', description: '整体摘要；target 为 full 时必填。' },
    interpretations: {
      type: 'array',
      items: INTERPRETATION_SCHEMA,
      description: '解读卡，按功能区域分组；target 为 full 时必填。',
    },
    problems: {
      type: 'array',
      items: PROBLEM_SCHEMA,
      description: '问题卡，一个问题一张卡；target 为 full 时可空。',
    },
    interpretation: { ...INTERPRETATION_SCHEMA, description: '新的解读卡；target 为 interpretation 时必填。' },
    problem: { ...PROBLEM_SCHEMA, description: '新的问题卡；target 为 problem 时必填。' },
  },
  required: ['target'],
  additionalProperties: false,
}

/** Every accepted tool call renders one short confirmation. */
const OK_OUTPUT = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' }, droppedAnchors: { type: 'array', items: { type: 'object' } } }, required: ['ok'] },
  render: (_args, value) => [{
    type: 'text',
    text: value.ok === true
      ? `已接受。${Array.isArray(value.droppedAnchors) && value.droppedAnchors.length > 0 ? `丢弃了 ${value.droppedAnchors.length} 个无效的 anchors。` : ''}`
      : '未接受。',
  }],
}

/**
 * `submit_review`: submit or replace one result section. Invalid anchors are
 * trimmed; structural failures come back as tool errors so the model retries
 * in the same turn.
 * @param {ReviewService} service - the owning service.
 * @param {object} state - the review state this tool is bound to.
 * @returns {object} the tool definition.
 */
function submitReviewTool(service, state) {
  return {
    name: 'submit_review',
    description: '提交审核结果：target full 整表替换；target interpretation / problem 按 id upsert 单张卡（已有 id 替换，新 id 插入）。target 必须与本次请求一致。',
    parameters: REVIEW_PARAMETERS,
    output: OK_OUTPUT,
    async execute(args, exec) {
      if (service.states.get(state.key) !== state || state.pending === null) throw new ReviewError('no-request', '当前没有待处理的审核请求')
      const pending = state.pending
      let accepted
      try {
        accepted = normalizeSubmission(args, pending, service.lineIndexFor(state))
      } catch (error) {
        service.reject(state, error.message)
      }
      const digest = await service.currentDigest(state)
      /* The request may have been cancelled or replaced while git ran. */
      if (service.states.get(state.key) !== state || state.pending !== pending) {
        throw new ReviewError('no-request', '该审核请求已结束或被替换')
      }
      if (digest !== pending.digest) {
        service.fail(state, '审核期间代码发生了变化，本次结果已丢弃，请重新审核')
        if (state.result !== null) state.stale = true
        throw new ReviewError('stale', '审核期间代码发生了变化，本次结果已丢弃')
      }
      const value = service.accept(state, accepted, digest)
      /* A follow-up that the model answered with an update marks its thread entry. */
      if (state.asking !== undefined) {
        state.asking.entry.kind = 'update'
        state.asking.entry.answer = pending.overall === true ? '已更新审核结果。' : '已更新该卡片。'
        state.asking = undefined
      }
      exec.concludeTurn()
      return value
    },
  }
}

/**
 * `submit_answer`: answer a question on the bound target. It has no field
 * that can change a result, so an answer never overwrites content.
 * @param {ReviewService} service - the owning service.
 * @param {object} state - the review state this tool is bound to.
 * @returns {object} the tool definition.
 */
function submitAnswerTool(service, state) {
  return {
    name: 'submit_answer',
    description: '回答用户对某张解读卡或问题卡的提问，或确认问题卡的处理反馈。回答不会改动卡片。',
    parameters: {
      type: 'object',
      properties: { answer: { type: 'string', description: '回答内容，引用已有解读和代码依据。' } },
      required: ['answer'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: () => [{ type: 'text', text: '已记录回答。' }],
    },
    async execute(args, exec) {
      if (service.states.get(state.key) !== state || state.pending === null) throw new ReviewError('no-request', '当前没有待处理的提问')
      const answer = text(args.answer)
      if (answer === '') service.reject(state, 'answer 不能为空')
      if (state.pending.target === 'full' && state.pending.overall !== true) service.reject(state, '本次请求是完整审核，请用 submit_review 提交')
      if (state.asking !== undefined) {
        state.asking.entry.answer = answer
        state.asking = undefined
      }
      state.pending = null
      state.failures = 0
      exec.concludeTurn()
      return { ok: true }
    },
  }
}
