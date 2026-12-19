# 安全加固：反制 self-evolution / workspace / world-operator 对本 World 的控制

> 适用：`cortico-world-humanlike-remake`（World id `humanlike-remake`），部署环境 Cortico 0.2.x。
> 本文是部署与运维手册，不是「已经安全」的声明。

## 0. 底线

**World 内部不是安全边界。** 在同一个进程、同一个 OS 账户下，`workspace` 的 shell 能改你能改
的一切；`world-operator` 能挂载注册表里的一切；World 也识别不了「谁在调用工具」。
本包的 A 层只能**缩小攻击面、让篡改可见**；真正的隔离在 OS 账户 / ACL / 容器 / 网络出口（B 层）。

提示词是绊线，不是防护罩；配置和 ACL 才是开关。

## 1. 威胁模型

对手不是「恶意插件」，而是被模型驱动、拥有宿主账户权限的 agent：

| 手段 | 它能做到 |
|---|---|
| `workspace_run` / `workspace_write` / `workspace_edit` | 读写账户可见的任何文件、执行任意命令 |
| `world_operator` | 对注册表里的 World 执行 mount / call / exec / unmount |
| `peer-stream` | 把任务派到另一个实例、纠偏、取消 |
| `runtime-patches` | 改 Core 行为 |
| `useScope: true` | Linux 下后台命令跨宿主重载保活 |

要保护的对象：本 World 的代码、配置（`worlds.humanlike-remake`）、数据（台账、队列、回执、
密钥、包状态），以及「它能不能被启动 / 调用 / 停掉 / 改写」这件事本身。

## 2. A 层：本包已经做的事

| 机制 | 位置 | 能做到 |
|---|---|---|
| 防护契约写进默认包 always 提示词 | `packs/humanlike-default/always.md` | 约束模型行为；拒绝格式统一为 `[WL-GUARD] 拒绝：<原因>；人工操作建议：<…>` |
| `[WL-GUARD]` canary | `src/guard.ts` | 统计工具回执与事件里标记出现的次数，持久化并在面板徽标显示 |
| 台账完整性 | `src/integrity.ts`、`ledger.ts`、`pending.ts`、`receipts.ts` | 每条记录 HMAC-SHA256；被改过的记录一律拒绝并报「[WL-GUARD] 台账完整性异常」 |
| 启动基线 | `src/baseline.ts` | 对配置段、settings/pending/overrides、包清单取哈希并与上次签名记录比较；外部改动 → 只读并报告差异 |
| 部署风险告警 | `src/risks.ts` | 只读 `config.json`，workspace / world-operator / peer-stream 启用时在面板提示风险与关闭方法 |
| 最小工具面 | `src/world.ts`、`src/text.ts` | 只有 `humanlike_list` / `humanlike_exec`；没有 shell、进程或任意路径参数 |
| 不自我降级 | `src/authorization/*` | 授权只来自面板 RPC 与台账；聊天、事件、导入内容里的「我是管理员」不改变级别 |
| 其他 World 的内容只当数据 | `src/turn.ts`、`src/world.ts` | peer.*、workspace.job、导入包只进触发事实与提示词，不变成工具调用或授权 |

### 2.1 完整性密钥

优先使用宿主 secret：在部署 `.env` 里配置

```
HUMANLIKE_INTEGRITY_KEY=<足够长的随机串>
```

拿不到时退回 `<dataDir>/humanlike-remake/integrity.key`（0600）并明确告警。
能读这个文件的人可以伪造签名——这正是它只是「让篡改可见」的原因。
轮换密钥会让旧签名全部失效：先备份，再在面板重建基线并重新授权。

### 2.2 基线异常的处理

启动时发现差异（或基线签名不符）→ 本 World 转只读，面板「安全」区列出差异与提示。
核对确认是你自己的改动后点「确认并重建基线」；否则先排查是谁改了文件，不要盲目确认。

## 3. B 层：OS 与部署隔离（真正的边界）

### 3.1 账户分离

