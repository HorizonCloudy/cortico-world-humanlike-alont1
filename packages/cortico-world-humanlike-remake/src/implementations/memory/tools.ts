/**
 * memory 家族的五个工具：记住、回捞、看详情/导出、统计与维护、删除。
 *
 * 身份与作用域只从当轮事实取（ctx.senderKeys / ctx.speakerIds / ctx.triggers），
 * 不接受模型自报的名字；记录归档用谈话键（conversationKeyOf），不用宿主会话 id。
 * 读路径不写档案；只有写入、统计维护与删除会落盘。
 *
 * memory-2（#17）在这层薄封装里只做参数与回执：
 * - 图片记录与文本记录同一条索引：memory_remember 的 image 模式生成 `[图片] 标签 旁边文字`；
 * - 每次写后从记录重建人物向量/关系边/周快照，再提取审核候选（批准前不进提示词）；
 * - 按人导出带图片、人物向量、关系边与审核候选；按人删除时它们一并消失。
 */
import type {
  ImplementationContext,
  ImplementationResult,
  RegisteredImplementation,
} from '../../registry.ts';
import { messageOf } from '../../util.ts';
import { deletionRefusals } from '../../data-plane.ts';
import {
  DAY_MS,
  ImplementationArgError,
  argText,
  conversationKeyOf,
  currentGroupOf,
  currentPersonOf,
  groupKeyOf,
  nowOf,
  permissionsOf,
  timezoneOf,
} from '../shared.ts';
import { buildScopeExportManifest, decideScope, scopeWithPack, type ScopeAxes, type ScopeDescriptor } from 'humanlike-playbook-schema';
import { clipText, compareId, importanceOf, memoryHash, normalizeImportance, normalizeMime, redactMemoryText } from './embedding.ts';
import { imageDescriptor, latestImageBlob, resolveBlob } from './images.ts';
import { dateStamp, whoTag } from './note.ts';
import { driftHints, rebuildDerived } from './relations.ts';
import { generateCandidates, reviewCountsInScope } from './review.ts';
import { MEMORY_TOP_K, retrieveInScope } from './retrieve.ts';
import {
  bundleSectionsInScope,
  canExport,
  canTouch,
  inMemoryScope,
  memoryScopeOf,
  recordScopeOf,
  tombstonesInScope,
  type MemoryScope,
} from './scope.ts';
import { buildMemoryBundle } from './bundle.ts';
import {
  MEMORY_MAX_RECORDS,
  MEMORY_MENTIONS_MAX,
  MEMORY_RETENTION_DAYS,
  MEMORY_SUMMARY_MAX,
  MEMORY_TAG_ITEMS_MAX,
  MEMORY_TAG_MAX,
  MEMORY_TEXT_MAX,
  allocateMemoryId,
  compactMemory,
  deleteGroup,
  deleteMemory,
  deletePerson,
  newMemoryRecord,
  recordTime,
  rememberRecord,
  requireMemory,
  saveMemory,
  sweepRetention,
  type MemoryArchive,
  type MemoryMedia,
  type MemoryRecord,
} from './store.ts';

/** 回执里最多列多少字；详情另有正文上限。 */
const RECALL_PREVIEW = 120;

/** 旧档被丢弃时的回执尾巴；没有旧档问题就是空串。 */
function noticeOf(archive: MemoryArchive): string {
  return archive.discarded === undefined ? '' : `（旧档已丢弃：${archive.discarded}）`;
}

/** 当前谈话的作用域：谈话键、发言人、群与工作场景，所有工具共用。 */
function scopeOf(ctx: ImplementationContext): MemoryScope {
  const now = nowOf(ctx.now).getTime();
  return memoryScopeOf(
    conversationKeyOf(ctx.senderKeys, ctx.sessionId),
    ctx.senderKeys,
    ctx.speakerIds,
    ctx.triggers.has('scene_work'),
    {
      ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
      sessionId: ctx.sessionId,
      now,
    },
  );
}

/**
 * 一条记录的数据范围（轴，不含 pack）：
 * - 群级/群里某人的数据是位置级，不带 session：换会话仍是同一份群记忆；
 * - 私聊某人的数据也是位置级（private:<人>），私聊跨会话共享；
 * - 既无人物也无群的才是会话局部数据，带 session。
 * 这样「同一人换会话仍可见、同一会话换人不可见」由范围本身决定，不靠额外分支。
 */
