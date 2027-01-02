/**
 * workshop_preview 的纯规划层：不读磁盘、不碰宿主、不执行包内代码。
 *
 * 输入是一组包文件与一轮事件事实，输出是：
 * - 开包时的静态前缀规划与当轮规划，各自带挂载、跳过与冲突
 *   （触发匹配与注入规划全部来自共享包，本文件不复制壳的实现）；
 * - 每条注入通道实际会进入的文本：static_prefix 正文、turn_event 附注、tool_receipt 按需内容；
 * - 每条通道的字符数、字节数与近似 token；
 * - 目录、list 回执与冷启动的基线成本说明。
 *
 * 口径按壳的真实行为：
 * - static_prefix 在开包时组装（见壳的 StaticPrefixCache）：事实是 always + speaker_unknown
 *   + 当前停用/未授权，同一启用期内逐字节不变，不随每轮触发词变化。
 * - turn_event 与 tool_receipt 用本轮事实。
 * - 正文按壳实际注入的文本量：每段 trim，static_prefix 与 turn_event 以 '\n\n' 连接；
 *   tool_receipt 只计提示词正文，工具返回正文未计入。
 *
 * 未挂载模块的正文不进入结果：只有规划器挂载的模块才会去文件集合里取提示词。
 */
import {
  BYTES_PER_TOKEN,
  INJECTION_CHANNELS,
  INJECTION_DELIVERY,
  RULE_HARD_LIMITS,
  TRIGGER_VOCABULARY,
  buildUiRenderModel,
  collectionLimitsOf,
  evaluateMachine,
  isDeclarativeTool,
  isFlowOnlyTool,
  isToolBinding,
  machineStateName,
  normalizePath,
  planTurn,
  requiresUnmetHint,
  resolvePanelValue,
  resolveStateValue,
  ruleActionPermission,
  panelSpecs,
  stateScopeText,
  toolResultRefs,
  uiViewActions,
  uiViewBindings,
  utf8Length,
  validatePack,
} from 'humanlike-playbook-schema';
import type {
  CollectionDeclaration,
  CollectionFieldDeclaration,
  CollectionLimits,
  CollectionOperation,
  DeclarativeTool,
  EventFieldDeclaration,
  EventLimits,
  InjectionChannel,
  InjectionDelivery,
  ModuleManifest,
  PackFile,
  PlanConflict,
  Playbook,
  RuleAction,
  RuleLimits,
  RuleNode,
  RuleOperand,
  SkippedModule,
  StateDeclaration,
  StateScopeWord,
  StateType,
  TurnFacts,
  TurnPlan,
  UiLimits,
  UiRenderModel,
  ValidationIssue,
  WhenExpr,
  WhenNode,
  WhenOperand,
} from 'humanlike-playbook-schema';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';

/** 注入条目的来源：某个模块，或包级 always 文件（常驻导航）。 */
export type InjectionSource =
  | { readonly kind: 'module'; readonly moduleId: string }
  | { readonly kind: 'playbook_always' };

export interface TextCost {
  /** Unicode 码点数。 */
  readonly chars: number;
  /** UTF-8 字节数。 */
  readonly bytes: number;
  /** round(bytes / BYTES_PER_TOKEN)。 */
  readonly approxTokens: number;
}

/** 一条通道条目：来源、通道、投递方式、会进入的文本与大小。 */
export interface InjectionEntry extends TextCost {
  readonly source: InjectionSource;
  readonly channel: InjectionChannel;
  readonly delivery: InjectionDelivery;
  /** 壳实际会注入的正文（已 trim；空白正文不生成条目）。 */
  readonly text: string;
}

export interface MountedPreview {
  readonly id: string;
  readonly channels: readonly InjectionChannel[];
  readonly priority: number | null;
  /** 该模块在本次规划里的通道条目；同一模块在两种规划里各有一份。 */
  readonly moduleEntries: readonly InjectionEntry[];
}

/** 一次规划用的事实，原样列出便于复算。 */
export interface FactsView {
  readonly triggers: readonly string[];
  readonly disabled: readonly string[];
  readonly unauthorized: readonly string[];
}

export interface PlanPreview {
  /** static_prefix：开包时组装；turn：本轮事件附注与按需回执。 */
  readonly scope: 'static_prefix' | 'turn';
  readonly facts: FactsView;
  readonly mounted: readonly MountedPreview[];
  readonly skipped: readonly SkippedModule[];
  readonly conflicts: readonly PlanConflict[];
}

export interface ChannelCost extends TextCost {
  readonly channel: InjectionChannel;
  readonly entries: number;
}

export interface BaselineCost extends TextCost {
  readonly text: string;
}