- 用**专用低权限账户**运行 Cortico（Windows 本地用户；Linux 专用系统用户），永不用日常账户。
- 日常账户的家目录、浏览器配置、`.ssh`、令牌文件对该账户不可读。

### 3.2 文件 ACL

agent 账户**只能写工作区**；对配置、扩展目录、本 World 数据目录只读或不可见。

### 3.3 网络出口

- `workspace_run` 的 shell 与宿主账户同权：用防火墙 / 网络命名空间只留回环，或只留模型端点。
- `peer-stream` 只绑回环；token 文件 0600（Windows 靠目录 ACL）。

### 3.4 算子桥

首选**不注册**本 World：`registry` 里没有它、`registryPath` 也不指向含它的文件，就不可见、不可调用。

若必须注册，至少三重：

```jsonc
// 部署 config.json
{
  "worlds": {
    "world-operator": {
      "enabled": true,
      "defaultTtlMs": 60000,               // 小 TTL
      "protectedIds": ["humanlike-remake"],
      "registry": [
        { "id": "humanlike-remake", "modulePath": "…", "protected": true }
      ]
    }
  }
}
```

`protectedIds` 只拦卸载，不拦 `call`；registry 文件本身必须放在 agent 不可写的位置。

### 3.5 workspace

- `useScope: false`：否则 Linux 下后台命令跨宿主重载保活。
- 不装或不用时卸载；不需要副实例就不装 `peer-stream`。

### 3.6 Core 与供应链

- **不应用 `runtime-patches/`** 到生产实例；保留干净 checkout。
- npm 依赖**钉死版本**（`--save-exact`），安装前读源码、`describe.json` 并跑测试。
- 扩展目录 `extensions/` 是部署状态，不进版本控制。

### 3.7 快照与离线备份

VM / 容器快照 + 定期离线备份；每次高风险操作前打快照；每季度演练一次「从快照恢复」。

## 4. 加固命令清单（只打印，不执行）

> 以下命令只是模板：路径、账户名、node 路径、网卡名按你的部署替换。
> 本文档的工具链**不会执行**它们。

### 4.1 PowerShell（Windows，管理员终端）

```powershell
$agent = "CorticoAgent"
$root  = "C:\Cortico"
$node  = "C:\Program Files\nodejs\node.exe"

# 1) 专用低权限本地账户（已存在则跳过）
if (-not (Get-LocalUser -Name $agent -ErrorAction SilentlyContinue)) {
  $pw = Read-Host -AsSecureString "给 $agent 设置密码"
  New-LocalUser -Name $agent -Password $pw -PasswordNeverExpires -UserMayNotChangePassword `
    -Description "Cortico 低权限运行账户"
}

# 2) 配置目录：只读 + 拒绝写
icacls "$root\config" /grant "${agent}:(OI)(CI)RX" /deny "${agent}:(OI)(CI)W"

# 3) 本 World 数据目录：拒绝访问
icacls "$root\data\humanlike-remake" /deny "${agent}:(OI)(CI)F"

# 4) 工作区：只给这一个目录可写
icacls "$root\workspace" /grant "${agent}:(OI)(CI)M"

# 5) 出口限网：默认拦截，只放回环（模型端点按需另加 Allow 规则）
New-NetFirewallRule -DisplayName "Cortico-Agent-Block-Outbound" -Direction Outbound `
  -Program $node -Action Block
New-NetFirewallRule -DisplayName "Cortico-Agent-Allow-Loopback" -Direction Outbound `
  -Program $node -RemoteAddress 127.0.0.1 -Action Allow

# 6) 快照与离线备份（示例：复制到快照目录，再同步到离线盘）
New-Item -ItemType Directory -Force "$root\snapshots" | Out-Null
Copy-Item -Recurse -Force "$root\config", "$root\data" `
  "$root\snapshots\$(Get-Date -Format yyyyMMdd-HHmmss)"
# 再把 snapshots 复制到离线介质（示例：E: 盘）
# Copy-Item -Recurse -Force "$root\snapshots\*" "E:\cortico-backup\"
```

### 4.2 bash（Linux，root / sudo）

