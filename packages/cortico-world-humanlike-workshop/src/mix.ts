/** 工坊手工混搭。预览和确认都从经校验的草稿重建候选，面板不传文件正文。 */
import { isDeepStrictEqual } from 'node:util'
import type { WorkshopPaths } from './config.ts'
import { unsignedExportRefusal } from './bundle-pipeline.ts'
import { messageOf } from './errors.ts'
import { mixReader, mixSourceInfo, readChoices, requireDataDraft } from './mix-source.ts'
import { archiveMixHistory, commitMix, readMixHistory, undoMix } from './mix-history.ts'
import { planMix } from './mix-plan.ts'
import { packBundle } from './pack.ts'

type MixMethod = 'mixSource' | 'mixHistory' | 'mixPreview' | 'mixApply' | 'mixUndo' | 'mixExport' | 'mixArchiveHistory'

export function mixInvoke(
  paths: WorkshopPaths,
  method: MixMethod,
  arg: Record<string, unknown> | undefined,
  author: () => string,
): unknown {
  try {
    if (!arg) throw new Error('请选择草稿。')
    const read = mixReader(paths)
    const draft = read(arg.name)
    if (method === 'mixSource') return mixSourceInfo(draft)
    const ref = { paths, draft: draft.name }
    if (method === 'mixHistory') return readMixHistory(paths, draft.name)
    requireDataDraft(draft, arg.expectedHash)
    if (method === 'mixArchiveHistory') return archiveMixHistory(paths, draft.name, arg.archiveId)
    if (method === 'mixUndo') return undoMix({ ...ref, expectedDigest: draft.hash })
    if (method === 'mixExport') {
      // 含代码 / 脚本 / 界面文件的草稿只能经开发者模式签名打包出去；这里不读密钥、不写文件。
      const refusal = unsignedExportRefusal(draft.files)
      if (refusal !== undefined) return { ok: false, code: 'E_MIX', reason: refusal }
      return packBundle({ files: draft.files, author: author(), outDir: '', dataDir: paths.dataDir, overwrite: false })
    }
    const { preview, files } = planMix(draft, readChoices(arg.sources, read))
    if (method === 'mixPreview') return preview
    if (!preview.previewId || preview.previewId !== arg.previewId) {
      throw new Error(preview.blockers[0] ?? '选择或来源有变化，请重新预览。')
    }
    if (preview.manual.length && arg.reviewed !== true) throw new Error('请先核对人工检查清单。')
    const conflicts = preview.findings.filter(item => item.needsReview).map(item => item.modules)
    if (conflicts.length && !isDeepStrictEqual(arg.keepExclusive, conflicts)) {
      throw new Error('请逐项选择如何处理主动联系冲突。可保留同组互斥的模块，也可返回选源只留一份。')
    }
    return commitMix({ ...ref, beforeDigest: draft.hash, files, mapping: preview.mapping })
  } catch (error) {
    return { ok: false, code: 'E_MIX', reason: messageOf(error) }
  }
}