function dataScopeOf(scope: MemoryScope, personId: string, group: string | undefined): ScopeAxes {
  if (group !== undefined) {
    const id = group.startsWith('group:') ? group.slice('group:'.length) : group;
    return { location: { kind: 'group', id }, ...(personId === '' ? {} : { subject: personId }) };
  }
  if (personId !== '') {
    return { location: { kind: 'private', id: personId }, subject: personId };
  }
  return scope.request.session === undefined ? {} : { session: scope.request.session };
}

/**
 * 删除后的级联：记忆已经落盘，再记墓碑并脱敏回执/主动联系历史。
 * 级联失败不回滚删除（隐私优先），只把原因拼进回执，不谎报「全部完成」。
 */
function cascadeDelete(
  ctx: ImplementationContext,
  scope: MemoryScope,
  records: readonly MemoryRecord[],
  extra: { readonly person?: string; readonly group?: string },
): string {
  const deletion = ctx.dataPlane?.deletion;
  if (deletion === undefined || records.length === 0) return '';
  try {
    const refusals = deletionRefusals(
      deletion.onDelete({
        records: records.map((record) => ({
          id: record.id,
          text: record.text,
          scope: recordScopeOf(record, scope.pack),
        })),
        scope: scope.request,
        ...extra,
      }),
    );
    return refusals === undefined ? '' : `（删除已生效，但级联没做完：${refusals}）`;
  } catch (error) {
    return `（删除已生效，但墓碑/级联脱敏失败：${messageOf(error)}）`;
  }
}

function integerArg(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ImplementationArgError(`${name} 必须是整数`);
  }
  return Math.min(max, Math.max(min, value));
}

function importanceArg(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ImplementationArgError('importance 必须是 0~1 的数字');
  }
  return normalizeImportance(value);
}

/** 字符串数组参数：只收字符串，去空去重，超长拒绝而不是静默截断。 */
function stringListArg(value: unknown, name: string, maxItems: number, maxItem: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ImplementationArgError(`${name} 必须是字符串数组`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') throw new ImplementationArgError(`${name} 只能包含字符串`);
    const text = item.trim();
    if (text === '') continue;
    if (text.length > maxItem) throw new ImplementationArgError(`${name} 的每一项最多 ${maxItem} 字`);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length > maxItems) throw new ImplementationArgError(`${name} 最多 ${maxItems} 项`);
  }
  return out;
}

/** 身份列表：只接受当前会话实际发过言的人，与 person 参数同一规则；上限与读档同一常量。 */
function peopleArg(ctx: ImplementationContext, value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ImplementationArgError(`${name} 必须是字符串数组`);
  const people = [
    ...new Set(
      value.map((item) => {
        if (typeof item !== 'string') throw new ImplementationArgError(`${name} 只能包含字符串`);
        return currentPersonOf(ctx.speakerIds, item, name);
      }),
    ),
  ].filter((item) => item !== '');
  if (people.length > MEMORY_MENTIONS_MAX) {
    throw new ImplementationArgError(`${name} 最多 ${MEMORY_MENTIONS_MAX} 人`);
  }
  return people;
}

