# dsh-review

[English](README.md) | [简体中文](README.zh-CN.md)

**AI code review for the DeepSeek Harness Web GUI.** Pick a scope in the right
Sidebar — the working tree, one commit, or a branch comparison — and a
read-only review subagent explains the change as interpretation cards and
lists one-problem cards with handling suggestions and follow-up chat, right
next to the real `git diff`.

> The built-in **Code review and changes** tab is still the better choice for
> line comments and change requests when it is available. This plugin adds a
> separate read-only AI review flow.

- **AI review**: select a scope and click **Review**; the read-only review subagent returns interpretation cards and one-problem cards with severity, evidence, code anchors, handling suggestions, and a follow-up chat box under each card. Selecting a card highlights its cited code lines and draws connectors between code and card
- **Review home**: the list icon at the right end of the 「工作区 / 提交 / 分支」 strip opens the review home — the start box (or a state line when nothing can be reviewed) on top and 「最近的审核记录」 below. A scope with an existing review shows that record directly, with a ← Back control to the home; a failed review stays visible with its error and a retry box
- **Working tree**: staged, unstaged, and untracked files, each with its `+/-` counts
- **Commits**: the current branch's history, page by page, each row tagged with the refs pointing at it (`main`, `origin/main`, tags) and, when this Session already reviewed it, a short tag after the title — 「已审核」/「审核中」 (stale adds 「已过期」, a failure reads 「审核失败」), without problem or interpretation counts; a commit opens its message, author, and changed files, and any file opens its diff
- **Branches**: local and remote branches tagged apart, each with its last commit; local branches show how many commits are not pushed yet, one click switches, and `对比` diffs a local branch against its upstream (or against `HEAD` when it tracks nothing)
- **Sub-projects**: when the working directory is a container rather than a repository, the panel lists the Git work trees below it and remembers the choice per Session
- **Diffs** are real `git diff` output — renames, binary files, and mode changes included — rendered line by line with the Host's own syntax highlighting
- **Read-only by design**: no commit, no push, no stage, no reset. The only write is `git checkout`, and it refuses a dirty work tree instead of stashing or forcing

![Plugin icon](icon.svg)

## Screenshots

![AI review panel in the right Sidebar: working-tree changes, the commit list, and the branch list with unpushed counts](screenshot-wide.png)

## Install

### 1. Through the Host's `installBundle` (installs **and** enables)

Ask the agent in a conversation:

> install the plugin `github:miiy/dsh-review`

or paste the same spec into the install field on **Settings → Plugins**.

Both call the Host's `installBundle`, which installs the package, adds it to
`dsh.profile.bundles`, and hot-applies it — one step.

### 2. From the CLI (`dsh plugin`, installs only)

```bash
dsh plugin --profile <profile> add github:miiy/dsh-review
```

`dsh plugin` forwards its arguments to pnpm inside the profile directory, so this
step installs the package but does **not** compose it. The row then shows up on
**Settings → Plugins** as installed and switched **off**; turn it on to add it to
`dsh.profile.bundles`. If the switch does not take effect live, restart `dsh web`.
A plain-JavaScript bundle has no build script, so a git install needs no
`allowBuilds` approval. A local checkout works too:
`dsh plugin --profile <profile> add /path/to/dsh-review`.

### 3. Start the Host

Then start `dsh web` as usual. No launch flag is needed: the bundle registers its
route on the Host's `webServer` when it mounts, and the tab shows up in the right
Sidebar's tab guide.

## Use

Open the right Sidebar and pick **AI 审核 / AI Review** from the tab guide (`+`).
The panel follows the Session's working directory, so each conversation reviews its
own repository.

| Tab | What it shows |
|---|---|
| Changes | Staged, unstaged, and untracked files; click a file for its diff |
| Commits | History of the checked-out branch; click a commit for its files, then a file for its diff |
| Branches | Local branches with `↑` unpushed commits (and `↓` behind), then remote branches; **Switch** asks for an inline confirmation, **Compare** diffs a local branch against its upstream (or against `HEAD` when it tracks nothing) and lists the changed files, each opening its diff |