export interface PreviewBaseline {
  /** 全部模块声明逐行列出；即使没有模块挂载也要付。 */
  readonly catalog: BaselineCost;
  /** 当前可用能力清单（list 回执）；list 没有当轮上下文，按开包事实规划。 */
  readonly list: BaselineCost;
  /** 冷启动没有可估算的固定正文，只给说明，不编数字。 */
  readonly coldStart: { readonly estimated: false; readonly note: string };
}

/**
 * 一条状态声明的预览（#52）：声明本身 + 一个模拟值。
 * 模拟值只演示类型与范围，不执行任何动作（动作在 #53 接入）。
 */
export interface StatePreview {
  readonly moduleId: string;
  readonly name: string;
  readonly type: StateType;
  readonly default: unknown;
  readonly min?: number;
  readonly max?: number;
  readonly values?: readonly string[];
  readonly scope: readonly StateScopeWord[];
  readonly scopeText: string;
  readonly label?: string;
  readonly description?: string;
  readonly panel: boolean;
  readonly retentionDays?: number;
  /** 这条声明是状态机的当前状态时，机器 id（面板只读）。 */
  readonly machine?: string;
  readonly simulated: unknown;
  readonly simulatedNote: string;
}

/** 集合字段的预览：类型、是否必填与该类型自己的约束。 */
export interface CollectionFieldPreview {
  readonly name: string;
  readonly type: CollectionFieldDeclaration['type'];
  readonly required: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly maxLength?: number;
  readonly values?: readonly string[];
  readonly label?: string;
  readonly description?: string;
}

/**
 * 一条数据集合声明（#60）的预览：声明本身 + 有效上限。
 * 有效上限是硬上限与包声明逐项取小（包只能降低），与壳同一个 collectionLimitsOf。
 */
export interface CollectionPreview {
  readonly moduleId: string;
  readonly name: string;
  readonly label?: string;
  readonly description?: string;
  readonly fields: readonly CollectionFieldPreview[];
  readonly operations: readonly CollectionOperation[];
  readonly panel: boolean;
  readonly retentionDays?: number;
  readonly limits: CollectionLimits;
}

/** 一条集合声明的预览：不读存档、不执行任何操作。 */
function collectionPreviewOf(moduleId: string, declaration: CollectionDeclaration): CollectionPreview {
  return {
    moduleId,
    name: declaration.name,
    ...(declaration.label === undefined ? {} : { label: declaration.label }),
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
    fields: declaration.fields.map((field) => ({
      name: field.name,
      type: field.type,
      required: field.required,
      ...(field.min === undefined ? {} : { min: field.min }),
      ...(field.max === undefined ? {} : { max: field.max }),
      ...(field.maxLength === undefined ? {} : { maxLength: field.maxLength }),
      ...(field.values === undefined ? {} : { values: field.values }),
      ...(field.label === undefined ? {} : { label: field.label }),
      ...(field.description === undefined ? {} : { description: field.description }),
    })),
    operations: declaration.operations,
    panel: declaration.panel,
    ...(declaration.retentionDays === undefined ? {} : { retentionDays: declaration.retentionDays }),
    limits: collectionLimitsOf(declaration),
  };
}

/** 声明式工具的一个参数：名字、类型、是否必填与说明。 */export interface ToolParameterPreview {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly description?: string;
}

/** 声明式工具的一个动作：类型、目标状态、需要的权限与表达正文。 */
export interface ToolActionPreview {
  readonly type: RuleAction['type'];
  readonly state?: string;
  readonly permission: string;
  readonly text?: string;
}

/**
 * 一条声明式工具的预览（#54）：只读声明，不执行任何动作。
 * resultRefs 是模板真正引用的状态与输入，校验器已保证它们都已声明。
 */
export interface ToolPreview {
  readonly moduleId: string;
  readonly id: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly parameters: readonly ToolParameterPreview[];
  readonly actions: readonly ToolActionPreview[];
  readonly result?: string;
  readonly resultRefs: {
    readonly states: readonly string[];
    readonly inputs: readonly string[];
  };
}

/**
 * 模块事件（#57）的预览：只列声明，不执行任何链。
 * 事件名、字段类型/范围与处理器引用都来自共享校验器的归一化结果。
 */
export interface EventFieldPreview {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  /** 范围/取值/长度的结构化说明。 */
  readonly detail: string;
}

export interface EventEmitPreview {
  readonly name: string;
  readonly fields: readonly EventFieldPreview[];
}

export interface EventHandlerPreview {
  readonly event: string;
  readonly rules: readonly string[];
  readonly actions: number;
}

export interface EventPreview {
  readonly moduleId: string;
  readonly emits: readonly EventEmitPreview[];
  readonly handlers: readonly EventHandlerPreview[];
  readonly limits?: EventLimits;
}

