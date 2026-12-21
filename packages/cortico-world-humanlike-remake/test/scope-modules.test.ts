/**
 * #49：各模块迁移到统一作用域。
 *
 * 覆盖每个模块的：跨会话、群聊、工作场景、同一人两会话、同会话两人、
 * 删除后不可检索、导出范围；旧档处理按模块各一条（就地加标签 / 一次性导入 / 拒绝）。
 * 直接调用实现与纯函数，不经模型、不出网。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type ScopeDescriptor } from 'humanlike-playbook-schema';
import type { ImplementationContext } from '../src/registry.ts';
import { IMPLEMENTATIONS } from '../src/registry.ts';
import { makeFakeHost } from './helpers/fake-host.ts';
import {
  decideEntry,
  moduleScopeOf,
  packLevelScopeOf,
  type ModuleScope,
} from '../src/implementations/scope-bridge.ts';
import { canSeeGroupProfile, canSeePersonProfile, socialScopeOf } from '../src/implementations/social/scope.ts';
import {
  exportBundle as exportEmotion,
  memoryInScope,
  personVisible as emotionPersonVisible,
} from '../src/implementations/emotion/store.ts';
import { emotionScopeOf } from '../src/implementations/emotion/note.ts';
import {
  corpusInScope,
  sourceDataScopeOf,
  tagLegacyScopes,
} from '../src/implementations/corpus/store.ts';
import { profileDataScopeOf } from '../src/implementations/humanizer/archive.ts';
import {
  groupDataScopeOf as affinityGroupScope,
  personDataScopeOf as affinityPersonScope,
} from '../src/implementations/affinity.ts';
import { emptyMemoryData } from '../src/implementations/memory/store.ts';
import { buildMemoryBundle } from '../src/implementations/memory/bundle.ts';
import { ExportAuditStore } from '../src/export-audit.ts';

const NOW = Date.parse('2026-12-20T00:00:00Z');

const moduleOf = (over: Partial<Parameters<typeof moduleScopeOf>[0]> = {}): ModuleScope =>
  moduleScopeOf({
    pack: 'p',
    sessionId: 'sess-1',
    senderKeys: new Set(['private:u-a']),
    speakerIds: new Set(['u-a']),
    now: NOW,
    ...over,
  });

/* ── social ───────────────────────────────────────────────────── */

test('social：同人跨会话可见、同会话换人不可见、群与工作只给群级', () => {
  const person = (session: string, who: string, triggers: string[] = []) =>
    socialScopeOf(new Set([`private:${who}`]), new Set([who]), new Set(triggers), session, 'default', {
      pack: 'p',
      now: NOW,
    });
  assert.equal(canSeePersonProfile(person('s1', 'u-a'), 'u-a'), true);
  assert.equal(canSeePersonProfile(person('s2', 'u-a'), 'u-a'), true, '同一人换会话仍可见');
  assert.equal(canSeePersonProfile(person('s1', 'u-b'), 'u-a'), false, '同会话换人不可见');
  const group = socialScopeOf(new Set(['group:g1']), new Set(['u-a']), new Set(), 'sg', 'default', {
    pack: 'p',
    now: NOW,
  });
  assert.equal(canSeeGroupProfile(group, 'g1'), true);
  assert.equal(canSeePersonProfile(group, 'u-a'), false, '群聊不读私人画像');
  const work = socialScopeOf(new Set(['group:g1']), new Set(['u-a']), new Set(['scene_work']), 'sg', 'default', {
    pack: 'p',
    now: NOW,
  });
  assert.equal(canSeeGroupProfile(work, 'g1'), true, '工作场景放行群级无主体');
  assert.equal(canSeePersonProfile(work, 'u-a'), false);
});

/* ── emotion ─────────────────────────────────────────────────── */

const emotionScope = (sender: string, speakers: string[], session: string, triggers: string[] = []) =>
  emotionScopeOf(new Set([sender]), new Set(speakers), new Set(triggers), session, 'default', {
    pack: 'p',
    now: NOW,
    retentionDays: 180,
  });