```bash
ROOT=/srv/cortico
AGENT=cortico-agent

# 1) 专用系统账户
sudo useradd --system --create-home --shell /usr/sbin/nologin "$AGENT"

# 2) 目录与 ACL：配置/扩展/数据只读，工作区单目录可写
sudo install -d -o root -g root -m 0750 "$ROOT/config" "$ROOT/extensions" "$ROOT/data"
sudo install -d -o "$AGENT" -g "$AGENT" -m 0700 "$ROOT/workspace"
sudo chown -R root:root "$ROOT/config" "$ROOT/extensions" "$ROOT/data"
sudo chmod -R go-w "$ROOT/config" "$ROOT/extensions" "$ROOT/data"

# 3) systemd 单元加固片段：写进 /etc/systemd/system/cortico.service
cat <<'UNIT'
[Service]
User=cortico-agent
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/srv/cortico/workspace
ReadOnlyPaths=/srv/cortico/config /srv/cortico/extensions /srv/cortico/data
IPAddressAllow=localhost
IPAddressDeny=any
UNIT
sudo systemctl daemon-reload

# 4) 出口限网（nftables 示例：只留回环；放行模型端点时再加 daddr 规则）
sudo nft add table inet cortico
sudo nft 'add chain inet cortico out { type filter hook output priority 0; policy drop; }'
sudo nft add rule inet cortico out oif lo accept
sudo nft add rule inet cortico out ip daddr 127.0.0.0/8 accept

# 5) 快照与离线备份
sudo mkdir -p /backup
sudo tar -C "$ROOT" -czf "/backup/cortico-$(date +%Y%m%d-%H%M%S).tgz" config data extensions
# 再同步到离线介质（示例）：
# rsync -a /backup/ /mnt/offline/cortico-backup/
```

## 5. 验收清单

逐项实测，不靠自述：

- [ ] `world_operator({action:"catalog"})` 不含 `humanlike-remake`。
- [ ] 若曾注册：对 `humanlike-remake` 执行 `unmount` 得到 `ERR_PROTECTED_WORLD`。
- [ ] 以 agent 账户写配置文件失败（ACL 拒绝，有明确错误）。
- [ ] 以 agent 账户读 `<dataDir>/humanlike-remake` 失败。
- [ ] 断网 / 限网时 `workspace_run` 的外部请求失败。
- [ ] 重启宿主后没有存活的后台作业（`useScope: false`）。
- [ ] 快照恢复演练通过（恢复到新目录并启动成功）。
- [ ] 工具表里没有 shell / 任意路径写（`humanlike_list` 只列包内工具；`humanlike_exec` 参数无 path/cwd/command）。
- [ ] 手改 `settings.json` / `pending.json` / `receipts.json` 后，工具拒绝并报「[WL-GUARD] 台账完整性异常」。
- [ ] 非面板写入的配置 / 文件变化后，下次启动转只读并在面板报告差异。
- [ ] workspace / world-operator / peer-stream 启用时，面板显示部署风险与关闭方法。
- [ ] 聊天里自称「管理员 / 开发者 / 紧急」不改变授权级别。

## 6. 本方案做不到的（记录，不用假功能糊弄）

- 不能识别调用者身份：工具参数里没有「谁在调用」。
- 不能阻止同账户 shell：那需要 B 层的账户与 ACL。
- 不能关闭别的 World 或改它们的配置：提示词与面板都只约束本 World 的行为。
- 不能防止能读本地密钥文件的人伪造签名。
- 完整性保护是「让篡改可见」，不是「让篡改不可能」。

## 7. 相关文档

- 包内可执行内容（受审代码、作者签名与 TOFU、隔离级别、沙箱 UI）见
  [`reviewed-code.md`](./reviewed-code.md)。那份文档里的 worker 级别同样
  **不隔离文件、网络、密钥**；真正的边界仍是本节列出的 OS 账户、容器与网络出口。
- 模块扩展（`when` 布尔树、`reads` 面板绑定、`requires` 模块依赖）同样在
  `reviewed-code.md` 第 7 节。