/** 一条迁移的预览：端点、条件文本、动作与各自的权限名。 */
export interface MachineTransitionPreview {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly when?: string;
  readonly actions: readonly {
    readonly type: RuleAction['type'];
    readonly state?: string;
    readonly text?: string;
    readonly permission: string;
  }[];
}

/**
 * 状态机（#58）的预览：声明 + 用共享纯解释器跑出的示例计划。
 * simulated 与壳/工坊模拟调用同一个 evaluateMachine，输入相同就结果相同。
 */
export interface MachinePreview {
  readonly moduleId: string;
  readonly id: string;
  /** 机器当前状态在 #52 状态表里的名字（machine.<id>）。 */
  readonly stateName: string;
  readonly initial: string;
  readonly states: readonly string[];
  readonly scope: readonly StateScopeWord[];
  readonly scopeText: string;
  readonly limits: RuleLimits;
  readonly transitions: readonly MachineTransitionPreview[];
  readonly simulated: {
    readonly facts: readonly string[];
    readonly steps: readonly string[];
    readonly state: string;
    readonly stopped?: string;
  };
}

/** 一个字段的范围说明：类型 + 该类型自己的约束，不编造没有的约束。 */
function eventFieldDetail(field: EventFieldDeclaration): string {
  switch (field.type) {
    case 'boolean':
      return 'boolean';
    case 'string':
      return field.maxLength === undefined ? 'string' : `string≤${field.maxLength}`;
    case 'number': {
      if (field.min !== undefined && field.max !== undefined) return `number[${field.min},${field.max}]`;
      if (field.min !== undefined) return `number≥${field.min}`;
      if (field.max !== undefined) return `number≤${field.max}`;
      return 'number';
    }
    case 'enum':
      return `enum(${(field.values ?? []).join('、')})`;
    case 'array':
      return `array<${field.itemType ?? '?'}>≤${field.maxItems ?? 0}`;
  }
}

export interface PreviewSuccess {
  readonly ok: true;
  readonly playbook: { readonly id: string; readonly version: string };
  /** 声明式状态：每条声明的类型、默认值、范围、作用域与模拟值。 */
  readonly state: readonly StatePreview[];
  /** 数据集合（#60）：字段、操作、面板可见性、保留期与有效上限。 */
  readonly collections: readonly CollectionPreview[];
  /** 声明式工具：id、说明、参数字段、动作与模板引用（只预览，不执行）。 */
  readonly tools: readonly ToolPreview[];
  /** 声明式界面（#55）：与壳共用同一份校验器与渲染模型。 */
  readonly ui: readonly UiPreview[];
  /** 模块事件（#57）：每模块的 emit / on 声明与降低后的上限。 */
  readonly events: readonly EventPreview[];
  /** 状态机（#58）：声明、迁移图与共享解释器的示例计划。 */
  readonly machine: readonly MachinePreview[];
  /** 包级 always 文件：不属于任何模块，但进静态前缀。 */
  readonly alwaysPrompt?: InjectionEntry;
  /** 开包时的静态前缀规划（always + speaker_unknown + 停用/未授权）。 */
  readonly staticPrefix: PlanPreview;
  /** 本轮的规划（事件附注与按需回执）。 */
  readonly turn: PlanPreview;
  /** 三条通道固定都在，没内容时计数为 0。 */
  readonly channels: readonly ChannelCost[];
  readonly total: {
    readonly auto: TextCost;
    readonly onDemand: TextCost;
    readonly all: TextCost;
  };
  readonly baseline: PreviewBaseline;
  readonly notes: readonly string[];
}

/**
 * 一个模块的声明式界面预览（#55）：与壳 pack-ui 的 view 用同一个
 * buildUiRenderModel，输入也是同一类值（面板默认值与模拟状态值）。
 */
export interface UiPreview {
  readonly moduleId: string;
  readonly title?: string;
  /** 界面里声明的动作 id（本模块规则）。 */
  readonly actions: readonly string[];
  readonly model: UiRenderModel;
  readonly limits: UiLimits;
}

export interface PreviewFailure {
  readonly ok: false;
  readonly issues: readonly ValidationIssue[];
}

export type PreviewResult = PreviewSuccess | PreviewFailure;

/* ── 度量 ───────────────────────────────────────────────────────── */

/** 量一段文本。字符按码点，不按 UTF-16 单元；字节用共享包的 UTF-8 口径。 */
export function measureText(text: string): TextCost {
  const bytes = utf8Length(text);
  return { chars: [...text].length, bytes, approxTokens: Math.round(bytes / BYTES_PER_TOKEN) };
}

/** 多条独立载荷（如每次工具回执）的合计：先累加字节，再除一次。 */
function sumCosts(costs: readonly TextCost[]): TextCost {
  let chars = 0;
  let bytes = 0;
  for (const cost of costs) {
    chars += cost.chars;
    bytes += cost.bytes;
  }
  return { chars, bytes, approxTokens: Math.round(bytes / BYTES_PER_TOKEN) };
}

