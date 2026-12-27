# 在隔离的 Coopanion 验收人味重制和人味工坊

对应 [#42](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/42) 和 [#49](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/49)。这项验收需要桌面程序，按需手动运行。`pnpm gate` 不会启动它。

## 从仓库根目录复跑

准备 Linux x64、Bash、GNU tar、coreutils、允许用户和网络命名空间的 Bubblewrap、Xvfb、Node 24（含 npm）和已安装的工作区依赖。使用 [Coopanion 0.2.30 的 Linux x64 桌面版](https://github.com/Pal-AI-Lab/Coopanion/releases/tag/v0.2.30)，`HOST` 指向含 `coopanion` 和 `resources` 的程序目录。若 Xvfb 不在 PATH 中，设 `XVFB_BIN` 为该可执行文件的路径。

```bash
set -eu
HOST=/opt/Coopanion
out=$(mktemp -d)
echo "$out"
for part in remake workshop; do
  (cd "packages/cortico-world-humanlike-$part" && npm pack --silent --pack-destination "$out")
done
bash scripts/coopanion-smoke/run.sh "$HOST" \
  "$out"/cortico-world-humanlike-remake-*.tgz \
  "$out"/cortico-world-humanlike-workshop-*.tgz "$out/result"
```

已有两个可信的候选 tgz 时，可直接执行最后一条命令，依次传入程序目录、壳、工坊、**尚不存在**的结果目录。脚本先用 `node scripts/deployment-facts.mjs "$HOST"` 核对桌面版，把结果、Node 版本和两个输入文件的 SHA-256 写进 `inputs.txt`。`status.txt` 是各阶段退出码，`*.log` 是完整验收输出，`*.tail20.txt` 是各阶段末 20 行，不足时保留全部。提交证据时附实际命令、版本、散列、退出码与末 20 行。失败时先核查日志里是否有本机信息。

## 验收内容

1. `default` 用一个临时档案检查、安装并启用两个 World。在控制台发消息，核对 `workshop_schema` 和 `humanlike_list`。通过面板确认 B 级写入，在再次调用时写入一条作息，重复投递不再写。确认 A 级后读回。重启后拒绝新的 B 级请求，存档应保持原样。
2. `scopes` 换一个空档案，额外装入只产生合成消息的测试 World。记忆、学习、共同经历、社交、情绪和语料先由本人写入并读回，再分别切到本人工作场景、另一人私聊、本人群聊和另一人另一群。每个场景都试新旧两个操作号，共 48 次。原操作号须拒绝。新操作号可以拒绝或按当前范围重新查询，均不得返回原标记。
3. 每个模块再改参数查询 4 次，共 24 次。这样可以查到模块实际读取的结果，避免旧回执被拦就算验过。共同经历按声明在两种群聊里不挂载。其余 22 次必须有各自的新成功回执。
4. 口风没有读写工具。给本人私聊加入两条合成的已发回复，分开查通用说明和按档案生成的提示，覆盖开关、换人、工作、群聊、静默和重启，共 13 次。
5. 每个阶段都要停用、卸载、重启，确认扩展、World 和面板消失，测试存档仍在。阶段退出时临时档案随命名空间销毁。

脚本只读挂载程序与输入，清空继承环境，使用独立的文件系统视图、回环网络与虚拟显示。宿主用自带包提供本地安装源。模型服务只根据来信编号选择工具，结果必须由真实桌面宿主执行并送回。授权通过面板 RPC，未连接真实 QQ、外部模型或个人档案。请勿将测试 World 单独安装到日常实例。

## 怎样看待会话历史

同一 `main` 会话里，工具调用前与回送结果时各取一次模型请求。分别检查系统提示、工具说明、上次模型回答之后的新输入和本次回执，单独统计此前的对话历史。若显示「历史含标记 8/8」，表示 8 次调用都能在送给模型的历史里找到原标记。即使当轮附注与回执都不含标记，模型仍可能提及它。

改参数前，在临时档案中用桌面的「开始新对话」清空当前对话。每个新查询前重启宿主，核对旧标记已经离开模型输入。事件库、存档和角色 `main` 都保留。这个实验没有切换到另一个真实角色。

跨会话的数据规则与模型请求的检查逻辑另有自动化测试。以下命令都不需要桌面版。

```bash
pnpm exec tsx --test test/coopanion-smoke.test.ts
(cd packages/cortico-world-humanlike-remake && pnpm exec tsx --test test/scope.test.ts test/scope-modules.test.ts test/export-scope.test.ts)
```

## 失败归因

| 现象 | 先查什么 |
| --- | --- |
| 找不到 Xvfb、Node、桌面动态库或打包程序 | 依赖缺失。先检查可执行文件和工作区依赖 |
| Bubblewrap 无权创建命名空间 | 平台限制。使用支持隔离的 Linux 环境，不要撤掉隔离直接运行 |
| 版本、路径、结果目录不匹配 | 环境配置。检查 `inputs.txt` 和终端提示，换一个新目录 |
| 同环境下旧包出现「回执带出旧资料」，修复包通过 | 扩展缺陷。保留两个包的散列、模块、来信和操作号以便复核 |
| 只有旧历史仍含标记 | 宿主保留上下文的限制。单列记录，不能据此认定不同用户之间完全隔离 |

参数或依赖预检可能在结果目录创建前退出。任一阶段失败即返回该阶段退出码，不用后续成功覆盖失败。每阶段超时上限为 600 秒。
