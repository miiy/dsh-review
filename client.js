/**
 * Client half of the AI review panel.
 *
 * Registers one right-Sidebar tab type and its body. The body reads the
 * Session's repository through the Host route `/dsh-review/api/<method>`,
 * shows working-tree changes, the commit list, per-commit diffs, branch
 * switching, and a branch-to-HEAD comparison, and never commits or pushes.
 *
 * The AI review surface is a two-level navigator: compact card rows on the
 * right, one card open at a time. Selecting a card reveals its code on the
 * left and draws one connector per code reference between the two panes.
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
    /* The tab chip's glyph: a small diff mark, when the host's icon set has one. */
    const ReviewTabIcon = primitives !== null && typeof primitives.IconFilesDiffOutlineRegular === 'function'
      ? primitives.IconFilesDiffOutlineRegular
      : null

    /* Locale namespace, tab identity, and the mount-relative API base. */
    const NS = 'dshReview'
    const TAB_ID = 'dsh-review:panel'
    const KIND = 'review'
    const API = 'dsh-review/api'

    /** Simplified Chinese copy. */
    const zh = {
      title: 'AI 审核',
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
      'workspace.diff': '工作区（相对 HEAD）',
      'diff.binary': '二进制文件',
      'diff.empty': '没有可显示的文本差异',
      'diff.wrap': '自动换行',
      'diff.nowrap': '不换行',
      back: '返回',
      'commit.files': '改动文件',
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
      'review': '审核',
      'review.supplement': '重点看什么？（可选）',
      'review.start': '审核',
      'review.cancel': '取消',
      'review.pending': '审核中…',
      'review.records': '审核记录',
      'review.records.empty': '还没有审核记录。',
      'review.home': '审核',
      'review.backHome': '返回审核',
      'review.records.recent': '最近的审核记录',
      'review.home.hint': '输入补充要求，再点击「审核」解读当前范围的改动。',
      'review.home.clean': '工作区没有改动',
      'review.home.pickCommit': '先点开一个提交',
      'review.home.pickRange': '点分支的「对比」选择范围',
      'review.stale': '代码已变化，这份结果可能过期；重新审核可刷新。',
      'review.mark.done': '已审核 · {problems} 问题 · {interpretations} 解读',
      'review.mark.stale': '已过期',
      'review.mark.error': '审核失败',
      'review.tag.pending': '审核中',
      'review.tag.done': '已审核',
      'review.dropped': '已丢弃 {n} 个无效的代码引用。',
      'review.overall': '整体说明',
      'review.problems': '问题',
      'review.interpretations': '解读',
      'review.emptyProblems': '没有发现问题',
      'review.emptyInterpretations': '还没有代码解读',
      'review.impact': '影响',
      'review.evidence': '依据',
      'review.codeBlocks': '涉及代码',
      'review.suggestions': '建议处理',
      'review.noSuggestions': '暂无现成建议，可手动说明处理方式',
      'review.recommended': '推荐',
      'review.chatPlaceholder': '问点什么，或说明你想怎么处理…',
      'review.send': '发送',
      'review.sending': '发送中…',
      'review.suggestionToggle': '再次点击取消选择',
      'review.before': '改动前',
      'review.after': '改动后',
      'review.required': '需要处理',
      'review.suggestion': '建议',
      'review.question': '待确认',
      'review.you': '你',
      'review.working': '正在处理当前区域…',
      'review.noAnchor': '未关联到代码行',
      'review.anchorAbove': '关联代码在当前视口上方',
      'review.anchorBelow': '关联代码在当前视口下方',
      'review.settings': 'AI 审核设置',
      'review.settings.back': '返回',
      'review.settings.template': '审核模板',
      'review.settings.save': '保存',
      'review.settings.saved': '已保存',
      'review.settings.reset': '填入默认值',
      'review.settings.default': '当前使用默认模板',
      'review.settings.override': '当前使用你的模板',
      'review.settings.hint': '角色、工具、仓库目录和范围由插件固定；模板决定怎么审、关注什么、怎么写说明。',
      'tabs.label': '审核范围',
    }

    /** English copy. */
    const en = {
      title: 'AI Review',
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
      'workspace.diff': 'Workspace (against HEAD)',
      'diff.binary': 'Binary file',
      'diff.empty': 'No textual diff to show',
      'diff.wrap': 'Wrap lines',
      'diff.nowrap': 'Keep source columns',
      back: 'Back',
      'commit.files': 'Changed files',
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
      'review': 'Review',
      'review.supplement': 'What should the review focus on? (optional)',
      'review.start': 'Review',
      'review.cancel': 'Cancel',
      'review.pending': 'Reviewing…',
      'review.records': 'Review records',
      'review.records.empty': 'No reviews yet.',
      'review.home': 'Review',
      'review.backHome': 'Back to review',
      'review.records.recent': 'Recent reviews',
      'review.home.hint': 'Add an optional focus note, then click Review to interpret the changes in this scope.',
      'review.home.clean': 'The working tree has no changes',
      'review.home.pickCommit': 'Expand a commit to choose one',
      'review.home.pickRange': 'Click Compare on a branch to pick a range',
      'review.stale': 'The code changed since this result; review again to refresh.',
      'review.mark.done': 'Reviewed · {problems} problems · {interpretations} interpretations',
      'review.mark.stale': 'stale',
      'review.mark.error': 'Review failed',
      'review.tag.pending': 'Reviewing',
      'review.tag.done': 'Reviewed',
      'review.dropped': 'Dropped {n} invalid code references.',
      'review.overall': 'Overview',
      'review.problems': 'Problems',
      'review.interpretations': 'Interpretations',
      'review.emptyProblems': 'No problems found.',
      'review.emptyInterpretations': 'No code interpretations yet.',
      'review.impact': 'Impact',
      'review.evidence': 'Evidence',
      'review.codeBlocks': 'Code blocks',
      'review.suggestions': 'Suggested handling',
      'review.noSuggestions': 'No preset suggestion; describe how you want to handle it.',
      'review.recommended': 'Recommended',
      'review.chatPlaceholder': 'Ask something, or say how to handle it…',
      'review.send': 'Send',
      'review.sending': 'Sending…',
      'review.suggestionToggle': 'Click again to clear the choice',
      'review.before': 'Before',
      'review.after': 'After',
      'review.required': 'Must fix',
      'review.suggestion': 'Suggestion',
      'review.question': 'Question',
      'review.you': 'You',
      'review.working': 'Working on this section…',
      'review.noAnchor': 'Not linked to code lines',
      'review.anchorAbove': 'Linked code is above this viewport',
      'review.anchorBelow': 'Linked code is below this viewport',
      'review.settings': 'AI review settings',
      'review.settings.back': 'Back',
      'review.settings.template': 'Review template',
      'review.settings.save': 'Save',
      'review.settings.saved': 'Saved',
      'review.settings.reset': 'Fill defaults',
      'review.settings.default': 'Using the default template',
      'review.settings.override': 'Using your template',
      'review.settings.hint': 'Role, tools, repository, and scope are fixed by the plugin; the template decides how to review and what to look at.',
      'tabs.label': 'Review scope',
    }

    /* One stylesheet for the whole panel, scoped by the `dgr-` prefix and driven
       by the shell's theme tokens so light and dark both follow. It is grouped
       by screen region, top to bottom, one rule per line; the section comments
       mirror the component order below so a rule sits next to its markup. */
    const STYLE_ID = 'dsh-review-style'
    const CSS = `

/* ---- 1. Root, design tokens, shared primitives ---- */
.dgr-root{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);--dgr-ref:#e8c66a;container:dgr / inline-size}
/* width:100% inputs include their padding and border */
.dgr-root,.dgr-root *{box-sizing:border-box}
.dgr-grow{flex:1 1 auto;min-width:0}
.dgr-caret{flex:0 0 10px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:18px;user-select:none}
.dgr-tab-title-icon{flex:none;color:var(--dsw-alias-label-secondary)}
@keyframes dgr-spin{to{transform:rotate(360deg)}}

/* ---- 2. Buttons ---- */
.dgr-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px;padding:2px 8px;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.dgr-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dgr-btn:disabled{opacity:.5;cursor:default}
.dgr-btn-primary{border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}
.dgr-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:0 0 auto}
.dgr-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dgr-icon-btn:disabled{opacity:.5;cursor:default}
.dgr-icon-btn[data-busy="1"] svg{animation:dgr-spin .9s linear infinite}
.dgr-sec-head .dgr-icon-btn,.dgr-toolbar .dgr-icon-btn{width:21px;height:21px;border-radius:4px}

/* ---- 3. Header: repository, branch, tracking, review actions ---- */
.dgr-head{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto}
.dgr-repo{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-repo-btn{display:flex;align-items:center;justify-content:flex-start;gap:4px;border:0;background:transparent;color:inherit;font:inherit;padding:0;cursor:pointer;min-width:0;max-width:55%}
.dgr-branch{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:9px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-size:11px;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-track{color:var(--dsw-alias-label-tertiary);font-size:11px}

/* ---- 4. Repository picker ---- */
.dgr-picker{max-height:40vh;overflow:auto;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);padding:2px 0}
.dgr-pick{display:block;width:100%;text-align:left;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;padding:4px 10px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgr-pick:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-pick[data-on="1"]{color:var(--dsw-alias-label-primary);font-weight:600}

/* ---- 5. Scope tabs: changes / commits / branches ---- */
.dgr-tabs{display:flex;gap:0;padding:0 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto}
.dgr-tab{position:relative;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;padding:6px 10px 5px;cursor:pointer}
.dgr-tab:hover{color:var(--dsw-alias-label-primary)}
/* the active scope tab rides the same business blue as the host's view tabs
   (brand-primary is neutral ink in the host's token sheet) */
.dgr-tab[data-on="1"]{color:var(--dsw-alias-state-business-primary);font-weight:600;border-bottom-color:var(--dsw-alias-state-business-primary)}
.dgr-tablist{display:flex;gap:0;min-width:0}
/* the review-records toggle sits at the right end of the scope tab strip; the
   spacer pushes it there the same way the header pushes its refresh button */
.dgr-tabs>.dgr-grow{flex:1 1 auto;min-width:0}
.dgr-tabs>.dgr-icon-btn{flex:0 0 auto;align-self:center;width:22px;height:22px}
.dgr-icon-btn[data-on="1"]{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}
.dgr-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;border-radius:4px}

/* ---- 6. Shared body: scroll area, notes, sections, rows, bars ---- */
.dgr-body{flex:1 1 auto;min-height:0;overflow:auto}
.dgr-note{padding:10px;color:var(--dsw-alias-label-tertiary)}
/* review records: one row per scope this Session reviewed, clicking it opens that scope */
.dgr-records{display:flex;flex-direction:column;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-record{display:flex;align-items:baseline;gap:6px;width:100%;margin:0;padding:7px 8px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dgr-record:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-record:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dgr-record[data-current="1"]{background:var(--dsw-alias-interactive-bg-active)}
.dgr-record-kind{flex:0 0 auto;padding:0 4px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary)}
.dgr-record-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:11.5px}
.dgr-record-meta{flex:0 0 auto;font-size:10.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dgr-record[data-status="pending"] .dgr-record-meta{color:var(--dsw-alias-brand-primary)}
.dgr-record[data-status="error"] .dgr-record-meta{color:var(--dsw-alias-state-error-primary)}
.dgr-record[data-stale="1"] .dgr-record-meta{color:var(--dsw-alias-state-warn-primary)}
/* review home: the start box on top, the recent record list below */
.dgr-review-home{display:flex;flex-direction:column}
.dgr-home-start{padding:8px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-home-start .dgr-overall-empty{padding:0}
.dgr-home-start .dgr-note{padding:0}
.dgr-home-start .dgr-chat{margin-top:6px}
.dgr-home-title{padding:7px 8px 5px;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600}
.dgr-home-recent .dgr-records{border-bottom:0}
.dgr-sec{border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-sec-head{display:flex;align-items:center;gap:6px;padding:5px 8px;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;position:sticky;top:0;background:var(--dsw-alias-bg-layer-2);z-index:1}
.dgr-row{display:flex;align-items:center;justify-content:flex-start;gap:6px;padding:3px 8px;cursor:pointer;border:0;background:transparent;width:100%;text-align:left;font:inherit;color:inherit}
.dgr-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-row[data-on="1"]{background:var(--dsw-alias-interactive-bg-active)}
.dgr-item{border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-bar{display:flex;align-items:center;gap:6px;padding:5px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dgr-toolbar{display:flex;align-items:center;gap:6px;padding:5px 8px;color:var(--dsw-alias-label-secondary);font-size:11px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-actions{display:flex;gap:4px;flex:0 0 auto}

/* ---- 7. File rows: status badge, path, line counts ---- */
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

/* ---- 8. Commit rows, decorations, and message ---- */
.dgr-commit{display:flex;flex-direction:row;align-items:flex-start;justify-content:flex-start;gap:6px;text-align:left;padding:4px 8px}
.dgr-commit-text{display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:0;flex:1 1 auto;text-align:left}
.dgr-subject{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
.dgr-meta{max-width:100%;color:var(--dsw-alias-label-tertiary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
.dgr-subject-line{display:flex;align-items:center;min-width:0;max-width:100%}
.dgr-ref{flex:0 0 auto;margin-left:6px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;padding:0 4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary)}
.dgr-ref[data-kind="local"]{color:var(--dsw-alias-state-success-primary);border-color:currentColor}
.dgr-ref[data-kind="remote"]{color:var(--dsw-alias-label-tertiary)}
.dgr-ref[data-kind="tag"]{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}
.dgr-ref[data-head="1"]{background:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-bg-layer-1);border-color:transparent;font-weight:600}
.dgr-tag{flex:0 0 auto;margin-left:6px;padding:0 4px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary)}
.dgr-tag[data-remote="0"]{color:var(--dsw-alias-label-secondary)}
/* a commit row that already has a review, so the list shows it without expanding */
.dgr-review-mark{flex:0 0 auto;margin-left:6px;padding:0 5px;border-radius:4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3);white-space:nowrap}
.dgr-review-mark[data-status="pending"]{color:var(--dsw-alias-brand-primary)}
.dgr-review-mark[data-stale="1"]{color:var(--dsw-alias-state-warn-primary)}
/* list rows sit on the panel surface (layer-1); an expanded commit's content
   area — message, files toolbar, file rows and diffs — drops onto the deep
   content ground (bg-base) so the two regions read apart by colour alone */
.dgr-block[data-open="1"]{background:var(--dsw-alias-bg-layer-2)}
.dgr-block-body{border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}
/* expanded commit block: the message, the files toolbar and the file rows all
   start at the block's normal 8px padding. File rows inside the block have no
   caret of their own, so their status badge sits on that same left edge. */
.dgr-msg{margin:0;padding:8px 8px 6px;font-size:11.5px;text-align:left}
.dgr-msg-subject{font-weight:600;margin-bottom:4px;text-align:left;word-break:break-word}
.dgr-msg-body{margin-top:6px;white-space:pre-wrap;word-break:break-word;text-align:left;color:var(--dsw-alias-label-secondary)}

/* ---- 9. Branch rows ---- */
.dgr-branch-row{cursor:default;padding:4px 8px}
.dgr-warn{color:var(--dsw-alias-state-warn-primary)}

/* ---- 10. Inline diff ---- */
.dgr-inline{border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);padding-bottom:2px;overflow-x:auto;overscroll-behavior-x:contain}
.dgr-inline .dgr-hunk-head,.dgr-inline .dgr-line{width:max-content;min-width:100%}
.dgr-inline[data-wrap="1"] .dgr-hunk-head,.dgr-inline[data-wrap="1"] .dgr-line{width:auto;min-width:0}
.dgr-inline[data-wrap="1"] .dgr-text{white-space:pre-wrap;word-break:break-word}
.dgr-hunk-head{padding:2px 8px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);font-family:var(--dsw-font-markdown-code-font-family,ui-monospace,Menlo,monospace);font-size:11px}
.dgr-code{font-family:var(--dsw-font-markdown-code-font-family,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:1.5}
.dgr-line{display:flex;align-items:flex-start;min-height:18px}
.dgr-line[data-k="add"]{background:var(--dsw-alias-code-diff-added)}
.dgr-line[data-k="del"]{background:var(--dsw-alias-code-diff-deleted)}
.dgr-ln{flex:0 0 auto;width:34px;text-align:right;padding-right:6px;color:var(--dsw-alias-label-tertiary);user-select:none;font-size:10.5px}
.dgr-sig{flex:0 0 auto;width:12px;text-align:center;color:var(--dsw-alias-label-tertiary);user-select:none}
.dgr-text{flex:1 1 auto;min-width:0;white-space:pre;padding-right:8px}
/* rows of the selected card's reference: a yellow bar only, so the diff's own
   red/green row fills stay readable underneath */
.dgr-line.dgr-anchor{box-shadow:inset 2px 0 0 var(--dgr-ref)}

/* ---- 11. Error banner ---- */
.dgr-error{margin:8px;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font-size:11px}
.dgr-error h4{margin:0 0 4px;font-size:11px;font-weight:600;color:var(--dsw-alias-state-error-primary)}
.dgr-error ul{margin:4px 0 0;padding-left:16px;color:var(--dsw-alias-label-secondary)}

/* ---- 12. Popover (review note) and quick-prompt chips ---- */
.dgr-pop-actions{display:flex;justify-content:flex-end;gap:6px}

/* ---- 13. Split layout: code pane, connector gutter, notes pane ---- */
.dgr-panes{display:flex;flex:1 1 auto;min-height:0;min-width:0}
.dgr-code-pane{display:flex;flex-direction:column;flex:1 1 0;min-width:0;min-height:0}
.dgr-notes-pane{flex:0 0 clamp(240px,38%,420px);min-width:0;min-height:0;overflow:auto;background:var(--dsw-alias-bg-layer-1)}
.dgr-notes-head{position:sticky;top:0;z-index:6;display:flex;align-items:center;height:31px;padding:0 8px;border-bottom:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;background:var(--dsw-alias-bg-layer-2)}
.dgr-notes-back{display:inline-flex;align-items:center;gap:2px;margin-right:6px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}
.dgr-notes-back:hover{color:var(--dsw-alias-label-primary)}
.dgr-notes-back:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:3px}
.dgr-notes-pane .dgr-review{padding:0}
.dgr-gutter{position:relative;flex:0 0 40px;z-index:3;overflow:hidden;border-left:1px solid var(--dsw-alias-border-l1);border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dgr-gutter svg{display:block;width:100%;height:100%;overflow:hidden}
/* A narrow pane (phone fullscreen, or a sidebar dragged narrow) stacks the code
   above the review instead of squeezing both side by side; connectors need the
   two panes adjacent, so the gutter goes away. */
@container dgr (max-width:700px){
.dgr-panes{flex-direction:column}
.dgr-gutter{display:none}
.dgr-code-pane{flex:3 1 0}
.dgr-notes-pane{flex:2 1 0;border-top:1px solid var(--dsw-alias-border-l2)}
}
.dgr-connector{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:1.3;stroke-linecap:round;opacity:.68}
.dgr-connector-dot{fill:var(--dsw-alias-label-tertiary);stroke:var(--dsw-alias-label-tertiary);stroke-width:1;opacity:.68}
.dgr-connector-group{transition:opacity .16s ease}
.dgr-gutter svg.is-fading .dgr-connector-group{opacity:0}
.dgr-connector-group.is-active .dgr-connector{stroke:var(--dgr-ref);stroke-width:2.2;opacity:1}
.dgr-connector-group.is-active .dgr-connector-dot{fill:var(--dgr-ref);stroke:var(--dgr-ref);opacity:1}

/* ---- 14. Review pane: loading state and status banners ---- */
.dgr-review{display:flex;flex-direction:column;gap:0;padding:0;border-bottom:0}
.dgr-review-loading{flex:1 1 auto;min-height:calc(100% - 31px);align-items:center;justify-content:center;gap:10px;color:var(--dsw-alias-label-secondary)}
.dgr-spinner{width:22px;height:22px;color:var(--dsw-alias-label-secondary);animation:dgr-spin .8s linear infinite}
.dgr-pending-copy{font-size:12px;line-height:1.5}
.dgr-pending-cancel{appearance:none;padding:2px 6px;border:0;border-radius:0;background:transparent;box-shadow:none;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:1.5;cursor:pointer}
.dgr-pending-cancel:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}
.dgr-banner{display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:8px;font-size:11.5px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2)}
.dgr-banner[data-k="error"]{border-color:var(--dsw-alias-state-error-primary)}
.dgr-banner[data-k="warn"]{border-color:var(--dsw-alias-state-warn-primary)}
.dgr-banner span{flex:1 1 auto}
.dgr-review > .dgr-banner{margin:6px 8px 0}

/* ---- 15. Review pane: overall summary tab ---- */
.dgr-overall-text{margin:0;padding:8px 0 12px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.65;white-space:pre-wrap;word-break:break-word;user-select:text}
/* the overall tab: the whole-review chat sits under the summary; re-review is an inline confirm */
.dgr-overall-tab{display:flex;flex-direction:column;padding:0 8px 10px}
.dgr-overall-empty{padding:8px}

/* ---- 16. Review pane: card tabs and compact card rows ---- */
.dgr-card-tabs{display:flex;gap:2px;margin:4px 6px 6px;padding:2px;border-radius:6px;background:var(--dsw-alias-bg-layer-2)}
.dgr-card-tab{flex:1 1 0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:1.8;cursor:pointer}
.dgr-card-tab[data-on="1"]{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-weight:600}
/* cards are separated by a section-grade rule */
.dgr-card-list{display:flex;flex-direction:column}
.dgr-card{border-bottom:1px solid var(--dsw-alias-border-l2)}
.dgr-card-head{display:flex;align-items:baseline;gap:6px;width:100%;margin:0;padding:7px 8px 6px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dgr-card-head:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-card-head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
/* .is-active is a state hook only: the open card has no bar or tint of its own */
.dgr-sev{flex:0 0 auto;padding:0 4px;border-radius:4px;font-size:9px;line-height:1.6;font-weight:600}
.dgr-sev-required{color:#ff9d9d;background:rgba(242,90,90,.14)}
.dgr-sev-suggestion{color:#9dc0ff;background:rgba(122,170,255,.14)}
.dgr-sev-question{color:#e0c37a;background:rgba(224,195,122,.12)}
/* the title wraps in full; it is never clipped */
.dgr-card-title{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;white-space:normal;overflow-wrap:anywhere}
.dgr-card-caret{flex:0 0 auto;color:var(--dsw-alias-label-tertiary);font-size:10px;user-select:none}
.dgr-card-detail{padding:2px 8px 9px 10px;border-top:1px solid var(--dsw-alias-border-l1);cursor:default;user-select:text}

/* ---- 17. Review pane: open card detail ---- */
/* prose fields shared by problem and interpretation cards */
.dgr-problem-impact,.dgr-problem-evidence,.dgr-intent,.dgr-change-row{margin:6px 0 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-word}
.dgr-inline-label{color:var(--dsw-alias-label-tertiary);font-weight:600}
.dgr-detail-label{margin-bottom:4px;color:var(--dsw-alias-label-tertiary);font-size:10px;font-weight:600}
/* suggested handling (single-select radios) */
.dgr-suggestions{margin-top:9px}
.dgr-suggestion{display:flex;align-items:flex-start;gap:6px;margin-top:5px;padding:6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);cursor:pointer}
.dgr-suggestion.is-picked{background:var(--dsw-alias-interactive-bg-active)}
.dgr-suggestion input{margin:2px 0 0;flex:0 0 auto}
.dgr-suggestion-copy{display:block;min-width:0}
.dgr-suggestion-title{display:block;color:var(--dsw-alias-label-primary);font-size:11px;font-weight:600}
.dgr-suggestion-detail,.dgr-suggestion-tradeoff{display:block;margin-top:2px;color:var(--dsw-alias-label-secondary);font-size:10.5px;line-height:1.55}
.dgr-suggestion-tradeoff{color:var(--dsw-alias-label-tertiary)}
.dgr-recommended{margin-left:5px;padding:0 4px;border-radius:3px;background:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-bg-layer-1);font-size:9px;font-weight:600}
.dgr-findings-empty{margin:0;color:var(--dsw-alias-label-caption);font-size:10px}
/* card chat: one text box with a round up-arrow send button in its bottom-right corner */
.dgr-chat{position:relative;margin-top:9px}
.dgr-chat-input{display:block;width:100%;min-height:40px;padding:5px 30px 5px 6px;resize:vertical;border:1px solid var(--dsw-alias-border-l2);border-radius:5px;background:var(--dsw-alias-bg-layer-1);color:inherit;font:inherit;font-size:11px;line-height:1.5}
.dgr-chat-send{position:absolute;right:5px;bottom:5px;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-link);color:var(--dsw-alias-bg-layer-1);cursor:pointer}
.dgr-chat-send:not(:disabled):hover{opacity:.85}
.dgr-chat-send:disabled{opacity:.3;cursor:default}
.dgr-send-icon{display:block;width:14px;height:14px}
/* interpretation code blocks: the same rounded box as a problem's suggestion option,
   one per line; the current block uses the same picked background as a chosen suggestion */
/* the code-block group opens with a rule and a brighter label, so it never reads as the prose above */
.dgr-block-list{margin-top:12px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}
.dgr-block-list > .dgr-detail-label{margin-bottom:6px;color:var(--dsw-alias-label-secondary)}
.dgr-block-row{display:flex;align-items:flex-start;gap:6px;margin-top:5px;padding:6px;border:0;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:inherit;text-align:left;font:inherit;cursor:pointer}
.dgr-block-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgr-block-row.is-current{background:var(--dsw-alias-interactive-bg-active)}
.dgr-block-copy{display:flex;flex:1 1 auto;flex-direction:column;min-width:0}
.dgr-block-note{color:var(--dsw-alias-label-primary);font-size:11px;font-weight:600;line-height:1.55}
.dgr-block-ref{margin-top:2px;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);font-size:10.5px;line-height:1.55;overflow-wrap:anywhere}
/* card footer: the problem's anchor references */
.dgr-card-footer{display:flex;align-items:flex-start;gap:6px;margin-top:8px}
.dgr-arefs{display:flex;flex:1 1 auto;flex-direction:column;gap:2px;min-width:0}
/* reference chips follow the connector language: muted until active, yellow when current */
.dgr-aref{position:relative;display:flex;align-items:baseline;gap:6px;min-width:0;max-width:100%;text-align:left;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;overflow-wrap:anywhere}
.dgr-aref:hover{color:var(--dsw-alias-label-primary)}
.dgr-aref.is-current{color:var(--dgr-ref);font-weight:600}
/* question and answer thread */
.dgr-qa{margin-top:9px;padding:7px 8px;border-left:2px solid color-mix(in srgb,var(--dsw-alias-link) 55%,transparent);border-radius:4px;background:rgba(122,170,255,.06);display:flex;flex-direction:column}
.dgr-qa-turn{margin:0;font-size:10.5px;line-height:1.65}
.dgr-qa-turn + .dgr-qa-turn{margin-top:5px}
.dgr-qa-role{display:inline-block;margin-right:5px;color:var(--dsw-alias-label-caption);font-size:9px}
.dgr-qa-turn p{display:inline;margin:0;white-space:pre-wrap;word-break:break-word}
.dgr-qa-pending{color:var(--dsw-alias-label-tertiary)}

/* ---- 18. Settings page ---- */
.dgr-settings{display:flex;flex-direction:column;gap:10px;padding:8px}
.dgr-settings label{display:block;font-size:12px;font-weight:600;margin-bottom:4px}
.dgr-settings .dgr-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);margin:0 0 6px}
.dgr-settings textarea{width:100%;min-height:200px;resize:vertical;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:inherit;font:inherit;font-size:12px;line-height:1.5}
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
     * How long after a Review click the page insists on staying in front.
     * Sidebar plugins such as dsh-better-sidebar activate their own Tasks page
     * the moment a subagent appears under the current Session, which would
     * switch the column away from the click that caused it; the review start
     * itself (diff + activation) takes a few seconds, and the follow-up switch
     * is debounced by the other plugin. Shortened once the start has answered.
     */
    const HOLD_FOCUS_MS = 8000
    const HOLD_FOCUS_SETTLED_MS = 1500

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

    /**
     * The Session that owns the review a sidebar shows. Reviews belong to the
     * conversation, not to whichever page of it is on screen: a subagent
     * Session reads its conversation root's review. Only subagent edges are
     * climbed, so a fork stays the root of its own conversation.
     * @param {object} byId - Session summaries by id.
     * @param {string|undefined} sessionId - the Session showing the sidebar.
     * @returns {string|undefined} the owning Session id.
     */
    function reviewSessionOf(byId, sessionId) {
      let id = sessionId
      const seen = new Set()
      while (!seen.has(id)) {
        seen.add(id)
        const summary = byId?.[id]
        if (summary?.origin !== 'subagent' || summary.parentId === undefined) return id
        id = summary.parentId
      }
      return sessionId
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

    /** Circular-arrow refresh icon. */
    function RefreshIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
        h('path', { d: 'M21 3v6h-6', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    /** A list glyph for the review-records toggle. */
    function RecordsIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 6h13M8 12h13M8 18h13', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
        h('path', { d: 'M3 6h.01M3 12h.01M3 18h.01', stroke: 'currentColor', strokeWidth: 2.5, strokeLinecap: 'round' }))
    }

    /** The scope of one review record as a short kind label. */
    function reviewRecordKind(review, t) {
      return review.scope.kind === 'workspace' ? t('changes') : review.scope.kind === 'commit' ? t('commits') : t('branches')
    }

    /** One review record's title: the scope's name, with the commit subject when the log is at hand. */
    function reviewRecordTitle(review, log, t) {
      const { scope } = review
      if (scope.kind === 'workspace') return t('changes')
      if (scope.kind === 'commit') {
        const entry = log?.commits?.find((candidate) => candidate.sha === scope.sha)
        return entry === undefined ? scope.sha.slice(0, 7) : `${entry.short} ${entry.subject}`
      }
      return `${scope.base}...${scope.head}`
    }

    /** Every scope this Session reviewed, as rows that open their scope. */
    function ReviewRecords({ records, log, current, onOpen, t }) {
      if (records.length === 0) return h('div', { className: 'dgr-note' }, t('review.records.empty'))
      return h('div', { className: 'dgr-records', role: 'list', 'aria-label': t('review.records') },
        records.map((review) => h('button', {
          key: review.key,
          type: 'button',
          role: 'listitem',
          className: 'dgr-record',
          'data-status': review.status,
          'data-stale': review.stale === true ? '1' : '0',
          'data-current': review.key === current ? '1' : '0',
          'aria-current': review.key === current ? 'true' : undefined,
          title: reviewRecordTitle(review, log, t),
          onClick: () => onOpen(review),
        },
          h('span', { className: 'dgr-record-kind' }, reviewRecordKind(review, t)),
          h('span', { className: 'dgr-record-title' }, reviewRecordTitle(review, log, t)),
          h('span', { className: 'dgr-record-meta' }, reviewMarkLabel(review, t)))))
    }

    /**
     * The review home: start a review of the current scope, then the recent
     * records. It is what the records toggle opens when there is no linked
     * record to show directly. A view that names no reviewable scope — a clean
     * working tree, no expanded commit, no branch comparison — shows a state
     * line in place of the start box.
     */
    function ReviewHome({ state, onStart, records, log, current, onOpen, t }) {
      const stateLabel = state === 'clean' ? 'review.home.clean'
        : state === 'pickCommit' ? 'review.home.pickCommit'
          : state === 'pickRange' ? 'review.home.pickRange'
            : state === 'loading' ? 'loading' : null
      return h('div', { className: 'dgr-review-home' },
        h('div', { className: 'dgr-home-start' },
          stateLabel === null
            ? h(StartReview, { onStart, t })
            : h('p', { className: 'dgr-note dgr-home-state' }, t(stateLabel))),
        h('div', { className: 'dgr-home-recent' },
          h('div', { className: 'dgr-home-title' }, t('review.records.recent')),
          h(ReviewRecords, { records, log, current, onOpen, t })))
    }

    /** The tab chip's live title: the diff glyph, then the localized page name. */
    function ReviewTabTitle({ t }) {
      return h(React.Fragment, null,
        ReviewTabIcon === null ? null : h(ReviewTabIcon, { size: 16, className: 'dgr-tab-title-icon' }),
        t('title'))
    }

    /** Icon-only expand/collapse toggle: double chevrons, outward when closed and inward when open. */
    function ExpandAllToggle({ allOpen, onClick, t }) {
      const label = t(allOpen ? 'collapseAll' : 'expandAll')
      const paths = allOpen
        ? ['M4 18l8-6 8 6', 'M4 12l8-6 8 6']
        : ['M4 6l8 6 8-6', 'M4 12l8 6 8-6']
      return h('button', {
        type: 'button',
        className: 'dgr-icon-btn',
        title: label,
        'aria-label': label,
        'aria-pressed': allOpen,
        onClick,
      }, h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        paths.map((d, index) => h('path', {
          key: index, d, stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))))
    }

    /** One tool-button element. */
    function Button({ children, onClick, disabled, primary, title, ...rest }) {
      return h('button', {
        type: 'button',
        className: primary === true ? 'dgr-btn dgr-btn-primary' : 'dgr-btn',
        onClick,
        disabled: disabled === true,
        title,
        ...rest,
      }, children)
    }

    /**
     * A diff row: git's own rendering, plus the review overlay — the ids of
     * the references citing it (`data-anchor`, space separated) and whether
     * it is painted with the bar.
     */
    function Line({ row, span, anchors, lit }) {
      const kind = row.kind
      const parts = [
        h('span', { className: 'dgr-ln', key: 'o' }, row.oldNo === undefined ? '' : String(row.oldNo)),
        h('span', { className: 'dgr-ln', key: 'n' }, row.newNo === undefined ? '' : String(row.newNo)),
        h('span', { className: 'dgr-sig', key: 's' }, kind === 'add' ? '+' : kind === 'del' ? '-' : ''),
        h('span', { className: 'dgr-text', key: 't' },
          span === undefined ? row.text : span.map((token, index) => h('span', { key: index, style: token.style }, token.text))),
      ]
      return h('div', {
        className: `dgr-line${lit === true ? ' dgr-anchor' : ''}`,
        'data-k': kind,
        'data-anchor': anchors === undefined || anchors.length === 0 ? undefined : anchors.join(' '),
      }, parts)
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

    /**
     * Hunk rows of one file: git's rows with per-side token highlighting,
     * plus the review overlay (see overlayRows) as the only review-specific
     * marking. The diff renderer itself knows nothing about old/new/del.
     */
    function Hunks({ file, wrap, t, references, active }) {
      const language = languageForPath === null ? undefined : languageForPath(file.path)
      const highlight = useCodeHighlighter === null ? null : useCodeHighlighter(language ?? 'text')
      const maps = useMemo(
        () => file.hunks.map((hunk) => highlightHunk(hunk, highlight)),
        [file, highlight],
      )
      const overlays = useMemo(
        () => file.hunks.map((hunk) => overlayRows(hunk.lines, references, active, file.path)),
        [file, references, active],
      )
      if (file.binary === true) return h('div', { className: 'dgr-note' }, t('diff.binary'))
      if (file.hunks.length === 0) return h('div', { className: 'dgr-note' }, t('diff.empty'))
      return h('div', null, file.hunks.map((hunk, index) => {
        const map = maps[index]
        const overlay = overlays[index]
        return h('div', { key: index },
          h('div', { className: 'dgr-hunk-head' },
            `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.header}`),
          h('div', { className: 'dgr-code' },
            hunk.lines.map((row, rowIndex) => h(Line, {
              key: rowIndex,
              row,
              anchors: overlay[rowIndex].anchors,
              lit: overlay[rowIndex].lit,
              span: map === null
                ? undefined
                : row.kind === 'add' ? map.neu.get(row.newNo) : map.old.get(row.oldNo),
            }))))
      }))
    }

    /** One file row that expands its diff in place.
     *
     * The body is requested the first time the row opens; the parent deduplicates
     * requests by key, so re-renders and re-opens cost nothing. */
    function FileSection({ entry, open, onToggle, onNeed, file, message, wrap, t, references, active, caret = true }) {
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
          caret ? h('span', { className: 'dgr-caret' }, open ? '▾' : '▸') : null,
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
                : h(Hunks, { file, wrap, t, references, active }))
          : null)
    }

    /** The changed files of a branch comparison, each expanding its own diff. */
    function RangeView({ diff, openKeys, toggleFile, expandAll, collapseAll, wrap, t, references, active }) {
      if (diff === null) return h('div', { className: 'dgr-note' }, t('loading'))
      const files = diff.files
      if (files.length === 0) return h('div', { className: 'dgr-note' }, t('diff.empty'))
      const allOpen = files.every((file) => openKeys.has(`range:${file.path}`))
      return h('div', null,
        h('div', { className: 'dgr-toolbar' },
          h('span', null, `${t('commit.files')} (${files.length})`),
          h('span', { className: 'dgr-grow' }),
          h(ExpandAllToggle, { allOpen, onClick: allOpen ? collapseAll : expandAll, t })),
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
            references,
            active,
          })
        }))
    }

    /** One commit row that expands its message and file list in place. */
    function CommitBlock({ entry, review, open, detail, openKeys, diffs, onToggle, onToggleFile, onExpandAll, onCollapseAll, requestFile, wrap, t, references, active }) {
      const files = detail === undefined ? [] : detail.files
      const allOpen = files.length > 0 && files.every((file) => openKeys.has(`${entry.sha}:${file.path}`))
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
            h(ExpandAllToggle, { allOpen, onClick: allOpen ? onCollapseAll : onExpandAll, t })),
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
              references,
              active,
              caret: false,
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
              }, ref.name)),
              review === undefined ? null : h('span', {
                className: 'dgr-review-mark',
                'data-status': review.status,
                'data-stale': review.stale === true ? '1' : '0',
                /* The tooltip repeats the tag, so a clipped tag still reads. */
                title: reviewTagLabel(review, t),
              }, reviewTagLabel(review, t))),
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

    /**
     * The (side, line) addresses a rendered diff row occupies: a deleted row
     * is one old line, an added row one new line, a context row both. This is
     * the only place that knows old/new/del; the diff renderer does not.
     * @param {object} row - a parsed hunk row.
     * @returns {Array<[string, number|undefined]>} zero to two addresses.
     */
    function addressesOf(row) {
      if (row.kind === 'del') return [['old', row.oldNo]]
      if (row.kind === 'add') return [['new', row.newNo]]
      return [['old', row.oldNo], ['new', row.newNo]]
    }

    /**
     * Overlay the selected card's references on one hunk's rows. Each row
     * gets the ids of the references citing it — for the connectors and the
     * reveal — and whether the active reference paints it. A lit reference
     * paints from its first to its last row, so an other-side row in between
     * does not split the bar; such a bridged row has no id.
     *
     * `references` is the card's whole list, never filtered before the call:
     * `active` is an index into that list, so a per-file subset would shift it.
     * @param {object[]} lines - the hunk's rendered rows.
     * @param {Array<{path:string, side:string, startLine:number, endLine:number}>} references - the card's references.
     * @param {number} active - index of the active reference, or -1 for none.
     * @param {string} [path] - when given, only references to this file apply.
     * @returns {Array<{anchors: string[], lit: boolean}>} one entry per row.
     */
    function overlayRows(lines, references, active, path) {
      const out = lines.map(() => ({ anchors: [], lit: false }))
      references.forEach((reference, index) => {
        if (path !== undefined && reference.path !== path) return
        let first = -1
        let last = -1
        lines.forEach((row, rowIndex) => {
          const address = addressesOf(row).find(([side, line]) => side === reference.side
            && line !== undefined && line >= reference.startLine && line <= reference.endLine)
          if (address === undefined) return
          if (first < 0) first = rowIndex
          last = rowIndex
          out[rowIndex].anchors.push(`${reference.path}:${reference.side}:${address[1]}`)
        })
        if (index !== active) return
        for (let rowIndex = first; rowIndex >= 0 && rowIndex <= last; rowIndex += 1) out[rowIndex].lit = true
      })
      return out
    }

    /** The review key's scope segment for a scope, as the panel and the Host both spell it. */
    function scopeKeyOf(scope) {
      if (scope.kind === 'workspace') return 'workspace'
      return scope.kind === 'commit' ? `commit:${scope.sha}` : `range:${scope.base}...${scope.head}`
    }

    /** The short tag after a commit title: 审核中 / 已审核 (已过期 when stale, 审核失败 on error), with no counts. */
    function reviewTagLabel(review, t) {
      if (review.status === 'pending') return t('review.tag.pending')
      if (review.status === 'error') return t('review.mark.error')
      const label = t('review.tag.done')
      return review.stale === true ? `${label} · ${t('review.mark.stale')}` : label
    }

    /** The detailed label of a review summary in the recent-records list. */
    function reviewMarkLabel(review, t) {
      if (review.status === 'pending') return t('review.pending')
      if (review.status === 'error') return t('review.mark.error')
      const label = t('review.mark.done')
        .replace('{problems}', String(review.problems))
        .replace('{interpretations}', String(review.interpretations))
      return review.stale === true ? `${label} · ${t('review.mark.stale')}` : label
    }

    /** The code references of one problem or interpretation card. */
    function anchorsOfCard(card, kind) {
      if (card === null || card === undefined) return []
      return kind === 'problem' ? card.anchors ?? [] : card.blocks ?? []
    }

    /** Find a card by its stable kind + id. */
    function cardOfResult(result, target) {
      if (result === null || result === undefined || target === null || target === undefined) return null
      const list = target.kind === 'problem' ? result.problems : target.kind === 'interpretation' ? result.interpretations : null
      return list?.find((card) => card.id === target.id) ?? null
    }

    /**
     * Index of `chosen` among a card's references: 0 for the first when
     * nothing is named, -1 when the card cites nothing.
     */
    function activeAnchorIndex(anchors, chosen) {
      if (!Array.isArray(anchors) || anchors.length === 0) return -1
      if (chosen === null || chosen === undefined || typeof chosen !== 'object') return 0
      const direct = anchors.indexOf(chosen)
      if (direct >= 0) return direct
      const index = anchors.findIndex((anchor) => anchor.path === chosen.path
        && anchor.side === chosen.side
        && anchor.startLine === chosen.startLine
        && anchor.endLine === chosen.endLine)
      return index < 0 ? 0 : index
    }

    /**
     * Resolve one connector endpoint per anchor rectangle group.
     * Visible rows keep their real position. Anchors above or below the code
     * viewport are clamped to that edge and stacked so separate files do not
     * collapse into the same line.
     * @param {Array<Array<{top:number,bottom:number}>>} groups - rows per anchor.
     * @param {{top:number,bottom:number}} viewport - visible code area.
     * @param {number} gutterTop - gutter top in viewport coordinates.
     * @param {number} height - gutter height.
     * @returns {Array<{y1:number,edge:string|null}>} aligned with groups.
     */
    function connectorEnds(groups, viewport, gutterTop, height) {
      const inset = 3
      const step = 6
      const maxSlot = Math.max(1, Math.floor((Math.max(height, inset * 2) - inset * 2) / step))
      const slots = { above: 0, below: 0 }
      return groups.map((rects) => {
        if (!Array.isArray(rects) || rects.length === 0) return null
        const visible = rects.filter((rect) => rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 2)
        if (visible.length > 0) {
          const rowTop = Math.max(Math.min(...visible.map((rect) => rect.top)), viewport.top + 1)
          const rowBottom = Math.min(Math.max(...visible.map((rect) => rect.bottom)), viewport.bottom - 2)
          if (rowBottom <= rowTop) return null
          const y1 = Math.max(inset, Math.min(height - inset, (rowTop + rowBottom) / 2 - gutterTop))
          return { y1, edge: null }
        }
        const above = rects.filter((rect) => rect.bottom <= viewport.top + 1)
          .reduce((best, rect) => best === null || rect.bottom > best.bottom ? rect : best, null)
        const below = rects.filter((rect) => rect.top >= viewport.bottom - 2)
          .reduce((best, rect) => best === null || rect.top < best.top ? rect : best, null)
        if (above === null && below === null) return null
        const edge = above === null
          ? 'below'
          : below === null
            ? 'above'
            : viewport.top - above.bottom <= below.top - viewport.bottom ? 'above' : 'below'
        const slot = Math.min(slots[edge]++, maxSlot - 1)
        return {
          y1: edge === 'above' ? inset + slot * step : height - inset - slot * step,
          edge,
        }
      })
    }

    /**
     * The rendered code rows of each cited reference. Only open files render
     * rows, so a reference may have none; connectorEnds then moves its end to
     * an edge slot. One pass indexes every cited row by each of its `data-anchor` ids.
     * @param {Element} code - the left diff scroll container.
     * @param {Array<object>} anchors - the selected card's references.
     * @returns {Array<Array<DOMRect>>} row rectangles per anchor.
     */
    function anchorRowRects(code, anchors) {
      const rows = new Map()
      for (const node of code.querySelectorAll('[data-anchor]')) {
        for (const id of String(node.getAttribute('data-anchor') ?? '').split(' ')) rows.set(id, node)
      }
      return anchors.map((anchor) => {
        const rects = []
        for (let line = anchor.startLine; line <= anchor.endLine; line += 1) {
          const node = rows.get(`${anchor.path}:${anchor.side}:${line}`)
          if (node !== undefined) rects.push(node.getBoundingClientRect())
        }
        return rects
      })
    }

    /**
     * Build one curved connector per anchor. Every anchor gets its own line
     * even when its code row or its right-hand entry is outside the viewport;
     * those ends use the stacked edge slots returned by connectorEnds.
     * @param {Array<{y1:number,edge:string|null}|null>} from - code-side ends.
     * @param {Array<{y1:number,edge:string|null}|null>} to - entry-side ends.
     * @param {number} active - active reference index, or -1 for none.
     * @param {number} width - connector gutter width.
     * @returns {Array<object>} path data and endpoint coordinates.
     */
    function connectorLinks(from, to, active, width) {
      const x1 = 2
      const x2 = Math.max(x1, width - 2)
      const bend = width * 0.56
      const links = []
      for (let index = 0; index < from.length; index += 1) {
        const start = from[index]
        const end = to[index]
        if (start === null || start === undefined || end === null || end === undefined) continue
        links.push({
          d: `M ${x1} ${start.y1} C ${x1 + bend} ${start.y1}, ${x2 - bend} ${end.y1}, ${x2} ${end.y1}`,
          x1,
          y1: start.y1,
          x2,
          y2: end.y1,
          edge: start.edge,
          active: index === active,
        })
      }
      return links
    }

    /** `name:12` or `name:旧 12–14` for one anchor reference. */
    function refLabel(anchor) {
      const range = anchor.startLine === anchor.endLine ? String(anchor.startLine) : `${anchor.startLine}–${anchor.endLine}`
      return `${anchor.path}:${anchor.side === 'old' ? '旧 ' : ''}${range}`
    }

    /**
     * Clickable code references for one card, one per line; each is the
     * right-hand end of its connector. The active reference is marked current
     * and clicking it again unlights it, exactly like a block row.
     */
    function AnchorRefs({ anchors, target, activeIndex, onRef, t }) {
      if (!Array.isArray(anchors) || anchors.length === 0) return h('div', { className: 'dgr-note' }, t('review.noAnchor'))
      return h('div', { className: 'dgr-arefs' },
        anchors.map((anchor, index) => h('button', {
          key: index,
          type: 'button',
          className: `dgr-aref${activeIndex === index ? ' is-current' : ''}`,
          'data-anchor-index': index,
          'aria-current': activeIndex === index ? 'true' : undefined,
          title: `${anchor.path} (${anchor.side})`,
          onClick: (event) => { event.stopPropagation(); onRef(target, anchor) },
        }, refLabel(anchor))))
    }

    /** One target's questions and answers, newest last. */
    function QaThread({ thread, t }) {
      if (!Array.isArray(thread) || thread.length === 0) return null
      return h('div', { className: 'dgr-qa' }, thread.map((entry, index) => [
        h('div', { className: 'dgr-qa-turn', key: `q${index}` },
          h('span', { className: 'dgr-qa-role' }, t('review.you')),
          h('p', null, entry.question)),
        h('div', { className: 'dgr-qa-turn', key: `a${index}` },
          h('span', { className: 'dgr-qa-role' }, 'AI'),
          h('p', { className: entry.answer === null ? 'dgr-qa-pending' : undefined },
            entry.answer ?? t('review.working'))),
      ]))
    }

    /**
     * The chat box at the bottom of an open card: one text box and a send
     * button. The review AI reads the message and decides whether to answer
     * or to update the card.
     */
    function CardChat({ value, onChange, onSubmit, canSend, disabled, sending, t, label, placeholder }) {
      const title = label ?? t(sending ? 'review.sending' : 'review.send')
      return h('div', { className: 'dgr-chat' },
        h('textarea', {
          className: 'dgr-chat-input',
          value,
          placeholder: placeholder ?? t('review.chatPlaceholder'),
          disabled: disabled || sending,
          onChange: (event) => onChange(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'dgr-chat-send',
          title,
          'aria-label': title,
          disabled: disabled || sending || !canSend,
          onClick: onSubmit,
        }, h('svg', {
          className: 'dgr-send-icon', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        },
          h('circle', { cx: 8, cy: 8, r: 6.5 }),
          h('path', { d: 'M8 11V5' }),
          h('path', { d: 'M5.2 7.8 8 5l2.8 2.8' }))))
    }

    /** Compact head of one card: severity (problems only), the full title, and the open/closed caret. */
    function CardHead({ severity, title, open, onToggle, t }) {
      return h('button', {
        type: 'button',
        className: 'dgr-card-head',
        'aria-expanded': open,
        title,
        onClick: () => onToggle(),
      },
        severity === undefined ? null : h('span', { className: `dgr-sev dgr-sev-${severity}` }, t(`review.${severity}`)),
        h('span', { className: 'dgr-card-title' }, title),
        h('span', { className: 'dgr-card-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'))
    }

    /** One problem card: a compact row until selected, then its evidence and feedback controls. */
    function ProblemCard({ problem, selected, anchorIndex, thread, t, onToggle, onRef, onSend, disabled }) {
      const [choice, setChoice] = useState(null)
      const [note, setNote] = useState('')
      const [sending, setSending] = useState(false)
      useEffect(() => {
        setChoice(null)
        setNote('')
        setSending(false)
      }, [problem.id])
      const target = { kind: 'problem', id: problem.id }
      const suggestions = Array.isArray(problem.suggestions) ? problem.suggestions : []
      const submit = async () => {
        if (disabled || sending || (choice === null && note.trim() === '')) return
        setSending(true)
        const ok = await onSend(target, note, choice)
        if (ok) {
          setChoice(null)
          setNote('')
        }
        setSending(false)
      }
      return h('article', {
        className: `dgr-card dgr-problem dgr-finding-${problem.severity}${selected ? ' is-active' : ''}`,
        'data-card': `problem:${problem.id}`,
        role: 'group',
        'aria-label': `${t(`review.${problem.severity}`)}: ${problem.title}`,
      },
        h(CardHead, {
          severity: problem.severity,
          title: problem.title,
          open: selected,
          onToggle: () => onToggle(target),
          t,
        }),
        selected
          ? h('div', { className: 'dgr-card-detail' },
              h('p', { className: 'dgr-problem-impact' },
                h('span', { className: 'dgr-inline-label' }, t('review.impact')),
                ' ',
                problem.impact),
              h('p', { className: 'dgr-problem-evidence' },
                h('span', { className: 'dgr-inline-label' }, t('review.evidence')),
                ' ',
                problem.evidence),
              h('div', { className: 'dgr-suggestions' },
                h('div', { className: 'dgr-detail-label' }, t('review.suggestions')),
                suggestions.length === 0
                  ? h('p', { className: 'dgr-findings-empty' }, t('review.noSuggestions'))
                  : suggestions.map((suggestion) => h('label', {
                    key: suggestion.id,
                    className: `dgr-suggestion${choice === suggestion.id ? ' is-picked' : ''}`,
                  },
                    h('input', {
                      type: 'radio',
                      name: `dgr-suggestion-${problem.id}`,
                      checked: choice === suggestion.id,
                      disabled: disabled || sending,
                      title: t('review.suggestionToggle'),
                      onClick: () => { if (choice === suggestion.id) setChoice(null) },
                      onChange: () => setChoice(suggestion.id),
                    }),
                    h('span', { className: 'dgr-suggestion-copy' },
                      h('span', { className: 'dgr-suggestion-title' },
                        suggestion.title,
                        suggestion.recommended === true
                          ? h('span', { className: 'dgr-recommended' }, t('review.recommended'))
                          : null),
                      suggestion.detail ? h('span', { className: 'dgr-suggestion-detail' }, suggestion.detail) : null,
                      suggestion.tradeoff ? h('span', { className: 'dgr-suggestion-tradeoff' }, suggestion.tradeoff) : null)))),
              h(QaThread, { thread, t }),
              h(CardChat, {
                value: note,
                onChange: setNote,
                onSubmit: submit,
                canSend: choice !== null || note.trim() !== '',
                disabled,
                sending,
                t,
              }),
              h('div', { className: 'dgr-card-footer' },
                h(AnchorRefs, { anchors: problem.anchors, target, activeIndex: selected ? anchorIndex : null, onRef, t })))
          : null)
    }

    /**
     * One interpretation card, grouped by functional change rather than by
     * file. A compact row until selected; the open card shows its content and
     * its code blocks; a block row selects its block, and the block row that
     * is already lit only unlights it; the card stays open.
     */
    function InterpretationCard({ interpretation, selected, anchorIndex, thread, t, onToggle, onRef, onSend, disabled }) {
      const target = { kind: 'interpretation', id: interpretation.id }
      const active = selected ? anchorIndex : null
      const blocks = interpretation.blocks ?? []
      const [text, setText] = useState('')
      const [sending, setSending] = useState(false)
      useEffect(() => {
        setText('')
        setSending(false)
      }, [interpretation.id])
      const submit = async () => {
        if (disabled || sending || text.trim() === '') return
        setSending(true)
        const ok = await onSend(target, text, null)
        if (ok) setText('')
        setSending(false)
      }
      return h('article', {
        className: `dgr-card dgr-interpretation${selected ? ' is-active' : ''}`,
        'data-card': `interpretation:${interpretation.id}`,
        role: 'group',
        'aria-label': interpretation.title,
      },
        h(CardHead, {
          title: interpretation.title,
          open: selected,
          onToggle: () => onToggle(target),
          t,
        }),
        selected
          ? h('div', { className: 'dgr-card-detail' },
              h('p', { className: 'dgr-intent' }, interpretation.intent),
              interpretation.before ? h('p', { className: 'dgr-change-row' },
                h('span', { className: 'dgr-inline-label' }, t('review.before')),
                ' ',
                interpretation.before) : null,
              interpretation.after ? h('p', { className: 'dgr-change-row' },
                h('span', { className: 'dgr-inline-label' }, t('review.after')),
                ' ',
                interpretation.after) : null,
              h('div', { className: 'dgr-block-list' },
                h('div', { className: 'dgr-detail-label' }, t('review.codeBlocks')),
                blocks.map((block, index) => h('button', {
                  key: index,
                  type: 'button',
                  className: `dgr-block-row${active === index ? ' is-current' : ''}`,
                  'data-anchor-index': index,
                  'aria-current': active === index ? 'true' : undefined,
                  title: `${block.path} (${block.side})`,
                  onClick: (event) => { event.stopPropagation(); onRef(target, block) },
                },
                  h('span', { className: 'dgr-block-copy' },
                    block.note ? h('span', { className: 'dgr-block-note' }, block.note) : null,
                    h('span', { className: 'dgr-block-ref' }, refLabel(block)))))),
              h(QaThread, { thread, t }),
              h(CardChat, {
                value: text,
                onChange: setText,
                onSubmit: submit,
                canSend: text.trim() !== '',
                disabled,
                sending,
                t,
              }))
          : null)
    }

    /** The review home's start box: a focus note and the Review button for the current scope. */
    function StartReview({ onStart, t }) {
      const [note, setNote] = useState('')
      const [sending, setSending] = useState(false)
      const submit = async () => {
        if (sending) return
        setSending(true)
        await onStart(note)
        setSending(false)
      }
      return h('div', { className: 'dgr-overall-empty' },
        h('p', { className: 'dgr-note' }, t('review.home.hint')),
        h(CardChat, {
          value: note,
          onChange: setNote,
          onSubmit: submit,
          canSend: true,
          sending,
          label: t('review.start'),
          placeholder: t('review.supplement'),
          t,
        }))
    }

    /** The overall tab: the summary and its conversation; the review AI decides whether to answer or update the result. */
    function OverallTab({ result, thread, t, onSend, disabled }) {
      const [text, setText] = useState('')
      const [sending, setSending] = useState(false)
      const submit = async () => {
        if (disabled || sending || text.trim() === '') return
        setSending(true)
        const ok = await onSend({ kind: 'overall', id: '' }, text, null)
        if (ok) setText('')
        setSending(false)
      }
      return h('div', { className: 'dgr-overall-tab' },
        h('p', { className: 'dgr-overall-text' }, result.overall),
        h(QaThread, { thread, t }),
        h(CardChat, {
          value: text,
          onChange: setText,
          onSubmit: submit,
          canSend: text.trim() !== '',
          disabled,
          sending,
          t,
        }))
    }

    /** The right pane: status bars, then three tabs — the overall summary first, problems, interpretations — and the active tab content. */
    function ReviewPane({
      snapshot, t, onCancel, onToggle, selected,
      section, onSection, onSend, onRef, onStart, disabled,
    }) {
      if (snapshot === null) return null
      const { status, pending, result, qa, stale, error, dropped } = snapshot
      /* The initial review has nothing else to show: use the whole right pane
         instead of a boxed status strip. Existing results stay visible while
         a follow-up question or partial update runs. */
      if (status === 'pending' && result === null) {
        return h('div', {
          className: 'dgr-review dgr-review-loading',
          role: 'status',
          'aria-live': 'polite',
          'aria-busy': 'true',
        },
          h('svg', { className: 'dgr-spinner', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
            h('circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.18, strokeWidth: 2.5 }),
            h('path', { d: 'M21 12a9 9 0 0 0-9-9', fill: 'none', stroke: 'currentColor', strokeWidth: 2.5, strokeLinecap: 'round' })),
          h('span', { className: 'dgr-pending-copy' }, t('review.pending')),
          h('button', { type: 'button', className: 'dgr-pending-cancel', onClick: onCancel }, t('review.cancel')))
      }
      const bars = []
      if (status === 'pending') {
        bars.push(h('div', { className: 'dgr-banner', 'data-k': 'info', key: 'pending' },
          h('span', null, t(pending?.target === 'full' ? 'review.pending' : 'review.working')),
          h(Button, { onClick: onCancel }, t('review.cancel'))))
      }
      if (error !== null) bars.push(h('div', { className: 'dgr-banner', 'data-k': 'error', key: 'error' }, h('span', null, error)))
      if (stale === true && status !== 'pending') {
        bars.push(h('div', { className: 'dgr-banner', 'data-k': 'warn', key: 'stale' },
          h('span', null, t('review.stale'))))
      }
      if (result !== null && Array.isArray(dropped) && dropped.length > 0) {
        bars.push(h('div', { className: 'dgr-banner', 'data-k': 'info', key: 'dropped' },
          h('span', null, t('review.dropped').replace('{n}', String(dropped.length)))))
      }

      const problems = result?.problems ?? []
      const interpretations = result?.interpretations ?? []
      const active = section ?? 'overall'
      const isSelected = (kind, id) => selected !== null && selected.kind === kind && selected.id === id
      const unavailable = disabled || status === 'pending' || stale === true
      /* One tab per collection, the summary first; each names its count. */
      const tab = (id, label) => h('button', {
        type: 'button',
        role: 'tab',
        className: 'dgr-card-tab',
        'data-on': active === id ? '1' : '0',
        'aria-selected': active === id,
        onClick: () => onSection(id),
      }, label)
      const cardTabs = h('div', { className: 'dgr-card-tabs', role: 'tablist' },
        tab('overall', t('review.overall')),
        tab('problems', `${t('review.problems')} (${problems.length})`),
        tab('interpretations', `${t('review.interpretations')} (${interpretations.length})`))

      /* Without a result (the initial request failed) the error banner above
         is followed by the same start box as the home, so the reader can
         retry right here instead of only through the home. */
      let content = null
      if (result === null) {
        content = h(StartReview, { onStart, t })
      } else if (active === 'overall') {
        /* The overall thread stays usable when the result is stale: that is
           where a re-review is asked for now. */
        content = h(OverallTab, { result, thread: qa.overall, t, onSend, disabled: status === 'pending' })
      } else if (active === 'problems') {
        content = problems.length === 0
          ? h('div', { className: 'dgr-note' }, t('review.emptyProblems'))
          : problems.map((problem) => h(ProblemCard, {
            key: problem.id,
            problem,
            selected: isSelected('problem', problem.id),
            anchorIndex: selected?.anchor ?? null,
            thread: qa[`problem:${problem.id}`],
            t,
            onToggle,
            onRef,
            onSend,
            disabled: unavailable,
          }))
      } else {
        content = interpretations.length === 0
          ? h('div', { className: 'dgr-note' }, t('review.emptyInterpretations'))
          : interpretations.map((interpretation) => h(InterpretationCard, {
            key: interpretation.id,
            interpretation,
            selected: isSelected('interpretation', interpretation.id),
            anchorIndex: selected?.anchor ?? null,
            thread: qa[`interpretation:${interpretation.id}`],
            t,
            onToggle,
            onRef,
            onSend,
            disabled: unavailable,
          }))
      }
      return h('div', { className: 'dgr-review' }, bars, cardTabs, h('div', { className: 'dgr-card-list' }, content))
    }

    /** The one editable review template. */
    function SettingsView({ settings, saved, onChange, onSave, onBack, t }) {
      if (settings === null) return h('div', { className: 'dgr-note' }, t('loading'))
      const area = (id, label, className, value, setter) => h('div', { key: id },
        h('label', { htmlFor: id }, label),
        h('textarea', { id, className, value, spellCheck: false, onChange: (event) => setter(event.target.value) }))
      return h('div', { className: 'dgr-settings' },
        h('div', { className: 'dgr-banner' },
          h('span', null, t(settings.usingDefault === true ? 'review.settings.default' : 'review.settings.override')),
          h(Button, { onClick: onBack }, t('review.settings.back'))),
        h('p', { className: 'dgr-hint' }, t('review.settings.hint')),
        area('dgr-ai-template', t('review.settings.template'), '', settings.template,
          (value) => onChange({ ...settings, template: value, usingDefault: false })),
        h('div', { className: 'dgr-pop-actions' },
          h(Button, { onClick: () => onChange({ ...settings, ...settings.defaults, usingDefault: false }) }, t('review.settings.reset')),
          h(Button, { primary: true, onClick: () => onSave(settings) }, t('review.settings.save')),
          saved ? h('span', { className: 'dgr-hint' }, saved) : null))
    }

    /** `busy` is true while any tracked request is in flight; concurrent loaders no longer clear each other's flag. */
    function useBusy() {
      const count = useRef(0)
      const [busy, setBusy] = useState(false)
      const enter = useCallback(() => { count.current += 1; setBusy(true) }, [])
      const leave = useCallback(() => { count.current = Math.max(0, count.current - 1); setBusy(count.current > 0) }, [])
      return [busy, enter, leave]
    }

    /** The panel body registered into `sidebar.right.pane.tab`. */
    function GitPanel({ sessionId, useTabInfo, t, holdFocus, useSessions }) {
      const info = useTabInfo()
      /* The review key names the conversation root, not this page's Session. */
      const reviewSessionId = useSessions((state) => reviewSessionOf(state.byId, sessionId))
      const visible = info.tab.visible === true
      const signal = info.tab.signal
      ensureStyles()

      const [status, setStatus] = useState(null)
      const [error, setError] = useState(null)
      const [busy, enterBusy, leaveBusy] = useBusy()
      const [tab, setTab] = useState('changes')
      const [log, setLog] = useState(null)
      const [branchList, setBranchList] = useState(null)
      const [expandedCommit, setExpandedCommit] = useState(null)
      const [commitDetails, setCommitDetails] = useState(() => new Map())
      const [openKeys, setOpenKeys] = useState(() => new Set())
      const [fileDiffs, setFileDiffs] = useState(() => new Map())
      /* Working-tree files a review revealed; they need the combined HEAD ↔ worktree diff. */
      const [workspaceFiles, setWorkspaceFiles] = useState(() => new Set())
      const [range, setRange] = useState(null)
      const [rangeDiff, setRangeDiff] = useState(null)
      const [root, setRoot] = useState(() => (sessionId === undefined ? null : storedRoot(sessionId)))
      const [repoList, setRepoList] = useState(null)
      const [pickerOpen, setPickerOpen] = useState(false)
      const [reloadKey, setReloadKey] = useState(0)
      const [wrap, setWrap] = useState(false)
      const [pendingBranch, setPendingBranch] = useState(null)
      /* AI review: snapshots per review key, the selected card and the
         reference it reveals, its connectors, the two popovers, and the settings page. */
      const [reviews, setReviews] = useState(() => new Map())
      /* Scope key → summary of every review this Session owns here, so commit
         rows can show which ones are already reviewed. */
      const [reviewIndex, setReviewIndex] = useState(() => new Map())
      /* The review home opened by the records toggle: the start box and the
         recent records, shown while no linked record is displayed directly. */
      const [homeOpen, setHomeOpen] = useState(false)
      const [selected, setSelected] = useState(null)
      const [reviewSection, setReviewSection] = useState(null)
      const [reveal, setReveal] = useState(null)
      const [links, setLinks] = useState([])
      /* Connector lines leave with a short fade instead of vanishing in one frame. */
      const [linksFading, setLinksFading] = useState(false)
      const linksRef = useRef(links)
      linksRef.current = links
      const linkFadeTimer = useRef(null)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [settings, setSettings] = useState(null)
      const [settingsSaved, setSettingsSaved] = useState('')
      const [aiUnavailable, setAiUnavailable] = useState(false)
      const rootEl = useRef(null)
      const gutterRef = useRef(null)
      const mounted = useRef(true)
      const inFlight = useRef(new Set())
      const reviewsRef = useRef(reviews)
      reviewsRef.current = reviews
      /** Bumped whenever caches are cleared, so late responses from the old view are ignored. */
      const cacheEpoch = useRef(0)
      /* `null` means "let the host decide"; JSON drops undefined keys. */
      const target = root ?? undefined

      useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
          if (linkFadeTimer.current !== null) clearTimeout(linkFadeTimer.current)
        }
      }, [])

      /** Load the repository status, the panel's home view. */
      const loadStatus = useCallback(async () => {
        if (sessionId === undefined) return
        enterBusy()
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
          if (mounted.current) leaveBusy()
        }
      }, [sessionId, target, signal, root, enterBusy, leaveBusy])

      /** Load one page of the commit log; `skip` appends to the loaded pages. */
      const loadLog = useCallback(async (skip) => {
        if (sessionId === undefined) return
        enterBusy()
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
          if (mounted.current) leaveBusy()
        }
      }, [sessionId, target, signal, enterBusy, leaveBusy])

      /** Load the local branch list. */
      const loadBranches = useCallback(async () => {
        if (sessionId === undefined) return
        enterBusy()
        try {
          const value = await call('branches', { sessionId, root: target }, signal)
          if (!mounted.current) return
          setBranchList(value)
          setError(null)
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return
          setError(failure)
        } finally {
          if (mounted.current) leaveBusy()
        }
      }, [sessionId, target, signal, enterBusy, leaveBusy])

      /** Load one file's diff into the cache; a key is requested once at a time. */
      const requestFile = useCallback((key, spec) => {
        if (inFlight.current.has(key)) return
        inFlight.current.add(key)
        const epoch = cacheEpoch.current
        call('diff', { sessionId, root: target, ...spec }, signal)
          .then((value) => {
            if (mounted.current && cacheEpoch.current === epoch) setFileDiffs((current) => new Map(current).set(key, value))
          })
          .catch((failure) => {
            if (mounted.current && failure.name !== 'AbortError' && cacheEpoch.current === epoch) {
              setFileDiffs((current) => new Map(current).set(key, { error: { message: failure.message } }))
            }
          })
          .finally(() => { if (cacheEpoch.current === epoch) inFlight.current.delete(key) })
      }, [sessionId, target, signal])

      /** Load one commit's metadata and file list into the cache. */
      const requestCommit = useCallback((sha) => {
        const key = `commit:${sha}`
        if (inFlight.current.has(key)) return
        inFlight.current.add(key)
        const epoch = cacheEpoch.current
        call('commit', { sessionId, root: target, sha }, signal)
          .then((value) => {
            if (mounted.current && cacheEpoch.current === epoch) setCommitDetails((current) => new Map(current).set(sha, value))
          })
          .catch((failure) => {
            if (!mounted.current || failure.name === 'AbortError' || cacheEpoch.current !== epoch) return
            setError(failure)
          })
          .finally(() => { if (cacheEpoch.current === epoch) inFlight.current.delete(key) })
      }, [sessionId, target, signal])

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

      /** Drop every cached diff and commit page; late responses from the old view are ignored. */
      const clearCaches = useCallback(() => {
        cacheEpoch.current += 1
        inFlight.current.clear()
        setFileDiffs(new Map())
        setCommitDetails(new Map())
      }, [])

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
        setWorkspaceFiles(new Set())
        clearCaches()
      }, [sessionId, clearCaches])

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
        clearCaches()
        setRangeDiff(null)
        setReloadKey((key) => key + 1)
        loadStatus()
        if (tab === 'commits') loadLog()
        if (tab === 'branches') loadBranches()
      }, [clearCaches, loadStatus, loadLog, loadBranches, tab])

      /** Switch the work tree to one branch after an inline confirmation. */
      const checkout = useCallback(async (branch) => {
        enterBusy()
        try {
          await call('checkout', { sessionId, root: target, branch }, signal)
          if (!mounted.current) return
          setPendingBranch(null)
          setError(null)
          setOpenKeys(new Set())
          setWorkspaceFiles(new Set())
          setExpandedCommit(null)
          clearCaches()
          setLog(null)
          setBranchList(null)
          await loadStatus()
          await loadBranches()
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return
          setError(failure)
          setPendingBranch(null)
        } finally {
          if (mounted.current) leaveBusy()
        }
      }, [sessionId, target, signal, clearCaches, loadStatus, loadBranches, enterBusy, leaveBusy])

      /** Flip one file row between collapsed and expanded. */
      const toggleFile = useCallback((key) => {
        setOpenKeys((current) => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      /** Expand or collapse every file of one workspace group. */
      const toggleGroup = useCallback((entries, scope) => {
        setOpenKeys((current) => {
          const keys = entries.map((entry) => `${scope}:${entry.path}`)
          const allOpen = keys.length > 0 && keys.every((key) => current.has(key))
          const next = new Set(current)
          for (const key of keys) {
            if (allOpen) next.delete(key)
            else next.add(key)
          }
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

      /* ---- AI review ---- */

      /** The scope the current view shows, or null when the view names none yet. */
      const scope = tab === 'changes'
        ? { kind: 'workspace' }
        : range !== null
          ? { kind: 'range', base: range.base, head: range.head }
          : tab === 'commits' && expandedCommit !== null
            ? { kind: 'commit', sha: expandedCommit }
            : null
      const scopeKey = scope === null ? '' : scopeKeyOf(scope)
      /* Selection-derived fields (notably expandedCommit) must never leak into
         a workspace or range key, and two Sessions may share one repository. */
      const reviewKey = scope === null ? null : [reviewSessionId ?? '', status?.root ?? target ?? '', scopeKey].join('|')
      const snapshot = reviewKey === null ? null : reviews.get(reviewKey) ?? null
      /* A record to show for this scope: a result, a pending request, or a
         failed request carrying its error. */
      const hasRecord = snapshot !== null && (snapshot.result !== null || snapshot.status === 'pending' || snapshot.status === 'error')
      const reviewResult = snapshot?.result ?? null
      const reviewProblems = reviewResult?.problems ?? []
      const reviewInterpretations = reviewResult?.interpretations ?? []
      /* The summary tab leads until a card selection names its own tab. */
      const activeSection = reviewSection ?? 'overall'

      /* A selected card and an open question belong to their review key. */
      useEffect(() => {
        setSelected(null)
        setReviewSection(null)
        setReveal(null)
        setLinks([])
      }, [reviewKey])

      /** The template and quick prompts once; a Host without subagents hides the buttons. */
      useEffect(() => {
        if (sessionId === undefined) return
        let cancelled = false
        call('reviewSettings', { sessionId }, signal)
          .then((value) => { if (!cancelled) setSettings(value) })
          .catch((failure) => {
            if (cancelled || failure.name === 'AbortError') return
            /* `unknown-method` is a Host that predates the review routes. */
            if (failure.code === 'review-unavailable' || failure.code === 'unknown-method') setAiUnavailable(true)
          })
        return () => { cancelled = true }
      }, [sessionId, signal])

      /** Summaries of all reviews here, for the review home's recent list and the commit-row marks; refreshed whenever a review changes status. */
      /* Refetch only when some review changed status, not on every poll while one runs. */
      const reviewStamp = [...reviews].map(([key, value]) => `${key}:${value.status}`).join('\n')
      useEffect(() => {
        if (aiUnavailable || reviewSessionId === undefined) return
        let cancelled = false
        call('reviewList', { sessionId: reviewSessionId, root: target }, signal)
          .then((value) => {
            if (cancelled || !Array.isArray(value?.reviews)) return
            setReviewIndex(new Map(value.reviews.map((review) => [scopeKeyOf(review.scope), review])))
          })
          .catch((failure) => {
            if (cancelled || failure.name === 'AbortError') return
          })
        return () => { cancelled = true }
      }, [target, reviewSessionId, reviewStamp, aiUnavailable, signal])

      /** Load the current key's snapshot and poll while a request is pending. */
      useEffect(() => {
        if (reviewKey === null || reviewSessionId === undefined) return
        let stopped = false
        let timer = null
        const load = async () => {
          try {
            const value = await call('reviewState', { sessionId: reviewSessionId, root: target, key: reviewKey }, signal)
            if (stopped) return
            setReviews((current) => new Map(current).set(reviewKey, value))
            if (value.status === 'pending') timer = setTimeout(load, 1500)
          } catch (failure) {
            if (stopped || failure.name === 'AbortError' || failure.code === 'review-unavailable') return
          }
        }
        load()
        return () => { stopped = true; if (timer !== null) clearTimeout(timer) }
      }, [reviewKey, reviewSessionId, target, signal, reloadKey])

      /* Closing the panel occurrence aborts its signal; a browser page close
         uses a keepalive request because React cannot enumerate that teardown.
         Switching inner views never aborts the signal and keeps reviews alive. */
      useEffect(() => {
        if (reviewSessionId === undefined) return
        const cancelPending = (keepalive) => {
          for (const [key, item] of reviewsRef.current) {
            if (item?.status !== 'pending') continue
            const payload = { sessionId: reviewSessionId, root: target, key }
            if (keepalive) {
              const url = new URL(`${API}/reviewCancel`, document.baseURI).href
              const body = JSON.stringify(payload)
              if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
                navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
              } else {
                fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {})
              }
            } else {
              call('reviewCancel', payload, undefined).catch(() => {})
            }
          }
        }
        const onAbort = () => cancelPending(false)
        const onPageHide = () => cancelPending(true)
        signal?.addEventListener('abort', onAbort, { once: true })
        window.addEventListener?.('pagehide', onPageHide)
        return () => {
          signal?.removeEventListener('abort', onAbort)
          window.removeEventListener?.('pagehide', onPageHide)
        }
      }, [reviewSessionId, target, signal])

      const selectedCardForView = selected === null ? null : cardOfResult(snapshot?.result, selected)
      /* The selected card's references and which one is active: the only two
         inputs of the review overlay on the diff (see overlayRows). */
      const references = useMemo(() => {
        if (selected === null || selectedCardForView === null) return []
        return anchorsOfCard(selectedCardForView, selected.kind)
      }, [selected, selectedCardForView])
      const active = selected?.anchor ?? -1
      /** Which file row shows a path in the current view, and how to fetch its diff. */
      const fileSpecOf = useCallback((path) => {
        if (range !== null) return { key: `range:${path}`, spec: null }
        if (tab === 'commits' && expandedCommit !== null) {
          return { key: `${expandedCommit}:${path}`, spec: { scope: 'commit', sha: expandedCommit, path } }
        }
        /* A workspace review is HEAD ↔ worktree, not either side of the index.
           Use one combined diff so partially staged anchors keep their lines. */
        return { key: `workspace:${path}`, spec: { scope: 'workspace', path } }
      }, [range, tab, expandedCommit])

      /**
       * Select a card and open every file it cites, so each reference has a
       * row to connect. A clicked `reference` becomes the active one and is
       * scrolled to. A card opened by its head lights nothing and scrolls to
       * the card's first reference — the review prompt makes that the main
       * one, and the review AI lists references in reading order.
       */
      const select = useCallback((target, reference) => {
        const card = cardOfResult(snapshot?.result, target)
        const cardAnchors = card === null ? [] : anchorsOfCard(card, target.kind)
        const index = activeAnchorIndex(cardAnchors, reference)
        const active = reference === null || reference === undefined ? null : index >= 0 ? index : null
        setSelected({ ...target, anchor: active })
        setReviewSection(target.kind === 'problem' ? 'problems' : 'interpretations')
        for (const path of new Set(cardAnchors.map((entry) => entry.path))) {
          const { key, spec } = fileSpecOf(path)
          setOpenKeys((current) => (current.has(key) ? current : new Set(current).add(key)))
          /* A branch comparison already holds every file's diff; the other views fetch per file. */
          if (spec === null) continue
          if (spec.scope === 'workspace') setWorkspaceFiles((current) => (current.has(path) ? current : new Set(current).add(path)))
          requestFile(key, spec)
        }
        const revealed = active === null ? 0 : active
        if (cardAnchors[revealed] === undefined) return
        setReveal({ ...cardAnchors[revealed], nonce: Date.now() })
      }, [fileSpecOf, requestFile, snapshot])

      /** The card head toggles: open the card, or fold it back when it is already open. */
      const toggleCard = useCallback((target) => {
        if (selected !== null && selected.kind === target.kind && selected.id === target.id) {
          setSelected(null)
          return
        }
        select(target, null)
      }, [selected, select])

      /** A reference entry (a problem's anchor chip or a block row) lights its reference; the one already lit unlights it and leaves the card open. */
      const toggleReference = useCallback((target, reference) => {
        const card = cardOfResult(snapshot?.result, target)
        const index = activeAnchorIndex(anchorsOfCard(card, target.kind), reference)
        const lit = selected !== null && selected.kind === target.kind && selected.id === target.id
          && index >= 0 && selected.anchor === index
        if (lit) {
          setSelected({ ...selected, anchor: null })
          return
        }
        select(target, reference)
      }, [selected, select, snapshot])

      /* Scroll the code to the revealed line once every file the card cites has
         rendered: a diff that arrives later above the target would push it out
         of view again right after the scroll. */
      useEffect(() => {
        if (reveal === null || rootEl.current === null) return
        const ready = references.every((reference) => {
          const { key, spec } = fileSpecOf(reference.path)
          return spec === null || fileDiffs.get(key) !== undefined
        })
        if (!ready) return
        const id = `${reveal.path}:${reveal.side}:${reveal.startLine}`
        /* The host page's CSS namespace is not guaranteed to provide escape();
           compare the data attribute directly instead of building a selector. */
        const element = Array.from(rootEl.current.querySelectorAll('[data-anchor]'))
          .find((node) => String(node.getAttribute('data-anchor') ?? '').split(' ').includes(id)) ?? null
        /* Every cited file has rendered, so a missing row is not in this diff
           (a stale result): drop the request instead of firing it later. */
        if (element === null) {
          setReveal(null)
          return
        }
        element.scrollIntoView({ block: 'center' })
        setReveal(null)
      }, [reveal, references, fileDiffs, rangeDiff, fileSpecOf])

      /* Records in reading order: the working tree first, then commits as the
         log lists them, then branch comparisons; each row opens its scope. */
      const records = useMemo(() => {
        const rank = (review) => (review.scope.kind === 'workspace' ? 0 : review.scope.kind === 'commit' ? 1 : 2)
        const logRank = new Map((log?.commits ?? []).map((entry, index) => [entry.sha, index]))
        const position = (review) => logRank.get(review.scope.sha ?? '') ?? Number.MAX_SAFE_INTEGER
        return [...reviewIndex.values()].sort((a, b) => rank(a) - rank(b) || position(a) - position(b))
      }, [reviewIndex, log])

      /** Open a record's scope: its tab, its commit or comparison, so its review shows in the pane. */
      const openReviewRecord = useCallback((review) => {
        const { scope } = review
        setRangeDiff(null)
        if (scope.kind === 'commit') {
          setRange(null)
          setTab('commits')
          setExpandedCommit(scope.sha)
        } else if (scope.kind === 'range') {
          setRange({ base: scope.base, head: scope.head, label: `${scope.base}...${scope.head}` })
          setTab('branches')
        } else {
          setRange(null)
          setTab('changes')
        }
        setHomeOpen(false)
      }, [])

      /* The review panel is one panel for the whole page. Choosing a scope
         with a linked record opens that record directly; switching to a
         scope without one keeps an open panel open and shows the home state
         for the new scope (start box or state line, then the recent records)
         instead of hiding the panel. A panel the reader closed stays closed
         until the toggle opens it again. */
      const linkedRecord = scope === null ? null : reviewIndex.get(scopeKey) ?? null
      const panelVisible = (homeOpen || hasRecord) && !aiUnavailable
      const lastScope = useRef({ key: reviewKey, visible: false })
      useEffect(() => {
        const previous = lastScope.current
        lastScope.current = { key: reviewKey, visible: panelVisible }
        if (previous.key === reviewKey) return
        if (linkedRecord !== null || hasRecord) {
          setHomeOpen(false)
          return
        }
        if (previous.visible) setHomeOpen(true)
      }, [reviewKey, linkedRecord, hasRecord, panelVisible])

      /* One connector per code reference of the selected card: from its code
         row to its own right-hand entry. Off-screen rows and entries keep
         distinct edge ends, so a reference never silently loses its line. */
      useEffect(() => {
        const root = rootEl.current
        if (root === null || typeof requestAnimationFrame !== 'function') return
        const sourceAnchors = references
        const clear = () => {
          if (linkFadeTimer.current !== null || linksRef.current.length === 0) return
          setLinksFading(true)
          linkFadeTimer.current = setTimeout(() => {
            linkFadeTimer.current = null
            setLinksFading(false)
            setLinks([])
          }, 160)
        }
        if (selected === null || sourceAnchors.length === 0) {
          clear()
          return
        }
        let frame = 0
        /* Both card kinds share one rule: the active reference's line is solid
           yellow, every other line is muted gray; unlit, every line is muted. */
        const draw = () => {
          frame = 0
          const gutter = gutterRef.current
          const notes = root.querySelector('.dgr-notes-pane')
          const code = root.querySelector('.dgr-body')
          const entry = notes === null ? null : Array.from(notes.querySelectorAll('[data-card]'))
            .find((node) => node.getAttribute('data-card') === `${selected.kind}:${selected.id}`) ?? null
          if (gutter === null || notes === null || code === null || entry === null) {
            clear()
            return
          }
          const width = Math.round(gutter.clientWidth)
          const height = Math.round(gutter.clientHeight)
          if (width <= 0 || height <= 0) return
          const gutterRect = gutter.getBoundingClientRect()
          const codeRect = code.getBoundingClientRect()
          const notesRect = notes.getBoundingClientRect()
          const notesHead = root.querySelector('.dgr-notes-head')
          const notesView = {
            top: Math.max(notesRect.top, notesHead === null ? notesRect.top : notesHead.getBoundingClientRect().bottom) + 1,
            bottom: notesRect.bottom - 2,
          }
          if (notesView.bottom <= notesView.top) {
            clear()
            return
          }
          const from = connectorEnds(anchorRowRects(code, sourceAnchors), codeRect, gutterRect.top, height)
          const to = connectorEnds(sourceAnchors.map((_, index) => {
            const node = entry.querySelector(`[data-anchor-index="${index}"]`)
            return node === null ? [] : [node.getBoundingClientRect()]
          }), notesView, gutterRect.top, height)
          const next = connectorLinks(from, to, active, width)
          if (linkFadeTimer.current !== null) {
            clearTimeout(linkFadeTimer.current)
            linkFadeTimer.current = null
            setLinksFading(false)
          }
          setLinks((current) => (current.length === next.length
            && current.every((link, index) => link.d === next[index].d && link.active === next[index].active)
            ? current
            : next))
        }
        const schedule = () => { if (frame === 0) frame = requestAnimationFrame(draw) }
        schedule()
        root.addEventListener('scroll', schedule, true)
        window.addEventListener('resize', schedule)
        return () => {
          if (frame !== 0) cancelAnimationFrame(frame)
          root.removeEventListener('scroll', schedule, true)
          window.removeEventListener('resize', schedule)
        }
      }, [references, active, selected, openKeys, fileDiffs, rangeDiff, tab, range, expandedCommit, settingsOpen, visible, homeOpen])

      /** Start a review; a result that already exists is replaced. `note` is the optional focus text. */
      const startReview = useCallback(async (note = '') => {
        if (reviewKey === null || scope === null) return false
        /* The reader asked for the review from this page; keep it in front
           while the subagent appears (see `holdFocus` in `apply`). */
        holdFocus?.(Date.now() + HOLD_FOCUS_MS)
        setSelected(null)
        setReviewSection(null)
        /* The review home, if that is where Review was clicked, folds for the result. */
        setHomeOpen(false)
        setReviews((current) => {
          const previous = current.get(reviewKey) ?? { key: reviewKey, result: null, qa: {}, stale: false, error: null, dropped: [] }
          return new Map(current).set(reviewKey, {
            ...previous,
            status: 'pending',
            pending: { target: 'full', id: null },
            error: null,
          })
        })
        try {
          const value = await call('reviewStart', { sessionId: reviewSessionId, root: target, key: reviewKey, scope, supplement: typeof note === 'string' ? note : '' }, signal)
          if (!mounted.current) return false
          /* The subagent is published now; only the other plugin's debounced switch can still follow. */
          holdFocus?.(Date.now() + HOLD_FOCUS_SETTLED_MS)
          setReviews((current) => new Map(current).set(reviewKey, value))
          if (value.status === 'pending') setReloadKey((key) => key + 1)
          setError(null)
          return true
        } catch (failure) {
          if (!mounted.current || failure.name === 'AbortError') return false
          holdFocus?.(0)
          setReviews((current) => {
            const next = new Map(current)
            if (snapshot === null) next.delete(reviewKey)
            else next.set(reviewKey, snapshot)
            return next
          })
          setError(failure)
          return false
        }
      }, [reviewKey, scope, reviewSessionId, target, signal, snapshot, holdFocus])

      const cancelReview = useCallback(async () => {
        if (reviewKey === null) return
        try {
          const value = await call('reviewCancel', { sessionId: reviewSessionId, root: target, key: reviewKey }, signal)
          if (mounted.current) {
            setReviews((current) => new Map(current).set(reviewKey, value))
            /* Stop the pending poll now; the next reload observes the settled snapshot. */
            setReloadKey((key) => key + 1)
          }
        } catch (failure) {
          if (mounted.current && failure.name !== 'AbortError') setError(failure)
        }
      }, [reviewKey, reviewSessionId, target, signal])

      /**
       * Send one message about a card; the review AI decides whether to
       * answer or to update the card. A picked suggestion travels as context.
       */
      const sendChat = useCallback(async (card, text, suggestionId) => {
        if (reviewKey === null) return false
        if ((suggestionId === null || suggestionId === undefined) && text.trim() === '') return false
        try {
          const value = suggestionId === null || suggestionId === undefined
            ? await call('reviewAsk', {
                sessionId: reviewSessionId, root: target, key: reviewKey,
                target: card.kind, id: card.id, question: text,
              }, signal)
            : await call('reviewFeedback', {
                sessionId: reviewSessionId, root: target, key: reviewKey,
                problemId: card.id, suggestionId, note: text,
              }, signal)
          if (!mounted.current) return false
          setReviews((current) => new Map(current).set(reviewKey, value))
          if (value.status === 'pending') setReloadKey((key) => key + 1)
          setError(null)
          return true
        } catch (failure) {
          if (mounted.current && failure.name !== 'AbortError') setError(failure)
          return false
        }
      }, [reviewKey, reviewSessionId, target, signal])

      const saveSettings = useCallback(async (next) => {
        try {
          const value = await call('reviewSave', {
            sessionId,
            template: typeof next.template === 'string' ? next.template : '',
          }, signal)
          if (!mounted.current) return
          setSettings(value)
          setSettingsSaved(t('review.settings.saved'))
        } catch (failure) {
          if (mounted.current && failure.name !== 'AbortError') setError(failure)
        }
      }, [sessionId, signal, t])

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
        aiUnavailable ? null : h(Button, {
          onClick: () => setSettingsOpen((open) => !open),
          title: t('review.settings'),
          'aria-label': t('review.settings'),
          'data-on': settingsOpen ? '1' : '0',
        }, '⚙'),
        h('button', {
          type: 'button',
          className: 'dgr-icon-btn',
          onClick: refresh,
          disabled: busy === true,
          title: busy === true ? t('loading') : t('refresh'),
          'aria-label': busy === true ? t('loading') : t('refresh'),
          'data-busy': busy === true ? '1' : '0',
        }, h(RefreshIcon)))

      /** The tab strip; leaving a tab drops its page-level view. */
      const tabs = h('div', { className: 'dgr-tabs' },
        h('div', { className: 'dgr-tablist', role: 'tablist', 'aria-label': t('tabs.label') },
          ['changes', 'commits', 'branches'].map((name) => h('button', {
            key: name,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === name ? 'true' : 'false',
            className: 'dgr-tab',
            'data-on': tab === name ? '1' : '0',
            onClick: () => { setTab(name); setRange(null); setRangeDiff(null) },
          }, t(name)))),
        /* Opens the review home; a current scope with a review shows that record directly. */
        aiUnavailable ? null : h('span', { className: 'dgr-grow' }),
        aiUnavailable ? null : h('button', {
          type: 'button',
          className: 'dgr-icon-btn',
          'data-on': homeOpen ? '1' : '0',
          'aria-pressed': homeOpen,
          'aria-label': t('review.records'),
          title: t('review.records'),
          onClick: () => setHomeOpen((open) => !open),
        }, h(RecordsIcon)))

      /* A branch comparison is the only page-level view left. */
      const rangeBar = range === null ? null : h('div', { className: 'dgr-bar' },
        h(Button, { onClick: () => { setRange(null); setRangeDiff(null) } }, `← ${t('back')}`),
        h('span', { className: 'dgr-path', 'data-flex': '1', title: range.label }, range.label),
        h(Button, { onClick: () => setWrap(!wrap) }, wrap ? t('diff.wrap') : t('diff.nowrap')))

      const errorBox = h(ErrorBox, { error, onRetry: refresh, t })
      if (settingsOpen) {
        return h('div', { className: 'dgr-root', ref: rootEl }, header, errorBox,
          h(SettingsView, {
            settings,
            saved: settingsSaved,
            onChange: (next) => { setSettings(next); setSettingsSaved('') },
            onSave: saveSettings,
            onBack: () => setSettingsOpen(false),
            t,
          }))
      }

      const link = { references, active }
      let body
      if (range !== null) {
        body = h('div', { className: 'dgr-body' }, h(RangeView, {
          diff: rangeDiff,
          openKeys,
          toggleFile,
          expandAll: expandRange,
          collapseAll: collapseRange,
          wrap,
          t,
          ...link,
        }))
      } else if (tab === 'changes') {
        body = h('div', { className: 'dgr-body' }, h(ChangesView, {
          status, openKeys, fileDiffs, workspaceFiles, toggleFile, toggleGroup, requestFile, wrap, t, ...link,
        }))
      } else if (tab === 'commits') {
        body = h('div', { className: 'dgr-body' }, h(CommitsView, {
          log,
          expandedCommit,
          details: commitDetails,
          reviewIndex,
          openKeys,
          diffs: fileDiffs,
          onToggle: (sha) => setExpandedCommit((current) => (current === sha ? null : sha)),
          onToggleFile: toggleFile,
          onExpandAll: expandAll,
          onCollapseAll: collapseAll,
          requestFile,
          wrap,
          t,
          ...link,
          onMore: () => loadLog(log === null ? 0 : log.commits.length),
        }))
      } else {
        body = h('div', { className: 'dgr-body' }, h(BranchesView, {
          branches: branchList, pendingBranch, setPendingBranch, checkout, busy, t,
          onCompare: (target) => setRange({ base: target.base, head: target.head, label: `${target.base}...${target.head}` }),
        }))
      }

      /* The right pane shows the review home the toggle opened, or the review
         record linked to the current scope (a pending request, a result, or
         a failed request with its error). */
      const showHome = homeOpen && !aiUnavailable
      const showRecord = hasRecord && !homeOpen && !aiUnavailable
      const showReview = showHome || showRecord
      /* The connector gutter is part of the layout whenever the review panel is
         open, not only when a line can be drawn: keeping the 40px column (empty
         with no selected card, or on the home / state page) means a scope
         switch never shifts the code pane or the review pane. A narrow panel
         stacks the panes and hides the gutter in CSS. */
      const showGutter = showReview
      /* What the home's top shows: the start box when the current view names a
         reviewable scope, else a line naming the state that blocks a review. */
      let homeState = 'ready'
      if (tab === 'changes') {
        if (status === null) homeState = 'loading'
        else if (status.staged.length === 0 && status.unstaged.length === 0 && status.untracked.length === 0) homeState = 'clean'
      } else if (scope === null) {
        homeState = tab === 'commits' ? 'pickCommit' : 'pickRange'
      }
      return h('div', { className: 'dgr-root', ref: rootEl },
        header, picker, errorBox, tabs, rangeBar,
        h('div', { className: 'dgr-panes' },
          h('div', { className: 'dgr-code-pane' }, body),
          showGutter ? h('div', { className: 'dgr-gutter', ref: gutterRef, 'aria-hidden': 'true' },
            h('svg', { className: linksFading ? 'is-fading' : undefined }, links.map((link, index) => h('g', {
              key: index,
              className: [
                'dgr-connector-group',
                link.edge === null || link.edge === undefined ? '' : 'is-offscreen',
                link.active === true ? 'is-active' : '',
              ].filter(Boolean).join(' '),
              'data-edge': link.edge ?? undefined,
              'data-active': link.active === true ? 'true' : undefined,
            },
              link.edge === 'above' || link.edge === 'below'
                ? h('title', null, t(link.edge === 'above' ? 'review.anchorAbove' : 'review.anchorBelow'))
                : null,
              h('path', { className: 'dgr-connector', d: link.d }),
              h('circle', { className: 'dgr-connector-dot', cx: link.x1, cy: link.y1, r: 2.3 }),
              h('circle', { className: 'dgr-connector-dot', cx: link.x2, cy: link.y2, r: 2.3 }))))) : null,
          showReview ? h('div', { className: 'dgr-notes-pane' },
            h('div', { className: 'dgr-notes-head' },
              showRecord ? h('button', {
                type: 'button',
                className: 'dgr-notes-back',
                title: t('review.backHome'),
                'aria-label': t('review.backHome'),
                onClick: () => setHomeOpen(true),
              }, `← ${t('back')}`) : null,
              /* The record view keeps only the back control here; the home
                 view still names itself 审核. */
              showRecord ? null : h('span', null, t('review.home'))),
            showHome
              ? h(ReviewHome, {
                state: homeState,
                onStart: startReview,
                records,
                log,
                current: reviewKey,
                onOpen: openReviewRecord,
                t,
              })
              : snapshot !== null ? h(ReviewPane, {
                snapshot,
                selected,
                section: activeSection,
                onSection: setReviewSection,
                onSend: sendChat,
                onToggle: toggleCard,
                onRef: toggleReference,
                onCancel: cancelReview,
                onStart: startReview,
                t,
              }) : null) : null))
    }

    /** Working-tree view: staged, unstaged, and untracked files, plus the files a review revealed, each expanding in place. */
    function ChangesView({ status, openKeys, fileDiffs, workspaceFiles, toggleFile, toggleGroup, requestFile, wrap, t, references, active }) {
      if (status === null) return h('div', { className: 'dgr-note' }, t('loading'))
      const cachedFile = (key) => {
        const cached = fileDiffs.get(key)
        return { file: cached === undefined || cached.error !== undefined ? undefined : cached.files[0], message: cached?.error?.message }
      }
      const row = (entry, scope) => {
        const key = `${scope}:${entry.path}`
        return h(FileSection, {
          key,
          entry,
          open: openKeys.has(key),
          onToggle: () => toggleFile(key),
          onNeed: () => requestFile(key, { scope, path: entry.path }),
          ...cachedFile(key),
          wrap,
          t,
          references,
          active,
        })
      }
      const sections = []
      if (workspaceFiles.size > 0) {
        /* A review in the working tree cites HEAD ↔ worktree, so its files need
           the combined diff rather than either side of the index. */
        sections.push(h('div', { className: 'dgr-sec', key: 'workspace:review' },
          h('div', { className: 'dgr-sec-head' }, t('workspace.diff')),
          [...workspaceFiles].map((path) => row(
            status.staged.find((entry) => entry.path === path)
              ?? status.unstaged.find((entry) => entry.path === path)
              ?? { path, status: 'A' },
            'workspace',
          ))))
      }
      const group = (title, entries, scope) => {
        if (entries.length === 0) return null
        const allOpen = entries.every((entry) => openKeys.has(`${scope}:${entry.path}`))
        return h('div', { className: 'dgr-sec', key: `${scope}:${title}` },
          h('div', { className: 'dgr-sec-head' },
            h('span', null, `${title} (${entries.length})`),
            h('span', { className: 'dgr-grow' }),
            h(ExpandAllToggle, { allOpen, onClick: () => toggleGroup(entries, scope), t })),
          entries.map((entry) => row(entry.status === undefined ? { ...entry, status: '?' } : entry, scope)))
      }
      sections.push(group(t('staged'), status.staged, 'staged'))
      sections.push(group(t('unstaged'), status.unstaged, 'unstaged'))
      sections.push(group(t('untracked'), status.untracked.map((entry) => ({ path: entry.path, status: '?' })), 'unstaged'))
      const empty = status.staged.length === 0 && status.unstaged.length === 0 && status.untracked.length === 0
      if (empty && workspaceFiles.size === 0) sections.push(h('div', { className: 'dgr-note', key: 'empty' }, t('empty')))
      return h('div', null, sections)
    }

    /** Commit list: each row expands its message and file list, each file its diff. */
    function CommitsView({ log, expandedCommit, details, openKeys, diffs, reviewIndex, onToggle, onToggleFile, onExpandAll, onCollapseAll, requestFile, wrap, t, onMore, references, active }) {
      if (log === null) return h('div', { className: 'dgr-note' }, t('loading'))
      if (log.commits.length === 0) return h('div', { className: 'dgr-note' }, t('empty.commits'))
      return h('div', null,
        log.commits.map((entry) => h(CommitBlock, {
          key: entry.sha,
          entry,
          review: reviewIndex.get(`commit:${entry.sha}`),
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
          references,
          active,
        })),
        log.hasMore === true
          ? h('div', { className: 'dgr-sec', key: 'more' },
            h('div', { style: { padding: '6px 8px' } }, h(Button, { onClick: onMore }, t('more'))))
          : null)
    }

    /** Branch view: local branches with their unpushed commits, then remote ones. */
    function BranchesView({ branches, pendingBranch, setPendingBranch, checkout, busy, t, onCompare }) {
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
        const range = comparison(entry, isLocal)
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
              onClick: () => onCompare(range),
              title: `${t('branch.compareHint')} ${range.base}...${range.head}`,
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
      /**
       * Keep this page the active right-Sidebar tab until `until`. The body
       * cannot do this itself: it unmounts the moment another tab takes over.
       * Polling `active()` is the only signal that covers a reveal of an
       * already-open tab as well as a newly opened one.
       */
      let guard = null
      let timer = null
      let holdFocus = null
      ctx.inject(['sidebarRight'], (scoped) => {
        const right = scoped.sidebarRight
        if (right === undefined) return
        holdFocus = (sessionId, until) => {
          guard = { sessionId, until }
          if (timer !== null) return
          timer = setInterval(() => {
            if (guard === null || Date.now() > guard.until) {
              guard = null
              clearInterval(timer)
              timer = null
              return
            }
            const active = right.active()
            if (active === undefined || active.kind === KIND) return
            const own = right.tabsIn(guard.sessionId).find((tab) => tab.kind === KIND)
            if (own !== undefined) right.focus(own.id)
          }, 100)
        }
        scoped.effect(() => () => {
          if (timer !== null) clearInterval(timer)
          timer = null
          guard = null
        }, 'dsh-review: review focus guard')
      })
      /* The tab type waits for the registry service, which the native seat
         provides after declaring the slot — registering from the slot callback
         would read the service as missing. */
      ctx.inject(['sidebarRightTabs'], (injected) => {
        injected.effect(() => injected.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          multiple: false,
          /* Keep the body mounted while another tab is in front: a sidebar
             plugin may switch away when a review subagent appears and the
             focus guard brings this tab back — the chosen scope tab (工作区 /
             提交 / 分支), its expanded commit or comparison and the open
             review home must survive that round trip. */
          keepMounted: true,
          priority: 'extension',
          title: () => t('title'),
          guide: [{
            id: 'panel',
            order: 40,
            title: () => t('title'),
            description: () => t('title'),
            ...(ReviewTabIcon === null ? {} : { icon: ReviewTabIcon }),
          }],
        }), 'dsh-review: tab type')
      })
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
        inject: (sessionId) => ({ sessionId, holdFocus: (until) => holdFocus?.(sessionId, until) }),
      }, GitPanel)), 'dsh-review: tab body')
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: TAB_ID,
        locale: NS,
      }, ReviewTabTitle)), 'dsh-review: tab title')
    }

    /* `__test` exposes the connector geometry to the no-browser client test suite. */
    return { apply, inject, __test: { connectorEnds, connectorLinks, overlayRows, activeAnchorIndex, reviewSessionOf } }
  },
})