/** 壳把多段正文用 '\n\n' 连接后一次注入；通道成本必须按连接后的文本算。 */
function joinedCost(texts: readonly string[]): TextCost {
  return measureText(texts.join('\n\n'));
}

/** 内部不变量：校验已通过时，规划结果不该再出现缺模块、缺文件这类情况。 */
function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`工坊内部错误：${message}`);
}

/* ── 文件与规划 ─────────────────────────────────────────────────── */

/**
 * 文件集合按共享的 normalizePath 建索引，不自己写 canonicalPath。
 * 校验器已对同一份集合通过：路径一定合法、也不会有重复。
 */
function textByPath(files: readonly PackFile[]): Map<string, string> {
  const texts = new Map<string, string>();
  for (const file of files) {
    const normalized = normalizePath(file.path);
    invariant(normalized.ok, `文件路径没有通过归一化：${file.path}`);
    invariant(!texts.has(normalized.path), `同一路径出现了两次：${normalized.path}`);
    texts.set(normalized.path, file.text);
  }
  return texts;
}

function factsView(facts: TurnFacts): FactsView {
  return {
    triggers: [...facts.triggers],
    disabled: [...(facts.disabledModules ?? [])],
    unauthorized: [...(facts.unauthorizedModules ?? [])],
  };
}

function entryOf(source: InjectionSource, channel: InjectionChannel, text: string): InjectionEntry {
  return { source, channel, delivery: INJECTION_DELIVERY[channel], text, ...measureText(text) };
}

interface SectionSpec {
  readonly scope: PlanPreview['scope'];
  readonly facts: TurnFacts;
  readonly plan: TurnPlan;
  readonly byId: ReadonlyMap<string, ModuleManifest>;
  readonly texts: ReadonlyMap<string, string>;
  /** 这次规划真正投递的通道；别的通道即使挂载也不进入本次注入。 */
  readonly channels: readonly InjectionChannel[];
}

interface SectionResult {
  readonly section: PlanPreview;
  readonly entries: readonly InjectionEntry[];
}

function planPreview(spec: SectionSpec): SectionResult {
  const mounted: MountedPreview[] = [];
  const entries: InjectionEntry[] = [];

  for (const item of spec.plan.mounted) {
    const module = spec.byId.get(item.id);
    invariant(module !== undefined, `规划器挂载了包内不存在的模块：${item.id}`);
    const promptText = spec.texts.get(module.prompt);
    invariant(promptText !== undefined, `模块 ${module.id} 的提示词不在文件集合里：${module.prompt}`);

    const trimmed = promptText.trim();
    const moduleEntries: InjectionEntry[] = [];
    for (const channel of item.channels) {
      if (!spec.channels.includes(channel)) continue;
      // 壳对空白正文不注入；只有非空正文才算成本。
      if (trimmed === '') continue;
      const entry = entryOf({ kind: 'module', moduleId: module.id }, channel, trimmed);
      moduleEntries.push(entry);
      entries.push(entry);
    }
    mounted.push({
      id: item.id,
      channels: [...item.channels],
      priority: item.priority,
      moduleEntries,
    });
  }

  return {
    section: {
      scope: spec.scope,
      facts: factsView(spec.facts),
      mounted,
      skipped: spec.plan.skipped,
      conflicts: spec.plan.conflicts,
    },
    entries,
  };
}

/**
 * when 的结构化文本：布尔树按 all/any/none 原样显示，不压平成「a+b」。
 * 空数组按数学语义标注（all/none 真、any 假），不让读者以为它是「无条件」。
 */
export function whenText(expr: WhenOperand): string {
  if (typeof expr === 'string') return expr;
  if (Array.isArray(expr)) {
    const items = expr as readonly WhenOperand[];
    return items.length === 0 ? '（空数组：恒真）' : items.map((item) => whenText(item)).join(' + ');
  }
  const node = expr as WhenNode;
  const parts: string[] = [];
  for (const key of ['all', 'any', 'none'] as const) {
    const operand = node[key];
    if (operand === undefined) continue;
    parts.push(`${key}(${operandText(key, operand)})`);
  }
  return parts.length === 0 ? '（空节点）' : parts.join(' 且 ');
}

function operandText(key: 'all' | 'any' | 'none', operand: WhenOperand): string {
  if (Array.isArray(operand) && operand.length === 0) {
    return key === 'any' ? '空数组=假' : '空数组=真';
  }
  return whenText(operand);
}