const MEMORY_REMEMBER: RegisteredImplementation = {
  id: 'builtin.memory_remember',
  description:
    '记一条长期记忆。按当前谈话、人物或群归档；正文先脱敏再入库。已经记过的同一内容只累加重要度与重复次数。图片模式只做内容哈希与上下文标签，不做 OCR。',
  permissions: permissionsOf('builtin.memory_remember'),
  async run(args, ctx): Promise<ImplementationResult> {
    const image = args['image'] === true;
    const tags = stringListArg(args['tags'], 'tags', MEMORY_TAG_ITEMS_MAX, MEMORY_TAG_MAX);
    const nearbyText = argText(args['nearbyText']);
    const handle = argText(args['handle']);
    const mimeArg = argText(args['mime']);
    // 图片参数只在图片模式可用：文本模式静默忽略会让调用方以为标签记下了。
    if (!image && (tags.length > 0 || nearbyText !== '' || handle !== '' || mimeArg !== '')) {
      throw new ImplementationArgError('tags / nearbyText / handle / mime 只在 image: true 时可用');
    }
    if (mimeArg !== '' && normalizeMime(mimeArg) === undefined) {
      throw new ImplementationArgError('mime 只接受 image/*');
    }
    if (image && argText(args['text']) === '' && tags.length === 0 && nearbyText === '') {
      throw new ImplementationArgError('图片模式至少给 text、tags 或 nearbyText 之一（否则没有任何可记的内容）');
    }
    const mentions = peopleArg(ctx, args['mentions'], 'mentions');
    const replyTo = currentPersonOf(ctx.speakerIds, args['replyTo'], 'replyTo');
    const rawImportance = importanceArg(args['importance']);
    const group = groupKeyOf(ctx.senderKeys);
    const person = currentPersonOf(ctx.speakerIds, args['person']);
    // 私聊里只有一个发言人时，默认这条记忆属于对方；群聊不猜，留给群级或显式 person。
    const personId =
      person !== ''
        ? person
        : group === undefined && ctx.speakerIds.size === 1
          ? [...ctx.speakerIds][0]!
          : '';
    const sessionKey = conversationKeyOf(ctx.senderKeys, ctx.sessionId);
    const now = nowOf(ctx.now).getTime();
    const scope = scopeOf(ctx);
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const notice = noticeOf(archive);
    const swept = sweepRetention(data, now).records;

    let clean: string;
    let hash: string;
    let media: MemoryMedia | undefined;
    let bytesMissing = false;
    if (image) {
      // 字节来源只有两种：显式句柄，或当轮来信里唯一的图片附件。绝不读历史图片。
      let bytes: Uint8Array | undefined;
      let mime = normalizeMime(mimeArg) ?? '';
      if (handle !== '') {
        const found = resolveBlob(ctx, handle);
        if (found !== undefined) {
          bytes = found.bytes;
          mime = normalizeMime(found.mime) ?? '';
        }
      } else {
        const latest = latestImageBlob(ctx);
        if (latest !== undefined) {
          const found = resolveBlob(ctx, latest.handle);
          if (found !== undefined) {
            bytes = found.bytes;
            mime = normalizeMime(found.mime) ?? '';
          }
        }
      }
      bytesMissing = bytes === undefined;
      const descriptor = imageDescriptor({
        text: redactMemoryText(argText(args['text'])),
        nearbyText,
        tags,
        ...(bytes === undefined ? {} : { bytes }),
        ...(mime === '' ? {} : { mime }),
      });
      clean = clipText(descriptor.text, MEMORY_TEXT_MAX);
      hash = descriptor.contentHash;
      media = {
        contentHash: descriptor.contentHash,
        tags: descriptor.tags,
        ...(descriptor.mime === undefined ? {} : { mime: descriptor.mime }),
        ...(descriptor.bytes === undefined ? {} : { bytes: descriptor.bytes }),
      };
    } else {
      clean = clipText(redactMemoryText(argText(args['text'])), MEMORY_TEXT_MAX);
      hash = memoryHash(clean);
    }
    if (clean === '') {
      throw new ImplementationArgError('text 必须是非空字符串（图片模式可用 tags 提供上下文）');
    }

    // 同一所有者（同一人/同一群）的同一内容只留一条：私聊跨会话、群聊跨会话都合并；
    // 没有人物也没有群时才按谈话键区分。
    const existing = data.records.find(
      (record) =>
        record.hash === hash &&
        (record.personId ?? '') === personId &&
        (record.groupId ?? '') === (group ?? '') &&
        (personId !== '' || group !== undefined || record.sessionKey === sessionKey),
    );
    if (existing !== undefined) {
      existing.repeatCount += 1;
      existing.lastRepeatAt = now;
      existing.importance = normalizeImportance(existing.importance + (rawImportance ?? 0.05));
      // 旧记录没有显式范围：补上这条数据应有的轴，之后按新模型判定。
      if (existing.scope === undefined) {
        existing.scope = dataScopeOf(scope, existing.personId ?? '', existing.groupId);
      }
      if (mentions.length > 0) {
        existing.mentions = [...new Set([...(existing.mentions ?? []), ...mentions])]
          .sort()
          .slice(0, MEMORY_MENTIONS_MAX);
      }
      if (replyTo !== '') existing.replyTo = replyTo;
      rebuildDerived(data, now);
      generateCandidates(data, existing, now);
      saveMemory(ctx, data);
      return { text: `这条已经记过 [${existing.id}]：${existing.summary}${notice}` };
    }

    const axes = dataScopeOf(scope, personId, group);
    const record = newMemoryRecord({
      id: allocateMemoryId(data, scopeWithPack(scope.pack, axes), scope.dataPlane?.suppression),
      text: clean,
      at: now,
      sessionKey,
      scope: axes,
      ...(image ? { kind: 'image' as const } : {}),
      ...(media === undefined ? {} : { media }),
      importance: rawImportance ?? importanceOf(clean),
      ...(personId === '' ? {} : { personId }),
      ...(group === undefined ? {} : { groupId: group }),
      mentions,
      ...(replyTo === '' ? {} : { replyTo }),
    });
    const outcome = rememberRecord(data, record, MEMORY_MAX_RECORDS, now);
    rebuildDerived(data, now);
    if (outcome.kept) generateCandidates(data, record, now);
    saveMemory(ctx, data);
    if (!outcome.kept) {
      return {
        text: `没留下 [${record.id}]：索引已满（上限 ${MEMORY_MAX_RECORDS} 条），这条的衰减分最低，刚写入就被淘汰了；调高 importance 再记一次会更稳。${notice}`,
      };
    }
    const evicted = outcome.evicted.length === 0 ? '' : `（超过上限，淘汰了 ${outcome.evicted.length} 条旧记忆）`;
    const cleaned = swept === 0 ? '' : `（顺带清理了 ${swept} 条超期记忆）`;
    const noBytes = bytesMissing ? '（没有拿到图片字节：按上下文哈希记录，不是像素哈希）' : '';
    return { text: `记好了 [${record.id}]：${record.summary}${noBytes}${evicted}${cleaned}${notice}` };
  },
};

