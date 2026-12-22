/**
 * humanlike-corpus 的九个工具。
 *
 * - corpus_import_local / import_url / import_paste / import_ffa：四种导入源，
 *   同一骨架（runImport：准备草稿 → 打开写路径 → 清理保留期 → 核容量 → 提交）；
 *   原文只写本机数据目录，不写安装目录。
 * - corpus_recall：BM25 段落召回（复用共享 bm25）；corpus_stats：口风派生统计；
 *   corpus_terms：梗词候选；corpus_export：导出（含原文，A 级，只导出自己导入的）。
 * - corpus_forget：按来源删除或清空自己的导入（C 级，每次单独确认），删除后不可检索。
 *
 * 身份与场景只从当轮事实取；网址导入与 learn 同一核对口径：
 * 当前会话的私人原话不放进请求。零模型调用。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../../registry.ts';
import { messageOf } from '../../util.ts';
import { deletionRefusals } from '../../data-plane.ts';
import {
  ImplementationArgError,
  argText,
  clampText,
  conversationKeyOf,
  nowOf,
  permissionsOf,
  privateLeakOf,
} from '../shared.ts';
import { CorpusImportError } from './text.ts';
import { readLocalText, type LocalRead } from './local.ts';
import { fetchCorpusUrl, maskedUrl, type FetchedText } from './url.ts';
import { parseFfaBundle, verifyFfaSha } from './ffa.ts';
import {
  corpusInScope,
  deleteAll,
  deleteSource,
  exportBundleOf,
  importText,
  ownsSource,
  paragraphsOf,
  prunedAnything,
  recallOf,
  requireCorpus,
  saveCorpus,
  sourceById,
  sourceDataScopeOf,
  sweepRetention,
  tagLegacyScopes,
  visibleCorpus,
  type ImportOutcome,
  type PruneReport,
} from './store.ts';
import { auditExport, decideEntry, manifestOf, moduleScopeOf, type ModuleScope } from '../scope-bridge.ts';
import { renderStats, styleStatsOf } from './style.ts';
import { mineTerms, renderTerms } from './terms.ts';
import { retentionOf, sharedOf as sharedFrom } from './settings.ts';
import {
  MAX_IMPORT_BYTES,
  RECALL_K,
  RECALL_MAX,
  SNIPPET_MAX,
  TERMS_LIMIT,
  TERMS_MAX,
  retentionWindow,
  type CorpusData,
  type CorpusOwner,
  type CorpusSourceKind,
} from './types.ts';

/* ── 当轮事实与面板参数 ──────────────────────────────────────── */

function integerOf(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ImplementationArgError(`${name} 必须是整数`);
  }
  if (value < min || value > max) throw new ImplementationArgError(`${name} 必须在 ${min}–${max} 之间`);
  return value;
}

