# AI 审核指南

> 本文档整理代码审核的关注点、过程规范和参考来源，是维护提示词模板 [review-prompt.md](review-prompt.md) 的审核依据。它本身不直接发送给 AI；运行时发送的是 [review-prompt.md](review-prompt.md)。模板维护见 [review-prompt-maintenance.md](review-prompt-maintenance.md)。
>
> 版本：1.0  
> 更新日期：2026-12-25

## 审核关注点与来源

| 关注点 | 审核时问的问题 |
|---|---|
| 设计 | 改在正确的位置吗？和现有架构配合吗？有没有过度设计？ |
| 正确性 | 实现目的了吗？边界、异常、并发、回归有没有问题？ |
| 复杂度与可读性 | 能否快速理解？是否做了当前不需要的抽象？ |
| 测试 | 测试是否有效？边界条件覆盖了吗？改动是否和测试一起提交？ |
| 安全 | 输入校验、认证、权限、注入、信任边界有没有变化？ |
| 隐私与数据 | 是否只收集和使用必要的数据？日志、错误信息、缓存、遥测或外部请求会不会泄露个人信息、凭据或密钥？数据的保留、删除、访问控制、加密和对外传输是否明确？ |
| 依赖与供应链 | 新依赖是否必要、来源可信且维护正常？版本和锁文件是否固定、与清单一致？许可证、已知漏洞、安装脚本和供应链风险是否核查？ |
| 文档与变更说明 | 行为、接口、配置、迁移或使用方式变化时，README / API / 用户文档是否同步更新？变更说明和必要注释是否说清 what、why、影响范围、验证方式，以及破坏性变更和升级步骤？ |
| 性能、兼容性、可靠性 | 大数据量、旧数据、升级、回滚、缓存、观测性怎么办？ |
| 一致性、风格 | 是否符合项目规范和现有代码？ |

Google 把设计放在代码审查的第一位，其次是功能、复杂度、测试、命名、注释、风格、一致性和文档；还要求看上下文，而不是只看 diff 的几行。[What to look for in a code review](https://google.github.io/eng-practices/review/reviewer/looking-for.html)

GitLab 强调先理解改动为什么必要，再检查方案是否能简化、是否有替代实现、是否真的在本地验证过；并建议把建议明确标成 blocking / non-blocking。[GitLab Code Review Guidelines](https://docs.gitlab.com/development/code_review/)

安全方面，OWASP 建议重点看数据流和信任边界：用户输入从哪里来，经过哪些处理，最后到了哪些查询、文件操作、输出渲染或外部 API；同时检查认证、授权、注入、反序列化和加密实现。[OWASP Secure Code Review Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secure_Code_Review_Cheat_Sheet.html)

隐私与数据方面，重点看个人数据从收集、使用、存储、共享到删除的完整生命周期，遵循目的限定和数据最小化；检查日志、错误信息、缓存、遥测和第三方请求是否泄露个人信息、凭据或密钥，以及是否具备明确的保留期限、删除能力、访问控制、加密和安全传输。OWASP 将过度收集、删除不足、运营方数据泄露、用户无法访问或修改数据、会话过期等列为常见隐私风险。[OWASP Top 10 Privacy Risks](https://owasp.org/projects/top-10-privacy-risks)

依赖与供应链方面，新增、升级或删除依赖时，要确认是否确有必要、来源和维护状态是否可信、版本和锁文件是否与清单一致、是否存在已知漏洞、许可证兼容性和传递依赖风险；对来源不明、长期未维护、包含安装脚本或体积异常的包保持警惕，必要时要求提供 SBOM 或可追溯的构建来源。GitLab 特别提醒仔细审查新增依赖和 lockfile，因为它们可能引入恶意包；[GitLab Code Review Guidelines](https://docs.gitlab.com/development/code_review/) · [OWASP Software Component Verification Standard](https://owasp.org/projects/software-component-verification-standard/)

文档与变更说明方面，凡是改变构建、测试、交互、配置、发布方式或公共 API 的改动，都要检查关联文档和示例是否同步更新；删除或弃用功能时，相关文档也应清理。代码注释主要解释“为什么”和约束，而不是复述“做了什么”。变更说明应让未参与改动的人看懂问题背景、改了什么、为什么这样改、影响范围、验证方式以及迁移或回滚步骤，破坏性变更要明确标注。[What to look for in a code review](https://google.github.io/eng-practices/review/reviewer/looking-for.html) · [GitLab Code Review Guidelines](https://docs.gitlab.com/development/code_review/)

## 审核过程规范

- **先读懂，再判断。** 先把每个功能点在做什么、为什么这么写讲清楚，再给出审核发现；解读不夹带评价，判断不编造作者意图。看不出原因时直接说明，记入待确认。
- **发现分三类，并且要可追溯。** 需要处理、建议、待确认；每条写清问题、影响和依据，有可行方案时给出建议。没有发现就空着，不凑数。
- **先理解 why，再看 what 和 how。** 否则很容易陷入无关紧要的细节。
- **小步提交。** Google 说约 100 行通常合适、1000 行通常过大；GitLab 的目标约 200 行。不是硬标准，核心是“一个自包含的改动”。[Google Small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html)
- **不追求完美。** Google 的标准是：只要这次改动确实提升了代码健康度，就应该倾向通过，而不是等到每一处都完美。[The Standard of Code Review](https://google.github.io/eng-practices/review/reviewer/standard.html)
- **评论要说明原因，并给出下一步。** Google 建议明确区分 Nit、Optional、FYI；Conventional Comments 则用 issue、suggestion、nitpick、praise 等标签表达意图。插件输出时把这些标签归并为「需要处理 / 建议 / 待确认」，不输出最终审批。[How to write code review comments](https://google.github.io/eng-practices/review/reviewer/comments.html) · [Conventional Comments](https://conventionalcomments.org/)
- **说代码，不说人。** 不武断地要求“必须这样”，而是说明约束、取舍和可选方案。
- **做得好的地方也要说。** 可以在整体解读里简要肯定，不要只输出问题。
- **看上下文。** 除了 diff 的几行，还要看整个文件、调用方、测试和系统影响。
- **AI 不做最终审批。** GitHub 的评论、批准和请求修改是明确的人工决策；插件只做“带证据的阅读地图”，不替人下 LGTM / Request changes 结论。[GitHub PR reviews](https://docs.github.com/en/pull-requests/reference/pull-request-reviews)

## 参考来源

- [What to look for in a code review](https://google.github.io/eng-practices/review/reviewer/looking-for.html)
- [The Standard of Code Review](https://google.github.io/eng-practices/review/reviewer/standard.html)
- [How to write code review comments](https://google.github.io/eng-practices/review/reviewer/comments.html)
- [Small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html)
- [GitLab Code Review Guidelines](https://docs.gitlab.com/development/code_review/)
- [OWASP Secure Code Review Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secure_Code_Review_Cheat_Sheet.html)
- [OWASP Top 10 Privacy Risks](https://owasp.org/projects/top-10-privacy-risks)
- [OWASP Software Component Verification Standard](https://owasp.org/projects/software-component-verification-standard/)
- [Conventional Comments](https://conventionalcomments.org/)
- [GitHub Pull request reviews](https://docs.github.com/en/pull-requests/reference/pull-request-reviews)
