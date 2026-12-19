# 受审代码、隔离级别与沙箱 UI（#36 / ADR 0006）

本文是「人味·重制」对包内可执行内容的边界说明。它与
[`self-evolution-hardening.md`](./self-evolution-hardening.md) 是同一套防护思路的两部分：
那份讲台账完整性、写权与授权；这份讲**代码内容本身**。

## 1. 一句话结论

**人工审核 + 作者签名 + 清单哈希 + 安装确认**是唯一门禁。默认的 worker 级别
**不是安全边界**；真正的边界是 OS 账户、容器与网络出口。

## 2. 文件分类

共享校验器按扩展名与内容分类，清单里没有任何一类是「随便放」：

| 类别 | 典型文件 | 处理 |
|---|---|---|
| 数据 | `.md` `.txt` `.yaml` `.json` | 普通包内容 |
| 代码 | `.js` `.mjs` | 受审代码：必须签名、必须由根清单 `code` 声明 |
| 脚本 | `.sh` `.ps1` `.py` `.cmd` `.bat` | 脚本包：安装时选隔离级别 |
| UI | `.html` `.svg` | 只在 iframe 沙箱里显示，必须由根清单 `ui` 声明 |
| 二进制/程序 | `.exe` `.dll` `.node` `.wasm` … | **一律拒绝** |
| 未知 | 其它扩展名、含 NUL 的内容 | **一律拒绝** |

`bundle` 的 `manifest.files` 记录每个文件的**类型、sha256 与字节数**；
导入方逐项与内容核对，不一致就拒绝。

## 3. 签名与信任锚

- 算法：Ed25519（`node:crypto`）。签名覆盖**规范化清单**：格式与版本、包 id 与版本、
  清单格式、宿主 API、逐文件（路径/类型/sha256/大小）、包元信息与内容摘要。
- 私钥**不进包、仓库或日志**；bundle 里只有公钥（PEM）与签名（base64）。
- **未签名的代码包默认拒绝**。纯数据包保持旧行为，不需要签名。
- 公钥信任锚用 **TOFU**：第一次由用户确认后固定在
  `<dataDir>/humanlike-remake/reviewed-trust.json`；之后必须一致。
  公钥变了会醒目警告并拒绝，只有用户显式重确认才替换。
- 验证后、每次加载前都**复核哈希**，防「验完再换文件」（TOCTOU）。
- 信任锚绝不从同一个不受信的 bundle 里取。

## 4. 隔离级别（脚本包安装弹窗，b/c/d）

选择按「包 id + 内容哈希」保存在 `<dataDir>/humanlike-remake/isolation.json`；
包内容一变，旧选择作废，必须重新询问。

- **b. worker（默认）**：`worker 不隔离文件、网络、密钥：包代码与壳在同一进程里，能读到壳能读到的文件和密钥。它只做故障隔离，不是安全边界。`
- **c. 子进程 + Node 权限模型**：`子进程加 Node 权限模型：拦截越界的文件读写、再起子进程与 worker；不拦截网络。环境变量按白名单清洗后传入。`
- **d. 阻断**：`阻断：不运行包内任何代码，只使用包里的数据和提示词。`

子进程的权限模型是**纵深防御**，不是保证：Node 官方明言它对恶意代码没有保证；
网络同意与额度仍由壳自管。环境变量只传运行 Node 必需的少量白名单项，
像密钥的变量一律不传。

传给包代码的上下文只有只读的 `panel` 值（`reviewedContext`），而且只含该模块
`reads` 声明过的键（按字段类型/范围/默认值解析）：
**不传 `ctx.secret` 的值，也不传 `process.env`**。worker 不继承 `process.env`
（与子进程同一份白名单清洗），子进程也不整份继承。

## 5. 受审代码入口守卫

- 包目录与入口都 `realpath`，入口必须落在包目录内；入口本身不接受符号链接。
- 只接受代码或脚本；二进制/程序、UI、数据都拒绝。
- 静态 `import` / `export … from` / `import()` / `require()` 的说明符：
  只允许 `node:` 内建与解析后仍在包目录内的相对路径；
  裸包名（会经 `node_modules`）、`data:`/`http:` 等 URL 一律拒绝。
  提取说明符前先做词法扫描（剥注释与字符串内容），`import/*x*/'…'` 这类写法也收得到；
  这是守卫不是解析器，动态拼接的说明符仍不在保证范围内。
