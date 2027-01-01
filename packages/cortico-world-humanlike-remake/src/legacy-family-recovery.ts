/**
 * 只在回读旧家族档案时检查删除记录。正常新档、其它状态名均沿用原来的读路径。
 * 在内存里裁剪，既不更改旧副本，也不因一次读取就重建丢失的新档。
 */
import { readCorpusArchive, sourceDataScopeOf, tagLegacyScopes } from './implementations/corpus/store.ts';
import { CORPUS_STATE_NAME } from './implementations/corpus/types.ts';
import {
  deleteMemory as deleteEmotionMemory,
  emptyEmotionData,
  memoryDataScopeOf,
  personDataScopeOf,
  readEmotionArchive,
} from './implementations/emotion/store.ts';
import { EMOTION_STATE_NAME } from './implementations/emotion/types.ts';
import { rebuildDerived } from './implementations/memory/relations.ts';
import { recordScopeOf } from './implementations/memory/scope.ts';
import { MEMORY_STATE_NAME, deleteMemory, deletePerson, readMemoryArchive } from './implementations/memory/store.ts';
import {
  deletePerson as deleteSocialPerson,
  dropGroup as dropSocialGroup,
  readSocialArchive,
} from './implementations/social/store.ts';
import {
  groupDataScopeOf as socialGroupDataScopeOf,
  personDataScopeOf as socialPersonDataScopeOf,
} from './implementations/social/scope.ts';
import { SOCIAL_STATE_NAME } from './implementations/social/types.ts';
import { legacyEntryScopeOf } from './implementations/scope-bridge.ts';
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
    const removed = (id: string) =>
      scopes.some((scope) => tombstones.isSuppressed({ id, scope, module: 'corpus' }));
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
      module: 'memory',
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

function recoverEmotion(value: unknown, tombstones: DeletionCheck, now: number): unknown {
  const { data } = readEmotionArchive(value);
  const blocked = data.memories.filter((memory) => {
    // 情绪回捞只按编号和范围核对，同一句归因可用于多条记忆。
    const { id } = memory;
    if (tombstones.isSuppressed({ id, scope: memoryDataScopeOf(memory, DEFAULT_PACK_ID), module: 'emotion' })) return true;
    if (memory.scope !== undefined) return false;
    // 早期档案没有范围轴。面板删除按人物、群或包级记账，不像工具还参考 channel。
    const scope = memory.personId !== undefined
      ? personDataScopeOf({ id: memory.personId }, DEFAULT_PACK_ID)
      : legacyEntryScopeOf(DEFAULT_PACK_ID, { groupId: memory.groupId });
    return tombstones.isSuppressed({ id, scope, module: 'emotion' });
  });
  if (blocked.length === 0) return value;

  // 旧凭据不区分逐条和按人删除。只清除记忆全部命中的人物，保留无关人物的独立感受。
  const missingPeople = new Set<string>();
  for (const memory of blocked) {
    deleteEmotionMemory(data, memory.id, now);
    if (memory.personId === undefined) continue;
    missingPeople.add(memory.personId);
    const person = data.people[memory.personId];
    if (person?.lastWhy === memory.why) delete person.lastWhy;
  }
  for (const memory of data.memories) {
    if (memory.personId !== undefined) missingPeople.delete(memory.personId);
  }
  for (const id of missingPeople) delete data.people[id];
  // 所有记忆和人物都已清空时，不从旧档带回总体八轴和调节日志，也不复用编号。
  if (data.memories.length === 0 && Object.keys(data.people).length === 0) {
    return { ...emptyEmotionData(), nextId: data.nextId };
  }
  return data;
}

function recoverSocial(value: unknown, tombstones: DeletionCheck, now: number): unknown {
  const { data } = readSocialArchive(value);
  // 与面板删除同一形状记账：person:<id> / group:<id>，正文是当时保存的摘要；
  // 范围按默认包算，模块传 social 让旧家族身份只对到 humanlike-social。
  const blockedPeople = Object.values(data.people).filter((person) =>
    tombstones.isSuppressed({
      id: `person:${person.id}`,
      text: person.summary,
      scope: socialPersonDataScopeOf(person.id, DEFAULT_PACK_ID),
      module: 'social',
    }),
  );
  const blockedGroups = Object.values(data.groups).filter((group) =>
    tombstones.isSuppressed({
      id: `group:${group.id}`,
      text: group.summary,
      scope: socialGroupDataScopeOf(group.id, DEFAULT_PACK_ID),
      module: 'social',
    }),
  );
  if (blockedPeople.length === 0 && blockedGroups.length === 0) return value;
  // 复用面板同一条删除路径：画像、风格卡、按人词条/审核、群成员与词统计一起清，
  // 群级聚合从剩下的成员重算，不留聚合残影。
  for (const person of blockedPeople) deleteSocialPerson(data, person.id, now);
  for (const group of blockedGroups) dropSocialGroup(data, group.id);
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
  const emotion = moduleId === 'emotion' && name === EMOTION_STATE_NAME;
  const social = moduleId === 'social' && name === SOCIAL_STATE_NAME;
  if (!memory && !corpus && !emotion && !social) return undefined;
  if (!matchesBaseline()) {
    throw new Error('旧档恢复被拒：启动基线不可验证或删除记录与启动基线不一致。请先核对基线、密钥和删除记录，恢复后重启。');
  }
  const gate = tombstones.restoreLookup();
  if (!gate.ok) throw new Error(`旧档恢复被拒：${gate.reason}`);
  if (gate.count === 0) return undefined;
  if (emotion) return (value) => recoverEmotion(value, gate, now);
  if (social) return (value) => recoverSocial(value, gate, now);
  return memory
    ? (value) => recoverMemory(value, gate, now)
    : (value) => recoverCorpus(value, gate);
}