`Refresh` re-reads whatever the panel is showing. Switching away and back also
refreshes. Ordinary Git views do not poll; while an AI review request is pending
the panel checks its state every 1.5 seconds and stops once it settles.

The list icon at the right end of the 「工作区 / 提交 / 分支」 strip opens the
**review home**: a focus box and **Review** button for the current scope on top,
then the recent records this Session reviewed — one row per scope (kind, commit
or comparison, status and counts); clicking a row switches to that scope and
shows its review. When the current working tree or expanded commit (or branch
comparison) already has a review, the panel shows that record directly instead
of the home, with a **← Back** control at its top that returns to the home.
When the view names nothing to review, the top of the home is a single state
line instead of the start box — a clean working tree says so, Commits asks you
to expand a commit, Branches asks you to click **Compare** — and the box
returns as soon as a scope is picked.

Click the repository name in the header to switch between the Git work trees the
Session can reach: the one containing the working directory, plus any nested one
down to four levels. A Session directory that is not itself a repository picks its
only candidate automatically, and asks when there are several.

## Safety

- Every git command runs through `spawn('git', [...])` with an argument list — never a shell string.
- References are fenced by `rev-parse --verify`, paths must be repository-relative (no `..`, no leading dash).
- Commands carry `GIT_TERMINAL_PROMPT=0` and `GIT_OPTIONAL_LOCKS=0`; diffs use `--no-color --no-ext-diff --no-textconv`.
- `checkout` refuses any staged or unstaged tracked change and returns the affected files. Untracked files alone do not block it.
- The AI review subagent receives a read-only tool allowlist (`read`, `read_image`, `glob`, `grep`, `bash`). The Host cannot restrict `bash` commands to read-only, so read-only repository access for writes is enforced only by the system prompt and review template.
- The route registers with WebServer's `auth: 'required'` policy, so WebServer and Connection reject requests without an admitted browser or a same-origin Host/Origin fence.
- A repository the client asks for must be the work tree the Session directory sits in, or one inside it; anything else answers `forbidden-root`.

## Requirements

- DeepSeek Harness `>=0.4.0-rc.1` on the Web profile
- `git` on the Host, and the Session working directory inside a git working tree

## Limitations

- One repository at a time: the one containing the working directory, or a nested one the panel offers.
- No commit, push, stage/unstage, stash, or history rewrite.
- Syntax highlighting is off when the Host does not export `useCodeHighlighter`; rows still render as plain text.
- A working directory outside a repository, or a Host without `git`, answers `not-a-repository` and the panel says so.

## Development

```sh
node --test          # parsers, route surface, and the client module contract
```

`test/` needs no dependency; the `node_modules/@deepseek-ai/schemastery` link the
route tests use only mirrors what the profile provides at runtime.

The `docs/` entries describe the **AI review** the panel provides: select a
scope, click **Review**, and a read-only review subagent interprets the
changes as interpretation cards, lists one-problem cards with handling choices, and keeps follow-up feedback under each card.
`docs/review-flow.md` is the end-to-end contract.

| File | Role |
|---|---|
| `git.js` | git execution, output parsers, reference and path fencing |
| `index.js` | Host plugin: the `/dsh-review/api/<method>` route |
| `client.js` | Client bundle: the Sidebar tab type, its body, and the AI review surface (interpretation/problem cards, suggestions, per-card chat box, settings) |
| `review.js` | AI review Host half: diff line index, anchor and submission validation, prompt assembly, and the review subagent service |
| `MAINTENANCE.md` | every upstream name this plugin depends on |
| [`docs/review-prompt.md`](docs/review-prompt.md) | The single editable review template (sent as the user-prompt content): review approach, concerns, interpretation principles, scope, output requirements (interpretation/problem cards, suggestion choices), Q&A answers, and per-scope guidance |
| [`docs/review-guideline.md`](docs/review-guideline.md) | Review concerns, process norms, and sources |
| [`docs/review-prompt-maintenance.md`](docs/review-prompt-maintenance.md) | Prompt template structure, fixed rules, and storage/sync notes |
| [`docs/review-flow.md`](docs/review-flow.md) | End-to-end review flow: trigger, prompt, interpretation/problem cards, handling feedback, validation, and view update |

## License

MIT — see [LICENSE](LICENSE).