function titleOf(value: unknown): string {
  return clampText(typeof value === 'string' ? value : '', 60);
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** 保留期窗口：工具、附注与面板同一口径。 */
const windowOf = (ctx: ImplementationContext) =>
  retentionWindow(nowOf(ctx.now).getTime(), retentionOf(ctx.panel));

/** 当轮的五词作用域：位置来自发送者键，主体只认唯一发言人。 */
function scopeOf(ctx: ImplementationContext): ModuleScope {
  return moduleScopeOf({
    ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
    sessionId: ctx.sessionId,
    senderKeys: ctx.senderKeys,
    speakerIds: ctx.speakerIds,
    triggers: ctx.triggers,
    now: nowOf(ctx.now).getTime(),
  });
}

/** 同包共享开关：数据层的显式开关，缺省关。 */
function sharedOf(ctx: ImplementationContext): boolean {
  return sharedFrom(ctx.panel);
}

/**
 * 导入/删除者的身份：谈话键 + 可确定的发言人。
 * 没有发送者键时无法判定作用域，调用方必须拒绝（fail-closed）。
 */
function ownerOf(ctx: ImplementationContext): CorpusOwner | undefined {
  if (ctx.senderKeys.size === 0) return undefined;
  const person = ctx.speakerIds.size === 1 ? [...ctx.speakerIds][0] : undefined;
  return {
    conversation: conversationKeyOf(ctx.senderKeys, ctx.sessionId),
    ...(person === undefined ? {} : { person }),
  };
}

const NO_OWNER = '无法确定当前会话/发言人：拒绝读写这份共享语料。';

/* ── 读路径与写路径 ─────────────────────────────────────────── */

/** 读路径的统一开场：按作用域裁剪的可见视图 + 旧档说明。四个只读工具都用它，不各写一遍。 */
function openForRead(
  ctx: ImplementationContext,
  shared = sharedOf(ctx),
): { data: CorpusData; note: string; scope: ModuleScope } {
  const archive = requireCorpus(ctx.state);
  const scope = scopeOf(ctx);
  return {
    data: corpusInScope(visibleCorpus(archive.data, windowOf(ctx)), scope, shared),
    note:
      (archive.discarded === undefined ? '' : `（旧档已丢弃：${archive.discarded}）`) +
      (shared ? '（同包共享已开：只共享不带主体的包级/群级语料）' : ''),
    scope,
  };
}

/** 旧档就地加标签前的备份名：只写一次，不覆盖更早的备份。 */
export const CORPUS_LEGACY_BACKUP = 'index.pre-scope-backup';

type WriteOpen =
  | { readonly ok: true; readonly data: CorpusData; readonly now: number; readonly scope: ModuleScope }
  | { readonly ok: false; readonly text: string };

/**
 * 写路径的统一开场：旧档版本不符时保留原档并拒绝写入，
 * 不拿清洗后的空档覆盖它，直到用户备份/处理旧档。
 * 旧档（来源没有 scope）在这里就地加标签：先备份原档，只增字段，不改 owner，
 * 面板里删掉 scope 字段即可撤销。
 */
function openForWrite(ctx: ImplementationContext): WriteOpen {
  const archive = requireCorpus(ctx.state);
  if (archive.discarded !== undefined) {
    return {
      ok: false,
      text: `旧档不可用（${archive.discarded}）：已保留原档并拒绝写入。先备份并处理旧档（或升级壳）再试。`,
    };
  }
  const scope = scopeOf(ctx);
  const data = archive.data;
  if (data.sources.some((source) => source.scope === undefined)) {
    if (ctx.state?.read(CORPUS_LEGACY_BACKUP) === undefined) {
      ctx.state?.write(CORPUS_LEGACY_BACKUP, archive.data);
    }
    tagLegacyScopes(data, scope.pack);
  }
  return { ok: true, data, now: nowOf(ctx.now).getTime(), scope };
}

function sweepText(report: PruneReport): string {
  const total = report.sources + report.paragraphs + report.tombstones;
  return total === 0
    ? ''
    : `（顺带清理了超期数据：来源 ${report.sources}、段落 ${report.paragraphs}、墓碑 ${report.tombstones}）`;
}

/* ── 四种导入源：同一骨架 ───────────────────────────────────── */

interface ImportDraft {
  readonly kind: CorpusSourceKind;
  readonly label: string;
  readonly origin: string;
  readonly format: string;
  readonly bytes: number;
  readonly text: string;
}

type ImportPreparation = { readonly draft: ImportDraft } | { readonly failure: string };

type SuccessfulImport = Extract<ImportOutcome, { ok: true }>;

/** 导入回执：成功说清新来源与段数。失败分支在 runImport 里，不在这里。 */
function importReceipt(outcome: SuccessfulImport, swept: PruneReport): ImplementationResult {
  return {
    text:
      `导入了来源 ${outcome.source.id}「${outcome.source.label}」（${outcome.paragraphs} 段、${outcome.source.chars} 字）。` +
      `原文只存在本机数据目录，不写进安装目录。${sweepText(swept)}`,
  };
}

/** 参数之外的预期失败：转成失败回执，不按「结果未知」处理。 */
function failed(text: string): ImplementationResult {
  return { text, failed: true };
}

/**
 * 导入的提交段：先清理保留期、再按清理后的现状核容量，最后落盘并回执。
 * 清理是维护而不是这次导入的副作用：导入失败但确实清理过时也保存清理结果。
 */
function commitImport(
  ctx: ImplementationContext,
  data: CorpusData,
  now: number,
  owner: CorpusOwner,
  draft: ImportDraft,
): ImplementationResult {
  const swept = sweepRetention(data, windowOf(ctx));
  const outcome = importText(data, { ...draft, at: now, owner });
  if (!outcome.ok) {
    if (prunedAnything(swept)) saveCorpus(ctx, data);
    return failed(`${outcome.text}${sweepText(swept)}`);
  }
  saveCorpus(ctx, data);
  return importReceipt(outcome, swept);
}

/**
 * 四种导入源共用的一条流水线：
 * 准备草稿（读文件/抓网址/校验 FFA）→ 定作用域 → 打开写路径 → 提交。
 */
async function runImport(
  ctx: ImplementationContext,
  prepare: () => Promise<ImportPreparation> | ImportPreparation,
): Promise<ImplementationResult> {
  let prepared: ImportPreparation;
  try {
    prepared = await prepare();
  } catch (error) {
    if (error instanceof ImplementationArgError) throw error;
    if (error instanceof CorpusImportError) return failed(`导入失败：${error.message}`);
    return failed(`导入失败：${messageOf(error)}`);
  }
  if ('failure' in prepared) return failed(prepared.failure);
  const owner = ownerOf(ctx);
  if (owner === undefined) return failed(NO_OWNER);
  const opened = openForWrite(ctx);
  if (!opened.ok) return failed(opened.text);
  return commitImport(ctx, opened.data, opened.now, owner, prepared.draft);
}

/** 格式标签只作展示：从文件名推，不参与解析。 */
function formatOf(name: string): string {
  const lower = name.toLowerCase();
  if (/\.(jsonl|ndjson)$/.test(lower)) return 'jsonl';
  if (/\.json$/.test(lower)) return 'json';
  if (/\.csv$/.test(lower)) return 'csv';
  if (/\.(md|markdown)$/.test(lower)) return 'markdown';
  if (/\.ya?ml$/.test(lower)) return 'yaml';
  return 'text';
}

export const CORPUS_IMPORT_PASTE: RegisteredImplementation = {
  id: 'builtin.corpus_import_paste',
  description:
    '把用户粘贴的文本导入本地语料库（B 级）。原文只写本机数据目录，不写安装目录；导入后可被 BM25 召回、统计与梗词挖掘。',
  permissions: permissionsOf('builtin.corpus_import_paste'),
  async run(args, ctx): Promise<ImplementationResult> {
    const text = typeof args['text'] === 'string' ? args['text'] : '';
    if (text.trim() === '') throw new ImplementationArgError('text 不能为空');
    const title = titleOf(args['title']);
    return runImport(ctx, () => ({
      draft: {
        kind: 'paste',
        label: title === '' ? '粘贴的语料' : title,
        origin: '粘贴',
        format: 'text',
        bytes: byteLength(text),
        text,
      },
    }));
  },
};

export const CORPUS_IMPORT_LOCAL: RegisteredImplementation = {
  id: 'builtin.corpus_import_local',
  description:
    '导入用户指定路径的本地文本文件（C 级）。只接受绝对路径与普通文件；相对路径、目录、二进制与超大文件一律拒绝。原文只写本机数据目录。',
  permissions: permissionsOf('builtin.corpus_import_local'),
  async run(args, ctx): Promise<ImplementationResult> {
    return runImport(ctx, async () => {
      let read: LocalRead;
      try {
        read = await readLocalText(args['path']);
      } catch (error) {
        if (error instanceof ImplementationArgError) throw error;
        return { failure: `本地导入失败：${messageOf(error)}` };
      }
      const title = titleOf(args['title']);
      return {
        draft: {
          kind: 'local',
          label: title === '' ? read.name : title,
          origin: read.name,
          format: formatOf(read.name),
          bytes: read.bytes,
          text: read.text,
        },
      };
    });
  },
};

export const CORPUS_IMPORT_URL: RegisteredImplementation = {
  id: 'builtin.corpus_import_url',
  description:
    '从 http/https 公网地址导入文本（B 级联网）。只用自己的网络端口；拒绝内网与 localhost，逐跳复核重定向，带超时与字节上限，不重试；绝不把当前会话的私人原话放进请求。',
  permissions: permissionsOf('builtin.corpus_import_url'),
  async run(args, ctx): Promise<ImplementationResult> {
    return runImport(ctx, async () => {
      const raw = argText(args['url']);
      if (raw === '') throw new ImplementationArgError('url 不能为空');
      // 与 learn 同一核对口径：无法核对也拒绝，而不是跳过核对。
      const leak = privateLeakOf(ctx, raw);
      if (leak !== undefined) return { failure: leak };
      const port = ctx.fetch;
      if (port === undefined) {
        return { failure: '网址导入在当前入口不可用：没有网络端口，未发出任何请求。' };
      }
      let fetched: FetchedText;
      try {
        fetched = await fetchCorpusUrl(raw, {
          port,
          ...(ctx.resolveHost === undefined ? {} : { resolve: ctx.resolveHost }),
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        });
      } catch (error) {
        if (error instanceof ImplementationArgError) throw error;
        if (error instanceof CorpusImportError) return { failure: `网址导入失败：${error.message}` };
        return { failure: `网址导入失败：${messageOf(error)}。只试了一次，没有重试。` };
      }
      const finalUrl = new URL(fetched.finalUrl);
      const title = titleOf(args['title']);
      return {
        draft: {
          kind: 'url',
          label: title === '' ? finalUrl.host : title,
          origin: maskedUrl(finalUrl),
          format: formatOf(finalUrl.pathname),
          bytes: fetched.bytes,
          text: fetched.text,
        },
      };
    });
  },
};

export const CORPUS_IMPORT_FFA: RegisteredImplementation = {
  id: 'builtin.corpus_import_ffa',
  description:
    '导入 FFA 内容包（JSON 信封）：给本地文件路径、直接粘贴 JSON，或内容服务上的相对路径，三选一。只取文本内容；service 用已保存的 FFA 安装凭据请求配置的服务基址，凭据不进回执；信封带 SHA-256 时校验，不符就拒绝。',
  permissions: permissionsOf('builtin.corpus_import_ffa'),
  async run(args, ctx): Promise<ImplementationResult> {
    return runImport(ctx, async () => {
      const hasPath = typeof args['path'] === 'string' && args['path'].trim() !== '';
      const hasJson = typeof args['json'] === 'string' && args['json'].trim() !== '';
      const hasService = typeof args['service'] === 'string' && args['service'].trim() !== '';
      if ([hasPath, hasJson, hasService].filter(Boolean).length !== 1) {
        throw new ImplementationArgError('path、json 与 service 必须给且只给一个');
      }
      let raw: string;
      let bytes: number;
      let originName: string;
      if (hasPath) {
        let read: LocalRead;
        try {
          read = await readLocalText(args['path']);
        } catch (error) {
          if (error instanceof ImplementationArgError) throw error;
          return { failure: `FFA 导入失败：${messageOf(error)}` };
        }
        raw = read.text;
        bytes = read.bytes;
        originName = read.name;
      } else if (hasService) {
        const servicePath = (args['service'] as string).trim();
        // 与网址导入同一核对口径：不把当前会话的私人原话放进请求。
        const leak = privateLeakOf(ctx, servicePath);
        if (leak !== undefined) return { failure: leak };
        const port = ctx.serviceFetch;
        if (port === undefined) {
          return { failure: 'FFA 服务导入在当前入口不可用：没有内容服务端口，未发出任何请求。' };
        }
        let reply: Awaited<ReturnType<typeof port>>;
        try {
          reply = await port(servicePath);
        } catch (error) {
          return { failure: `FFA 服务导入失败：${messageOf(error)}` };
        }
        if (!reply.ok) {
          return { failure: `FFA 服务导入失败：HTTP ${reply.status}。` };
        }
        raw = reply.text;
        bytes = byteLength(raw);
        originName = `服务 ${servicePath}`;
      } else {
        raw = args['json'] as string;
        bytes = byteLength(raw);
        originName = '粘贴的 FFA 内容包';
      }
      if (bytes > MAX_IMPORT_BYTES) {
        return { failure: `FFA 内容包 ${bytes} 字节，超过单次导入上限 ${MAX_IMPORT_BYTES}。` };
      }
      let bundle: ReturnType<typeof parseFfaBundle>;
      try {
        bundle = parseFfaBundle(raw);
        verifyFfaSha(bundle.text, bundle.sha256);
      } catch (error) {
        return { failure: `FFA 导入失败：${messageOf(error)}` };
      }
      const title = titleOf(args['title']);
      return {
        draft: {
          kind: 'ffa',
          label: title !== '' ? title : bundle.title ?? originName,
          origin: bundle.origin,
          format: 'ffa',
          bytes,
          text: bundle.text,
        },
      };
    });
  },
};

/* ── 只读：召回、统计、梗词、导出 ─────────────────────────────── */

function sourceLine(data: CorpusData): string {
  return data.sources.length === 0 ? '无' : data.sources.map((source) => source.id).join('、');
}

export const CORPUS_RECALL: RegisteredImplementation = {
  id: 'builtin.corpus_recall',
  description:
    '在本地语料库里按关键词做 BM25 段落召回（A 级只读）。不联网、不调模型；返回命中片段与来源标题，最多 k 段。',
  permissions: permissionsOf('builtin.corpus_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const query = argText(args['query']);
    if (query === '') throw new ImplementationArgError('query 不能为空');
    const k = integerOf(args['k'], 'k', 1, RECALL_MAX, RECALL_K);
    const { data, note } = openForRead(ctx);
    if (data.paragraphs.length === 0) {
      return {
        text: `语料库还是空的：先导入语料再召回。不假装记得，也不编细节。${note}`,
      };
    }
    const hits = recallOf(data, query, k);
    if (hits.length === 0) {
      return {
        text: `没有命中：本地语料库里没有与「${query}」相关的段落（共 ${data.paragraphs.length} 段）。不假装记得，也不编细节。${note}`,
      };
    }
    return {
      text:
        [
          `本地语料召回（${hits.length}/${data.paragraphs.length} 段；不联网）：`,
          ...hits.map(
            (hit) =>
              `- [${hit.paragraph.id}] ${hit.paragraph.title}：${clampText(hit.paragraph.text, SNIPPET_MAX)}`,
          ),
        ].join('\n') + note,
    };
  },
};

export const CORPUS_STATS: RegisteredImplementation = {
  id: 'builtin.corpus_stats',
  description:
    '语料库的口风派生统计（A 级只读）：句长、标点比例、句尾语气词、口头语、emoji 密度、用字多样度。只给数字，不返回原文。',
  permissions: permissionsOf('builtin.corpus_stats'),
  async run(args, ctx): Promise<ImplementationResult> {
    const sourceId = argText(args['source']);
    const { data, note } = openForRead(ctx);
    if (sourceId !== '' && sourceById(data, sourceId) === undefined) {
      return failed(`没有来源 [${sourceId}]（现有：${sourceLine(data)}）；也可能已超期清理。`);
    }
    const paragraphs = paragraphsOf(data, sourceId === '' ? undefined : sourceId);
    return { text: `${renderStats(styleStatsOf(paragraphs.map((paragraph) => paragraph.text)))}${note}` };
  },
};

export const CORPUS_TERMS: RegisteredImplementation = {
  id: 'builtin.corpus_terms',
  description:
    '从语料里挖梗词候选（A 级只读）：中文 2–4 字 n-gram 与拉丁词，按频次、点互信息与左右邻字熵排序。只是候选，不是结论。',
  permissions: permissionsOf('builtin.corpus_terms'),
  async run(args, ctx): Promise<ImplementationResult> {
    const query = argText(args['query']);
    const k = integerOf(args['k'], 'k', 1, TERMS_MAX, TERMS_LIMIT);
    const { data, note } = openForRead(ctx);
    const matched =
      query === ''
        ? data.paragraphs
        : data.paragraphs.filter((paragraph) => paragraph.text.includes(query));
    const terms = mineTerms(matched.map((paragraph) => paragraph.text), { limit: k });
    return {
      text: `${renderTerms(terms, {
        matched: matched.length,
        total: data.paragraphs.length,
        ...(query === '' ? {} : { query }),
      })}${note}`,
    };
  },
};

export const CORPUS_EXPORT: RegisteredImplementation = {
  id: 'builtin.corpus_export',
  description:
    '导出本地语料库（A 级只读，含原文）为 JSON：可按来源导出或全部导出，只含自己导入的部分。只读本机数据目录，不联网。',
  permissions: permissionsOf('builtin.corpus_export'),
  async run(args, ctx): Promise<ImplementationResult> {
    const sourceId = argText(args['source']);
    const owner = ownerOf(ctx);
    if (owner === undefined) return failed(NO_OWNER);
    const scope = scopeOf(ctx);
    const archive = requireCorpus(ctx.state);
    const note = archive.discarded === undefined ? '' : `（旧档已丢弃：${archive.discarded}）`;
    // 导出永不用共享开关：只在当前作用域、且只能是自己导入的部分。
    const data = corpusInScope(visibleCorpus(archive.data, windowOf(ctx)), scope, false);
    const outcome = exportBundleOf(data, sourceId === '' ? undefined : sourceId, nowOf(ctx.now), owner);
    if (outcome.kind === 'missing') {
      return failed(`没有来源 [${sourceId}]（现有：${sourceLine(data)}）；也可能已超期清理。${note}`);
    }
    if (outcome.kind === 'denied') {
      return failed(`来源 [${sourceId}] 不是你导入的：只能导出自己导入的部分。`);
    }
    if (outcome.kind === 'empty') {
      return failed(`你没有导入过语料：没有可导出的。面板可以查看全库。${note}`);
    }
    const now = nowOf(ctx.now).getTime();
    const sections = [
      { name: 'sources', count: outcome.bundle.sources.length },
      { name: 'paragraphs', count: outcome.bundle.paragraphs.length },
    ];
    const manifest = manifestOf({
      now,
      operator: owner.person ?? 'system',
      operatorPack: scope.pack,
      scope: scope.request,
      sections,
    });
    const payload = {
      ...outcome.bundle,
      scope: scope.request,
      ...(manifest.ok ? { manifest: manifest.manifest } : {}),
    };
    if (manifest.ok) {
      auditExport(scope, { scope: scope.request, sections, confirmedPack: false });
    }
    return { text: JSON.stringify(payload, null, 2) };
  },
};

/* ── 删除（C 级） ───────────────────────────────────────────── */

export const CORPUS_FORGET: RegisteredImplementation = {
  id: 'builtin.corpus_forget',
  description:
    '删除语料（C 级，每次单独确认）：按来源 source 删除，或 all 清空自己导入的全部。正文立即不可检索，只留墓碑。不可恢复。',
  permissions: permissionsOf('builtin.corpus_forget'),
  async run(args, ctx): Promise<ImplementationResult> {
    const sourceId = argText(args['source']);
    const all = args['all'] === true;
    if (all === (sourceId !== '')) throw new ImplementationArgError('source 与 all 必须给且只给一个');
    const owner = ownerOf(ctx);
    if (owner === undefined) return failed(NO_OWNER);
    const opened = openForWrite(ctx);
    if (!opened.ok) return failed(opened.text);
    const { data, now, scope } = opened;
    /** 删除前先抓证据：段落删掉就找不回来了，级联的针只能靠这份快照。 */
    const recordsOf = (
      sources: readonly (typeof data.sources)[number][],
    ): { id: string; text: string; scope: ReturnType<typeof sourceDataScopeOf> }[] =>
      sources.flatMap((source) => {
        const dataScope = sourceDataScopeOf(source, scope.pack);
        return [
          { id: source.id, text: source.label, scope: dataScope },
          ...data.paragraphs
            .filter((item) => item.sourceId === source.id)
            .map((paragraph) => ({ id: paragraph.id, text: paragraph.text, scope: dataScope })),
        ];
      });
    /** 删除后的级联：墓碑 + 回执/主动联系历史脱敏；失败只说明，不回滚删除。 */
    const cascade = (
      records: readonly { id: string; text: string; scope: ReturnType<typeof sourceDataScopeOf> }[],
    ): string | undefined => {
      if (records.length === 0) return undefined;
      try {
        return deletionRefusals(ctx.dataPlane?.deletion?.onDelete({
          records,
          scope: scope.request,
        }));
      } catch (error) {
        // 删除已经生效；级联失败不改变这一事实，但要说清楚。
        return error instanceof Error ? error.message : String(error);
      }
    };
    const cascadeNote = (refusals: string | undefined): string =>
      refusals === undefined ? '' : `（级联没做完：${refusals}）`;
    if (all) {
      const owned = data.sources.filter(
        (source) =>
          ownsSource(source, owner) &&
          decideEntry(scope, sourceDataScopeOf(source, scope.pack), 'delete').allowed,
      );
      const records = recordsOf(owned);
      const report = deleteAll(data, now, owner, (source) =>
        decideEntry(scope, sourceDataScopeOf(source, scope.pack), 'delete').allowed,
      );
      if (report.sources === 0) {
        return failed('你没有导入过语料：没有删除任何东西。别人导入的部分不归你删。');
      }
      const refusals = cascade(records);
      const swept = sweepRetention(data, windowOf(ctx));
      saveCorpus(ctx, data);
      return {
        text:
          `已清空自己导入的语料（${report.sources} 个来源、${report.paragraphs} 段${report.whole ? '，全库' : '，别人导入的保留'}；墓碑保留）。不可恢复。` +
          `${sweepText(swept)}${cascadeNote(refusals)}`,
      };
    }
    const target = sourceById(data, sourceId);
    if (
      target !== undefined &&
      ownsSource(target, owner) &&
      !decideEntry(scope, sourceDataScopeOf(target, scope.pack), 'delete').allowed
    ) {
      return failed(`来源 [${sourceId}] 不在当前作用域的删除范围：不删别人的语料。`);
    }
    const records = recordsOf(target === undefined ? [] : [target]);
    const outcome = deleteSource(data, sourceId, now, owner);
    if (outcome.kind === 'missing') {
      return failed(`没有来源 [${sourceId}]（现有：${sourceLine(data)}）。没有删除任何东西。`);
    }
    if (outcome.kind === 'denied') {
      return failed(`来源 [${sourceId}] 不是你导入的：只能删除自己导入的部分。`);
    }
    const refusals = cascade(records);
    const swept = sweepRetention(data, windowOf(ctx));
    saveCorpus(ctx, data);
    return {
      text: `已删除来源 [${sourceId}]（${outcome.paragraphs} 段）：正文已删除，墓碑保留，不可再检索。${sweepText(swept)}${cascadeNote(refusals)}`,
    };
  },
};

/** 模块声明绑定的九个工具；registry 把它们并进实现表。 */
export const CORPUS_IMPLEMENTATIONS: readonly RegisteredImplementation[] = [
  CORPUS_IMPORT_LOCAL,
  CORPUS_IMPORT_URL,
  CORPUS_IMPORT_PASTE,
  CORPUS_IMPORT_FFA,
  CORPUS_RECALL,
  CORPUS_STATS,
  CORPUS_TERMS,
  CORPUS_EXPORT,
  CORPUS_FORGET,
];
