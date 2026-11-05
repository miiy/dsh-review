/**
 * Client half of the Git review panel.
 *
 * Registers one right-Sidebar tab type and its body. The body reads the
 * Session's repository through the Host route `/dsh-review/api/<method>`,
 * shows working-tree changes, the commit list, per-commit diffs, branch
 * switching, and a branch-to-HEAD comparison, and never commits or pushes.
 *
 * Rendering reuses the shell's lazy Shiki highlighter
 * (`useCodeHighlighter` from `@deepseek-ai/dsh-client-ui-primitives`) when the
 * host provides it, and falls back to plain text rows when it does not.
 */
window.__ModuleLoader__.load({
  id: 'dsh-review',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    /* Host primitives are optional: a host that predates the highlighter export
       must still render the panel, so every use is guarded. */
    let primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch (error) {
      void error
      primitives = null
    }
    /* Bound once at module level so the hook call order inside a body is stable. */
    const useCodeHighlighter = primitives !== null && typeof primitives.useCodeHighlighter === 'function'
      ? primitives.useCodeHighlighter
      : null
    const languageForPath = primitives !== null && typeof primitives.languageForPath === 'function'
      ? primitives.languageForPath
      : null

    /* Locale namespace, tab identity, and the mount-relative API base. */
    const NS = 'dshReview'
    const TAB_ID = 'dsh-review:panel'
    const KIND = 'review'
    const API = 'dsh-review/api'

    /** Simplified Chinese copy. */
    const zh = {
      title: 'Git 审查',
      changes: '工作区',
      commits: '提交',
      branches: '分支',
      refresh: '刷新',
      loading: '读取中…',
      retry: '重试',
      empty: '没有可显示的改动',
      'empty.commits': '没有提交',
      'empty.branches': '没有本地分支',
      staged: '已暂存',
      unstaged: '未暂存',
      untracked: '未跟踪',
      'noRepo': '当前工作目录不在 git 仓库内',
      'diff.binary': '二进制文件',
      'diff.empty': '没有可显示的文本差异',
      'diff.wrap': '自动换行',
      'diff.nowrap': '不换行',
      back: '返回',
      'commit.files': '改动文件',
      'branch.current': '当前',
      'branch.checkout': '切换',
      'branch.confirm': '确认切换？',
      'branch.compare': '对比',
      'branch.compareHint': '对比范围',
      'dirty.title': '工作区有未提交的改动，未切换分支',
      'dirty.files': '受影响文件',
      'noSession': '未关联会话工作目录',
      'error.title': '出错了',
      'more': '加载更多',
      'repo.choose': '切换仓库',
      'branch.local': '本地',
      'branch.remote': '远程',
      'branch.unpushed': '个提交未推送',
      'branch.behind': '个提交待拉取',
      'repo.none': '工作目录下没有找到 git 仓库',
      expandAll: '展开全部',
      collapseAll: '收起全部',
      'ahead': '领先',
      'behind': '落后',
    }

    /** English copy. */
    const en = {
      title: 'Git Review',
      changes: 'Changes',
      commits: 'Commits',
      branches: 'Branches',
      refresh: 'Refresh',
      loading: 'Loading…',
      retry: 'Retry',
      empty: 'No changes to show',
      'empty.commits': 'No commits',
      'empty.branches': 'No local branches',
      staged: 'Staged',
      unstaged: 'Unstaged',
      untracked: 'Untracked',
      'diff.binary': 'Binary file',
      'diff.empty': 'No textual diff to show',
      'diff.wrap': 'Wrap lines',
      'diff.nowrap': 'Keep source columns',
      back: 'Back',
      'commit.files': 'Changed files',
      'branch.current': 'current',
      'branch.checkout': 'Switch',
      'branch.confirm': 'Switch?',
      'branch.compare': 'Compare',
      'branch.compareHint': 'Range',
      'dirty.title': 'The work tree has uncommitted changes; the branch was not switched',
      'dirty.files': 'Affected files',
      'noSession': 'This tab has no Session working directory',
      'error.title': 'Something went wrong',
      'more': 'Load more',
      'repo.choose': 'Switch repository',
      'branch.local': 'local',
      'branch.remote': 'remote',
      'branch.unpushed': 'commits not pushed',
      'branch.behind': 'commits behind',
      'repo.none': 'No git repository below the working directory',
      expandAll: 'Expand all',
      collapseAll: 'Collapse all',
      'ahead': 'ahead',
      'behind': 'behind',
    }

    /* One stylesheet for the whole panel, scoped by the `dgr-` prefix and driven
       by the shell's theme tokens so light and dark both follow. */
    const STYLE_ID = 'dsh-review-style'
    const CSS = `
.dgr-root{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}
.dgr-head{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto}
.dgr-repo{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-branch{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:9px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-size:11px;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-track{color:var(--dsw-alias-label-tertiary);font-size:11px}
.dgr-grow{flex:1 1 auto;min-width:0}
.dgr-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px;padding:2px 8px;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.dgr-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dgr-btn:disabled{opacity:.5;cursor:default}
.dgr-btn-primary{border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}
.dgr-tabs{display:flex;gap:2px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto}
.dgr-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;padding:3px 9px;border-radius:6px;cursor:pointer}
.dgr-tab:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-tab[data-on="1"]{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-weight:600}
.dgr-body{flex:1 1 auto;min-height:0;overflow:auto}
.dgr-note{padding:10px;color:var(--dsw-alias-label-tertiary)}
.dgr-sec{border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-sec-head{display:flex;align-items:center;gap:6px;padding:5px 8px;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;position:sticky;top:0;background:var(--dsw-alias-bg-layer-2);z-index:1}
.dgr-row{display:flex;align-items:center;justify-content:flex-start;gap:6px;padding:3px 8px;cursor:pointer;border:0;background:transparent;width:100%;text-align:left;font:inherit;color:inherit}
.dgr-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-row[data-on="1"]{background:var(--dsw-alias-interactive-bg-active)}
.dgr-badge{width:14px;flex:0 0 14px;text-align:center;font-family:var(--dsw-font-markdown-code-font-family,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary)}
.dgr-badge[data-s="M"]{color:var(--dsw-alias-state-warn-primary)}
.dgr-badge[data-s="A"]{color:var(--dsw-alias-state-success-primary)}
.dgr-badge[data-s="D"]{color:var(--dsw-alias-state-error-primary)}
.dgr-badge[data-s="R"],.dgr-badge[data-s="C"]{color:var(--dsw-alias-link)}
.dgr-badge[data-s="U"]{color:var(--dsw-alias-state-error-primary)}
.dgr-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-path[data-flex="1"]{display:flex;align-items:baseline}
.dgr-dir{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.dgr-name{flex:0 0 auto;white-space:nowrap}
.dgr-counts{flex:0 0 auto;font-family:var(--dsw-font-markdown-code-font-family,ui-monospace,Menlo,monospace);font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dgr-add{color:var(--dsw-alias-state-success-primary)}
.dgr-del{color:var(--dsw-alias-state-error-primary)}
.dgr-commit{display:flex;flex-direction:row;align-items:flex-start;justify-content:flex-start;gap:6px;text-align:left;padding:4px 8px}
.dgr-commit-text{display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:0;flex:1 1 auto;text-align:left}
.dgr-subject{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
.dgr-meta{max-width:100%;color:var(--dsw-alias-label-tertiary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
.dgr-caret{flex:0 0 10px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:18px;user-select:none}
.dgr-item{border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-repo-btn{display:flex;align-items:center;justify-content:flex-start;gap:4px;border:0;background:transparent;color:inherit;font:inherit;padding:0;cursor:pointer;min-width:0;max-width:55%}
.dgr-picker{max-height:40vh;overflow:auto;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);padding:2px 0}
.dgr-pick{display:block;width:100%;text-align:left;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;padding:4px 10px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-pick:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-pick[data-on="1"]{color:var(--dsw-alias-label-primary);font-weight:600}
.dgr-inline{border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);padding-bottom:2px;overflow-x:auto;overscroll-behavior-x:contain}
.dgr-inline .dgr-hunk-head,.dgr-inline .dgr-line{width:max-content;min-width:100%}
.dgr-inline[data-wrap="1"] .dgr-hunk-head,.dgr-inline[data-wrap="1"] .dgr-line{width:auto;min-width:0}
.dgr-inline[data-wrap="1"] .dgr-text{white-space:pre-wrap;word-break:break-word}
.dgr-block[data-open="1"]{background:var(--dsw-alias-bg-layer-2)}
.dgr-block-body{border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dgr-toolbar{display:flex;align-items:center;gap:6px;padding:5px 8px;color:var(--dsw-alias-label-secondary);font-size:11px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-msg-subject{font-weight:600;margin-bottom:4px;text-align:left;word-break:break-word}
.dgr-msg-body{margin-top:6px;white-space:pre-wrap;word-break:break-word;text-align:left;color:var(--dsw-alias-label-secondary)}
.dgr-branch-row{cursor:default;padding:4px 8px}
.dgr-subject-line{display:flex;align-items:center;min-width:0;max-width:100%}
.dgr-ref{flex:0 0 auto;margin-left:6px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;padding:0 4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary)}
.dgr-ref[data-kind="local"]{color:var(--dsw-alias-state-success-primary);border-color:currentColor}
.dgr-ref[data-kind="remote"]{color:var(--dsw-alias-label-tertiary)}
.dgr-ref[data-kind="tag"]{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}
.dgr-ref[data-head="1"]{background:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-bg-layer-1);border-color:transparent;font-weight:600}
.dgr-tag{flex:0 0 auto;margin-left:6px;padding:0 4px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary)}
.dgr-tag[data-remote="0"]{color:var(--dsw-alias-label-secondary)}
.dgr-warn{color:var(--dsw-alias-state-warn-primary)}
.dgr-error{margin:8px;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font-size:11px}
.dgr-error h4{margin:0 0 4px;font-size:11px;font-weight:600;color:var(--dsw-alias-state-error-primary)}
.dgr-error ul{margin:4px 0 0;padding-left:16px;color:var(--dsw-alias-label-secondary)}
.dgr-bar{display:flex;align-items:center;gap:6px;padding:5px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dgr-hunk-head{padding:2px 8px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);font-family:var(--dsw-font-markdown-code-font-family,ui-monospace,Menlo,monospace);font-size:11px}
.dgr-code{font-family:var(--dsw-font-markdown-code-font-family,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:1.5}
.dgr-line{display:flex;align-items:flex-start;min-height:18px}
.dgr-line[data-k="add"]{background:var(--dsw-alias-code-diff-added)}
.dgr-line[data-k="del"]{background:var(--dsw-alias-code-diff-deleted)}
.dgr-ln{flex:0 0 auto;width:34px;text-align:right;padding-right:6px;color:var(--dsw-alias-label-tertiary);user-select:none;font-size:10.5px}
.dgr-sig{flex:0 0 auto;width:12px;text-align:center;color:var(--dsw-alias-label-tertiary);user-select:none}
.dgr-text{flex:1 1 auto;min-width:0;white-space:pre;padding-right:8px}
.dgr-msg{margin:8px;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);font-size:11.5px;text-align:left}
.dgr-actions{display:flex;gap:4px;flex:0 0 auto}
`

    /** Inject the panel stylesheet once per page. */
    function ensureStyles() {
      if (document.getElementById(STYLE_ID) !== null) return
      const element = document.createElement('style')
      element.id = STYLE_ID
      element.textContent = CSS
      document.head.appendChild(element)
    }

    /** Waits before retrying a request the Host could not attribute to a live Session. */
    const SESSION_RETRY_MS = [250, 500, 1000, 1500, 2000]

    /**
     * Call one Host method and unwrap the envelope.
     * @param {string} method - route method name.
     * @param {object} payload - request body.
     * @param {AbortSignal} [signal] - cancellation.
     * @param {number} [attempt] - retry counter for a Session the Host has not attached yet.
     * @returns {Promise<object>} the method value.
     * @throws {Error} carrying `code` and `detail` from the Host.
     */
    async function call(method, payload, signal, attempt = 0) {
      const url = new URL(`${API}/${method}`, document.baseURI)
      const response = await fetch(url.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      })
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { code: 'http' })
      const body = await response.json()
      if (body.ok !== true) {
        const error = body.error ?? { code: 'unknown', message: 'unknown error' }
        /* A page reload mounts the panel before the Host has re-attached the Session. */
        if (error.code === 'no-session' && attempt < SESSION_RETRY_MS.length) {
          await new Promise((resolve) => { setTimeout(resolve, SESSION_RETRY_MS[attempt]) })
          if (signal === undefined || signal.aborted !== true) {
            return call(method, payload, signal, attempt + 1)
          }
          throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        }
        throw Object.assign(new Error(error.message), { code: error.code, detail: error.detail })
      }
      return body.value
    }

    /** Remember the repository a Session picked, so a remount keeps it. */
    function storeRoot(sessionId, path) {
      try {
        if (path === null) window.localStorage.removeItem(`dsh-review:root:${sessionId}`)
        else window.localStorage.setItem(`dsh-review:root:${sessionId}`, path)
      } catch (error) {
        void error
      }
    }

    /** Repository previously picked for this Session, if any. */
    function storedRoot(sessionId) {
      try {
        return window.localStorage.getItem(`dsh-review:root:${sessionId}`)
      } catch (error) {
        void error
        return null
      }
    }

    /** Repository name of an absolute host path. */
    function repoNameOf(root) {
      if (typeof root !== 'string' || root === '') return ''
      const parts = root.split('/').filter((part) => part !== '')
      return parts.length === 0 ? root : parts[parts.length - 1]
    }

    /** Split a repository path into its directory prefix and file name. */
    function splitPath(path) {
      const cut = path.lastIndexOf('/')
      return cut < 0 ? ['', path] : [path.slice(0, cut + 1), path.slice(cut + 1)]
    }

    /** Relative age of an ISO timestamp, falling back to the date itself. */
    function ageOf(iso) {
      const stamp = Date.parse(iso)
      if (!Number.isFinite(stamp)) return ''
      const seconds = Math.round((Date.now() - stamp) / 1000)
      if (seconds < 60) return `${seconds}s`
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return `${minutes}m`
      const hours = Math.round(minutes / 60)
      if (hours < 24) return `${hours}h`
      const days = Math.round(hours / 24)
      if (days < 30) return `${days}d`
      const months = Math.round(days / 30)
      if (months < 12) return `${months}mo`
      return `${Math.round(months / 12)}y`
    }

    /** One tool-button element. */
    function Button({ children, onClick, disabled, primary, title }) {
      return h('button', {
        type: 'button',
        className: primary === true ? 'dgr-btn dgr-btn-primary' : 'dgr-btn',
        onClick,
        disabled: disabled === true,
        title,
      }, children)
    }

    /** A wrapped-text row for the diff body. */
    function Line({ row, span }) {
      const kind = row.kind
      const parts = []
      parts.push(h('span', { className: 'dgr-ln', key: 'o' }, row.oldNo === undefined ? '' : String(row.oldNo)))
      parts.push(h('span', { className: 'dgr-ln', key: 'n' }, row.newNo === undefined ? '' : String(row.newNo)))
      parts.push(h('span', { className: 'dgr-sig', key: 's' }, kind === 'add' ? '+' : kind === 'del' ? '-' : ''))
      parts.push(h('span', { className: 'dgr-text', key: 't' },
        span === undefined ? row.text : span.map((token, index) => h('span', {
          key: index,
          style: token.style,
        }, token.text))))
      return h('div', { className: 'dgr-line', 'data-k': kind }, parts)
    }

    /**
     * Build per-side highlighted spans for one hunk.
     * @param {object} hunk - parsed hunk with numbered rows.
     * @param {function} highlight - host highlighter, or null.
     * @returns {{old: Map, neu: Map} | null} token spans keyed by line number.
     */
    function highlightHunk(hunk, highlight) {
      if (highlight === null || highlight === undefined) return null
      const sideOf = (pick) => {
        const rows = []
        for (const row of hunk.lines) {
          const no = pick(row)
          if (no !== undefined) rows.push({ no, text: row.text })
        }
        return rows
      }
      const build = (rows) => {
        if (rows.length === 0) return new Map()
        let lines
        try {
          lines = highlight(rows.map((row) => row.text).join('\n'))
        } catch (error) {
          void error
          return null
        }
        if (!Array.isArray(lines)) return null
        const map = new Map()
        for (let index = 0; index < rows.length; index += 1) map.set(rows[index].no, lines[index] ?? [])
        return map
      }
      const oldMap = build(sideOf((row) => row.oldNo))
      const newMap = build(sideOf((row) => row.newNo))
      if (oldMap === null || newMap === null) return null
      return { old: oldMap, neu: newMap }
    }

    /** Hunk rows of one file, with per-side token highlighting. */
    function Hunks({ file, wrap, t }) {
      const language = languageForPath === null ? undefined : languageForPath(file.path)
      const highlight = useCodeHighlighter === null ? null : useCodeHighlighter(language ?? 'text')
      const maps = useMemo(
        () => file.hunks.map((hunk) => highlightHunk(hunk, highlight)),
        [file, highlight],
      )
      if (file.binary === true) return h('div', { className: 'dgr-note' }, t('diff.binary'))
      if (file.hunks.length === 0) return h('div', { className: 'dgr-note' }, t('diff.empty'))
      return h('div', null, file.hunks.map((hunk, index) => {
        const map = maps[index]
        return h('div', { key: index },
          h('div', { className: 'dgr-hunk-head' },
            `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.header}`),
          h('div', { className: 'dgr-code' },
            hunk.lines.map((row, rowIndex) => Line({
              key: rowIndex,
              row,
              span: map === null
                ? undefined
                : row.kind === 'add' ? map.neu.get(row.newNo) : map.old.get(row.oldNo),
            }))))
      }))
    }

    /** A branch comparison: the changed files, each expanding its own diff. */
    function rangeView({ diff, openKeys, toggleFile, expandAll, collapseAll, wrap, t }) {
      if (diff === null) return h('div', { className: 'dgr-note' }, t('loading'))
      const files = diff.files
      if (files.length === 0) return h('div', { className: 'dgr-note' }, t('diff.empty'))
      return h('div', null,
        h('div', { className: 'dgr-toolbar' },
          h('span', null, `${t('commit.files')} (${files.length})`),
          h('span', { className: 'dgr-grow' }),
          h(Button, { onClick: expandAll }, t('expandAll')),
          h(Button, { onClick: collapseAll }, t('collapseAll'))),
        files.map((file) => {
          const key = `range:${file.path}`
          return h(FileSection, {
            key,
            entry: file,
            open: openKeys.has(key),
            onToggle: () => toggleFile(key),
            file,
            wrap,
            t,
          })
        }))
    }

    /**
     * One file row that expands its diff in place.
     *
     * The body is requested the first time the row opens; the parent deduplicates
     * requests by key, so re-renders and re-opens cost nothing.
     */
    function FileSection({ entry, open, onToggle, onNeed, file, message, wrap, t }) {
      const [dir, name] = splitPath(entry.path)
      /* A row is opened either by its own click or by "expand all". */
      useEffect(() => {
        if (open && file === undefined && message === undefined && onNeed !== undefined) onNeed()
      }, [open, file, message, onNeed])
      return h('div', { className: 'dgr-item' },
        h('button', {
          type: 'button',
          className: 'dgr-row',
          'data-open': open ? '1' : '0',
          onClick: onToggle,
          title: entry.origPath === undefined ? entry.path : `${entry.origPath} → ${entry.path}`,
        },
          h('span', { className: 'dgr-caret' }, open ? '▾' : '▸'),
          h('span', { className: 'dgr-badge', 'data-s': entry.status ?? '?' }, entry.status ?? '?'),
          h('span', { className: 'dgr-path', 'data-flex': '1' },
            h('span', { className: 'dgr-dir' }, dir),
            h('span', { className: 'dgr-name' }, name)),
          entry.binary === true
            ? h('span', { className: 'dgr-counts' }, 'bin')
            : h('span', { className: 'dgr-counts' },
              h('span', { className: 'dgr-add' }, `+${entry.added ?? 0}`),
              ' ',
              h('span', { className: 'dgr-del' }, `-${entry.deleted ?? 0}`))),
        open
          ? h('div', { className: 'dgr-inline', 'data-wrap': wrap === true ? '1' : '0' },
            message !== undefined
              ? h('div', { className: 'dgr-note' }, message)
              : file === undefined
                ? h('div', { className: 'dgr-note' }, t('loading'))
                : h(Hunks, { file, wrap, t }))
          : null)
    }

    /** One commit row that expands its message and file list in place. */
    function CommitBlock({ entry, open, detail, openKeys, diffs, onToggle, onToggleFile, onExpandAll, onCollapseAll, requestFile, wrap, t }) {
      const files = detail === undefined ? [] : detail.files
      const body = detail === undefined
        ? h('div', { className: 'dgr-note' }, t('loading'))
        : [
          h('div', { className: 'dgr-msg', key: 'msg' },
            h('div', { className: 'dgr-msg-subject' }, detail.subject),
            h('div', { className: 'dgr-meta' }, `${detail.short} · ${detail.author} <${detail.email}>`),
            detail.body === '' ? null : h('div', { className: 'dgr-msg-body' }, detail.body)),
          h('div', { className: 'dgr-toolbar', key: 'bar' },
            h('span', null, `${t('commit.files')} (${files.length})`),
            h('span', { className: 'dgr-grow' }),
            h(Button, { onClick: onExpandAll }, t('expandAll')),
            h(Button, { onClick: onCollapseAll }, t('collapseAll'))),
          h('div', { key: 'files' }, files.map((file) => {
            const key = `${entry.sha}:${file.path}`
            const cached = diffs.get(key)
            return h(FileSection, {
              key,
              entry: file,
              open: openKeys.has(key),
              onToggle: () => onToggleFile(key),
              onNeed: () => requestFile(key, { scope: 'commit', sha: entry.sha, path: file.path }),
              file: cached === undefined || cached.error !== undefined ? undefined : cached.files[0],
              message: cached?.error?.message,
              wrap,
              t,
            })
          })),
        ]
      return h('div', { className: 'dgr-block', 'data-open': open ? '1' : '0' },
        h('button', { type: 'button', className: 'dgr-row dgr-commit', onClick: onToggle },
          h('span', { className: 'dgr-caret' }, open ? '▾' : '▸'),
          h('span', { className: 'dgr-commit-text' },
            h('span', { className: 'dgr-subject-line' },
              h('span', { className: 'dgr-subject', title: entry.subject }, entry.subject),
              entry.refs.map((ref, index) => h('span', {
                key: index,
                className: 'dgr-ref',
                'data-kind': ref.kind,
                'data-head': ref.head === true ? '1' : '0',
                title: ref.kind === 'tag' ? `tag ${ref.name}` : ref.name,
              }, ref.name))),
            h('span', { className: 'dgr-meta' }, `${entry.short} · ${entry.author} · ${ageOf(entry.date)}`))),
        open ? h('div', { className: 'dgr-block-body' }, body) : null)
    }

    /** Error banner, including the file list a dirty work tree reports. */
    function ErrorBox({ error, onRetry, t }) {
      if (error === null) return null
      const files = error.detail?.files
      const title = error.code === 'worktree-dirty' ? t('dirty.title') : t('error.title')
      return h('div', { className: 'dgr-error' },
        h('h4', null, title),
        h('div', null, error.message),
        Array.isArray(files) && files.length > 0
          ? h('div', null, h('div', null, t('dirty.files')), h('ul', null, files.slice(0, 12).map((path, index) => h('li', { key: index }, path))))
          : null,
        h('div', { style: { marginTop: '6px' } }, h(Button, { onClick: onRetry }, t('retry'))))
    }

    /** The panel body registered into `sidebar.right.pane.tab`. */
    function GitPanel({ sessionId, useTabInfo, t }) {
      const info = useTabInfo()
      const visible = info.tab.visible === true
      const signal = info.tab.signal
      ensureStyles()

      const [status, setStatus] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [tab, setTab] = useState('changes')
      const [log, setLog] = useState(null)
      const [branchList, setBranchList] = useState(null)
      const [expandedCommit, setExpandedCommit] = useState(null)
      const [commitDetails, setCommitDetails] = useState(() => new Map())
      const [openKeys, setOpenKeys] = useState(() => new Set())
      const [fileDiffs, setFileDiffs] = useState(() => new Map())
      const [range, setRange] = useState(null)
      const [rangeDiff, setRangeDiff] = useState(null)
      const [root, setRoot] = useState(() => (sessionId === undefined ? null : storedRoot(sessionId)))
      const [repoList, setRepoList] = useState(null)
      const [pickerOpen, setPickerOpen] = useState(false)
      const [reloadKey, setReloadKey] = useState(0)
      const [wrap, setWrap] = useState(false)
      const [pendingBranch, setPendingBranch] = useState(null)
      const mounted = useRef(true)
      const inFlight = useRef(new Set())
      /* `null` means "let the host decide"; JSON drops undefined keys. */
      const target = root ?? undefined

      useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])

      /** Load the repository status, the panel's home view. */
      const loadStatus = useCallback(async () => {
        if (sessionId === undefined) return
        setBusy(true)
        try {
          const value = await call('status', { sessionId, root: target }, signal)
          if (!mounted.current) return
          setStatus(value)
          setError(null)
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return
          /* A stored repository that no longer applies falls back to the default. */
          if (root !== null && (failure.code === 'forbidden-root' || failure.code === 'not-a-repository')) {
            storeRoot(sessionId, null)
            setRoot(null)
            return
          }
          setError(failure)
          setStatus(null)
          const scanned = failure.detail?.repos
          if (Array.isArray(scanned) && scanned.length > 0) {
            setRepoList(failure.detail)
            /* One candidate is unambiguous, so take it instead of asking. */
            if (scanned.length === 1 && root === null) {
              storeRoot(sessionId, scanned[0])
              setRoot(scanned[0])
            }
          }
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [sessionId, target, signal, root])

      /** Load the commit page for the current reference. */
      const loadLog = useCallback(async (skip) => {
        if (sessionId === undefined) return
        setBusy(true)
        try {
          const value = await call('log', { sessionId, root: target, skip: skip ?? 0, limit: 60 }, signal)
          if (!mounted.current) return
          setLog((current) => (skip === undefined || current === null
            ? value
            : { ...value, commits: [...current.commits, ...value.commits] }))
          setError(null)
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return
          setError(failure)
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [sessionId, target, signal])

      /** Load the local branch list. */
      const loadBranches = useCallback(async () => {
        if (sessionId === undefined) return
        setBusy(true)
        try {
          const value = await call('branches', { sessionId, root: target }, signal)
          if (!mounted.current) return
          setBranchList(value)
          setError(null)
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return
          setError(failure)
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [sessionId, target, signal])

      /** Load one file's diff into the cache; a key is requested once at a time. */
      const requestFile = useCallback((key, spec) => {
        if (inFlight.current.has(key)) return
        inFlight.current.add(key)
        call('diff', { sessionId, root: target, ...spec }, signal)
          .then((value) => {
            if (mounted.current) setFileDiffs((current) => new Map(current).set(key, value))
          })
          .catch((failure) => {
            if (mounted.current && failure.name !== 'AbortError') {
              setFileDiffs((current) => new Map(current).set(key, { error: { message: failure.message } }))
            }
          })
          .finally(() => { inFlight.current.delete(key) })
      }, [sessionId, target, signal])

      /** Load one commit's metadata and file list into the cache. */
      const requestCommit = useCallback((sha) => {
        const key = `commit:${sha}`
        if (inFlight.current.has(key)) return
        inFlight.current.add(key)
        call('commit', { sessionId, root: target, sha }, signal)
          .then((value) => {
            if (mounted.current) setCommitDetails((current) => new Map(current).set(sha, value))
          })
          .catch((failure) => {
            if (!mounted.current || failure.name === 'AbortError') return
            setError(failure)
          })
          .finally(() => { inFlight.current.delete(key) })
      }, [sessionId, signal])

      /* Discover the working trees this Session may review. */
      useEffect(() => {
        if (!visible || sessionId === undefined) return
        let cancelled = false
        call('repos', { sessionId }, signal)
          .then((value) => {
            if (cancelled) return
            setRepoList(value)
            setRoot((current) => {
              if (current !== null) return current
              const only = value.current ?? (value.repos.length === 1 ? value.repos[0] : null)
              if (only !== null) storeRoot(sessionId, only)
              return only
            })
          })
          .catch(() => {
            /* Without a list the panel still shows whatever the default resolves to. */
          })
        return () => { cancelled = true }
      }, [visible, sessionId, signal])

      /* A Session directory with several repositories opens the chooser; one candidate is taken silently. */
      useEffect(() => {
        const found = repoList === null ? 0 : repoList.repos.length
        if (error !== null && error.code === 'not-a-repository' && found > 1) setPickerOpen(true)
      }, [error, repoList])

      /** Switch the panel to another working tree. */
      const choose = useCallback((path) => {
        storeRoot(sessionId, path)
        setPickerOpen(false)
        setRoot(path)
        setError(null)
        setStatus(null)
        setLog(null)
        setBranchList(null)
        setRange(null)
        setRangeDiff(null)
        setExpandedCommit(null)
        setOpenKeys(new Set())
        setFileDiffs(new Map())
        setCommitDetails(new Map())
      }, [sessionId])

      /* First load, and every return to a visible tab, refreshes the current view. */
      useEffect(() => {
        if (!visible) return
        loadStatus()
      }, [visible, loadStatus])

      useEffect(() => {
        if (!visible || tab !== 'commits' || log !== null) return
        loadLog()
      }, [visible, tab, log, loadLog])

      useEffect(() => {
        if (!visible || tab !== 'branches' || branchList !== null) return
        loadBranches()
      }, [visible, tab, branchList, loadBranches])

      /* Opening a commit loads its detail once. */
      useEffect(() => {
        if (!visible || expandedCommit === null) return
        requestCommit(expandedCommit)
      }, [visible, expandedCommit, requestCommit])

      /* A branch comparison loads when it is opened and after a refresh. */
      useEffect(() => {
        if (!visible || range === null || sessionId === undefined) return
        let cancelled = false
        setRangeDiff(null)
        call('diff', { sessionId, root: target, scope: 'range', base: range.base, head: range.head }, signal)
          .then((value) => { if (!cancelled) setRangeDiff(value) })
          .catch((failure) => {
            if (cancelled || failure.name === 'AbortError') return
            setError(failure)
          })
        return () => { cancelled = true }
      }, [range, visible, sessionId, target, signal, reloadKey])

      /** Refresh whatever the current view shows. */
      const refresh = useCallback(() => {
        setError(null)
        inFlight.current.clear()
        setFileDiffs(new Map())
        setCommitDetails(new Map())
        setRangeDiff(null)
        setReloadKey((key) => key + 1)
        loadStatus()
        if (tab === 'commits') loadLog()
        if (tab === 'branches') loadBranches()
      }, [loadStatus, loadLog, loadBranches, tab])

      /** Switch the work tree to one branch after an inline confirmation. */
      const checkout = useCallback(async (branch) => {
        setBusy(true)
        try {
          await call('checkout', { sessionId, root: target, branch }, signal)
          if (!mounted.current) return
          setPendingBranch(null)
          setError(null)
          setOpenKeys(new Set())
          setFileDiffs(new Map())
          setCommitDetails(new Map())
          setExpandedCommit(null)
          setLog(null)
          setBranchList(null)
          await loadStatus()
          await loadBranches()
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return
          setError(failure)
          setPendingBranch(null)
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [sessionId, target, signal, loadStatus, loadBranches])

      /** Flip one file row between collapsed and expanded. */
      const toggleFile = useCallback((key) => {
        setOpenKeys((current) => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      /** Open every file of one commit. */
      const expandAll = useCallback((sha) => {
        const detail = commitDetails.get(sha)
        if (detail === undefined) return
        setOpenKeys((current) => {
          const next = new Set(current)
          for (const file of detail.files) next.add(`${sha}:${file.path}`)
          return next
        })
      }, [commitDetails])

      /** Open every file of the current branch comparison. */
      const expandRange = useCallback(() => {
        if (rangeDiff === null) return
        setOpenKeys((current) => {
          const next = new Set(current)
          for (const file of rangeDiff.files) next.add(`range:${file.path}`)
          return next
        })
      }, [rangeDiff])

      /** Close every file of the current branch comparison. */
      const collapseRange = useCallback(() => {
        setOpenKeys((current) => {
          const next = new Set()
          for (const key of current) if (!key.startsWith('range:')) next.add(key)
          return next
        })
      }, [])

      /** Close every file of one commit. */
      const collapseAll = useCallback((sha) => {
        setOpenKeys((current) => {
          const next = new Set()
          for (const key of current) if (!key.startsWith(`${sha}:`)) next.add(key)
          return next
        })
      }, [])

      if (sessionId === undefined) {
        return h('div', { className: 'dgr-root' }, h('div', { className: 'dgr-note' }, t('noSession')))
      }

      /* Header: repository, branch, tracking, refresh. */
      const candidates = repoList === null ? [] : repoList.repos
      const shownRoot = status?.root ?? root ?? ''
      const relative = (path) => (repoList !== null && path.startsWith(`${repoList.cwd}/`)
        ? path.slice(repoList.cwd.length + 1)
        : path)

      /* The chooser opens by itself when the Session directory holds several repositories. */
      const picker = pickerOpen !== true ? null : h('div', { className: 'dgr-picker' },
        candidates.length === 0
          ? h('div', { className: 'dgr-note' }, t('repo.none'))
          : candidates.map((path) => h('button', {
            key: path,
            type: 'button',
            className: 'dgr-pick',
            'data-on': path === shownRoot ? '1' : '0',
            title: path,
            onClick: () => choose(path),
          }, relative(path))))

      const header = h('div', { className: 'dgr-head' },
        h('button', {
          type: 'button',
          className: 'dgr-repo-btn',
          title: t('repo.choose'),
          onClick: () => setPickerOpen((open) => open !== true),
        },
          h('span', { className: 'dgr-repo' }, repoNameOf(shownRoot) || 'git'),
          candidates.length > 1 ? h('span', { className: 'dgr-caret' }, '▾') : null),
        status !== null && status.branch !== ''
          ? h('span', { className: 'dgr-branch', title: status.branch }, status.branch)
          : status !== null ? h('span', { className: 'dgr-branch' }, 'detached') : null,
        status !== null && ((status.ahead ?? 0) > 0 || (status.behind ?? 0) > 0)
          ? h('span', { className: 'dgr-track' }, `↑${status.ahead} ↓${status.behind}`)
          : null,
        h('span', { className: 'dgr-grow' }),
        h(Button, { onClick: refresh, disabled: busy === true, title: t('refresh') }, busy === true ? t('loading') : t('refresh')))

      /** The tab strip; leaving a tab drops its page-level view. */
      const tabs = h('div', { className: 'dgr-tabs' },
        ['changes', 'commits', 'branches'].map((name) => h('button', {
          key: name,
          type: 'button',
          className: 'dgr-tab',
          'data-on': tab === name ? '1' : '0',
          onClick: () => { setTab(name); setRange(null); setRangeDiff(null) },
        }, t(name))))

      /* A branch comparison is the only page-level view left. */
      const rangeBar = range === null ? null : h('div', { className: 'dgr-bar' },
        h(Button, { onClick: () => { setRange(null); setRangeDiff(null) } }, `← ${t('back')}`),
        h('span', { className: 'dgr-path', 'data-flex': '1', title: range.label }, range.label),
        h(Button, { onClick: () => setWrap(!wrap) }, wrap ? t('diff.wrap') : t('diff.nowrap')))

      let body
      if (range !== null) {
        body = h('div', { className: 'dgr-body' }, rangeView({
          diff: rangeDiff,
          openKeys,
          toggleFile,
          expandAll: expandRange,
          collapseAll: collapseRange,
          wrap,
          t,
        }))
      } else if (tab === 'changes') {
        body = h('div', { className: 'dgr-body' }, changesView({ status, openKeys, fileDiffs, toggleFile, requestFile, wrap, t }))
      } else if (tab === 'commits') {
        body = h('div', { className: 'dgr-body' }, commitsView({
          log,
          expandedCommit,
          details: commitDetails,
          openKeys,
          diffs: fileDiffs,
          onToggle: (sha) => setExpandedCommit((current) => (current === sha ? null : sha)),
          onToggleFile: toggleFile,
          onExpandAll: expandAll,
          onCollapseAll: collapseAll,
          requestFile,
          wrap,
          t,
          onMore: () => loadLog(log === null ? 0 : log.commits.length),
        }))
      } else {
        body = h('div', { className: 'dgr-body' }, branchesView({
          branches: branchList, pendingBranch, setPendingBranch, checkout, busy, t,
          onCompare: (target) => setRange({ base: target.base, head: target.head, label: `${target.base}...${target.head}` }),
        }))
      }

      return h('div', { className: 'dgr-root' }, header, picker, ErrorBox({ error, onRetry: refresh, t }), tabs, rangeBar, body)
    }

    /** Working-tree view: staged, unstaged, and untracked files, each expanding in place. */
    function changesView({ status, openKeys, fileDiffs, toggleFile, requestFile, wrap, t }) {
      if (status === null) return h('div', { className: 'dgr-note' }, t('loading'))
      const sections = []
      const group = (title, entries, scope) => {
        if (entries.length === 0) return null
        return h('div', { className: 'dgr-sec', key: `${scope}:${title}` },
          h('div', { className: 'dgr-sec-head' }, `${title} (${entries.length})`),
          entries.map((entry) => {
            const key = `${scope}:${entry.path}`
            const cached = fileDiffs.get(key)
            return h(FileSection, {
              key,
              entry: entry.status === undefined ? { ...entry, status: '?' } : entry,
              open: openKeys.has(key),
              onToggle: () => toggleFile(key),
              onNeed: () => requestFile(key, { scope, path: entry.path }),
              file: cached === undefined || cached.error !== undefined ? undefined : cached.files[0],
              message: cached?.error?.message,
              wrap,
              t,
            })
          }))
      }
      sections.push(group(t('staged'), status.staged, 'staged'))
      sections.push(group(t('unstaged'), status.unstaged, 'unstaged'))
      sections.push(group(t('untracked'), status.untracked.map((entry) => ({ path: entry.path, status: '?' })), 'unstaged'))
      const empty = status.staged.length === 0 && status.unstaged.length === 0 && status.untracked.length === 0
      if (empty) sections.push(h('div', { className: 'dgr-note', key: 'empty' }, t('empty')))
      return h('div', null, sections)
    }

    /** Commit list: each row expands its message and file list, each file its diff. */
    function commitsView({ log, expandedCommit, details, openKeys, diffs, onToggle, onToggleFile, onExpandAll, onCollapseAll, requestFile, wrap, t, onMore }) {
      if (log === null) return h('div', { className: 'dgr-note' }, t('loading'))
      if (log.commits.length === 0) return h('div', { className: 'dgr-note' }, t('empty.commits'))
      return h('div', null,
        log.commits.map((entry) => h(CommitBlock, {
          key: entry.sha,
          entry,
          open: expandedCommit === entry.sha,
          detail: details.get(entry.sha),
          openKeys,
          diffs,
          onToggle: () => onToggle(entry.sha),
          onToggleFile,
          onExpandAll: () => onExpandAll(entry.sha),
          onCollapseAll: () => onCollapseAll(entry.sha),
          requestFile,
          wrap,
          t,
        })),
        log.hasMore === true
          ? h('div', { className: 'dgr-sec', key: 'more' },
            h('div', { style: { padding: '6px 8px' } }, h(Button, { onClick: onMore }, t('more'))))
          : null)
    }

    /** Branch view: local branches with their unpushed commits, then remote ones. */
    function branchesView({ branches, pendingBranch, setPendingBranch, checkout, busy, t, onCompare }) {
      if (branches === null) return h('div', { className: 'dgr-note' }, t('loading'))
      if (branches.local.length === 0) return h('div', { className: 'dgr-note' }, t('empty.branches'))

      /* A local branch compares against its upstream; anything else against HEAD. */
      const comparison = (entry, isLocal) => (isLocal && entry.upstream !== undefined
        ? { base: entry.upstream, head: entry.name }
        : { base: entry.name, head: 'HEAD' })

      /* One row for a local or a remote branch; only local ones can be switched to. */
      const row = (entry, isLocal) => {
        const current = isLocal && entry.name === branches.current
        const confirming = isLocal && pendingBranch === entry.name
        const unpushed = entry.unpushed ?? 0
        return h('div', { key: `${isLocal ? 'local' : 'remote'}:${entry.name}`, className: 'dgr-row dgr-branch-row' },
          h('span', { className: 'dgr-badge' }, current ? '●' : ''),
          h('span', { className: 'dgr-path', 'data-flex': '1', title: entry.name },
            h('span', { className: 'dgr-name' }, entry.name),
            entry.upstream === undefined ? null : h('span', { className: 'dgr-meta' }, ` → ${entry.upstream}`),
            h('span', { className: 'dgr-tag', 'data-remote': isLocal ? '0' : '1' },
              isLocal ? t('branch.local') : t('branch.remote'))),
          h('span', { className: 'dgr-counts' },
            unpushed > 0
              ? h('span', { className: 'dgr-warn', title: `${unpushed} ${t('branch.unpushed')}` }, `↑${unpushed} `)
              : null,
            (entry.behind ?? 0) > 0
              ? h('span', { className: 'dgr-del', title: `${entry.behind} ${t('branch.behind')}` }, `↓${entry.behind} `)
              : null,
            ageOf(entry.date)),
          h('span', { className: 'dgr-actions' },
            isLocal
              ? confirming
                ? [
                  h(Button, { key: 'yes', onClick: () => checkout(entry.name), disabled: busy === true, primary: true }, t('branch.confirm')),
                  h(Button, { key: 'no', onClick: () => setPendingBranch(null) }, '×'),
                ]
                : h(Button, {
                  onClick: () => { if (!current) setPendingBranch(entry.name) },
                  disabled: current || busy === true,
                }, t('branch.checkout'))
              : null,
            h(Button, {
              key: 'cmp',
              onClick: () => onCompare(comparison(entry, isLocal)),
              title: `${t('branch.compareHint')} ${comparison(entry, isLocal).base}...${comparison(entry, isLocal).head}`,
            }, t('branch.compare'))))
      }

      return h('div', null,
        h('div', { key: 'local', className: 'dgr-sec' },
          h('div', { className: 'dgr-sec-head' }, `${t('branch.local')} (${branches.local.length})`),
          branches.local.map((entry) => row(entry, true))),
        branches.remote.length === 0 ? null : h('div', { key: 'remote', className: 'dgr-sec' },
          h('div', { className: 'dgr-sec-head' }, `${t('branch.remote')} (${branches.remote.length})`),
          branches.remote.map((entry) => row(entry, false))))
    }

    /* Client service list: the tab registry, the slot seats, and copy. */
    const inject = ['slots', 'locale', 'sidebarRightTabs']

    /**
     * Register the tab type, its body, and its copy.
     * @param {object} ctx - client context.
     * @returns {void}
     */
    function apply(ctx) {
      ensureStyles()
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-review: copy')
      const t = ctx.locale.bind(NS)
      /* The tab type waits for the registry service, which the native seat
         provides after declaring the slot — registering from the slot callback
         would read the service as missing. */
      ctx.inject(['sidebarRightTabs'], (injected) => {
        injected.effect(() => injected.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          multiple: false,
          keepMounted: false,
          priority: 'extension',
          title: () => t('title'),
          guide: [{ id: 'panel', order: 40, title: () => t('title'), description: () => t('title') }],
        }), 'dsh-review: tab type')
      })
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
        inject: (sessionId) => ({ sessionId }),
      }, GitPanel)), 'dsh-review: tab body')
    }

    return { apply, inject }
  },
})
