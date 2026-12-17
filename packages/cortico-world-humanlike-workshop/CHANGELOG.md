# CHANGELOG

## 0.1.0

- 初始版本（#22）：`workshop_schema`、`workshop_template`、`workshop_validate` 三个只读工具。
- 与壳共用 `humanlike-playbook-schema` 的常量、实现表与 `validatePack` 入口；草稿目录带词法 + realpath 前缀守卫，
  守卫失败返回稳定错误码（`E_DRAFT_ROOT` / `E_DRAFT_PATH` / `E_DRAFT_NOT_FOUND` 等），只读数据文件，不执行包内代码。
- 未包含：预览（#23）、导出/导入（#24）。