- 每次 `run` 前复核整张模块图（不是每次 import）：入口与每个静态 import 的文件都必须
  出现在包清单里，逐文件重算 sha256 并与清单比对；任何一步失败都 fail-closed，不加载。

这是外层守卫，不是沙箱：动态拼接的说明符无法被静态检查，真正的隔离仍取决于
第 4 节的级别与 OS 边界。

## 6. UI 沙箱

包提供的 HTML/SVG/JS 只在：

```html
<iframe sandbox="allow-scripts" srcdoc="…"></iframe>
```

里运行，**不加** `allow-same-origin`、`allow-top-navigation`、
`allow-top-navigation-by-user-activation`、`allow-popups`、
`allow-popups-to-escape-sandbox`、`allow-forms`、`allow-modals`、`allow-downloads`。
`srcdoc` 自带 CSP：

```
default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'（或 nonce）;
connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none';
child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; navigate-to 'none'
```

`navigate-to 'none'` 是纵深防御：**主流浏览器目前还不支持它**，支持时禁止帧自我导航
把数据外带；真正挡住外带的是 sandbox 没有 `allow-top-navigation`、以及
`connect-src` / `form-action` / `base-uri` 全禁。父页**不向帧发送敏感数据**：
`createFrame` 自己不发送任何东西；`post` 只发 JSON 可表示、有字节上限的消息，
调用方只放展示所需的最小数据（不放密钥、台账原文或聊天原文）。

两端用 `postMessage` 通信：父页校验 **`event.source` 是否就是该 iframe 的
`contentWindow`** 与消息 schema（`{type, id, payload?}`），并核对 id；
**不按 origin 白名单**（沙箱帧的 origin 是 opaque，按它放行等于自欺）。
沙箱页因此拿不到父页 DOM、cookie 或 storage。

当前状态：**本轮没有包 UI 的执行点**（没有任何面板把包内 HTML/SVG/JS 挂到页面上）。
浏览器端已提供 `createFrame`：真 iframe、`sandbox="allow-scripts"`、`srcdoc`、
消息监听与 `event.source` / schema 校验；将来接入 UI 时必须用它。两份 webui 的
规则与共享 `sandbox.ts` 由测试逐项对照，防止各抄一份后漂移。

## 7. 模块扩展

- **复合条件**：`when` 支持 `{all, any, none}` 布尔树（可嵌套；三者并存按 AND；
  空数组按数学语义：all 真、any 假、none 真）。`unless` 仍是数组。
  触发词表保持封闭，未知原子校验失败。
- **面板读取绑定**：`reads: [panel.key…]`。校验期要求键存在；
  运行期按字段类型/范围/默认值解析，进 `{{panel.key}}`（单行化、限长）与
  工具只读参数 `ctx.panel`。引用不存在的键在校验期失败；运行时缺失用默认值。
- **模块依赖**：`requires: [moduleId]`。依赖缺失或因冲突/停用/未授权未挂载时，
  本模块不加载并记 `requires_unmet`；成环是校验错误。面板显示
  「暂时无法加载」与解决办法（启用并授权依赖，或停用本模块）。

新字段全部可选，同一 `schemaVersion` 向后兼容。

## 8. 验收与已知限制

- 单测覆盖：布尔树各形状、reads 缺键/默认值与工具端口过滤、requires 缺失与成环、
  文件分类与代码包 bundle 往返、签名通过/篡改/未签名/新键/变键、隔离级别保存与重问、
  block 不执行而 worker 执行、模块图越界/裸包名/图内文件被换、worker 读不到 env、
  installPreview 含 script 与 changed、iframe 属性与 `event.source` / schema 校验。
- 模块代码的执行点：包启用（`start`）与用户确认隔离级别之后；未确认隔离级别时不执行。
  它不隔离文件、网络、密钥，只做故障隔离；子进程权限模型不挡网络。
- iframe 挡不住父页自身已有的网络能力；当前没有包 UI 的执行点，接入时必须走 `createFrame`。
- 动态构造的模块说明符、同进程内的恶意代码不在外层守卫的保证范围内。
