/**
 * Contract tests for the Client half: the module-loader wrapper, the tab type,
 * and the slot registration. Components are not rendered here.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

/** Minimal React surface the module touches at load and registration time. */
const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'fragment',
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
}

/**
 * Load `client.js` against a fake browser shell.
 * @param {object} primitives - value returned for the primitives module, or null to throw.
 * @returns {{definition: object, module: object}} what the module loader received and returned.
 */
async function load(primitives) {
  let definition
  const styles = []
  globalThis.window = { __ModuleLoader__: { load: (value) => { definition = value } } }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    head: { appendChild: (element) => { styles.push(element.text) } },
    getElementById: () => null,
    createElement: () => ({ set textContent(value) { this.text = value } }),
  }
  await import(`../client.js?case=${Math.random()}`)
  assert.equal(typeof definition, 'object')
  const module = definition.factory((specifier) => {
    if (specifier === 'react') return ReactStub
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
      if (primitives === null) throw new Error('missing primitives')
      return primitives
    }
    throw new Error(`unexpected module ${specifier}`)
  })
  return { definition, module, styles }
}

/**
 * Run the module's `apply` against a stub client context.
 * @param {object} module - the module exports.
 * @returns {{tabs: object[], slots: object[]}} captured registrations.
 */
function mount(module) {
  const tabs = []
  const slots = []
  const bind = (key) => key
  const ctx = {
    locale: { register: () => () => {}, bind: () => bind },
    effect: (fn) => fn(),
    inject: (names, callback) => callback({
      effect: (fn) => fn(),
      sidebarRightTabs: { register: (value) => { tabs.push(value); return () => {} } },
    }),
    slots: {
      inject: (name, callback) => callback(),
      register: (options, component) => { slots.push({ options, component }); return () => {} },
    },
  }
  module.apply(ctx)
  return { tabs, slots }
}

test('the bundle id matches the package name', async () => {
  const { definition } = await load({})
  assert.equal(definition.id, 'dsh-review')
  assert.equal(typeof definition.factory, 'function')
})

test('the module exports apply and the client service list', async () => {
  const { module } = await load({})
  assert.equal(typeof module.apply, 'function')
  assert.deepEqual(module.inject, ['slots', 'locale', 'sidebarRightTabs'])
})

test('the tab type and its body register under the same key', async () => {
  const { module } = await load({})
  const { tabs, slots } = mount(module)
  assert.equal(tabs.length, 1)
  const tab = tabs[0]
  assert.equal(tab.id, 'dsh-review:panel')
  assert.equal(tab.kind, 'review')
  assert.equal(tab.keepMounted, true, 'the body stays mounted so a focus round trip cannot reset the chosen scope tab')
  assert.equal(tab.guide.length, 1)
  assert.equal(typeof tab.title, 'function')

  assert.equal(slots.length, 2)
  const body = slots[0]
  assert.equal(body.options.name, 'sidebar.right.pane.tab')
  assert.equal(body.options.key, tab.id)
  assert.equal(body.options.locale, 'dshReview')
  assert.equal(typeof body.component, 'function')
  const injected = body.options.inject('session-1')
  assert.equal(injected.sessionId, 'session-1')
  assert.equal(typeof injected.holdFocus, 'function', 'the body can ask the plugin to keep its tab in front')
  const title = slots[1]
  assert.equal(title.options.name, 'sidebar.right.pane.tab.title')
  assert.equal(title.options.key, tab.id)
  assert.equal(title.options.locale, 'dshReview')
  assert.equal(typeof title.component, 'function')
})

test('a host without primitives still registers', async () => {
  const { module } = await load(null)
  const { tabs, slots } = mount(module)
  assert.equal(tabs.length, 1)
  assert.equal(slots.length, 2)
})

test('a narrow panel stacks the review under the code and drops the connector gutter', async () => {
  const { module, styles } = await load({})
  mount(module)
  const css = styles.join('\n')
  assert.match(css, /\.dgr-root\{[^}]*container:dgr \/ inline-size/, 'the panel is a size container for its own layout queries')
  assert.match(css, /@container dgr \(max-width:700px\)\{[^}]*\.dgr-panes\{flex-direction:column\}/, 'a narrow pane stacks its two panes')
  assert.match(css, /@container dgr \(max-width:700px\)\{[\s\S]*\.dgr-gutter\{display:none\}/, 'a stacked pane has no connector gutter')
  assert.match(css, /@container dgr \(max-width:700px\)\{[\s\S]*\.dgr-notes-pane\{[^}]*border-top:/, 'the review pane moves under the code with a top rule')
})
