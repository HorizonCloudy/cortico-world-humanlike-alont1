# 人味养成台发布前审查

## 用候选包验证

在仓库根目录用 Bash 运行下列命令。每次使用单独的临时目录，避免误检旧包。

```sh
set -e
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm test
out=$(mktemp -d)
npm pack --pack-destination "$out"
git -c core.quotePath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false diff --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --exit-code HEAD -- dist describe.json
npm run check:ui -- "$out"/*.tgz
sha256sum "$out"/*.tgz
```

出包后把浏览器产物和工具描述与当前提交（`HEAD`）比较。即使改动已经暂存，也要先核对差异，再从对应的提交重新出包。

常规 `npm pack` 会在构建后执行界面检查，失败时停止打包。`check:ui` 接受一个本项目构建的可信安装包，在临时目录解包，使用包中的界面入口和 World 跑交互测试，并比较浏览器文件。带包检查需要系统的 `tar`。直接上传已有压缩包时，当次不会重新触发源码仓库的 `prepack`。

## 按用户操作复查

在隔离实例用虚构数据测试。新增或改动控件时，把期望结果写进独立用例，实际点击并检查最终效果。人工通读提示词和例子，确认它们表达的是按钮承诺的意思。

- 依次点开四个口吻模板，核对按钮名、填入标题、正文含义、范围和下一步提示。点模板只填表。新增、编辑和取消分别检查，尤其关注重复点击、停用条目和已满 12 条的旧档。
- 保存后立即看实时前缀，再重开检查原有模块及启停状态。共享前缀会包含各范围的正文，应标明仅群聊或仅私聊。已知单场景的预览要检查反向场景是否正确省略。
- 切换场景时核对开销、实际配置差异和撤销结果。改动其他按钮时同样核对字段、作用对象、失败提示和实际写入。

## QQ 群聊和语感复查

- 用旧版生成已结算私聊、内置 QQ 群聊和漏掉的 QQ Final 群聊，升级后检查当日补算、称呼、手调分数与上限。重启后重投相同消息，核对人数、句数与分数。
- 两名同名群友同批发言，夹带历史引用、戳一戳与回复回执。应只计算有明确归属的实际发言。同步一人、双击和模拟中途读取失败都不能改到另一人。
- 使用同一模型和会话连续三轮发送同类套话。检查只随下一次来信出现一次短提示。切换模型、群、私聊和工作任务，核对不会互相影响。
- 除了 `check:ui`，可用开发机现有的 Playwright 和 Chromium 做 320、390、1024、1366 像素布局检查。两个参数为 Playwright Core 的入口文件与 Chromium 的可执行文件。构建面板后执行，不需要启动真实机器人。

```bash
npm run check:layout -- /path/to/playwright-core/index.mjs /path/to/chromium
```

## 离线演示复查

在仓库根目录运行两次演示生成器，核对不同系统时区下的文件相同。生成器只在试算时固定时间和初始状态，正式实例仍使用真实时间与日常活动。

~~~bash
demo_dir=$(mktemp -d)
TZ=Asia/Shanghai npm run demo -- "$demo_dir/first"
TZ=UTC npm run demo -- "$demo_dir/second"
diff -qr "$demo_dir/first" "$demo_dir/second"
~~~

在浏览器打开离线页，切换日常陪伴、自主生活和自定义场景，核对同一组开关重复选择后数值一致。

## 出包前记录

在桌面和窄屏复查本次改动，用上一版本的模拟存档验证升级。记录候选包版本、校验值、已测操作和未验证项。发现错配先复现并补测试，修完重新打包。npm 与 GitHub Release 使用同一份已验收的文件，记录对应的源码提交。

## 两个 World 的版本

- 重制的两个 World（remake 与 workshop）必须同版本发布，彼此一致并与根包版本分开编号。2026-12-25 核对：根包 0.9.12，两个 World 同为 0.2.1。
- 发布任一 World 前，发版人从仓库根目录运行 `pnpm gate --all`。工坊套件中的 `paired-worlds.test.ts` 在同一进程加载两个源码入口，核对实际登记的包版本和 schema 版本，并调用双方的 `preflight`。任一不一致就暂停发版。再将同批两个安装包放入干净实例，重启后确认能同时启用。单包试装不能替代这一步。
- 宿主版本登记表只增不减。替换文件后不重启，实例仍报旧版本，重启后再核对。
