/**
 * Render smoke test for the AI review surface: a tiny hooks runtime stands in
 * for React, `fetch` answers the Host route by method name, and the panel is
 * driven from an empty scope to a reviewed one, through a question, and into
 * a code reference. It checks that the components run and wire together, not
 * layout or styling.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

/** A just-enough React: element creation, the four hooks the panel uses, and a render loop that flushes effects. */
function createReact() {
  const instances = new Map()
  const effects = []
  const dirty = new Set()
  const scrolls = []
  let current = null
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const slot = () => {
    const hook = current.hooks[current.cursor] ?? (current.hooks[current.cursor] = {})
    current.cursor += 1
    return hook
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }),
    Fragment: Symbol('Fragment'),
    useState(init) {
      const hook = slot()
      if (!('value' in hook)) hook.value = typeof init === 'function' ? init() : init
      const path = current.path
      return [hook.value, (next) => {
        const value = typeof next === 'function' ? next(hook.value) : next
        if (!Object.is(value, hook.value)) dirty.add(path)
        hook.value = value
      }]
    },
    useRef(init) {
      const hook = slot()
      if (!('value' in hook)) hook.value = { current: init }
      return hook.value
    },
    useMemo(factory, deps) {
      const hook = slot()
      if (!hook.deps || !same(hook.deps, deps)) { hook.deps = deps; hook.value = factory() }
      return hook.value
    },
    useCallback: (fn, deps) => React.useMemo(() => fn, deps),
    useEffect(fn, deps) {
      const hook = slot()
      if (!hook.deps || !same(hook.deps, deps)) {
        hook.deps = deps
        effects.push({ hook, fn })
      }
    },
  }
  const domFor = (host, cache) => {
    if (cache.has(host)) return cache.get(host)
    const dom = {
      getAttribute: (name) => host.props?.[name] ?? null,
      scrollIntoView: (options) => { scrolls.push({ anchor: host.props?.['data-anchor'] ?? null, options }) },
      querySelectorAll: (selector) => selector === '[data-anchor]'
        ? findAll(host, (node) => node?.props?.['data-anchor'] !== undefined).map((node) => domFor(node, cache))
        : [],
      querySelector: () => null,
      focus: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
      clientWidth: 100,
      clientHeight: 100,
    }
    cache.set(host, dom)
    return dom
  }
  const render = (node, path, doms = new WeakMap()) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}/${index}`, doms))
    const { type, props } = node
    const children = props.children
    if (typeof type === 'function') {
      if (!instances.has(path)) instances.set(path, [])
      current = { path, hooks: instances.get(path), cursor: 0 }
      let produced
      try {
        produced = type(props)
      } finally {
        current = null
      }
      return render(produced, path, doms)
    }
    const rendered = { type, props, children: render(children, path, doms) }
    if (props.ref !== null && typeof props.ref === 'object') props.ref.current = domFor(rendered, doms)
    return rendered
  }
  const flush = () => {
    const run = effects.splice(0)
    for (const { hook, fn } of run) hook.cleanup = fn()
  }
  return { React, render, flush, dirty, instances, scrolls }
}

/** Concatenate every text node of a rendered tree. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

/** Every host node of a rendered tree that passes a predicate. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.children, predicate, out)
  return out
}

const button = (label) => (node) => node.type === 'button' && textOf(node) === label

/** Every reference id the rendered rows carry, in row order (a row may carry more than one). */
const connectorAnchors = (tree) => findAll(tree, (node) => node.props?.['data-anchor'] !== undefined)
  .flatMap((node) => String(node.props['data-anchor']).split(' '))

/** Rows currently painted as the active code highlight. */
const highlightedAnchors = (tree) => findAll(tree, (node) => {
  const className = node.props?.className
  return typeof className === 'string' && className.split(' ').includes('dgr-anchor')
}).map((node) => node.props['data-anchor'])

/** The review-records toggle at the right end of the scope tabs. */
const recordsToggle = (tree) => findAll(tree, (node) => node.props.className === 'dgr-icon-btn' && node.props['aria-label'] === 'review.records')[0]

/** Reference chips of the open problem card, in order. */
const refChips = (tree) => findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-aref'))

/** Painted rows as [data-k, data-anchor]: a bridged row has the bar but no anchor. */
const paintedRows = (tree) => findAll(tree, (node) => {
  const className = node.props?.className
  return typeof className === 'string' && className.split(' ').includes('dgr-anchor')
}).map((node) => [node.props['data-k'], node.props['data-anchor'] ?? null])

/** Rows carrying the old soft "cited" marker, which no longer exists. */
const softMarkedRows = (tree) => findAll(tree, (node) => {
  const className = node.props?.className
  return typeof className === 'string' && className.split(' ').includes('dgr-cited')
})

/** Host answers by method name. */
function routesFor(records) {
  const status = {
    root: '/repo', branch: 'main', detached: false, head: 'abc1234', upstream: 'origin/main', ahead: 0, behind: 0,
    staged: [], untracked: [{ path: 'new.js' }],
    unstaged: [{ path: 'app.js', status: 'M', added: 1, deleted: 1, binary: false }],
    totals: { files: 2, added: 2, deleted: 1 },
  }
  const file = {
    path: 'app.js', oldPath: 'app.js', added: 1, deleted: 1,
    hunks: [{
      oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, header: '@@ -1,3 +1,4 @@',
      lines: [
        { kind: 'ctx', text: 'one', oldNo: 1, newNo: 1 },
        { kind: 'del', text: 'two', oldNo: 2 },
        { kind: 'add', text: 'TWO', newNo: 2 },
        { kind: 'ctx', text: 'three', oldNo: 3, newNo: 3 },
        { kind: 'add', text: 'four', newNo: 4 },
      ],
    }],
  }
  const result = {
    overall: '整体说明：改了第二行。',
    interpretations: [{
      id: 'i1',
      title: '改了第二行',
      intent: '这一段功能在做什么',
      before: '旧行为',
      after: '新行为',
      blocks: [
        { path: 'app.js', side: 'new', startLine: 2, endLine: 2, note: '关键改动' },
        { path: 'app.js', side: 'new', startLine: 4, endLine: 4, note: '另一个改动点' },
      ],
    }],
    problems: [{
      id: 'p1',
      severity: 'required',
      title: '问题',
      impact: '问题的影响',
      evidence: '问题成立的依据',
      anchors: [
        { path: 'app.js', side: 'new', startLine: 2, endLine: 2 },
        { path: 'app.js', side: 'new', startLine: 4, endLine: 4 },
      ],
      suggestions: [
        { id: 's1', title: '建议一', detail: '具体做法', recommended: true },
        { id: 's2', title: '建议二', detail: '另一种做法', tradeoff: '成本高' },
      ],
    }],
  }
  const snapshot = (extra = {}) => ({ key: 'k', status: 'done', pending: null, result, qa: {}, stale: false, error: null, dropped: [], ...extra })
  return {
    repos: { cwd: '/repo', current: '/repo', repos: ['/repo'] },
    status,
    log: { commits: [{ sha: 'abc1234', short: 'abc1234', author: 'A', date: new Date().toISOString(), subject: 's', refs: [] }], hasMore: false },
    branches: { current: 'main', detached: false, local: [], remote: [] },
    diff: { files: [file] },
    reviewSettings: {
      template: '模板', usingDefault: true,
      defaults: { template: '默认模板' },
    },
    reviewState: snapshot(),
    reviewList: { reviews: [
      { key: 'session-1|/repo|commit:abc1234', scope: { kind: 'commit', sha: 'abc1234' }, status: 'done', stale: true, problems: 2, interpretations: 1 },
      { key: 'session-1|/repo|workspace', scope: { kind: 'workspace' }, status: 'pending', stale: false, problems: 0, interpretations: 0 },
    ] },
    reviewStart: snapshot({ status: 'pending', pending: { target: 'full', id: null }, result: null }),
    reviewAsk: snapshot({
      status: 'pending',
      pending: { target: 'problem', id: 'p1' },
      qa: { 'problem:p1': [{ question: '为什么？', answer: null, kind: 'ask' }] },
    }),
    reviewFeedback: snapshot({
      status: 'pending',
      pending: { target: 'problem', id: 'p1' },
      qa: { 'problem:p1': [{
        question: '处理方式：建议一 · 补充说明：顺便补测试',
        answer: null,
        kind: 'feedback',
        suggestionId: 's1',
        suggestionTitle: '建议一',
        note: '顺便补测试',
      }] },
    }),
    reviewCancel: snapshot(),
    reviewSave: null,
    ...records,
  }
}

/**
 * Load `client.js` with the runtime React and a fetch that answers `routes`.
 * @param {object} routes - method → value.
 * @param {object} [services] - extra client services the injected contexts receive.
 * @returns {Promise<object>} the panel component, its slot-injected props factory, the runtime, and the call log.
 */
async function loadPanel(routes, services = {}) {
  const runtime = createReact()
  const calls = []
  globalThis.fetch = async (url, init) => {
    const method = new URL(url).pathname.split('/').pop()
    const body = JSON.parse(init.body)
    calls.push({ method, body })
    if (!(method in routes)) return { ok: true, json: async () => ({ ok: false, error: { code: 'unknown-method', message: method } }) }
    const configured = routes[method]
    const value = typeof configured === 'function' ? await configured(body) : configured
    return { ok: true, json: async () => ({ ok: true, value }) }
  }
  /* The real Web GUI does not guarantee CSS.escape; the panel must not rely on it. */
  globalThis.CSS = {}
  let definition
  globalThis.window = { __ModuleLoader__: { load: (value) => { definition = value } } }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    head: { appendChild: () => {} },
    getElementById: () => null,
    createElement: () => ({ set textContent(value) { this.text = value } }),
  }
  await import(`../client.js?case=${Math.random()}`)
  const module = definition.factory((specifier) => {
    if (specifier === 'react') return runtime.React
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
      return { IconFilesDiffOutlineRegular: (props) => runtime.React.createElement('svg', { ...props, 'aria-hidden': true }) }
    }
    throw new Error(`unexpected module ${specifier}`)
  })
  const slots = []
  const tabTypes = []
  module.apply({
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect: (fn) => fn(),
    inject: (names, callback) => callback({
      effect: (fn) => fn(),
      sidebarRightTabs: { register: (definition) => { tabTypes.push(definition); return () => {} } },
      ...services,
    }),
    slots: {
      inject: (name, callback) => callback(),
      register: (options, component) => {
        slots.push({ name: options.name, component, inject: options.inject })
        return () => {}
      },
    },
  })
  return { Panel: slots[0].component, inject: slots[0].inject, runtime, calls, module, slots, tabTypes }
}

/** Render the panel and keep re-rendering until state settles. */
async function settle(runtime, Panel, props) {
  /* The slot runtime always provides the useSessions hook; most cases below
     list no sessions, so the panel keeps using the page's own Session. */
  const withSessions = props.useSessions === undefined
    ? { ...props, useSessions: (select) => select({ byId: {} }) }
    : props
  let tree = null
  for (let pass = 0; pass < 12; pass += 1) {
    runtime.dirty.clear()
    tree = runtime.render({ type: Panel, props: withSessions, children: [] }, 'root')
    runtime.flush()
    await new Promise((resolve) => setImmediate(resolve))
    if (runtime.dirty.size === 0) break
  }
  return tree
}

test('the panel reviews, asks, saves settings, and reveals a code reference', async () => {
  const routes = routesFor({})
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)

  /* The scope is the working tree, so the review buttons are live and the stored result shows. */
  const text = textOf(tree)
  assert.ok(!text.includes('review.start'), 'a stored result shows the overall tab without a start button')
  assert.ok(findAll(tree, (node) => node.type === 'button' && node.props.title === 'review.settings').length === 1, 'the settings action renders')
  /* Three tabs with the summary first, and the summary is the landing tab. */
  const cardTabs = () => findAll(tree, (node) => node.props.className === 'dgr-card-tab')
  assert.deepEqual(cardTabs().map(textOf), ['review.overall', 'review.problems (1)', 'review.interpretations (1)'], 'the summary leads the tab strip')
  assert.equal(cardTabs()[0].props['aria-selected'], true, 'the summary tab is selected first')
  assert.ok(text.includes('整体说明：改了第二行。'), 'the overall summary renders in its tab')
  assert.equal(findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-problem')).length, 0, 'no problem card shows on the summary tab')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-notes-head').length, 1, 'the notes pane has its 审核 header')
  /* Problems tab: cards are a compact navigator until one is selected. */
  cardTabs()[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs()[1].props['aria-selected'], true, 'the problems tab selects')
  assert.equal(findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-problem')).length, 1, 'one problem is one card')
  assert.ok(textOf(tree).includes('review.required') && textOf(tree).includes('问题'), 'a problem row shows its severity and title')
  assert.ok(!textOf(tree).includes('app.js:2 +1'), 'the row does not preview file locations')
  assert.ok(!textOf(tree).includes('问题成立的依据') && !textOf(tree).includes('问题的影响'), 'evidence and impact wait inside the card')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-input').length, 0, 'no chat box before selection')
  assert.equal(refChips(tree).length, 0, 'reference chips sit inside the open card')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-ask-ai').length, 0, 'the old Ask-AI icon is gone')
  assert.deepEqual(connectorAnchors(tree), [], 'no diff row is marked before a card is selected')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-panes').length, 1, 'the panel splits code and review into two panes')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-notes-pane').length, 1)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-gutter').length, 1)
  assert.ok(calls.some((call) => call.method === 'reviewState' && call.body.scope === undefined && typeof call.body.key === 'string'))
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-tabs').length, 1, 'the scope switcher is a tablist')
  const refreshButton = findAll(tree, (node) => node.props.className === 'dgr-icon-btn')[0]
  assert.ok(refreshButton, 'the header refresh control is an icon button')
  assert.equal(refreshButton.props['aria-label'], 'refresh')
  assert.equal(refreshButton.type, 'button')
  assert.ok(findAll(refreshButton, (node) => node.type === 'svg').length === 1, 'the refresh control renders an icon')
  const scopeTabs = findAll(tree, (node) => node.props.className === 'dgr-tab')
  assert.equal(scopeTabs.length, 3)
  assert.ok(scopeTabs.every((node) => node.props.role === 'tab'))
  assert.equal(scopeTabs[0].props['aria-selected'], 'true')
  assert.equal(scopeTabs[1].props['aria-selected'], 'false')
  scopeTabs[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-tab')[1].props['aria-selected'], 'true')
  assert.ok(textOf(tree).includes('abc1234'), 'the commit tab lists commits')
  const marks = findAll(tree, (node) => node.props.className === 'dgr-review-mark')
  assert.equal(marks.length, 1, 'a commit that already has a review is marked in the list, without expanding it')
  assert.equal(marks[0].props['data-status'], 'done')
  assert.equal(marks[0].props['data-stale'], '1', 'a stale result is marked as such')
  assert.equal(marks[0].props.title, 'review.tag.done · review.mark.stale', 'the tooltip repeats the short tag, stale suffix included')
  assert.equal(textOf(marks[0]), 'review.tag.done · review.mark.stale', 'the tag names only the review state, with no problem/interpretation counts')
  assert.equal(findAll(findAll(tree, (node) => node.props.className === 'dgr-subject-line')[0], (node) => node.props.className === 'dgr-review-mark').length, 1, 'the tag sits right after the commit title')
  assert.ok(calls.some((call) => call.method === 'reviewList' && call.body.sessionId === 'session-1' && call.body.root === '/repo'), 'the summaries are asked for the session repository once it is known')
  findAll(tree, (node) => node.props.className === 'dgr-tab')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  /* A scope change resets the tab choice to the summary; pick Problems again. */
  assert.equal(cardTabs()[0].props['aria-selected'], true, 'a scope change lands back on the summary tab')
  cardTabs()[1].props.onClick()
  tree = await settle(runtime, Panel, props)

  /* Selecting the problem card opens it in place, opens and fetches its file, marks every cited row, and reveals the first anchor. */
  const cardHeads = () => findAll(tree, (node) => node.props.className === 'dgr-card-head')
  const activeCards = () => findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.includes('dgr-problem') && node.props.className.includes('is-active'))
  assert.equal(cardHeads()[0].props['aria-expanded'], false)
  const scrollsBeforeOpen = runtime.scrolls.length
  cardHeads()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardHeads()[0].props['aria-expanded'], true, 'the selected card is expanded')
  assert.ok(textOf(tree).includes('review.required') && textOf(tree).includes('建议一') && textOf(tree).includes('建议二'), 'the open card shows severity and handling choices')
  assert.ok(textOf(tree).includes('问题成立的依据') && textOf(tree).includes('问题的影响'), 'the open card shows evidence and impact')
  assert.deepEqual(refChips(tree).map(textOf), ['app.js:2', 'app.js:4'])
  assert.deepEqual(refChips(tree).map((node) => node.props['data-anchor-index']), [0, 1], 'each anchor entry carries its connector index')
  const diff = calls.find((call) => call.method === 'diff')
  assert.deepEqual(diff.body, { sessionId: 'session-1', root: '/repo', scope: 'workspace', path: 'app.js' })
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'every cited row is marked for the connectors')
  assert.deepEqual(highlightedAnchors(tree), [], 'a freshly opened problem lights nothing: every connector starts gray')
  assert.equal(refChips(tree).some((node) => node.props['aria-current'] === 'true'), false, 'no reference chip is current yet')
  assert.equal(activeCards().length, 1, 'the selected problem is marked')
  assert.deepEqual(runtime.scrolls.slice(scrollsBeforeOpen), [{ anchor: 'app.js:new:2', options: { block: 'center' } }], 'opening scrolls to the first reference in code-pane order, lighting nothing')

  /* The open head folds the card back; the diff stays open and nothing in it stays marked. */
  cardHeads()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(activeCards().length, 0, 'the head toggles the card closed')
  assert.deepEqual(highlightedAnchors(tree), [], 'folding the card clears the code highlight')
  assert.deepEqual(connectorAnchors(tree), [], 'an unselected card leaves no row for connectors or reveal')
  assert.equal(softMarkedRows(tree).length, 0, 'no row keeps a soft marker for a card that is not selected')
  assert.equal(findAll(tree, (node) => node.type === 'div' && node.props.role === 'button' && node.props['data-k'] !== undefined).length, 0, 'diff rows are not clickable')
  cardHeads()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(activeCards().length, 1, 'a second click on the head reopens the card')
  assert.deepEqual(highlightedAnchors(tree), [], 'reopening starts gray again')
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'both anchors connect again')
  assert.deepEqual(runtime.scrolls.slice(scrollsBeforeOpen).at(-1), { anchor: 'app.js:new:2', options: { block: 'center' } }, 'reopening scrolls to the topmost reference again')

  /* The open card has an inline chat box: a message goes straight to the review AI, no dialog. */
  routes.reviewState = routes.reviewAsk
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-modal').length, 0, 'no modal is needed')
  const chat = findAll(tree, (node) => node.props.className === 'dgr-chat-input')[0]
  assert.ok(chat && chat.type === 'textarea', 'the open card carries the chat box')
  chat.props.onChange({ target: { value: '为什么？' } })
  tree = await settle(runtime, Panel, props)
  const send = findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0]
  assert.equal(send.props['aria-label'], 'review.send')
  assert.equal(findAll(send, (node) => node.type === 'svg').length, 1, 'the send control is the round up-arrow icon')
  findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const ask = calls.find((call) => call.method === 'reviewAsk')
  assert.deepEqual({ target: ask.body.target, id: ask.body.id, question: ask.body.question }, { target: 'problem', id: 'p1', question: '为什么？' })
  assert.ok(textOf(tree).includes('为什么？') && textOf(tree).includes('review.working'), 'the pending question shows under the problem card')
  assert.ok(textOf(tree).includes('review.cancel'), 'a pending request shows progress and a cancel action')

  /* A reference chip lights that anchor, moves the reveal to it, and marks itself current; a second click unlights it. */
  refChips(tree)[1].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(runtime.scrolls.at(-1), { anchor: 'app.js:new:4', options: { block: 'center' } }, 'a reference click reveals its line')
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:4'], 'only the clicked anchor is lit')
  assert.deepEqual(refChips(tree).map((node) => node.props['aria-current'] === 'true'), [false, true], 'the clicked chip alone is current')
  refChips(tree)[1].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(highlightedAnchors(tree), [], 'clicking the lit chip again unlights it')
  assert.equal(activeCards().length, 1, 'the card stays open')
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'the connectors stay, all gray')
  refChips(tree)[1].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:4'], 'a third click lights it again')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-card-detail')[0].props.onClick, undefined, 'the open detail itself is not a click target')

  /* Settings: open, edit the template, save through the Host, and see the confirmation. */
  findAll(tree, button('⚙'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(textOf(tree).includes('review.settings.hint'))
  routes.reviewSave = { ...routes.reviewSettings, usingDefault: false, template: '新模板' }
  const templateArea = () => findAll(tree, (node) => node.type === 'textarea' && node.props.id === 'dgr-ai-template')[0]
  assert.equal(templateArea().props.value, '模板')
  findAll(tree, button('review.settings.reset'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(templateArea().props.value, '默认模板', 'Fill defaults restores the template shipped with the plugin')
  templateArea().props.onChange({ target: { value: '新模板' } })
  tree = await settle(runtime, Panel, props)
  findAll(tree, button('review.settings.save'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const saved = calls.find((call) => call.method === 'reviewSave').body
  assert.equal(saved.template, '新模板')
  assert.deepEqual(Object.keys(saved).sort(), ['sessionId', 'template'], 'the settings payload is the template alone')
  assert.ok(textOf(tree).includes('review.settings.saved') && textOf(tree).includes('review.settings.override'))

  /* No result: the overall tab is the start state; click through to the pending loading state. */
  routes.reviewStart = routesFor({}).reviewStart
  routes.reviewState = { key: 'k', status: 'idle', result: null, qa: {}, stale: false, error: null, dropped: [] }
  findAll(tree, button('review.settings.back'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  /* Toggle scope and back to re-read the now idle reviewState: an idle scope keeps the pane hidden. */
  findAll(tree, (node) => node.props.className === 'dgr-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-tab')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-notes-pane').length, 0, 'an idle scope shows no review pane')
  recordsToggle(tree).props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 1, 'the toggle opens the pane, and the start control is the same in-box send button')
  routes.reviewState = routes.reviewStart
  const stateCallsBeforeStart = calls.filter((call) => call.method === 'reviewState').length
  findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(calls.filter((call) => call.method === 'reviewStart').length, 1)
  const loading = findAll(tree, (node) => node.props.className === 'dgr-review dgr-review-loading')[0]
  assert.ok(loading, 'a full review without a result uses the centered loading state')
  assert.equal(loading.props.role, 'status')
  assert.equal(loading.props['aria-busy'], 'true')
  assert.equal(findAll(loading, (node) => node.props.className === 'dgr-spinner').length, 1)
  assert.equal(findAll(loading, button('review.cancel')).length, 1)
  assert.equal(findAll(loading, (node) => node.props.className === 'dgr-pending-cancel').length, 1, 'cancel is a plain text action')
  assert.equal(findAll(loading, (node) => node.props.className === 'dgr-banner').length, 0, 'the loading state has no boxed status strip')
  assert.ok(
    calls.filter((call) => call.method === 'reviewState').length > stateCallsBeforeStart,
    'a request that just became pending restarts the state poll',
  )
  routes.reviewState = routesFor({}).reviewState
  routes.reviewCancel = routesFor({}).reviewCancel
  findAll(tree, button('review.cancel'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(calls.filter((call) => call.method === 'reviewCancel').length, 1)
})

test('a Host without the review route hides the review actions and still renders the panel', async () => {
  const routes = routesFor({})
  const { Panel, runtime } = await loadPanel(new Proxy(routes, {
    get: (target, key) => (String(key).startsWith('review') ? undefined : target[key]),
    has: (target, key) => !String(key).startsWith('review') && key in target,
  }))
  const tree = await settle(runtime, Panel, { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key })
  const text = textOf(tree)
  assert.ok(!text.includes('review.start') && !text.includes('review.settings'))
  assert.ok(text.includes('app.js') && text.includes('new.js'), 'the working-tree view still renders')
})

test('expanding a commit opens its message and file list', async () => {
  const routes = routesFor({})
  routes.commit = {
    short: 'abc1234', subject: 's', author: 'A', email: 'a@b', body: 'body text',
    files: [
      { path: 'app.js', added: 1, deleted: 0, binary: false, status: 'M' },
      { path: 'README.md', added: 1, deleted: 0, binary: false, status: 'M' },
    ],
  }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  const headers = () => findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')
  assert.equal(headers().length, 1)
  headers()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-block' && node.props['data-open'] === '1').length, 1)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-block-body').length, 1)
  /* File rows inside the expanded commit carry no caret of their own: the status badge sits on the subject column. */
  const itemRows = findAll(findAll(tree, (node) => node.props.className === 'dgr-block-body')[0], (node) => node.props.className === 'dgr-item')
  assert.equal(itemRows.length, 2)
  assert.ok(itemRows.every((item) => findAll(item, (node) => node.props.className === 'dgr-caret').length === 0), 'no caret dot in front of the commit files')
  assert.ok(itemRows.every((item) => findAll(item, (node) => node.props.className === 'dgr-badge').length === 1), 'the status badge leads each file row')
  assert.ok(textOf(tree).includes('body text'), 'the expanded message renders')
  const toolbarButton = () => findAll(tree, (node) => node.props.className === 'dgr-toolbar')[0]
    .children.flatMap((child) => findAll(child, (node) => node.type === 'button'))
  assert.deepEqual(toolbarButton().map((node) => node.props['aria-label']), ['expandAll'], 'one icon toggle replaces the two toolbar buttons')
  assert.equal(textOf(toolbarButton()[0]), '', 'the toggle is icon-only')
  assert.equal(findAll(toolbarButton()[0], (node) => node.type === 'svg').length, 1)
  assert.equal(toolbarButton()[0].props['aria-pressed'], false)
  toolbarButton()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(toolbarButton().map((node) => node.props['aria-label']), ['collapseAll'])
  assert.equal(toolbarButton()[0].props['aria-pressed'], true)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-row' && node.props['data-open'] === '1').length, 2, 'the toggle opens every file')
  toolbarButton()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(toolbarButton().map((node) => node.props['aria-label']), ['expandAll'])
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-row' && node.props['data-open'] === '1').length, 0, 'the same toggle closes every file')
})

test('review keys include the Session and ignore an expanded commit in the workspace view', async () => {
  const routes = routesFor({})
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const workspaceKey = calls.filter((call) => call.method === 'reviewState').at(-1).body.key
  assert.equal(workspaceKey, 'session-1|/repo|workspace')

  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const commitKey = calls.filter((call) => call.method === 'reviewState').at(-1).body.key
  assert.equal(commitKey, 'session-1|/repo|commit:abc1234')

  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'changes').props.onClick()
  tree = await settle(runtime, Panel, props)
  const workspaceCalls = calls.filter((call) => call.method === 'reviewState' && call.body.key === workspaceKey)
  assert.ok(workspaceCalls.length >= 2, 'returning to the workspace reuses its canonical review key')
  assert.ok(calls.every((call) => call.method !== 'reviewState' || call.body.key.startsWith('session-1|')))
})

test('a subagent session shows the review of its conversation root', async () => {
  const routes = routesFor({})
  const { Panel, runtime, calls, module } = await loadPanel(routes)
  const byId = {
    'root-1': { id: 'root-1' },
    'child-1': { id: 'child-1', origin: 'subagent', parentId: 'root-1' },
    'grandchild-1': { id: 'grandchild-1', origin: 'subagent', parentId: 'child-1' },
    'fork-1': { id: 'fork-1', origin: 'side', parentId: 'root-1' },
  }
  assert.equal(module.__test.reviewSessionOf(byId, 'grandchild-1'), 'root-1', 'subagent edges climb to the conversation root')
  assert.equal(module.__test.reviewSessionOf(byId, 'fork-1'), 'fork-1', 'a non-subagent edge starts its own conversation')
  assert.equal(module.__test.reviewSessionOf(byId, 'root-1'), 'root-1')

  const props = {
    sessionId: 'grandchild-1',
    useSessions: (select) => select({ byId }),
    useTabInfo: () => ({ tab: { visible: true, signal: undefined } }),
    t: (key) => key,
  }
  const tree = await settle(runtime, Panel, props)
  const states = calls.filter((call) => call.method === 'reviewState')
  assert.ok(states.length > 0)
  assert.ok(states.every((call) => call.body.sessionId === 'root-1'),
    'review requests use the root Session, not the subagent Session')
  assert.equal(states.at(-1).body.key, 'root-1|/repo|workspace', 'the review key names the conversation root')
  assert.ok(calls.some((call) => call.method === 'status' && call.body.sessionId === 'grandchild-1'),
    'repository browsing still uses the page’s own Session')
  assert.ok(textOf(tree).includes('整体说明：改了第二行。'), 'the root review result shows on the subagent page')
})

test('a stale review disables the card chat so a partial update cannot target old code', async () => {
  const routes = routesFor({})
  routes.reviewState = { ...routes.reviewState, stale: true }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  /* The summary tab is the landing tab; the problem card sits under the Problems tab. */
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const chat = findAll(tree, (node) => node.props.className === 'dgr-chat-input')
  assert.equal(chat.length, 1)
  assert.equal(chat[0].props.disabled, true, 'the chat box is disabled')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.disabled, true, 'sending is disabled too')
  assert.ok(textOf(tree).includes('review.stale'))
  /* The overall thread stays usable when stale: that is where a re-review is asked for now. */
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const overallChat = findAll(tree, (node) => node.props.className === 'dgr-chat-input')[0]
  assert.equal(overallChat.props.disabled, false, 'overall chat is enabled for a stale result')
  overallChat.props.onChange({ target: { value: '重新审核' } })
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.disabled, false)
})

test('a review start keeps the review page in front when another sidebar plugin switches away', async () => {
  const routes = routesFor({})
  routes.reviewStart = routesFor({}).reviewStart
  /* A sidebar plugin (dsh-better-sidebar) opens its Tasks page once the review subagent appears. */
  const focused = []
  let active = { id: 'review-tab', kind: 'review' }
  const sidebarRight = {
    active: () => active,
    tabsIn: () => [{ id: 'review-tab', kind: 'review' }],
    focus: (id) => { focused.push(id); active = { id, kind: 'review' } },
  }
  routes.reviewState = { key: 'k', status: 'idle', result: null, qa: {}, stale: false, error: null, dropped: [] }
  const { Panel, inject, runtime, tabTypes } = await loadPanel(routes, { sidebarRight })
  assert.equal(tabTypes[0].keepMounted, true, 'the body survives the takeover, so the chosen tab and expanded commit are not lost')
  const props = { ...inject('session-1'), useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  /* Start the first review from the start page the toggle opens. */
  recordsToggle(tree).props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  /* Takeover during the start window: undone. */
  active = { id: 'tasks', kind: 'subagent' }
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.deepEqual(focused, ['review-tab'], 'the review page is brought back to the front')
  /* Once the window has closed, the reader chooses the tab. */
  await new Promise((resolve) => setTimeout(resolve, 1700))
  active = { id: 'tasks', kind: 'subagent' }
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.deepEqual(focused, ['review-tab'], 'no refocus after the window')
})

test('selecting a card in a branch comparison opens its row without fetching per-file diffs', async () => {
  const routes = routesFor({})
  routes.branches = {
    current: 'main', detached: false, remote: [],
    local: [{ name: 'dev', sha: 'd1', upstream: undefined, ahead: 0, behind: 0, date: new Date().toISOString(), subject: 's', unpushed: 0 }],
  }
  /* The comparison has a review of its own, so reviewList lists it. */
  routes.reviewList = { reviews: [
    ...routes.reviewList.reviews,
    { key: 'session-1|/repo|range:dev...HEAD', scope: { kind: 'range', base: 'dev', head: 'HEAD' }, status: 'done', stale: false, problems: 2, interpretations: 1 },
  ] }
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'branches').props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, button('branch.compare'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(calls.findLast((call) => call.method === 'reviewState').body.key, 'session-1|/repo|range:dev...HEAD')
  const diffsBefore = calls.filter((call) => call.method === 'diff').length
  /* The comparison already holds every file's diff, so selecting a card only opens the row. */
  /* The summary tab is the landing tab; the problem card sits under the Problems tab. */
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(calls.filter((call) => call.method === 'diff').length, diffsBefore, 'no per-file diff is fetched')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-row' && node.props['data-open'] === '1').length, 1, 'the cited file is expanded in place')
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'both anchors connect')
  assert.deepEqual(highlightedAnchors(tree), [], 'a freshly opened card lights nothing')
  assert.deepEqual(runtime.scrolls, [{ anchor: 'app.js:new:2', options: { block: 'center' } }], 'opening scrolls to the first reference in code-pane order')
})

test('switching repositories sends subsequent commit requests to the new root', async () => {
  const routes = routesFor({})
  const status = routes.status
  routes.status = (body) => ({ ...status, root: body.root ?? '/repo' })
  routes.repos = { cwd: '/repo', current: '/repo', repos: ['/repo', '/repo/sub'] }
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-repo-btn')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-pick').find((node) => textOf(node) === 'sub').props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const commit = calls.findLast((call) => call.method === 'commit')
  assert.equal(commit.body.root, '/repo/sub')
})

test('connectors are emitted for every anchor even when files are outside the viewport', async () => {
  const { module } = await loadPanel(routesFor({}))
  const { connectorEnds, activeAnchorIndex } = module.__test
  const ends = connectorEnds([
    [{ top: 20, bottom: 36 }],
    [{ top: 150, bottom: 166 }],
    [{ top: 700, bottom: 716 }],
    [{ top: 780, bottom: 796 }],
    [],
  ], { top: 100, bottom: 500 }, 80, 420)
  assert.equal(ends.length, 5)
  assert.equal(ends[0].edge, 'above')
  assert.equal(ends[1].edge, null)
  assert.equal(ends[1].y1, (150 + 166) / 2 - 80)
  assert.equal(ends[2].edge, 'below')
  assert.equal(ends[3].edge, 'below')
  assert.ok(ends[2].y1 !== ends[3].y1, 'multiple offscreen anchors get separate connector ends')
  assert.equal(ends[4], null)
  const anchors = [
    { path: 'app.js', side: 'new', startLine: 2, endLine: 2 },
    { path: 'app.js', side: 'new', startLine: 4, endLine: 4 },
    { path: 'other.js', side: 'new', startLine: 9, endLine: 9 },
  ]
  assert.equal(activeAnchorIndex(anchors, null), 0)
  assert.equal(activeAnchorIndex(anchors, anchors[1]), 1)
  assert.equal(activeAnchorIndex(anchors, { ...anchors[2], note: '同一位置的副本' }), 2)
  assert.equal(activeAnchorIndex(anchors, { path: 'missing.js', side: 'new', startLine: 1, endLine: 1 }), 0)
})

test('the overlay maps file-and-line references onto rendered rows and nothing else', async () => {
  const { module } = await loadPanel(routesFor({}))
  const { overlayRows } = module.__test
  /* git's rows: ctx 1 | del old 2 | add new 2 | ctx 3 | add 4 — the overlay is the only place that knows this. */
  const rows = [
    { kind: 'ctx', oldNo: 1, newNo: 1 },
    { kind: 'del', oldNo: 2 },
    { kind: 'add', newNo: 2 },
    { kind: 'ctx', oldNo: 3, newNo: 3 },
    { kind: 'add', newNo: 4 },
  ]
  const ref = (side, startLine, endLine) => ({ path: 'app.js', side, startLine, endLine })
  /* No card: nothing. */
  assert.deepEqual(overlayRows(rows, [], -1), rows.map(() => ({ anchors: [], lit: false })), 'no references leave the rows bare')
  /* A new-side reference 2–3 meets the add row and the ctx row; the del row is not its business. */
  const span = overlayRows(rows, [ref('new', 2, 3)], 0)
  assert.deepEqual(span[2], { anchors: ['app.js:new:2'], lit: true }, 'the added row is cited and lit')
  assert.deepEqual(span[3], { anchors: ['app.js:new:3'], lit: true }, 'the context row is cited by its new number')
  assert.deepEqual(span[1], { anchors: [], lit: false }, 'the deleted row before it is left alone')
  /* An old-side reference 2–3 meets the del row and the ctx row; the add row between is painted but carries no id. */
  const bridged = overlayRows(rows, [ref('old', 2, 3)], 0)
  assert.deepEqual(bridged[2], { anchors: [], lit: true }, 'the bridged add row gets the bar only')
  assert.deepEqual(bridged[3], { anchors: ['app.js:old:3'], lit: true }, 'the context row is cited by its old number')
  /* An old-side reference cites a context row by its old number; a new-side one by its new number; a row can carry both. */
  const both = overlayRows(rows, [ref('old', 2, 3), ref('new', 1, 3)], 1)
  assert.deepEqual(both[3], { anchors: ['app.js:old:3', 'app.js:new:3'], lit: true }, 'the context row answers to both references')
  assert.deepEqual(both[1], { anchors: ['app.js:old:2'], lit: true }, 'a row inside the active span is painted even when only the other reference cites it')
  assert.deepEqual(both[0], { anchors: ['app.js:new:1'], lit: true }, 'the active old-side reference lights its own rows only')
  /* Active -1: every cited row keeps its id, nothing is painted. */
  const unlit = overlayRows(rows, [ref('old', 2, 3)], -1)
  assert.deepEqual(unlit.map((entry) => entry.lit), [false, false, false, false, false], 'nothing is painted without an active reference')
  assert.deepEqual(unlit[1].anchors, ['app.js:old:2'], 'ids do not depend on the active reference')
})

test('one connector lands on the center of each matching block entry', async () => {
  const { module } = await loadPanel(routesFor({}))
  const { connectorEnds, connectorLinks } = module.__test
  const from = connectorEnds([
    [{ top: 20, bottom: 36 }],
    [{ top: 320, bottom: 336 }],
  ], { top: 0, bottom: 200 }, 0, 400)
  const to = connectorEnds([
    [{ top: 120, bottom: 148 }],
    [{ top: 700, bottom: 728 }],
  ], { top: 100, bottom: 300 }, 0, 400)
  const links = connectorLinks(from, to, 1, 40)
  assert.equal(links.length, 2, 'both blocks get a connector')
  assert.equal(links[0].y2, 134, 'the first line lands on the first entry, not the card center')
  assert.equal(to[1].edge, 'below', 'an off-screen entry still keeps its own connector end')
  assert.notEqual(links[0].y2, links[1].y2)
  assert.equal(links[0].active, false)
  assert.equal(links[1].active, true)
  const unlitLinks = connectorLinks(from, to, -1, 40)
  assert.ok(unlitLinks.every((link) => link.active === false), 'a freshly opened card has every connector muted')
})

test('workspace unstaged and untracked groups each have their own expand toggle', async () => {
  const routes = routesFor({})
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const openRows = () => findAll(tree, (node) => node.props.className === 'dgr-row' && node.props['data-open'] === '1').length
  const baseline = openRows()
  const toggleOf = (title) => {
    const heads = findAll(tree, (node) => node.props.className === 'dgr-sec-head')
      .filter((node) => textOf(node).startsWith(`${title} (`))
    assert.equal(heads.length, 1, `one ${title} group with a toggle`)
    return findAll(heads[0], (node) => node.type === 'button')[0]
  }
  const labelOf = (title) => toggleOf(title).props['aria-label']
  assert.equal(labelOf('unstaged'), 'expandAll')
  assert.equal(labelOf('untracked'), 'expandAll')
  assert.equal(textOf(toggleOf('unstaged')), '', 'group toggles are icon-only')
  assert.equal(findAll(toggleOf('unstaged'), (node) => node.type === 'svg').length, 1)

  toggleOf('unstaged').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(labelOf('unstaged'), 'collapseAll')
  assert.equal(labelOf('untracked'), 'expandAll', 'groups toggle independently')
  assert.equal(openRows(), baseline + 1)

  toggleOf('untracked').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(labelOf('unstaged'), 'collapseAll')
  assert.equal(labelOf('untracked'), 'collapseAll')
  assert.equal(openRows(), baseline + 2)

  toggleOf('unstaged').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(labelOf('unstaged'), 'expandAll')
  assert.equal(labelOf('untracked'), 'collapseAll', 'collapsing one group leaves the other open')
  assert.equal(openRows(), baseline + 1)
})

test('interpretation cards group multi-block meaning separately from problem cards', async () => {
  const routes = routesFor({})
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const interpretationTab = findAll(tree, (node) => node.props.className === 'dgr-card-tab')
    .find((node) => textOf(node).startsWith('review.interpretations'))
  assert.ok(interpretationTab)
  interpretationTab.props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.includes('dgr-problem')).length, 0)
  const cards = findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-interpretation'))
  assert.equal(cards.length, 1)
  /* Compact until selected: only the title; content and file locations sit inside the open card. */
  assert.equal(findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-block-row')).length, 0, 'block rows wait inside the card')
  assert.ok(textOf(cards[0]).includes('改了第二行') && !textOf(cards[0]).includes('app.js:'), 'the compact row shows the full title and no file preview')
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(textOf(tree).includes('这一段功能在做什么'))
  assert.ok(textOf(tree).includes('旧行为') && textOf(tree).includes('新行为'), 'the open card shows before/after')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-input').length, 1, 'an interpretation card carries the same chat box')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.disabled, true, 'the empty chat box cannot send')
  const blockRows = findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-block-row'))
  assert.equal(blockRows.length, 2, 'each code block is a clickable row')
  assert.deepEqual(blockRows.map((node) => node.props['data-anchor-index']), [0, 1], 'each block row is the connector entry for its own block')
  assert.ok(textOf(blockRows[0]).includes('关键改动') && textOf(blockRows[0]).includes('app.js:2'))
  assert.ok(textOf(blockRows[1]).includes('另一个改动点') && textOf(blockRows[1]).includes('app.js:4'))
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'every block of the open card has rows for its own connector')
  assert.deepEqual(highlightedAnchors(tree), [], 'opening the card lights nothing: both connectors start gray')
  assert.equal(blockRows.some((node) => node.props['aria-current'] === 'true'), false, 'no block row is current yet')
  blockRows[1].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  const selected = findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.includes('dgr-interpretation') && node.props.className.includes('is-active'))
  assert.equal(selected.length, 1)
  const currentRows = findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-block-row') && node.props.className.split(' ').includes('is-current'))
  assert.equal(currentRows.length, 1, 'the selected block row is marked as current')
  assert.ok(textOf(currentRows[0]).includes('另一个改动点'))
  assert.ok(textOf(tree).includes('旧行为') && textOf(tree).includes('新行为'))
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'both blocks keep their connector rows')
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:4'], 'the code highlight switches to this block only')
  assert.deepEqual(runtime.scrolls.at(-1), { anchor: 'app.js:new:4', options: { block: 'center' } }, 'the clicked block row connects to its own code')
  const selectedRows = findAll(tree, (node) => node.props.className === 'dgr-block-row')
  selectedRows[0].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  const movedCurrent = findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-block-row') && node.props.className.split(' ').includes('is-current'))
  assert.equal(movedCurrent.length, 1)
  assert.ok(textOf(movedCurrent[0]).includes('关键改动'))
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:2'], 'the code highlight switches to the other block')
  assert.deepEqual(runtime.scrolls.at(-1), { anchor: 'app.js:new:2', options: { block: 'center' } })
  /* Clicking the lit block again only unlights it: the card stays open, no block is current, nothing is painted. */
  const blockRowsOf = () => findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-block-row'))
  blockRowsOf()[0].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.includes('dgr-interpretation') && node.props.className.includes('is-active')).length, 1, 'the card stays open')
  assert.equal(blockRowsOf().length, 2, 'the block rows stay listed')
  assert.equal(blockRowsOf().some((node) => node.props['aria-current'] === 'true'), false, 'no block row is current any more')
  assert.ok(textOf(tree).includes('旧行为') && textOf(tree).includes('新行为'), 'the card content stays visible')
  assert.deepEqual(highlightedAnchors(tree), [], 'unlighting a block clears the code highlight')
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:2', 'app.js:new:4'], 'the connectors stay while the card is open')
  /* Clicking the unlit block lights it again without leaving the card. */
  blockRowsOf()[0].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:2'], 'the same block lights again')
  assert.deepEqual(runtime.scrolls.at(-1), { anchor: 'app.js:new:2', options: { block: 'center' } }, 'relighting reveals its code')
  /* The card head is still what folds the card. */
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(blockRowsOf().length, 0, 'the head folds the card')
})

test('a lit anchor paints one continuous bar across a deleted row of the other side', async () => {
  /* Fixture rows: ctx 1, del old 2, add new 2, ctx 3, add 4. An old-side anchor
     from 2 to 3 spans the del row and the ctx row; the add row between them
     belongs to the new side, so it gets the bar but no connector anchor. */
  const routes = routesFor({})
  const base = routes.reviewState
  routes.reviewState = {
    ...base,
    result: {
      ...base.result,
      problems: [{ ...base.result.problems[0], anchors: [{ path: 'app.js', side: 'old', startLine: 2, endLine: 3 }] }],
    },
  }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(refChips(tree).map(textOf), ['app.js:旧 2–3'], 'the chip names the old-side range')
  assert.deepEqual(connectorAnchors(tree), ['app.js:old:2', 'app.js:old:3'], 'connectors still target the exact old-side rows')
  assert.deepEqual(paintedRows(tree), [], 'opening the card paints nothing')
  assert.deepEqual(runtime.scrolls, [{ anchor: 'app.js:old:2', options: { block: 'center' } }], 'and scrolls to the topmost reference without lighting it')
  refChips(tree)[0].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(paintedRows(tree), [['del', 'app.js:old:2'], ['add', null], ['ctx', 'app.js:old:3']], 'the lit bar runs from the first to the last row without a gap at the red row')
  assert.equal(refChips(tree)[0].props['aria-current'], 'true', 'the clicked chip is current')
  assert.deepEqual(runtime.scrolls.at(-1), { anchor: 'app.js:old:2', options: { block: 'center' } }, 'the reveal lands on the first exact row of the clicked reference')
})

test('a clicked reference is revealed only after every cited file has rendered', async () => {
  /* Two cited files: app.js answers at once, other.js stays pending until released.
     A diff that lands above the target would push it out of view, so the reveal waits. */
  const routes = routesFor({})
  const base = routes.reviewState
  const appFile = routes.diff.files[0]
  const other = { ...appFile, path: 'other.js', oldPath: 'other.js' }
  routes.reviewState = {
    ...base,
    result: {
      ...base.result,
      problems: [{
        ...base.result.problems[0],
        anchors: [
          { path: 'app.js', side: 'new', startLine: 2, endLine: 2 },
          { path: 'other.js', side: 'new', startLine: 4, endLine: 4 },
        ],
      }],
    },
  }
  let release
  routes.diff = (body) => (body.path === 'other.js' ? new Promise((resolve) => { release = () => resolve({ files: [other] }) }) : { files: [appFile] })
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(runtime.scrolls.length, 0, 'opening the card does not scroll')
  refChips(tree)[0].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:2'], 'the clicked reference lights at once')
  assert.equal(runtime.scrolls.length, 0, 'but the reveal waits while other.js is still loading')
  release()
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(runtime.scrolls, [{ anchor: 'app.js:new:2', options: { block: 'center' } }], 'once every cited file has rendered the reveal lands exactly once')
})

test('a reference that is not the first of its file is lit by its own index', async () => {
  /* Three blocks: two in index.js, the third in app.js. Clicking the third makes
     it active at index 2; the app.js hunk must still paint, so the overlay must
     keep the card's indices instead of a per-file subset's. */
  const routes = routesFor({})
  const base = routes.reviewState
  routes.reviewState = {
    ...base,
    result: {
      ...base.result,
      interpretations: [{
        id: 'i1',
        title: '三块',
        intent: '跨文件',
        blocks: [
          { path: 'index.js', side: 'new', startLine: 67, endLine: 73, note: '第一块' },
          { path: 'index.js', side: 'new', startLine: 78, endLine: 83, note: '第二块' },
          { path: 'app.js', side: 'new', startLine: 4, endLine: 4, note: '第三块' },
        ],
      }],
    },
  }
  routes.diff = (body) => (body.path === 'index.js' ? { files: [] } : { files: [routes.diff.files[0]] })
  const appFile = routesFor({}).diff.files[0]
  routes.diff = (body) => (body.path === 'index.js' ? { files: [] } : { files: [appFile] })
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const interpretationTab = findAll(tree, (node) => node.props.className === 'dgr-card-tab').find((node) => textOf(node).startsWith('review.interpretations'))
  interpretationTab.props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const blockRowsOf = () => findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').includes('dgr-block-row'))
  assert.deepEqual(blockRowsOf().map((node) => node.props['data-anchor-index']), [0, 1, 2], 'the three blocks keep their card indices')
  blockRowsOf()[2].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:4'], 'the third block lights its app.js row although it is the first reference of that file')
  assert.deepEqual(connectorAnchors(tree), ['app.js:new:4'], 'and its connector lands on the same row')
  assert.equal(blockRowsOf()[2].props['aria-current'], 'true', 'the clicked block is current')
})

test('cards keep the review AI reference order and open on its first reference', async () => {
  /* The comparison lists other.js above app.js and the card cites app.js line 4
     before line 2: the chips keep the card order; opening scrolls to its first. */
  const routes = routesFor({})
  const appFile = routes.diff.files[0]
  const other = { ...appFile, path: 'other.js', oldPath: 'other.js' }
  routes.branches = {
    current: 'main', detached: false, remote: [],
    local: [{ name: 'dev', sha: 'd1', upstream: undefined, ahead: 0, behind: 0, date: new Date().toISOString(), subject: 's', unpushed: 0 }],
  }
  /* The comparison has a review of its own, so reviewList lists it. */
  routes.reviewList = { reviews: [
    ...routes.reviewList.reviews,
    { key: 'session-1|/repo|range:dev...HEAD', scope: { kind: 'range', base: 'dev', head: 'HEAD' }, status: 'done', stale: false, problems: 2, interpretations: 1 },
  ] }
  routes.diff = { files: [other, appFile] }
  const base = routes.reviewState
  routes.reviewState = {
    ...base,
    result: {
      ...base.result,
      problems: [{
        ...base.result.problems[0],
        anchors: [
          { path: 'app.js', side: 'new', startLine: 4, endLine: 4 },
          { path: 'app.js', side: 'new', startLine: 2, endLine: 2 },
          { path: 'other.js', side: 'new', startLine: 4, endLine: 4 },
        ],
      }],
    },
  }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'branches').props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, button('branch.compare'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(refChips(tree).map(textOf), ['app.js:4', 'app.js:2', 'other.js:4'], 'chips keep the card order, whatever the code pane lists')
  assert.deepEqual(refChips(tree).map((node) => node.props['data-anchor-index']), [0, 1, 2], 'each chip carries its own index')
  assert.deepEqual(runtime.scrolls.at(-1), { anchor: 'app.js:new:4', options: { block: 'center' } }, 'opening scrolls to the first reference of the card')
  assert.deepEqual(highlightedAnchors(tree), [], 'and still lights nothing')
  refChips(tree)[0].props.onClick({ stopPropagation() {} })
  tree = await settle(runtime, Panel, props)
  assert.deepEqual(highlightedAnchors(tree), ['app.js:new:4'], 'clicking the first chip lights it')
  assert.equal(refChips(tree)[0].props['aria-current'], 'true')
})

test('the records toggle opens the review pane and each record opens its scope', async () => {
  const routes = routesFor({})
  const done = routesFor({}).reviewState
  /* The working tree has no result yet: the pane stays hidden until the toggle opens it. */
  routes.reviewState = (body) => (body.key.endsWith('|workspace')
    ? { key: body.key, status: 'idle', result: null, qa: {}, stale: false, error: null }
    : { ...done, key: body.key })
  routes.reviewList = { reviews: [
    { key: 'session-1|/repo|workspace', scope: { kind: 'workspace' }, status: 'pending', stale: false, problems: 0, interpretations: 0 },
    { key: 'session-1|/repo|commit:abc1234', scope: { kind: 'commit', sha: 'abc1234' }, status: 'done', stale: false, problems: 1, interpretations: 1 },
    { key: 'session-1|/repo|range:dev...HEAD', scope: { kind: 'range', base: 'dev', head: 'HEAD' }, status: 'done', stale: true, problems: 0, interpretations: 2 },
  ] }
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const notesPanes = () => findAll(tree, (node) => node.props.className === 'dgr-notes-pane').length
  const toggle = () => recordsToggle(tree)
  const records = () => findAll(tree, (node) => node.props.className === 'dgr-record')
  const selectedTab = () => findAll(tree, (node) => node.props.className === 'dgr-tab' && node.props['data-on'] === '1').map(textOf)[0]
  assert.equal(notesPanes(), 0, 'an idle scope keeps the review pane hidden')
  assert.equal(toggle().props['aria-pressed'], false, 'the records toggle sits at the right of the scope tabs')
  assert.ok(findAll(tree, (node) => node.props.className === 'dgr-tabs')[0].children.some((child) => child?.props?.role === 'tablist'), 'the scope tabs keep their tablist role')

  toggle().props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notesPanes(), 1, 'the toggle opens the pane')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 1, 'with the start page under the records')
  assert.equal(toggle().props['aria-pressed'], true)
  assert.deepEqual(records().map((node) => textOf(findAll(node, (child) => child.props.className === 'dgr-record-kind')[0])), ['changes', 'commits', 'branches'], 'records are listed in reading order: working tree, commits, comparisons')
  assert.deepEqual(records().map((node) => node.props['data-current']), ['1', '0', '0'], 'the record of the current scope is marked')
  assert.equal(records()[1].props['data-stale'], '0')
  assert.equal(records()[2].props['data-stale'], '1', 'a stale record is marked')

  /* The same button folds the page again. */
  toggle().props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(toggle().props['aria-pressed'], false, 'a second click folds the records page')
  assert.equal(records().length, 0)
  toggle().props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(records().length, 3, 'and a third opens it again')

  records()[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(selectedTab(), 'commits', 'a commit record switches to the commits tab')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-block' && node.props['data-open'] === '1').length, 1, 'and expands its commit')
  assert.equal(toggle().props['aria-pressed'], false, 'the records page folds once a scope is chosen')
  assert.equal(notesPanes(), 1, 'the result of that commit shows in the pane')
  assert.equal(records().length, 0, 'without the records page on top')

  toggle().props.onClick()
  tree = await settle(runtime, Panel, props)
  records()[2].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(selectedTab(), 'branches', 'a comparison record switches to the branches tab')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-bar').length, 1, 'and opens its comparison')
  assert.ok(calls.some((call) => call.method === 'diff' && call.body.scope === 'range' && call.body.base === 'dev' && call.body.head === 'HEAD'), 'the comparison diff is requested for the record refs')
})

test('the review home holds the start box and recent records; a linked record opens directly with a way back', async () => {
  const routes = routesFor({})
  const idle = { key: 'k', status: 'idle', result: null, qa: {}, stale: false, error: null, dropped: [] }
  const done = routesFor({}).reviewState
  routes.reviewState = (body) => (body.key.endsWith('|workspace')
    ? { ...idle, key: body.key }
    : { ...done, key: body.key })
  routes.reviewList = { reviews: [
    { key: 'session-1|/repo|commit:abc1234', scope: { kind: 'commit', sha: 'abc1234' }, status: 'done', stale: false, problems: 1, interpretations: 1 },
  ] }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const notes = () => findAll(tree, (node) => node.props.className === 'dgr-notes-pane')
  const back = () => findAll(tree, (node) => node.props.className === 'dgr-notes-back')
  const cardTabs = () => findAll(tree, (node) => node.props.className === 'dgr-card-tabs')
  const records = () => findAll(tree, (node) => node.props.className === 'dgr-record')
  assert.equal(notes().length, 0, 'an idle workspace keeps the pane hidden until the toggle opens the home')

  /* The toggle's landing page: the start box first, then the recent records. */
  recordsToggle(tree).props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notes().length, 1)
  assert.equal(cardTabs().length, 0, 'the home is not a review result')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 1, 'the home carries the start box')
  assert.ok(textOf(tree).includes('review.home.hint'))
  assert.ok(textOf(tree).includes('review.records.recent'), 'the home names the recent review list')
  assert.ok(textOf(tree).indexOf('review.home.hint') < textOf(tree).indexOf('review.records.recent'), 'the start box comes before the records')
  assert.equal(records().length, 1, 'the recent list is on the home')

  /* Moving to a reviewed commit while the home is open links straight to its record. */
  findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === 'commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(back().length, 1, 'the linked commit shows its record with a back control')
  assert.equal(cardTabs().length, 1, 'the record itself is displayed, not the home')
  assert.ok(!textOf(tree).includes('review.records.recent'))
  assert.equal(textOf(findAll(tree, (node) => node.props.className === 'dgr-notes-head')[0]), '← back', 'the record header carries only the back control, no 审核 label')

  /* The back control returns to the home; the record row reopens the result. */
  back()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs().length, 0)
  assert.ok(textOf(tree).includes('review.records.recent'))
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 1)
  assert.equal(recordsToggle(tree).props['aria-pressed'], true, 'the toggle reads as pressed while the home is open')
  records()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs().length, 1, 'a record row opens its review')
  assert.equal(back().length, 1)

  /* Without a current scope the home shows a state line instead of the start box. */
  back()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(textOf(tree).includes('review.home.pickCommit'), 'no expanded commit: the home names that state')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 0, 'and shows no start box')
})

test('the review home replaces the start box with a state line until the view names a reviewable scope', async () => {
  const routes = routesFor({})
  const idle = { key: 'k', status: 'idle', result: null, qa: {}, stale: false, error: null, dropped: [] }
  routes.reviewState = (body) => ({ ...idle, key: body.key })
  routes.reviewList = { reviews: [] }
  routes.status = { ...routes.status, staged: [], unstaged: [], untracked: [], totals: { files: 0, added: 0, deleted: 0 } }
  routes.branches = {
    current: 'main', detached: false, remote: [],
    local: [{ name: 'dev', sha: 'd1', upstream: undefined, ahead: 0, behind: 0, date: new Date().toISOString(), subject: 's', unpushed: 0 }],
  }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const send = () => findAll(tree, (node) => node.props.className === 'dgr-chat-send').length
  const paneText = () => textOf(findAll(tree, (node) => node.props.className === 'dgr-notes-pane')[0] ?? tree)
  const tabOf = (name) => findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === name)

  /* A clean working tree has nothing to review: the top says so and offers no form. */
  recordsToggle(tree).props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(paneText().includes('review.home.clean'), 'the clean working tree is named')
  assert.equal(send(), 0, 'and no start box is shown')
  assert.ok(paneText().includes('review.records.recent'), 'the recent list stays')

  /* Commits: no commit expanded yet. */
  tabOf('commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(paneText().includes('review.home.pickCommit'))
  assert.equal(send(), 0)
  findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(send(), 1, 'expanding a commit reveals the start box')
  assert.ok(paneText().includes('review.home.hint'))
  assert.ok(!paneText().includes('review.home.pickCommit'))

  /* Branches: the review scope is a comparison, so the hint names Compare. */
  tabOf('branches').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(paneText().includes('review.home.pickRange'))
  assert.equal(send(), 0)
  findAll(tree, button('branch.compare'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(send(), 1, 'opening a comparison reveals the start box')
  assert.ok(paneText().includes('review.home.hint'))
  assert.ok(!paneText().includes('review.home.pickRange'))
})

test('a failed review without a result shows its error and the start box instead of disappearing', async () => {
  const routes = routesFor({})
  const failed = { key: 'k', status: 'error', result: null, qa: {}, stale: false, error: '审核 subagent 以 error 结束：503 no_healthy_account', dropped: [] }
  routes.reviewState = (body) => ({ ...failed, key: body.key })
  routes.reviewList = { reviews: [
    { key: 'session-1|/repo|workspace', scope: { kind: 'workspace' }, status: 'error', stale: false, problems: 0, interpretations: 0 },
  ] }
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-notes-pane').length, 1, 'the failed record stays visible')
  assert.ok(textOf(tree).includes('503 no_healthy_account'), 'the error banner names the provider message')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-gutter').length, 1, 'the connector gutter stays reserved without a result')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-connector-group').length, 0, 'but no connector is drawn')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 1, 'the start box offers a retry')
  /* Pressing back shows the recent list, which includes the failed record. */
  findAll(tree, (node) => node.props.className === 'dgr-notes-back')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const failedRow = findAll(tree, (node) => node.props.className === 'dgr-record' && node.props['data-status'] === 'error')[0]
  assert.ok(failedRow, 'the failed review is a row in the recent records')
  assert.equal(textOf(findAll(failedRow, (node) => node.props.className === 'dgr-record-meta')[0]), 'review.mark.error')
  failedRow.props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.ok(textOf(tree).includes('503 no_healthy_account'), 'clicking the failed record reopens its error')
  routes.reviewStart = routesFor({}).reviewStart
  routes.reviewState = routesFor({}).reviewState
  findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(calls.filter((call) => call.method === 'reviewStart').length, 1, 'the retry starts the review again')
})

test('the review panel stays open across scopes and changes state instead of disappearing', async () => {
  const routes = routesFor({})
  const idle = { key: 'k', status: 'idle', result: null, qa: {}, stale: false, error: null, dropped: [] }
  const done = routesFor({}).reviewState
  routes.reviewState = (body) => (body.key.endsWith('|commit:abc1234') ? { ...done, key: body.key } : { ...idle, key: body.key })
  routes.reviewList = { reviews: [
    { key: 'session-1|/repo|commit:abc1234', scope: { kind: 'commit', sha: 'abc1234' }, status: 'done', stale: false, problems: 1, interpretations: 1 },
  ] }
  routes.status = { ...routes.status, staged: [], unstaged: [], untracked: [], totals: { files: 0, added: 0, deleted: 0 } }
  const { Panel, runtime } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const notes = () => findAll(tree, (node) => node.props.className === 'dgr-notes-pane').length
  const cardTabs = () => findAll(tree, (node) => node.props.className === 'dgr-card-tabs').length
  const paneText = () => textOf(findAll(tree, (node) => node.props.className === 'dgr-notes-pane')[0] ?? tree)
  const tabOf = (name) => findAll(tree, (node) => node.props.className === 'dgr-tab').find((node) => textOf(node) === name)
  const commitRow = () => findAll(tree, (node) => node.props.className === 'dgr-row dgr-commit')[0]

  assert.equal(notes(), 0, 'an idle workspace starts without the panel')
  tabOf('commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notes(), 0, 'commits with nothing expanded: still closed')
  commitRow().props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs(), 1, 'the commit record is linked directly')

  /* Back to the clean workspace (no record): the panel stays and changes state. */
  tabOf('changes').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notes(), 1, 'the panel does not disappear when the new scope has no record')
  assert.ok(paneText().includes('review.home.clean'), 'it shows the workspace state instead')
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-gutter').length, 1, 'the connector gutter column stays reserved, so the pane widths do not jump')
  assert.equal(cardTabs(), 0, 'no record from the previous scope remains')
  assert.ok(paneText().includes('review.records.recent'), 'the recent records stay reachable')

  /* Back on the reviewed commit it shows the record again; collapsing it switches to the pick-commit state. */
  tabOf('commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs(), 1, 'the expanded commit still links to its record')
  commitRow().props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notes(), 1)
  assert.ok(paneText().includes('review.home.pickCommit'), 'a scope that names no commit changes the panel to its state line')
  assert.equal(cardTabs(), 0)

  /* Closing the panel keeps it closed across a scope that has no record. */
  tabOf('changes').props.onClick()
  tree = await settle(runtime, Panel, props)
  recordsToggle(tree).props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notes(), 0, 'the toggle closes the open home')
  tabOf('commits').props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(notes(), 0, 'a closed panel stays closed on a scope without a record')
})

test('a current working-tree review is linked directly and its back control returns to the review home', async () => {
  const { Panel, runtime } = await loadPanel(routesFor({}))
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  const back = () => findAll(tree, (node) => node.props.className === 'dgr-notes-back')
  const cardTabs = () => findAll(tree, (node) => node.props.className === 'dgr-card-tabs')
  assert.equal(cardTabs().length, 1, 'the working-tree result shows without opening the toggle')
  assert.equal(back().length, 1, 'the linked working-tree record can go back')

  back()[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs().length, 0, 'back lands on the review home')
  assert.ok(textOf(tree).includes('review.records.recent'))
  assert.equal(findAll(tree, (node) => node.props.className === 'dgr-chat-send').length, 1)
  assert.equal(recordsToggle(tree).props['aria-pressed'], true)

  recordsToggle(tree).props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(cardTabs().length, 1, 'the toggle folds the home back to the linked record')
})

test('a problem suggestion and custom note can be sent back to the review AI', async () => {
  const routes = routesFor({})
  const { Panel, runtime, calls } = await loadPanel(routes)
  const props = { sessionId: 'session-1', useTabInfo: () => ({ tab: { visible: true, signal: undefined } }), t: (key) => key }
  let tree = await settle(runtime, Panel, props)
  /* The summary tab is the landing tab; the problem card sits under the Problems tab. */
  findAll(tree, (node) => node.props.className === 'dgr-card-tab')[1].props.onClick()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.props.className === 'dgr-card-head')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const firstRadio = () => findAll(tree, (node) => node.type === 'input' && node.props.type === 'radio')[0]
  assert.equal(firstRadio().props.checked, false)
  firstRadio().props.onChange()
  tree = await settle(runtime, Panel, props)
  assert.equal(firstRadio().props.checked, true)
  firstRadio().props.onClick()
  tree = await settle(runtime, Panel, props)
  assert.equal(firstRadio().props.checked, false, 'clicking the chosen single-select option again clears it')
  firstRadio().props.onChange()
  tree = await settle(runtime, Panel, props)
  findAll(tree, (node) => node.type === 'textarea' && node.props.className === 'dgr-chat-input')[0]
    .props.onChange({ target: { value: '顺便补测试' } })
  tree = await settle(runtime, Panel, props)
  routes.reviewState = routes.reviewFeedback
  findAll(tree, (node) => node.props.className === 'dgr-chat-send')[0].props.onClick()
  tree = await settle(runtime, Panel, props)
  const feedback = calls.find((call) => call.method === 'reviewFeedback')
  assert.ok(feedback, 'the feedback action calls the Host')
  assert.deepEqual(feedback.body, {
    sessionId: 'session-1', root: '/repo', key: feedback.body.key,
    problemId: 'p1', suggestionId: 's1', note: '顺便补测试',
  })
  assert.ok(textOf(tree).includes('处理方式：建议一') && textOf(tree).includes('顺便补测试'), 'feedback history stays under the problem card')
  /* Settle the intentionally pending route so its poll timer does not keep the test process alive. */
  routes.reviewState = routesFor({}).reviewState
  findAll(tree, button('review.cancel'))[0].props.onClick()
  tree = await settle(runtime, Panel, props)
})

test('the sidebar tab title leads with the review glyph', async () => {
  const { runtime, slots, tabTypes } = await loadPanel(routesFor({}))
  const title = slots.find((slot) => slot.name === 'sidebar.right.pane.tab.title')
  assert.ok(title, 'the tab registers a live title')
  const tree = runtime.render({ type: title.component, props: { t: (key) => key }, children: [] }, 'title')
  assert.equal(findAll(tree, (node) => node.type === 'svg').length, 1, 'the title draws one icon')
  assert.equal(textOf(tree), 'title', 'the icon sits before the localized title text')
  assert.equal(typeof tabTypes[0].guide[0].icon, 'function', 'the guide entry carries the same icon')
})
