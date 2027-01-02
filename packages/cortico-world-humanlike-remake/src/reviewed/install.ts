/**
 * 安装预览：代码文件、API/权限清单、作者、签名与隔离级别选择。
 *
 * 预览只是给人看的决定材料，不做信任判定：签名/信任/哈希由 manifest.ts 与入口守卫
 * 判定，隔离级别由用户在这里选择并按「包 id + 哈希」保存。
 */
import {
  DEFAULT_ISOLATION_LEVEL,
  ISOLATION_OPTIONS,
  isolationNotice,
  riskWarnings,
} from 'humanlike-playbook-schema';
import type {
  FileManifestEntry,
  IsolationLevel,
  IsolationLookup,
  NetworkHostDeclaration,
} from 'humanlike-playbook-schema';

interface InstallPreviewInput {
  readonly packId: string;
  readonly version: string;
  readonly author?: string;
  readonly files: readonly FileManifestEntry[];
  /** 包会调用的 API/权限清单（来自工具绑定与实现核定）。 */
  readonly permissions: readonly string[];
  /** valid：签名有效；unsigned：有代码却没签名；not_required：纯数据包。 */
  readonly signature: 'valid' | 'unsigned' | 'not_required';
  /** new：首次公钥待确认；trusted：已固定；not_required：纯数据包。 */
  readonly trust: 'new' | 'trusted' | 'not_required';
  readonly isolation: IsolationLookup;
  /** 作者推荐的运行时限（#124）：安装预览展示，不强制；实际只取它与用户设置、宿主剩余中的最小值。 */
  readonly recommendedTimeouts?: readonly { readonly moduleId: string; readonly timeoutMs: number }[];
  /** 模块声明的模型与联网能力 + 常驻判定（#124 / #159 P1-3）：安装预览必须醒目列出（壳固定文案，作者不能改写）。 */
  readonly capabilities?: readonly {
    readonly moduleId: string;
    readonly network?: readonly NetworkHostDeclaration[];
    readonly model?: boolean;
    readonly resident?: boolean;
  }[];
}

interface InstallPreview {
  readonly packId: string;
  readonly version: string;
  readonly author?: string;
  readonly codeFiles: readonly FileManifestEntry[];
  readonly scriptFiles: readonly FileManifestEntry[];
  readonly uiFiles: readonly FileManifestEntry[];
  readonly dataFiles: readonly FileManifestEntry[];
  readonly permissions: readonly string[];
  readonly signature: 'valid' | 'unsigned' | 'not_required';
  readonly trust: 'new' | 'trusted' | 'not_required';
  readonly recommendedTimeouts: readonly { readonly moduleId: string; readonly timeoutMs: number }[];
  readonly isolation: {
    readonly level: IsolationLevel;
    readonly defaultLevel: IsolationLevel;
    readonly needsPrompt: boolean;
    readonly changed: boolean;
    readonly options: readonly { readonly level: IsolationLevel; readonly title: string; readonly notice: string }[];
  };
  readonly warnings: readonly string[];
  /** 面板直接显示的全文。 */
  readonly text: string;
}

const shortHash = (hash: string): string => (hash.length <= 12 ? hash : `${hash.slice(0, 12)}…`);

