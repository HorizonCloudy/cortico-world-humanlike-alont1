/**
 * workshop_pack：分发用的打包。
 *
 * 与 workshop_export 共用同一条管线（bundle-pipeline.ts），区别只在定制：
 * - pack 只写一个固定命名的分发文件 `<id>-<version>.humanlike.json`：outDir 是目录，
 *   省略时用导出目录；
 * - 回执除清单哈希与字节数外，还给一份未绑定能力清单。
 *
 * 未绑定能力是「声明了，但共享表里没有对应绑定方」的项：工具实现不在共享预审表、
 * 实现其实是附注提供者（不能当工具绑）、面板键没有任何读取方。它们是给分发者的提示，
 * 不是校验失败：包能不能装仍由共享校验器决定。
 *
 * 注意：packBundle 只在包已通过 validatePack 之后才调用 unboundCapabilities，
 * 而 validatePack 已经拒绝未知实现与附注提供者，所以经工具回执只能看到 panel_key。
 * 另外两类保留给直接调用本 API 的调用方（例如未来放宽预审表），由单元测试覆盖。
 */
import { parse } from 'yaml'
import {
  BUILTIN_IMPLEMENTATIONS,
  BUILTIN_TURN_NOTE_PROVIDERS,
  PACK_IMPLEMENTATION,
  isToolBinding,
  panelDependencies,
  panelEntries,
} from 'humanlike-playbook-schema'
import type { ModuleManifest, PackFile, Playbook } from 'humanlike-playbook-schema'
import {
  compareCodePoints,
  cancelledFailure,
  type BundleFailure,
} from './bundle.ts'
import {
  prepareBundle,
  resolveBundleTarget,
} from './bundle-pipeline.ts'
import { writeAtomically } from './bundle-files.ts'
import { findFile } from './pack-files.ts'
import type { PackMeta } from './pack-meta.ts'

/** 分发文件的固定名字：包身份来自清单，不由调用方拼。 */
export const packFileName = (id: string, version: string): string =>
  `${id}-${version}.humanlike.json`

/**
 * 壳自己直接读取的面板键（不经过模块 enabledBy）。
 *
 * 来源：packages/cortico-world-humanlike-remake/src/panel-settings.ts 的
 * PANEL_SETTING_KEYS。工坊与壳零运行时 import，所以这里按同一口径列一份；
 * 漏一个就会把壳真实读取的键误报成「未绑定」。
 */
export const SHELL_PANEL_KEYS: readonly string[] = [
  'preset',
  'rpBoost',
  'customPrompt',
  'migrateLegacyData',
  'compactTools',
  'costPreview',
]

/**
 * 一条未绑定能力。id 不是一个字符串承载两类：工具用 module/tool 两段，
 * 面板键用 key，回执时由 unboundLabel 统一显示。
 */
export type UnboundCapability =
  | {
      readonly kind: 'tool_implementation'
      readonly module: string
      readonly tool: string
      readonly implementation: string
      readonly reason: string
    }
  | {
      readonly kind: 'turn_note_provider'
      readonly module: string
      readonly tool: string
      readonly implementation: string
      readonly reason: string
    }
  | {
      readonly kind: 'panel_key'
      readonly key: string
      readonly reason: string
    }

/** 回执里显示的一条定位串：工具是 module/tool，面板键是键名。 */
export function unboundLabel(item: UnboundCapability): string {
  return item.kind === 'panel_key' ? item.key : `${item.module}/${item.tool}`
}

const sortKeyOf = (item: UnboundCapability): string => unboundLabel(item)

/**
 * 未绑定能力清单（纯函数，不读磁盘）：
 * - `tool_implementation`：工具绑定的实现在共享预审表里没有；
 * - `turn_note_provider`：实现是附注提供者，不是工具，绑进 module.tools 永远跑不起来；
 * - `panel_key`：面板键没有读取方（没有模块 enabledBy 它、没有其它面板字段 dependsOn 它，
 *   也不是壳自己直接读取的键）。
 * 按 kind、定位串的码点排序，同一份包永远同一顺序。
 */
