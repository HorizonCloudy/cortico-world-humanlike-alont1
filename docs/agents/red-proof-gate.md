# pnpm gate --red-proof

`pnpm gate --red-proof <源文件> <测试文件>` 检查撤下源文件的未提交改动后测试是否报告失败。
脚本先把 HEAD 中存在的路径恢复到 HEAD。脚本把其余路径从工作区与索引删除。
然后脚本运行测试，要求测试运行器报告至少一条失败，最后恢复原状态。
它不先在带改动的状态下运行测试，所以不证明测试在改动下通过。
脚本只看测试运行器的失败汇总，不看失败原因。与源文件无关的断言失败同样返回 0。
退出码 0 不证明测试依赖源文件的改动。使用者要先确认两件事。带改动时测试通过。撤下改动后的失败来自与源文件相关的断言。
它也不能用来做变异验证：未提交的缺陷会先被撤下，测试在 HEAD 上通过，脚本返回 1。要验证变异，直接运行测试文件。

## 用途与退出码

- 0：测试运行器的输出含 `tests` 与 `fail` 汇总行，两个数都大于 0，且恢复成功。
- 1：证明无效。测试仍通过、测试超时，或输出没有测试运行器失败汇总。恢复成功后返回 1。
- 2：参数错误、前置检查、读取索引、快照、探针、保存点、重置或恢复失败。恢复失败优先于 1。
- 信号：SIGINT 恢复成功退出 130，SIGTERM 恢复成功退出 143，恢复失败退出 2。只有这两种信号有处理器。

退出码 0、主要返回 2 的路径与 `process.emit` 注入的信号恢复有常驻用例（常驻自动化覆盖）。
退出码 1 的三条路径与真实操作系统信号没有常驻用例。
测试步骤失败时，脚本只打印该子进程输出的最后 40 行。CI 日志可能看不到失败用例名。

## 保存与恢复

脚本用 `git write-tree` 与 `git commit-tree` 自建保存点，并挂到私有引用 `refs/gate-red-proof/gate-red-proof-<UUID>`。
脚本不调用 `git stash push`、`pop`、`drop` 或 `list`，也不移动 `refs/stash`。用户 stash 栈保持原样（常驻自动化覆盖）。
保存点包含 HEAD、索引树，以及源路径未跟踪时追加的第三父提交。
恢复用 `git stash apply -q <提交号>` 按提交号应用，不按栈位置。
应用成功后，脚本重建符号链接。无论 `git stash apply` 是否报错，脚本都尝试恢复原暂存条目。
信号中断时，脚本先结束测试子进程，再补完未完成的重置并恢复（常驻自动化覆盖，重置窗口只注入 SIGINT）。
恢复步骤失败时脚本保留私有引用，并打印 `git stash apply <提交号>`。
手工恢复先解决工作区，再用 `git ls-files --stage` 核对暂存条目。
需要时用 `git restore --staged --source=<提交号>^2 -- <源文件>` 恢复暂存条目。保存点的第二父提交保存原索引树。
不要改用 `git stash apply --index`。之前的自动恢复可能已经完成一部分。
确认工作区与暂存条目都恢复后，再用 `git update-ref -d <引用>` 删除私有引用。
恢复成功后脚本删除私有引用。手工恢复成功后，用 `git update-ref -d <引用>` 删除残留引用。

## 动手前就拒收的情形

下列情形在重置前返回 2。工作区、暂存区与用户 stash 栈不变。

- 参数错误，或源路径在仓库外。仓内 `..cache` 这类目录允许。
- 源文件没有未提交改动。路径按 `:(literal)` 传给 git，兄弟文件的改动不算。
- 读取索引失败：`git ls-files --stage` 报错、条目无法解析、索引路径与目标不完全一致，或索引有多个阶段、阶段不是 0。
- 无法安全快照：`lstat` 或 `readlink` 失败、无法读取链接类型、链接类型不受支持、源是 Windows junction，或源不是普通文件或符号链接（如目录）。
- 符号链接探针预检失败：源是符号链接时，脚本在仓库根创建探针 `.gate-red-proof-probe-<UUID>`。创建失败时返回 2，仓库不变。Windows 提示开启开发者模式或以管理员运行终端，其他平台提示检查仓库目录写权限。
- 保存点创建失败。脚本会删除已创建的私有引用。