function catalogText(playbook: Playbook, modules: readonly ModuleManifest[]): string {
  const lines = [`包 ${playbook.id}@${playbook.version} 的模块目录：`];
  for (const module of modules) {
    const tools =
      module.tools
        .map(
          (tool) =>
            `${tool.id}(${isToolBinding(tool) ? tool.implementation : '声明式'}${isFlowOnlyTool(tool) ? '；仅流程' : ''})`,
        )
        .join('、') || '无';
    lines.push(
      [
        `- ${module.id}`,
        `when: ${whenText(module.when as WhenExpr)}`,
        `unless: ${module.unless.join('+') || '无'}`,
        `inject: ${module.inject.join('、')}`,
        `priority: ${module.priority === undefined ? '未声明' : String(module.priority)}`,
        `conflictGroup: ${module.conflictGroup ?? '无'}`,
        `reads: ${module.reads?.join('、') ?? '无'}`,
        `requires: ${module.requires?.join('、') ?? '无'}`,
        `state: ${module.state?.map((item) => `${item.name}(${item.type})`).join('、') ?? '无'}`,
        `collections: ${
          module.collections
            ?.map(
              (item) =>
                `${item.name}(${item.fields.length} 字段；${item.operations.join('/')}${item.panel ? '' : '；面板隐藏'})`,
            )
            .join('、') ?? '无'
        }`,
        `machine: ${module.machine === undefined ? '无' : `${module.machine.id}（初始 ${module.machine.initial}；${module.machine.states.length} 状态 / ${module.machine.transitions.length} 迁移）`}`,
        `ui: ${module.uiView === undefined ? '无' : `${module.uiView.root.type}（动作 ${uiViewActions(module.uiView).join('、') || '无'}）`}`,
        `prompt: ${module.prompt}`,
        `tools: ${tools}`,
      ].join('；'),
    );
  }
  return lines.join('\n');
}

/**
 * 一条声明的模拟值：只演示类型与范围，不执行任何动作。
 * 动作、条件与真实状态迁移在 #53 接入；这里给工坊一个可预期的示例值。
 */
export function simulateStateValue(declaration: StateDeclaration): {
  readonly value: unknown;
  readonly note: string;
} {
  switch (declaration.type) {
    case 'boolean':
      return { value: !declaration.default, note: '取反演示；动作在 #53 接入' };
    case 'number': {
      const min = declaration.min ?? Number.NEGATIVE_INFINITY;
      const max = declaration.max ?? Number.POSITIVE_INFINITY;
      const base = declaration.default as number;
      const candidate = base === max && base > min ? base - 1 : base + 1;
      return {
        value: Math.min(Math.max(candidate, min), max),
        note: `默认值 +1 并夹到 ${String(min)}–${String(max)}；动作在 #53 接入`,
      };
    }
    case 'enum': {
      const values = declaration.values ?? [];
      const index = values.indexOf(declaration.default as string);
      return {
        value: values[(index + 1) % values.length] ?? declaration.default,
        note: '轮换到下一个枚举值；动作在 #53 接入',
      };
    }
    case 'string':
      return {
        value: declaration.default,
        note: '字符串没有可安全推导的变化：显示默认值；动作在 #53 接入',
      };
  }
}

/**
 * 一条声明式工具的预览：只读声明，不跑动作。
 * 动作用的权限名由共享包 ruleActionPermission 给出（与壳同一份），不在这里拼字符串。
 */
function toolPreviewOf(moduleId: string, tool: DeclarativeTool): ToolPreview {
  const parameters = Object.entries(tool.input?.properties ?? {}).map(([name, field]) => ({
    name,
    type: field.type,
    required: (tool.input?.required ?? []).includes(name),
    ...(field.description === undefined ? {} : { description: field.description }),
  }));
  const actions = tool.actions.map((action) => ({
    type: action.type,
    ...(action.type === 'expression'
      ? { text: action.text }
      : action.type === 'emit'
        ? { text: `emit ${action.event}` }
        : action.type === 'collection'
          ? { text: `collection ${action.collection} ${action.op}` }
          : { state: action.state }),
    permission: ruleActionPermission(action, moduleId),
  }));
  const refs = tool.result === undefined ? { states: [], inputs: [] } : toolResultRefs(tool.result);
  return {
    moduleId,
    id: tool.id,
    description: tool.description,
    permissions: [...tool.permissions],
    parameters,
    actions,
    ...(tool.result === undefined ? {} : { result: tool.result }),
    resultRefs: { states: refs.states, inputs: refs.inputs },
  };
}

