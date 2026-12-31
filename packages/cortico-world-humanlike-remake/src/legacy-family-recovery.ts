/**
 * 只在回读旧家族档案时检查删除记录。正常新档、其它状态名均沿用原来的读路径。
 * 在内存里裁剪，既不更改旧副本，也不因一次读取就重建丢失的新档。
 */
import { readCorpusArchive, sourceDataScopeOf, tagLegacyScopes } from './implementations/corpus/store.ts';
import { CORPUS_STATE_NAME } from './implementations/corpus/types.ts';
import { rebuildDerived } from './implementations/memory/relations.ts';
import { recordScopeOf } from './implementations/memory/scope.ts';
import { MEMORY_STATE_NAME, deleteMemory, deletePerson, readMemoryArchive } from './implementations/memory/store.ts';
import { DEFAULT_PACK_ID } from './presets.ts';
import type { LegacyRecovery } from './state.ts';
import type { SuppressionTarget, TombstoneLedger } from './tombstones.ts';

type DeletionCheck = { isSuppressed(target: SuppressionTarget): boolean };

function recoverCorpus(value: unknown, tombstones: DeletionCheck): unknown {
  const { data } = readCorpusArchive(value);
  // 旧语料可能在删除前已补过范围标签。仅在副本上复用当时的补标规则。
  const tagged = { ...data };
  tagLegacyScopes(tagged, DEFAULT_PACK_ID);
  const live = new Map<string, { paragraphs: number; chars: number; removed: (id: string) => boolean }>();
  for (const [i, source] of data.sources.entries()) {
    const original = sourceDataScopeOf(source, DEFAULT_PACK_ID);
    const scopes = [original];
    if (source.scope === undefined && original.subject !== undefined) {
      scopes.push(sourceDataScopeOf(tagged.sources[i]!, DEFAULT_PACK_ID));
    }
    // 同一个旧索引里来源和段落都有稳定编号。删除记录同时存标题与正文，
    // 用文本匹配会把与已删标题同名的另一段也删掉。
    const removed = (id: string) => scopes.some((scope) => tombstones.isSuppressed({ id, scope }));
    if (!removed(source.id)) live.set(source.id, { paragraphs: 0, chars: 0, removed });
  }
  const paragraphs = data.paragraphs.filter((item) => {
    const totals = live.get(item.sourceId);
    if (totals === undefined || totals.removed(item.id)) return false;
    totals.paragraphs += 1;
    totals.chars += item.chars;
    return true;
  });
  if (live.size === data.sources.length && paragraphs.length === data.paragraphs.length) return value;
  const sources = data.sources.flatMap((source) => {
    const totals = live.get(source.id);
    return totals === undefined || totals.paragraphs === 0
      ? []
      : [{ ...source, paragraphs: totals.paragraphs, chars: totals.chars }];
  });
  return { ...data, paragraphs, sources };
}

function recoverMemory(value: unknown, tombstones: DeletionCheck, now: number): unknown {
  const { data } = readMemoryArchive(value);
  const blocked = data.records.filter((record) =>
    tombstones.isSuppressed({
      id: record.id,
      text: record.text,
      scope: recordScopeOf(record, DEFAULT_PACK_ID),
    }),
  );
  if (blocked.length === 0) return value;
  // 复用面板的删除规则，避免审核候选、人物向量与关系边继续引用旧正文。
  const missingPeople = new Set<string>();
  for (const record of blocked) {
    deleteMemory(data, record.id, now);
    if (record.personId !== undefined) missingPeople.add(record.personId);
  }
  // 旧删除凭据不区分按人删除和逐条删除。仅当此人的记录全部消失时，
  // 才连同别人记录里的提及和回复一起去掉，避免重建出已删关系。
  for (const record of data.records) {
    if (record.personId !== undefined) missingPeople.delete(record.personId);
  }
  for (const person of missingPeople) deletePerson(data, person, now);
  rebuildDerived(data, now);
  return data;
}

/** 读旧兜底与补迁移共用一份规则。没有删除记录时不额外解析旧档。 */
export function legacyRecoveryFor(
  moduleId: string,
  name: string,
  tombstones: Pick<TombstoneLedger, 'restoreLookup'>,
  now: number,
  matchesBaseline: () => boolean,
): LegacyRecovery | undefined {
  const memory = moduleId === 'memory' && name === MEMORY_STATE_NAME;
  const corpus = moduleId === 'corpus' && name === CORPUS_STATE_NAME;
  if (!memory && !corpus) return undefined;
  if (!matchesBaseline()) throw new Error('旧档恢复被拒：删除记录与启动基线不一致，请先恢复正确的删除记录。');
  const gate = tombstones.restoreLookup();
  if (!gate.ok) throw new Error(`旧档恢复被拒：${gate.reason}`);
  if (gate.count === 0) return undefined;
  return memory
    ? (value) => recoverMemory(value, gate, now)
    : (value) => recoverCorpus(value, gate);
}