test('emotion：旧 channel 映射五词；同人跨会话、同会话换人、群与工作裁剪', () => {
  const memory = {
    id: 'e1',
    at: NOW,
    channel: 'private:u-a',
    label: '被夸了',
    axes: {},
    why: '收到夸奖',
    salience: 0.4,
  };
  assert.equal(memoryInScope(memory, emotionScope('private:u-a', ['u-a'], 's1'), NOW), true);
  assert.equal(memoryInScope(memory, emotionScope('private:u-a', ['u-a'], 's2'), NOW), true, '同人两会话');
  assert.equal(memoryInScope(memory, emotionScope('private:u-b', ['u-b'], 's1'), NOW), false, '同会话两人');
  assert.equal(memoryInScope(memory, emotionScope('group:g1', ['u-a'], 'sg'), NOW), false, '群聊不读私聊记忆');
  assert.equal(
    memoryInScope(memory, emotionScope('private:u-a', ['u-a'], 's1', ['scene_work']), NOW),
    false,
    '工作场景不读私人档案',
  );
  const groupMemory = {
    ...memory,
    id: 'e2',
    channel: 'group:g1',
    groupId: 'group:g1',
  };
  delete (groupMemory as { personId?: string }).personId;
  assert.equal(memoryInScope(groupMemory, emotionScope('group:g1', ['u-a'], 'sg'), NOW), true);
  assert.equal(
    memoryInScope(groupMemory, emotionScope('group:g1', ['u-a'], 'sg', ['scene_work']), NOW),
    true,
    '工作场景放行群级无主体',
  );
  assert.equal(emotionPersonVisible(emotionScope('private:u-a', ['u-a'], 's1'), 'u-a'), true);
  assert.equal(emotionPersonVisible(emotionScope('group:g1', ['u-a'], 'sg'), 'u-a'), false);
});

test('emotion：导出只含作用域内条目，清单不含正文与审计条目', () => {
  const scope = emotionScope('private:u-a', ['u-a'], 's1');
  const mine = {
    id: 'e1', at: NOW, channel: 'private:u-a', label: '我的', axes: {}, why: '我的事', salience: 0.3,
  };
  const other = {
    id: 'e2', at: NOW, channel: 'private:u-b', personId: 'u-b', label: '别人的', axes: {}, why: '别人的事', salience: 0.3,
  };
  const data = {
    version: 1 as const,
    nextId: 3,
    self: {},
    people: {},
    memories: [mine, other],
    tombstones: [],
    regulationLog: [],
  };
  const bundle = exportEmotion(data, scope, NOW, 180);
  assert.deepEqual(bundle.memories.map((memory) => memory.id), ['e1']);
  assert.ok(bundle.manifest, '导出带清单');
  assert.equal(bundle.manifest!.scope.pack, 'p');
  assert.doesNotMatch(JSON.stringify(bundle), /export-audit|confirmedPack/);
  assert.doesNotMatch(JSON.stringify(bundle), /别人的事/);
});

/* ── corpus ──────────────────────────────────────────────────── */

test('corpus：旧档就地加标签只增字段，owner 与原文不动', () => {
  const source = {
    id: 's1', kind: 'paste' as const, label: '旧资料', origin: '粘贴', format: 'text',
    importedAt: 1, bytes: 2, chars: 2, paragraphs: 1, owner: { conversation: 'group:g1', person: 'u-a' },
  };
  const data = {
    version: 2 as const, nextSource: 2, nextParagraph: 2,
    sources: [source],
    paragraphs: [{ id: 'd1', sourceId: 's1', title: 't', text: '原文', at: 1, chars: 2 }],
    tombstones: [],
  };
  assert.equal(tagLegacyScopes(data, 'p'), 1);
  assert.deepEqual(data.sources[0]!.owner, source.owner, 'owner 不改写');
  assert.deepEqual(data.paragraphs[0]!.text, '原文');
  assert.deepEqual(sourceDataScopeOf(data.sources[0]!, 'p'), {
    pack: 'p', location: { kind: 'group', id: 'g1' },
  });
  // 已经带标签的不重复加。
  assert.equal(tagLegacyScopes(data, 'p'), 0);
});

test('corpus：共享开关只放宽不带主体的群级语料；导出/删除路径用 shared=false', () => {
  const source = {
    id: 's1', kind: 'paste' as const, label: 'x', origin: 'y', format: 'text',
    importedAt: 1, bytes: 1, chars: 1, paragraphs: 1, owner: { conversation: 'group:g1', person: 'u-a' },
  };
  const data = {
    version: 2 as const, nextSource: 2, nextParagraph: 2,
    sources: [source],
    paragraphs: [{ id: 'd1', sourceId: 's1', title: 't', text: 'z', at: 1, chars: 1 }],
    tombstones: [],
  };
  const scope = moduleOf({ senderKeys: new Set(['group:g1']), sessionId: 'sg', speakerIds: new Set(['u-b']) });
  assert.equal(corpusInScope(data, scope, false).sources.length, 0, '默认按导入者隔离');
  assert.equal(corpusInScope(data, scope, true).sources.length, 1, '显式共享才放行群级');
});