const MEMORY_RECALL: RegisteredImplementation = {
  id: 'builtin.memory_recall',
  description:
    '按语义 + 关键词回捞当前作用域里的记忆（文本与图片同一索引）。只读本地索引：不联网、不调模型、不跨会话读他人记忆。',
  permissions: permissionsOf('builtin.memory_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const query = argText(args['query']);
    if (query === '') throw new ImplementationArgError('query 必须是非空字符串');
    const k = integerArg(args['k'], 'k', 1, 20, MEMORY_TOP_K);
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const scope = scopeOf(ctx);
    const hits = retrieveInScope(archive.data, scope, query, { k, now });
    if (hits.length === 0) {
      return { text: `没有找到相关记忆：不要假装记得，也别编细节。${noticeOf(archive)}` };
    }
    const timezone = timezoneOf(ctx.timezone);
    return {
      text: [
        `找到 ${hits.length} 条相关记忆：`,
        ...hits.map(
          (hit, index) =>
            `${index + 1}. [${hit.record.id}] ${dateStamp(hit.record.at, timezone)} ${whoTag(hit.record)} ${clipText(hit.record.text, RECALL_PREVIEW)}（${hit.score.toFixed(2)}）`,
        ),
      ].join('\n'),
    };
  },
};

const MEMORY_INSPECT: RegisteredImplementation = {
  id: 'builtin.memory_inspect',
  description:
    '看一条记忆的正文（含图片标签），或按人列出/导出记忆。导出是 JSON（不含向量），带该人的图片记录、人物向量、关系边与审核候选；只限当前作用域可见的人与群。',
  permissions: permissionsOf('builtin.memory_inspect'),
  async run(args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const scope = scopeOf(ctx);
    const id = argText(args['id']);
    if (id !== '') {
      const record = data.records.find((item) => item.id === id);
      // 保留期外的记录与不存在同口径：读路径不返回超期正文。
      if (record === undefined || recordTime(record) < now - MEMORY_RETENTION_DAYS * DAY_MS) {
        return { text: `没有找到记忆 [${id}]：可能已经删掉或从未存在。`, failed: true };
      }
      if (!inMemoryScope(record, scope, now)) {
        return {
          text: `记忆 [${id}] 不在当前作用域可见范围：不读别人的档案${scope.work ? '（工作场景只提供群级记忆）' : ''}。`,
          failed: true,
        };
      }
      const text = clipText(record.text, MEMORY_TEXT_MAX);
      const truncated = text === record.text ? '' : `（已截断，原文 ${record.text.length} 字）`;
      const media =
        record.media === undefined
          ? []
          : [
              `图片：${record.media.tags.length === 0 ? '（无标签）' : record.media.tags.join(' ')} · 内容哈希 ${record.media.contentHash}${
                record.media.mime === undefined ? '' : ` · ${record.media.mime}`
              }${record.media.bytes === undefined ? '' : ` · ${record.media.bytes} 字节`}`,
            ];
      return {
        text: [
          `[${record.id}] ${dateStamp(record.at, timezoneOf(ctx.timezone))} · ${whoTag(record)} · 谈话 ${record.sessionKey}`,
          `重要度 ${record.importance.toFixed(2)} · 重复记过 ${record.repeatCount} 次 · 哈希 ${record.hash}${
            record.pinned === true ? ' · 已固定' : ''
          }`,
          ...media,
          `${text}${truncated}`,
        ].join('\n'),
      };
    }

    const person = currentPersonOf(ctx.speakerIds, args['person']);
    if (person === '') throw new ImplementationArgError('id 或 person 至少给一个');
    if (scope.work) {
      return { text: '工作场景不读私人记忆：这里只提供群级记忆。', failed: true };
    }
    const exporting = args['export'] === true;
    // person 是上限，不是扩权：请求范围已经限定到某人时，不能借 person 参数导出别人。
    if (exporting && scope.request.subject !== undefined && person !== scope.request.subject) {
      return {
        text: `导出被拒：当前范围的主体是 ${scope.request.subject}，不能导出 ${person}（person 是上限，不自动扩权）。`,
        failed: true,
      };
    }
    const confirmPack = args['confirmPack'] === true;
    const packLevel = scope.request.location === undefined && scope.request.session === undefined;
    if (exporting && packLevel && !confirmPack) {
      return {
        text: '导出被拒：当前没有位置与会话，属于包级导出；请显式带 confirmPack: true 再导一次。',
        failed: true,
      };
    }
    const records = data.records
      // 保留期外与作用域外的正文都不出现在列出与导出里（清理在写入/统计时落盘）。
      .filter(
        (record) =>
          record.personId === person &&
          recordTime(record) >= now - MEMORY_RETENTION_DAYS * DAY_MS &&
          (exporting ? canExport(record, scope, now) : inMemoryScope(record, scope, now)),
      )
      .sort((a, b) => b.at - a.at || compareId(a.id, b.id));
    if (exporting) {
      // 与面板导出同一份 MemoryBundle（format + 版本）：两个入口不再各写一套 schema。
      // 范围与清单一起导出：清单写明这次是谁、按哪个范围导的。
      const allowDerived = (dataScope: ScopeDescriptor): boolean =>
        scope.dataPlane !== undefined
          ? scope.dataPlane.decide(scope.request, dataScope, 'export').allowed
          : decideScope(dataScope, scope.request, {
              action: 'export',
              now,
              workScene: scope.work,
              speakers: scope.speakers,
              scene: scope.scene,
            }).allowed;
      // 派生段不得比来源宽：人物元数据按范围重算，关系边、审核候选与墓碑同范围裁。
      const derived = bundleSectionsInScope(
        data,
        scope.pack,
        allowDerived,
        (record) => canExport(record, scope, now),
        person,
      );
      const bundle = buildMemoryBundle(data, {
        now,
        person,
        records,
        scope: scope.request,
        people: derived.people,
        edges: derived.edges,
        review: derived.review,
        tombstones: derived.tombstones,
      });
      const sections = [
        { name: 'records', count: records.length },
        { name: 'people', count: bundle.derived.people.length },
        { name: 'edges', count: bundle.derived.edges.length },
        { name: 'review', count: bundle.review.length },
        { name: 'tombstones', count: bundle.tombstones.length },
      ];
      const manifest = buildScopeExportManifest({
        now,
        operator: scope.request.subject ?? 'system',
        operatorPack: scope.pack,
        scope: scope.request,
        sections: sections.map((section) => ({ ...section, scope: scope.request })),
      });
      if (manifest.ok) {
        const audited = { ...bundle, manifest: manifest.manifest };
        try {
          ctx.dataPlane?.audit?.record({
            scope: scope.request,
            sections,
            confirmedPack: packLevel && confirmPack,
          });
        } catch (error) {
          // 审计记不下就不交付导出：没有审计的导出不符合契约。
          return {
            text: `导出被拒：审计记不下（${messageOf(error)}）。先修好 export-audit.json 或写权，再导一次。`,
            failed: true,
          };
        }
        return { text: JSON.stringify(audited, null, 2) };
      }
      return { text: `导出被拒：${manifest.reason}`, failed: true };
    }
    if (records.length === 0) return { text: `${person} 名下没有记忆。` };
    const limit = integerArg(args['limit'], 'limit', 1, 50, 20);
    return {
      text: [
        `${person} 的记忆（${records.length} 条，显示最近 ${Math.min(limit, records.length)} 条）：`,
        ...records
          .slice(0, limit)
          .map(
            (record) =>
              `- [${record.id}] ${dateStamp(record.at, timezoneOf(ctx.timezone))} ${record.kind === 'image' ? '[图] ' : ''}${clipText(record.text, MEMORY_SUMMARY_MAX)}`,
          ),
      ].join('\n'),
    };
  },
};

