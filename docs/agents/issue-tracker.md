# Issue tracker: GitHub

本仓的 issue 和 spec 存在 GitHub Issues 里，用 `gh` CLI 操作。本机 `gh` 2.106.1 支持 sub-issue 与 issue dependencies。

- 目标仓：fork `HorizonCloudy/cortico-world-humanlike-alont1`。本目录已执行 `gh repo set-default`；如果 `gh repo view --json nameWithOwner` 又解析到上游父仓 `alont123/...`，先重设再操作。
- 只往自己的仓里建 issue，不往上游或 `mattpocock/skills` 建。

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`。多行正文用 `--body-file -` 从标准输入读。
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`，或用 `gh issue edit <parent> --add-sub-issue <child>` 补挂。
- **Blocking**: GitHub 的原生 issue dependencies 是规范且 UI 可见的表示。用 `gh issue create --blocked-by <n>,<n> ...` 或 `gh issue edit <child> --add-blocked-by <blocker>`。所有 blocker 关闭后票才算解除阻塞。
- **Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（只算未关闭的 blocker；0 表示可以开工）。`gh issue view <n> --json blockedBy` 会连已关闭的一起列，要过滤：`--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`。
- **Comment on an issue**: `gh issue comment <number> --body "..."`.
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`.
- **Close**: 先用 `gh issue comment <number> --body "..."` 写说明，再 `gh issue close <number>`。已关闭的 issue 上 `gh issue close --comment` 会丢掉评论且仍然退出 0。

## Pull requests as a triage surface

**PRs as a request surface: no.** 本仓不把外部 PR 当需求入口；`/triage` 读这个标志。

## PR 就绪核验与合并

- **先确认默认仓**：新 worktree / 克隆里先看 `gh repo view --json nameWithOwner`；解析到上游 `alont123/...` 时先执行 `gh repo set-default HorizonCloudy/cortico-world-humanlike-alont1`，否则 `pnpm pr:ready --pr <号>` 会报 `Could not resolve to a PullRequest`。
- **就绪核验**：`pnpm pr:ready --pr <号>` 检查 CI 全过、CodeRabbit 通过（`NEUTRAL` / `SKIPPED` 计入通过）、未解决 review thread 为 0。
- **解决旧线程**：推送修复后 CodeRabbit 旧线程不会自动标记 resolved。先核实修复已在新头里，再取线程 id 并 resolve：
  `gh api graphql -f query='query { repository(owner:"HorizonCloudy", name:"cortico-world-humanlike-alont1") { pullRequest(number:<号>) { reviewThreads(first:50) { pageInfo { hasNextPage endCursor } nodes { id isResolved path line } } } } }'`
  超过 50 条时按返回的 `pageInfo.endCursor` 追加 `after: "<cursor>"` 逐页查（`pnpm pr:ready` 同样翻页）；拿到未解决线程 id 后：
  `gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "<id>"}) { thread { isResolved } } }'`
- **合并**：只在用户明确授权后执行 `pnpm pr:ready --pr <号> --merge --yes`；脚本会复评、复核 head oid 并以 `--match-head-commit` 交给 GitHub。
- **票冻结约定**：票待裁决或暂不可认领时，先 `gh issue edit <号> --remove-label ready-for-agent`，并在正文首行加状态行（如 `**状态：待裁决（原因），暂不认领。**`）；解冻时删除状态行并 `gh issue edit <号> --add-label ready-for-agent`；协调者在进度广播里点明。

## When a skill says "publish to the issue tracker"

创建一条 GitHub issue。

## When a skill says "fetch the relevant ticket"

按上面的 **Read an issue** 读取。

## Wayfinding operations

供 `/wayfinder` 使用。**map** 是一条 issue，**child** issue 是票。

- **Map**：一条带 `wayfinder:map` 标签的 issue，正文放 Notes / Decisions-so-far / Fog。`gh issue create --label wayfinder:map`。
- **Child ticket**：作为 map 的 GitHub sub-issue 关联（见上）。标签：`wayfinder:<type>`（`research`/`prototype`/`grilling`/`task`）。认领后 assign 给执行者。
- **Blocking**：见 Conventions。
- **Frontier query**：按 map 顺序列出 map 下未关闭、无 assignee、无未关闭 blocker 的 sub-issue，第一个就是下一票：`gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`。
- **Claim**：`gh issue edit <n> --add-assignee @me`，这是本会话的第一次写。
- **Resolve**：`gh issue comment <n> --body "<answer>"`，再 `gh issue close <n>`，最后把上下文指针（gist + 链接）加到 map 的 `## Decisions so far` 下。

### Research 票验收项

审查 `wayfinder:research` 票时逐条核对，任一项不满足即不通过：

1. **接口锚点**：每条能力面结论写明查的是哪个接口或类型，并给出文件路径与行号。
2. **同层清查**：列出同层其它接口的名字，逐个标「已查」或「未查」。漏掉同层接口（例如只查 WorldHost，漏掉 Persona 的 CoreApi）即不通过。
3. **作用域写明**：把结论的作用域写在句子里，如「WorldHost 没有」而不是「平台没有」。
4. **版本证据**：版本归属以部署实例的字节为准，部署字节优先。子模块指针只作旁证，且须取自部署实例本身，不能单独定版本。写明结论用的是哪一种证据。
