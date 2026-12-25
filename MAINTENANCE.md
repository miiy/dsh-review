# Maintenance

This plugin talks to documented DSH surfaces only: one Host route, one Client tab
type, one slot body. It copies no product code and patches nothing. Everything it
depends on is listed here, together with what breaks when upstream moves it.

## What it depends on

| Dependency | Upstream location | Symptom when it changes |
|---|---|---|
| `window.__ModuleLoader__.load({ id, factory })`, `id` equal to the package name | Web client module loader (`packages/client/modules`) | the Client half never activates |
| runtime import map entry `react` | shell platform modules (`packages/client/web/src/platform.ts`) | fails at load |
| `require('@deepseek-ai/dsh-client-ui-primitives').useCodeHighlighter` / `.languageForPath` | `packages/client/ui-primitives` | highlighting silently disappears (both are guarded); the panel still renders plain rows |
| `ctx.sidebarRightTabs.register({ id, kind, multiple, keepMounted, priority, title, guide })` | `packages/client/ui-sidebar-right` (`tab-registry`) | fails at load, or the tab never appears in the guide |
| register the type from `ctx.inject(['sidebarRightTabs'], …)`, never from the slot callback | `native/index.ts` (the seat declares the slot before providing the service) | the tab type is never registered, with no error |
| `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name, key, locale, inject }, Body))` | `packages/client/ui-slots` (seat declared by ui-sidebar-right) | registration silently does nothing when the seat is not declared yet |
| `ctx.sidebarRight.active()` / `.tabsIn(sessionId)` / `.focus(tabId)`, read from the plugin scope through `ctx.inject(['sidebarRight'], …)` | `packages/client/ui-sidebar-right` (`service.ts`, the `ISidebarRight` face) | the focus guard after a Review click is inert: a sidebar plugin that follows new subagents (dsh-better-sidebar's "检测到子代理时自动激活任务管理页") switches the column to its Tasks page and the panel stays hidden |
| `inject: (sessionId) => ({ sessionId })` → body prop | same | the panel cannot resolve a Session and says so |
| `useTabInfo()` prop → `info.tab.visible`, `info.tab.signal` | same | polling and cancellation stop working; requests outlive their tab |
| `sidebar.right.pane.tab.title` slot registration (under the same key) + `IconFilesDiffOutlineRegular` from primitives | `packages/client/ui-sidebar-right`, `packages/client/ui-primitives` | the chip falls back to the plain stored title text; the icon is guarded |
| standard `useSessions(selector)` hook → `state.byId[id].origin` / `.parentId` | `packages/client/ui-session` (framework-provided hooks in `docs/subsystems/slots.md`) | the review key falls back to the page's Session: a subagent page no longer sees its conversation root's review |
| `ctx.locale.register(ns, { zh, en })` (throws on a duplicate `(ns, locale)`) and `ctx.locale.bind(ns)` | `packages/client/locale` | labels degrade to raw keys |
| `ctx.webServer.register({ kind: 'prefix', path, auth: 'required', handler })` — a duplicate prefix route fails the whole tree at boot | `packages/host/webserver` | boot failure; keep the path namespaced (`/dsh-review/api`), and keep `required` admission so WebServer/Connection reject unauthenticated or cross-origin callers |
| `ctx.on('agent/inbox/inserted', ({ agent, message }) => …)` and `agent.inbox.remove(message.id)` | `packages/agent` (`runtime-types.d.ts`: inbox events + `Inbox`) | cold-resumed review children deliver `subagent-settled` notices into the owning conversation; each follow-up shows 「Background subagent … finished」 in the chat |
| `ctx.on('session/disposed', (session) => …)` | `packages/session` (`Session` lifecycle events) | a disposed Session's review states stay in Host memory with their diffs until the process restarts |
| `ctx.sessions.get(id)` and `ctx.get('workingDirectory').get(session)` | `packages/session`, `packages/working-directory` | the working directory cannot be resolved (`no-session`) |
| `git rev-parse --show-toplevel` for the work-tree root, and a bounded `readdir` walk for nested roots | git itself, `node:fs` | the chooser lists nothing; the default root still resolves |
| Client fetch base `new URL('dsh-review/api/…', document.baseURI)` | shell `<base href="./">` | a leading `/` breaks a reverse-proxied mount |
| Theme tokens `--dsw-alias-bg-base`, `-bg-layer-1/2/3`, `-border-l1/l2/l3`, `-label-primary/secondary/tertiary/caption`, `-brand-primary`, `-link`, `-interactive-bg-hover/active`, `-code-diff-added/deleted`, `-state-success/error/warn-primary`, `-state-business-primary` (the active scope tab, matching the host's view tabs), `--dsw-font-markdown-code-font-family`, `--dsw-alias-font-mono` | `packages/client/ui-theme` | cosmetic only; a renamed token degrades to the inherited colour |
| git CLI surface: `status --porcelain=v1 -z`, `diff --numstat -z`, `diff --no-index`, `show --numstat -z -M`, `show --name-status -z -M`, `for-each-ref`, `rev-list --count`, `rev-parse --verify` | git itself | a parser test in `test/git.test.js` fails first, which is the signal to update `git.js` |
| `ctx.inject(['agents', 'subagents'], …)` — optional; a Host without them hides the review buttons (`review-unavailable`) | `packages/core/agent` (registry), `packages/subagent` (`SubagentRuntime`, service `subagents`) | `review-unavailable` on every review route |
| `ctx.agents.get(sessionId)` → live `Agent` for the Session and for the review child | `packages/core/agent` | `no-session`; a review cannot start or continue |
| `ctx.subagents.startActivation({ provider: 'spawn', label, prompt: ContentBlock[], parent, signal, delivery: 'caller', cwd })` → `{ childId, result, dispose }`; `result.stopReason` / `.diagnostic` | `packages/subagent` README "Use this package" | `review-failed` with the subagent error code (`ACTIVATION_LIMIT_REACHED` when the tree is full) |
| `ctx.subagents.sendMessage(parentAgent, childId, content, { signal })` for follow-ups (cold target resumes) | same | an existing result cannot be asked or updated (`review-failed`) |
| `ctx.on('agent/created', ({ agent, source })`)` fires for fresh children and cold resumes; `agent.ctx.tools.register(definition)` / `.restrict({ allow })`, `agent.ctx.systemPrompt.section({ name, order, text })` | `docs/subsystems/core.md`, `packages/tools`, `packages/scope` | the child never gets `submit_review` / `submit_answer` and ends without submitting ("模型没有调用审核工具…") |
| Tool definition shape `{ name, description, parameters: raw JSON Schema, output: { schema, render }, execute(args, exec) }`; `exec.concludeTurn()`; a thrown `ReviewError` reaches the model as the tool error | `docs/subsystems/tools.md` | registration rejects the schema, or the turn never ends |
| `agent.cancel({ kind: 'user' })` to stop a review | `packages/core/agent` | cancel is a no-op or turn teardown throws; the request finishes on its own |
| Config fields declared `.volatile()` are references read with `.get()`; saved through `ctx.get('configEditor').edit(ctx.fiber.entry, …)` | `docs/cordis-tutorial/05-config.md`, dsh-doc `configuration.md` | settings save answers `no-editor`; the editor still works from the Settings page |

## The two hard constraints

- **`key` must equal the tab type `id`.** The body registers under the same string the
  type uses (`dsh-review:panel`); a mismatch renders an empty seat.
- **Route prefix must stay unique.** The Host refuses two plugins with the same prefix,
  and the failure takes the whole plugin tree down rather than this plugin alone.
- **Allowed roots are bounded.** A requested repository must be the work tree the Session
  directory sits in or one inside it; relaxing that gives the route arbitrary read access.

## After upgrading DSH

```sh
# 1. What moved that this plugin reads
git -C <dsh-checkout> log --oneline <old>..<new> -- \
  packages/client/ui-sidebar-right/src/client/tab-registry.ts \
  packages/client/ui-slots/src/index.ts \
  packages/client/ui-primitives/src/index.ts \
  packages/client/locale/src/index.ts \
  packages/host/webserver/src/index.ts

# 2. Cheap gate: the parsers, the review service against stub subagents, and the client contract
node --test

# 3. Re-mount and open the tab; the panel reports its own failures
dsh --profile web --dump-config | grep -A2 review
```

If the tab is missing entirely the type registration did not happen; if the tab is
present but empty the slot body did not register; if it shows an error banner the
Host route answered with a code (`not-a-repository`, `no-session`, `worktree-dirty`).