const MEMORY_STATS: RegisteredImplementation = {
  id: 'builtin.memory_stats',
  description:
    '看记忆索引的只读统计：嵌入后端与维度、当前作用域可见条数（文本/图片）、墓碑数、按人计数、关系边与审核队列、drift 提示。不读别人的档案，不删除、不重建（清理在写入与面板维护时进行）。',
  permissions: permissionsOf('builtin.memory_stats'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const scope = scopeOf(ctx);
    const visible = data.records.filter((record) => inMemoryScope(record, scope, now));
    const images = visible.filter((record) => record.kind === 'image').length;
    const people = new Map<string, number>();
    for (const record of visible) {
      if (record.personId === undefined) continue;
      people.set(record.personId, (people.get(record.personId) ?? 0) + 1);
    }
    const times = visible.map((record) => record.at).sort((a, b) => a - b);
    const timezone = timezoneOf(ctx.timezone);
    const where =
      scope.group === undefined
        ? `私聊 ${[...scope.speakers].sort().join('、') || '（发言人未知）'}`
        : `群 ${scope.group}`;
    const tombstones = tombstonesInScope(data, scope).length;
    // 派生索引也按作用域报：工作场景没有私人向量；其余只数当前发言人。
    const vectors = scope.work
      ? 0
      : Object.keys(data.people).filter((personId) => scope.speakers.has(personId)).length;
    // 关系边两端都要在场；工作场景没有私人关系。
    const edges = scope.work
      ? 0
      : Object.values(data.edges).filter(
          (edge) => scope.speakers.has(edge.a) && scope.speakers.has(edge.b),
        ).length;
    const review = reviewCountsInScope(data, scope);
    const hints = scope.work ? [] : driftHints(data, now, 5, scope.speakers);
    const suppression = scope.dataPlane?.suppression?.status?.();
    return {
      text: [
        `记忆索引：${data.modelId}（${data.dim} 维，扁平索引；文本与图片同索引）`,
        `当前可见 ${visible.length} 条（其中图片 ${images} 条，${where}）· 墓碑 ${tombstones} 条（当前作用域）`,
        times.length === 0
          ? '时间范围：暂无'
          : `时间范围：${dateStamp(times[0]!, timezone)} ~ ${dateStamp(times[times.length - 1]!, timezone)}`,
        people.size === 0
          ? '按人：暂无'
          : `按人：${[...people.entries()]
              .sort((a, b) => compareId(a[0], b[0]))
              .map(([person, count]) => `${person} ${count} 条`)
              .join('、')}`,
        `人物向量 ${vectors} 个（当前作用域）· 关系边 ${edges} 条（当前作用域） · 审核 待 ${review.pending} / 准 ${review.approved} / 拒 ${review.rejected}`,
        ...hints.map((hint) => `关系提示：${hint}`),
        `保留期：${MEMORY_RETENTION_DAYS} 天（超期在写入与面板维护时清理）· 按人删除/导出：memory_forget / memory_inspect`,
        ...(suppression === undefined
          ? []
          : [
              `删除抑制表：${suppression.count} 条墓碑（密钥来源 ${suppression.keySource}${
                suppression.keyAvailable ? '' : '，当前不可用'
              }${suppression.unverifiable > 0 ? `，其中 ${suppression.unverifiable} 条无法验证` : ''}${
                suppression.truncated ? '，已截断' : ''
              }${suppression.problem === null ? '' : `；${suppression.problem}`}）`,
            ]),
        ...(archive.discarded === undefined ? [] : [`旧档已丢弃：${archive.discarded}`]),
      ].join('\n'),
    };
  },
};

