import type { PanelGuide } from './panel-runtime.ts'
export const PANEL_GUIDE: PanelGuide = {
  "title": "人味",
  "purpose": "让角色延续自己的兴趣、记得和人聊过的事，并按关系和当下心情说话。",
  "setup": "在扩展卡启用人味。打开养成台，先用轻量闲聊，或选自定义逐项调整。自主生活可能主动唤醒模型。与同类独立扩展同时使用可能重复记录和提醒。八轴情绪、口风学习、主动搭话默认关闭。旧数据迁移只在确认来源并备份后启用一次。",
  "firstUse": "先查看已有状态。新消息头可提供时间；需要精确当前钟点时再用 humanlike_clock_now。想安排提醒时，紧凑工具用 humanlike_mind(action=\"want\")，展开工具用 humanlike_mind_want。",
  "troubleshoot": "提醒未出现时检查静默时段与配额。预览有变化而聊天没变化时，检查宿主是否刷新前缀。卸载前先导出备份并停用扩展。",
  "omit": [
    "affinity.enabled",
    "learn.enabled",
    "life.enabled",
    "clock.enabled",
    "together.enabled",
    "mind.enabled",
    "real.enabled"
  ]
}
