# 人味正式版发布

每个正式版同时维护 [npm](https://www.npmjs.com/package/cortico-world-humanlike-alont1) 和 [GitHub Releases](https://github.com/alont123/cortico-world-humanlike-alont1/releases)。两边使用同一个版本号、同一份源代码和同一个安装包。

1. 从最新的 main 准备公开源码。更新 package.json、变更记录和升级说明。检查包内容，排除本机配置、对话数据和授权信息。
2. 用锁文件安装依赖，运行类型检查、测试和扩展清单生成。核对控制台产物和 describe.json，在干净目录试装打好的包。
3. 提交公开源码，等待 main 的 CI 通过。用对应提交创建 vX.Y.Z 标签。开发包以包名加版本号为顶层目录，包含该提交的所有跟踪文件，仅排除 .github 目录。
4. 向 npm 发布已试装的 .tgz。GitHub 正式 Release 附上同一个 .tgz、开发包 -dev.zip、升级说明和 SHA-256。已有一边发布成功时先核对版本和文件，只补缺失的部分。
5. 在发布提交上用 Python 3.9 以上版本执行以下检查，再向使用者确认发布完成。

```sh
python3 .github/verify-release.py
```

检查会读取公开的 npm、GitHub 和 Git 信息，对照 main、标签、两个平台的最新正式版和下载文件。只在当前正式版发布时运行。后续 main 开始新开发后，提交不同会让检查报错。

## 两个 World 的版本

- 重制的两个 World（remake 与 workshop）必须同版本发布，彼此一致并与根包版本分开编号。2026-12-25 核对：根包 0.9.12，两个 World 同为 0.2.1。
- 发布任一 World 前，发版人从仓库根目录运行 `pnpm gate --all`。工坊套件中的 `paired-worlds.test.ts` 在同一进程加载两个源码入口，核对实际登记的包版本和 schema 版本，并调用双方的 `preflight`。任一不一致就暂停发版。再将同批两个安装包放入干净实例，重启后确认能同时启用。单包试装不能替代这一步。
- 宿主版本登记表只增不减。替换文件后不重启，实例仍报旧版本，重启后再核对。
