import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackFile } from 'humanlike-playbook-schema';
import { panelSpecs, resolvePanelValue, validatePack } from 'humanlike-playbook-schema';
import { packUiView } from 'cortico-world-humanlike-remake/src/pack-ui.ts';
import {
  TOOL_PREVIEW,
  measureText,
  previewPack,
  renderPreview,
} from '../src/index.ts';
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts';
import { simulateStateValue } from '../src/preview.ts';
import { call, callContext, harness, isFailed, textOf } from './helpers/harness.ts';
import { writeDraft } from './helpers/draft.ts';

/* ── 夹具 ───────────────────────────────────────────────────────── */

const file = (path: string, text: string): PackFile => ({ path, text });

interface ModuleOptions {
  when?: readonly string[];
  unless?: readonly string[];
  inject?: readonly string[];
  priority?: number;
  conflictGroup?: string;
  prompt?: string;
  toolLines?: readonly string[];
}

function moduleFile(id: string, options: ModuleOptions = {}): PackFile {
  const lines = [
    `id: ${id}`,
    `when: [${(options.when ?? ['direct_request']).join(', ')}]`,
    `unless: [${(options.unless ?? []).join(', ')}]`,
    `inject: [${(options.inject ?? ['turn_event']).join(', ')}]`,
    ...(options.priority === undefined ? [] : [`priority: ${options.priority}`]),
    ...(options.conflictGroup === undefined ? [] : [`conflictGroup: ${options.conflictGroup}`]),
    `prompt: ${options.prompt ?? `modules/${id}/prompt.md`}`,
    ...(options.toolLines === undefined || options.toolLines.length === 0
      ? ['tools: []']
      : ['tools:', ...options.toolLines.map((line) => `  ${line}`)]),
    '',
  ];
  return file(`modules/${id}/module.yaml`, lines.join('\n'));
}

function packFile(modules: readonly string[], extraRoot: readonly string[] = []): PackFile {
  return file(
    'playbook.yaml',
    [
      'id: preview-pack',
      "version: '0.1.0'",
      'schemaVersion: 2',
      'hostApi: 6',
      `modules: [${modules.join(', ')}]`,
      ...extraRoot,
      '',
    ].join('\n'),
  );
}

const promptFile = (id: string, text: string): PackFile => file(`modules/${id}/prompt.md`, text);

const PROMPT = '查当前会话的词典。没查到就直说。\n';
/** 手算：16 个 CJK 码点，每个 3 字节 = 48 字节，round(48 / 2.2) = 22。 */
const PROMPT_CHARS = 16;
const PROMPT_BYTES = 48;
const PROMPT_TOKENS = 22;

function simplePack(id = 'lookup', options: ModuleOptions = {}): PackFile[] {
  return [
    packFile([`modules/${id}/module.yaml`]),
    moduleFile(id, options),
    promptFile(id, PROMPT),
  ];
}

const channelOf = (result: ReturnType<typeof previewPack>, channel: string) => {
  assert.equal(result.ok, true);
  if (!result.ok) return undefined;
  return result.channels.find((item) => item.channel === channel);
};

/* ── 规划 ───────────────────────────────────────────────────────── */