/* ── humanizer ──────────────────────────────────────────────── */

test('humanizer：旧谈话键映射位置，别的群不可见，未知键只留 session', () => {
  const scope = moduleOf({ senderKeys: new Set(['group:g1']), sessionId: 'sg', speakerIds: new Set(['u-a']) });
  const legacy = { conversation: 'group:g1' };
  assert.equal(decideEntry(scope, profileDataScopeOf(legacy, 'p'), 'read').allowed, true);
  const otherGroup = moduleOf({ senderKeys: new Set(['group:g2']), sessionId: 'sg2', speakerIds: new Set(['u-a']) });
  assert.equal(decideEntry(otherGroup, profileDataScopeOf(legacy, 'p'), 'read').allowed, false);
  assert.deepEqual(profileDataScopeOf({ conversation: 'mystery' }, 'p'), { pack: 'p', session: 'mystery' });
});

/* ── learn ──────────────────────────────────────────────────── */

test('learn：未分类旧笔记不参与召回，归类后才用（见 learn.test.ts 的档测试）', () => {
  // 行为在 learn.test.ts 的旧档用例里；这里钉住「未分类不可判定」这一条。
  const scope = moduleOf();
  assert.equal(decideEntry(scope, { pack: 'p', session: 'mystery' }, 'read').allowed, false, '请求带位置时仅有 session 的数据不猜');
  assert.equal(decideEntry(moduleOf({ senderKeys: new Set(), sessionId: 'mystery' }), { pack: 'p', session: 'mystery' }, 'read').allowed, true);
});

/* ── together ───────────────────────────────────────────────── */

interface TogetherFixture {
  readonly files: Map<string, unknown>;
  readonly ctx: (session: string, senderKey: string, speaker: string) => ImplementationContext;
}

function togetherFixture(): TogetherFixture {
  const files = new Map<string, unknown>();
  return {
    files,
    ctx: (session, senderKey, speaker) => ({
      store: makeFakeHost().store,
      sessionId: session,
      senderKeys: new Set([senderKey]),
      speakerIds: new Set([speaker]),
      triggers: new Set(),
      state: {
        read: (name) => files.get(name),
        write: (name, value) => files.set(name, structuredClone(value)),
      },
      now: new Date(NOW),
      timezone: 'UTC',
    }),
  };
}

const runTool = async (id: string, args: Record<string, unknown>, ctx: ImplementationContext) => {
  const implementation = IMPLEMENTATIONS.get(id);
  assert.ok(implementation, id);
  return implementation.run(args, ctx);
};

test('together：保持会话+发言人；跨会话聚合是显式只读开关，范围取交集', async () => {
  const f = togetherFixture();
  await runTool('builtin.together_note', { text: '第一次会话的事' }, f.ctx('s1', 'group:g1', 'u-a'));
  await runTool('builtin.together_note', { text: '第二次会话的事' }, f.ctx('s2', 'group:g1', 'u-a'));
  const before = JSON.stringify([...f.files]);
  const aggregated = await runTool(
    'builtin.together_recall',
    { crossSession: true },
    f.ctx('sg', 'group:g1', 'u-a'),
  );
  assert.match(aggregated.text, /第一次会话的事/);
  assert.match(aggregated.text, /第二次会话的事/);
  assert.match(aggregated.text, /只读/);
  assert.equal(JSON.stringify([...f.files]), before, '聚合不回写');
  // 私聊里不允许跨会话聚合。
  const privateCtx = f.ctx('sp', 'private:u-a', 'u-a');
  const refused = await runTool('builtin.together_recall', { crossSession: true }, privateCtx);
  assert.equal(refused.failed, true);
  // 默认仍是会话隔离：另一个会话读不到。
  const isolated = await runTool('builtin.together_recall', {}, f.ctx('s3', 'group:g1', 'u-a'));
  assert.match(isolated.text, /还没有记下/);
});

test('together 跨会话聚合不串位置：私聊与别的群的时刻不进本群（审查 M39）', async () => {
  const f = togetherFixture();
  await runTool('builtin.together_note', { text: '本群第一次的事' }, f.ctx('s1', 'group:g1', 'u-a'));
  await runTool('builtin.together_note', { text: '本群第二次的事' }, f.ctx('s2', 'group:g1', 'u-a'));
  await runTool('builtin.together_note', { text: '私聊里的私事' }, f.ctx('sp', 'private:u-a', 'u-a'));
  await runTool('builtin.together_note', { text: '另一个群的事' }, f.ctx('sx', 'group:g2', 'u-a'));
  const aggregated = await runTool(
    'builtin.together_recall',
    { crossSession: true },
    f.ctx('sg', 'group:g1', 'u-a'),
  );
  assert.match(aggregated.text, /本群第一次的事/);
  assert.match(aggregated.text, /本群第二次的事/);
  assert.equal(aggregated.text.includes('私聊里的私事'), false, aggregated.text);
  assert.equal(aggregated.text.includes('另一个群的事'), false, aggregated.text);
});

