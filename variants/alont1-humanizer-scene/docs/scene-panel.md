# 情景设置面板

参考项目：[dsh-agents-editor](https://github.com/wonderandyou/dsh-agents-editor)（MIT）。它把上千行的 `AGENTS.md` 拆成「规则模块」：分组清单、逐项启停、字节预算、草稿与真实文件单向流动、应用前二次确认并自动备份、未保存保护。

本分支把同样的节奏用在自己的配置项上：

## 和参考项目的对应关系

| dsh-agents-editor | 本面板 |
|---|---|
| `## N. 标题` 规则条目 | `SceneCard` / `SceneItem`：按使用情景分组的配置项 |
| 铁律 / 星标 / 普通 分组 | 每个分支自己的情景卡（起步、模型、容量、回捞、隐私…） |
| `rules.json` 数据源 | `scene-draft.json` 草稿 |
| `AGENTS.md` 真实文件 | 宿主配置组（`world:humanlike.*`） |
| 「应用到真实文件」 | 「应用到配置」，经宿主 `setConfig` |
| 写前备份 `backup/` | `scene-backups.json`（保留最近 20 次） |
| 字节预算 65,536 | 各项的 `min/max/unit` 与提示词字符预算 |
| 未保存保护 | 未应用计数 + 差异预览 + 二次确认 |

## 数据流

```
面板控件 ──改──> 本地草稿（内存）──800ms 防抖──> scene-draft.json
                                             │
                                    点「应用到配置」
                                             │
                                             v
                         scene-backups.json（旧值）  +  宿主配置组
```

不点「应用到配置」，真实配置不会变。

## 安全边界

- 面板不联网、不调模型，只读写本机文件。
- 只通过宿主提供的 `setConfig(groupId, values)` 写配置；没有这个能力时明确提示手改。
- 高风险项（隐私开关、自动拨轴、情绪改关系分等）在应用前单独再确认一次。
- 标「需重启」的项写入后仍需重启 World 才生效。
- 服务密钥只填 secret 名，值永远不经过面板或草稿。

## 新增一个分支

1. 复制 `src/console/scene-panel.ts`（通用，不用改）。
2. 写 `src/console/scene-spec.ts` 的 `SCENE_SPEC`：卡片 + 配置键 + 控件。
3. `client.ts` 加 tab 并调用 `renderSceneTab()`。
4. `studio.ts` 的 `sceneAction` 负责草稿/备份（通用逻辑）。
5. `test/scene.test.ts` 会自动校验：键存在于默认配置、分组已注册、无重复。
