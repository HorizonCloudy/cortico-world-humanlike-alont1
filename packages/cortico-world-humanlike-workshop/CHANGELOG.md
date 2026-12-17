# CHANGELOG

## Unreleased

- `workshop_preview`（#23）：`static_prefix` 按开包事实（`always` + `speaker_unknown` + 停用/未授权）
  单独规划，`turn_event` / `tool_receipt` 按本轮事实；只在当轮触发词下挂载的 `static_prefix`
  模块会显式警告「本轮不会进前缀，要等重新开包」。
- 成本按壳实际注入的文本估算：每段 `trim()`，`static_prefix` / `turn_event` 以 `\n\n` 连接；
  `tool_receipt` 只计提示词正文，工具返回正文未计入；每条成本都显示字节数，便于复算。
- 共享包成为单一来源：`SkipReason` 中文文案、`normalizePath`、`BYTES_PER_TOKEN` 与
  通道 → 投递方式映射都由 `humanlike-playbook-schema` 提供；工坊从共享包取，不再本地复制。
- 包级 `always` 用判别联合区分「模块」与「常驻导航」，不再用哨兵字符串。
- `workshop_validate` 与 `workshop_preview` 共用 `failureText` 与包输入读取；两个工具的 schema
  各自新建包输入形状，不共享嵌套对象。
- 未包含：导出/导入（#24）。

## 0.1.0

- 初始版本（#22）：`workshop_schema`、`workshop_template`、`workshop_validate` 三个只读工具。
- 与壳共用 `humanlike-playbook-schema` 的常量、实现表与 `validatePack` 入口；草稿目录带词法 + realpath 前缀守卫，
  守卫失败返回稳定错误码（`E_DRAFT_ROOT` / `E_DRAFT_PATH` / `E_DRAFT_NOT_FOUND` 等），只读数据文件，不执行包内代码。
- 未包含：预览（#23）、导出/导入（#24）。