const MEMORY_FORGET: RegisteredImplementation = {
  id: 'builtin.memory_forget',
  description:
    '删除记忆：按 id、按人（跨会话，含图片、关系向量、关系边与审核候选）、按群或当前作用域全部；也可压缩墓碑。删除立即不可检索，墓碑只留标识。属于敏感操作，每次调用都要单独授权。',
  permissions: permissionsOf('builtin.memory_forget'),
  async run(args, ctx): Promise<ImplementationResult> {
    const now = nowOf(ctx.now).getTime();
    const archive = requireMemory(ctx.state);
    const data = archive.data;
    const scope = scopeOf(ctx);
    // 每个删除分支都先改内存、再重建派生索引、落盘，最后做墓碑/级联脱敏：
    // 落盘在前，级联失败不会把删除回滚。
    const commit = (
      text: string,
      deleted: readonly MemoryRecord[] = [],
      extra: { readonly person?: string; readonly group?: string; readonly all?: boolean } = {},
    ): ImplementationResult => {
      rebuildDerived(data, now);
      saveMemory(ctx, data);
      return { text: `${text}${cascadeDelete(ctx, scope, deleted, extra)}` };
    };

    if (args['compact'] === true) {
      const dropped = compactMemory(data);
      saveMemory(ctx, data);
      return { text: `已压缩索引：清掉 ${dropped} 条墓碑。` };
    }

    const id = argText(args['id']);
    if (id !== '') {
      const record = data.records.find((item) => item.id === id);
      if (record === undefined) return { text: `没有找到记忆 [${id}]。`, failed: true };
      if (!canTouch(record, scope, now)) {
        return { text: `记忆 [${id}] 不在当前作用域可见范围：不删别人的档案。`, failed: true };
      }
      deleteMemory(data, id, now);
      return commit(`已忘掉 [${id}]：正文已删除，墓碑保留，不可再检索。`, [record]);
    }

    const person = currentPersonOf(ctx.speakerIds, args['person']);
    if (person !== '') {
      if (scope.work) {
        return { text: '工作场景只处理群级记忆：按人删除请回到私人会话。', failed: true };
      }
      const deleted = data.records.filter((record) => record.personId === person);
      const count = deletePerson(data, person, now);
      return commit(
        `已删掉 ${person} 的 ${count} 条记忆（跨会话、跨群，含图片、关系边与审核候选）：不可再检索，墓碑保留。`,
        deleted,
        { person },
      );
    }

    if (args['group'] !== undefined) {
      const canonical = currentGroupOf(ctx.senderKeys, args['group']);
      const deleted = data.records.filter((record) => record.groupId === canonical);
      const count = deleteGroup(data, canonical, now);
      return commit(`已删掉群 ${canonical} 的 ${count} 条记忆：不可再检索，墓碑保留。`, deleted, {
        group: canonical,
      });
    }

    if (args['all'] === true) {
      const doomed = data.records.filter((record) => inMemoryScope(record, scope, now));
      for (const record of doomed) deleteMemory(data, record.id, now);
      return commit(
        `已删掉当前作用域可见的 ${doomed.length} 条记忆（私聊按人跨会话；群聊是本群群级 + 当前发言人；工作场景只有群级）：不可再检索，墓碑保留。`,
        doomed,
        {},
      );
    }

    throw new ImplementationArgError('id、person、group、all、compact 至少给一个');
  },
};

/** 本模块绑定的全部实现；registry 按 id 汇总。 */
export const MEMORY_IMPLEMENTATIONS: readonly RegisteredImplementation[] = [
  MEMORY_REMEMBER,
  MEMORY_RECALL,
  MEMORY_INSPECT,
  MEMORY_STATS,
  MEMORY_FORGET,
];