test('命中：当轮挂载模块并给出通道正文', () => {
  const result = previewPack(simplePack(), { triggers: new Set(['direct_request']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.turn.mounted.map((item) => item.id), ['lookup']);
  assert.deepEqual(result.turn.mounted[0]?.channels, ['turn_event']);
  const entry = result.turn.mounted[0]?.moduleEntries[0];
  assert.equal(entry?.source.kind, 'module');
  assert.equal(entry?.source.kind === 'module' ? entry.source.moduleId : '', 'lookup');
  assert.equal(entry?.channel, 'turn_event');
  assert.equal(entry?.delivery, 'auto');
  assert.equal(entry?.text, PROMPT.trim());
  assert.deepEqual(result.turn.skipped, []);
  assert.deepEqual(result.turn.conflicts, []);

  // 开包事实里没有 direct_request，静态前缀不挂它。
  assert.deepEqual(result.staticPrefix.mounted, []);
  assert.deepEqual(result.staticPrefix.skipped, [{ id: 'lookup', reason: 'when_unmatched' }]);
});

test('未命中：正文为 0，目录与 list 仍计成本，不输出未触发模块正文', () => {
  const result = previewPack(simplePack(), { triggers: new Set(['quoted_only']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.turn.mounted, []);
  assert.deepEqual(result.turn.skipped, [{ id: 'lookup', reason: 'when_unmatched' }]);
  assert.deepEqual(result.staticPrefix.skipped, [{ id: 'lookup', reason: 'when_unmatched' }]);
  for (const channel of result.channels) {
    assert.equal(channel.entries, 0);
    assert.equal(channel.chars, 0);
    assert.equal(channel.approxTokens, 0);
  }
  assert.equal(result.total.auto.chars, 0);
  assert.equal(result.total.onDemand.chars, 0);
  assert.ok(result.baseline.catalog.chars > 0);
  assert.ok(result.baseline.list.chars > 0);
  assert.equal(result.baseline.coldStart.estimated, false);

  const rendered = renderPreview(result);
  assert.match(rendered, /本轮没有模块挂载：当轮注入正文为 0/);
  assert.match(rendered, /目录、list 回执与冷启动仍计成本/);
  assert.doesNotMatch(rendered, /查当前会话的词典/, '未触发模块的正文不能被渲染出来');
});

test('双通道：static_prefix 与 turn_event 分别在两次规划里各记一条', () => {
  const result = previewPack(simplePack('dual', { when: ['always'], inject: ['static_prefix', 'turn_event'] }), {
    triggers: new Set(['direct_request']),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.staticPrefix.mounted.map((item) => item.id), ['dual']);
  assert.deepEqual(result.staticPrefix.mounted[0]?.moduleEntries.map((entry) => entry.channel), [
    'static_prefix',
  ]);
  assert.deepEqual(result.turn.mounted.map((item) => item.id), ['dual']);
  assert.deepEqual(result.turn.mounted[0]?.moduleEntries.map((entry) => entry.channel), ['turn_event']);

  for (const channel of ['static_prefix', 'turn_event'] as const) {
    const cost = channelOf(result, channel);
    assert.equal(cost?.entries, 1);
    assert.equal(cost?.chars, PROMPT_CHARS);
    assert.equal(cost?.bytes, PROMPT_BYTES);
    assert.equal(cost?.approxTokens, PROMPT_TOKENS);
  }
  assert.equal(channelOf(result, 'tool_receipt')?.entries, 0);
  assert.equal(result.total.auto.bytes, PROMPT_BYTES * 2);
});

test('static_prefix 用开包事实：当轮触发词不改变静态前缀，依赖它的模块给出警告', () => {
  const files = [
    packFile(['modules/static/module.yaml', 'modules/dynamic/module.yaml']),
    moduleFile('static', { when: ['speaker_unknown'], inject: ['static_prefix'], prompt: 'modules/static/prompt.md' }),
    promptFile('static', '固定口风。\n'),
    moduleFile('dynamic', { when: ['direct_request'], inject: ['static_prefix'], prompt: 'modules/dynamic/prompt.md' }),
    promptFile('dynamic', '只在来信时出现。\n'),
  ];
  const result = previewPack(files, { triggers: new Set(['direct_request']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.staticPrefix.facts.triggers, ['always', 'speaker_unknown']);
  assert.deepEqual(result.staticPrefix.mounted.map((item) => item.id), ['static']);
  assert.deepEqual(result.turn.mounted.map((item) => item.id), ['dynamic']);

  // 静态前缀只量开包时真正注入的正文。
  const staticCost = channelOf(result, 'static_prefix');
  assert.deepEqual(
    { chars: staticCost?.chars, bytes: staticCost?.bytes, approxTokens: staticCost?.approxTokens },
    { chars: 5, bytes: 15, approxTokens: 7 },
  );
  assert.ok(
    result.notes.some(
      (note) => note.includes('dynamic') && note.includes('static_prefix') && note.includes('当轮触发词'),
    ),
    '依赖当轮触发词的 static_prefix 模块必须被点名警告',
  );

  // list 回执没有当轮上下文，按开包事实规划：不列只在当轮挂载的模块。
  assert.match(result.baseline.list.text, /- static：模块/);
  assert.doesNotMatch(result.baseline.list.text, /- dynamic：模块/);
});

test('冲突：同组并列优先级时整组不挂载并记录', () => {
  const files = [
    packFile(['modules/a/module.yaml', 'modules/b/module.yaml']),
    moduleFile('a', { conflictGroup: 'g', priority: 5 }),
    promptFile('a', 'A 的正文\n'),
    moduleFile('b', { conflictGroup: 'g', priority: 5 }),
    promptFile('b', 'B 的正文\n'),
  ];
  const result = previewPack(files, { triggers: new Set(['direct_request']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.turn.mounted, []);
  assert.equal(result.turn.conflicts.length, 1);
  assert.equal(result.turn.conflicts[0]?.kind, 'tied_priority');
  assert.deepEqual(result.turn.skipped, [
    { id: 'a', reason: 'conflict_lost' },
    { id: 'b', reason: 'conflict_lost' },
  ]);
  // 开包事实下 when 不命中，静态前缀连冲突都不会走到。
  assert.deepEqual(result.staticPrefix.skipped, [
    { id: 'a', reason: 'when_unmatched' },
    { id: 'b', reason: 'when_unmatched' },
  ]);
  assert.match(renderPreview(result), /冲突：1 组/);
});

test('未授权：模块在两次规划里都被跳过，正文不出现', () => {
  const result = previewPack(simplePack(), {
    triggers: new Set(['direct_request']),
    unauthorizedModules: new Set(['lookup']),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.turn.mounted, []);
  assert.deepEqual(result.turn.skipped, [{ id: 'lookup', reason: 'unauthorized' }]);
  assert.deepEqual(result.staticPrefix.skipped, [{ id: 'lookup', reason: 'unauthorized' }]);
  assert.equal(result.total.auto.chars, 0);
  assert.doesNotMatch(renderPreview(result), /查当前会话的词典/);
});

test('未知触发词：模块声明被校验器拒绝，事件事实里的未知词写进说明', () => {
  const declared = previewPack(simplePack('odd', { when: ['invented'] }), {
    triggers: new Set(['invented']),
  });
  assert.equal(declared.ok, false);
  if (!declared.ok) {
    assert.ok(declared.issues.some((issue) => issue.code === 'E_TRIGGER_UNKNOWN'));
    assert.ok(declared.issues.some((issue) => issue.file === 'modules/odd/module.yaml'));
  }

  const facts = previewPack(simplePack(), { triggers: new Set(['invented']) });
  assert.equal(facts.ok, true);
  if (!facts.ok) return;
  assert.deepEqual(facts.turn.skipped, [{ id: 'lookup', reason: 'when_unmatched' }]);
  assert.ok(
    facts.notes.some((note) => note.includes('未知触发词') && note.includes('invented')),
    '事件事实里的未知触发词要写进说明',
  );
});

/* ── 成本 ───────────────────────────────────────────────────────── */

test('成本口径：硬编码 ASCII / 中文 / emoji 期望值，用 Buffer.byteLength 独立复算', () => {
  const cases = [
    { text: 'abc', chars: 3, bytes: 3, approxTokens: 1 },
    { text: '中文', chars: 2, bytes: 6, approxTokens: 3 },
    { text: '😀', chars: 1, bytes: 4, approxTokens: 2 },
  ];
  for (const item of cases) {
    // 独立复算：不经过生产公式。
    assert.equal(Buffer.byteLength(item.text, 'utf8'), item.bytes, item.text);
    assert.deepEqual(
      measureText(item.text),
      { chars: item.chars, bytes: item.bytes, approxTokens: item.approxTokens },
      item.text,
    );
  }
});

test('通道成本按连接后的文本算：两段之间的 \\n\\n 也计字节', () => {
  const files = [
    packFile(['modules/a/module.yaml', 'modules/b/module.yaml']),
    moduleFile('a', { when: ['always'], inject: ['turn_event'], prompt: 'modules/a/prompt.md' }),
    promptFile('a', 'ab'),
    moduleFile('b', { when: ['always'], inject: ['turn_event'], prompt: 'modules/b/prompt.md' }),
    promptFile('b', '中文'),
  ];
  const result = previewPack(files, { triggers: new Set() });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const turn = channelOf(result, 'turn_event');
  // 'ab\n\n中文'：6 个码点，2 + 2 + 6 = 10 字节，round(10 / 2.2) = 5。
  assert.equal(turn?.chars, 6);
  assert.equal(turn?.bytes, 10);
  assert.equal(turn?.approxTokens, 5);
  assert.equal(turn?.bytes, Buffer.byteLength('ab\n\n中文', 'utf8'));
});

test('包级 always 计入静态前缀并显示为常驻导航，不冒充模块', () => {
  const files = [
    packFile(['modules/lookup/module.yaml'], ['always: always.md']),
    file('always.md', '常驻导航。\n'),
    moduleFile('lookup'),
    promptFile('lookup', PROMPT),
  ];
  const result = previewPack(files, { triggers: new Set(['quoted_only']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.alwaysPrompt?.source.kind, 'playbook_always');
  assert.equal(result.alwaysPrompt?.channel, 'static_prefix');
  assert.equal(result.alwaysPrompt?.text, '常驻导航。');
  assert.equal(channelOf(result, 'static_prefix')?.bytes, 15);
  assert.deepEqual(result.staticPrefix.mounted, []);
  assert.match(renderPreview(result), /常驻导航（包级 always，不属于任何模块）/);
});

test('tool_receipt：按需内容不计入自动注入，显示摘要并说明只计提示词正文', () => {
  const files = [
    packFile(['modules/receipt/module.yaml']),
    moduleFile('receipt', {
      inject: ['tool_receipt'],
      toolLines: [
        '- id: lookup_local',
        '  implementation: builtin.local_dictionary',
        '  permissions: [dictionary.read_current_session]',
      ],
    }),
    promptFile('receipt', '详细的词典内容在这里按需返回。\n'),
  ];
  const result = previewPack(files, { triggers: new Set(['direct_request']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const entry = result.turn.mounted[0]?.moduleEntries[0];
  assert.equal(entry?.channel, 'tool_receipt');
  assert.equal(entry?.delivery, 'on_demand');
  assert.equal(result.total.auto.chars, 0);
  assert.equal(result.total.onDemand.chars, entry?.chars);
  assert.equal(channelOf(result, 'tool_receipt')?.entries, 1);

  const rendered = renderPreview(result);
  assert.match(rendered, /按需，不计入自动注入/);
  assert.match(rendered, /摘要：详细的词典内容在这里按需返回。/);
  assert.match(rendered, /按需返回提示词全文（\d+ 字符）；工具返回正文未计入。/);
  assert.doesNotMatch(rendered, /全文上限/);
});

/* ── 工具层接线 ─────────────────────────────────────────────────── */

test('disabled / unauthorized 从参数接到事实：各一条', async (t) => {
  const h = await harness(t);

  const disabled = await call(h.world, TOOL_PREVIEW, {
    files: simplePack(),
    triggers: ['direct_request'],
    disabled: ['lookup'],
  });
  assert.equal(isFailed(disabled), false, textOf(disabled));
  assert.match(textOf(disabled), /lookup：已停用（disabled）/);
  assert.match(textOf(disabled), /turn_event（当轮事件附注）：0 条/);
  assert.doesNotMatch(textOf(disabled), /查当前会话的词典/);

  const unauthorized = await call(h.world, TOOL_PREVIEW, {
    files: simplePack(),
    triggers: ['direct_request'],
    unauthorized: ['lookup'],
  });
  assert.equal(isFailed(unauthorized), false, textOf(unauthorized));
  assert.match(textOf(unauthorized), /lookup：未授权（unauthorized）/);
  assert.match(textOf(unauthorized), /turn_event（当轮事件附注）：0 条/);
  assert.doesNotMatch(textOf(unauthorized), /查当前会话的词典/);
});

test('tool_receipt：模块被停用时不显示按需内容', async (t) => {
  const h = await harness(t);
  const files = [
    packFile(['modules/receipt/module.yaml']),
    moduleFile('receipt', {
      inject: ['tool_receipt'],
      toolLines: [
        '- id: lookup_local',
        '  implementation: builtin.local_dictionary',
        '  permissions: [dictionary.read_current_session]',
      ],
    }),
    promptFile('receipt', '详细的词典内容在这里按需返回。\n'),
  ];

  const outcome = await call(h.world, TOOL_PREVIEW, {
    files,
    triggers: ['direct_request'],
    disabled: ['receipt'],
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.doesNotMatch(textOf(outcome), /详细的词典内容/);
  assert.match(textOf(outcome), /tool_receipt（工具回执）：0 条/);
});

test('草稿路径复用守卫：preview 能读草稿，越界仍拒绝', async (t) => {
  const h = await harness(t);
  writeDraft(h.draftsRoot, 'good', simplePack());

  const outcome = await call(h.world, TOOL_PREVIEW, { draft: 'good', triggers: ['direct_request'] });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /挂载 1 个模块/);

  const escape = await call(h.world, TOOL_PREVIEW, { draft: '../outside', triggers: [] });
  assert.ok(isFailed(escape));
  assert.match(textOf(escape), /越出草稿根/);
});

test('未知参数与错误形状显式拒绝', async (t) => {
  const h = await harness(t);

  const extra = await call(h.world, TOOL_PREVIEW, { files: simplePack(), bogus: 1 });
  assert.ok(isFailed(extra));
  assert.match(textOf(extra), /未知参数：bogus/);

  const both = await call(h.world, TOOL_PREVIEW, { files: simplePack(), draft: 'x' });
  assert.ok(isFailed(both));
  assert.match(textOf(both), /只能给一个/);

  const badTriggers = await call(h.world, TOOL_PREVIEW, { files: simplePack(), triggers: [1] });
  assert.ok(isFailed(badTriggers));
  assert.match(textOf(badTriggers), /triggers\[0\] 必须是字符串/);

  const badDisabled = await call(h.world, TOOL_PREVIEW, { files: simplePack(), disabled: 'lookup' });
  assert.ok(isFailed(badDisabled));
  assert.match(textOf(badDisabled), /disabled 必须是字符串数组/);
});

test('校验失败时不规划，逐条返回 code、文件与字段', async (t) => {
  const h = await harness(t);
  const files = simplePack().filter((item) => item.path !== 'modules/lookup/prompt.md');

  const outcome = await call(h.world, TOOL_PREVIEW, { files, triggers: ['direct_request'] });
  assert.ok(isFailed(outcome));
  const text = textOf(outcome);
  assert.match(text, /校验失败：1 处/);
  assert.match(text, /\[E_REF_MISSING\]/);
  assert.match(text, /modules\/lookup\/module\.yaml/);
  assert.match(text, /prompt/);
});

test('signal 已中止时不读草稿', async (t) => {
  const h = await harness(t);
  const controller = new AbortController();
  controller.abort();

  const outcome = await call(
    h.world,
    TOOL_PREVIEW,
    { draft: 'whatever', triggers: [] },
    callContext({ signal: controller.signal }),
  );
  assert.ok(isFailed(outcome));
  assert.match(textOf(outcome), /已取消/);
  assert.doesNotMatch(textOf(outcome), /不存在/);
});

test('声明式状态：预览列出声明、范围与模拟值', () => {
  const files = simplePack().map((item) =>
    item.path === 'modules/lookup/module.yaml'
      ? {
          ...item,
          text:
            `${item.text}` +
            [
              'state:',
              '  - name: energy',
              '    type: number',
              '    default: 50',
              '    min: 0',
              '    max: 100',
              '    scope: [pack, session]',
              '    label: 精力',
              '    retentionDays: 30',
              '  - name: mood',
              '    type: enum',
              '    default: calm',
              '    values: [calm, tired]',
              '',
            ].join('\n'),
        }
      : item,
  );
  const result = previewPack(files, { triggers: new Set(['direct_request']) });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.state.length, 2);
  assert.deepEqual(result.state[0], {
    moduleId: 'lookup',
    name: 'energy',
    type: 'number',
    default: 50,
    min: 0,
    max: 100,
    scope: ['pack', 'session'],
    scopeText: 'pack+session',
    label: '精力',
    panel: true,
    retentionDays: 30,
    simulated: 51,
    simulatedNote: '默认值 +1 并夹到 0–100；动作在 #53 接入',
  });
  assert.equal(result.state[1]?.simulated, 'tired');

  const text = renderPreview(result);
  assert.match(text, /状态声明（2 条/)
  assert.match(text, /lookup\/energy：类型 number/)
  assert.match(text, /模拟值：51/)
  assert.match(text, /lookup\/mood：类型 enum/)
});

test('声明式界面：工坊预览与壳 pack-ui 的 view 是同一个渲染模型', () => {
  const files: PackFile[] = [
    packFile(['modules/lookup/module.yaml'], ['panel: panel.yaml']),
    file(
      'panel.yaml',
      [
        'scene:',
        '  type: string',
        '  default: daily',
        '  label: 场景',
        '  description: 场景',
        '  storage: pack',
        '  privacy: pack',
        '  recover: 默认',
        '',
      ].join('\n'),
    ),
    file(
      'modules/lookup/module.yaml',
      [
        'id: lookup',
        'when: [direct_request]',
        'unless: []',
        'inject: [turn_event]',
        'prompt: modules/lookup/prompt.md',
        'reads: [scene]',
        'state:',
        '  - {name: energy, type: number, default: 50, min: 0, max: 100}',
        'rules:',
        '  - id: boost',
        '    when: always',
        '    actions:',
        "      - {type: expression, text: '加油'}",
        'tools:',
        '  - id: lookup_local',
        '    implementation: builtin.local_dictionary',
        '    permissions: [dictionary.read_current_session, prompt.inject.lookup]',
        'uiLimits: {maxListItems: 20}',
        'uiView:',
        '  title: 卡片',
        '  root:',
        '    type: page',
        '    title: 页面',
        '    children:',
        '      - {type: text, binding: {source: panel, name: scene}}',
        '      - {type: progress, binding: {source: state, name: energy}}',
        '      - {type: button, label: 加油, action: boost}',
        '      - {type: list, id: items, binding: {source: state, name: energy}, pageSize: 5}',
        '      - {type: search, target: items}',
        '',
      ].join('\n'),
    ),
    promptFile('lookup', '查词典。\n'),
  ];

  const result = previewPack(files, { triggers: new Set(['direct_request']) });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
  if (!result.ok) return;
  assert.equal(result.ui.length, 1);
  const preview = result.ui[0]!;
  assert.equal(preview.title, '卡片');
  assert.deepEqual(preview.actions, ['boost']);
  assert.equal(preview.model.root.children?.[0]?.valueText, 'daily');
  assert.equal(preview.model.root.children?.[1]?.valueText, '51/100');
  assert.equal(preview.model.root.children?.[3]?.rows?.length, 1);
  assert.equal(preview.limits.maxListItems, 20);

  const text = renderPreview(result);
  assert.match(text, /声明式界面（1 个模块/);
  assert.match(text, /动作：boost/);
  assert.match(text, /text = daily/);

  // 壳侧：同一份包经共享校验器后，packUiView 得到同一个模型（同源，不是两套实现）。
  const validated = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.issues));
  if (!validated.ok) return;
  const module = validated.modules[0]!;
  const texts = new Map(files.map((item) => [item.path, item.text] as const));
  const specs = panelSpecs(texts, validated.playbook.panel);
  const simulated = new Map(
    (module.state ?? []).map(
      (declaration) => [declaration.name, simulateStateValue(declaration).value] as const,
    ),
  );
  const shellModel = packUiView(
    {
      pack: () => ({
        dir: '/tmp/preview-pack',
        playbook: validated.playbook,
        modules: validated.modules,
        files: texts,
      }),
      moduleBlocked: () => undefined,
      approvedPackHash: undefined,
      panelValue: (_module, key) => resolvePanelValue(key, specs[key], {}).value,
      stateValue: (_module, declaration) => ({
        value: simulated.get(declaration.name),
        usedDefault: false,
        visible: true,
      }),
      runRuleAction: () => ({ status: 'executed' }),
    },
    [
      {
        packId: validated.playbook.id,
        version: validated.playbook.version,
        moduleId: module.id,
      },
    ],
  ) as { model: unknown };
  assert.deepEqual(shellModel.model, preview.model);
});
