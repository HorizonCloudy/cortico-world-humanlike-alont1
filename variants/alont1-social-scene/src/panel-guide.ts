import type { PanelGuide } from './panel-runtime.ts'
export const PANEL_GUIDE: PanelGuide = {
  "title": "人味",
  "purpose": "把交情、学习、作息、时间、共同经历、惦记、只读观察、内在情绪、记忆向量与社交画像合在一个扩展。",
  "setup": "【互斥使用提示】人味已内置好感度（affinity）、学习（learn）、作息（life）、时间感（clock）、相处（together）、心事（mind）、现实感知（real）、内在情绪（feeling）、记忆向量（memory）与社交画像（social）。不要同时启用这些对应的独立扩展（cortico-world-<名称>-alont1 或 cortico-world-feeling）。人味只有宿主扩展卡片上的一个总开关，内置模块随总开关与 modules.* 运行。内在情绪、记忆向量与社交画像默认关闭；记忆向量默认纯本地哈希嵌入，社交画像默认只做本地统计，只有显式配置 API/ONNX 或开启 LLM 释义才会联网或加载模型。旧版数据迁移默认关闭，仅确认旧文件属于早期人味且备份后开启；完成后关闭。",
  "firstUse": "先查看已有状态。新消息头可提供时间；需要精确当前钟点时再用 humanlike_clock_now。想安排提醒时，用 humanlike_mind_want 记一件事。",
  "troubleshoot": "模块没有记录不代表离线；提醒要核对配额与静默时段。只读观察依赖当前部署的账本和桌面。【如何卸载】Cortico 要求运行中的 World 必须先在扩展卡片点击「停用」（或关闭启用开关），待状态变为已停用后再点击「卸载」，最后重启进程即可彻底移除。",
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