/** 一条状态声明的预览：声明原样 + 作用域文字 + 模拟值。 */
function statePreviewOf(
  moduleId: string,
  declaration: StateDeclaration,
  machine?: ModuleManifest['machine'],
): StatePreview {
  const simulated = simulateStateValue(declaration);
  return {
    moduleId,
    name: declaration.name,
    type: declaration.type,
    default: declaration.default,
    ...(declaration.min === undefined ? {} : { min: declaration.min }),
    ...(declaration.max === undefined ? {} : { max: declaration.max }),
    ...(declaration.values === undefined ? {} : { values: declaration.values }),
    scope: declaration.scope,
    scopeText: stateScopeText(declaration),
    ...(declaration.label === undefined ? {} : { label: declaration.label }),
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
    panel: declaration.panel,
    ...(declaration.retentionDays === undefined
      ? {}
      : { retentionDays: declaration.retentionDays }),
    ...(machine === undefined || declaration.name !== machineStateName(machine.id)
      ? {}
      : { machine: machine.id }),
    simulated: simulated.value,
    simulatedNote: simulated.note,
  };
}

/**
 * 条件树的结构化文本：触发词、数组 AND 与布尔树原样显示，状态比较叶子写成
 * `state op value`。只用于预览，不参与判定（判定是共享包的 evaluateRuleCondition）。
 */
export function ruleOperandText(operand: RuleOperand): string {
  if (typeof operand === 'string') return operand;
  if (Array.isArray(operand)) {
    const items = operand as readonly RuleOperand[];
    return items.length === 0 ? '（空数组）' : items.map(ruleOperandText).join(' + ');
  }
  const node = operand as RuleNode;
  if (typeof node.state === 'string') {
    return `${node.state} ${node.op ?? 'eq'} ${JSON.stringify(node.value)}`;
  }
  const parts: string[] = [];
  for (const key of ['all', 'any', 'none'] as const) {
    const clause = node[key];
    if (clause !== undefined) parts.push(`${key}(${ruleOperandText(clause)})`);
  }
  return parts.length === 0 ? '（空节点）' : parts.join(' 且 ');
}

/**
 * 一个模块的状态机预览：声明 + 共享解释器在默认值上的示例计划。
 * 与壳、工坊模拟调用同一个 evaluateMachine。
 */
function machinePreviewOf(module: ModuleManifest): MachinePreview | undefined {
  const machine = module.machine;
  if (machine === undefined) return undefined;
  const declarations = module.state ?? [];
  const values: Record<string, unknown> = {};
  for (const declaration of declarations) {
    values[declaration.name] = resolveStateValue(declaration, undefined).value;
  }
  const limits = module.machineLimits ?? RULE_HARD_LIMITS;
  const evaluation = evaluateMachine({
    machine,
    declarations,
    facts: new Set(['always']),
    values,
    limits,
  });
  return {
    moduleId: module.id,
    id: machine.id,
    stateName: machineStateName(machine.id),
    initial: machine.initial,
    states: machine.states,
    scope: machine.scope,
    scopeText: machine.scope.join('+'),
    limits,
    transitions: machine.transitions.map((transition) => ({
      id: transition.id,
      from: transition.from,
      to: transition.to,
      ...(transition.when === undefined ? {} : { when: ruleOperandText(transition.when) }),
      actions: transition.actions.map((action) => ({
        type: action.type,
        ...(action.type === 'expression'
          ? { text: action.text }
          : action.type === 'emit'
            ? { text: `emit ${action.event}` }
            : action.type === 'collection'
              ? { text: `collection ${action.collection} ${action.op}` }
              : { state: action.state }),
        permission: ruleActionPermission(action, module.id),
      })),
    })),
    simulated: {
      facts: ['always'],
      steps: evaluation.steps.map(
        (step) => `${step.transitionId}: ${step.from} → ${step.to}`,
      ),
      state: evaluation.state,
      ...(evaluation.stopped === undefined
        ? {}
        : { stopped: `${evaluation.stopped.reason}: ${evaluation.stopped.message}` }),
    },
  };
}

function listText(
  playbook: Playbook,
  mounted: readonly MountedPreview[],
  byId: ReadonlyMap<string, ModuleManifest>,
): string {
  const header = `可用能力（包 ${playbook.id}@${playbook.version}）：`;
  if (mounted.length === 0) return `${header}\n（没有可用能力）`;
  const lines = [header];
  for (const item of mounted) {
    const module = byId.get(item.id);
    invariant(module !== undefined, `可用能力清单里出现了包内不存在的模块：${item.id}`);
    lines.push(`- ${item.id}：模块（通道：${item.channels.join('、')}）`);
    for (const tool of module.tools) {
      // 模型视角下仅流程工具等于不存在：list 回执同步隐藏。
      if (isFlowOnlyTool(tool)) continue;
      lines.push(
        `- ${item.id}/${tool.id}（${isToolBinding(tool) ? tool.implementation : '声明式'}）`,
      );
    }
  }
  return lines.join('\n');
}

/* ── 预览 ───────────────────────────────────────────────────────── */

