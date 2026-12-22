# Changelog

Versions follow [SemVer](https://semver.org/).

## 0.2.1

### Changed
- Compatibility-only release for DeepSeek Harness `0.3.0-rc.4` (`engines.dsh: ^0.3.0-rc.4`).
- Registers the API route with WebServer `auth: 'required'` and lets WebServer/Connection enforce admission, replacing the removed `Connection.requestRejection`.
- Widen the optional `@deepseek-ai/cordis` peer range to `^4.0.5`.

The plugin remains deprecated; DSH 0.2.2 and newer already include the Code review and changes tab. Use this release only when the built-in tab is unavailable in your composition.

## 0.2.0

### Deprecated
- The plugin is deprecated and receives no feature work. DSH 0.2.2 ships the **Code review and changes** tab in the right Sidebar (`@deepseek-ai/dsh-experimental-client-ui-forge`) with per-file diffs, line comments and change requests, which covers what the panel did. The later `0.2.1` release is compatibility-only for DSH 0.3.0-rc.4.

## 0.1.0

### Added
- Right-Sidebar **Git Review** tab: working-tree changes (staged, unstaged, untracked) with per-file counts.
- Commit list for the current branch, with a commit detail view (message, author, file list) and per-commit diffs.
- Branch list split into local and remote, tagged per row; local branches report their upstream and how many commits are not pushed, including ones that track nothing.
- Inline-confirmed switching for local branches; `Compare` diffs a local branch against its upstream, and a branch without one against `HEAD`.
- Repository chooser: lists the work tree containing the Session directory plus nested ones, and keeps the choice per Session.
- Commits, changed files, and branch comparisons expand in place, with expand-all and collapse-all, instead of opening a page per level.
- Every commit row shows the refs that point at it: the checked-out branch, other local branches, remote branches, and tags.
- Host route `/dsh-review/api/<method>` running read-only git commands in the Session's working directory.
- Line-level diff rendering with the Host's lazy Shiki highlighter when `@deepseek-ai/dsh-client-ui-primitives` exports `useCodeHighlighter`.
- `node --test` suites for the parsers and for the route surface.
- Plugin icon, a screenshot pair (`screenshot.png`, `screenshot-wide.png`) and a `screenshots.json` manifest for the plugin market.

### Changed
- Renamed from `dsh-git-review` to `dsh-review`: package name, Host route (`/dsh-review/api`), tab id (`dsh-review:panel`), locale namespace, and the bundle row id. The repository a Session picked starts over, because its `localStorage` key moved with the name.

### Fixed
- A remote's symbolic `HEAD` no longer appears as a branch: the branch list drops it by `%(symref)`, and commit decorations drop the `<remote>/HEAD` token.
- A reload that mounts the panel before the Host re-attaches the Session retries instead of showing `this session is no longer live`.