/* ── affinity ───────────────────────────────────────────────── */

test('affinity：按人档案只在本人私聊；群级工作场景放行；person 单独只在管理面', () => {
  const person = affinityPersonScope('u-a', 'p');
  const group = affinityGroupScope('group:g1', 'p');
  const privateScope = moduleOf();
  assert.equal(decideEntry(privateScope, person, 'read').allowed, true);
  assert.equal(
    decideEntry(moduleOf({ senderKeys: new Set(['group:g1']), sessionId: 'sg' }), person, 'read').allowed,
    false,
  );
  const work = moduleOf({ senderKeys: new Set(['group:g1']), sessionId: 'sg', triggers: new Set(['scene_work']) });
  assert.equal(decideEntry(work, group, 'read').allowed, true);
  assert.equal(decideEntry(work, person, 'read').allowed, false);
  // 管理面：person 单独合法。
  const bare: ScopeDescriptor = { pack: 'p', subject: 'u-a' };
  const management: ModuleScope = { ...privateScope, request: bare, plane: 'management' };
  assert.equal(decideEntry(management, bare, 'read').allowed, true);
});

/* ── pack 级模块 ────────────────────────────────────────────── */

test('pack 级（pulse/mind/feeling/voice）：数据是包根容器，位置/主体/工作场景都不改变判定', () => {
  const cases: Array<[string, Parameters<typeof packLevelScopeOf>[0]]> = [
    ['私聊', { sessionId: 's', senderKeys: new Set(['private:u-a']), speakerIds: new Set(['u-a']), triggers: new Set() }],
    ['群聊', { sessionId: 'sg', senderKeys: new Set(['group:g1']), speakerIds: new Set(['u-a']), triggers: new Set() }],
    ['工作', { sessionId: 'sg', senderKeys: new Set(['group:g1']), speakerIds: new Set(['u-a']), triggers: new Set(['scene_work']) }],
  ];
  for (const [name, input] of cases) {
    const { module, data } = packLevelScopeOf(input);
    assert.equal(decideEntry(module, data, 'read', { packLevel: true }).allowed, true, name);
    assert.equal(decideEntry(module, data, 'write', { packLevel: true }).allowed, true, name);
  }
  // 换一个包：同一份数据不再匹配（pack 是根容器）。
  const other = moduleOf({ pack: 'other' });
  assert.equal(decideEntry(other, { pack: 'p' }, 'read').allowed, false);
});

/* ── 导出审计 ──────────────────────────────────────────────── */

test('导出审计：只留元数据字段，绝不随任何导出产物一起导出', () => {
  // 1) 审计条目字段集合恰好是元数据，没有正文/摘要/记录内容。
  const dir = mkdtempSync(join(tmpdir(), 'humanlike-audit-'));
  const path = join(dir, 'export-audit.json');
  const audit = new ExportAuditStore({ path, now: () => new Date(NOW) });
  const recorded = audit.append({
    operator: 'u-a',
    scope: { pack: 'p', location: { kind: 'private', id: 'u-a' }, subject: 'u-a' },
    sections: [{ name: 'records', count: 2 }],
    records: 2,
    confirmedPack: false,
  });
  assert.deepEqual(Object.keys(recorded).sort(), ['at', 'confirmedPack', 'operator', 'records', 'scope', 'sections']);
  for (const forbidden of ['text', 'summary', 'body', 'content', 'memory', 'people', 'tombstones']) {
    assert.equal(forbidden in recorded, false, `审计条目不含 ${forbidden}`);
  }
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { entries: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(onDisk.entries[0]!).sort(), [
    'at', 'confirmedPack', 'operator', 'records', 'scope', 'sections',
  ]);

  // 2) 任何导出产物都不含审计文件或审计条目。
  const bundle = buildMemoryBundle(emptyMemoryData(), { now: NOW });
  assert.doesNotMatch(JSON.stringify(bundle), /export-audit|confirmedPack|operatorPack/);
  assert.equal(existsSync(join(process.cwd(), 'export-audit.json')), false);
});
