# Issue tracker: GitHub

本仓的 issue 和 spec 存在 GitHub Issues 里，用 `gh` CLI 操作。

- 目标仓：fork `HorizonCloudy/cortico-world-humanlike-alont1`。本目录已执行 `gh repo set-default`；如果 `gh repo view --json nameWithOwner` 又解析到上游父仓 `alont123/...`，先重设再操作。
- 只往自己的仓里建 issue，不往上游或 `mattpocock/skills` 建。

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub 的原生 issue dependencies，是规范且 UI 可见的表示。`gh issue create --blocked-by <n>,<n> ...` 或 `gh issue edit <child> --add-blocked-by <blocker>`（`gh` 2.94+）。旧版 `gh`：`gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，其中 `<blocker-db-id>` 是 blocker 的数字数据库 id（`gh api repos/<owner>/<repo>/issues/<n> --jq .id`，不是 `#number`，也不是 `node_id`）。依赖功能不可用时，退回到在子 issue 正文顶部写 `Blocked by: #<n>, #<n>`。所有 blocker 关闭后票才算解除阻塞。
- **Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（只算未关闭的 blocker；0 表示可以开工）。`gh issue view <n> --json blockedBy` 会连已关闭的一起列，要过滤：`--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`。
- **Comment on an issue**: `gh issue comment <number> --body "..."`.
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`.
- **Close**: 先用 `gh issue comment <number> --body "..."` 写说明，再 `gh issue close <number>`。已关闭的 issue 上 `gh issue close --comment` 会丢掉评论且仍然退出 0。

## Pull requests as a triage surface

**PRs as a request surface: no.** 本仓不把外部 PR 当需求入口；`/triage` 读这个标志。

## When a skill says "publish to the issue tracker"

创建一条 GitHub issue。

## When a skill says "fetch the relevant ticket"

按上面的 **Read an issue** 读取。

## Wayfinding operations

供 `/wayfinder` 使用。**map** 是一条 issue，**child** issue 是票。

- **Map**：一条带 `wayfinder:map` 标签的 issue，正文放 Notes / Decisions-so-far / Fog。`gh issue create --label wayfinder:map`。
- **Child ticket**：作为 map 的 GitHub sub-issue 关联（见上）。sub-issue 不可用时，把 child 加进 map 正文的 task list，并在 child 顶部写 `Part of #<map>`。标签：`wayfinder:<type>`（`research`/`prototype`/`grilling`/`task`）。认领后 assign 给执行者。
- **Blocking**：见 Conventions。
- **Frontier query**：按 map 顺序列出 map 下未关闭、无 assignee、无未关闭 blocker 的 sub-issue，第一个就是下一票：`gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`。没有 sub-issue 时改读 map 的 task list，并跳过有 assignee 或 `Blocked by` 行里有未关闭 issue 的。
- **Claim**：`gh issue edit <n> --add-assignee @me`，这是本会话的第一次写。
- **Resolve**：`gh issue comment <n> --body "<answer>"`，再 `gh issue close <n>`，最后把上下文指针（gist + 链接）加到 map 的 `## Decisions so far` 下。
