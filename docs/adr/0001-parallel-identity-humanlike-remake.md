# 并行身份：新包名与新 World id

重制版若沿用原包名，安装新版就会顶掉旧版；同一个 World id 也无法在同一宿主里并存。为了让旧版和重制版可以同装、同场景对照，同时把回滚成本压到最低，实验期使用 `cortico-world-humanlike-remake` 包名与 `humanlike-remake` World id，旧 `humanlike` 保持不动。发布时是否并回原身份另案决定。

**Considered Options**: 同包名并列（装新版即顶掉旧版）；同 id、两套沙箱部署做对照。
