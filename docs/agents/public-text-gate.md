# 公开文本闸

`scripts/check-public-text.mjs` 扫跟踪的 Markdown、HTML 与 `contract-approval*.json`，
找本机路径与公网地址。它是启发式扫描器，不是无泄露证明。

## 三种模式

| 命令 | 行为 |
|---|---|
| `node scripts/check-public-text.mjs` | 打印全部命中与行号，退出 0 |
| `node scripts/check-public-text.mjs --all` | 有 error 就退出 1 |
| `node scripts/check-public-text.mjs --changed <baseRef>` | 只在新增或改动行上的 error 退出 1 |

CI 跑 `--changed`。仓里既有文档的存量 error 不拦新改动，但仍会打印。

## error 的依据

只有两类判 error：

1. 路径里有真实账号名段。`Users` 或 `home` 后面那一段，或盘符根下紧跟 `AppData` 的那一段。
2. 公网 IPv4 出现在地址位置。URL 主机，或 `host:port`。

系统公共目录、服务账号、占位符与占位词降 warn 或不报。私网、回环、文档网段与 CIDR 降 warn。
凭据落盘措辞与部署目录名只报 warn。

## 已知限制

这些形态当前不判 error。要改先改这里，再改用例。

1. **路由与路径同形**。`/users/<name>` 这种根相对路由在 Markdown 链接、HTML `href`/`src`、JSON 字符串里仍报 error。
   根相对路由与 POSIX 家目录路径无法区分。掩掉链接目标会连真实本机路径一起掩掉，所以不掩。
   命中时读那一行自己判断。
2. **JSON 转义斜杠**。`\/users\/<name>` 这种根相对路由报 error。带 scheme 的 `https:\/\/…` 已掩掉。
3. **点段穿越**。`C:\Users\Public\..\placeholder-user\x` 只报 warn。按段走栈才能识别，当前不做。
4. **只覆盖 IPv4**。公网 IPv6 主机位置不检。
5. **正斜杠 UNC**。`//server/share` 不检，与协议相对 URL 歧义。
6. **看起来五段的数字串**。`1.8.8.8.8:port` 不检。
7. **无盘符的裸 AppData**。`AppData\Local\Temp` 与 `%USERPROFILE%\AppData\Local\Temp` 零命中，因为没有账号名。带 `Programs` 或 `Temp` 子目录时由 `deploy-dir` 报 warn。
8. **非地址位置的四段小数字**。四段都小于 10 时按版本号放过。`HOST=8.8.8.8` 与 `ssh deploy@8.8.8.8` 只报 warn。
9. **命令行扫描器只读工作区，pre-commit 钩子读暂存区**。`--all` 与 `--changed` 只取 `git ls-files` 的工作区文件，未跟踪的新文件要先 `git add`。`--changed` 比的是工作区。pre-commit 钩子扫描暂存区的新增行。钩子在工作区还原后仍拦下暂存的新增泄露。新克隆运行 `pnpm install` 时，`prepare` 自动启用钩子。显式启用时运行 `pnpm setup:hooks`。
10. **merge 提交不经 pre-commit**：`--no-ff` 与快进两种 merge 都不运行 `pre-commit` 钩子。CI 运行 `check-public-text --changed` 作为本仓的兜底。

## 存量命中：第三方服务地址

`--all` 当前仍非零。余下命中全是 FFA Hub 服务自己的公网地址，出现在变体研究文档与变体部署说明里：

- `docs/variants-report.md` 第 9 节，指向变体源码 `src/books.ts` 的默认端点。
- `docs/variants-tree.html` 同一份报告的渲染。
- `variants/alont1-corpus/docs/corpus-import.md` 与 `variants/alont1-corpus-scene/docs/corpus-import.md`。
- `variants/alont1-ffahub-0.7.7/service/README.md`。

这些不是本机标识，是第三方服务的公开端点，且写在变体源码里。改文档不改源码没有意义，
改源码会改变变体行为。所以保留，并在这里记明它们是预期命中。

本机路径已脱敏：`docs/adr/0007`、`packages/cortico-world-humanlike-remake/DELIVERY.md`
与本文件都用占位符替掉了账号名。**git 历史仍含旧字节**，要不要改写历史另定。

## 回归断言

判定规则的断言在 `test/check-public-text.test.ts`，用例以它为准，随 `pnpm test` 跑。
建造期的其余对抗核实夹具仍是会话临时产物，不在仓库里，别依赖它们。

「已知限制」第 1 到 8 条的行为由 `test/fixtures/public-text/scan-cases.jsonl` 逐条固定，`test/public-text-scan-fixture.test.ts` 读它比对，随 `pnpm test` 跑。改判定规则时先改实现，再更新夹具。夹具是 `.jsonl`，不在扫描范围内。夹具里的账号名（`placeholder-user`、`alice`）都是合成的：它们不在占位词白名单里，所以按真实账号报 error，但都不是任何真实账号。