export function unboundCapabilities(
  playbook: Playbook,
  modules: readonly ModuleManifest[],
  files: readonly PackFile[],
): UnboundCapability[] {
  const items: UnboundCapability[] = []

  for (const module of modules) {
    for (const tool of module.tools) {
      // 声明式工具（#54）不绑定实现：没有实现可核对，动作与模板已由共享校验器把关。
      if (!isToolBinding(tool)) continue;
      // 包自带实现：绑的是本模块 code 入口的 run，宿主能绑，不算未绑定能力。
      const packOwn = tool.implementation === PACK_IMPLEMENTATION && module.code !== undefined;
      if (BUILTIN_TURN_NOTE_PROVIDERS.has(tool.implementation)) {
        items.push({
          kind: 'turn_note_provider',
          module: module.id,
          tool: tool.id,
          implementation: tool.implementation,
          reason: `实现 ${tool.implementation} 是附注提供者，不是工具，不能绑进 module.tools`,
        })
      } else if (!packOwn && !BUILTIN_IMPLEMENTATIONS.has(tool.implementation)) {
        items.push({
          kind: 'tool_implementation',
          module: module.id,
          tool: tool.id,
          implementation: tool.implementation,
          reason:
            tool.implementation === PACK_IMPLEMENTATION
              ? `${PACK_IMPLEMENTATION} 要本模块声明 code 入口，现在没有`
              : `实现 ${tool.implementation} 不在共享预审表，宿主无从绑定`,
        })
      }
    }
  }

  if (playbook.panel !== undefined) {
    const panelFile = findFile(files, playbook.panel)
    const readers = new Set<string>(SHELL_PANEL_KEYS)
    for (const module of modules) {
      if (module.enabledBy !== undefined) readers.add(module.enabledBy)
      // reads 也是读取方：模块正文用 {{panel.x}} 读它，不算没人用。
      for (const key of module.reads ?? []) readers.add(key)
    }
    let entries: ReturnType<typeof panelEntries> = []
    if (panelFile !== undefined) {
      try {
        entries = panelEntries(parse(panelFile.text))
      } catch {
        // 面板坏 YAML 已由共享校验器报过；这里不重复报，也不猜。
      }
    }
    for (const dependency of panelDependencies(entries ?? [])) readers.add(dependency)
    for (const { key } of entries ?? []) {
      if (readers.has(key)) continue
      items.push({
        kind: 'panel_key',
        key,
        reason: '面板键没有读取方（没有模块 enabledBy 它，也没有其它面板字段或壳依赖它）',
      })
    }
  }

  return items.sort((a, b) => {
    if (a.kind !== b.kind) return compareCodePoints(a.kind, b.kind)
    return compareCodePoints(sortKeyOf(a), sortKeyOf(b))
  })
}

export interface PackOptions {
  readonly files: readonly PackFile[]
  /** 制作者身份；空字符串表示没填，打包前明确拒绝而不是编造一个。 */
  readonly author: string
  /**
   * 目标目录（不是文件）：空 = 导出目录；相对路径按导出目录解析；
   * 绝对路径视为用户明确给定（目录必须已存在）。
   */
  readonly outDir: string
  readonly overwrite: boolean
  readonly dataDir: string
  readonly signal?: AbortSignal
}

export interface PackSuccess {
  readonly ok: true
  readonly id: string
  readonly version: string
  /** 实际写出的分发文件绝对路径（固定命名）。 */
  readonly file: string
  /** 清单 sha256。 */
  readonly digest: string
  /** 分发文件的 UTF-8 字节数。 */
  readonly bytes: number
  readonly formatVersion: number
  readonly files: number
  /** 包元信息；制作者身份在 meta.author，不另开重复字段。 */
  readonly meta: PackMeta
  readonly unbound: readonly UnboundCapability[]
}

export type PackResult = PackSuccess | BundleFailure

/**
 * 打包：准备包（校验、署名、组 bundle）→ 解析目标目录 → 固定命名落盘。
 * 任何一步失败都不留下半份文件或空目录。
 */
export function packBundle(options: PackOptions): PackResult {
  if (options.signal?.aborted) return cancelledFailure()

  const preparedResult = prepareBundle({
    files: options.files,
    author: options.author,
    action: '打包',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!preparedResult.ok) return preparedResult
  const { prepared } = preparedResult

  const target = resolveBundleTarget({
    dataDir: options.dataDir,
    out: options.outDir,
    mode: 'directory',
    fileName: packFileName(prepared.bundle.pack.id, prepared.bundle.pack.version),
    overwrite: options.overwrite,
    label: '分发文件',
  })
  if (!target.ok) return target

  if (options.signal?.aborted) return target.fail(cancelledFailure())

  const writeProblem = writeAtomically(target.path, prepared.text, options.overwrite)
  if (writeProblem !== undefined) return target.fail(writeProblem)

  return {
    ok: true,
    id: prepared.bundle.pack.id,
    version: prepared.bundle.pack.version,
    file: target.path,
    digest: prepared.bundle.manifest.digest,
    bytes: prepared.bytes,
    formatVersion: prepared.bundle.formatVersion,
    files: prepared.bundle.files.length,
    meta: prepared.meta,
    unbound: unboundCapabilities(prepared.playbook, prepared.modules, prepared.files),
  }
}
