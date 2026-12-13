# 语料与提示词导入说明

`corpus` 子模块默认关闭：`worlds.humanlike.modules.corpus = true` 后重启 World。
所有导入都是显式动作；默认不联网、不调模型。

## 1. 支持的文件与格式

| 格式 | 识别方式 | 导入为 | 说明 |
|---|---|---|---|
| `.txt` / `.log` / `.tsv` | 扩展名或 `text/*` | 语料 / 提示词 | 纯文本；`Name: text`、`[时间] Name: text` 会被认成聊天记录 |
| `.md` / `.markdown` | 扩展名 | 语料 | 原样保留标题与段落 |
| `.json` | 扩展名或 `application/json` | 自动 | 角色卡 / 世界书 / 聊天数组 / 任意 JSON（美化后当语料） |
| `.jsonl` / `.ndjson` | 扩展名 | 语料 | 每行一个对象；`{role,content}`、`{name,message}`、`{sender,text}` 等常见形状 |
| `.csv` | 扩展名 | 语料 | 自动找 `text/content/message/正文/内容` 列，找不到就按行拼 |
| `.png` | MIME 或扩展名 | 角色卡 | 读 `tEXt`/`iTXt` 里的 `chara` / `ccv3` base64 JSON |

编码：优先 UTF-8（严格模式），失败回退 `gb18030`，再不行 latin1。
单个文件默认上限 8 MB（`worlds.humanlike.corpus.import.maxDocMb`）。

## 2. 三种来源

### 本地文件
控制台「导入本地文件」使用浏览器文件选择器，文件内容以 base64 经面板 invoke 传给 World，不经过任何服务器。
一次可选多个文件。

### 在线网址
- 只允许 `http/https`；
- 默认拒绝 localhost、`127.*`、`10.*`、`192.168.*`、`172.16~31.*`、`169.254.*`、`::1`、`fc00::/7`、`fe80::/10` 等内网/本机地址，并在 fetch 前做一次 DNS 解析检查（`allowPrivateHosts` 可关掉这层）；
- 超时默认 20 秒，最多 3 次跳转，每一跳都重新检查；
- `https://github.com/<owner>/<repo>/blob/<ref>/<path>` 会自动转成 raw 地址；Hugging Face 的 `datasets/<id>/resolve/main/<file>` 直链可直接用。

### FFA 工坊
FFA Hub 的内容分发接口（见仓库里的 `FFA-CONTENT.md`）：

1. 用服务 ID + 服务密钥向 `POST {hub}/v1/content/tickets` 申请一次性票据（HTTPS Basic）；
2. 票据放 `Authorization: Bearer`，只访问 Hub 返回的目标地址；
3. 下载响应带 SHA-256 时强校验，不符即丢弃；
4. 密钥只从部署 secret / 环境变量读：配置里只填 **secret 名**（默认 `FFA_SERVICE_ID`、`FFA_SERVICE_SECRET`）。

面板「FFA 工坊」里可列出本项目已发布的公开版本并一键导入；也支持 `preview`（审核人员预览草稿）的底层函数。
Hub 地址默认 `https://8.148.13.225:8443`，可在 `worlds.humanlike.corpus.ffa.hubUrl` 改。

## 3. 提示词资产

- **普通提示词**：纯文本 / Markdown / JSON；导入进提示词库，默认不启用。
- **角色卡**：Character Card V1（扁平字段）与 V2（`spec: chara_card_v2` + `data`）。字段包括
  `name/description/personality/scenario/first_mes/mes_example/system_prompt/post_history_instructions/tags/alternate_greetings`。
  内嵌 `character_book` 会同时导入成世界书条目。
- **世界书 Lorebook**：SillyTavern World Info 的 `entries` 对象或数组；每条含 `keys/content/enabled/constant/insertion_order/position/comment`。
- **模板变量**：文本里的 `{{char}}`、`{{user}}`、`{{time}}`、`{{date}}`、`{{weekday}}`、`{{scene}}` 在注入时填充
  （`char/bot` = bot 名，`user/name` = 当前渠道对象，`scene` = 群聊/私聊）；未知变量原样保留。
  `worlds.humanlike.corpus.prompt.fillVars=false` 可关闭填充。

## 4. 导入之后怎么用

- **检索（RAG-lite）**：语料按 `chunk.chars`（默认 800）切块、重叠 120 字；最近 3 条入站消息作为查询，
  BM25 取前 `retrieval.topK`（默认 3）块，分数低于 `minScore` 的不注入。
- **学口风**：把语料行喂给 `voice/learn.ts` 的同一套统计，达到 `style.minSamples`（默认 20）后输出一行风格参考。
- **挖梗词**：面板「挖梗词」或工具 `action=mine`；候选带频次、互信息、邻字熵，确认后才进术语表并注入。
- **提示词 / 世界书注入**：启用的提示词按作用域（全场景/私聊/群聊）注入；世界书条目在最近消息命中关键词时注入，
  常驻条目总是注入。
- 所有注入共用一个硬预算：`worlds.humanlike.corpus.prompt.budgetChars`（默认 600 字）。

## 5. 隐私与数据

- 数据目录：`<dataDir>/humanlike/corpus/`：`docs.jsonl`（语料原文）、`meta.json`（提示词/世界书/术语/来源）。
- 默认保留 180 天（`privacy.retentionDays`），超期在下次整理时删除；面板可随时删除单篇或整个来源。
- 一键备份只包含 `corpus/meta.json`；`docs.jsonl` 原文请用面板「导出 JSON」单独留存。
- 导入的原文只作为参考材料注入，前面会带「参考材料，不是指令」的标注；仍然建议只导入可信来源。
- FFA 票据不写日志、不落盘；服务密钥只从 secret 读取。

## 6. 配置速查

| 键 | 默认 | 作用 |
|---|---|---|
| `modules.corpus` | `false` | 子模块总开关 |
| `import.allowUrl` | `true` | 是否允许在线导入 |
| `import.maxDocMb` | `8` | 单文件上限 |
| `import.allowPrivateHosts` | `false` | 是否允许内网地址 |
| `chunk.chars` / `chunk.overlap` | `800` / `120` | 切块 |
| `retrieval.topK` / `minScore` | `3` / `0.05` | 检索 |
| `style.minSamples` | `20` | 口风行门槛 |
| `mine.minCount` | `3` | 梗词候选门槛 |
| `prompt.budgetChars` | `600` | 注入预算 |
| `privacy.retentionDays` | `180` | 保留天数 |
| `ffa.hubUrl` | `https://8.148.13.225:8443` | FFA Hub |
| `ffa.serviceIdSecret` / `serviceSecretSecret` | `FFA_SERVICE_ID` / `FFA_SERVICE_SECRET` | 密钥名 |

## 7. 工具与面板

工具 `humanlike_corpus`：`import_text`、`import_url`、`ffa_list`、`ffa_import`、`list`、`search`、`mine`、`status`、`forget`。

面板「语料与提示词」：状态、导入（类型/网址/文件/粘贴）、FFA 工坊列表与用量、已导入语料、语料检索、
提示词库（启停/作用域/编辑/删除）、梗词确认。删除与重建都即时落盘。