探针删除的兜底也失败时，脚本返回 2，但仓库根会留下探针。`unlinkSync` 失败后脚本用 `rmSync` 兜底，仍有残留才报错。脚本打印残留路径，需要手动删除。
测试文件不存在时脚本抛出异常，不返回 2，也不改仓库。

## 平台、版本与测试跳过

- CI 在 ubuntu-latest 上使用 Node 22 与 Node 24 运行 `pnpm gate --all`（常驻自动化覆盖）。
- Windows 加 Node 22 在本机验证过（仅人工验证）。
- macOS 与 Windows 加 Node 24 没有运行记录（未运行）。
- 测试文件共 51 条用例。跳过条件如下：
  - 创建符号链接的探针报 EPERM、EACCES、UNKNOWN 或 ENOSYS 时，`canCreateSymlink` 跳过 24 条用例。
  - `canCreateJunction` 在非 Windows 或 `mklink /J` 失败时，跳过 4 条 junction 用例。
  - Windows 文件名不允许制表符，emoji 加制表符用例在 Windows 跳过 1 条。

跳过的用例没有运行，不能当成通过。在不能创建符号链接的机器上，权限预检与探针清理用例本身会跳过。
可创建链接的机器通过 preload 注入 EPERM 覆盖这些失败路径。CI 的 Ubuntu 作业跳过 junction 用例，所以 junction 拒收没有 CI 覆盖。

## 已知未覆盖的场景

以下场景没有常驻用例。

- 真实操作系统信号与真实控制台 Ctrl-C。用例用 `process.emit` 注入。SIGHUP、SIGQUIT 等没有处理器。
- 信号在保存点创建后、处理器注册前到达的窗口。进程按默认行为结束，可能留下私有引用或探针。
- 另一个工作树里的 stash 操作与真实定时并发。用例只在同一仓库内注入 push 与 drop。
- 二进制冲突与合并冲突的恢复。恢复冲突用例只覆盖文本文件冲突。
- 子模块路径。
- 目录型探针的清理失败。失败注入只覆盖文件型探针。
- 退出码 1 的三条路径：测试仍通过、超时、运行器无失败汇总。

## 回归断言

断言全在 `test/gate-red-proof.test.ts`，随 `pnpm test` 运行。

用例 `gate 源码的所有动态路径都通过 gitPath helper` 直接读 `scripts/gate.mjs` 源码。它要求 `:(literal)` 只在 `gitPath` 定义里出现一次。它要求 10 处含 `srcRel` 的单行 git 调用都经过 `gitPath`。它要求 4 处 raw 调用都用于 `update-index`，其余 6 处不带 raw。这些断言防止 git 把方括号、空格或特殊字符路径当成 pathspec。
该断言用单行正则匹配。多行调用或换变量名可以绕过。新增 `gitPath` 调用时要同步改硬编码的 10 与 4。

新用例用 `proofRepo` 或 `installGate` 创建临时仓库，用 `runGate` 运行 gate 子进程。断言退出码、stdout 关键行、`git status` 输出、`git ls-files --stage` 输出、`git stash list` 为空，以及 `refs/gate-red-proof` 为空。可复用 `assertHalfStagedRestored` 与 `assertUntrackedBoth`。
平台相关用例先调用 `canCreateSymlink` 或 `canCreateJunction`。模拟失败时，用例用 `NODE_OPTIONS` 的 preload 包装 fs 或 child_process，并用标记文件确认注入执行。
