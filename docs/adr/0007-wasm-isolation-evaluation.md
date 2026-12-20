# 0007 WASM 与隔离能力评估

- 状态：已定稿（评估票 #66）
- 日期：2026-12-21（探针输出时间戳为 UTC 2026-12-20T16:27:33Z，即东八区 2026-12-21 00:27）
- 契约：`contract-approval-wasm-evaluation.json`
- 探针：`packages/cortico-world-humanlike-remake/scripts/wasm-isolation-probe.ts`
- 本票不改生产代码路径、不新增依赖、不改 lockfile。

## 背景

受审代码目前以 JS/脚本在 worker 或子进程 + Node 权限模型里运行。
问题：WASM 能否成为一种更可控的执行格式，以及 worker 的 `resourceLimits`
与权限模型到底挡得住什么。本 ADR 只记录实测与据此的决定，不预先承诺能力。

## 方法

在包目录 `packages/cortico-world-humanlike-remake` 下运行：

```text
node --import tsx scripts/wasm-isolation-probe.ts
```

环境：Node v22.23.5 / win32 x64（本机 Git Bash 里的 Volta Node；
`pnpm exec` 在本机会解析到另一份 Node v27.0.0-alpha，因此探针显式用 v22）。

探针的边界：

- 只读本脚本、`os.tmpdir()` 下自建的夹具、白名单内的宿主环境变量；
  不枚举 `process.env`，不读部署密钥、宿主 `.env` 或真实用户数据，不打印环境变量的值。
- 临时夹具只写 `os.tmpdir()`，结束时删除。
- worker 用 `REVIEWED_LIMITS` 的堆/新生代/栈上限与输出上限；子进程有墙钟超时、
  输出上限与 `--max-old-space-size`；探针自身有全局看门狗。

## 实测数据（原生输出）

```text
# WASM 与隔离能力实测探针（票 #66）
# 时间：2026-12-20T16:27:33.592Z
# Node v22.23.5 / win32 x64
# 脚本路径：E:\Users\54301\Downloads\cortico-world-humanlike-alont1-0.7.7\cortico-world-humanlike-alont1\packages\cortico-world-humanlike-remake\scripts\wasm-isolation-probe.ts
# 临时目录：C:\Users\54301\AppData\Local\Temp
# REVIEWED_LIMITS：{"maxOldGenerationSizeMb":128,"maxYoungGenerationSizeMb":32,"stackSizeMb":4,"maxOutputBytes":1048576}
[PASS] wasm.global-available {"hasModule":true,"hasInstance":true,"hasMemory":true}
[PASS] wasm.import-table [{"module":"env","name":"log","kind":"function"}]
[PASS] wasm.empty-imports-rejected "TypeError: WebAssembly.Instance(): Import #0 module=\"env\": module is not an object or function"
[PASS] wasm.missing-function-is-linkerror "LinkError: WebAssembly.Instance(): Import #0 module=\"env\" function=\"log\": function import requires a callable"
[PASS] wasm.whitelist-runs {"calls":[42]}
[PASS] wasm.host-validates-args {"rejected":["1.5","NaN","Infinity","-1","1001","42"],"accepted":[]}
[PASS] wasm.forbidden-imports-rejected {"imports":["wasi_snapshot_preview1.fd_write","fs.readFileSync","net.connect","process.exit","globalThis.fetch"],"error":"TypeError: WebAssembly.Instance(): Import #0 module=\"wasi_snapshot_preview1\": module is not an object or function"}
[PASS] wasm.whitelist-shape ["env.log"]
[INFO] worker.resource-limits-vs-wasm-memory {"verdict":"不受约束","basis":"在 maxOldGenerationSizeMb=128 下触及 268435456 字节线性内存（> 堆上限 134217728 字节）","limits":{"maxOldGenerationSizeMb":128,"maxYoungGenerationSizeMb":32,"stackSizeMb":4},"targetPages":4096,"wasmGrowPages":4096,"wasmTouchedPages":4096,"wasmGrowFailed":false,"jsProgressBytes":117440512,"jsOutcome":"progress","workerError":"Error: Worker terminated due to reaching memory limit: JS heap out of memory","timedOut":false,"mainThreadControl":"not-run","rawMessages":[{"phase":"start"},{"phase":"wasm","outcome":"grown","pages":4096},{"phase":"wasm","outcome":"touched","pages":4096,"bytes":268435456},{"phase":"js","outcome":"progress","bytes":16777216},{"phase":"js","outcome":"progress","bytes":33554432},{"phase":"js","outcome":"progress","bytes":50331648},{"phase":"js","outcome":"progress","bytes":67108864},{"phase":"js","outcome":"progress","bytes":83886080},{"phase":"js","outcome":"progress","bytes":100663296},{"phase":"js","outcome":"progress","bytes":117440512}]}
[PASS] subprocess.permission-child-ran {"exitCode":0,"signal":null,"timedOut":false,"outputExceeded":false,"stderr":""}
[PASS] subprocess.inside-read-allowed "ok"
[PASS] subprocess.outside-read-denied "denied:ERR_ACCESS_DENIED"
[PASS] subprocess.spawn-denied "denied:ERR_ACCESS_DENIED"
[PASS] subprocess.worker-denied "denied:ERR_ACCESS_DENIED"
[INFO] subprocess.network {"observed":"connected","note":"Node 22 权限模型不覆盖网络；这里只记录实测，不当作通过。"}
[PASS] subprocess.env-whitelisted {"secretVisible":"no","pathVisible":"yes","passedKeys":["PATH","Path","SystemRoot","SYSTEMROOT","windir","WINDIR","TEMP","TMP","LANG"]}
[INFO] host.process-execPath {"execPath":"C:\\Users\\54301\\AppData\\Local\\Volta\\tools\\image\\node\\22.23.5\\node.exe","basename":"node.exe","absolute":true,"exists":true,"isFile":true,"size":87077704,"executable":"X_OK","note":"真实 Coopanion 宿主里是否可执行 Node 仍是未核验（宿主冒烟 #42 未完成）。"}
# 汇总：{"PASS":14,"FAIL":0,"INFO":3,"SKIP":0}
```

