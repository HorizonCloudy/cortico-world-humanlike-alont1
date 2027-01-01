/**
 * 默认包 corpus 模块的实现入口（#20，原 humanlike-corpus 家族包并入 #117）：四种导入源、BM25 段落召回、口风统计与梗词候选。
 *
 * 实现在 corpus/ 下分文件：
 * - types.ts：数据形状、上限、来源类型、保留期窗口与 id 格式；
 * - store.ts：档案清洗、容量、保留期、按导入者删除与导出、召回；
 * - text.ts：解码、归一化与切段；
 * - local.ts：本地路径守卫与读取；
 * - url.ts：地址判定（按字节）、网址守卫与逐跳抓取；
 * - ffa.ts：FFA 内容包解析与校验；
 * - style.ts / terms.ts：口风统计与梗词挖掘（纯函数，分开）；
 * - settings.ts：面板默认值与读取；
 * - note.ts：当轮附注；
 * - panel.ts：语料维护面板 RPC；
 * - tools.ts：九个工具。
 *
 * 数据只写本模块命名空间
 * （<dataDir>/humanlike-remake/state/humanlike-default/corpus/index.json；旧键 humanlike-corpus/corpus 由壳兜底），
 * 原文绝不写进安装目录（packageDir）。
 * 本票不做：角色卡/世界书/提示词资产导入、API 嵌入、跨设备同步、FFA Hub 流程。
 */
export { CORPUS_IMPLEMENTATIONS } from './corpus/tools.ts';
export { corpusTurnNote } from './corpus/note.ts';
export { CORPUS_PANEL, invokeCorpusPanel } from './corpus/panel.ts';