/** 规划一轮预览。同一输入永远得到同一结果；不读磁盘、不看时间、不调模型。 */
export function previewPack(files: readonly PackFile[], facts: TurnFacts): PreviewResult {
  const validated = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  if (!validated.ok) return { ok: false, issues: validated.issues };

  const { playbook, modules } = validated;
  const byId = new Map(modules.map((module) => [module.id, module] as const));
  const texts = textByPath(files);
  const notes: string[] = [];
  // 状态与工具声明按模块顺序展开：同一份清单在壳与工坊得到同一个顺序。
  const state = modules.flatMap((module) =>
    (module.state ?? []).map((declaration) => statePreviewOf(module.id, declaration, module.machine)),
  );
  const machine = modules.flatMap((module) => {
    const item = machinePreviewOf(module);
    return item === undefined ? [] : [item];
  });
  const collections = modules.flatMap((module) =>
    (module.collections ?? []).map((declaration) => collectionPreviewOf(module.id, declaration)),
  );
  const tools = modules.flatMap((module) =>
    module.tools
      .filter(isDeclarativeTool)
      .map((declaration) => toolPreviewOf(module.id, declaration)),
  );
  // 声明式界面（#55）：值与壳同类（面板默认值 + 模拟状态值），模型同一个函数。
  const panelSpec = panelSpecs(texts, playbook.panel);
  const simulatedState = new Map(
    state.map((item) => [`${item.moduleId}/${item.name}`, item.simulated] as const),
  );
  const ui: UiPreview[] = modules.flatMap((module) => {
    const view = module.uiView;
    if (view === undefined) return [];
    const panel: Record<string, unknown> = {};
    const stateValues: Record<string, unknown> = {};
    for (const binding of uiViewBindings(view)) {
      if (binding.source === 'panel') {
        panel[binding.name] = resolvePanelValue(binding.name, panelSpec[binding.name], {}).value;
      } else {
        const value = simulatedState.get(`${module.id}/${binding.name}`);
        if (value !== undefined) stateValues[binding.name] = value;
      }
    }
    return [
      {
        moduleId: module.id,
        ...(view.title === undefined ? {} : { title: view.title }),
        actions: uiViewActions(view),
        model: buildUiRenderModel(view, { panel, state: stateValues }),
        limits: view.limits,
      },
    ];
  });

  // 模块事件（#57）：只列归一化后的声明；链回放是单独的入口（simulateEventChain）。
  const events: EventPreview[] = modules.flatMap((module) => {
    const emits = module.events?.emit ?? [];
    const handlers = module.events?.on ?? [];
    if (emits.length === 0 && handlers.length === 0 && module.eventLimits === undefined) return [];
    return [
      {
        moduleId: module.id,
        emits: emits.map((item) => ({
          name: item.name,
          fields: item.fields.map((field) => ({
            name: field.name,
            type: field.type,
            required: field.required,
            detail: eventFieldDetail(field),
          })),
        })),
        handlers: handlers.map((handler) => ({
          event: handler.event,
          rules: [...handler.rules],
          actions: handler.actions.length,
        })),
        ...(module.eventLimits === undefined ? {} : { limits: module.eventLimits }),
      },
    ];
  });

  // 开包事实：always 恒真，没有当轮上下文（speaker_unknown），再叠加停用与授权。
  // 壳的静态前缀就是这样组装的，之后整段缓存，不随每轮触发词重算。
  const packOpenFacts: TurnFacts = {
    triggers: new Set(['always', 'speaker_unknown']),
    disabledModules: facts.disabledModules,
    unauthorizedModules: facts.unauthorizedModules,
  };
  const staticPlan = planTurn(modules, packOpenFacts);
  const turnPlan = planTurn(modules, facts);

  // requires 未满足：与壳的 list / exec 同一句「暂时无法加载 + 解决办法」，两处不各写文案。
  const unmet = new Map<string, string[]>();
  for (const skipped of [...staticPlan.skipped, ...turnPlan.skipped]) {
    if (skipped.reason !== 'requires_unmet') continue;
    if (!unmet.has(skipped.id)) unmet.set(skipped.id, [...(skipped.missing ?? [])]);
  }
  for (const [id, missing] of unmet) notes.push(requiresUnmetHint(id, missing));

  const staticPreview = planPreview({
    scope: 'static_prefix',
    facts: packOpenFacts,
    plan: staticPlan,
    byId,
    texts,
    channels: ['static_prefix'],
  });
  const turnPreview = planPreview({
    scope: 'turn',
    facts,
    plan: turnPlan,
    byId,
    texts,
    channels: ['turn_event', 'tool_receipt'],
  });

  let alwaysPrompt: InjectionEntry | undefined;
  if (playbook.always !== undefined) {
    const text = texts.get(playbook.always);
    invariant(text !== undefined, `包级 always 文件不在文件集合里：${playbook.always}`);
    if (text.trim() !== '') {
      alwaysPrompt = entryOf({ kind: 'playbook_always' }, 'static_prefix', text.trim());
    }
  }

  // 通道成本按壳实际注入的文本：静态前缀与当轮附注各自 '\n\n' 连接；
  // 工具回执每次调用单独返回，按条目累加。
  const staticEntries = staticPreview.entries.filter((entry) => entry.channel === 'static_prefix');
  const staticTexts = [
    ...(alwaysPrompt === undefined ? [] : [alwaysPrompt.text]),
    ...staticEntries.map((entry) => entry.text),
  ];
  const turnNoteEntries = turnPreview.entries.filter((entry) => entry.channel === 'turn_event');
  const receiptEntries = turnPreview.entries.filter((entry) => entry.channel === 'tool_receipt');

  const costByChannel: Record<InjectionChannel, TextCost> = {
    static_prefix: joinedCost(staticTexts),
    turn_event: joinedCost(turnNoteEntries.map((entry) => entry.text)),
    tool_receipt: sumCosts(receiptEntries),
  };
  const countByChannel: Record<InjectionChannel, number> = {
    static_prefix: staticEntries.length + (alwaysPrompt === undefined ? 0 : 1),
    turn_event: turnNoteEntries.length,
    tool_receipt: receiptEntries.length,
  };

  const channels: ChannelCost[] = INJECTION_CHANNELS.map((channel) => ({
    channel,
    entries: countByChannel[channel],
    ...costByChannel[channel],
  }));

  const auto = sumCosts([costByChannel.static_prefix, costByChannel.turn_event]);
  const onDemand = costByChannel.tool_receipt;
  const all = sumCosts([auto, onDemand]);

  const triggers = [...facts.triggers];
  const disabled = [...(facts.disabledModules ?? [])];
  const unauthorized = [...(facts.unauthorizedModules ?? [])];

  const unknownTriggers = triggers.filter((token) => !TRIGGER_VOCABULARY.includes(token));
  if (unknownTriggers.length > 0) {
    notes.push(`未知触发词（不在共享词表里，永远不会命中）：${unknownTriggers.join('、')}`);
  }
  const strayDisabled = disabled.filter((id) => !byId.has(id));
  if (strayDisabled.length > 0) notes.push(`disabled 里的模块不在包内：${strayDisabled.join('、')}`);
  const strayUnauthorized = unauthorized.filter((id) => !byId.has(id));
  if (strayUnauthorized.length > 0) notes.push(`unauthorized 里的模块不在包内：${strayUnauthorized.join('、')}`);

  // 显式警告：声明 static_prefix 的模块只在当轮触发词下挂载，静态前缀里不会有它。
  const staticMounted = new Set(staticPlan.mounted.map((item) => item.id));
  for (const item of turnPlan.mounted) {
    if (staticMounted.has(item.id)) continue;
    const module = byId.get(item.id);
    invariant(module !== undefined, `规划器挂载了包内不存在的模块：${item.id}`);
    if (!module.inject.includes('static_prefix')) continue;
    notes.push(
      `模块 ${item.id} 声明 static_prefix，但只在当轮触发词下挂载：壳的静态前缀在开包时组装，本轮不会把它加进前缀，要等重新开包。`,
    );
  }

  if (turnPlan.mounted.length === 0) {
    notes.push('本轮没有模块挂载：当轮注入正文为 0 字符（0 tokens）；但目录、list 回执与冷启动仍计成本，见基线。');
  } else {
    notes.push('未挂载的模块不注入正文；目录、list 回执与冷启动仍计成本，见基线。');
  }
  notes.push('static_prefix 在开包时组装：这里用 always + speaker_unknown + 当前停用/未授权单独规划，不随本轮触发词变化。');
  if (onDemand.chars > 0) notes.push('tool_receipt 只计提示词正文；工具返回正文未计入。');

  const catalog = catalogText(playbook, modules);
  const list = listText(playbook, staticPreview.section.mounted, byId);

  return {
    ok: true,
    playbook: { id: playbook.id, version: playbook.version },
    state,
    collections,
    tools,
    ui,
    events,
    machine,
    ...(alwaysPrompt === undefined ? {} : { alwaysPrompt }),
    staticPrefix: staticPreview.section,
    turn: turnPreview.section,
    channels,
    total: { auto, onDemand, all },
    baseline: {
      catalog: { text: catalog, ...measureText(catalog) },
      list: { text: list, ...measureText(list) },
      coldStart: {
        estimated: false,
        note: '读包、解析、校验、注册实现没有可估算的固定正文，不计入数字。',
      },
    },
    notes,
  };
}