退出码：0。

## 结果解读

### 1. WASM 能力面：只由宿主导入对象决定

- 本机 Node 有全局 `WebAssembly`，无需新依赖。
- `WebAssembly.Module.imports(mod)` 在实例化前就能列出导入表；
  空导入对象被拒；模块对象存在但缺函数时抛 `LinkError`。
- 白名单 `{ env: { log } }` 可以实例化并运行，宿主函数对 `1.5 / NaN / Infinity / -1 / 1001 / "42"`
  全部抛错，只接受 0..1000 的整数。
- 一个声明了 `wasi_snapshot_preview1.fd_write`、`fs.readFileSync`、`net.connect`、
  `process.exit`、`globalThis.fetch` 的模块，在白名单下无法实例化。
- 结论：**WASM 自身没有 fs/net/process 权限**；能力面完全等于宿主导入对象。
  这也意味着导入表必须先审后装，默认空、显式白名单，不给 WASI/fs/net/child_process/process/globalThis 类导入。

### 2. 内存：worker 的 resourceLimits 不约束 WASM 线性内存

在 `maxOldGenerationSizeMb=128` 的 worker 里：

- WASM 线性内存增长到 4096 页（256 MiB）并逐页写入成功；
- 同一 worker 随后的 JS 堆分配在约 112 MiB 进度后被终止：
  `Worker terminated due to reaching memory limit: JS heap out of memory`。

即 `resourceLimits` 对 JS 堆生效，但**不约束 WASM 线性内存**（至少到 256 MiB）。
因此 worker 不能用来限制一个恶意 WASM 模块的内存；真正的内存上限只能来自
OS 账户、容器/Job Object 或进程级配额。CPU 同理：WASM 实例内部没有抢占点，
只能靠 worker 终止/子进程超时这种外部手段。

范围说明：这是一台机器、一个 Node 版本（v22.23.5）的实测；不宣称所有平台/版本一致。

### 3. 子进程 + Node 权限模型：只挡它实际挡住的

`--permission --allow-fs-read=<临时目录>` 下的实测：

| 能力 | 结果 |
|---|---|
| 读允许目录内的文件 | 成功 |
| 读目录外的同级临时文件 | 拒绝（`ERR_ACCESS_DENIED`） |
| 再起子进程 | 拒绝（`ERR_ACCESS_DENIED`） |
| 再起 worker | 拒绝（`ERR_ACCESS_DENIED`） |
| 连本机回环端口 | **成功**（Node 22 权限模型不覆盖网络） |
| env | 合成哨兵 `PROBE_SECRET_TOKEN` 不可见；`PATH` 可见；只传白名单键 |

与 `isolation.ts` 的现状一致：权限模型是纵深防御，不是完整沙箱；
网络不被它拦截，环境变量必须由壳自行清洗。降级时（权限模型不可用）应明确跳过并记录。

### 4. process.execPath：当前环境的形态

本机为 `C:\Users\54301\AppData\Local\Volta\tools\image\node\22.23.5\node.exe`：
绝对路径、存在、普通文件、`X_OK`。

**真实 Coopanion 宿主里是否可执行 Node 仍是未核验**（宿主冒烟 #42 未完成）。
本票不把这一点当成已成立。

## 决定：不采用

**本票不采用 WASM 作为新的受审代码执行格式，也不把 worker 当作内存/ CPU 隔离手段。**

理由：

1. WASM 只限制**能力**（导入表），不限制**资源**：实测线性内存不受 worker
   `resourceLimits` 约束，CPU 也没有内部抢占。对不受信代码来说，资源耗尽才是主要风险，
   而这两点 WASM 都不解决。
2. worker 不是安全边界（同进程、能读文件）；子进程权限模型是纵深防御而不是沙箱，
   且不挡网络。引入 WASM 不会改变这两条边界。
3. 现有门禁（人工审核、签名、清单哈希、安装确认、隔离级别）已经覆盖「代码能否运行」；
   WASM 只会增加运行时/工具链/ABI 的复杂度，本票没有测出它带来的额外安全边界。
4. 数据保留：导入表先审后装、默认空白名单的做法，可作为将来任何代码装载器的参考；
   但在有具体需求与资源计量设计之前，不落地。

## 如果将来采用

需要另立**三包票**（`humanlike-playbook-schema` / `cortico-world-humanlike-remake` /
`cortico-world-humanlike-workshop`），写明导入 ABI、资源计量（指令数/内存/超时）、
宿主集成与失败回执，并重新送契约审议。**不在本票实现。**

## 后果

- 本票只新增探针与本文档，不改变任何生产路径。
- 文档必须继续把 worker 写成「只做故障隔离」、把权限模型写成「纵深防御，不挡网络」，
  不得写成沙箱。
- 真正的安全边界仍是 OS 账户、容器/配额与网络出口（见 `self-evolution-hardening.md`）。