/** 生成安装预览；没有代码/脚本时不需要隔离弹窗，ui 仍走沙箱。 */
export function installPreview(input: InstallPreviewInput): InstallPreview {
  const codeFiles = input.files.filter((file) => file.kind === 'code');
  const scriptFiles = input.files.filter((file) => file.kind === 'script');
  const uiFiles = input.files.filter((file) => file.kind === 'ui');
  const dataFiles = input.files.filter((file) => file.kind === 'data');
  const runnable = [...codeFiles, ...scriptFiles];

  const warnings: string[] = [];
  if (input.signature === 'unsigned' && runnable.length > 0) {
    warnings.push('这个包含代码或脚本但没有作者签名：默认拒绝安装。');
  }
  if (input.trust === 'new' && runnable.length > 0) {
    warnings.push('第一次见到这个包的公钥：确认后会固定它；以后公钥变化会提醒你。');
  }
  if (input.isolation.changed) {
    warnings.push('包内容变了：上次的隔离级别不再适用，需要重新选择。');
  }
  if (uiFiles.length > 0) {
    warnings.push('UI 文件只在 iframe 沙箱里显示（sandbox="allow-scripts"，无 same-origin）。');
  }
  // 壳固定风险警告（#124）：按权限声明与模型/联网声明自动列出，作者不能改写或隐藏。
  const fixedWarnings = riskWarnings({
    permissions: input.permissions,
    modules: (input.capabilities ?? []).map((item) => ({
      id: item.moduleId,
      ...(item.network === undefined ? {} : { network: item.network }),
      ...(item.model === undefined ? {} : { model: item.model }),
      ...(item.resident === undefined ? {} : { resident: item.resident }),
    })),
    hasRunnableCode: runnable.length > 0,
  });
  for (const item of fixedWarnings) {
    if (!warnings.includes(item.text)) warnings.push(item.text);
  }
  const recommendedTimeouts = input.recommendedTimeouts ?? [];

  const signatureText =
    input.signature === 'valid'
      ? '作者签名有效'
      : input.signature === 'not_required'
        ? '不需要（纯数据包）'
        : '无签名';
  const trustText =
    input.trust === 'trusted' ? '已固定' : input.trust === 'new' ? '首次（待确认）' : '不需要（纯数据包）';
  const lines: string[] = [
    `安装预览：${input.packId}@${input.version}`,
    `作者：${input.author?.trim() || '（未填写）'}`,
    `签名：${signatureText}；公钥信任：${trustText}`,
    '',
    '代码文件：',
    ...(codeFiles.length === 0
      ? ['- （无）']
      : codeFiles.map((file) => `- ${file.path}（${file.size} 字节，sha256 ${shortHash(file.sha256)}）`)),
    '脚本文件：',
    ...(scriptFiles.length === 0
      ? ['- （无）']
      : scriptFiles.map((file) => `- ${file.path}（${file.size} 字节，sha256 ${shortHash(file.sha256)}）`)),
    '沙箱 UI 文件：',
    ...(uiFiles.length === 0
      ? ['- （无）']
      : uiFiles.map((file) => `- ${file.path}（只在 iframe 沙箱显示）`)),
    '',
    `API / 权限清单：${input.permissions.length === 0 ? '（无）' : input.permissions.join('、')}`,
    '',
    ...(recommendedTimeouts.length === 0
      ? []
      : [
          `作者建议的运行时限：${recommendedTimeouts
            .map((item) => `${item.moduleId} ${item.timeoutMs} 毫秒`)
            .join('、')}`,
          '（仅作参考，不强制；实际执行取它与你的设置、宿主剩余时间中的最小值，包只能缩短时限。）',
          '',
        ]),
    runnable.length === 0
      ? '隔离级别：不需要（没有代码或脚本）。'
      : [
          `预览时的隔离级别（${input.isolation.level}${input.isolation.needsPrompt ? '，安装时可选择' : '，沿用上次选择'}）：`,
          ...ISOLATION_OPTIONS.map(
            (option) =>
              `- ${option.letter}. ${option.title}：${isolationNotice(option.level)}`,
          ),
        ].join('\n'),
    ...warnings.map((warning) => `注意：${warning}`),
  ];

  return {
    packId: input.packId,
    version: input.version,
    ...(input.author === undefined ? {} : { author: input.author }),
    codeFiles,
    scriptFiles,
    uiFiles,
    dataFiles,
    permissions: input.permissions,
    signature: input.signature,
    trust: input.trust,
    recommendedTimeouts,
    isolation: {
      level: input.isolation.level,
      defaultLevel: DEFAULT_ISOLATION_LEVEL,
      needsPrompt: input.isolation.needsPrompt,
      changed: input.isolation.changed,
      options: ISOLATION_OPTIONS.map((option) => ({
        level: option.level,
        title: option.title,
        notice: option.notice,
      })),
    },
    warnings,
    text: lines.join('\n'),
  };
}
