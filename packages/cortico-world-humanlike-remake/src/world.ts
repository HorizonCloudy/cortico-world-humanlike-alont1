/**
 * 人味·重制壳：只对模型暴露 humanlike_list 与 humanlike_exec，这里只做编排。
 *
 * 本包的范围（#4、#5；#6 修正多会话与会话范围；#8 三级授权；#9 包覆盖与升级；
 * #10 写超时与回执查询；#11 主动联系调度）：
 * - 从数据目录读包，静态校验后挂载；未启用/校验失败不挂载。
 * - 内置包（<packageDir>/packs）与用户包（数据目录）分开；同 id 默认内置包优先，
 *   只有显式替换批准且指纹一致的用户包才例外。
 * - list 只列当前可用能力；exec 每次都重新校验会话、发言人、包版本、实现、参数与授权。
 * - A/B/C 三级授权（会话级、启用级、逐次）与待确认队列：B/C 只认面板 RPC 确认，
 *   模型文本永远不算同意；包升级/替换按权限差异逐条迁移 A 级（其余级别与旧请求失效），
 *   宿主重启、过期、撤销同样让旧授权与旧请求失效。
 * - 写权：preflight/start/每个写点前复读旧世界启用位；读不到就 fail-closed。
 *   只读时同时停写、停注入、停推事件，避免与旧世界双口风叠加。
 * - 三条注入通道：静态前缀开包时组装、当轮事件附注经 pushDeferred 随轮投递、
 *   工具详细内容随 exec 回执按需返回。动态内容绝不进系统前缀。
 * - 触发词可评估性：模块引用本轮无法评估的词时不挂载（fail-closed），不再让
 *   unless 永不命中；纯提示词包只用 always，不受影响。
 * - 当轮事实按会话分区：工具入口只取自己的那一份，不跨会话借用。
 * - 写操作先去重再执行：回执键 = 会话 + operationId，去重键 = 包 id+版本+模块+工具+会话+参数。
 *   执行前先落「执行中」，超时/中止/失去写权时保留「结果未知」：重投递只回记录，绝不重发副作用。
 *   回执生命周期在 operation-journal.ts，本文件只编排入口。
 * - 主动联系由壳统一调度：包只登记意图，发送、静默、间隔、额度、退避与去重都在
 *   proactive/ 里判定，发送前还复核启用期与授权。
 */
import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type {
  EventEnvelope,
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import {
  SKIP_REASON_TEXT,
  BYTES_PER_TOKEN,
  DEFAULT_ISOLATION_LEVEL,
  FLOW_PACK_RUN_CONSENT_COPY,
  ISOLATION_OPTIONS,
  PACK_ID_PATTERN,
  PACK_IMPLEMENTATION,
  classifyFile,
  isIsolationLevel,
  isolationNotice,
  panelDefaults,
  panelSpecs,
  requiresUnmetHint,
  resolvePanelReads,
  resolvePanelValue,
  triggerTokensOf,
  utf8Length,
  manifestEntriesOf,
  isFlowOnlyTool,
  isToolBinding,
  toolCallableBy,
  effectiveEventLimits,
  formatScope,
  machineStateName,
  toolLimitsOf,
  truncateText,
  moduleViewsOf,
  previewStartupChange,
  settingsViewsOf,
  TOOL_HARD_LIMITS,
  RUN_TIMEOUT_MS,
  SDK_DATA_LIMITS,
  coerceStateValue,
  permissionCovered,
  runStateReadPermission,
  runStateWritePermission,
  credentialReadPermission,
  dataReadPermission,
  dataWritePermission,
  dataDeletePermission,
  CAPABILITY_LIMITS,
  MODEL_CAPABILITY_NOTICE,
  NETWORK_CAPABILITY_NOTICE,
  entryReferencesTimers,
  mergeBlocklist,
} from 'humanlike-playbook-schema';
import type {
  DeclarativeTool,
  EventEmission,
  ModuleIntent,
  ModuleManifest,
  ModuleView,
  SettingsView,
  ModuleTool,
  PanelFieldSpec,
  ScopeDescriptor,
  StateDeclaration,
  ToolBinding,
  TurnFacts,
  TurnPlan,
} from 'humanlike-playbook-schema';
import { checkArgs, oneStringArg } from './args.ts';
import { modulePromptText, mountedModulesOfChannel } from './channels.ts';
import { HUMANLIKE_REMAKE_CONFIG_GROUP, HUMANLIKE_REMAKE_DEFAULTS, type HumanlikeRemakeSection } from './config.ts';
import { DATA_NAMESPACE, ENV_PROMPT_KEY, WORLD_ID, toolIdProblem, toolRef as makeToolRef, type PackIdentity, type ToolRef } from './identity.ts';
import { AuthorizationLedger, type AuthorizationGrant } from './ledger.ts';
import {
  DEFAULT_PACK_ID,
  MODULE_IDS,
  PRESET_NAMES,
  PRESET_MODULES,
  PRESET_TITLES,
  isPresetName,
  moduleEnabledKey,
  moduleIdOf,
  exemptModuleIdsOf,
  presetExemptOf,
  presetPolicy,
  selectModules,
  toolBlockedByPreset,
  zeroToolModuleIdsOf,
  type ModuleSelection,
  type PresetName,
} from './presets.ts';
import {
  PANEL_SETTINGS_DEFAULTS,
  PANEL_SETTING_KEYS,
  RP_BOOST_MODES,
  RP_BOOST_TITLES,
  STRICT_PANEL_SETTINGS,
  clonePanelSettings,
  isPanelSettingKey,
  normalizePanelSetting,
  panelSettingsOf,
  type PackPanelSettings,
} from './panel-settings.ts';
import { rpBoostEffect, staticPrefixParts, staticPrefixText } from './style.ts';
import { previewPreset, type PresetPreview } from './preset-preview.ts';
import { buildResolveInput, computePackStartup, intentKeyOf, parseModuleIntent } from './startup.ts';
import { AuthorizationService, type AuthorizationTarget } from './authorization/service.ts';
import { GrantMigrationTracker, type GrantMigrationPreview } from './authorization/migration.ts';
import { summarizePack } from './packs/diff.ts';
import { IsolationStore } from './reviewed/isolation.ts';
import { CapabilityStore, CapabilityUsageStore } from './capability-store.ts';
import { ResidentStore } from './resident-store.ts';
import { COMPOSITION_LIMITS } from 'humanlike-playbook-schema';
import { createCapabilityPortRuntime, type CapabilityPortRuntime } from './reviewed/capability-ports.ts';
import type { ResolvedEntry } from './reviewed/entry.ts';
import type { FileManifestEntry } from 'humanlike-playbook-schema';
import { startResidentSandbox, type ResidentSandboxHandle } from './reviewed/resident-sandbox.ts';
import { FLOW_CONSENT_FILE, FlowConsentStore } from './reviewed/flow-consent.ts';
import { TrustStore } from './reviewed/trust.ts';
import { runReviewed, type ReviewedPorts, type RunReviewedOptions, type RunReviewedResult } from './reviewed/isolation.ts';
import { resolveReviewedEntry, reviewedContext } from './reviewed/entry.ts';
import { effectivePackTimeoutMs, packCodeToolImplementation, type PackCodeSdkPorts } from './reviewed/pack-tool.ts';
import { PackDataSpaceStore, DATA_SPACE_DIR_NAME } from './reviewed/data-space.ts';
import { parseDataOps, parseRunStateProposal, readRunStateSnapshot } from './reviewed/run-state.ts';
import { contentHashOf } from './reviewed/manifest.ts';
import { LEVEL_POLICY, levelOfPermission, levelPurpose, maxLevel, requiredLevelOf, type AuthLevel } from './authorization/levels.ts';
import { enablementScope, sameScope, sessionScope } from './authorization/scope.ts';
import {
  AUTHORIZATION_PANEL,
  LEGACY_IMPORT_METHOD_NAMES,
  PRESET_PANEL_METHOD_NAMES,
  type PanelTool,
} from './authorization/panel.ts';
import {
  DESK_DRAWER_CONTENT,
  DESK_OWN_METHODS,
  DESK_PANEL_ID,
  deskCopyForBrowser,
  deskForward,
  deskSnapshot,
  isDeskPanel,
  type DeskFacts,
  type DeskQueues,
} from './desk.ts';
import { DESK_HANDLE_SPECS } from 'humanlike-playbook-schema';
import { PendingStore, type PendingRequest } from './pending.ts';
import { EnablementState } from './enablement.ts';
import { SYSTEM_CLOCK, type Clock } from './clock.ts';
import {
  ABORTED_BEFORE_TEXT,
  holderText,
  readLegacyEnableGate,
  writerBadge,
  writerGateOf,
  writerLamp,
  WriteBlocked,
  type ReadLegacyGate,
  type WriteHolder,
  type WritePhase,
  type WriterGate,
} from './writer.ts';
import {
  builtinPacksRoot,
  readPackDirectory,
  resolvePacksRoot,
  type LoadedPack,
  type PackLoadResult,
} from './loader.ts';
import { LegacyImporter } from './legacy-importer.ts';
import { TurnNotePump } from './note-pump.ts';
import { PackPrefixCache } from './prefix.ts';
import { hasLegacyComposition, legacyInsidePackDir, readLegacyChoice } from './packs/composition.ts';
import { loadActivePack, type MountedPacks } from './packs/mounts.ts';
import { PackManager, type PackProposal } from './packs/manager.ts';
import { PACKS_PANEL, PacksPanel, type UrlImportAuthorization } from './packs/panel.ts';
import type {
  PackImportAuthorization,
  PackImportAuthorizationRequest,
} from './packs/import.ts';
import { channelOfSenderKey, conversationKeyOf, privateLeakOf, sceneMatchOf, sceneOf } from './implementations/shared.ts';
import { claimDueThread, markThreadOffered } from './implementations/together-v4.ts';
import type { ResolveHost } from './implementations/corpus/url.ts';
import {
  RECEIPTS_PANEL,
  ReceiptStore,
  deriveReceiptDedupeKey,
  invokeReceipts,
  type ReceiptBase,
} from './receipts.ts';
import { ReceiptReviewPanel } from './receipt-panel.ts';
import { IndeterminateExecutionError, OperationJournal, PartialExecutionError, execFailure, execRejection } from './operation-journal.ts';
import {
  IMPLEMENTATIONS,
  MODULE_REGISTRY,
  TOOL_NOTE_SCENE_KEYS,
  TURN_NOTE_MODULE_PROVIDERS,
  TURN_NOTE_PROVIDERS,
  type FetchPort,
  type ImplementationContext,
  type PanelPort,
  type PersonProfile,
  type RegisteredImplementation,
} from './registry.ts';
import { MEMORY_MODULE_ID } from './modules/registrations.ts';
import { personProfileOf } from './implementations/affinity.ts';
import { MEMORY_PANEL_FACTS, MEMORY_RETENTION_DAYS, invokeMemoryPanel } from './implementations/memory.ts';
import { SOCIAL_MODULE_SWITCH_KEY, SOCIAL_PANEL, invokeSocialPanel } from './implementations/social.ts';
import { EMOTION_MODULE_SWITCH_KEY, EMOTION_PANEL, invokeEmotionPanel } from './implementations/emotion.ts';
import { CORPUS_PANEL, invokeCorpusPanel } from './implementations/corpus.ts';
import {
  HUMANIZER_MODULE_ID,
  HUMANIZER_MODULE_SWITCH_KEY,
  HUMANIZER_PANEL,
  invokeHumanizerPanel,
  maintainHumanizerProfile,
  retentionDaysOf as humanizerRetentionDaysOf,
} from './implementations/humanizer.ts';
import {
  ModuleStateStore,
  migrateLegacyFamilyState,
  type ModuleStateRoot,
  type StateWriteGuard,
} from './state.ts';
import { legacyRecoveryFor } from './legacy-family-recovery.ts';
import { conversationScopeFacts, type ScopeFacts } from './scope.ts';
import { SUPPRESSION_FILE, TombstoneLedger, deriveTombstoneKey } from './tombstones.ts';
import { DeletionCascade } from './deletion.ts';
import { ExportAuditStore } from './export-audit.ts';
import { PackAuditStore } from './pack-audit.ts';
import type { DataPlanePort, SuppressionPort } from './data-plane.ts';
import { decideScope } from 'humanlike-playbook-schema';
import { RecordIntegrity, resolveIntegrityKey } from './integrity.ts';
import { CredentialStore, deriveCredentialKey } from './credentials.ts';
import { INTEGRITY_KEY_FILE } from './integrity.ts';
import { fingerprintFiles } from './packs/fingerprint.ts';
import { GuardCanary } from './guard.ts';
import {
  StartupBaseline,
  directoryNames,
  fileDigest,
  jsonSectionDigest,
  type BaselineItem,
  type BaselineSnapshot,
} from './baseline.ts';
import { readDeploymentRisks } from './risks.ts';
import { PROACTIVE_PANEL, invokeProactive } from './proactive/panel.ts';
import { ProactiveScheduler } from './proactive/scheduler.ts';
import { FFA_PAIRING_PANEL } from './ffa-pairing/types.ts';
import { FfaPairing } from './ffa-pairing/pairing.ts';
import { invokeFfaPairing } from './ffa-pairing/panel.ts';
import { PACK_UI_PANEL, invokePackUi, packUiRulePlan, type PackUiRuleOutcome, type PackUiStateValue } from './pack-ui.ts';
import { STATE_PANEL, DeclarativeStateStore, invokeStatePanel } from './declarative-state.ts';
import {
  COLLECTIONS_PANEL,
  DeclarativeCollectionStore,
  collectionActionPortOf,
  invokeCollectionsPanel,
  scanCollectionUsage,
  type CollectionActionPort,
  type CollectionBinding,
} from './declarative-collections.ts';
import { executeRules } from './declarative-actions.ts';
import { executeMachine, type MachineExecutionResult } from './declarative-machine.ts';
import { declarativeToolImplementation, declarativeToolLevel } from './declarative-tools.ts';
import { ModuleEventBus, type ModuleEventDispatch } from './module-events.ts';
import { TimeRulesEngine, type TimeStateEntry, type TimeStateEntryRead } from './time-rules.ts';
import {
  DEBUG_HISTORY_MAX,
  DEBUG_TOOL_DESCRIPTION,
  DEBUG_TOOL_PARAMETERS,
  TOOL_DEBUG,
  runDebug,
  type DebugHistoryEntry,
  type DebugPorts,
  type DebugStateRead,
  type DebugStateReadResult,
  type DebugToolGrant,
} from './debug.ts';
import type {
  ProactiveAuthorizationCheck,
  ProactiveDeclaration,
  ProactiveEnqueue,
  ProactiveIntent,
  ProactiveOutcome,
} from './proactive/types.ts';
import { proactiveView } from './proactive/view.ts';
import {
  EXEC_ARG_KEYS,
  EXEC_TOOL_PARAMETERS,
  LIST_TOOL_PARAMETERS,
  TEXT,
  TOOL_EXEC,
  TOOL_LIST,
} from './text.ts';
import { RefreshTicker } from './ticker.ts';
import {
  CONTEXT_FREE_TRIGGERS,
  CONTEXT_FREE_TRIGGER_TOKENS,
  TURN_SCAN_LIMIT,
  incomingEvents,
  latestCursorOf,
  missingTriggerTokens,
  ownBodyOf,
  planEvaluated,
  sessionKeyOf,
  turnContextsOf,
} from './turn.ts';
import type { EvaluatedPlan, TurnContext, UnevaluableModule } from './turn.ts';
import { isAborted, isRecord, messageOf, sha256, stableJson } from './util.ts';
import { readJsonFile } from './io.ts';

export { TOOL_EXEC, TOOL_LIST };

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * 逐条签名的受管文件：顶层只有 integrity 标记，mac 在每条记录上。
 * 基线缺失时靠它认「这个数据目录被用过」，不能只看顶层 mac。
 */
const PRIOR_STATE_RECORD_ARRAYS: Readonly<Record<string, string>> = {
  'settings.json': 'authorizedTools',
  'pending.json': 'pending',
  'receipts.json': 'receipts',
};
const PACK_REFRESH_MS = 5000;
/** envPrompt 模板里的静态前缀变量名；度量脚本取值也用它，不再手抄字符串。 */
export const STATIC_PREFIX_VAR = 'humanlike_static_prefix';

/* ── humanlike_list 的挂载行：渲染与解析只此一份 ─────────────────── */

const MODULE_LINE_PREFIX = '- ';
const MODULE_LINE_MARKER = '：模块（通道：';

/** 挂载行：`- <模块 id>：模块（通道：…）`。待授权行不是这个形状。 */
export function moduleLineOf(module: Pick<ModuleManifest, 'id' | 'inject'>): string {
  return `${MODULE_LINE_PREFIX}${module.id}${MODULE_LINE_MARKER}${module.inject.join('、')}）`;
}

/**
 * 从一行解析挂载的模块 id；不是挂载行，或 id 不合共享 PACK_ID_PATTERN 时返回 undefined。
 * 模块 id 与包 id 同一条字符集规则，度量脚本不另写一份。
 */
export function mountedModuleIdOf(line: string): string | undefined {
  if (!line.startsWith(MODULE_LINE_PREFIX) || !line.endsWith('）')) return undefined;
  const body = line.slice(MODULE_LINE_PREFIX.length, -1);
  const marker = body.indexOf(MODULE_LINE_MARKER);
  if (marker <= 0) return undefined;
  const id = body.slice(0, marker);
  return PACK_ID_PATTERN.test(id) ? id : undefined;
}

/** 生产网络端口：只转发到全局 fetch，实现拿不到别的全局对象。 */
const GLOBAL_FETCH: FetchPort = (url, init) => globalThis.fetch(url, init);

/**
 * 记忆模块的面板身份：面板 id 与开关键只在子模块注册表里写一次。
 * 注册表在加载期已对账；这里取不到就是编程错误，直接抛错。
 */
const MEMORY_PANEL_ID = MODULE_REGISTRY.requirePanelId(MEMORY_MODULE_ID);
const MEMORY_MODULE_SWITCH = MODULE_REGISTRY.requireSwitchKey(MEMORY_MODULE_ID);
const FAMILY_PANELS = [MEMORY_PANEL_ID, SOCIAL_PANEL, EMOTION_PANEL, CORPUS_PANEL, HUMANIZER_PANEL] as const;
type MountedDeskFacts = DeskFacts & {
  readonly families: Readonly<Record<string, string>>;
  readonly mountKey: string;
};

/**
 * 一次模块受审代码的运行记录（面板只读显示）：
 * 隔离级别、是否真的运行、失败原因与输出。
 * 只有 runReviewed 能执行代码；block 级别下 ran 恒为 false。
 */
export interface ModuleCodeRun {
  readonly moduleId: string;
  readonly file: string;
  readonly level: 'worker' | 'subprocess' | 'block';
  readonly ran: boolean;
  readonly reason?: string;
  readonly notice: string;
  readonly output?: unknown;
  /** 该模块本次的运行模式（#124）：once 一次调用一个执行环境；resident 常驻实例。 */
  readonly runMode?: 'once' | 'resident';
}

export interface HumanlikeRemakeOptions {
  readonly cfg: HumanlikeRemakeSection;
  readonly persist?: (patch: { activePack: string; compositionMigrated?: boolean }) => void;
  readonly botDir: string;
  readonly dataDir: string;
  readonly packageDir: string;
  /** 宿主时区（WorldContext.timezone）：静默时段与每日额度按它算。宿主必填。 */
  readonly timezone: string;
  /**
   * @internal 测试缝：旧世界启用位读取器；缺省读 <botDir>/config.json。
   * 它额外收到复读阶段，测试据此在「检查通过之后、提交之前」翻转启用位；
   * 生产读取器忽略阶段参数，生产不传这个选项。
   */
  readonly readLegacyGate?: ReadLegacyGate;
  /** @internal 测试缝：时间来源；缺省用系统时钟。 */
  readonly clock?: Clock;
  /**
   * @internal 测试缝：工具级别判定器；缺省按预审实现的权限核定。
   * 只在测试里用来模拟 B/C 级实现，生产不传。
   */
  readonly levelOfTool?: (binding: ToolBinding) => AuthLevel;
  /** @internal 测试用的小窗口。生产保留最近 500 条完整终态回执。 */
  readonly receiptWindow?: number;
  /**
   * @internal 测试缝：实现目录；缺省用预审实现。
   * 只在测试里用来模拟慢实现/超时，生产不传。
   */
  readonly implementations?: ReadonlyMap<string, RegisteredImplementation>;
  /**
   * @internal 测试缝：网络端口；缺省用全局 fetch。
   * 只在测试里注入假实现，生产不传。
   */
  readonly fetch?: FetchPort;
  /**
   * @internal 测试缝：网址导入、语料与学习工具的 DNS 解析；缺省用真实解析。
   * 只在测试里注入，生产不传。
   */
  readonly resolveHost?: ResolveHost;
  /**
   * 宿主密钥读取（WorldContext.secret）：完整性签名用它，FFA 配对凭据也读它。
   * 缺省或返回空串时退回 0600 本地密钥文件，并明确告警。
   */
  readonly secret?: (name: string) => string;
  /**
   * 宿主剩余时间（毫秒，#124）：每次工具调用前现问；未提供或返回 undefined 视为不限，
   * 返回 ≤0 表示宿主已无剩余时间（不启动包代码）。
   * 实际时限 = min(宿主剩余, 用户设置 packCodeTimeoutMs, 作者推荐 recommendedTimeoutMs)。
   */
  readonly hostRemainingMs?: () => number | undefined;
  /**
   * 宿主密钥写入（WorldContext.storeSecret）：FFA 配对只在用户显式确认后调用。
   * 缺省时配对面板明确拒绝保存，不假装成功。
   */
  readonly storeSecret?: (name: string, value: string) => void;
  /**
   * 话头投递的外部闸（#129，测试缝与未来 Persona 接缝）：返回拒绝原因则跳过该话头。
   * 宿主暂停 / 投递闸门由调用方注入；话题暂停（pauses）不经过它，两类暂停互不混淆，
   * 解除宿主暂停也绝不解除话题暂停。缺省不设闸：壳侧目前没有宿主暂停信号源
   * （#81 已核：WorldHost 没有 deliveryGate）。
   */
  readonly dueThreadGate?: (input: { readonly threadId: string; readonly version: number }) =>
    | string
    | undefined;
}

/* ── 小工具 ───────────────────────────────────────────────────────── */

type SessionCheck = { readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string };

/** 会话 id 取 ToolCallContext.role；A 级授权按它划范围。 */
function sessionOf(ctx: ToolCallContext): SessionCheck {
  const id = typeof ctx.role === 'string' ? ctx.role.trim() : '';
  return id === '' ? { ok: false, reason: '没有当前会话 id，无法确定授权范围' } : { ok: true, id };
}

/** ADR-0009：模型执行包代码逐次确认。已有 C 级请求的工具沿用那一张令牌。 */
function needsRunConfirmation(binding: ModuleTool, level: AuthLevel): boolean {
  return isToolBinding(binding) && binding.implementation === PACK_IMPLEMENTATION &&
    binding.runState !== undefined && LEVEL_POLICY[level].standing;
}

interface PackCodeCall {
  readonly level: AuthLevel;
  readonly facts: ScopeFacts;
  readonly dataPlane: DataPlanePort;
  readonly sessionId: string;
  readonly toolRef: ToolRef;
  readonly token?: AuthorizationGrant;
  readonly signal?: AbortSignal;
  /** 本次调用期预算的联网计数（与普通实现同一份 noteNetwork）：超过本包上限返回拒绝原因。 */
  readonly noteNetwork?: () => string | undefined;
}

function toolScope(pack: string, sessionId: string, turn: TurnContext | undefined): ScopeFacts {
  return conversationScopeFacts({
    pack,
    sessionId,
    senderKeys: turn?.senderKeys ?? new Set<string>(),
    speakerIds: turn?.speakerIds ?? new Set<string>(),
    triggers: turn?.triggers ?? new Set<string>(),
  });
}

function sameConversation(before: ScopeFacts, after: ScopeFacts): boolean {
  return stableJson(before.scope) === stableJson(after.scope) &&
    before.work === after.work && before.scene === after.scene && before.plane === after.plane &&
    before.speakers.size === after.speakers.size && [...before.speakers].every((id) => after.speakers.has(id));
}

type Availability =
  | {
      readonly ok: true;
      readonly pack: LoadedPack;
      readonly module: ModuleManifest;
      readonly binding: ModuleTool;
      /** 实现绑定才有；声明式工具在 exec 里按声明构建运行时。 */
      readonly implementation?: RegisteredImplementation;
    }
  /** 模块本身没问题，只是没有授权：exec 应登记/复用待确认请求，而不是直接拒绝。 */
  | {
      readonly ok: false;
      readonly needsAuthorization: true;
      readonly pack: LoadedPack;
      readonly module: ModuleManifest;
      readonly binding: ModuleTool;
      readonly implementation?: RegisteredImplementation;
      readonly reason: string;
    }
  | { readonly ok: false; readonly needsAuthorization?: false; readonly reason: string };

/** 预设预览令牌的有效期：确认前可改主意，过期必须重新预览。 */
const PREVIEW_TTL_MS = 5 * 60_000;

/** 由壳自己处理的面板方法（授权面板里的预设与偏好段）。名单在 authorization/panel.ts。 */
const PRESET_PANEL_METHODS: ReadonlySet<string> = new Set(PRESET_PANEL_METHOD_NAMES);

/**
 * 旧配置与旧档的一次性导入（#15）：预览只读，导入/回滚都过写权闸。
 * 现场保留与回滚语义在 legacy-importer.ts，面板只做这一张表的分派。
 */
const LEGACY_IMPORT_METHODS: Readonly<
  Record<
    (typeof LEGACY_IMPORT_METHOD_NAMES)[number],
    {
      readonly refreshAfter: boolean;
      readonly run: (legacy: LegacyImporter, args: unknown[]) => unknown;
    }
  >
> = {
  previewLegacyImport: { refreshAfter: false, run: (legacy) => legacy.preview() },
  importLegacy: {
    refreshAfter: true,
    run: (legacy, args) => legacy.import(oneStringArg(args, 'importLegacy', '预览令牌')),
  },
  rollbackLegacy: { refreshAfter: true, run: (legacy) => legacy.rollback() },
};

/* ── World ──────────────────────────────────────────────────────── */

export class HumanlikeRemakeWorld implements World {
  readonly id = WORLD_ID;

  private readonly opts: HumanlikeRemakeOptions;
  private readonly clock: Clock;
  /** 网络端口：生产全局 fetch，测试注入假实现；实现只经它联网。 */
  private readonly fetchPort: FetchPort;
  /** FFA 安装配对：Hub 基址与出网都来自配置/端口；令牌只在内存与宿主密钥里。 */
  private readonly pairing: FfaPairing;
  /** 一次 start–stop 的启用期：B 级范围与 B/C 的单调过期锚点都绑它。 */
  private readonly enablement = new EnablementState();
  /** 记录完整性：台账、队列、回执、计数与基线共用一套密钥。 */
  private readonly integrity: RecordIntegrity;
  /** 凭据仓（#124）：凭据字段值加密落盘，不进 settings.json。 */
  private readonly credentialStore: CredentialStore;
  /** 模型与联网用量台账（#124）：调用次数与字数，不记提示词与返回正文。 */
  private readonly capabilityUsage: CapabilityUsageStore;
  /** 常驻实例台账（#124 / #75 §3）：常驻模式记录与壳管理的计时器（可跨重启）。 */
  private readonly residentStore: ResidentStore;
  /** 本次启用期存活的常驻实例：键 = 包 id + 内容哈希 + 模块 id。 */
  private readonly residents = new Map<string, ResidentSandboxHandle>();
  /** 正在做启用检查、尚未决定是否保留的常驻实例：stop / 新启动也能销毁它们。 */
  private readonly startingResidents = new Set<ResidentSandboxHandle>();
  /** 进行中的常驻计时器求值；refresh 串行触发，不重入。 */
  private residentTickRunning: Promise<void> | undefined;
  /** 密钥来源告警（不含密钥）；start 时写日志，面板也显示。 */
  private readonly integrityWarning: string | undefined;
  /** [WL-GUARD] canary：只观测与计数，不拦任何操作。 */
  private readonly guard: GuardCanary;
  /** 启动基线：记录上次状态，发现外部改动时转只读。 */
  private readonly baseline: StartupBaseline;
  private readonly ledger: AuthorizationLedger;
  private readonly pending: PendingStore;
  private readonly authorization: AuthorizationService;
  /** 包的安装/替换/升级事务（面板 RPC 是它唯一的驱动者）。 */
  private readonly packManager: PackManager;
  /** 包管理面板（#67）：列表、选包、四源导入、替换与卸载。 */
  private readonly packsPanel: PacksPanel;
  /** 旧配置与旧档的一次性导入：只读旧命名空间，只写壳自己的设置与导入目录。 */
  private readonly legacy: LegacyImporter;
  private readonly receipts: ReceiptStore;
  /** 去重键子密钥（与完整性同一主密钥域分离）；缺主密钥时 undefined，退回裸散列。 */
  private readonly receiptDedupeKey: Buffer | undefined;
  /** 删除抑制表：墓碑只存分包 HMAC，不存明文范围或正文。 */
  private readonly tombstones: TombstoneLedger;
  /** 导出审计：谁、何时、按什么范围导出了什么（不含正文）。 */
  private readonly exportAudit: ExportAuditStore;
  /** 受审代码工具调用审计（#124）：壳统一生成的结果码、耗时、包与工具标识、回执引用。 */
  private readonly packAudit: PackAuditStore;
  /** 删除级联：墓碑 + 回执/主动联系历史脱敏。 */
  private readonly deletionCascade: DeletionCascade;
  private readonly implementations: ReadonlyMap<string, RegisteredImplementation>;
  /** 静态前缀按包缓存：一个包失败不清空别的包（#61）。 */
  private readonly prefix = new PackPrefixCache();
  private readonly ticker = new RefreshTicker();
  private readonly notePump = new TurnNotePump((host) => this.computeTurnNote(host));
  /**
   * 面板 YAML 的解析缓存：键是 pack.files 的 Map 身份。
   * 同一份包状态里多次渲染 / 多次执行只解析一次；刷新换新 Map 时自然重算。
   */
  private readonly panelDocumentCache = new WeakMap<
    object,
    { readonly specs: Record<string, PanelFieldSpec>; readonly defaults: ReadonlyMap<string, unknown> }
  >();
  /** 包内容哈希缓存：同一份文件集合只算一次，isolation 查询与保存共用。 */
  private readonly contentHashCache = new WeakMap<object, string>();
  /** 最近一次模块代码运行记录：block 不加载，未确认隔离级别也不加载。 */
  private codeBatch: { hash: string; runs: ModuleCodeRun[] } | undefined;
  private host: WorldHost | undefined;
  private packState: PackLoadResult;
  private selectionError?: string;
  /** selectionError 是否来自旧档本身需要人工手选（区别于瞬时写失败）。 */
  private selectionNeedsChoice = false;
  /** 本次生效的挂载集合：槽位结果、冲突裁决与按冲突过滤后的包。 */
  private mounts: MountedPacks;
  /** 每个包一条升级迁移跟踪：一个包的迁移失败不拖累别的包。 */
  private readonly grantMigrations = new Map<string, GrantMigrationTracker>();
  /** 最近一次成功迁移的报告（面板只读显示）。 */
  private lastMigration: GrantMigrationPreview | undefined;
  /** 上次挂载集合的快照（id@version）：只清变化包的当轮事实。 */
  private mountedKey = '';
  /**
   * 已经出过附注的最后一封来信游标。
   * 只按实际看到的来信推进，不按 latestCursor（它含尚未投递的事件）；
   * 游标回退（事件库重建）时对齐到新末尾，不长期不投递。
   */
  private lastNotedCursor: number | undefined;
  /**
   * 按会话分区的当轮事实，键是 `<包 id>\0<会话>`。
   * 工具入口（list/exec）只取本包本会话的那一份：别的会话、别的包的提问都不能给它挂载。
   * 切包只清受影响包的键，没变的包继续用自己的上下文；游标回退、无来信批次与断开宿主才全清。
   */
  private readonly turns = new Map<string, TurnContext>();
  /** 上一次复查看到的写权持有者，只在变化时记一条日志，避免定时复查刷屏。 */
  private lastHolder: WriteHolder | undefined;
  /** canary 已统计到的事件游标：同一封来信只计一次（读取带 limit 时区间可能重叠）。 */
  private lastGuardCursor = 0;
  /** 回执生命周期（在途、去重、结果未知）全在日志里；本类只编排入口。 */
  private readonly journal: OperationJournal;
  private readonly receiptPanel: ReceiptReviewPanel;
  /** 主动联系调度：唯一持有 pushEvent 的地方（见 proactive/scheduler.ts）。 */
  private readonly proactive: ProactiveScheduler;
  /** 时间规则（#59）：实例级解释器，只在现有 tick 里求值并登记意图。 */
  private readonly timeRules: TimeRulesEngine;
  /** 模块事件总线（#57）：World 实例级，不跨部署共享。 */
  private readonly eventBus = new ModuleEventBus();
  /** 只读期间前缀不更新；恢复可写后在下一次取值时补刷新。 */
  private prefixSuspended = false;
  /** start/stop 的代数：await 期间被 stop 打断的 start 不再补挂定时器。 */
  private startGeneration = 0;
  /**
   * 上一次预设切换前的值：面板「撤销」只回退这一层。
   * 内存里保留到下一次切换或进程结束；不写设置文件，撤销后与切换前逐字段相同。
   */
  private presetUndo:
    | {
        readonly packId: string;
        readonly preset: PresetName;
        /** 这次切换写下去的值：当前预设已经不是它时，撤销不再有效。 */
        readonly to: PresetName;
        readonly at: string;
      }
    | undefined;
  /** 最近一次预览发出的一次性令牌：applyPreset 必须带上同一个包版本与预设的令牌。 */
  private presetPreview:
    | {
        readonly packId: string;
        readonly packVersion: string;
        readonly preset: PresetName;
        /** 预览时的当前预设与包内容指纹：任一变了，这份差异与撤销目标就不再成立。 */
        readonly from: PresetName;
        readonly hash: string;
        readonly effectsHash: string;
        readonly token: string;
        readonly expiresAt: number;
      }
    | undefined;
  private panelSeq = 0;
  /**
   * 调试历史（#56）：World 实例字段，不是模块级单例；只在内存里，不落盘。
   * 每次 humanlike_debug 追加一条（kind、字符数与输出哈希），超过上限丢最旧的。
   */
  private readonly debugHistory: DebugHistoryEntry[] = [];

  constructor(opts: HumanlikeRemakeOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? SYSTEM_CLOCK;
    this.fetchPort = opts.fetch ?? GLOBAL_FETCH;
    this.pairing = new FfaPairing({
      // 活配置：面板与配置热改后下一次操作立即生效。
      config: () => this.opts.cfg.ffaPairing,
      fetch: this.fetchPort,
      ...(opts.secret === undefined ? {} : { secret: opts.secret }),
      ...(opts.storeSecret === undefined ? {} : { storeSecret: opts.storeSecret }),
    });
    const dir = join(opts.dataDir, DATA_NAMESPACE);
    // 密钥优先来自宿主 secret；拿不到时退回 0600 本地密钥文件并告警。
    const resolvedKey = resolveIntegrityKey({
      dataDir: opts.dataDir,
      ...(opts.secret === undefined ? {} : { secret: opts.secret }),
    });
    const integrity = new RecordIntegrity(resolvedKey);
    this.integrity = integrity;
    this.receiptDedupeKey = deriveReceiptDedupeKey(resolvedKey.key);
    this.integrityWarning = resolvedKey.warning;
    // 凭据仓（#124）：子密钥与台账同源派生，域分离；无主密钥时 fail-closed。
    this.credentialStore = new CredentialStore({
      dataDir: opts.dataDir,
      key: deriveCredentialKey(resolvedKey.key, resolvedKey.source),
      integrity,
    });
    this.capabilityUsage = new CapabilityUsageStore(opts.dataDir, {
      integrity,
      now: () => this.clock.wallNow(),
    });
    this.residentStore = new ResidentStore(opts.dataDir, {
      integrity,
      writeGuard: () => this.writerBlocked('resident'),
    });
    this.guard = new GuardCanary(join(dir, 'guard.json'), {
      integrity,
      now: () => this.clock.wallNow(),
      canWrite: () => this.writerBlocked('guard'),
      onPersist: () => this.baseline.noteWrite(['guard']),
    });
    // 授权台账与待确认队列都在壳自己的命名空间里，不进包目录。
    const enablementId = () => this.enablement.id();
    this.ledger = new AuthorizationLedger(join(dir, 'settings.json'), () => this.writerBlocked('ledger'), {
      clock: this.clock,
      enablementId,
      integrity,
      // 本面板写入后同步基线：不让自己的改动在下次启动变成「异常」。
      onWrite: () => this.baseline.noteWrite(['settings']),
    });
    this.pending = new PendingStore(join(dir, 'pending.json'), () => this.writerBlocked('pending'), {
      clock: this.clock,
      enablementId,
      integrity,
      onWrite: () => this.baseline.noteWrite(['pending']),
    });
    this.authorization = new AuthorizationService({
      ledger: this.ledger,
      pending: this.pending,
      clock: this.clock,
      enablement: () => this.enablement.get(),
      migration: () => this.lastMigration,
    });
    this.implementations = opts.implementations ?? IMPLEMENTATIONS;
    // 包管理（#67）：安装/替换/升级事务与面板。写权闸、授权服务、待确认队列
    // 都复用同一份实例；面板不自己判写权，也不自己画「已授权」。
    this.packManager = new PackManager({
      packageDir: opts.packageDir,
      dataDir: opts.dataDir,
      // 包根是热配置：现读，避免面板与 World 各看一个根。
      packsRoot: () => opts.cfg.packsRoot,
      ledger: this.ledger,
      pending: this.pending,
      clock: this.clock,
      assertWritable: () => this.writerBlocked('panel'),
      fetch: this.fetchPort,
      authorizeImport: (request) => this.authorizePackImport(request),
      privateLeakCheck: (text) => this.privateLeakCheckForPanel(text),
      // 安装会同时改授权、待确认、公钥和隔离表。成功才把实际写过的项目一起记入基线。
      recordOnSuccess: (commit) => this.baseline.recordOnSuccess(commit),
      trust: new TrustStore(opts.dataDir, {
        integrity,
        onWrite: () => this.baseline.noteWrite(['trust']),
      }),
      isolation: this.isolationStore(),
      onInstalled: (wroteOverrides) =>
        this.baseline.noteWrite(wroteOverrides ? ['packs', 'overrides'] : ['packs']),
      ...(opts.resolveHost === undefined ? {} : { resolveHost: opts.resolveHost }),
    });
    this.packsPanel = new PacksPanel({
      dataDir: opts.dataDir,
      packageDir: opts.packageDir,
      packsRoot: () => resolvePacksRoot(opts.dataDir, opts.cfg.packsRoot),
      manager: this.packManager,
      clock: this.clock,
      activePack: () => this.currentPack(),
      storedPack: () => opts.cfg.activePack.trim(),
      clearForUninstall: () => this.persistPack('', 'uninstall'),
      selectionHint: () => this.selectionError,
      mounts: () => this.mounts,
      selectPack: (id) => this.persistPack(id),
      refresh: () => this.refresh(),
      diskSelection: () => {
        const disk = this.diskSelection();
        return disk === undefined ? undefined : { pack: disk.pack, digest: disk.digest };
      },
      verifyBaseline: () => this.baseline.verifyOnDisk(),
      packMountProblem: (id) => this.packMountProblem(id),
      legacyInPackDir: (dir) => legacyInsidePackDir(opts.dataDir, opts.cfg.compositionFile, dir),
      onApplied: (proposal) => this.acknowledgePackMigration(proposal),
      onUninstalled: () => this.baseline.noteWrite(['packs']),
      writeBlocked: () => this.writerBlocked('panel'),
      authorizeUrlImport: (url) => this.authorizeUrlImport(url),
      privateLeakCheck: (text) => this.privateLeakCheckForPanel(text),
      moduleBlocked: (pack, module) => this.moduleDisabledReason(pack, module),
      implementations: this.implementations,
    });
    // 导入只写壳自己的命名空间；写权守卫与其它写点共用同一道闸，每个写点前复读。
    this.legacy = new LegacyImporter({
      botDir: opts.botDir,
      dataDir: opts.dataDir,
      packId: () => (this.packState.ok ? this.packState.pack.playbook.id : DEFAULT_PACK_ID),
      ledger: this.ledger,
      guard: () => this.writerBlocked('panel'),
      clock: this.clock,
      moduleIds: () =>
        this.packState.ok ? this.packState.pack.modules.map((module) => module.id) : MODULE_IDS,
      moduleDefaults: () =>
        this.packState.ok
          ? panelDefaults(this.packState.pack.files, this.packState.pack.playbook.panel)
          : new Map(),
      // 零工具的豁免模块不占预设名额：旧档导入预览与壳的有效选择同一判据。
      exemptModuleIds: () =>
        this.packState.ok ? [...zeroToolModuleIdsOf(this.packState.pack.modules)] : [],
      onSettingsRemoved: () => this.baseline.noteWrite(['settings']),
    });
    this.receipts = new ReceiptStore(join(dir, 'receipts.json'), {
      limit: opts.receiptWindow,
      scale: opts.cfg.receiptCapacityScale,
      now: () => this.clock.wallNow(),
      integrity,
      onWrite: () => this.baseline.noteWrite(['receipts']),
    });
    // 受审代码审计（#124）：壳统一生成的调用审计，不进基线监测项（每次调用都会改它）。
    this.packAudit = new PackAuditStore({
      path: join(dir, 'pack-audit.json'),
      integrity,
      now: () => this.clock.wallNow(),
    });
    this.journal = new OperationJournal({
      receipts: this.receipts,
      clock: this.clock,
      write: (what, phase, body) => this.writeThrough(what, phase, body),
      packAudit: this.packAudit,
    });
    this.proactive = new ProactiveScheduler({
      ledgerPath: join(dir, 'proactive.json'),
      timezone: opts.timezone,
      clock: this.clock,
      // 每次判定都重读配置：热改下一轮生效，不缓存放宽限制。
      config: () => this.opts.cfg.proactive,
      canWrite: () => this.writerBlocked('proactive'),
      // 整个挂载集合：一个包的卸载只作废它自己的意图。
      currentPacks: () => this.mountedIdentities(),
      currentEnablement: () => this.enablement.id(),
      // 发送前复核授权：撤销、过期、重启后旧意图不再发。
      authorization: (intent) => this.checkProactiveAuthorization(intent),
      // 台账与其它记录共用同一套 HMAC；自己的写入同步进基线。
      integrity,
      onWrite: () => this.baseline.noteWrite(['proactive']),
    });
    // 时间规则（#59）：只在现有 tick 里求值；意图只能经上面这台调度器登记。
    this.timeRules = new TimeRulesEngine({
      clock: this.clock,
      timezone: () => this.opts.timezone,
      canWrite: () => this.writerBlocked('proactive'),
      stateFor: (moduleId) => {
        const owner = this.mounts.byModule(moduleId);
        if (owner === undefined) throw new Error(`模块不存在：${moduleId}`);
        return new ModuleStateStore(
          this.stateRoot(),
          owner.playbook.id,
          moduleId,
          () => this.writerBlocked('proactive'),
        );
      },
      pack: () => this.mountedPack(),
      // 缓存键与意图按所属包隔离，切包后不串用。
      packOf: (moduleId) => {
        const owner = this.mounts.byModule(moduleId);
        return owner === undefined
          ? undefined
          : { id: owner.playbook.id, version: owner.playbook.version };
      },
      modules: () => this.timeRuleModules(),
      enqueue: (declaration, origin, authorization) =>
        this.proactive.enqueue(declaration, origin, authorization),
      enablement: () => this.enablement.id(),
      integrity,
      log: (message) => this.host?.log.warn(`人味·重制：${message}`),
      readStateEntries: (moduleId, declaration) => this.readTimeStateEntries(moduleId, declaration),
    });
    // 删除抑制表：与完整性签名同一个主密钥做域分离；拿不到密钥时台账拒绝记录
    //（删除仍执行，但恢复闸会拦导入，见 tombstones.ts 文件头）。
    this.tombstones = new TombstoneLedger({
      path: join(dir, SUPPRESSION_FILE),
      key: deriveTombstoneKey(resolvedKey.key, resolvedKey.source),
      integrity,
      onWrite: () => this.baseline.noteWrite(['suppression']),
    });
    this.exportAudit = new ExportAuditStore({
      path: join(dir, 'export-audit.json'),
      integrity,
      now: () => this.clock.wallNow(),
      onWrite: () => this.baseline.noteWrite(['audit']),
    });
    this.receiptPanel = new ReceiptReviewPanel({
      store: this.receipts, journal: this.journal, clock: this.clock, audit: this.exportAudit,
      write: (what, save) => this.writeThrough(what, 'panel', save),
    });
    this.deletionCascade = new DeletionCascade({
      tombstones: this.tombstones,
      receipts: this.receipts,
      proactive: this.proactive,
      timeRules: this.timeRules,
    });
    this.mounts = this.loadMounts();
    this.packState = this.mounts.primaryResult();
    this.mountedKey = this.mountKeyOf(this.mounts);
    // 基线在包状态之后建立（包清单要读当前包），在第一次 refreshPrefix 之前
    // （写权判定会问它有没有异常）。
    this.baseline = new StartupBaseline({
      path: join(dir, 'baseline.json'),
      integrity,
      compute: (item) => this.baselineItem(item),
      canWrite: () => this.writerBlockedLegacyOnly('panel'),
      priorState: () => this.priorStateOf(dir),
      now: () => this.clock.wallNow(),
    });
    this.refreshPrefix();
  }

  /* ── 启动基线 ────────────────────────────────────────────────── */

  /** 一项现场哈希：只读文件，不写任何东西。 */
  private baselineItem(item: BaselineItem): string {
    const dir = join(this.opts.dataDir, DATA_NAMESPACE);
    switch (item) {
      case 'config':
        return jsonSectionDigest(join(this.opts.botDir, 'config.json'), (value) => {
          if (!isRecord(value)) return { shape: typeof value };
          const worlds = value['worlds'];
          if (!isRecord(worlds)) return { worlds: worlds === undefined ? 'absent' : 'not-object' };
          const section = worlds[WORLD_ID];
          return section === undefined ? { section: 'absent' } : section;
        });
      case 'settings':
        return fileDigest(join(dir, 'settings.json'));
      case 'pending':
        return fileDigest(join(dir, 'pending.json'));
      case 'overrides':
        return fileDigest(join(dir, 'overrides.json'));
      case 'receipts':
        return fileDigest(join(dir, 'receipts.json'));
      case 'guard':
        return fileDigest(join(dir, 'guard.json'));
      case 'isolation':
        return fileDigest(join(dir, 'isolation.json'));
      case 'capabilities':
        return fileDigest(join(dir, 'capabilities.json'));
      case 'flowConsent':
        return fileDigest(join(dir, FLOW_CONSENT_FILE));
      case 'trust':
        return fileDigest(join(dir, 'reviewed-trust.json'));
      case 'proactive':
        return fileDigest(join(dir, 'proactive.json'));
      case 'suppression':
        return fileDigest(join(dir, SUPPRESSION_FILE));
      case 'audit':
        return fileDigest(join(dir, 'export-audit.json'));
      case 'packs':
        return this.packsFingerprint();
    }
  }

  /**
   * 已挂载包的内容指纹：目录名 + 每个包的文件内容指纹（与替换台账同一个
   * fingerprintFiles），不是只哈希目录名。包内文件被改、被换、被加都看得出来。
   */
  private packsFingerprint(): string {
    const roots = [
      ['builtin', builtinPacksRoot(this.opts.packageDir)],
      ['user', resolvePacksRoot(this.opts.dataDir, this.opts.cfg.packsRoot)],
    ] as const;
    const parts: Record<string, Record<string, string>> = {};
    for (const [label, root] of roots) {
      const entries: Record<string, string> = {};
      for (const name of directoryNames(root)) {
        try {
          entries[name] = fingerprintFiles(readPackDirectory(join(root, name)));
        } catch (error) {
          entries[name] = `unreadable:${messageOf(error)}`;
        }
      }
      parts[label] = entries;
    }
    return `sha256:${sha256(stableJson(parts))}`;
  }

  /**
   * 基线缺失时的交叉存在性判定：任何**已签名**的受管文件，或数据目录里
   * 已知旧档之外的其它内容，都说明「不是第一次启动」。
   * 无签名的旧档不算（那是首次迁移的正常输入）；integrity.key 与 baseline.json
   * 是启动自己会生成的，也不算。
   */
  private priorStateOf(dir: string): string | undefined {
    // 旧档可以位于命名空间外，甚至位于通常不计入先前状态的 packs 目录。
    const { cfg, dataDir } = this.opts;
    if (cfg.compositionMigrated === true) return '宿主配置已有旧档迁移标记';
    if (hasLegacyComposition(dataDir, cfg.compositionFile)) return '存在旧组合档';
    const managed = [
      'settings.json',
      'pending.json',
      'overrides.json',
      'receipts.json',
      'guard.json',
      'isolation.json',
      'capabilities.json',
      'resident-timers.json',
      'flow-consent.json',
      'reviewed-trust.json',
      'proactive.json',
      'suppression.json',
      'export-audit.json',
      'pack-audit.json',
    ];
    for (const name of managed) {
      const read = readJsonFile(join(dir, name));
      if (!read.ok || !isRecord(read.value)) continue;
      const value = read.value;
      // 台账、待确认与回执都是「每条记录自带 mac + 顶层 integrity 标记」，不是顶层 mac。
      const arrayKey = PRIOR_STATE_RECORD_ARRAYS[name];
      const signed =
        arrayKey === undefined
          ? this.integrity.verify(value) === 'ok'
          : value['integrity'] !== undefined ||
            (Array.isArray(value[arrayKey]) &&
              value[arrayKey].some((item) => isRecord(item) && item['mac'] !== undefined));
      if (signed) return `${name}（已签名）`;
    }
    // 包目录在首次启动前就可能有（用户先导入包再启用），不算可疑内容；
    // 其余目录/文件（尤其 state/）说明这个数据目录已经被用过。
    const known = new Set([...managed, INTEGRITY_KEY_FILE, 'baseline.json', 'packs']);
    const others = directoryNames(dir).filter((name) => !known.has(name));
    return others.length === 0 ? undefined : `数据目录里有 ${others.slice(0, 5).join('、')}`;
  }

  /**
   * 启动时比对基线；不一致就保留异常状态（写权判定据此转只读）。
   * 只有一致或首次建立时才做旧档迁移：异常期间不把可疑内容签成合法。
   */
  private checkStartupBaseline(host: WorldHost): void {
    const snapshot = this.baseline.check();
    if (snapshot.state === 'anomaly') {
      host.log.warn(`人味·重制：${this.baseline.blockReason() ?? snapshot.reason}`);
      return;
    }
    if (snapshot.state === 'ok' && snapshot.note !== undefined) {
      host.log.info(`人味·重制：${snapshot.note}`);
    }
    // 只在基线状态正常（存在且签名有效，或是刚建立的无先前状态）时迁移旧档；
    // 异常期间不把可疑内容签成合法。
    if (snapshot.state !== 'ok') return;
    this.sealLegacyStores(host);
    // #117：旧家族包状态只在基线已确认（或首次无先前状态）后迁移；异常期间绝不迁移。
    this.runLegacyFamilyStateMigration(host);
  }

  /**
   * #117：把旧家族包状态复制进默认包新键（旧档保留）。
   * 只在基线已确认处调用（启动时基线正常，或面板确认基线之后）；
   * 每个写点都复读壳的写权守卫，写权被拒时立即停手且不写完成标记；
   * 失败只记日志不抛出，不更新 config 或基线，下次启动/确认重试。
   */
  private runLegacyFamilyStateMigration(host?: WorldHost): void {
    try {
      const result = migrateLegacyFamilyState(this.stateRoot(), this.clock.wallNow(), () =>
        this.writerBlocked('panel'),
      );
      if (result.alreadyMigrated) return;
      if (result.blocked !== undefined) {
        host?.log.warn(
          `人味·重制：旧家族包状态迁移被写权复核中止（已迁移 ${result.migrated.length} 份，不写完成标记，下次重试）：${result.blocked}`,
        );
        return;
      }
      if (result.migrated.length > 0) {
        host?.log.info(
          `人味·重制：旧家族包状态已迁移 ${result.migrated.length} 份到默认包新键（旧档保留）`,
        );
      }
    } catch (error) {
      host?.log.warn(`人味·重制：旧家族包状态迁移失败（下次启动或确认基线时重试）：${messageOf(error)}`);
    }
  }

  /** 旧的无签名文件：一次性导入并签名；失败只告警，不掩盖原始内容。 */
  private sealLegacyStores(host: WorldHost): void {
    const stores: ReadonlyArray<readonly [string, { sealLegacy(): boolean }]> = [
      ['授权台账', this.ledger],
      ['待确认队列', this.pending],
      ['回执账本', this.receipts],
      ['防护计数', this.guard],
    ];
    for (const [what, store] of stores) {
      try {
        if (store.sealLegacy()) {
          host.log.info(`人味·重制：${what}的旧档已一次性导入并签名`);
        } else if (store === this.receipts) {
          const reason = this.receipts.legacyMigrationBlock();
          if (reason !== undefined) host.log.warn(`人味·重制：回执账本旧档暂停迁移，已保留原件。${reason}`);
        }
      } catch (error) {
        host.log.warn(`人味·重制：${what}的旧档迁移失败：${messageOf(error)}`);
      }
    }
  }

  /** 面板重建基线：人工确认后把当前状态记为新基线，清掉只读原因。 */
  private acceptBaselineRpc(): BaselineSnapshot {
    const blocked = this.writerBlockedLegacyOnly('panel');
    if (blocked !== undefined) throw new Error(`重建启动基线被拒：${blocked}`);
    // 确认前按磁盘重读选择字段：读不回时不接受基线，避免把「内存里的旧选择」签成事实（135-06）。
    const unreadable = this.syncSelectionFromDisk();
    if (unreadable !== undefined) {
      throw new Error(`重建启动基线被拒：${unreadable}。请重新加载人味后再确认`);
    }
    this.baseline.accept();
    // 确认后按磁盘同步到的配置补做旧档迁移：即使确认前没有 selectionError，
    // 磁盘把 compositionFile 指到有效旧档也要迁移（只有启用扩展的旧档由迁移提示手选）；
    // 已迁移或旧档不存在时 migrateSelection 自己早退，不写盘。
    if (this.host) this.migrateSelection(this.host);
    // #117：确认基线之后再迁移旧家族包状态（新键缺值时兜底读旧键）；失败只记日志。
    this.runLegacyFamilyStateMigration(this.host);
    // 接受基线后再读一次磁盘：人工确认后内存、挂载与磁盘必须一致（135-06 / 135-08）。
    // 读不回时不能假装已同步；暂停挂载，等宿主配置可读后再确认。
    const afterAccept = this.syncSelectionFromDisk();
    if (afterAccept !== undefined) this.setSelectionError(afterAccept);
    this.refresh();
    return this.baseline.snapshot();
  }

  /** 无法判定旧选择时保持空选，等待用户明确选包。 */
  private currentPack(): string {
    return this.selectionError ? '' : this.opts.cfg.activePack.trim();
  }

  private setSelectionError(message: string, needsChoice = false): void {
    this.selectionError = message;
    this.selectionNeedsChoice = needsChoice;
  }

  private clearSelectionError(): void {
    this.selectionError = undefined;
    this.selectionNeedsChoice = false;
  }

  private migrateSelection(host: WorldHost): void {
    const { cfg, dataDir } = this.opts;
    this.clearSelectionError();
    if (cfg.compositionMigrated === true) return;
    const choice = readLegacyChoice({ dataDir, compositionFile: cfg.compositionFile, integrity: this.integrity });
    if (!choice) return;
    try {
      if ('error' in choice) {
        this.selectionNeedsChoice = true;
        throw new Error(choice.error);
      }
      this.persistPack(choice.primary);
    } catch (error) {
      const message = messageOf(error) + ' 请在面板选择一个包。';
      this.setSelectionError(message, this.selectionNeedsChoice);
      host.log.warn(message);
    }
    this.reloadMounts();
  }

  /**
   * 读磁盘上真正生效的选择字段与配置段摘要。
   * 配置读不回（不存在、形状不对）就返回 undefined：调用方按「无法判定」处理，不能猜。
   * 省略字段按宿主合并后的默认值解析（如省略 activePack 即默认包），显式留空仍是空选。
   */
  private diskSelection(): {
    pack: string;
    migrated: boolean;
    packsRoot: string;
    compositionFile: string;
    digest: string;
  } | undefined {
    let pack: string | undefined;
    let migrated = false;
    let packsRoot = '';
    let compositionFile = '';
    const digest = jsonSectionDigest(join(this.opts.botDir, 'config.json'), (value) => {
      if (!isRecord(value)) throw new Error('配置不可读');
      const worlds = value['worlds'];
      const section = isRecord(worlds) ? worlds[WORLD_ID] : undefined;
      if (section !== undefined && !isRecord(section)) throw new Error('配置段无效');
      const rawPack = section?.activePack;
      pack = rawPack === undefined
        ? HUMANLIKE_REMAKE_DEFAULTS.activePack
        : typeof rawPack === 'string' ? rawPack.trim() : '';
      migrated = section?.compositionMigrated === true;
      const rawRoot = section?.packsRoot;
      packsRoot = rawRoot === undefined
        ? HUMANLIKE_REMAKE_DEFAULTS.packsRoot
        : typeof rawRoot === 'string' ? rawRoot : '';
      const rawComposition = section?.compositionFile;
      compositionFile = rawComposition === undefined
        ? (HUMANLIKE_REMAKE_DEFAULTS.compositionFile ?? '')
        : typeof rawComposition === 'string' ? rawComposition : '';
      if (!isRecord(worlds)) return { worlds: worlds === undefined ? 'absent' : 'not-object' };
      return section ?? { section: 'absent' };
    });
    if (pack === undefined || !digest.startsWith('sha256:')) return undefined;
    return { pack, migrated, packsRoot, compositionFile, digest };
  }

  /** 同步选择与挂载相关配置：人工确认基线或写后核对后，内存、挂载与磁盘必须一致。 */
  private applyDiskSelection(disk: {
    pack: string;
    migrated: boolean;
    packsRoot: string;
    compositionFile: string;
  }): void {
    const { cfg } = this.opts;
    if (
      cfg.activePack !== disk.pack ||
      cfg.compositionMigrated !== disk.migrated ||
      cfg.packsRoot !== disk.packsRoot ||
      (cfg.compositionFile ?? '') !== disk.compositionFile
    ) {
      Object.assign(cfg, {
        activePack: disk.pack,
        compositionMigrated: disk.migrated,
        packsRoot: disk.packsRoot,
        compositionFile: disk.compositionFile,
      });
    }
  }

  /** 人工确认基线前后都要以磁盘为准：确认动作不能把「内存里的旧选择」继续挂下去。 */
  private syncSelectionFromDisk(): string | undefined {
    const disk = this.diskSelection();
    if (disk === undefined) return '磁盘配置读不回来，无法确认当前包';
    this.applyDiskSelection(disk);
    return undefined;
  }

  /**
   * 重新核对基线：文件本身坏了就直接标异常；文件有效才做逐项比对。
   * 反过来先 check() 会在文件恰好缺失且没有先前状态时误建新信任。
   */
  private recheckBaseline(): void {
    if (this.baseline.verifyOnDisk() === undefined) this.baseline.check();
  }

  private persistPack(activePack: string, action: 'select' | 'uninstall' = 'select'): void {
    const blocked = this.writerBlocked('panel');
    if (blocked) throw new Error(blocked);
    const { persist } = this.opts;
    if (!persist) throw new Error('宿主未提供配置保存接口');
    const snapshot = this.baseline.snapshot();
    // 旧档本身需要人工手选时卸载只能清掉已存选择、保留旧档提示；
    // 瞬时写失败不算待手选，否则不写迁移标记，重启会重新读旧档把已删的主包选回来。
    const pending =
      action === 'uninstall' && this.selectionError !== undefined && this.selectionNeedsChoice;
    const patch = pending ? { activePack } : { activePack, compositionMigrated: true };
    let expected: string | undefined;
    const before = jsonSectionDigest(join(this.opts.botDir, 'config.json'), value => {
      if (!isRecord(value)) throw new Error('配置不可读');
      const worlds = value['worlds'];
      const section = isRecord(worlds) ? worlds[WORLD_ID] : undefined;
      if (section !== undefined && !isRecord(section)) throw new Error('配置段无效');
      expected = `sha256:${sha256(stableJson({ ...section, ...patch }))}`;
      if (!isRecord(worlds)) return { worlds: worlds === undefined ? 'absent' : 'not-object' };
      return section ?? { section: 'absent' };
    });
    if (!expected || snapshot.state !== 'ok' || before !== snapshot.items.config) {
      // 先把磁盘差异读进基线状态，面板才看得到「确认并重建基线」的入口（135-04）。
      this.recheckBaseline();
      throw new Error('配置已有其他改动，请核对并确认基线后再切包');
    }
    // 宿主先改内存再落盘，替换配置成功后清理备份也可能抛错。
    try {
      persist(patch);
    } catch (error) {
      // 宿主可能已经写进去一部分：一律以磁盘为准，读不回就暂停挂载（135-06 / 135-08）。
      const disk = this.diskSelection();
      if (disk === undefined) {
        this.setSelectionError('切包写入后读不回磁盘配置，无法判定本次选择是否生效。已暂停挂载，请重新加载人味后再选包。');
        this.recheckBaseline();
        this.reloadMounts();
        throw error;
      }
      this.applyDiskSelection(disk);
      // 确实落盘了只是收尾失败：如实显示新选择；没落盘就退回磁盘值。两种都要重新核对基线。
      if (!pending && disk.pack === activePack) this.clearSelectionError();
      this.recheckBaseline();
      this.reloadMounts();
      throw error;
    }
    // 写成功后仍以磁盘读回的值为准：并发改回旧配置时不能把请求值留在内存里（135-08）。
    const disk = this.diskSelection();
    if (disk === undefined) {
      this.setSelectionError('切包写入后读不回磁盘配置，无法确认选择已生效。已暂停挂载，请重新加载人味后再选包。');
      this.recheckBaseline();
      this.reloadMounts();
      throw new Error('切包后读不回磁盘配置，无法确认选择已生效');
    }
    this.applyDiskSelection(disk);
    const landed = disk.digest === expected && disk.pack === activePack;
    if (!pending && landed) this.clearSelectionError();
    if (!landed) {
      // 落盘结果与请求不符（被并发改回或混入其他改动）：以磁盘为准，明确报错而不是假装成功。
      this.recheckBaseline();
      this.reloadMounts();
      throw new Error(
        `切包写入后磁盘配置与预期不符（可能被并发修改），当前按磁盘选择（${disk.pack || '未选'}）；请核对并确认启动基线后再操作`,
      );
    }
    try {
      this.baseline.noteWrite(['config'], expected);
    } catch (error) {
      // 配置已经落盘，但核对前可能又有外部编辑改了选择：先按磁盘重读并同步，
      // 挂载与展示以磁盘最新选择为准；读不回时暂停挂载，等宿主配置恢复。
      const latest = this.diskSelection();
      if (latest === undefined) {
        this.setSelectionError('切包写入后读不回磁盘配置，无法判定本次选择是否生效。已暂停挂载，请重新加载人味后再选包。');
      } else {
        this.applyDiskSelection(latest);
      }
      this.recheckBaseline();
      this.reloadMounts();
      throw error;
    }
    this.reloadMounts();
  }

  /** 选包前的真加载核对：跑与挂载同一套逻辑（读文件、校验清单、核对 id 与资源上限）。 */
  private packMountProblem(packId: string): string | undefined {
    const probe = loadActivePack({
      dataDir: this.opts.dataDir,
      packsRoot: this.opts.cfg.packsRoot,
      builtinPacksRoot: builtinPacksRoot(this.opts.packageDir),
      implementations: this.implementations,
      activePack: packId,
    });
    const slot = probe.slots.find((item) => item.packId === packId);
    if (slot === undefined) return '没有产生挂载记录';
    if (slot.status === 'mounted') return undefined;
    return slot.reason ?? '清单或资源核对未通过';
  }

  private loadMounts(): MountedPacks {
    return loadActivePack({
      dataDir: this.opts.dataDir,
      packsRoot: this.opts.cfg.packsRoot,
      builtinPacksRoot: builtinPacksRoot(this.opts.packageDir),
      implementations: this.implementations,
      activePack: this.currentPack(),
    });
  }

  /** 挂载集合的身份快照：id@version 逐行（包 id 与版本都不含换行）。 */
  private mountKeyOf(mounts: MountedPacks): string {
    return mounts.identities().map((item) => `${item.id}@${item.version}`).join('\n');
  }

  /**
   * 按当前包刷新挂载（只读，不写任何文件）。
   * 挂载集合变化时只清受影响包的当轮事实：没变的包继续用同一份上下文。
   */
  private reloadMounts(): void {
    const next = this.loadMounts();
    const nextKey = this.mountKeyOf(next);
    if (nextKey !== this.mountedKey) {
      const after = new Set(nextKey === '' ? [] : nextKey.split('\n'));
      const before = this.mountedKey === '' ? [] : this.mountedKey.split('\n');
      for (const item of before) {
        if (after.has(item)) continue;
        const at = item.lastIndexOf('@');
        const packId = at < 0 ? item : item.slice(0, at);
        const prefix = `${packId}\u0000`;
        for (const key of [...this.turns.keys()]) {
          if (key.startsWith(prefix)) this.turns.delete(key);
        }
      }
      this.mountedKey = nextKey;
    }
    this.mounts = next;
    this.packState = next.primaryResult();
    if (this.codeBatch && (!this.packState.ok || this.codeBatch.hash !== this.packContentHash(this.packState.pack))) {
      this.codeBatch = undefined;
    }
  }

  /** 定时与启动时重读；配置热改后下一轮生效。挂载集合变化时只清受影响包。 */
  refresh(): void {
    this.ledger.refresh();
    this.reloadMounts();
    // 包版本/来源变化时先处理授权（升级逐条迁移、降级或来源回退作废，失败下次重试），
    // 再作废旧版本的待确认请求。
    this.observePackMigration();
    // 包升级/切换后旧版本的待确认请求作废；逐包核对，一个包的变化不牵连别的包。
    this.authorization.syncPack(this.mounts.identities());
    this.refreshPrefix();
    this.refreshWriter();
    // 口风档案只在自己的回复上累计；默认关闭时这里直接返回。
    this.refreshHumanizer();
    // 时间规则（#59）：惰性求值，只登记意图；没有时间规则时连存档都不读。
    // 引擎自己 fail-closed；这里再兜一层，绝不让它打断 ticker。
    try {
      this.timeRules.tick();
    } catch (error) {
      this.host?.log.warn(`人味·重制：时间规则求值失败：${messageOf(error)}`);
    }
    // 常驻实例的周期计时器（#124 / #75 §3）：到点的计时器调用常驻模块的 run；非阻塞、串行。
    void this.tickResidents();
    // 每次刷新都让调度器看一眼：有意图、且静默/间隔/额度都允许时才发送。
    this.pumpProactiveInBackground();
    // 附注入队失败或被宿主静默丢弃时，只靠 start 补挂会一直哑到下次重挂：这里补一次。
    if (this.host !== undefined) this.notePump.arm(this.host);
  }

  /**
   * 观察包状态：版本/来源变化时按权限差异处理旧授权（spec 第三轮修订、ADR 0005）。
   * 策略、判定、执行与失败重试都在 authorization/migration.ts 的 GrantMigrationTracker；
   * 这里只交当前包状态并记日志（不自己再判一次版本高低或来源）。
   */
  /**
   * 观察包状态：版本/来源变化时按权限差异处理旧授权（spec 第三轮修订、ADR 0005）。
   * 策略、判定、执行与失败重试都在 authorization/migration.ts 的 GrantMigrationTracker；
   * 每个包独立跟踪，切包不影响之前保存的授权。
   */
  private observePackMigration(): void {
    const mounted = new Set(this.mounts.ids());
    for (const packId of [...this.grantMigrations.keys()]) {
      if (!mounted.has(packId)) {
        this.grantMigrations.delete(packId);
        // 包不在挂载集合里了：上一次的迁移报告也不再代表现状。
        this.lastMigration = undefined;
      }
    }
    for (const pack of this.mounts.mounted) {
      let tracker = this.grantMigrations.get(pack.playbook.id);
      if (tracker === undefined) {
        tracker = new GrantMigrationTracker(this.ledger, () => this.clock.wallNow());
        this.grantMigrations.set(pack.playbook.id, tracker);
      }
      const run = tracker.observe({
        identity: { id: pack.playbook.id, version: pack.playbook.version },
        origin: pack.origin ?? 'user',
        summary: summarizePack(pack.modules, this.implementations),
      });
      if (run === undefined) continue;
      if (run.error !== undefined) {
        // 这次没兑现：上一次成功的报告也不能继续挂着，否则面板显示的是别处的授权。
        this.lastMigration = undefined;
        this.host?.log.warn(
          `人味·重制：包 ${pack.playbook.id} 变化后的授权迁移失败：${run.error}（下次刷新重试）`,
        );
        continue;
      }
      const preview = run.preview;
      if (preview === undefined) continue;
      this.lastMigration = preview;
      // 同版本换来源也算换包：旧待确认请求一律作废，按新包重新问一次（与安装路径同口径）。
      // shortcut: 重启时才发生的同版本换来源仍看不见（请求里没有来源指纹），下次刷新会作废。
      this.pending.tryVoidWhere((request) => request.tool.pack.id === pack.playbook.id);
      this.host?.log.info(
        `人味·重制：包 ${preview.from?.id ?? pack.playbook.id} ` +
          `${preview.from?.version ?? '?'} → ${preview.to.version}，` +
          `授权迁移保留 ${preview.kept.length} 条、重问 ${preview.reask.length} 条`,
      );
    }
  }

  /**
   * 安装/升级管线自己已经迁移过授权：把确认过的计划记成当前报告。
   * 刷新时台账已经迁完，再算一次只会得到空计划，不能拿它盖掉真报告。
   */
  private acknowledgePackMigration(proposal: PackProposal): void {
    const pack = this.mounts.mounted.find((item) => item.playbook.id === proposal.id);
    if (pack === undefined) return;
    let tracker = this.grantMigrations.get(pack.playbook.id);
    if (tracker === undefined) {
      tracker = new GrantMigrationTracker(this.ledger, () => this.clock.wallNow());
      this.grantMigrations.set(pack.playbook.id, tracker);
    }
    tracker.acknowledge(
      {
        identity: { id: pack.playbook.id, version: pack.playbook.version },
        origin: pack.origin ?? 'user',
        summary: summarizePack(pack.modules, this.implementations),
      },
      proposal.grantMigration,
    );
    this.lastMigration = proposal.grantMigration;
  }

  /**
   * 口风档案维护（#21）：把新出现的「自己发出的回复」折进按谈话 × 模型家族分的档案。
   *
   * - 只在活动包含 humanizer 模块、且模块启用时运行（面板默认关闭）；
   * - 他人来信只推进游标，正文从不进入统计；
   * - 写前复读写权；坏档 fail-closed，不覆盖原文件；
   * - 模型名是只读事实，不查能力、不调模型；零联网。
   */
  private refreshHumanizer(): void {
    const host = this.host;
    if (host === undefined) return;
    const latest = latestCursorOf(host);
    if (latest === undefined) return;
    if (this.writerBlocked('refresh') !== undefined) return;
    // 每个包各自维护自己的口风档案：状态目录按包分层，一个包失败只记日志、不影响别的包。
    for (const pack of this.mounts.mounted) {
      const module = pack.modules.find((item) => item.id === HUMANIZER_MODULE_ID);
      if (module === undefined) continue;
      // 挂载判定复用与附注、工具同一份计划：不在这里另判一次启用。
      const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, CONTEXT_FREE_TRIGGERS);
      if (!plan.mounted.some((item) => item.id === module.id)) continue;
      try {
        const result = maintainHumanizerProfile({
          store: host.store,
          latestCursor: latest,
          state: new ModuleStateStore(this.stateRoot(), pack.playbook.id, module.id, () =>
            this.writerBlocked('refresh'),
          ),
          model: this.modelNameOf(host),
          retentionDays: humanizerRetentionDaysOf(this.panelPortOf(pack)('humanizer.retentionDays')),
          now: this.clock.wallNow().getTime(),
        });
        if (result.remaining !== undefined && result.remaining > 0) {
          // 积压超过一次维护的窗口上限：游标停在已处理处，下次继续；这里只留痕。
          host.log.debug(
            `人味·重制：包 ${pack.playbook.id} 的口风档案还有 ${result.remaining} 条积压，下次维护继续`,
          );
        }
      } catch (error) {
        host.log.warn(`人味·重制：包 ${pack.playbook.id} 的口风档案维护失败：${messageOf(error)}`);
      }
    }
  }

  /**
   * 当前模型名：只读事实。宿主没有或读不到时返回空串（按通用家族处理）。
   * 不调用 accepts/contextWindow，更不调用模型。
   */
  private modelNameOf(host: WorldHost): string {
    try {
      const name = host.modelFacts.model();
      return typeof name === 'string' ? name.trim().slice(0, 120) : '';
    } catch {
      return '';
    }
  }

  /**
   * 当前挂载、且声明了时间规则的模块。
   * 与附注、工具同一份挂载计划：不在这里另判一次启用或触发。
   */
  private timeRuleModules(): readonly ModuleManifest[] {
    const out: ModuleManifest[] = [];
    for (const pack of this.mounts.mounted) {
      const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, CONTEXT_FREE_TRIGGERS);
      const mounted = new Set(plan.mounted.map((item) => item.id));
      out.push(
        ...pack.modules.filter(
          (module) => mounted.has(module.id) && (module.timeRules?.length ?? 0) > 0,
        ),
      );
    }
    return out;
  }

  /**
   * 时间规则的启动核对：读某状态的全部已存条目（作用域、值、写入时刻）。
   * 只在挂载/包版本变化后做一次，不在每个 tick 读盘；坏档如实返回原因。
   */
  private readTimeStateEntries(
    moduleId: string,
    declaration: StateDeclaration,
  ): TimeStateEntryRead {
    // 模块 id 在挂载集合内唯一（冲突裁决保证）：据此找到它所属的包，不跨包读状态。
    const pack = this.mounts.byModule(moduleId);
    if (pack === undefined) return { ok: false, reason: `模块不存在：${moduleId}` };
    const module = pack.modules.find((item) => item.id === moduleId);
    if (module === undefined) return { ok: false, reason: `模块不存在：${moduleId}` };
    const request: ScopeDescriptor = { pack: pack.playbook.id };
    const store = new DeclarativeStateStore({
      packId: pack.playbook.id,
      moduleId,
      declarations: module.state ?? [],
      state: new ModuleStateStore(this.stateRoot(), pack.playbook.id, moduleId, () =>
        this.writerBlocked('proactive'),
      ),
      request,
      dataPlane: this.dataPlaneFor(undefined, 'system'),
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
    });
    try {
      const entries: TimeStateEntry[] = [];
      for (const entry of store.readIndex(declaration)) {
        const archive = store.readArchive(declaration, entry.scope);
        if (archive.kind !== 'stored' || !archive.visible) continue;
        entries.push({
          scopeKey: entry.key,
          scopeText: formatScope(entry.scope),
          value: archive.value,
          at: archive.at,
        });
      }
      return { ok: true, entries };
    } catch (error) {
      return { ok: false, reason: `读状态存档失败：${messageOf(error)}` };
    }
  }

  /**
   * 调度器的发送尝试。生产的定时刷新与 start 用它；测试可直接 await 它，
   * 不依赖真实定时器。没有宿主或已停止时什么都不做。
   */
  pumpProactive(): Promise<readonly ProactiveOutcome[]> {
    const host = this.host;
    if (host === undefined) return Promise.resolve([]);
    return this.proactive.pump(host);
  }

  /** 后台发送：失败只记日志（调度器内部已 fail-closed，不重试副作用）。 */
  private pumpProactiveInBackground(): void {
    if (this.host === undefined) return;
    void this.pumpProactive().catch((error: unknown) => {
      this.host?.log.warn(`人味·重制：主动联系调度失败：${messageOf(error)}`);
    });
  }

  /** 当前主包的身份；未挂载时为 undefined。 */
  private mountedPack(): PackIdentity | undefined {
    const pack = this.mounts.primary;
    return pack === undefined
      ? undefined
      : { id: pack.playbook.id, version: pack.playbook.version };
  }

  /** 当前挂载的全部包身份（授权与待确认队列的清理按这个集合判）。 */
  private mountedIdentities(): PackIdentity[] {
    return this.mounts.identities();
  }

  /**
   * 发送前复核：意图登记时的启用期与授权必须仍然有效。
   * 撤销、过期、宿主重启、包升级/卸载都不会再发（包/启用期由调度器的 prune 判）。
   */
  private checkProactiveAuthorization(intent: ProactiveIntent): ProactiveAuthorizationCheck {
    const enablement = this.enablement.id();
    if (enablement === undefined || intent.authorization.enablementId !== enablement) {
      return { ok: false, reason: '授权所属启用期已结束（宿主重启或 stop）', disposition: 'drop' };
    }
    // 意图属于登记它的包：包卸载、升级或停用都只作废这一个包的意图，别的包照常发送。
    const pack = this.mounts.byId(intent.pack.id);
    if (pack === undefined || pack.playbook.version !== intent.pack.version) {
      return {
        ok: false,
        reason: `意图所属的包 ${intent.pack.id}@${intent.pack.version} 已卸载或升级`,
        disposition: 'drop',
      };
    }
    // 台账读不出来先拦住（block，可恢复）：不能借「读不到就按严格预设」把意图丢掉。
    this.ledger.refresh();
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) return { ok: false, reason: ledgerError, disposition: 'block' };
    // 预设也管后台行为：安静场景下即使有旧意图和旧授权，也不再发送。
    const preset = this.presetOf(pack);
    if (!presetPolicy(preset).proactive) {
      return {
        ok: false,
        reason: `预设「${PRESET_TITLES[preset]}」不主动联系、也不做闲置唤醒`,
        disposition: 'drop',
      };
    }
    // 模块停用（或组合冲突把它挤出有效包）：发送路径也要核。
    // 包 id@版本没变也可能少了这个模块：那时旧授权还在，但模块已经不参与本轮。
    const module = pack.modules.find((item) => item.id === intent.moduleId);
    if (module === undefined) {
      return {
        ok: false,
        reason: `模块 ${intent.moduleId} 已不在有效包里（组合冲突或已移除）：这条主动联系不再发送`,
        disposition: 'drop',
      };
    }
    const disabled = this.moduleDisabledReason(pack, module);
    if (disabled !== undefined) {
      return {
        ok: false,
        reason: `${disabled}：这条主动联系不再发送`,
        disposition: 'drop',
      };
    }
    const tool = makeToolRef(intent.pack, intent.toolId, intent.moduleId);
    if (!this.authorization.hasUsableGrant(tool, intent.authorization.level, intent.authorization.sessionId)) {
      return {
        ok: false,
        reason: `${intent.authorization.level} 级授权已撤销、过期或已被使用`,
        disposition: 'drop',
      };
    }
    return { ok: true };
  }

  /**
   * 工具需要哪一级授权：宿主核定。
   * 实现绑定按预审实现的权限（测试可注入判定器）；声明式工具按它自己声明的权限，
   * 取最宽的一级（空声明是 C，fail-closed）。
   */
  private levelOf(binding: ModuleTool): AuthLevel {
    if (!isToolBinding(binding)) return declarativeToolLevel(binding);
    if (this.opts.levelOfTool !== undefined) return this.opts.levelOfTool(binding);
    // runState 按声明最宽项判数据许可。模型实际执行包代码时另核单次令牌（ADR-0009）。
    if (binding.implementation === PACK_IMPLEMENTATION && binding.runState !== undefined) {
      return binding.permissions.length === 0 ? 'C' : maxLevel(binding.permissions.map(levelOfPermission));
    }
    return requiredLevelOf(this.implementations.get(binding.implementation));
  }

  /* ── 写权：复读与写点的唯一入口 ───────────────────────────────── */

  /**
   * 写权判定：每次调用都复读旧世界启用位，不缓存。
   * preflight/start 各读一次；每个写点前（exec 入口、实现调用前、回执、台账、事件推送）
   * 再读一次。两次读取之间旧世界可能被启用，所以不能只判一次。
   */
  private writerGate(phase: WritePhase): WriterGate {
    const gate = this.writerGateLegacyOnly(phase);
    // 启动基线异常：即使旧世界没启用，也转只读，直到人在面板确认。
    const baseline = this.baseline?.blockReason();
    if (baseline === undefined) return gate;
    return { state: 'blocked', holder: gate.holder, reason: baseline };
  }

  /** 只看旧世界启用位：重建基线这类「从只读里恢复」的操作不能被基线异常自己挡住。 */
  private writerGateLegacyOnly(phase: WritePhase): WriterGate {
    const read = this.opts.readLegacyGate ?? readLegacyEnableGate;
    return writerGateOf(read(this.opts.botDir, phase));
  }

  private writerBlockedLegacyOnly(phase: WritePhase): string | undefined {
    const gate = this.writerGateLegacyOnly(phase);
    return gate.state === 'blocked' ? gate.reason : undefined;
  }

  /** 不可写时返回原因；可写时 undefined。所有读写路径共用。 */
  private writerBlocked(phase: WritePhase): string | undefined {
    const gate = this.writerGate(phase);
    return gate.state === 'blocked' ? gate.reason : undefined;
  }

  /** 写点前的统一断言：不写就抛 WriteBlocked，由调用方转成失败回执。 */
  private assertWriter(what: string, phase: WritePhase): void {
    const blocked = this.writerBlocked(phase);
    if (blocked !== undefined) throw new WriteBlocked(what, blocked);
  }

  /**
   * 写点的唯一入口：先复读旧世界启用位，再执行落盘/推送。
   * 写权不在本世界时抛 WriteBlocked；调用方不得重试副作用。
   */
  private writeThrough<T>(what: string, phase: WritePhase, write: () => T): T {
    this.assertWriter(what, phase);
    return write();
  }

  /** 定时复查（每轮 ticker 一次）：只在持有者变化时记日志，不刷屏。 */
  private refreshWriter(): void {
    const gate = this.writerGate('refresh');
    const previous = this.lastHolder;
    this.lastHolder = gate.holder;
    if (previous === undefined || previous === gate.holder) return;
    if (gate.state === 'blocked') {
      this.host?.log.warn(
        `人味·重制：写权已不在本世界（当前持有者：${holderText(gate.holder)}），转为只读：${gate.reason ?? '原因未知'}`,
      );
    } else {
      this.host?.log.info('人味·重制：写权回到本世界');
    }
  }

  /**
   * 只读时同时停注入：前缀留在缓存里也不更新，更不提供给模型。
   * 恢复可写后由下一次 refresh（或 envPromptVars 取值）补刷新。
   */
  private refreshPrefix(): void {
    if (this.writerBlocked('refresh') !== undefined) {
      this.prefixSuspended = true;
      return;
    }
    this.prefixSuspended = false;
    // 当前包瞬时读取失败时保留它的上一份有效前缀。
    const order = this.prefixPackIds();
    for (const slot of this.mounts.slots) {
      const load: PackLoadResult =
        slot.pack === undefined
          ? { ok: false, reason: slot.reason ?? '未挂载', issues: [] }
          : { ok: true, pack: slot.pack };
      this.prefix.refresh(slot.packId, load, (pack) => this.renderStaticPrefix(pack));
    }
    // 卸载的包不再注入：它的缓存与旧内容一起消失。
    this.prefix.prune(new Set(order));
  }

  private prefixPackIds(): string[] {
    return this.mounts.slots.map(slot => slot.packId);
  }

  /* ── 事实与挂载计划 ───────────────────────────────────────────── */

  /**
   * 静态前缀与工具入口没有当轮上下文，默认发言人未知；当轮附注传入从来信归一化的事实。
   * disabledModules 来自设置文件的模块开关；unauthorizedModules 按工具授权判断
   * （有会话时按该会话，没有会话时用「任一范围有过有效常驻授权」）。
   *
   * 没有任何可用授权的模块不挂载、不注入提示词：先排除禁用或无权项，再谈触发。
   * 未授权不等于永远不能做：exec 会为它登记待确认请求（见 exec）。
   */
  private factsFor(
    pack?: LoadedPack,
    sessionId?: string,
    triggers: ReadonlySet<string> = CONTEXT_FREE_TRIGGERS,
  ): TurnFacts {
    if (pack === undefined) return { triggers };

    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const preset = this.presetOf(pack);
    const disabledModules = new Set<string>();
    const unauthorizedModules = new Set<string>();
    // 台账读不了：所有模块一律按停用处理（fail-closed）。没有 enabledBy 的模块也不能例外：
    // 「读不到停用记录」不等于「全部启用」。
    const ledgerError = this.ledger.error();
    // 开关意愿与本轮挂载分开（#76）：先算启停纯函数（含 startup / group / requires 自动拉起与停止），
    // 再交给 planTurn 判本轮触发、授权与落选摘除。
    const startupEnabled = new Map(
      ledgerError === undefined
        ? this.resolvePackStartup(pack, defaults, preset).map((d) => [d.moduleId, d.effective] as const)
        : [],
    );
    for (const module of pack.modules) {
      if (ledgerError !== undefined || !startupEnabled.get(module.id)) {
        disabledModules.add(module.id);
        continue;
      }
      // 预设策略拦下的工具不算可用能力：全部被拦时整个模块按停用处理，
      // 不登记待确认请求（它不是「没授权」，而是这个预设不提供）。
      // 模型视角下仅流程工具等于不存在：只有它们时模块按纯提示词模块处理。
      const modelTools = module.tools.filter((tool) => toolCallableBy(tool, 'model'));
      const allowed = modelTools.filter((tool) => toolBlockedByPreset(preset, tool) === undefined);
      if (modelTools.length > 0 && allowed.length === 0) {
        disabledModules.add(module.id);
        continue;
      }
      if (allowed.length > 0 && !allowed.some((tool) => this.toolUsable(pack, module, tool, sessionId))) {
        unauthorizedModules.add(module.id);
      }
    }
    return { triggers, disabledModules, unauthorizedModules };
  }

  /** 当前是否有一条可用的授权（含 C 的一次性令牌，但不焚毁）。 */
  private toolUsable(pack: LoadedPack, module: ModuleManifest, tool: ModuleTool, sessionId?: string): boolean {
    const ref = this.toolRefOf(pack, tool, module);
    const level = this.levelOf(tool);
    if (sessionId !== undefined && sessionId !== '') {
      return this.authorization.hasUsableGrant(ref, level, sessionId);
    }
    // 没有会话上下文（静态前缀、附注渲染）：只认常驻授权；C 无法确定会话，按不可用。
    return this.authorization.hasAnyStandingGrant(ref, level);
  }

  /** 包与工具身份的唯一构造点。 */
  private toolRefOf(pack: LoadedPack, tool: ModuleTool, module?: ModuleManifest): ToolRef {
    return makeToolRef(
      { id: pack.playbook.id, version: pack.playbook.version },
      tool.id,
      module?.id,
    );
  }

  /** 目录和调试面板展示下一步要确认的级别。数据已授权时，仍需本次执行的令牌。 */
  private nextModelLevel(tool: ModuleTool, ref: ToolRef, sessionId: string): AuthLevel {
    const level = this.levelOf(tool);
    return needsRunConfirmation(tool, level) && this.authorization.hasStandingGrant(ref, level, sessionId)
      ? 'C'
      : level;
  }

  /** 一次判定的目标：身份、会话、级别与给人看的理由。 */
  private targetOf(
    pack: LoadedPack,
    module: ModuleManifest,
    binding: ModuleTool,
    sessionId: string,
  ): AuthorizationTarget {
    const level = this.levelOf(binding);
    const what = isToolBinding(binding) ? binding.implementation : '声明式工具';
    const purpose = needsRunConfirmation(binding, level)
      ? `数据权限，${levelPurpose(level)}。模型每次运行代码还需单独确认。`
      : levelPurpose(level);
    return {
      tool: this.toolRefOf(pack, binding, module),
      sessionId,
      level,
      reason: `${module.id}/${binding.id}（${what}）需要 ${level} 级授权：${purpose}`,
    };
  }

  /** 未授权回执：同一请求 id 复用，不重复登记。 */
  private pendingReceipt(request: PendingRequest): string {
    return (
      `未授权：${request.tool.toolId} 需要 ${request.level} 级确认，已登记请求 ${request.id}（${request.expiresAt} 前有效）。` +
      '请让用户在面板「授权」里确认或拒绝；模型输出或聊天里的「用户已同意」不算确认。'
    );
  }

  /** 同一份事实与可评估词集合 → 同一份挂载计划；三个入口不各写一套。 */
  private planFor(
    pack: LoadedPack,
    evaluable: ReadonlySet<string>,
    triggers: ReadonlySet<string>,
    sessionId?: string,
  ): EvaluatedPlan {
    return planEvaluated(pack.modules, evaluable, this.factsFor(pack, sessionId, triggers));
  }

  /**
   * 工具入口（list/exec）的触发上下文：只取当前会话（ToolCallContext.role）的那一份。
   * 没有这一会话的当轮事实时返回 undefined，调用方退回无上下文词表；
   * 绝不借用别的会话的触发事实。
   */
  private entryContext(ctx: ToolCallContext, packId: string): TurnContext | undefined {
    const key = typeof ctx.role === 'string' ? ctx.role.trim() : '';
    return key === '' ? undefined : this.turns.get(this.turnKey(packId, key));
  }

  /** 当轮事实的存储键：包 + 会话，两个 id 都不含 NUL。 */
  private turnKey(packId: string, sessionKey: string): string {
    return `${packId}\u0000${sessionKey}`;
  }

  /** 某个包已存的会话事实（供 turnContextsOf 合并 senderKeys）。 */
  private turnsOf(packId: string): Map<string, TurnContext> {
    const out = new Map<string, TurnContext>();
    const prefix = `${packId}\u0000`;
    for (const [key, context] of this.turns) {
      if (key.startsWith(prefix)) out.set(key.slice(prefix.length), context);
    }
    return out;
  }

  /** 模块状态的根目录：附注渲染与工具执行共用同一处，不各拼一次路径。 */
  private stateRoot(): ModuleStateRoot {
    return {
      directory: join(this.opts.dataDir, DATA_NAMESPACE, 'state'),
      // 规则(c)：与迁移同一条件，基线已确认（含 acceptBaseline 后）才允许旧档读兜底。
      allowLegacyRead: () => this.baseline.snapshot().state === 'ok',
      recoveryFor: (moduleId, name) =>
        legacyRecoveryFor(
          moduleId,
          name,
          this.tombstones,
          this.clock.wallNow().getTime(),
          () => this.baseline.matchesVerifiedItem('suppression'),
        ),
    };
  }

  /** 数据集合的根目录：与状态分开命名空间，文件名仍以 World id 开头。 */
  private collectionsRoot(): string {
    return join(this.opts.dataDir, DATA_NAMESPACE, 'collections');
  }

  /**
   * 集合动作端口（#60）：一个模块、一次请求范围、一份模块命名空间。
   * 没有声明集合就返回 undefined（执行器据此跳过并说明）；上限、作用域与墓碑都在存储里。
   *
   * 集合行落在 collectionsRoot()，与集合面板同一份目录：早先这里复用调用方的
   * stateRoot 状态存储，工具写进去的行面板看不见，面板写的行工具也读不到。
   * 守卫仍由调用方给，与它自己的模块状态写入同一份判据。
   */
  private collectionPortFor(
    pack: LoadedPack,
    module: ModuleManifest,
    guard: StateWriteGuard,
    request: ScopeDescriptor,
    dataPlane: DataPlanePort,
  ): CollectionActionPort | undefined {
    if ((module.collections ?? []).length === 0) return undefined;
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    const store = new DeclarativeCollectionStore({
      packId: pack.playbook.id,
      moduleId: module.id,
      declarations: module.collections ?? [],
      state: new ModuleStateStore(this.collectionsRoot(), pack.playbook.id, module.id, guard),
      request,
      dataPlane,
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      usage: () => scanCollectionUsage(this.collectionsRoot(), pack.playbook.id),
    });
    return collectionActionPortOf(store);
  }

  /** 引擎侧写集合的守卫：与模块状态同一份（调用中止 + 写权）。 */
  private engineWriteGuard(signal?: AbortSignal): StateWriteGuard {
    return () => {
      if (signal?.aborted === true) return '调用已中止，不再写模块状态';
      return this.writerBlocked('implementation-write');
    };
  }

  /**
   * 数据面端口：把当轮事实绑定到一次实现调用或面板 RPC。
   * 判定顺序与规则只有共享包 decideScope 一处；这里只补包身份与墓碑查询。
   * facts 缺省（入口没有当轮上下文）时按最严：谈话面、发言人未知。
   */
  private dataPlaneFor(facts: ScopeFacts | undefined, operator: string): DataPlanePort {
    const packId = facts?.scope.pack ?? (this.packState.ok ? this.packState.pack.playbook.id : '');
    const suppression: SuppressionPort = {
      isSuppressed: (target) => this.tombstones.isSuppressed(target).suppressed,
      restoreGate: () => this.tombstones.restoreGate(),
      status: () => this.tombstones.status(),
    };
    return {
      packId,
      operator,
      decide: (request, data, action, extra) => {
        const tombstone =
          extra?.tombstone === undefined ? undefined : this.tombstones.isSuppressed(extra.tombstone);
        return decideScope(data, request, {
          action,
          now: this.clock.wallNow().getTime(),
          ...(extra?.dataAt === undefined ? {} : { dataAt: extra.dataAt }),
          ...(extra?.retentionDays === undefined ? {} : { retentionDays: extra.retentionDays }),
          ...(extra?.packLevel === true ? { packLevel: true } : {}),
          ...(tombstone?.suppressed === true ? { tombstoned: true } : {}),
          ...(facts === undefined
            ? {}
            : {
                workScene: facts.work,
                speakers: facts.speakers,
                scene: facts.scene,
                plane: facts.plane,
              }),
        });
      },
      suppression,
      deletion: {
        onDelete: (request) => this.deletionCascade.commit(request),
        preview: (request) => this.deletionCascade.preview(request),
      },
      audit: {
        record: (input) => {
          this.exportAudit.append({
            operator: input.operator ?? operator,
            scope: input.scope,
            sections: input.sections,
            records: input.sections.reduce((sum, section) => sum + section.count, 0),
            confirmedPack: input.confirmedPack,
          });
        },
        recent: (limit) => this.exportAudit.recent(limit),
      },
    };
  }

  /** 隔离选择表：与其它台账共用同一套 HMAC，自己的写入同步进基线。 */
  private isolationStore(): IsolationStore {
    return new IsolationStore(this.opts.dataDir, {
      integrity: this.integrity,
      onWrite: () => this.baseline.noteWrite(['isolation']),
    });
  }

  /** 模型与联网能力允许表（#124）：默认阻断，按「包 id + 哈希」保存；自己的写入同步进基线。 */
  private capabilityStore(): CapabilityStore {
    return new CapabilityStore(this.opts.dataDir, {
      integrity: this.integrity,
      onWrite: () => this.baseline.noteWrite(['capabilities']),
    });
  }

  /**
   * 模块声明的模型/联网能力与当前允许状态（#124 / #75 §2）。
   * 声明了但用户未显式允许 → blockedReason 非空，包代码不启动；哈希变化后旧允许自动失效。
   */
  private capabilityConsentFor(
    pack: LoadedPack,
    module: ModuleManifest,
    hash: string,
  ): {
    readonly declaredNetwork: boolean;
    readonly declaredModel: boolean;
    readonly allowedNetwork: boolean;
    readonly allowedModel: boolean;
    readonly blockedReason?: string;
  } {
    const choice = this.capabilityStore().lookup(pack.playbook.id, hash);
    const declaredNetwork = (module.network?.length ?? 0) > 0;
    const declaredModel = module.model === true;
    const blockedReason =
      declaredNetwork && !choice.network
        ? '模块声明了联网能力：默认阻断，需用户在授权面板显式允许'
        : declaredModel && !choice.model
          ? '模块声明了模型代理能力：默认阻断，需用户在授权面板显式允许'
          : undefined;
    return {
      declaredNetwork,
      declaredModel,
      allowedNetwork: choice.network,
      allowedModel: choice.model,
      ...(blockedReason === undefined ? {} : { blockedReason }),
    };
  }

  /** 自动流程运行包代码的事前明示表：同样签名保护并同步进基线。 */
  private flowConsentStore(): FlowConsentStore {
    return new FlowConsentStore(this.opts.dataDir, {
      integrity: this.integrity,
      onWrite: () => this.baseline.noteWrite(['flowConsent']),
    });
  }

  /**
   * 同包人物档案只读端口：affinity 模块的档案在它自己的命名空间里，
   * 这里只把「按 personId 查一份简报」交给实现，不暴露目录，也不给写入口。
   * 包内没有绑定 affinity 实现的模块、它本轮未挂载、预设拦下它，
   * 或本会话对 affinity 工具没有可用授权时不提供端口（实现按没有档案处理）。
   * 授权不看 callers：模块按纯提示词挂载不代表它的档案可被别的工具读取。
   */
  private personProfilePort(
    pack: LoadedPack,
    mounted: ReadonlySet<string>,
    sessionId: string,
  ): ((person: string) => PersonProfile | null) | undefined {
    const preset = this.presetOf(pack);
    const module = pack.modules.find(
      (item) =>
        mounted.has(item.id) &&
        item.tools.some(
          (tool) =>
            isToolBinding(tool) &&
            (tool.implementation === 'builtin.affinity_lookup' ||
              tool.implementation === 'builtin.affinity_update') &&
            this.presetBlockReason(pack, tool, preset) === undefined &&
            this.toolUsable(pack, item, tool, sessionId),
        ),
    );
    if (module === undefined) return undefined;
    const store = new ModuleStateStore(
      this.stateRoot(),
      pack.playbook.id,
      module.id,
      () => '人物档案端口只读',
    );
    return (person) => personProfileOf((name) => store.read(name), person);
  }

  private renderStaticPrefix(pack: LoadedPack): string {
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, CONTEXT_FREE_TRIGGERS);
    // 语感、always 与 static_prefix 模块正文的拼接只有 style.ts 一处；
    // 通道与顺序都按计划走，成本预览用同一个函数按有效选择估算。
    return staticPrefixText(
      pack,
      this.panelSettings(pack),
      mountedModulesOfChannel(pack.modules, plan, 'static_prefix'),
      this.ledger.panelValues(pack.playbook.id),
    );
  }

  envPromptVars(): Record<string, string> | null {
    // 只读态同时停注入：前缀即使有旧内容也不给模型，避免与旧世界双口风叠加。
    if (this.writerBlocked('entry') !== undefined) return null;
    if (this.prefixSuspended) this.refreshPrefix();
    // 各包的前缀按槽位顺序拼接；一个包没有内容（或瞬时失败）不会挤掉别的包。
    const text = this.prefix.text(this.prefixPackIds());
    // 无包（或没有固定内容）时整段省略，不注入模板说明。
    return text === '' ? null : { [STATIC_PREFIX_VAR]: text };
  }

  /* ── 当轮事件附注（turn_event 通道） ─────────────────────────── */

  /**
   * 读投递时刻的最新来信，归一化成事实后走共享 planTurn；只取声明 turn_event 的模块正文。
   * 没有新来信、没有可用模块或包没挂载时返回 null：不落库、不投递。
   *
   * 游标只推进到本批实际看到的最后一条来信。latestCursor 含尚未投递的事件，
   * 用它推进会提前吞掉下一封来信的附注；宿主没有「已投递批次」水位可用，
   * 这是能做到的最保守推进。读取带 limit：长停用后只从末尾取一段，
   * 更早的积压按本轮流实时点折叠，不再逐条追。
   */
  private computeTurnNote(host: WorldHost): string | null {
    // 事件推送也是写点：写权不在本世界时不产生附注，也不推进游标。
    if (this.writerBlocked('note') !== undefined) return null;
    const latest = latestCursorOf(host);
    if (latest === undefined) return null;
    // 首次挂载或游标回退：只立基线，不追历史，也不因回退长期不投递。
    const from = this.alignBaseline(latest);
    if (from === undefined || latest === from) return null;

    const events = host.store.range({
      origin: 'external',
      fromCursor: from + 1,
      toCursor: latest,
      limit: TURN_SCAN_LIMIT,
    });
    // 事件里的 canary 也计数：别的 World 的内容、导入包与模型输出都可能带这个标记。
    // 按游标去重：读取带 limit 时相邻批次的区间可能重叠，同一封来信只计一次。
    if (latest < this.lastGuardCursor) this.lastGuardCursor = 0;
    for (const item of events) {
      if (item.cursor <= this.lastGuardCursor) continue;
      this.guard.observe(typeof item.text === 'string' ? item.text : '', `event:${item.type}`);
      this.lastGuardCursor = Math.max(this.lastGuardCursor, item.cursor);
    }
    const incoming = incomingEvents(events);
    if (incoming.length === 0) {
      // 没有来信：推进到末尾是安全的（新事件的游标一定更大），避免每轮重扫。
      // 这一批无法归属到任何会话，已有的当轮事实全部失效，免得下一轮借用。
      this.lastNotedCursor = latest;
      this.turns.clear();
      return null;
    }
    this.lastNotedCursor = incoming.reduce((max, event) => Math.max(max, event.cursor), from);

    // 按会话分组存事实：每个包各存一份（键含包 id）。A 的提问与 B 的闲聊互不覆盖；
    // 切包只清受影响包的键，没变的包继续用自己的上下文。
    const lastKey = sessionKeyOf(incoming[incoming.length - 1]!);
    const sections: string[] = [];
    for (const pack of this.mounts.mounted) {
      const packId = pack.playbook.id;
      const contexts = turnContextsOf(incoming, this.turnsOf(packId));
      for (const [key, context] of contexts) this.turns.set(this.turnKey(packId, key), context);
      // 一次渲染只投本批最后一封来信所属的会话，别的会话只存不渲染，
      // 不把 A 的正文投进 B 的上下文。
      const current = contexts.get(lastKey);
      if (current === undefined) continue;
      let rendered: string | null;
      try {
        rendered = this.renderTurnNote(host, pack, current, incoming);
      } catch (error) {
        // 多包同挂时逐包隔离：一包的附注渲染出错不拖垮别的包，
        // 也不让前一包已经标记已提示的到期话头提示随整条附注一起丢失。
        host.log.warn(`人味·重制：包 ${packId} 的当轮附注渲染失败，已跳过：${messageOf(error)}`);
        continue;
      }
      if (rendered !== null) sections.push(rendered);
    }
    return sections.length === 0 ? null : sections.join('\n\n');
  }

  /** 一个包的附注：模块静态正文 + 各实现的动态补充 + 到期待续话头（#129）。 */
  private renderTurnNote(
    host: WorldHost,
    pack: LoadedPack,
    current: TurnContext,
    incoming: readonly EventEnvelope[],
  ): string | null {
    this.ledger.refresh();
    // 按本批来信所属会话规划：挂载与动态附注的授权判据一致，不借别的会话的授权。
    const { plan } = this.planFor(pack, current.evaluable, current.triggers, current.sessionKey);
    const sections = this.noteSections(host, pack, plan, current, incoming);
    const due = this.dueThreadSection(host, pack, plan, current);
    if (due !== null) sections.push(due);
    return sections.length === 0 ? null : sections.join('\n\n');
  }

  /**
   * 到期待续话头（#129）：扫描当前会话+发言人的 threads 档，领取一条到点且
   * 通过复核的话头，作为提示段随本轮附注投递。重启不补发：开机后等下一次
   * 符合条件的投递轮；旧 Persona 定时器回调（revise 前的版本）在领取处直接丢弃。
   *
   * 领取前按当轮作用域事实过 decideTogether（与回忆路径同一判定）：工作场景等
   * 不读按人数据的轮次里，被拒的话头保持未领取、未标记，等符合条件的那一轮再投。
   *
   * 领取 = 先落盘占位再返回（原子领取，同会话并发投递最多一条）；本包附注一旦
   * 返回文本，同一渲染 tick 内同步标记已提示再交给宿主——这是「先标后交、至多一次、
   * 无回执」口径（与 proactive 的先落盘再推同构；多包逐包隔离，一包失败不拖垮别的包）。
   * 标记失败（写失败）就不投，占位过期后下次复领，绝不出现「投出去了但台账没记」的重复投递。
   * 宿主接收后的投递结果没有回执，交给宿主却未发出时可能漏掉这一次，不自动重发。
   *
   * together 模块不在本轮挂载面就不扫描：能力不在挂载面里就不主动提。
   */
  private dueThreadSection(
    host: WorldHost,
    pack: LoadedPack,
    plan: TurnPlan,
    current: TurnContext,
  ): string | null {
    if (!plan.mounted.some((item) => item.id === 'together')) return null;
    // 与工具调用同一份状态命名空间（<包>/<together>）与写权判据；读路径只读自己的档。
    const state = new ModuleStateStore(
      this.stateRoot(),
      pack.playbook.id,
      'together',
      () => this.writerBlocked('implementation-write'),
    );
    // 与当轮附注同一份作用域事实与数据面：claimDueThread 的作用域授权据此判定
    // （工作场景不读按人数据），不拿空事实放行。
    const facts = toolScope(pack.playbook.id, current.sessionKey, current);
    const ctx: ImplementationContext = {
      store: host.store,
      sessionId: current.sessionKey,
      senderKeys: current.senderKeys,
      speakerIds: current.speakerIds,
      triggers: current.triggers,
      state,
      now: this.clock.wallNow(),
      dataPlane: this.dataPlaneFor(facts, facts.scope.subject ?? 'system'),
    };
    const claimed = claimDueThread(ctx, {
      moduleId: 'together',
      packId: pack.playbook.id,
      gate: this.opts.dueThreadGate,
    });
    if (!claimed.ok || claimed.pick === undefined) return null;
    if (!markThreadOffered(ctx, claimed.pick)) return null;
    const pick = claimed.pick;
    return [
      `【待续话头】${pick.text}`,
      `（${pick.followAfter} 之后的约定；自然接上即可，取消说一声就好。）`,
    ].join('\n');
  }

  /**
   * 按模块顺序收集附注：先静态正文，再动态补充。
   * 模块声明 turn_event 且绑定的实现登记了提供者时，壳把提供者的输出追加在静态正文之后；
   * 提供者返回 suppressStatic 时静态正文也不注入（场景预设可以裁定整段收掉）。
   * 只读当前会话事实与本模块状态；不写档案、不推事件。
   * 没有可用授权时不渲染：附注也是读取，按同一份授权判据 fail-closed。
   */
  private noteSections(
    host: WorldHost,
    pack: LoadedPack,
    plan: TurnPlan,
    current: TurnContext,
    incoming: readonly EventEnvelope[],
  ): string[] {
    const latest = incoming[incoming.length - 1];
    const latestText = latest === undefined ? '' : ownBodyOf(latest).text;
    // 附注也是读取：用与本批来信同一份当轮事实做作用域判定，不借别的会话的范围。
    const noteFacts = toolScope(pack.playbook.id, current.sessionKey, current);
    const noteDataPlane = this.dataPlaneFor(noteFacts, noteFacts.scope.subject ?? 'system');
    const sections: string[] = [];
    for (const module of mountedModulesOfChannel(pack.modules, plan, 'turn_event')) {
      // 模型视角下仅流程工具等于不存在：只有它们的模块按纯提示词模块处理。
      const modelTools = module.tools.filter((tool) => toolCallableBy(tool, 'model'));
      // 提供者也是读取：按本批来信所属的会话判定授权，不借用别的会话的常驻授权。
      const binding = modelTools.find(
        (tool) =>
          isToolBinding(tool) &&
          TURN_NOTE_PROVIDERS.has(tool.implementation) &&
          this.toolUsable(pack, module, tool, current.sessionKey),
      );
      // 纯提示词模块没有工具绑定：按「包/模块」找它的附注实现（加载期已对账）。
      // 只在模块没有模型可见工具时回退：有工具但都不可用时附注同样不注入（fail-closed）。
      const providerId =
        (binding !== undefined && isToolBinding(binding) ? binding.implementation : undefined) ??
        (modelTools.length === 0
          ? TURN_NOTE_MODULE_PROVIDERS.get(`${pack.playbook.id}/${module.id}`)
          : undefined);
      // 仅有其他工具的授权时也要裁剪静态说明。读场景键不授予读取档案的权限。
      const panel = this.modulePanelPort(pack, module);
      const sceneKey = providerId === undefined
        ? modelTools.map((tool) => isToolBinding(tool) ? TOOL_NOTE_SCENE_KEYS.get(tool.implementation) : undefined)
            .find((key) => key !== undefined)
        : TOOL_NOTE_SCENE_KEYS.get(providerId);
      // 场景按最后来信，读取范围仍由整组 senderKeys 和数据面共同约束。
      const scene = sceneKey === undefined ? undefined : sceneMatchOf(
        sceneOf(panel(sceneKey)), channelOfSenderKey(current.latestSenderKey), noteFacts.work,
      );
      if (scene?.mismatch) continue;
      let suppressStatic = false;
      let dynamic: string | undefined;
      const provider = providerId === undefined || scene?.allows === false
        ? undefined : TURN_NOTE_PROVIDERS.get(providerId);
      if (provider !== undefined) {
        const result = provider({
          sessionKey: current.sessionKey,
          senderKeys: current.senderKeys,
          speakerIds: current.speakerIds,
          triggers: current.triggers,
          latestText,
          // 场合与「点到你」按最后一封来信：混合批次里整批 senderKeys 会把上一封的群带进来。
          latestSenderKey: current.latestSenderKey,
          atMe: current.latestAtMe,
          mentioned: current.latestMentioned,
          directRequest: current.latestDirectRequest,
          // 渲染路径只读：守卫直接拒绝任何写入，不碰写权也不产生副作用。
          state: new ModuleStateStore(
            this.stateRoot(),
            pack.playbook.id,
            module.id,
            () => '当轮附注渲染只读，不写模块状态',
          ),
          now: this.clock.wallNow(),
          timezone: this.opts.timezone,
          panel,
          // 数据面：附注只读判定与抑制比对（渲染路径不写任何东西）。
          dataPlane: noteDataPlane,
          // 惰性端口：只有真的要分模型家族的实现才会读它（corpus 等不碰 modelFacts）。
          modelName: () => this.modelNameOf(host),
        });
        if (typeof result === 'string') dynamic = result;
        else if (result !== undefined) {
          dynamic = result.text;
          suppressStatic = result.suppressStatic === true;
        }
      }
      const staticText = modulePromptText(module, pack.files, (item) =>
        this.panelReadsOf(pack, item),
      );
      if (!suppressStatic && staticText !== undefined) sections.push(staticText);
      if (dynamic !== undefined && dynamic.trim() !== '') sections.push(dynamic.trim());
    }
    return sections;
  }

  /**
   * 游标基线：首次挂载或回退时对齐末尾，不追挂载前的历史。
   * 返回可继续读取的起点；刚立基线时返回 undefined（本批不渲染）。
   * 回退说明事件库换过了，旧的当轮事实一律作废。start 与附注渲染共用这一条。
   */
  private alignBaseline(latest: number): number | undefined {
    if (this.lastNotedCursor !== undefined && this.lastNotedCursor <= latest) {
      return this.lastNotedCursor;
    }
    this.lastNotedCursor = latest;
    this.turns.clear();
    return undefined;
  }

  private establishBaseline(host: WorldHost): void {
    const latest = latestCursorOf(host);
    if (latest !== undefined) this.alignBaseline(latest);
  }

  /* ── 可用性判定：list 与 exec 共用同一套判据 ─────────────────── */

  private checkAvailability(
    pack: LoadedPack,
    plan: TurnPlan,
    unevaluable: readonly UnevaluableModule[],
    moduleId: string,
    toolId: string,
  ): Availability {
    const module = pack.modules.find((item) => item.id === moduleId);
    if (module === undefined) return { ok: false, reason: `模块不存在：${moduleId}` };

    const unevaluated = unevaluable.find((item) => item.id === module.id);
    if (unevaluated !== undefined) {
      return {
        ok: false,
        reason: `模块 ${moduleId} 引用了当前无法评估的触发词（${unevaluated.tokens.join('、')}），不挂载`,
      };
    }

    const binding = module.tools.find((item) => item.id === toolId);
    if (binding === undefined) return { ok: false, reason: `模块 ${moduleId} 没有工具 ${toolId}` };
    const toolProblem = toolIdProblem(binding.id);
    if (toolProblem !== undefined) return { ok: false, reason: toolProblem };
    // 调用方谓词先于授权：模型视角下仅流程工具等于不存在，直接确定失败，
    // 不登记待确认请求，也不落授权、回执或事件。
    if (!toolCallableBy(binding, 'model')) {
      return { ok: false, reason: `工具 ${moduleId}/${toolId} 仅流程可调，模型不能调用` };
    }
    // 预设策略先于授权：这个预设不提供的能力，不登记待确认请求，也不读数据。
    const presetBlocked = this.presetBlockReason(pack, binding);
    if (presetBlocked !== undefined) return { ok: false, reason: presetBlocked };
    // 实现绑定必须有运行时实现；声明式工具没有实现，由 exec 按声明构建。
    const implementation = isToolBinding(binding)
      ? this.implementations.get(binding.implementation) ??
        this.packCodeRuntime(pack, module, binding)
      : undefined;
    if (isToolBinding(binding) && implementation === undefined) {
      return { ok: false, reason: `实现未登记：${binding.implementation}` };
    }
    const runtime = implementation === undefined ? {} : { implementation };

    if (plan.mounted.some((item) => item.id === module.id)) {
      return { ok: true, pack, module, binding, ...runtime };
    }

    const skipped = plan.skipped.find((item) => item.id === module.id);
    // 只因未授权而不挂载：交给授权服务登记/复用请求，而不是永久拒绝。
    if (skipped?.reason === 'unauthorized') {
      return {
        ok: false,
        needsAuthorization: true,
        pack,
        module,
        binding,
        ...runtime,
        reason: `模块 ${moduleId} 当前未授权`,
      };
    }

    const why = skipped === undefined ? '未挂载' : SKIP_REASON_TEXT[skipped.reason];
    if (skipped?.reason === 'requires_unmet') {
      return { ok: false, reason: requiresUnmetHint(moduleId, skipped.missing ?? []) };
    }
    const needsSpeaker = [...triggerTokensOf(module.when), ...module.unless].some(
      (token) => token === 'speaker_known' || token === 'speaker_unknown',
    );
    return {
      ok: false,
      reason: needsSpeaker
        ? `当前无法确认发言人（${why}），模块 ${moduleId} 不挂载`
        : `模块 ${moduleId} 当前不挂载（${why}）`,
    };
  }

  /* ── 工具 ─────────────────────────────────────────────────────── */

  tools(): ToolDef[] {
    return [
      {
        name: TOOL_LIST,
        description: TEXT.listDesc,
        parameters: LIST_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (args, ctx) =>
          this.observeGuard(
            Object.keys(args ?? {}).length > 0
              ? execRejection('humanlike_list 不接受参数：直接调用即可')
              : await this.list(ctx),
            'tool:humanlike_list',
          ),
      },
      {
        name: TOOL_EXEC,
        description: TEXT.execDesc,
        // exec 会跑可能改变外部状态的实现，按写权标注；list 只读。
        parameters: EXEC_TOOL_PARAMETERS,
        tags: ['write'],
        handler: async (args, ctx) =>
          this.observeGuard(await this.exec(args, ctx), 'tool:humanlike_exec'),
      },
      {
        name: TOOL_DEBUG,
        description: DEBUG_TOOL_DESCRIPTION,
        // 只读：不写状态、不 tick、不发事件、不登记授权；结果有 maxDebugChars 上限。
        parameters: DEBUG_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (args, ctx) =>
          this.observeGuard(this.debug(args, ctx), 'tool:humanlike_debug'),
      },
    ];
  }

  /**
   * 工具回执里的 [WL-GUARD] 计数：只观测，不改结果。
   * 计数写盘失败不抛错（snapshot 里会带原因），不能因为统计坏了让工具失败。
   */
  private observeGuard<T extends string | ToolOutcome>(result: T, source: string): T {
    this.guard.observe(typeof result === 'string' ? result : result.text, source);
    return result;
  }

  private list(ctx: ToolCallContext): string {
    // 入口顺序与 exec 一致：写权 → 会话 → 包。只读时不回显任何包信息。
    const blocked = this.writerBlocked('entry');
    if (blocked !== undefined) return `当前没有可用能力（只读）：${blocked}`;

    const session = sessionOf(ctx);
    if (!session.ok) return `当前没有可用能力：${session.reason}`;

    if (this.mounts.mounted.length === 0) {
      return `未挂载任何包：${this.packState.ok ? '尚未选包' : this.packState.reason}`;
    }

    // 一次调用只刷新一次台账；每个包各自规划，互不借用挂载计划。
    this.ledger.refresh();
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) {
      return `当前没有可用能力（授权台账不可读，模块一律按停用处理）：${ledgerError}`;
    }

    const sections = this.mounts.mounted.map((pack) => this.listPack(pack, session.id, ctx));
    // list 总文本上限：硬常量，包只能降低；取已挂载包所有模块里最严的那个。
    const listLimit = Math.min(
      TOOL_HARD_LIMITS.maxListChars,
      ...this.mounts.mounted.flatMap((pack) =>
        pack.modules.map((module) => toolLimitsOf(module.toolLimits).maxListChars),
      ),
    );
    const failed = this.mounts.failureLines();
    const text = [
      ...sections,
      ...(failed.length === 0 ? [] : [`其它槽位未挂载（不影响上面的包）：${failed.join('；')}`]),
    ].join('\n\n');
    return truncateText(text, listLimit);
  }

  /** 一个包的目录：可用与待授权能力；总上限在 list 汇总处统一截断。 */
  private listPack(pack: LoadedPack, sessionId: string, ctx: ToolCallContext): string {
    const turn = this.entryContext(ctx, pack.playbook.id);
    const { plan, unevaluable } = this.planFor(
      pack,
      turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      sessionId,
    );

    const available: string[] = [];
    const requestable: string[] = [];

    const toolLine = (module: ModuleManifest, binding: ModuleTool, usable: boolean, level: AuthLevel): string => {
      const implementation = isToolBinding(binding)
        ? this.implementations.get(binding.implementation) ??
          this.packCodeRuntime(pack, module, binding)
        : undefined;
      const what = isToolBinding(binding) ? binding.implementation : '声明式';
      const description = isToolBinding(binding)
        ? implementation?.description ?? '实现未登记'
        : binding.description;
      const permissions = binding.permissions.length > 0 ? binding.permissions.join('、') : '无';
      const policy = LEVEL_POLICY[level];
      const state = usable
        ? `${level} 级已授权`
        : `${level} 级：${
            policy.standing
              ? policy.scopeKind === 'enablement'
                ? '需在面板确认一次'
                : '需在面板授予会话范围'
              : '每次调用都要在面板确认'
          }`;
      const extra = needsRunConfirmation(binding, level) ? '，执行包代码还需逐次确认' : '';
      return `- ${module.id}/${binding.id}（${what}）：${description} 权限：${permissions}（${state}${extra}）`;
    };

    for (const mounted of plan.mounted) {
      const module = pack.modules.find((item) => item.id === mounted.id);
      if (module === undefined) continue;
      // 纯提示词模块没有工具，也要列出来。
      available.push(moduleLineOf(module));
      for (const binding of module.tools) {
        // 模型视角下仅流程工具等于不存在：清单不列、不进待授权段。
        if (isFlowOnlyTool(binding)) continue;
        // 预设策略拦下的工具不列、不登记：它不是「待授权」，而是这个预设不提供。
        if (this.presetBlockReason(pack, binding) !== undefined) continue;
        const ref = this.toolRefOf(pack, binding, module);
        const level = this.nextModelLevel(binding, ref, sessionId);
        const usable = this.authorization.hasUsableGrant(ref, level, sessionId);
        (usable ? available : requestable).push(toolLine(module, binding, usable, level));
      }
    }

    // 因未授权而不挂载的模块不进「可用」，但要说清它们可经面板申请，不静默消失。
    for (const skipped of plan.skipped) {
      if (skipped.reason !== 'unauthorized') continue;
      const module = pack.modules.find((item) => item.id === skipped.id);
      if (module === undefined) continue;
      // 同时不可评估的模块：先报不可评估（本轮就算授权也挂不上）。
      const missing = missingTriggerTokens(module, turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS);
      if (missing.length > 0) {
        requestable.push(`- ${module.id}：未挂载（引用了本次无法评估的触发词：${missing.join('、')}）`);
        continue;
      }
      for (const binding of module.tools) {
        // 模型视角下仅流程工具等于不存在：不进待授权段。
        if (isFlowOnlyTool(binding)) continue;
        if (this.presetBlockReason(pack, binding) !== undefined) continue;
        const ref = this.toolRefOf(pack, binding, module);
        requestable.push(toolLine(module, binding, false, this.nextModelLevel(binding, ref, sessionId)));
      }
    }

    // 不可评估的模块不挂载，但要在目录里说清原因，不静默消失。
    for (const item of unevaluable) {
      requestable.push(`- ${item.id}：未挂载（引用了本次无法评估的触发词：${item.tokens.join('、')}）`);
    }

    // 依赖未挂载：与面板 / exec 同一句「暂时无法加载 + 解决办法」。
    for (const skipped of plan.skipped) {
      if (skipped.reason !== 'requires_unmet') continue;
      requestable.push(`- ${requiresUnmetHint(skipped.id, skipped.missing ?? [])}`);
    }

    const header = `可用能力（包 ${pack.playbook.id}@${pack.playbook.version}，会话 ${sessionId}）：`;
    const lines: string[] = [header];
    // 同 id 用户包被内置包挡住时说明原因与替换入口，不让用户以为导入失败。
    if (pack.shadowed !== undefined) {
      lines.push(`（${pack.shadowed.reason}；被挡住的是 ${pack.shadowed.dir}）`);
    }
    lines.push(...(available.length === 0 ? ['（没有可用能力）'] : available));
    if (requestable.length > 0) {
      lines.push('待授权（调用会登记待确认请求，在面板处理）：', ...requestable);
    }
    return lines.join('\n');
  }

  /** 显式指定的包必须与当前挂载一致。 */
  private execPack(
    packId: string | undefined,
  ): { ok: true; pack: LoadedPack } | { ok: false; reason: string } {
    if (packId !== undefined && packId !== '') {
      const pack = this.mounts.byId(packId);
      if (pack !== undefined) return { ok: true, pack };
      const available = this.mounts.ids();
      return {
        ok: false,
        reason: `包未挂载：${packId}${available.length === 0 ? '' : `（已挂载：${available.join('、')}）`}`,
      };
    }
    if (this.mounts.mounted.length === 0) {
      return {
        ok: false,
        reason: `包未挂载：${this.packState.ok ? '尚未选包' : this.packState.reason}`,
      };
    }
    return { ok: true, pack: this.mounts.mounted[0] };
  }

  private async exec(rawArgs: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    // 入口顺序与 list 一致：写权 → 会话 → 包。只读时连包 id、版本与挂载原因都不回显。
    const entryBlock = this.writerBlocked('entry');
    if (entryBlock !== undefined) return execRejection(entryBlock);

    const session = sessionOf(ctx);
    if (!session.ok) return execRejection(session.reason);

    // 宿主不按 schema 校验参数：拼错的键（arg 而不是 args）会被静默忽略，这里先拒。
    const unknown = Object.keys(rawArgs).filter(
      (key) => !(EXEC_ARG_KEYS as readonly string[]).includes(key),
    );
    if (unknown.length > 0) {
      return execRejection(`未知参数：${unknown.join('、')}（可用：${EXEC_ARG_KEYS.join('、')}）`);
    }
    const operationId = rawArgs['operationId'];
    if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId)) {
      return execRejection('operationId 必须是 1–128 位字母、数字或 . _ : -');
    }
    const moduleId = rawArgs['moduleId'];
    if (typeof moduleId !== 'string' || moduleId === '') return execRejection('moduleId 必须是非空字符串');
    const toolId = rawArgs['toolId'];
    if (typeof toolId !== 'string' || toolId === '') return execRejection('toolId 必须是非空字符串');
    const toolProblem = toolIdProblem(toolId);
    if (toolProblem !== undefined) return execRejection(toolProblem);

    // 显式 packId 只用于核对当前包。
    const packIdArg = rawArgs['packId'];
    if (packIdArg !== undefined && typeof packIdArg !== 'string') {
      return execRejection('packId 必须是字符串');
    }
    const selection = this.execPack(packIdArg === undefined ? undefined : packIdArg.trim());
    if (!selection.ok) return execRejection(selection.reason);
    const pack = selection.pack;

    // 超限的包已降级：只拒绝它自己，别的包照常执行（逐包故障隔离）。
    const budget = this.mounts.budgetOf(pack.playbook.id);
    if (budget?.degraded !== undefined) {
      return execRejection(`包 ${pack.playbook.id} 已降级：${budget.degraded}；其它包不受影响`);
    }
    budget?.beginCall();
    const stepOver = budget?.noteStep();
    if (stepOver !== undefined) return execRejection(`${stepOver}；其它包不受影响`);

    const packVersion = rawArgs['packVersion'];
    if (typeof packVersion !== 'string') return execRejection('packVersion 必须是字符串');
    if (packVersion !== pack.playbook.version) {
      return execRejection(`包版本不匹配：调用方 ${packVersion}，包 ${pack.playbook.id} 当前是 ${pack.playbook.version}`);
    }
    const rawInner = rawArgs['args'];
    if (rawInner !== undefined && !isRecord(rawInner)) return execRejection('args 必须是对象');
    const innerArgs: Record<string, unknown> = rawInner === undefined ? {} : rawInner;

    // 一次调用只刷新一次台账、只规划一次，后面都用这份结果。
    this.ledger.refresh();
    // 停用闸：先于授权、先于回执重放。台账读不了同样按停用处理（fail-closed）。
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) {
      return execRejection(`授权台账不可读，按停用处理：${ledgerError}`);
    }
    const entryModule = pack.modules.find((item) => item.id === moduleId);
    if (entryModule !== undefined) {
      const disabled = this.moduleDisabledReason(pack, entryModule);
      if (disabled !== undefined) {
        // 不等待在途，也不查回执决定要不要「补做」：同一 operationId 只回人工核对。
        // 旧回执的选择：停用期间拒绝，但不永久作废（不删记录、不盖墓碑）。
        // 重新启用后同一 operationId 仍只返回已记录结果；任何时刻都不会因为
        // 「找不到回执」而重新执行副作用。
        return execRejection(
          `${disabled}。停用期间不执行，也不重放旧回执；已有结果请到面板「回执」人工核对，` +
            '同一 operationId 不会重发副作用。',
        );
      }
    }
    const turn = this.entryContext(ctx, pack.playbook.id);
    const { plan, unevaluable } = this.planFor(
      pack,
      turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      session.id,
    );
    // 当轮事实 → 作用域：位置只从发送者键推，session 是宿主会话键，主体只认唯一发言人。
    // turn 缺失（工具入口没有当轮上下文）时按最严：没有位置、发言人未知。
    const scopeFacts = toolScope(pack.playbook.id, session.id, turn);

    // 去重键含会话、不含展示用文案：同一内容在任何时候都得到同一个键，
    // 面板文案改动也不会让旧回执失配。
    const dedupeBody = stableJson([
      pack.playbook.id,
      pack.playbook.version,
      moduleId,
      toolId,
      session.id,
      innerArgs,
    ]);
    // 裸散列会被离线穷举确认原话：有主密钥就用域分离后的 HMAC 子密钥。
    const legacyDedupeKey = createHash('sha256').update(dedupeBody).digest('hex');
    const dedupeKey =
      this.receiptDedupeKey === undefined
        ? legacyDedupeKey
        : createHmac('sha256', this.receiptDedupeKey).update(dedupeBody).digest('hex');

    // 回执读不了就无法确认是否重复：拒绝执行，宁可这次不做，也不重复副作用。
    const receiptError = this.receipts.error();
    if (receiptError !== undefined) {
      return execRejection(`回执账本不可用，无法确认是否重复：${receiptError}`);
    }

    // 去重保护副作用，范围只约束旧内容的可见性。不要把两者拼成一个键，
    // 否则切换发言人或场景就会放行重复写。无法签出范围标签时只去重、不重放。
    const replayScope = this.receiptDedupeKey === undefined ? undefined :
      createHmac('sha256', this.receiptDedupeKey)
        .update('humanlike-remake/receipt-scope/v1\0')
        .update(stableJson({
          dedupeKey,
          scope: scopeFacts.scope,
          work: scopeFacts.work,
          scene: scopeFacts.scene,
          plane: scopeFacts.plane,
          speakers: [...scopeFacts.speakers].sort(),
          // 归一化会把多种不确定的场合都收窄到会话，不能据此推断两轮相同。
          senders: [...(turn?.senderKeys ?? [])].sort(),
          latest: turn?.latestSenderKey ?? null,
          unknown: turn?.triggers.has('speaker_unknown') ?? true,
        }))
        .digest('hex');
    const base: ReceiptBase = {
      sessionId: session.id,
      operationId,
      dedupeKey,
      ...(replayScope === undefined ? {} : { replayScope }),
      // 升级前落的回执存的是裸散列：只拿它比对，不写进新回执。
      ...(dedupeKey === legacyDedupeKey ? {} : { legacyDedupeKey }),
      tool: makeToolRef({ id: pack.playbook.id, version: pack.playbook.version }, toolId, moduleId),
    };

    // 上一次执行了、结果却没落账（回执也写不进去）：同一 operationId 只回人工核对。
    const unresolved = this.journal.unresolved(base);
    if (unresolved !== undefined) return unresolved;

    const availability = this.checkAvailability(pack, plan, unevaluable, moduleId, toolId);
    if (!availability.ok && availability.needsAuthorization !== true) return execRejection(availability.reason);

    const argsProblem = checkArgs(availability.binding, innerArgs);
    if (argsProblem !== undefined) return execRejection(`参数不合法：${argsProblem}`);

    // 已中止就不开始任何新的写：授权登记、令牌焚毁、回执与实现调用都不碰。
    if (isAborted(ctx.signal)) return execFailure(ABORTED_BEFORE_TEXT);

    // 只因未授权而不挂载：登记/复用待确认请求（A/B/C 同一入口），本次不执行。
    if (!availability.ok) {
      const decision = this.authorization.decide(
        this.targetOf(availability.pack, availability.module, availability.binding, session.id),
      );
      if (decision.state === 'authorized') {
        return execFailure(
          '授权已生效，但本次调用开始时的挂载计划未包含它；请用新的 operationId 重新调用。',
        );
      }
      if (decision.state === 'pending') return execFailure(this.pendingReceipt(decision.request));
      if (decision.state === 'denied') {
        return execRejection(
          `授权请求 ${decision.request.id} 已被拒绝（${availability.binding.id}，${decision.request.level} 级）：不要重复发起，等请求过期或用户在面板重新处理。`,
        );
      }
      return execRejection(decision.reason);
    }

    if (this.host === undefined) return execRejection('World 尚未启动（start 未完成）');
    const host = this.host;

    // 授权判定：有授权放行；没有就登记/复用待确认请求（A/B/C 同一入口）。
    // 只有面板 RPC 能确认；这里的参数、operationId 或 args 里的任何文字都不算同意。
    const decision = this.authorization.decide(
      this.targetOf(pack, availability.module, availability.binding, session.id),
    );
    if (decision.state === 'rejected') return execRejection(decision.reason);
    if (decision.state === 'pending') return execFailure(this.pendingReceipt(decision.request));
    if (decision.state === 'denied') {
      return execRejection(
        `授权请求 ${decision.request.id} 已被拒绝（${availability.binding.id}，${decision.request.level} 级）：不要重复发起，等请求过期或用户在面板重新处理。`,
      );
    }
    // 共享在途结果也是读旧内容，须先通过本次的挂载、参数、中止与授权检查。
    // 并发重复投递：同一操作只执行一次；每个调用仍与自己的 signal 赛跑。
    const joined = this.journal.join(base, ctx.signal);
    if (joined !== undefined) return joined;

    // 授权通过后才重放旧回执：撤销授权或卸载之后不得再返回旧结果。
    const replay = this.journal.replay(base);
    if (replay !== undefined) return replay;
    // 同一内容换了新 operationId：同范围成功直接复用，未完成/未知拒绝，不重发副作用；
    // 范围对不上时只读工具（A 级）放行重新执行，会写入的工具照旧拒绝。
    const readonlyCall = this.levelOf(availability.binding) === 'A';
    const duplicate = this.journal.duplicate(base, { readonly: readonlyCall });
    if (duplicate !== undefined) return duplicate;

    // 回放与在途共享不启动新代码。确实要运行时，数据许可不替代模型的逐次确认。
    // 只把 C 级令牌交给操作日志消费，SDK 和规则仍使用原来的数据权限级别。
    let token = decision.token;
    if (needsRunConfirmation(availability.binding, decision.level)) {
      const run = this.authorization.decide({
        tool: base.tool,
        sessionId: session.id,
        level: 'C',
        reason: `${moduleId}/${toolId}：本次由模型运行包代码。数据已获 ${decision.level} 级授权，执行仍需单独确认。`,
      });
      if (run.state === 'pending') return execFailure(this.pendingReceipt(run.request));
      if (run.state === 'denied') return execRejection(`本次运行包代码的请求 ${run.request.id} 已被拒绝。`);
      if (run.state === 'rejected') return execRejection(run.reason);
      if (run.token === undefined) return execRejection('缺少本次运行包代码的单次确认。');
      token = run.token;
    }

    const detail = availability.module.inject.includes('tool_receipt')
      ? modulePromptText(availability.module, pack.files, (item) => this.panelReadsOf(pack, item))
      : undefined;
    // 同包人物档案端口：只读、按 personId 归一化查询；没有已授权且未被预设拦下的
    // affinity 工具、或它本轮未挂载时为 undefined。
    const personProfile = this.personProfilePort(
      pack,
      new Set(plan.mounted.map((item) => item.id)),
      session.id,
    );

    const dataPlane = this.dataPlaneFor(scopeFacts, scopeFacts.scope.subject ?? 'system');
    const moduleState = new ModuleStateStore(
      this.stateRoot(),
      pack.playbook.id,
      availability.module.id,
      () => {
        if (ctx.signal?.aborted === true) return '调用已中止，不再写模块状态';
        return this.writerBlocked('implementation-write');
      },
    );
    // 规则与工具实现共用一次授权：序列在执行前已按工具的最宽级别判定，
    // 每步只核对「权限覆盖 + 级别」，不再登记新请求、不再焚毁令牌。
    const runtimeContext = {
      level: decision.level,
      turn,
      scope: scopeFacts.scope,
      scopeFacts,
      mounted: new Set(plan.mounted.map((item) => item.id)),
      state: moduleState,
      dataPlane,
      signal: ctx.signal,
    };
    let implementation: RegisteredImplementation;
    if (isToolBinding(availability.binding)) {
      // pack.run 真正执行的那次实现绑定当次授权级别与范围（checkAvailability 里的探测实例不执行）。
      const base =
        availability.binding.implementation === PACK_IMPLEMENTATION
          ? this.packCodeRuntime(pack, availability.module, availability.binding, {
              level: decision.level,
              facts: scopeFacts,
              dataPlane,
              sessionId: session.id,
              toolRef: this.toolRefOf(pack, availability.binding, availability.module),
              ...(token === undefined ? {} : { token }),
              ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
              ...(budget === undefined ? {} : { noteNetwork: () => budget.noteNetwork() }),
            }) ?? availability.implementation
          : availability.implementation;
      if (base === undefined) {
        return execRejection(`实现未登记：${availability.binding.implementation}`);
      }
      implementation = this.implementationWithRules(
        {
          pack,
          module: availability.module,
          binding: availability.binding,
          implementation: base,
        },
        runtimeContext,
      );
    } else {
      // 声明式工具：动作序列在壳侧解释，授权、参数、上限与结果汇总见 declarative-tools.ts。
      implementation = this.declarativeToolRuntime(
        { pack, module: availability.module, tool: availability.binding },
        runtimeContext,
      );
    }

    // 主动联系意图只有实现绑定能登记：声明式工具的动作词表里没有这类动作。
    const toolBinding = availability.binding;
    const proactivePort = isToolBinding(toolBinding)
      ? (declaration: ProactiveDeclaration): ProactiveEnqueue =>
          this.enqueueProactive(
            declaration,
            pack,
            availability.module,
            toolBinding,
            session.id,
            decision.level,
            conversationKeyOf(turn?.senderKeys ?? new Set<string>(), session.id),
          )
      : undefined;

    // 调用期预算：联网次数逐次记；耗时与堆增量在调用结束后结算（超限只降级本包）。
    const startedAt = Date.now();
    const heapBefore = process.memoryUsage().heapUsed;
    // 令牌的焚毁与写权复读在日志里：先落「执行中」，再复读，最后才 consume。
    try {
      return await this.journal.execute({
        base: { ...base, access: readonlyCall ? 'read' : 'write' },
        implementation,
        args: innerArgs,
        store: host.store,
        turn,
        signal: ctx.signal,
        // 数据面：作用域判定、墓碑抑制、删除级联与导出审计。
        dataPlane,
        // 模块状态：只给本包本模块的命名空间，写入受写权与中止信号约束。
        state: moduleState,
        now: this.clock.wallNow(),
        timezone: this.opts.timezone,
        // 联网出口按包计数：超过本包上限就拒绝，不把额度花在别的包上。
        ...(this.opts.resolveHost === undefined ? {} : { resolveHost: this.opts.resolveHost }),
        fetch: (url, init) => {
          const over = budget?.noteNetwork();
          if (over !== undefined) throw new Error(over);
          return this.fetchPort(url, init);
        },
        // 内容服务：实现只能经 FFA 配对客户端请求配置的服务基址，拿不到令牌本身。
        serviceFetch: (path, request) => this.pairing.fetchService(path, request, ctx.signal),
        // 附件句柄解析：实现只能读已有附件，不能保存新附件。
        blob: (handle) => host.blob(handle),
        ...(personProfile === undefined ? {} : { personProfile }),
        // 本包面板值（scene、optOut、retentionDays、promptBudget）只读端口：
        // 只给本模块 reads 声明过的键，按类型/范围/默认值解析，不是整份原始面板。
        panel: this.modulePanelPort(pack, availability.module),
        ...(detail === undefined ? {} : { detail }),
        // 主动联系意图的登记入口：实现只能登记，发送由调度器另行决定。
        ...(proactivePort === undefined ? {} : { enqueueProactive: proactivePort }),
        ...(token === undefined
          ? {}
          : {
              consumeToken: () => {
                this.authorization.consume(token);
              },
            }),
      });
    } finally {
      // 结算只看本次调用：一个包超限被降级，别的包的预算各自独立。
      budget?.endCall(Date.now() - startedAt, Math.max(0, process.memoryUsage().heapUsed - heapBefore));
    }
  }

  /**
   * 工具实现外再包一层声明式规则（#53）：工具成功后求值并执行本模块的规则，
   * 结果拼进同一份回执。
   *
   * - 规则与工具共用一次授权（context.level），不登记新的待确认请求、不焚毁第二枚令牌；
   * - 每步只核对权限覆盖与级别（见 declarative-actions.ts 的 stepPermissionVerdict），
   *   覆盖来自 binding.permissions，级别来自 levelOfPermission 同一张表，不提升权限；
   * - 规则写失败 / 中止 / 触及上限时抛 PartialExecutionError：操作日志按结果未知收尾，
   *   不允许换 operationId 重试（实现与规则都可能已产生副作用）。
   */
  private implementationWithRules(
    availability: {
      readonly pack: LoadedPack;
      readonly module: ModuleManifest;
      readonly binding: ToolBinding;
      readonly implementation: RegisteredImplementation;
    },
    context: {
      readonly level: AuthLevel;
      readonly turn: TurnContext | undefined;
      readonly scope: ScopeDescriptor;
      readonly scopeFacts: ScopeFacts;
      readonly mounted: ReadonlySet<string>;
      readonly state: ModuleStateStore;
      readonly dataPlane: DataPlanePort;
      readonly signal: AbortSignal | undefined;
    },
  ): RegisteredImplementation {
    const rules = availability.module.rules ?? [];
    const machine = availability.module.machine;
    if (rules.length === 0 && machine === undefined) return availability.implementation;
    const base = availability.implementation;
    const retention = this.panelDocumentOf(availability.pack).defaults.get('retentionDays');
    return {
      ...base,
      run: async (args, ctx) => {
        const outcome = await base.run(args, ctx);
        if (outcome.failed === true) return outcome;
        const blocked = (): string | undefined => {
          if (context.signal?.aborted === true) return '调用已中止，不再写模块状态';
          const disabled = this.moduleDisabledReason(availability.pack, availability.module);
          if (disabled !== undefined) return disabled;
          return this.writerBlocked('implementation-write');
        };
        const result = executeRules({
          packId: availability.pack.playbook.id,
          moduleId: availability.module.id,
          declarations: availability.module.state ?? [],
          rules,
          ...(availability.module.ruleLimits === undefined
            ? {}
            : { limits: availability.module.ruleLimits }),
          ...(availability.module.events === undefined
            ? {}
            : { events: availability.module.events }),
          eventLimits: effectiveEventLimits([availability.module]),
          state: context.state,
          request: context.scope,
          dataPlane: context.dataPlane,
          integrity: this.integrity,
          now: this.clock.wallNow().getTime(),
          ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
          stateObserver: (notice) => this.timeRules.observeStateWrite(notice),
          permissions: availability.binding.permissions,
          authorizedLevel: context.level,
          facts: context.turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
          evaluable: context.turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
          collections: this.collectionPortFor(
            availability.pack,
            availability.module,
            this.engineWriteGuard(context.signal),
            context.scope,
            context.dataPlane,
          ),
          ...(context.signal === undefined ? {} : { signal: context.signal }),
          blocked,
        });
        // 规则跑完（或本来没有规则）才推进状态机：规则失败/中止时不叠加新的副作用。
        const machineResult =
          machine === undefined || (result.kind !== 'clean' && result.kind !== 'skipped')
            ? undefined
            : this.advanceMachine(availability.pack, availability.module, {
                level: context.level,
                turn: context.turn,
                scope: context.scope,
                state: context.state,
                dataPlane: context.dataPlane,
                signal: context.signal,
                permissions: availability.binding.permissions,
                blocked,
              });
        const emissions = [...result.emissions, ...(machineResult?.emissions ?? [])];
        const text = [result.text, machineResult?.text ?? ''].filter((part) => part !== '').join('\n\n');
        if (text === '' && emissions.length === 0) return outcome;
        const incomplete =
          machineResult !== undefined &&
          (machineResult.kind === 'stopped' || machineResult.kind === 'failed')
            ? machineResult.kind
            : result.kind;
        if (incomplete === 'stopped' || incomplete === 'failed') {
          throw new PartialExecutionError(
            `${outcome.text}\n\n${text}\n（工具本身已执行；规则或状态机未完成，按结果未知收尾，不重试。）`,
          );
        }
        const dispatched = this.dispatchModuleEvents(
          availability.pack,
          availability.module.id,
          availability.binding.permissions,
          context,
          emissions,
        );
        const dispatchedText = [text, dispatched?.text ?? ''].filter((part) => part !== '').join('\n\n');
        if (dispatched?.incomplete === true && dispatched.acted) {
          throw new PartialExecutionError(
            `${outcome.text}\n\n${dispatchedText}\n（事件处理器已有动作执行但链未完成，按结果未知收尾，不重试。）`,
          );
        }
        return dispatchedText === '' ? outcome : { text: `${outcome.text}\n\n${dispatchedText}` };
      },
    };
  }

  /**
   * 推进模块状态机（#58）：授权、持久化与墓碑判据都在 executeMachine / #52 存档里。
   * 迁移动作与规则同一条执行路径（executeRules），本方法只组装环境。
   */
  private advanceMachine(
    pack: LoadedPack,
    module: ModuleManifest,
    context: {
      readonly level: AuthLevel;
      readonly turn: TurnContext | undefined;
      readonly scope: ScopeDescriptor;
      readonly state: ModuleStateStore;
      readonly dataPlane: DataPlanePort;
      readonly signal: AbortSignal | undefined;
      readonly permissions: readonly string[];
      readonly blocked: () => string | undefined;
    },
  ): MachineExecutionResult | undefined {
    if (module.machine === undefined) return undefined;
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    return executeMachine({
      packId: pack.playbook.id,
      moduleId: module.id,
      machine: module.machine,
      declarations: module.state ?? [],
      ...(module.machineLimits === undefined ? {} : { limits: module.machineLimits }),
      ...(module.events === undefined ? {} : { events: module.events }),
      eventLimits: effectiveEventLimits([module]),
      state: context.state,
      request: context.scope,
      dataPlane: context.dataPlane,
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      permissions: context.permissions,
      authorizedLevel: context.level,
      facts: context.turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      evaluable: context.turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      collections: this.collectionPortFor(pack, module, this.engineWriteGuard(context.signal), context.scope, context.dataPlane),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      stateObserver: (notice) => this.timeRules.observeStateWrite(notice),
      blocked: context.blocked,
    });
  }

  /**
   * 声明式工具的运行时（#54）：把声明、有效上限与本次授权交给 declarative-tools.ts。
   *
   * - 与实现绑定同一入口授权（context.level 来自工具声明的权限并集）；
   * - 动作写入仍走本模块的状态命名空间与数据面，不开第二条写路径；
   * - 上限是模块 toolLimits 与硬常量的合并值（包只能降低）。
   */
  private declarativeToolRuntime(
    availability: {
      readonly pack: LoadedPack;
      readonly module: ModuleManifest;
      readonly tool: DeclarativeTool;
    },
    context: {
      readonly level: AuthLevel;
      readonly turn: TurnContext | undefined;
      readonly scope: ScopeDescriptor;
      readonly scopeFacts: ScopeFacts;
      readonly mounted: ReadonlySet<string>;
      readonly state: ModuleStateStore;
      readonly dataPlane: DataPlanePort;
      readonly signal: AbortSignal | undefined;
    },
  ): RegisteredImplementation {
    const retention = this.panelDocumentOf(availability.pack).defaults.get('retentionDays');
    return declarativeToolImplementation({
      packId: availability.pack.playbook.id,
      moduleId: availability.module.id,
      tool: availability.tool,
      declarations: availability.module.state ?? [],
      limits: toolLimitsOf(availability.module.toolLimits),
      ...(availability.module.events === undefined
        ? {}
        : { events: availability.module.events }),
      eventLimits: effectiveEventLimits([availability.module]),
      dispatchEvents: (emissions) =>
        this.dispatchModuleEvents(
          availability.pack,
          availability.module.id,
          availability.tool.permissions,
          context,
          emissions,
        ),
      state: context.state,
      request: context.scope,
      dataPlane: context.dataPlane,
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      collections: this.collectionPortFor(
        availability.pack,
        availability.module,
        this.engineWriteGuard(context.signal),
        context.scope,
        context.dataPlane,
      ),
      ...(availability.module.machine === undefined
        ? {}
        : { machine: availability.module.machine }),
      ...(availability.module.machineLimits === undefined
        ? {}
        : { machineLimits: availability.module.machineLimits }),
      authorizedLevel: context.level,
      facts: context.turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      evaluable: context.turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      stateObserver: (notice) => this.timeRules.observeStateWrite(notice),
      blocked: () => {
        if (context.signal?.aborted === true) return '调用已中止，不再写模块状态';
        const disabled = this.moduleDisabledReason(availability.pack, availability.module);
        if (disabled !== undefined) return disabled;
        return this.writerBlocked('implementation-write');
      },
    });
  }

  /**
   * 派发一批已由 #53 执行器核对、解析的事件（#57）。
   *
   * - 总线是 World 实例级；本次派发只在这次工具调用里，队列不落盘、重启即丢；
   * - 接收方范围在本方法里恒为当轮范围（没有别的入口能放宽）；
   * - 处理器动作仍走 #53：有效权限 = 本次调用权限 ∩ 处理器模块权限，级别不提升，
   *   不登记新请求，包级状态只读；
   * - 失败语义由调用方按 ModuleEventDispatch.incomplete 决定（有副作用未完成 = 结果未知）。
   */
  private dispatchModuleEvents(
    pack: LoadedPack,
    moduleId: string,
    permissions: readonly string[],
    context: {
      readonly level: AuthLevel;
      readonly turn: TurnContext | undefined;
      readonly scopeFacts: ScopeFacts;
      readonly mounted: ReadonlySet<string>;
      readonly signal: AbortSignal | undefined;
    },
    emissions: readonly EventEmission[],
  ): ModuleEventDispatch | undefined {
    if (emissions.length === 0) return undefined;
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    const facts = context.scopeFacts;
    const eventDataPlane = this.dataPlaneFor(facts, facts.scope.subject ?? 'system');
    return this.eventBus.dispatch(moduleId, emissions, {
      pack,
      request: facts.scope,
      speakers: facts.speakers,
      work: facts.work,
      scene: facts.scene,
      level: context.level,
      permissions,
      stateRoot: this.stateRoot(),
      dataPlane: eventDataPlane,
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      stateObserver: (notice) => this.timeRules.observeStateWrite(notice),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      facts: context.turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
      evaluable: context.turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      mounted: context.mounted,
      collectionsFor: (targetModuleId, moduleState) => {
        const target = pack.modules.find((item) => item.id === targetModuleId);
        return target === undefined
          ? undefined
          : this.collectionPortFor(pack, target, this.engineWriteGuard(context.signal), facts.scope, eventDataPlane);
      },
      moduleDisabled: (id) => {
        const module = pack.modules.find((item) => item.id === id);
        return module === undefined ? `模块不存在：${id}` : this.moduleDisabledReason(pack, module);
      },
      writerBlocked: () => this.writerBlocked('implementation-write'),
    });
  }

  /**
   * 登记意图（不发送）：来源与授权身份在这里补齐，实现与包都拼不出别的来源。
   * 授权身份记下级别、会话与启用期，发送前据此复核。
   */
  private enqueueProactive(
    declaration: ProactiveDeclaration,
    pack: LoadedPack,
    module: ModuleManifest,
    binding: ToolBinding,
    sessionId: string,
    level: AuthLevel,
    conversationKey: string,
  ): ProactiveEnqueue {
    const enablementId = this.enablement.id();
    if (enablementId === undefined) {
      return { ok: false, text: '未登记：当前没有启用期，无法绑定授权身份' };
    }
    return this.proactive.enqueue(
      declaration,
      {
        pack: { id: pack.playbook.id, version: pack.playbook.version },
        moduleId: module.id,
        toolId: binding.id,
        sessionId,
        conversationKey,
      },
      { level, sessionId, enablementId },
    );
  }

  /* ── 行为调试器（#56）：只读 ──────────────────────────────────── */

  /**
   * humanlike_debug：只读解释一次判定。
   *
   * 取数全走只读入口：planTurn 与 factsFor（纯计算）、DeclarativeStateStore.derive/read、
   * TimeRulesEngine.snapshot（只读 occurrence 存档）、授权台账的查询方法。
   * 不调用 TimeRulesEngine.tick、executeRules、事件 dispatch，也不调用授权的
   * grant / confirm / register；每个入口之前查 ctx.signal。
   */
  private debug(rawArgs: Record<string, unknown>, ctx: ToolCallContext): string {
    const session = sessionOf(ctx);
    if (!session.ok) return `无法调试：${session.reason}`;
    const sessionId = session.id;
    const packOf = (id: string): LoadedPack | undefined =>
      this.mounts.mounted.find((pack) => pack.playbook.id === id);
    const turnOf = (id: string): TurnContext | undefined => {
      const pack = packOf(id);
      return pack === undefined ? undefined : this.entryContext(ctx, pack.playbook.id);
    };
    const ports: DebugPorts = {
      now: () => this.clock.wallNow().getTime(),
      timezone: () => this.opts.timezone,
      packs: () =>
        this.mounts.mounted.map((pack) => ({
          id: pack.playbook.id,
          version: pack.playbook.version,
          modules: pack.modules,
          ...(pack.origin === undefined ? {} : { origin: pack.origin }),
        })),
      failures: () => this.mounts.failureLines(),
      session: () => sessionId,
      facts: (view) => {
        const turn = turnOf(view.id);
        return this.factsFor(
          packOf(view.id),
          sessionId,
          turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
        );
      },
      evaluable: (view) => turnOf(view.id)?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
      unevaluable: (view) => {
        const pack = packOf(view.id);
        if (pack === undefined) return [];
        const turn = turnOf(view.id);
        return this.planFor(
          pack,
          turn?.evaluable ?? CONTEXT_FREE_TRIGGER_TOKENS,
          turn?.triggers ?? CONTEXT_FREE_TRIGGERS,
          sessionId,
        ).unevaluable;
      },
      states: (view, moduleId, request) => {
        const turn = turnOf(view.id);
        const facts = conversationScopeFacts({
          pack: view.id,
          sessionId,
          senderKeys: turn?.senderKeys ?? new Set<string>(),
          speakerIds: turn?.speakerIds ?? new Set<string>(),
          triggers: turn?.triggers ?? new Set<string>(),
        });
        return this.debugStates(view.id, moduleId, request, facts);
      },
      scope: (view) => {
        const turn = turnOf(view.id);
        const facts = conversationScopeFacts({
          pack: view.id,
          sessionId,
          senderKeys: turn?.senderKeys ?? new Set<string>(),
          speakerIds: turn?.speakerIds ?? new Set<string>(),
          triggers: turn?.triggers ?? new Set<string>(),
        });
        return {
          request: facts.scope,
          facts: {
            action: 'read',
            now: this.clock.wallNow().getTime(),
            speakers: facts.speakers,
            work: facts.work,
            scene: facts.scene,
            plane: facts.plane,
          },
        };
      },
      occurrences: (moduleId) => this.timeRules.snapshot(moduleId),
      grants: (view, moduleId) => this.debugGrants(view.id, moduleId, sessionId),
      levelRanks: Object.fromEntries(
        Object.entries(LEVEL_POLICY).map(([level, policy]) => [level, policy.rank]),
      ),
      enablement: () => this.enablement.id() !== undefined,
      history: () => this.debugHistory,
      record: (entry) => {
        this.debugHistory.push(entry);
        while (this.debugHistory.length > DEBUG_HISTORY_MAX) this.debugHistory.shift();
      },
      maxChars: () => this.debugMaxChars(),
    };
    return runDebug(rawArgs, ctx.signal, ports);
  }

  /** 调试上限：硬常量与已挂载模块 toolLimits 的最小值（包只能降低）。 */
  private debugMaxChars(): number {
    const declared = this.mounts.mounted.flatMap((pack) =>
      pack.modules.map((module) => toolLimitsOf(module.toolLimits).maxDebugChars),
    );
    return Math.min(TOOL_HARD_LIMITS.maxDebugChars, ...declared);
  }

  /**
   * 某模块的状态声明在当前请求范围下的只读结果。
   * 只读 derive/read：不写、不枚举其它作用域的条目；坏档整份拒绝并只报原因。
   */
  private debugStates(
    packId: string,
    moduleId: string,
    request: ScopeDescriptor,
    facts: ScopeFacts,
  ): DebugStateReadResult {
    const pack = this.mounts.byModule(moduleId) ?? this.mounts.mounted.find((item) => item.playbook.id === packId);
    if (pack === undefined) return { states: [], error: `模块 ${moduleId} 不属于任何已挂载包` };
    const module = pack.modules.find((item) => item.id === moduleId);
    if (module === undefined) return { states: [], error: `模块 ${moduleId} 不在包 ${pack.playbook.id}` };
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    const store = new DeclarativeStateStore({
      packId: pack.playbook.id,
      moduleId: module.id,
      declarations: module.state ?? [],
      // 调试从不写：这个守卫只在实现越界时兜底，正常路径一次都不会问它。
      state: new ModuleStateStore(this.stateRoot(), pack.playbook.id, module.id, () =>
        this.writerBlocked('panel'),
      ),
      request,
      // 与 explainScope 同一套规则：按当轮会话事实判，不用管理面放宽读权。
      dataPlane: this.dataPlaneFor({ ...facts, scope: request }, request.subject ?? 'debug'),
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      sources: ['debugger'],
    });
    const states: DebugStateRead[] = [];
    try {
      for (const declaration of module.state ?? []) {
        const derived = store.derive(declaration);
        const read = store.read(declaration);
        states.push({
          declaration,
          scope: derived.scope,
          packLevel: derived.packLevel,
          missing: derived.missing,
          visible: read.visible,
          ...(read.reason === undefined ? {} : { reason: read.reason }),
          ...(read.visible ? { value: read.value } : {}),
        });
      }
    } catch (error) {
      return { states, error: messageOf(error) };
    }
    return { states };
  }

  /**
   * 工具的授权事实（只读）：常驻授权、可用令牌与待确认状态。
   * 只查台账与队列，不登记新请求、不焚毁令牌。
   */
  private debugGrants(
    packId: string,
    moduleId: string | undefined,
    sessionId: string,
  ): DebugToolGrant[] {
    const pack =
      moduleId === undefined
        ? this.mounts.mounted.find((item) => item.playbook.id === packId)
        : (this.mounts.byModule(moduleId) ?? this.mounts.mounted.find((item) => item.playbook.id === packId));
    if (pack === undefined) return [];
    const modules =
      moduleId === undefined ? pack.modules : pack.modules.filter((item) => item.id === moduleId);
    const pendingAll = this.pending.all();
    const now = this.clock.wallNow();
    const grants: DebugToolGrant[] = [];
    for (const module of modules) {
      for (const tool of module.tools) {
        const ref = this.toolRefOf(pack, tool, module);
        const level = this.nextModelLevel(tool, ref, sessionId);
        // 待确认请求只按本次判定会用的范围匹配：不把别人会话里的请求显示成本会话的。
        const enablement = this.enablement.id();
        const scope =
          LEVEL_POLICY[level].scopeKind === 'session'
            ? sessionScope(sessionId)
            : enablement === undefined
              ? undefined
              : enablementScope(enablement);
        const request = pendingAll.find(
          (item) =>
            scope !== undefined &&
            item.tool.pack.id === pack.playbook.id &&
            item.tool.pack.version === pack.playbook.version &&
            item.tool.toolId === tool.id &&
            item.level === level &&
            sameScope(item.scope, scope) &&
            (item.status === 'pending' || item.status === 'denied') &&
            !this.pending.isExpired(item, now),
        );
        const permission =
          tool.permissions.find((item) => levelOfPermission(item) === level) ??
          tool.permissions[0] ??
          '(没有声明权限)';
        grants.push({
          moduleId: module.id,
          toolId: tool.id,
          level,
          permission,
          permissions: tool.permissions,
          standing: this.authorization.hasStandingGrant(ref, level, sessionId, now),
          usable: this.authorization.hasUsableGrant(ref, level, sessionId, now),
          ...(request === undefined
            ? {}
            : { pending: request.status === 'denied' ? 'denied' : 'pending' }),
        });
      }
    }
    return grants;
  }

  /* ── WebUI ────────────────────────────────────────────────────── */

  webUi(language?: Language): WorldWebUiDecl {
    // 文案只有中文一份；保留参数以符合 World 接口。
    void language;
    // 面板每次请求都复读启用位：持有者与只读原因要显示当下的状态。
    const gate = this.writerGate('panel');
    const shadow = this.shadowLamp();
    const risks = readDeploymentRisks(this.opts.botDir);
    const guard = this.guard.snapshot();
    return {
      label: TEXT.label,
      lamps: [
        this.packLamp(),
        this.prefixLamp(),
        writerLamp(gate),
        this.proactiveLamp(),
        this.baselineLamp(),
        {
          label: '部署风险',
          state: risks.error !== undefined || risks.risks.length > 0 ? 'error' : 'online',
          hint:
            risks.error ??
            (risks.risks.length === 0
              ? '未启用 workspace / world-operator / peer-stream'
              : risks.risks.map((item) => `${item.id} 已启用：${item.disable}`).join('；')),
        },
        ...(shadow === undefined ? [] : [shadow]),
      ],
      badges: [
        {
          label: '包',
          value: this.packState.ok
            ? `${this.packState.pack.playbook.id}@${this.packState.pack.playbook.version}`
            : '未挂载',
          tone: this.packState.ok ? 'on' : 'off',
        },
        { label: '授权', value: this.ledger.list().length, tone: 'plain' },
        this.proactiveBadge(),
        writerBadge(gate),
        // [WL-GUARD] canary：被尝试控制的累计次数；大于 0 时用告警色。
        { label: '防护', value: guard.count, tone: guard.count > 0 ? 'off' : 'plain' },
        { label: '部署风险', value: risks.risks.length, tone: risks.risks.length > 0 ? 'off' : 'plain' },
      ],
      // 面板与浏览器端产物（webui/client.js）成对声明：没有客户端时平台会警告。
      // 装订台：只声明一个面板。五个抽屉由台面自己的把手条切换，
      // 宿主再声明五个就会多出一排页签，两排导航还会各自高亮。
      // 原 13 个面板的 RPC 与 mount 都保留，由抽屉的 call 转发进去。
      panels: [
        {
          id: DESK_PANEL_ID,
          title: '装订台',
          description: DESK_HANDLE_SPECS.map(
            (handle) => `${handle.title}：${handle.question}${handle.plain}${DESK_DRAWER_CONTENT[handle.id]}`,
          ).join(' '),
        },
      ],
      invoke: async (panel, method, args) => this.invoke(panel, method, args),
      config: [HUMANLIKE_REMAKE_CONFIG_GROUP],
      promptDocs: [
        {
          key: ENV_PROMPT_KEY,
          title: TEXT.envTitle,
          description: TEXT.envDesc,
          path: join(this.opts.packageDir, 'src', 'prompts', 'env.md'),
          role: 'envPrompt',
          vars: [
            {
              name: STATIC_PREFIX_VAR,
              description: '声明 static_prefix 的模块正文；同一启用期内逐字节稳定。',
              multiline: true,
            },
          ],
        },
      ],
    };
  }

  /**
   * 面板 RPC 分派：回执查询只读，人工核对与导出另过写权闸。授权交给 AuthorizationService
   * （含 grants、confirm、grant 等）。B/C 级确认的唯一入口也在那边：
   * 没有从模型文本到这里的路径。
   */
  private async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    // 面板入口先重读台账：模块开关、confirm 的停用判定都看当前文件，不看上次快照。
    // refresh 只读不写；台账坏了也不在这里抛错（回执查询仍要可用）。
    this.ledger.refresh();
    // 装订台抽屉：只读文案与快照，加一个转发。转发原样交回本方法，
    // 所以 ledger.refresh 与下面每一道闸都照跑，没有旁路。
    if (isDeskPanel(panel)) return this.invokeDesk(method, args);
    // 受审代码审计（#124）：只读查看壳生成的 pack.run 调用审计（结果码、耗时、标识、回执引用）。
    if (panel === RECEIPTS_PANEL && method === 'packAudit') return this.packAuditRpc(args);
    if (panel === RECEIPTS_PANEL) return invokeReceipts(this.receipts, method, args, this.receiptPanel);
    if (panel === PROACTIVE_PANEL) {
      return invokeProactive(
        this.proactive,
        {
          assertWritable: () => {
            const blocked = this.writerBlocked('panel');
            if (blocked !== undefined) throw new Error(`主动联系操作被拒：${blocked}`);
          },
        },
        method,
        args,
      );
    }
    if (panel === MEMORY_PANEL_ID) return this.invokeMemoryPanel(method, args);
    if (panel === SOCIAL_PANEL) return this.invokeSocialPanel(method, args);
    if (panel === EMOTION_PANEL) return this.invokeEmotionPanel(method, args);
    if (panel === CORPUS_PANEL) return this.invokeCorpusPanel(method, args);
    if (panel === HUMANIZER_PANEL) return this.invokeHumanizerPanelRpc(method, args);
    if (panel === STATE_PANEL) return this.invokeStatePanelRpc(method, args);
    if (panel === COLLECTIONS_PANEL) return this.invokeCollectionsPanelRpc(method, args);
    // 包管理（#67）：列表/选包/导入/替换/卸载。写方法在面板内部逐写点复读写权；
    // 网址导入的 B 级授权与私人原话核对复用壳的授权服务与当轮上下文。
    if (panel === PACKS_PANEL) return this.packsPanel.invoke(method, args);
    // FFA 配对：联网每次显式同意；凭据只在确认后写宿主密钥，回执不含令牌。
    // confirm / release 写宿主密钥，因此和其它面板写操作过同一道写权闸。
    if (panel === FFA_PAIRING_PANEL) {
      return invokeFfaPairing(this.pairing, method, args, {
        assertWritable: () => {
          const blocked = this.writerBlocked('panel');
          if (blocked !== undefined) throw new Error(`FFA 配对操作被拒：${blocked}`);
        },
      });
    }
    // 包 UI：只回传包文件的文本与只读动作结果。停用判据与挂载计划同一份
    // （moduleDisabledReason），包 id+版本也在这里复核：旧帧的动作一律拒绝。
    // 声明式界面（#55）的数据与动作同样走这条分支：读状态用包级管理范围，
    // 动作用 runPackUiRuleAction（授权、写权、停用与 decideScope 都在那里判定）。
    if (panel === PACK_UI_PANEL) {
      const pack = this.packState.ok ? this.packState.pack : undefined;
      const hash = pack?.modules.some((module) => module.uiScript !== undefined)
        ? this.packContentHash(pack)
        : undefined;
      const isolation = pack && hash !== undefined ? this.isolationStore().lookup(pack.playbook.id, hash) : undefined;
      return invokePackUi(
        {
          pack: () => pack,
          approvedPackHash: isolation?.needsPrompt === false && isolation.level !== 'block' ? hash : undefined,
          moduleBlocked: (module) =>
            pack === undefined ? '当前没有挂载包' : this.moduleDisabledReason(pack, module),
          panelValue: (module, key) =>
            pack === undefined ? undefined : this.modulePanelPort(pack, module)(key),
          stateValue: (module, declaration): PackUiStateValue =>
            pack === undefined
              ? {
                  value: declaration.default,
                  usedDefault: true,
                  visible: false,
                  reason: '当前没有挂载包',
                }
              : this.packUiStateValue(pack, module, declaration),
          runRuleAction: (module, ruleId): PackUiRuleOutcome =>
            pack === undefined
              ? { status: 'unavailable', reason: '当前没有挂载包' }
              : this.runPackUiRuleAction(pack, module, ruleId),
        },
        method,
        args,
      );
    }
    // 旧配置与旧档的一次性导入（#15）：预览只读；导入与回滚是写操作，
    // 由导入服务在每个写点前复读写权，失去写权时停止并保留现场。
    const legacyMethod = LEGACY_IMPORT_METHOD_NAMES.find((name) => name === method);
    if (panel === AUTHORIZATION_PANEL && legacyMethod !== undefined) {
      const entry = LEGACY_IMPORT_METHODS[legacyMethod];
      const result = entry.run(this.legacy, args);
      if (entry.refreshAfter) this.refresh();
      return result;
    }
    // 凭据字段（#124）：面板填写/清除凭据，只回配置状态，值永不回显。
    if (panel === AUTHORIZATION_PANEL && (method === 'setCredential' || method === 'clearCredential')) {
      if (method === 'setCredential') return this.setCredentialRpc(args);
      return this.clearCredentialRpc(args);
    }
    // 预设与面板偏好由壳自己处理（读写设置文件的 panel 段），不经过授权服务。
    if (panel === AUTHORIZATION_PANEL && PRESET_PANEL_METHODS.has(method)) {
      if (method === 'panel') return this.panelSnapshot();
      if (method === 'moduleViews') return this.moduleViewsRpc();
      if (method === 'settingsViews') return this.settingsViewsRpc();
      if (method === 'previewModuleChange') return this.previewModuleChangeRpc(args);
      if (method === 'previewPreset') return this.previewPresetRpc(args);
      if (method === 'applyPreset') return this.applyPresetRpc(args);
      if (method === 'undoPreset') return this.undoPresetRpc();
      if (method === 'setPanelValue') return this.setPanelValueRpc(args);
      if (method === 'resetPanelValue') return this.resetPanelValueRpc(args);
      if (method === 'baseline') {
        return { snapshot: this.baseline.snapshot(), blocked: this.baseline.blockReason() ?? null };
      }
      if (method === 'acceptBaseline') return this.acceptBaselineRpc();
      if (method === 'isolation') return this.isolationSnapshotRpc();
      if (method === 'setIsolation') return this.setIsolationRpc(args);
      if (method === 'capabilities') return this.capabilitySnapshotRpc();
      if (method === 'setCapabilities') return this.setCapabilitiesRpc(args);
      if (method === 'residentTimers') return this.residentTimersRpc();
      if (method === 'clearResidentTimer') return this.clearResidentTimerRpc(args);
      if (method === 'flowConsent') return this.flowConsentSnapshotRpc();
      if (method === 'setFlowConsent') return this.setFlowConsentRpc(args);
      throw new Error(`未知的面板方法：${method}`);
    }
    return this.authorization.invoke(
      {
        pack: () => this.mountedPack(),
        // 授权面板按整个挂载集合核对：扩展包的待确认请求也能看见、能确认。
        packs: () => this.mountedIdentities(),
        tools: () => this.panelTools(),
        moduleKeys: () => this.panelModuleKeys(),
        moduleEnabled: (key) => {
          const moduleId = moduleIdOf(key);
          const pack = moduleId === undefined ? undefined : this.mounts.byModule(moduleId);
          return pack === undefined ? false : this.moduleEnabled(pack, key);
        },
        moduleOwner: (key) => {
          const moduleId = moduleIdOf(key);
          const pack = moduleId === undefined ? undefined : this.mounts.byModule(moduleId);
          return pack === undefined
            ? undefined
            : { id: pack.playbook.id, version: pack.playbook.version };
        },
        moduleBlocked: (moduleId) => {
          const pack = this.mounts.byModule(moduleId);
          if (pack === undefined) return `模块 ${moduleId} 不在已挂载的包里`;
          const module = pack.modules.find((item) => item.id === moduleId);
          if (module === undefined) return `模块 ${moduleId} 不在当前包`;
          return this.moduleDisabledReason(pack, module);
        },
        assertWritable: () => {
          const blocked = this.writerBlocked('panel');
          if (blocked !== undefined) throw new Error(`授权操作被拒：${blocked}`);
        },
        moduleChange: (args) => this.setModuleChangeRpc(args),
      },
      panel,
      method,
      args,
    );
  }

  /**
   * 抽屉面板自己的三个方法。call 只做参数校验后原样交回 invoke，
   * 不缓存、不改写结果，也不绕过任何闸。
   */
  private async invokeDesk(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'copy') return deskCopyForBrowser();
    if (method === 'snapshot') {
      const facts = this.deskFacts();
      const errors: string[] = [];
      const queues = this.deskQueues(facts, errors);
      const snapshot = deskSnapshot(
        errors.length ? { ...facts, error: [facts.error, ...errors].filter(Boolean).join('；') } : facts,
        queues,
      );
      // B、C 共用一张纸卡，但 B 授权在启用期内可复用，C 才是一次性。
      const requests = new Map(queues.authorization.map((request) => [request.id, request]));
      const waiting = snapshot.waiting.map((item) => {
        if (item.panel !== AUTHORIZATION_PANEL) return item;
        const request = requests.get(String(item.confirmArgs[0]));
        if (!request) return item;
        const policy = LEVEL_POLICY[request.level];
        const scope = request.scope.kind === 'session' ? `会话 ${request.scope.sessionId}` : '本次启用期间';
        const duration = policy.standing
          ? `确认后最长 ${policy.ttlMs / 3_600_000} 小时，${policy.survivesRestart ? '重启后仍有效' : '重启失效'}`
          : '仅一次，重启或请求到期后失效';
        return {
          ...item,
          family: `${request.level} 级授权`,
          title: `允许使用 ${request.tool.moduleId ? request.tool.moduleId + '/' : ''}${request.tool.toolId}？`,
          plain: request.reason || '没有给理由',
          detail: `${request.tool.pack.id}@${request.tool.pack.version} · 请求截至 ${request.expiresAt}`,
          result: `${scope} · ${duration}`,
        };
      });
      return { ...snapshot, waiting };
    }
    if (method === 'call') {
      // 操作发起后可能已换包。新客户端带上所见的模块归属，旧版三参数调用仍可用。
      const forward = deskForward(args.length === 4 ? args.slice(0, 3) : args);
      if (args.length === 4 && (typeof args[3] !== 'string' || this.familyKey(forward.target) !== args[3])) {
        throw new Error('模块归属已经变化，请刷新装订台后重新核对');
      }
      return this.invoke(forward.target, forward.method, forward.args);
    }
    throw new Error(`未知的装订台方法：${method}（只支持 ${DESK_OWN_METHODS.join(' / ')}）`);
  }

  /**
   * 台面判时刻要的事实，全部来自已有查询，不新增判据。
   * mounting 与 busy 恒为 false：壳同步装载包，没有后台维护任务标志。
   * 「正在启动」「正在忙」由浏览器在首次快照与长动作在途时本地显示。
   */
  private deskFacts(): MountedDeskFacts {
    const primary = this.packState.ok ? this.packState.pack.playbook : undefined;
    const blocked = this.writerBlocked('panel');
    const baseline = this.baseline.snapshot();
    const ledgerError = this.ledger.error() ?? this.pending.error() ?? this.receipts.error();
    const recent = this.receipts.recent(1);
    const last = recent[0];
    const failed = last !== undefined && last.status === 'failed';
    const error = ledgerError ?? (failed ? (last.error ?? last.summary) : undefined);
    return {
      ...(primary === undefined ? {} : { pack: { id: primary.id, version: primary.version } }),
      mountKey: this.mountedKey,
      families: Object.fromEntries(FAMILY_PANELS.flatMap((panel) => {
        const key = this.familyKey(panel);
        return key === undefined ? [] : [[panel, key]];
      })),
      ...(this.enablement.id() === undefined ? {} : { enablementId: this.enablement.id() }),
      mounting: false,
      busy: false,
      locked: blocked !== undefined,
      ...(blocked === undefined ? {} : { lockReason: blocked }),
      ...(error === undefined || error === '' ? {} : { error }),
      lastReceiptSucceeded: last !== undefined && last.status === 'succeeded',
      baselineState: baseline.state,
      writable: blocked === undefined,
    };
  }

  /**
   * 未安装的可选模块没有队列。某一个已安装模块读档失败时，保留其它队列和管理入口。
   */
  private deskQueues(facts: MountedDeskFacts, errors: string[]) {
    function read<T>(label: string, run: () => readonly T[]): readonly T[] {
      try {
        return run();
      } catch (error) {
        errors.push(`${label}读取失败（${messageOf(error)}）`);
        return [];
      }
    }
    const reviewOf = (panel: string, run: () => unknown): readonly unknown[] => {
      if (!facts.families[panel]) return [];
      return read(panel, () => {
        const rows = run();
        if (!Array.isArray(rows)) throw new Error('审核队列格式异常');
        return rows.map((row: unknown) => {
          if (!isRecord(row)) throw new Error('审核候选格式异常');
          // 存档里的有限数也可能超出 Date 范围，保留候选，只略去无效时间。
          const time = panel === SOCIAL_PANEL ? row.createdAt : row.at;
          const at = typeof time === 'number' && Number.isFinite(new Date(time).getTime()) ? time : undefined;
          if (panel !== SOCIAL_PANEL) return { ...row, at };
          // 台面读 text/at。社交面板返回的释义和已脱敏语境另有字段，不能当成空正文。
          const context = Array.isArray(row.context) ? row.context.filter((s) => typeof s === 'string').join(' / ') : '';
          const text = [row.suggestion, context].filter((s) => typeof s === 'string' && s.trim()).join(' · ');
          return { ...row, text: text || row.text, at };
        });
      });
    };
    return {
      authorization: read('授权', () => this.authorization.activePending(this.mountedIdentities())
        .filter((request) => request.status === 'pending')),
      proactive: read('主动联系', () => this.proactive.pending()),
      memoryReview: reviewOf(MEMORY_PANEL_ID, () => this.invokeMemoryPanel('review', ['pending'])),
      socialReview: reviewOf(SOCIAL_PANEL, () => this.invokeSocialPanel('review', ['pending'])),
    } satisfies DeskQueues;
  }

  /**
   * 面板可见性与 RPC 都按冲突裁决后真正挂载的模块定位。沿用各家族对工具绑定的
   * 检查，避免把工坊生成的同名纯提示词模块当成带后端的记忆模块。
   */
  private familyTarget(panel: string): { pack: LoadedPack; module: ModuleManifest } | undefined {
    const owned = panel === MEMORY_PANEL_ID ? MODULE_REGISTRY.implementationIdsOf(MEMORY_MODULE_ID) : [];
    if (!FAMILY_PANELS.some((id) => panel === id)) return undefined;
    for (const pack of this.mounts.mounted) {
      const module = pack.modules.find((item) => {
        if (panel === HUMANIZER_PANEL) return item.id === HUMANIZER_MODULE_ID;
        return item.tools.some((tool) => isToolBinding(tool) && (panel === MEMORY_PANEL_ID
          ? owned.includes(tool.implementation)
          : tool.implementation.startsWith(`builtin.${panel}_`)));
      });
      if (module !== undefined) return { pack, module };
    }
    return undefined;
  }

  private familyKey(panel: string): string | undefined {
    const target = this.familyTarget(panel);
    return target && `${target.pack.playbook.id}@${target.pack.playbook.version}/${target.module.id}`;
  }

  private requireFamily(panel: string, label: string): { pack: LoadedPack; module: ModuleManifest } {
    const target = this.familyTarget(panel);
    if (target) return target;
    if (!this.packState.ok) throw new Error(`没有挂载任何包：${this.packState.reason}`);
    throw new Error(`当前包没有${label}模块`);
  }

  /**
   * 家族面板环境的共同部分：状态存档、时钟、写权闸、面板值与挂载状态。
   * label 只进拒绝文案（「记忆操作被拒」…）；各面板再补自己的差异。
   *
   * 写动作同时核模块启用状态：停用的模块只保留只读查询（查看档案、搜索），
   * 维护动作（清空、重建、改档）一律拒绝；重新启用后恢复。判据与挂载计划同一份
   * （moduleDisabledReason），台账读不了时也拒绝（fail-closed）。
   */
  private familyPanelEnv(
    pack: LoadedPack,
    module: ModuleManifest,
    plan: TurnPlan,
    label: string,
  ): {
    state: ModuleStateStore;
    now: () => number;
    assertWritable: () => void;
    panel: PanelPort;
    pack: () => { id: string; version: string; moduleId: string; mounted: boolean };
  } {
    return {
      state: new ModuleStateStore(this.stateRoot(), pack.playbook.id, module.id, () =>
        this.writerBlocked('panel'),
      ),
      now: () => this.clock.wallNow().getTime(),
      assertWritable: () => {
        const blocked = this.writerBlocked('panel');
        if (blocked !== undefined) throw new Error(`${label}操作被拒：${blocked}`);
        const disabled = this.moduleDisabledReason(pack, module);
        if (disabled !== undefined) {
          throw new Error(`${label}操作被拒：${disabled}。停用期间只保留只读查询，重新启用后再操作。`);
        }
      },
      panel: this.panelPortOf(pack),
      pack: () => ({
        id: pack.playbook.id,
        version: pack.playbook.version,
        moduleId: module.id,
        mounted: plan.mounted.some((item) => item.id === module.id),
      }),
    };
  }

  /**
   * 状态变量面板（#52）：统一管理各模块声明的状态。
   * - 状态仍落本包本模块的命名空间，写权守卫与工具写同一个闸；
   * - 每条的可见性/导出/删除都走数据面端口（decideScope + 墓碑 + 审计）；
   * - 面板没有会话上下文：管理面的范围只来自显式参数，包级范围要显式确认；
   * - 模块停用判据与挂载计划同一份（moduleDisabledReason）。
   */
  private invokeStatePanelRpc(method: string, args: unknown[]): unknown {
    if (!this.packState.ok) throw new Error(`没有挂载任何包：${this.packState.reason}`);
    const pack = this.packState.pack;
    const bindings = pack.modules.flatMap((module) =>
      (module.state ?? []).map((declaration) => ({
        moduleId: module.id,
        declaration,
        // 机器状态在面板里只读，reset/delete 另有判据：这里把归属如实带过去。
        ...(module.machine === undefined ||
        declaration.name !== machineStateName(module.machine.id)
          ? {}
          : {
              machine: {
                id: module.machine.id,
                initial: module.machine.initial,
                states: module.machine.states,
              },
            }),
      })),
    );
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const retention = defaults.get('retentionDays');
    return invokeStatePanel(
      {
        packId: pack.playbook.id,
        bindings,
        now: () => this.clock.wallNow().getTime(),
        writeBlocked: () => this.writerBlocked('panel'),
        moduleBlocked: (moduleId) => {
          const module = pack.modules.find((item) => item.id === moduleId);
          if (module === undefined) return `模块 ${moduleId} 不在当前包`;
          return this.moduleDisabledReason(pack, module);
        },
        stateFor: (moduleId) =>
          new ModuleStateStore(this.stateRoot(), pack.playbook.id, moduleId, () =>
            this.writerBlocked('panel'),
          ),
        dataPlane: (request) =>
          this.dataPlaneFor(
            {
              scope: request,
              speakers: new Set<string>(),
              work: false,
              scene: 'default',
              plane: 'management',
              notes: [],
            },
            request.subject ?? 'panel',
          ),
        integrity: this.integrity,
        observer: (notice) => this.timeRules.observeStateWrite(notice),
        ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      },
      method,
      args,
    );
  }

  /**
   * 数据集合面板（#60）：统一管理各模块声明的集合。
   * - 集合落本包本模块的命名空间（humanlike-remake/collections/<包>/<模块>），
   *   文件名以 World id 开头，行键是 sha256 前缀；
   * - 每行的可见性/导出/删除都走数据面端口（decideScope + 墓碑 + 审计）；
   * - 面板没有会话上下文：管理面的范围只来自显式参数，包级范围要显式确认；
   * - 模块停用判据与挂载计划同一份（moduleDisabledReason）。
   */
  private invokeCollectionsPanelRpc(method: string, args: unknown[]): unknown {
    if (!this.packState.ok) throw new Error(`没有挂载任何包：${this.packState.reason}`);
    const pack = this.packState.pack;
    const bindings: CollectionBinding[] = pack.modules.flatMap((module) =>
      (module.collections ?? []).map((declaration) => ({ moduleId: module.id, declaration })),
    );
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const retention = defaults.get('retentionDays');
    return invokeCollectionsPanel(
      {
        packId: pack.playbook.id,
        bindings,
        now: () => this.clock.wallNow().getTime(),
        writeBlocked: () => this.writerBlocked('panel'),
        moduleBlocked: (moduleId) => {
          const module = pack.modules.find((item) => item.id === moduleId);
          if (module === undefined) return `模块 ${moduleId} 不在当前包`;
          return this.moduleDisabledReason(pack, module);
        },
        stateFor: (moduleId) =>
          new ModuleStateStore(this.collectionsRoot(), pack.playbook.id, moduleId, () =>
            this.writerBlocked('panel'),
          ),
        dataPlane: (request) =>
          this.dataPlaneFor(
            {
              scope: request,
              speakers: new Set<string>(),
              work: false,
              scene: 'default',
              plane: 'management',
              notes: [],
            },
            request.subject ?? 'panel',
          ),
        integrity: this.integrity,
        usage: () => scanCollectionUsage(this.collectionsRoot(), pack.playbook.id),
        ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      },
      method,
      args,
    );
  }

  /**
   * 包界面的状态读端口（#55）：包级管理范围，可见性由 decideScope 判定。
   * 坏档不当空：读失败时回默认值并说明原因，界面降级但不白屏。
   */
  private packUiStateValue(
    pack: LoadedPack,
    module: ModuleManifest,
    declaration: StateDeclaration,
  ): PackUiStateValue {
    try {
      const current = this.packUiStateStore(pack, module).read(declaration);
      return {
        value: current.value,
        usedDefault: current.usedDefault,
        visible: current.visible,
        ...(current.reason === undefined ? {} : { reason: current.reason }),
      };
    } catch (error) {
      return {
        value: declaration.default,
        usedDefault: true,
        visible: false,
        reason: messageOf(error),
      };
    }
  }

  /**
   * 包界面的状态存档（#55）：包级管理范围，写权守卫与工具写同一个闸。
   * 面板没有会话上下文：声明了位置/会话/主体轴的状态在写路径由 decideScope 拒绝
   * （deriveStateScope 的 missing 轴），不会退到更宽的范围。
   */
  private packUiStateStore(pack: LoadedPack, module: ModuleManifest): DeclarativeStateStore {
    const request: ScopeDescriptor = { pack: pack.playbook.id };
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    return new DeclarativeStateStore({
      packId: pack.playbook.id,
      moduleId: module.id,
      declarations: module.state ?? [],
      state: new ModuleStateStore(this.stateRoot(), pack.playbook.id, module.id, () =>
        this.writerBlocked('panel'),
      ),
      request,
      dataPlane: this.dataPlaneFor(
        {
          scope: request,
          speakers: new Set<string>(),
          work: false,
          scene: 'default',
          plane: 'management',
          notes: [],
        },
        'panel',
      ),
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      sources: ['pack-ui'],
    });
  }

  /**
   * 包界面按钮引用的声明动作（#55）。
   *
   * - 授权载体是本模块里覆盖该规则全部所需权限的工具：所需级别取
   *   levelOfPermission 同一张表，常驻授权用 hasAnyStandingGrant 判定；
   *   没有常驻授权只回 needs-authorization，不写任何东西。
   * - 真正的授权确认由壳的授权面板绘制：这里不登记请求、不伪造确认。
   * - 有授权后，动作序列交给 #53 执行器：写权、模块停用、中止与 decideScope
   *   都在同一条写路径上判定；包级范围与缺轴状态按执行器既有策略跳过并说明。
   * - 手动触发：规则条件不参与（动作本身已声明），回执里也如实标出手动来源。
   */
  private runPackUiRuleAction(
    pack: LoadedPack,
    module: ModuleManifest,
    ruleId: string,
  ): PackUiRuleOutcome {
    const planned = packUiRulePlan(module, ruleId);
    if (!planned.ok) {
      return {
        status: 'unavailable',
        ...(planned.level === undefined ? {} : { level: planned.level }),
        ...(planned.permissions === undefined ? {} : { permissions: planned.permissions }),
        reason: planned.reason,
      };
    }
    const { rule, permissions, level, carrier } = planned;
    const tool = makeToolRef(
      { id: pack.playbook.id, version: pack.playbook.version },
      carrier.id,
      module.id,
    );
    if (!this.authorization.hasAnyStandingGrant(tool, level as AuthLevel)) {
      return {
        status: 'needs-authorization',
        level,
        permissions,
        reason: `需要 ${level} 级授权（${permissions.join('、')}）：请在授权面板确认 ${carrier.id}。包界面不能代替授权确认`,
      };
    }
    const blocked = this.writerBlocked('panel');
    if (blocked !== undefined) return { status: 'failed', reason: blocked };
    const disabled = this.moduleDisabledReason(pack, module);
    if (disabled !== undefined) return { status: 'failed', reason: disabled };

    const request: ScopeDescriptor = { pack: pack.playbook.id };
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    const panelState = new ModuleStateStore(this.stateRoot(), pack.playbook.id, module.id, () =>
      this.writerBlocked('panel'),
    );
    const panelDataPlane = this.dataPlaneFor(
      {
        scope: request,
        speakers: new Set<string>(),
        work: false,
        scene: 'default',
        plane: 'management',
        notes: [],
      },
      'panel',
    );
    const result = executeRules({
      packId: pack.playbook.id,
      moduleId: module.id,
      declarations: module.state ?? [],
      rules: [{ id: rule.id, unless: [], actions: rule.actions }],
      ...(module.ruleLimits === undefined ? {} : { limits: module.ruleLimits }),
      state: panelState,
      request,
      dataPlane: panelDataPlane,
      integrity: this.integrity,
      now: this.clock.wallNow().getTime(),
      ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
      collections: this.collectionPortFor(pack, module, () => this.writerBlocked('panel'), request, panelDataPlane),
      permissions: carrier.permissions,
      authorizedLevel: level as AuthLevel,
      facts: new Set(['always']),
      evaluable: new Set(['always']),
      // 手动触发：条件不参与，动作序列只执行一次（不传播）。
      manual: true,
      stateObserver: (notice) => this.timeRules.observeStateWrite(notice),
      blocked: () => {
        const reason = this.moduleDisabledReason(pack, module);
        if (reason !== undefined) return reason;
        return this.writerBlocked('panel');
      },
      heading: `界面动作（模块 ${module.id}/${rule.id}，手动触发）`,
    });
    return {
      status:
        result.kind === 'clean'
          ? 'executed'
          : result.kind === 'stopped'
            ? 'stopped'
            : result.kind === 'failed'
              ? 'failed'
              : 'skipped',
      level,
      permissions,
      text: result.text,
      values: result.values,
    };
  }

  /**
   * 记忆维护面板：状态存档仍走本包本模块的命名空间，写权守卫与工具写同一个闸。
   * 没有挂载包/没有记忆模块时直接报错，不返回空表冒充「没有数据」。
   */
  private invokeMemoryPanel(method: string, args: unknown[]): unknown {
    const { pack, module } = this.requireFamily(MEMORY_PANEL_ID, '记忆');
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const settings = this.panelSettings(pack);
    // 挂载状态按「发言人已知」这一正常前置规划：面板 RPC 本身就有会话，
    // 不能用无上下文的 speaker_unknown 事实得出「永远未挂载」的假结论。
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, new Set(['speaker_known']));
    return invokeMemoryPanel(
      {
        ...this.familyPanelEnv(pack, module, plan, '记忆'),
        // 面板没有会话上下文：管理面的范围只来自显式参数（请求由面板方法给出）。
        dataPlane: (request) =>
          this.dataPlaneFor(
            {
              scope: request,
              speakers: new Set<string>(),
              work: false,
              scene: 'default',
              plane: 'management',
              notes: [],
            },
            request.subject ?? 'panel',
          ),
        settings: () => ({
          pack: { id: pack.playbook.id, version: pack.playbook.version },
          module: {
            id: module.id,
            enabled: this.moduleEnabled(pack, module.enabledBy ?? MEMORY_MODULE_SWITCH),
          },
          preset: this.presetOf(pack),
          presetSupported: this.presetSupported(pack),
          panel: { ...settings },
          defaults: Object.fromEntries(defaults),
          ...MEMORY_PANEL_FACTS,
          retentionDays: MEMORY_RETENTION_DAYS,
        }),
      },
      method,
      args,
    );
  }

  /**
   * 社交画像面板：状态存档仍走本包本模块的命名空间，写权守卫与工具写同一个闸。
   * 面板值（场景预设、黑名单、保留期、预算）落壳自己的 settings.json panel 段，
   * 只接受本包 fields.yaml 声明过的键。
   */
  private invokeSocialPanel(method: string, args: unknown[]): unknown {
    const { pack, module } = this.requireFamily(SOCIAL_PANEL, '社交画像');
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, new Set(['speaker_known']));
    return invokeSocialPanel(
      {
        ...this.familyPanelEnv(pack, module, plan, '社交'),
        // 面板没有会话上下文：管理面的范围只来自显式参数（与记忆面板同一套）。
        dataPlane: (request) =>
          this.dataPlaneFor(
            {
              scope: request,
              speakers: new Set<string>(),
              work: false,
              scene: 'default',
              plane: 'management',
              notes: [],
            },
            request.subject ?? 'panel',
          ),
        setPanel: (key, value) => {
          // 模块开关属于 modules 段：写进 panel 段会被静默忽略，所以在这里明确拒绝。
          if ((key as string) === SOCIAL_MODULE_SWITCH_KEY) {
            throw new Error(`模块开关请走授权面板的 setModule：${key}`);
          }
          if (!defaults.has(key)) throw new Error(`未声明的社交面板键：${key}`);
          this.writePanelField(pack, key, value);
          this.refresh();
        },
      },
      method,
      args,
    );
  }

  /**
   * 情绪面板：状态存档仍走本包本模块的命名空间，写权守卫与工具写同一个闸。
   * 面板值（场景预设、保留期、预算）落壳自己的 settings.json panel 段，
   * 只接受本包 fields.yaml 声明过的键。
   */
  private invokeEmotionPanel(method: string, args: unknown[]): unknown {
    const { pack, module } = this.requireFamily(EMOTION_PANEL, '情绪');
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, new Set(['speaker_known']));
    return invokeEmotionPanel(
      {
        ...this.familyPanelEnv(pack, module, plan, '情绪'),
        dataPlane: (request) =>
          this.dataPlaneFor(
            {
              scope: request,
              speakers: new Set<string>(),
              work: false,
              scene: 'default',
              plane: 'management',
              notes: [],
            },
            request.subject ?? 'panel',
          ),
        setPanel: (key, value) => {
          if ((key as string) === EMOTION_MODULE_SWITCH_KEY) {
            throw new Error(`模块开关请走授权面板的 setModule：${key}`);
          }
          if (!defaults.has(key)) throw new Error(`未声明的情绪面板键：${key}`);
          this.writePanelField(pack, key, value);
          this.refresh();
        },
      },
      method,
      args,
    );
  }

  /**
   * 语料面板：状态存档仍走本包本模块的命名空间，写权守卫与工具写同一个闸。
   * 面板值（场景预设、保留期、预算）落壳自己的 settings.json panel 段，
   * 只接受本包 fields.yaml 声明过的键。
   */
  private invokeCorpusPanel(method: string, args: unknown[]): unknown {
    const { pack, module } = this.requireFamily(CORPUS_PANEL, '语料');
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, new Set(['speaker_known']));
    return invokeCorpusPanel(
      {
        ...this.familyPanelEnv(pack, module, plan, '语料'),
        setPanel: (key, value) => {
          // 模块开关属于 modules 段：写进 panel 段会被静默忽略，所以在这里明确拒绝。
          if ((key as string) === 'corpus.enabled') {
            throw new Error(`模块开关请走授权面板的 setModule：${key}`);
          }
          if (!defaults.has(key)) throw new Error(`未声明的语料面板键：${key}`);
          this.writePanelField(pack, key, value);
          this.refresh();
        },
      },
      method,
      args,
    );
  }

  /**
   * 口风校准面板（#21）：查看、设置与删除档案；开关仍走授权面板的 setModule。
   * 面板值与其它家族面板一致，落壳自己的 settings.json panel 段。
   */
  private invokeHumanizerPanelRpc(method: string, args: unknown[]): unknown {
    const { pack, module } = this.requireFamily(HUMANIZER_PANEL, ' humanizer ');
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, new Set(['speaker_known']));
    return invokeHumanizerPanel(
      {
        ...this.familyPanelEnv(pack, module, plan, '口风档案'),
        setPanel: (key, value) => {
          if ((key as string) === HUMANIZER_MODULE_SWITCH_KEY) {
            throw new Error(`模块开关请走授权面板的 setModule：${key}`);
          }
          if (!defaults.has(key)) throw new Error(`未声明的口风面板键：${key}`);
          this.writePanelField(pack, key, value);
          this.refresh();
        },
      },
      method,
      args,
    );
  }

  /**
   * 模块开关的最终判定：
   * - custom：设置文件里的显式值 → 包面板声明的 default → 启用；
   * - 其它预设：矩阵选中且未被显式关闭（显式开启不能加回矩阵之外）。
   * real.enabled 的 default: false 因此真正生效，而不只是文档。
   *
   * 台账读不了（ledger.error()）时一律 false：模块开关也是授权台账的一段，
   * 读不到就不能退回调包默认值，那等于把「未知」当「启用」（fail-closed）。
   */
  private moduleEnabled(
    pack: LoadedPack,
    panelKey: string,
    defaults: ReadonlyMap<string, unknown> = panelDefaults(pack.files, pack.playbook.panel),
    preset: PresetName = this.presetOf(pack),
  ): boolean {
    if (this.ledger.error() !== undefined) return false;
    const module =
      pack.modules.find((item) => item.enabledBy === panelKey) ??
      pack.modules.find((item) => item.id === moduleIdOf(panelKey));
    if (module !== undefined) {
      const hit = this.resolvePackStartup(pack, defaults, preset).find(
        (d) => d.moduleId === module.id,
      );
      if (hit !== undefined) return hit.effective;
    }
    const explicit = this.ledger.moduleSetting(pack.playbook.id, panelKey);
    const moduleId = moduleIdOf(panelKey);
    if (preset !== 'custom' && moduleId !== undefined) {
      return this.selectionOf(pack, preset, defaults)[moduleId] === true && explicit !== false;
    }
    if (explicit !== undefined) return explicit;
    return defaults.get(panelKey) !== false;
  }

  /**
   * 模块停用原因：启用时 undefined，停用或无法判定时返回给人看的一句话。
   *
   * 五类入口（exec、当轮附注、受审代码、家族面板、主动联系）共用这一份判据，
   * 不各自读设置文件或另判一套默认值：
   * - 台账读不了 → 按停用处理（fail-closed），并说明原因；
   * - 模块声明了开关 → 用 moduleEnabled（含预设矩阵、显式关闭与包默认值）；
   * - 没有开关的模块没有停用记录可读，按启用（它的挂载由触发与授权另行判定）。
   */
  private moduleDisabledReason(
    pack: LoadedPack,
    module: ModuleManifest,
    defaults: ReadonlyMap<string, unknown> = panelDefaults(pack.files, pack.playbook.panel),
    preset: PresetName = this.presetOf(pack),
  ): string | undefined {
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) {
      return `授权台账不可读，模块一律按停用处理：${ledgerError}`;
    }
    const hit = this.resolvePackStartup(pack, defaults, preset).find((d) => d.moduleId === module.id);
    if (hit !== undefined && hit.effective) return undefined;
    const why = hit !== undefined && (module.startup !== undefined || module.group !== undefined || hit.reason === 'dep_blocked')
      ? hit.reasons.join('；')
      : `开关 ${module.enabledBy ?? intentKeyOf(module)} 为关，或当前预设未选中它`;
    return `模块 ${module.id} 已停用（${why}）：不挂载、不可用`;
  }

  /* ── 预设与面板偏好 ───────────────────────────────────────────── */

  /** 面板文件的解析结果（字段声明 + 默认值），按文件集合缓存，不每次重解析 YAML。 */
  private panelDocumentOf(pack: LoadedPack): {
    readonly specs: Record<string, PanelFieldSpec>;
    readonly defaults: ReadonlyMap<string, unknown>;
  } {
    const cached = this.panelDocumentCache.get(pack.files);
    if (cached !== undefined) return cached;
    const document = {
      specs: panelSpecs(pack.files, pack.playbook.panel),
      defaults: panelDefaults(pack.files, pack.playbook.panel),
    };
    this.panelDocumentCache.set(pack.files, document);
    return document;
  }

  /** 包内容的唯一哈希：隔离级别按它保存与查询，两处 RPC 共用同一个值。 */
  private packContentHash(pack: LoadedPack): string {
    const cached = this.contentHashCache.get(pack.files);
    if (cached !== undefined) return cached;
    const hash = contentHashOf([...pack.files].map(([path, text]) => ({ path, text })));
    this.contentHashCache.set(pack.files, hash);
    return hash;
  }

  /**
   * 面板值只读端口：显式保存的值优先，否则取包面板声明的 default。
   * 实现（工具/附注）据此读 scene 等偏好，不直接摸设置文件。
   */
  private panelPortOf(pack: LoadedPack): (key: string) => unknown {
    const defaults = this.panelDocumentOf(pack).defaults;
    return (key) => {
      const values = this.ledger.panelValues(pack.playbook.id);
      return Object.hasOwn(values, key) ? values[key] : defaults.get(key);
    };
  }

  /** 凭据落盘后再销毁可能记住旧值的实例（#159）。保留计时器，不自动重跑包代码。 */
  private writeCredential(packId: string, key: string, value: string | null): { removed: boolean; notice: string } {
    const retired = value === null
      ? this.credentialStore.clear(packId, key)
      : this.credentialStore.set(packId, key, value);
    let paused = false;
    if (retired) {
      for (const id of this.residents.keys()) {
        if (!id.startsWith(`${packId}\u0000`)) continue;
        this.disposeResident(id);
        paused = true;
      }
    }
    return {
      removed: value === null && retired,
      notice: paused ? '本包常驻实例已停止，计时器已保留。重新保存隔离级别或重启后恢复。' : '',
    };
  }

  /**
   * 面板值的唯一写入口（家族面板 setPanel 共用）：凭据字段（#124）改写凭据仓
   * （加密落盘，绝不进 settings.json 明文段），其余字段照旧走面板设置段。
   */
  private writePanelField(pack: LoadedPack, key: string, value: unknown): void {
    if (this.panelDocumentOf(pack).specs[key]?.type === 'credential') {
      // 空串 / null = 清空（恢复未配置）；其余必须是非空字符串。
      if (value === null || value === '') {
        this.writeCredential(pack.playbook.id, key, null);
        return;
      }
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error('凭据必须是非空字符串');
      }
      this.writeCredential(pack.playbook.id, key, value);
      return;
    }
    this.ledger.setPanelValues(pack.playbook.id, { [key]: value }, this.clock.wallNow());
  }

  /**
   * 模块作用域的面板端口：只回答该模块 `reads` 声明过的键，
   * 并按字段声明的类型 / 范围 / 默认值解析。没声明的键返回 undefined，
   * 工具和附注提供者拿不到整份原始面板。
   */
  private modulePanelPort(pack: LoadedPack, module: ModuleManifest): (key: string) => unknown {
    const reads = MODULE_REGISTRY.readsOf(pack.playbook.id, module);
    if (reads.length === 0) return () => undefined;
    const { specs } = this.panelDocumentOf(pack);
    const values = this.ledger.panelValues(pack.playbook.id);
    return (key) => {
      if (!reads.includes(key)) return undefined;
      return resolvePanelValue(key, specs[key], values).value;
    };
  }

  /**
   * 模块 reads 的解析值：按字段声明的类型 / 范围 / 默认值解析，
   * 用于 {{panel.key}} 提示词模板与工具只读参数 ctx.panel。
   * 没有 reads 时不提供（模板原样保留，工具拿不到面板值）。
   */
  private panelReadsOf(
    pack: LoadedPack,
    module: ModuleManifest,
  ): Readonly<Record<string, unknown>> | undefined {
    const reads = MODULE_REGISTRY.readsOf(pack.playbook.id, module);
    if (reads.length === 0) return undefined;
    const { specs } = this.panelDocumentOf(pack);
    return resolvePanelReads(reads, specs, this.ledger.panelValues(pack.playbook.id));
  }

  /**
   * 当前包的面板偏好。
   * - 台账读不了：返回最严偏好（不挂模块、不注入语感、不采集），
   *   与 moduleStates 读不到就报错同一口径；面板 RPC 另由 requireLedgerReadable 直接报错。
   * - 非默认包：rpBoost/customPrompt 等偏好照常读（它们是通用语感设置），
   *   但预设矩阵只属于默认包，preset 一律按 custom。
   */
  private panelSettings(pack: LoadedPack): PackPanelSettings {
    if (this.ledger.error() !== undefined) return clonePanelSettings(STRICT_PANEL_SETTINGS);
    const values = panelSettingsOf(this.ledger.panelValues(pack.playbook.id));
    return pack.playbook.id === DEFAULT_PACK_ID ? values : { ...values, preset: 'custom' };
  }

  private presetOf(pack: LoadedPack): PresetName {
    return this.panelSettings(pack).preset;
  }

  /** 预设矩阵只属于默认包；别的包用模块开关。 */
  private presetSupported(pack: LoadedPack): boolean {
    return pack.playbook.id === DEFAULT_PACK_ID;
  }

  private moduleExplicitOf(pack: LoadedPack): (moduleId: string) => boolean | undefined {
    return (moduleId) => this.ledger.moduleSetting(pack.playbook.id, moduleEnabledKey(moduleId));
  }

  private moduleDefaultOf(
    defaults: ReadonlyMap<string, unknown>,
  ): (moduleId: string) => unknown {
    return (moduleId) => defaults.get(moduleEnabledKey(moduleId));
  }

  /**
   * 有效选择：预设矩阵 ∩ 未被显式关闭；custom 时按独立开关与默认值。
   * 模块表取自当前包，不套用默认包的 MODULE_IDS。
   * 零工具的豁免模块不占预设名额（按独立开关判定，roleplay 除外），
   * 判据只在 presets.ts 的 presetExemptOf 一处；否则群聊提示会被预设静默裁掉。
   */
  private selectionOf(
    pack: LoadedPack,
    preset: PresetName,
    defaults: ReadonlyMap<string, unknown> = panelDefaults(pack.files, pack.playbook.panel),
  ): ModuleSelection {
    return selectModules(
      preset,
      this.moduleExplicitOf(pack),
      this.moduleDefaultOf(defaults),
      pack.modules.map((module) => module.id),
      presetExemptOf(pack.modules),
    );
  }

  /* ── 启停意愿与视图（#118：共享纯函数 resolveStartup 的壳内接线） ───────────── */

  private startupArgsOf(
    pack: LoadedPack,
    defaults: ReadonlyMap<string, unknown> = panelDefaults(pack.files, pack.playbook.panel),
    preset: PresetName = this.presetOf(pack),
  ) {
    return {
      packId: pack.playbook.id,
      modules: pack.modules,
      defaults,
      preset,
      presetSupported: this.presetSupported(pack),
      moduleSetting: (panelKey: string) => this.ledger.moduleSetting(pack.playbook.id, panelKey),
    };
  }

  private resolvePackStartup(
    pack: LoadedPack,
    defaults: ReadonlyMap<string, unknown> = panelDefaults(pack.files, pack.playbook.panel),
    preset: PresetName = this.presetOf(pack),
  ) {
    return computePackStartup(this.startupArgsOf(pack, defaults, preset));
  }

  /** 只读 ModuleView 列表：形状与 #78 契约一致，reasons 附上静态规划里的依赖未挂载提示。 */
  private moduleViewsRpc(): ModuleView[] {
    const pack = this.requirePack();
    this.requireLedgerReadable();
    const unmet = new Map(this.requiresUnmetOf(pack).map((item) => [item.id, item.hint] as const));
    return moduleViewsOf(this.resolvePackStartup(pack)).map((view) => {
      const extra = unmet.get(view.moduleId);
      return extra === undefined ? view : { ...view, reasons: [...view.reasons, extra] };
    });
  }

  /** 受审代码审计（#124）：面板只读查看最近条目，新的在前。 */
  private packAuditRpc(args: unknown[]): unknown {
    if (args.length > 1) throw new Error('packAudit 只接受一个可选参数 limit');
    let limit = 20;
    if (args.length === 1) {
      const value = args[0];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
        throw new Error('packAudit 的 limit 必须是 1–100 的整数');
      }
      limit = value;
    }
    return this.packAudit.recent(limit);
  }

  /** 只读 SettingsView 列表：面板字段的 user / default 来源与壳实际有效值。 */
  private settingsViewsRpc(): SettingsView[] {
    const pack = this.requirePack();
    this.requireLedgerReadable();
    const { specs, defaults } = this.panelDocumentOf(pack);
    const explicitModules: Record<string, boolean | undefined> = {};
    const effectiveModules: Record<string, boolean | undefined> = {};
    for (const key of Object.keys(specs)) {
      if (!Object.hasOwn(specs, key)) continue;
      const isSwitch = pack.modules.some((module) => intentKeyOf(module) === key);
      if (isSwitch) {
        explicitModules[key] = this.ledger.moduleSetting(pack.playbook.id, key);
        effectiveModules[key] = this.moduleEnabled(pack, key, defaults);
      }
    }
    return settingsViewsOf({
      packId: pack.playbook.id,
      specs,
      storedPanel: this.ledger.panelValues(pack.playbook.id),
      defaults,
      explicitModules,
      effectiveModules,
      editable: this.ledger.error() === undefined,
      // 凭据字段（#124）：只渲染配置状态，值永不回显。
      credentialConfigured: this.credentialStore.configuredKeys(pack.playbook.id),
    });
  }

  /** 解析 setModule / previewModuleChange 参数：定位模块与目标三态意愿。 */
  private startupChangeRequest(args: readonly unknown[]): {
    pack: LoadedPack;
    module: ModuleManifest;
    intent: ModuleIntent;
  } {
    if (args.length !== 1 || !isRecord(args[0])) {
      throw new Error('参数错误：setModule 只接受一个对象参数');
    }
    const input = args[0];
    const pack = this.requirePack();
    const key = input['key'];
    const moduleId = input['moduleId'];
    const module =
      (typeof moduleId === 'string' ? pack.modules.find((m) => m.id === moduleId) : undefined) ??
      (typeof key === 'string'
        ? pack.modules.find((m) => m.enabledBy === key || intentKeyOf(m) === key)
        : undefined);
    if (module === undefined) {
      throw new Error(`当前包没有这个模块开关：${String(key ?? moduleId ?? '')}`);
    }
    const requestedRaw = input['requested'];
    const enabledRaw = input['enabled'];
    const fromRequested = requestedRaw === undefined ? undefined : parseModuleIntent(requestedRaw);
    if (requestedRaw !== undefined && fromRequested === undefined) {
      throw new Error(`参数错误：requested 只能是 on、off 或 default，收到 ${JSON.stringify(requestedRaw)}`);
    }
    if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
      throw new Error('参数错误：enabled 必须是布尔值');
    }
    const intent = fromRequested ?? (enabledRaw !== undefined ? parseModuleIntent(enabledRaw) : undefined);
    if (intent === undefined) {
      throw new Error('参数错误：请给出 enabled（布尔）或 requested（on / off / default）');
    }
    if (fromRequested !== undefined && enabledRaw !== undefined) {
      const fromEnabled = enabledRaw ? 'on' : 'off';
      if (fromRequested !== 'default' && fromRequested !== fromEnabled) {
        throw new Error(`参数错误：enabled 与 requested 指向不同意愿（${fromEnabled} 与 ${fromRequested}）`);
      }
    }
    return { pack, module, intent };
  }

  /** 只读预览 RPC：计算变更影响，不写盘。 */
  private previewModuleChangeRpc(args: unknown[]) {
    const { pack, module, intent } = this.startupChangeRequest(args);
    this.requireLedgerReadable();
    const input = isRecord(args[0]) ? args[0] : {};
    const consent: Record<string, ModuleIntent> = {};
    if (isRecord(input['consent'])) {
      for (const [id, value] of Object.entries(input['consent'] as Record<string, unknown>)) {
        const parsed = parseModuleIntent(value);
        if (parsed !== undefined) consent[id] = parsed;
      }
    }
    return previewStartupChange({
      ...buildResolveInput(this.startupArgsOf(pack)),
      changes: { [module.id]: intent },
      ...(Object.keys(consent).length === 0 ? {} : { consent }),
    });
  }

  /**
   * 开关写入口（经授权面板 setModule）：预览与确认各算一次。
   * - 必启链受阻：抛错，一行都不写；
   * - 连带停用或需同意改依赖意愿：未带 confirm 时返回预览，不写盘；带 confirm 时重算并一次写入；
   * - 自动拉起的依赖不写进显式设置，不把自动拉起记成用户保留。
   */
  private setModuleChangeRpc(args: unknown[]): Record<string, unknown> {
    const { pack, module, intent } = this.startupChangeRequest(args);
    this.requireLedgerReadable();
    const input = isRecord(args[0]) ? args[0] : {};
    const baseInput = buildResolveInput(this.startupArgsOf(pack));
    const changes = { [module.id]: intent };
    const callerConsent: Record<string, ModuleIntent> = {};
    if (isRecord(input['consent'])) {
      for (const [id, raw] of Object.entries(input['consent'])) {
        const parsed = parseModuleIntent(raw);
        if (parsed !== undefined) callerConsent[id] = parsed;
      }
    }
    const preview = previewStartupChange({
      ...baseInput,
      changes,
      ...(Object.keys(callerConsent).length === 0 ? {} : { consent: callerConsent }),
    });

    if (input['preview'] === true) {
      return { ...preview, ok: !preview.blocked, saved: false };
    }
    if (preview.blocked) {
      throw new Error(preview.text);
    }

    // 兼容旧调用：无 startup/group、未显式传 requested/confirm、无连带影响时沿用原单键写法与原返回形状。
    if (
      module.startup === undefined &&
      module.group === undefined &&
      input['requested'] === undefined &&
      input['confirm'] === undefined &&
      !preview.needsConfirm
    ) {
      this.ledger.setModule(pack.playbook.id, intentKeyOf(module), intent === 'on', this.clock.wallNow());
      return { key: intentKeyOf(module), enabled: intent === 'on', packId: pack.playbook.id };
    }

    if (preview.needsConfirm && input['confirm'] !== true) {
      return {
        ok: false,
        needsConfirm: true,
        saved: false,
        preview,
        text: preview.text,
        key: intentKeyOf(module),
        enabled: intent === 'on',
        packId: pack.playbook.id,
      };
    }

    // 确认时重算：带上当前重算出的 consentNeeded（也允许调用方显式传 consent 覆盖），
    // 由共享 previewStartupChange 按等价类（组 ∪ 共享开关键）展开 explicitChanges 后再一次写入。
    const consentForFinal: Record<string, ModuleIntent> = { ...callerConsent };
    if (input['confirm'] === true) {
      for (const id of preview.consentNeeded) consentForFinal[id] = 'on';
    }

    const previewFinal =
      Object.keys(consentForFinal).length === 0
        ? preview
        : previewStartupChange({ ...baseInput, changes, consent: consentForFinal });

    if (previewFinal.blocked) throw new Error(previewFinal.text);

    // 防「确认写了用户没见过的改动」：调用方带来预览时看到的 consentNeeded / enabled / disabled，
    // 与当前重算结果不一致就退回重新要确认，一行都不写。
    const rePrompt = (): Record<string, unknown> => ({
      ok: false,
      needsConfirm: true,
      saved: false,
      preview: previewFinal.needsConfirm ? previewFinal : preview,
      text: `设置状态在预览之后已变化，请重新确认：${preview.text}`,
      key: intentKeyOf(module),
      enabled: intent === 'on',
      packId: pack.playbook.id,
    });
    if (input['confirm'] === true) {
      if (Array.isArray(input['shownConsent'])) {
        const shown = input['shownConsent'].map((v) => String(v)).sort();
        const now = [...preview.consentNeeded].sort();
        if (JSON.stringify(shown) !== JSON.stringify(now)) return rePrompt();
      }
      if (isRecord(input['shownAffected'])) {
        const shownAffected = input['shownAffected'];
        const sortedIds = (value: unknown): string[] =>
          Array.isArray(value) ? value.map((v) => String(v)).sort() : [];
        if (Array.isArray(shownAffected['enabled']) &&
          JSON.stringify(sortedIds(shownAffected['enabled'])) !== JSON.stringify([...preview.enabled].sort())) {
          return rePrompt();
        }
        if (Array.isArray(shownAffected['disabled']) &&
          JSON.stringify(sortedIds(shownAffected['disabled'])) !== JSON.stringify([...preview.disabled].sort())) {
          return rePrompt();
        }
      }
      // 已确认过的连带停用不再反复要求确认；只拦「确认后又冒出了用户没同意的依赖意愿」。
      if (previewFinal.needsConsent) {
        return {
          ok: false,
          needsConfirm: true,
          saved: false,
          preview: previewFinal,
          text: `确认后仍有未同意的依赖改动，请重新确认：${previewFinal.text}`,
          key: intentKeyOf(module),
          enabled: intent === 'on',
          packId: pack.playbook.id,
        };
      }
    }

    // 确认时重算并一次写入：explicitChanges 已在共享层按组与共享开关键展开，
    // 自动拉起的 default_off 不在其中（不会把自动拉起记成用户保留）。
    const patch: Record<string, boolean | null> = {};
    for (const [id, value] of Object.entries(previewFinal.explicitChanges)) {
      const target = pack.modules.find((m) => m.id === id);
      if (target === undefined) continue;
      patch[intentKeyOf(target)] = value === 'on' ? true : value === 'off' ? false : null;
    }
    this.ledger.setModuleIntents(pack.playbook.id, patch, this.clock.wallNow());

    const afterDecisions = this.resolvePackStartup(pack);
    const targetAfter = afterDecisions.find((d) => d.moduleId === module.id);
    return {
      ok: true,
      saved: true,
      key: intentKeyOf(module),
      enabled: targetAfter?.effective ?? false,
      requested: intent,
      packId: pack.playbook.id,
      applied: previewFinal.text,
      moduleViews: moduleViewsOf(afterDecisions),
      text: `已保存：${module.id} ${intent === 'on' ? '开启' : intent === 'off' ? '关闭' : '跟随默认'}${previewFinal.text === '无改动' ? '' : `（${previewFinal.text}）`}`,
    };
  }

  /** 预设策略是否拦下这个工具；放行时 undefined。 */
  private presetBlockReason(
    pack: LoadedPack,
    binding: ModuleTool,
    preset: PresetName = this.presetOf(pack),
  ): string | undefined {
    return toolBlockedByPreset(preset, binding);
  }

  /**
   * 已挂载包模块声明过的面板键（enabledBy），去重并保持挂载顺序。
   * 模块开关面板只列这些键：不把别的包的键写进本包设置。
   */
  private panelModuleKeys(): readonly string[] {
    const keys = this.mounts.mounted.flatMap((pack) =>
      pack.modules.flatMap((module) =>
        module.enabledBy !== undefined || module.startup !== undefined || module.group !== undefined
          ? [intentKeyOf(module)]
          : [],
      ),
    );
    return [...new Set(keys)];
  }

  /* ── 预设与面板偏好 RPC ───────────────────────────────────────── */

  private requirePack(): LoadedPack {
    if (!this.packState.ok) throw new Error(`包未挂载：${this.packState.reason}`);
    return this.packState.pack;
  }

  /** 台账读不了就报错：与 modules RPC 同一口径，不把「读不到」当成全部放行。 */
  private requireLedgerReadable(): void {
    this.ledger.refresh();
    const error = this.ledger.error();
    if (error !== undefined) throw new Error(error);
  }

  private assertPresetWritable(): void {
    const blocked = this.writerBlocked('panel');
    if (blocked !== undefined) throw new Error(`预设操作被拒：${blocked}`);
  }

  /** 预设矩阵只属于默认包：非默认包在 UI 隐藏，RPC 也拒绝，两条规则一致。 */
  private assertPresetSupported(pack: LoadedPack): void {
    if (this.presetSupported(pack)) return;
    throw new Error(
      `预设矩阵只属于默认包 ${DEFAULT_PACK_ID}；当前挂载的是 ${pack.playbook.id}，请用模块开关。`,
    );
  }

  /**
   * 写入类面板 RPC 的共同流程：取包 → 核写权 → 执行写入 → 刷新。
   * write 抛错时不做任何后续；成功时 refresh 让前缀与挂载立即按新值重算。
   */
  private writePanel<T>(write: (pack: LoadedPack) => T): T {
    const pack = this.requirePack();
    this.assertPresetWritable();
    const result = write(pack);
    this.refresh();
    return result;
  }

  /**
   * 面板状态：偏好、有效选择、各开关（有效值与显式值）、策略与成本预览。
   * 没有挂载包时也给一份空状态，面板不用为 null 单独分支；
   * 共享常量一律返回副本，调用方改它不会污染下一次请求。
   */
  /** 安全区的只读快照：canary、基线、部署风险与密钥来源；不含密钥本身。 */
  private hardeningSnapshot(): Record<string, unknown> {
    const deployment = readDeploymentRisks(this.opts.botDir);
    return {
      guard: this.guard.snapshot(),
      baseline: this.baseline.snapshot(),
      baselineBlocked: this.baseline.blockReason() ?? null,
      risks: deployment.risks,
      riskError: deployment.error ?? null,
      integrity: {
        source: this.integrity.source,
        warning: this.integrity.warning ?? null,
      },
    };
  }

  /**
   * 依赖未满足的模块（静态规划：无当轮触发上下文，含当前停用/未授权）：
   * 面板据此显示「暂时无法加载」与解决办法，与 list / exec 用同一句文案。
   */
  private requiresUnmetOf(
    pack: LoadedPack,
  ): Array<{ readonly id: string; readonly missing: readonly string[]; readonly hint: string }> {
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, CONTEXT_FREE_TRIGGERS);
    return plan.skipped
      .filter((skipped) => skipped.reason === 'requires_unmet')
      .map((skipped) => ({
        id: skipped.id,
        missing: [...(skipped.missing ?? [])],
        hint: requiresUnmetHint(skipped.id, skipped.missing ?? []),
      }));
  }

  private panelSnapshot(): Record<string, unknown> {
    const shared = {
      presets: PRESET_NAMES.map((name) => ({ name, title: PRESET_TITLES[name] })),
      rpBoostOptions: RP_BOOST_MODES.map((value) => ({ value, label: RP_BOOST_TITLES[value] })),
      // 浏览器端不再自带一份键表：可恢复项与默认值都由壳下发。
      resetKeys: PANEL_SETTING_KEYS.filter((key) => key !== 'preset'),
      panelDefaults: clonePanelSettings(PANEL_SETTINGS_DEFAULTS),
      // 安全区：canary、基线、部署风险与密钥来源。只读，恢复基线是单独的方法。
      ...this.hardeningSnapshot(),
      activePack: this.currentPack(),
    };
    if (!this.packState.ok) {
      const settings = clonePanelSettings(PANEL_SETTINGS_DEFAULTS);
      return {
        pack: null,
        preset: 'custom',
        ...shared,
        presetEditable: false,
        settings,
        rpBoostEffect: rpBoostEffect(settings.rpBoost, settings.preset, settings.customPrompt),
        modules: [],
        moduleViews: [],
        settingsViews: [],
        unavailableModules: [],
        effective: [],
        policy: presetPolicy('custom'),
        cost: null,
        undoAvailable: false,
        reason: this.packState.reason,
      };
    }
    const pack = this.packState.pack;
    this.requireLedgerReadable();
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const settings = this.panelSettings(pack);
    const selection = this.selectionOf(pack, settings.preset, defaults);
    const moduleKeys = [
      ...new Set(pack.modules.flatMap((module) => (module.enabledBy === undefined ? [] : [module.enabledBy]))),
    ];
    const presetEditable = this.presetSupported(pack);
    // 零工具豁免模块不占预设名额：面板与 UI 都不该把它当成「矩阵之外，不能开启」。
    // roleplay 明确收掉豁免，所以按预设取，不直接看零工具集合。
    const exempt = exemptModuleIdsOf(settings.preset, pack.modules);
    // 面板键的模块 id 是 string，矩阵是默认包的 ModuleId 联合：这里按字符串集合用。
    const matrix: readonly string[] | null =
      settings.preset === 'custom' ? null : PRESET_MODULES[settings.preset];
    return {
      pack: { id: pack.playbook.id, version: pack.playbook.version },
      preset: settings.preset,
      ...shared,
      // 非默认包没有预设矩阵：面板据此隐藏预设选择与撤销，RPC 也拒绝。
      presetEditable,
      // 当前预设的矩阵（custom 或非默认包为 null）：面板据此区分「预设未选」与「被显式关闭」。
      matrix: presetEditable ? PRESET_MODULES[settings.preset] : null,
      // 不占预设名额的模块单列：UI 对它们始终渲染开关，不套用矩阵。
      exempt: presetEditable ? [...exempt] : [],
      settings,
      rpBoostEffect: rpBoostEffect(settings.rpBoost, settings.preset, settings.customPrompt),
      ledgerError: this.ledger.error() ?? null,
      modules: moduleKeys.map((key) => {
        const moduleId = moduleIdOf(key);
        const module = moduleId === undefined ? undefined : pack.modules.find((item) => item.id === moduleId);
        return {
          key,
          moduleId,
          enabled: this.moduleEnabled(pack, key, defaults, settings.preset),
          explicit: this.ledger.moduleSetting(pack.playbook.id, key) ?? null,
          // 非 custom 预设下矩阵之外的模块不能被显式开启加回来；豁免模块不算被裁。
          // 判定放在壳里（UI 只渲染），custom、非默认包与豁免模块一律 false。
          cappedByPreset:
            presetEditable &&
            settings.preset !== 'custom' &&
            moduleId !== undefined &&
            !exempt.has(moduleId) &&
            !(matrix?.includes(moduleId) ?? false),
          // 模块目录显示它读哪些面板键、依赖哪些模块；没有就是空数组。
          reads: module?.reads ?? [],
          requires: module?.requires ?? [],
        };
      }),
      // 有效选择按当前包的模块表列出，不套默认包的 MODULE_IDS。
      effective: pack.modules
        .map((module) => module.id)
        .filter((moduleId) => selection[moduleId] === true),
      moduleViews: this.moduleViewsRpc(),
      settingsViews: this.settingsViewsRpc(),
      // 依赖未满足的模块：面板显示「暂时无法加载」与解决办法，不静默消失。
      unavailableModules: this.requiresUnmetOf(pack),
      policy: presetPolicy(settings.preset),
      cost: this.costOf(pack, selection, settings),
      undoAvailable: presetEditable && this.presetUndo?.packId === pack.playbook.id,
    };
  }

  /**
   * 成本预览：按有效选择统计各通道的近似 token。
   * 只是估算（UTF-8 字节 / 2.2，与旧养成台同一口径），不是账单。
   * 模块正文按 module.inject 分通道计：static_prefix 进前缀、turn_event 是当轮附注、
   * tool_receipt 是按需回执；不再把所有正文都算成常驻提示词。
   */
  private costOf(
    pack: LoadedPack,
    selection: ModuleSelection,
    settings: PackPanelSettings,
  ): Record<string, unknown> {
    const selected = new Set(
      pack.modules.filter((module) => selection[module.id] === true).map((module) => module.id),
    );
    // 与 renderStaticPrefix 同一个拼接函数与同一份计划：语感 + always + static_prefix 模块。
    const { plan } = this.planFor(pack, CONTEXT_FREE_TRIGGER_TOKENS, CONTEXT_FREE_TRIGGERS);
    const prefix = staticPrefixParts(
      pack,
      settings,
      mountedModulesOfChannel(pack.modules, plan, 'static_prefix'),
      this.ledger.panelValues(pack.playbook.id),
    );
    const rows: Array<Record<string, unknown>> = [];
    let prefixModuleTokens = 0;
    let turnEventTokens = 0;
    let onDemandPromptTokens = 0;
    let toolTokens = 0;
    let toolCount = 0;
    for (const module of pack.modules) {
      if (!selected.has(module.id)) continue;
      const prompt =
        modulePromptText(module, pack.files, (item) => this.panelReadsOf(pack, item)) ?? '';
      const promptBytes = utf8Length(prompt);
      const promptTokens = Math.round(promptBytes / BYTES_PER_TOKEN);
      const tools = module.tools.filter(
        (tool) => toolCallableBy(tool, 'model') && toolBlockedByPreset(settings.preset, tool) === undefined,
      );
      const toolText = tools
        .map((tool) =>
          JSON.stringify({
            id: tool.id,
            input: tool.input,
            ...(isToolBinding(tool) && tool.output !== undefined ? { output: tool.output } : {}),
          }),
        )
        .join('\n');
      const toolsBytes = utf8Length(toolText);
      const moduleToolTokens = Math.round(toolsBytes / BYTES_PER_TOKEN);
      // 同一段正文按它声明的每条通道各计一次（保守估计，不重复算工具）。
      if (module.inject.includes('static_prefix')) prefixModuleTokens += promptTokens;
      if (module.inject.includes('turn_event')) turnEventTokens += promptTokens;
      if (module.inject.includes('tool_receipt')) onDemandPromptTokens += promptTokens;
      toolTokens += moduleToolTokens;
      toolCount += tools.length;
      rows.push({
        module: module.id,
        channels: module.inject,
        promptBytes,
        promptTokens,
        tools: tools.length,
        toolTokens: moduleToolTokens,
      });
    }
    const styleTokens = Math.round(utf8Length(prefix.style) / BYTES_PER_TOKEN);
    const alwaysTokens = Math.round(utf8Length(prefix.always) / BYTES_PER_TOKEN);
    const residentTokens = styleTokens + alwaysTokens;
    const prefixTokens = Math.round(utf8Length(prefix.text) / BYTES_PER_TOKEN);
    const promptTokens = prefixModuleTokens + turnEventTokens + onDemandPromptTokens;
    return {
      estimate: true,
      note: '近似值：UTF-8 字节 / 2.2，与旧养成台同一口径；不是账单。目录、list 与冷启动另有开销。',
      preset: settings.preset,
      modules: rows,
      moduleCount: rows.length,
      toolCount,
      channels: {
        staticPrefix: { styleTokens, alwaysTokens, moduleTokens: prefixModuleTokens, totalTokens: prefixTokens },
        turnEvent: { moduleTokens: turnEventTokens },
        toolReceipt: { moduleTokens: onDemandPromptTokens, toolTokens },
      },
      prefixBytes: utf8Length(prefix.text),
      prefixTokens,
      residentTokens,
      promptTokens,
      toolTokens,
      totalTokens: residentTokens + promptTokens + toolTokens,
    };
  }

  /** 预览：只读，发出一次性令牌；applyPreset 必须带同一包版本与预设的令牌。 */
  private previewPresetRpc(args: unknown[]): unknown {
    const pack = this.requirePack();
    this.assertPresetSupported(pack);
    this.requireLedgerReadable();
    const requested = args[0];
    if (!isPresetName(requested)) throw new Error(`未知预设：${JSON.stringify(requested)}`);
    const preview = this.presetEffects(pack, requested);
    const token = this.issuePreviewToken(pack, preview);
    return {
      ...preview,
      preset: requested,
      token,
      expiresAt: new Date(this.presetPreview?.expiresAt ?? 0).toISOString(),
      note: '确认后只保存预设选择；独立开关一个都不改，切回自定义即恢复。',
    };
  }

  /** 预览与确认共用同一份差异。成本显示等无关偏好不影响这次确认。 */
  private presetEffects(pack: LoadedPack, requested: PresetName) {
    const settings = this.panelSettings(pack);
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const preview: PresetPreview = previewPreset(
      { modules: pack.modules },
      settings.preset,
      requested,
      this.moduleExplicitOf(pack),
      this.moduleDefaultOf(defaults),
    );
    return {
      ...preview,
      rpBoostEffect: rpBoostEffect(settings.rpBoost, requested, settings.customPrompt),
    };
  }

  private issuePreviewToken(
    pack: LoadedPack,
    preview: PresetPreview & { rpBoostEffect: ReturnType<typeof rpBoostEffect> },
  ): string {
    const preset = preview.to;
    this.panelSeq += 1;
    const token = createHash('sha256')
      .update(JSON.stringify([pack.playbook.id, pack.playbook.version, preset, this.panelSeq, this.clock.wallNow().toISOString()]))
      .digest('hex')
      .slice(0, 24);
    this.presetPreview = {
      packId: pack.playbook.id,
      packVersion: pack.playbook.version,
      preset,
      from: preview.from,
      hash: this.packContentHash(pack),
      effectsHash: sha256(stableJson(preview)),
      token,
      expiresAt: this.clock.wallNow().getTime() + PREVIEW_TTL_MS,
    };
    return token;
  }

  /** 确认保存预设：令牌一次性且绑定包版本；只写 preset，不动 modules 段。 */
  private applyPresetRpc(args: unknown[]): unknown {
    const requested = args[0];
    const token = args[1];
    if (!isPresetName(requested)) throw new Error(`未知预设：${JSON.stringify(requested)}`);
    if (typeof token !== 'string' || token === '') {
      throw new Error('applyPreset 需要 previewPreset 发出的一次性令牌：先预览再确认');
    }
    return this.writePanel((pack) => {
      this.assertPresetSupported(pack);
      const preview = this.presetPreview;
      if (
        preview === undefined ||
        preview.packId !== pack.playbook.id ||
        preview.packVersion !== pack.playbook.version ||
        preview.preset !== requested ||
        preview.token !== token
      ) {
        throw new Error('预览令牌不匹配（或已用过、包已升级）：请重新预览这个预设');
      }
      this.presetPreview = undefined;
      // 当前预设或包内容变了就得重算。
      if (this.presetOf(pack) !== preview.from || this.packContentHash(pack) !== preview.hash) {
        throw new Error('预览之后预设或包内容已经变了：请重新预览这个预设');
      }
      if (this.clock.wallNow().getTime() >= preview.expiresAt) {
        throw new Error('预览已过期：请重新预览');
      }
      const current = this.presetEffects(pack, requested);
      if (sha256(stableJson(current)) !== preview.effectsHash) {
        throw new Error('模块开关或语感设置改变了切换效果，请重新预览这个预设');
      }
      const before = current.from;
      this.ledger.setPanelValues(pack.playbook.id, { preset: requested }, this.clock.wallNow());
      this.presetUndo = {
        packId: pack.playbook.id,
        preset: before,
        to: requested,
        at: this.clock.wallNow().toISOString(),
      };
      return {
        preset: requested,
        previous: before,
        saved: true,
        undoAvailable: true,
        text: `已切换到预设「${PRESET_TITLES[requested]}」（原「${PRESET_TITLES[before]}」）；独立开关未改，可撤销。`,
      };
    });
  }

  /** 撤销上一次预设切换：恢复切换前的预设值；开关本来就没动。 */
  private undoPresetRpc(): unknown {
    return this.writePanel((pack) => {
      this.assertPresetSupported(pack);
      const undo = this.presetUndo;
      if (undo === undefined || undo.packId !== pack.playbook.id) {
        throw new Error('没有可撤销的预设切换（撤销只在本次启用期内有效）');
      }
      // 别的写入（旧档导入、恢复默认）改过预设：这次撤销已经不是「回到上一步」。
      if (this.presetOf(pack) !== undo.to) {
        this.presetUndo = undefined;
        throw new Error('预设在这之后被别的操作改过：撤销已失效，请直接在面板选预设');
      }
      this.ledger.setPanelValues(pack.playbook.id, { preset: undo.preset }, this.clock.wallNow());
      this.presetUndo = undefined;
      return {
        preset: undo.preset,
        undone: true,
        text: `已撤销：回到预设「${PRESET_TITLES[undo.preset]}」。`,
      };
    });
  }

  /**
   * 凭据字段（#124）：面板填写/清除。接受声明过的 credential 键与非空字符串；
   * 回执只含配置状态，值永不回显。声明模块凭 B 级授权经 context.credential 读取。
   */
  private setCredentialRpc(args: unknown[]): unknown {
    return this.writePanel((pack) => {
      const input = args[0];
      if (!isRecord(input)) throw new Error('setCredential 只接受一个对象参数');
      const key = input['key'];
      if (typeof key !== 'string' || this.panelDocumentOf(pack).specs[key]?.type !== 'credential') {
        throw new Error(`未声明的凭据键：${JSON.stringify(key)}`);
      }
      const value = input['value'];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error('凭据必须是非空字符串');
      }
      const { notice } = this.writeCredential(pack.playbook.id, key, value);
      return { key, configured: true, saved: true, text: `凭据已保存（不回显）。${notice}` };
    });
  }

  /** 清除一条凭据（恢复未配置）。 */
  private clearCredentialRpc(args: unknown[]): unknown {
    return this.writePanel((pack) => {
      const input = args[0];
      const key = isRecord(input) ? input['key'] : args[0];
      if (typeof key !== 'string' || this.panelDocumentOf(pack).specs[key]?.type !== 'credential') {
        throw new Error(`未声明的凭据键：${JSON.stringify(key)}`);
      }
      const { removed, notice } = this.writeCredential(pack.playbook.id, key, null);
      return { key, configured: false, removed, text: `凭据已清除。${notice}` };
    });
  }

  /** 面板偏好写入：只接受声明的键与合法值；保存后立即重算前缀与挂载。 */
  private setPanelValueRpc(args: unknown[]): unknown {
    return this.writePanel((pack) => {
      const input = args[0];
      if (!isRecord(input)) throw new Error('setPanelValue 只接受一个对象参数');
      const key = input['key'];
      if (!isPanelSettingKey(key)) {
        throw new Error(`未知的面板键：${JSON.stringify(key)}（可用：${PANEL_SETTING_KEYS.join('、')}）`);
      }
      if (key === 'preset') {
        throw new Error('预设必须走「预览 → 确认」：用 previewPreset 再 applyPreset，不能直接写');
      }
      const value = normalizePanelSetting(key, input['value']);
      this.ledger.setPanelValues(pack.playbook.id, { [key]: value }, this.clock.wallNow());
      return { key, value, saved: true, text: `${key} 已保存。` };
    });
  }

  /** 单项恢复默认：删掉显式值，回到 fields.yaml 的 default。 */
  private resetPanelValueRpc(args: unknown[]): unknown {
    const key = args[0];
    if (!isPanelSettingKey(key)) {
      throw new Error(`未知的面板键：${JSON.stringify(key)}（可用：${PANEL_SETTING_KEYS.join('、')}）`);
    }
    return this.writePanel((pack) => {
      if (key === 'preset') this.assertPresetSupported(pack);
      // 撤销快照要记「删之前」的预设；但只在真的删掉之后才登记，没写成功就不能假装可撤销。
      const before = key === 'preset' ? this.presetOf(pack) : undefined;
      const removed = this.ledger.clearPanelValue(pack.playbook.id, key, this.clock.wallNow());
      if (removed && before !== undefined) {
        this.presetUndo = {
          packId: pack.playbook.id,
          preset: before,
          to: PANEL_SETTINGS_DEFAULTS.preset,
          at: this.clock.wallNow().toISOString(),
        };
      }
      // 恢复默认也是一次预设变化：旧预览的差异与令牌立即作废。
      if (key === 'preset') this.presetPreview = undefined;
      return {
        key,
        value: PANEL_SETTINGS_DEFAULTS[key],
        removed,
        saved: true,
        text: `${key} 已恢复默认（${JSON.stringify(PANEL_SETTINGS_DEFAULTS[key])}）。`,
      };
    });
  }

  /**
   * 脚本包隔离级别：当前包的内容哈希、保存过的选择与三级选项。
   * 只读；没有任何包时 pack 为 null。
   */
  private isolationSnapshotRpc() {
    const pack = this.packState.ok ? this.packState.pack : undefined;
    if (pack === undefined) return { pack: null, options: ISOLATION_OPTIONS };
    const hash = this.packContentHash(pack);
    const runnable = this.hasPackCode(pack);
    return {
      pack: { id: pack.playbook.id, version: pack.playbook.version, hash },
      runnable,
      choice: runnable
        ? this.isolationStore().lookup(pack.playbook.id, hash)
        : { level: DEFAULT_ISOLATION_LEVEL, needsPrompt: false, changed: false },
      options: ISOLATION_OPTIONS,
      // 最近一次模块代码运行记录：block 不加载，未确认级别也不加载。
      codeRuns: this.codeBatch?.runs ?? [],
    };
  }

  /**
   * 模块受审代码的唯一执行点：在包启用（start）与用户确认隔离级别之后运行。
   * - 只走 runReviewed；隔离级别决定 worker / subprocess / block；
   * - block 不加载任何代码；
   * - 没有保存过隔离选择（needsPrompt）时不运行，等用户在面板确认；
   * - 传给包代码的只有该模块 reads 解析出的只读面板值。
   *
   * 启用判据与挂载计划是同一份（moduleDisabledReason → moduleEnabled）：停用的模块
   * 不加载代码，台账读不了时同样不加载（fail-closed）。重新启用**不自动重新加载**：
   * 已经加载过的代码是一次性运行，下一次 start 或用户在面板保存隔离级别时才按新状态
   * 再跑一次（见 setIsolationRpc）。
   */
  private async runPackModuleCode(): Promise<void> {
    this.codeBatch = undefined;
    const pack = this.packState.ok ? this.packState.pack : undefined;
    if (pack === undefined) {
      // 没有挂载的包：按换包 / 停用处理，销毁全部常驻实例并清掉台账（写权不在时跳过写盘）。
      this.tryClearAllResidents();
      this.disposeAllResidents();
      return;
    }
    const withCode = pack.modules.filter((module) => module.code !== undefined);
    if (withCode.length === 0) {
      // 没有带代码的模块：常驻台账与实例一并清空（换包 / 停用即销毁）。
      this.tryClearAllResidents();
      this.disposeAllResidents();
      return;
    }

    const packId = pack.playbook.id;
    const hash = this.packContentHash(pack);
    const batch = { hash, runs: [] as ModuleCodeRun[] };
    this.codeBatch = batch;
    const store = this.isolationStore();
    const files = manifestEntriesOf([...pack.files].map(([path, text]) => ({ path, text })));
    const defaults = panelDefaults(pack.files, pack.playbook.panel);
    const preset = this.presetOf(pack);
    // 换包或包内容变化：其余包的常驻记录、计时器与实例全部销毁（换包即销毁）。
    try {
      this.residentStore.retainOnly(packId, hash);
    } catch {
      // 写权不在本世界：不写台账；照常按当前包继续（实例建立时会再核写权）。
    }
    for (const [key, handle] of [...this.residents]) {
      if (!key.startsWith(`${packId}\u0000${hash}\u0000`)) {
        handle.destroy();
        this.residents.delete(key);
      }
    }
    const runs: ModuleCodeRun[] = [];
    for (const module of withCode) {
      // 上一次 await 期间用户可能已经换包、停用或重选级别。旧批次不再启动下一个模块。
      if (batch !== this.codeBatch) return;
      const lookup = store.lookup(packId, hash);
      const file = module.code ?? '';
      const dropResident = (): void => {
        this.destroyResidentModule(packId, hash, module.id);
      };
      // 模型与联网（#124）：声明了能力但用户尚未显式允许 → 默认阻断，不加载代码。
      const consent = this.capabilityConsentFor(pack, module, hash);
      if (consent.blockedReason !== undefined) {
        dropResident();
        runs.push({
          moduleId: module.id,
          file,
          level: lookup.level,
          ran: false,
          reason: `${consent.blockedReason}：不加载代码（在授权面板显式允许后，下一次 start 或保存隔离级别/能力时再运行）`,
          notice: isolationNotice(lookup.level),
        });
        continue;
      }
      // 与挂载计划同一个启用判据：停用（或台账不可读）就不进入加载流程。
      const disabled = this.moduleDisabledReason(pack, module, defaults, preset);
      if (disabled !== undefined) {
        dropResident();
        runs.push({
          moduleId: module.id,
          file,
          level: lookup.level,
          ran: false,
          reason: `${disabled}：不加载代码（重新启用后不自动加载，下一次 start 或保存隔离级别时再运行）`,
          notice: isolationNotice(lookup.level),
        });
        continue;
      }
      if (lookup.needsPrompt) {
        dropResident();
        runs.push({
          moduleId: module.id,
          file,
          level: lookup.level,
          ran: false,
          reason: '等待用户在面板确认隔离级别：未确认前不加载代码',
          notice: isolationNotice(lookup.level),
        });
        continue;
      }
      const resolved = resolveReviewedEntry(pack.dir, file, { kind: 'code' });
      if (!resolved.ok) {
        dropResident();
        runs.push({
          moduleId: module.id,
          file,
          level: lookup.level,
          ran: false,
          reason: resolved.reason,
          notice: isolationNotice(lookup.level),
        });
        continue;
      }
      const runMode = this.runModeOf(pack, module, hash);
      if (runMode === 'resident') {
        const result = await this.establishResident(
          pack,
          module,
          hash,
          lookup.level,
          resolved.entry,
          files,
          batch,
        );
        if (batch !== this.codeBatch) return;
        runs.push({
          moduleId: module.id,
          file,
          level: lookup.level,
          ran: result.ran,
          ...(result.ran ? {} : { reason: result.reason }),
          notice: result.notice,
          ...(result.ran ? { output: result.output } : {}),
          runMode: 'resident',
        });
      } else {
        this.destroyResidentModule(packId, hash, module.id);
        const result = await runReviewed({
          level: lookup.level,
          entry: resolved.entry,
          packDir: pack.dir,
          files,
          context: reviewedContext(this.panelReadsOf(pack, module) ?? {}),
        });
        if (batch !== this.codeBatch) return;
        runs.push({
          moduleId: module.id,
          file,
          level: lookup.level,
          ran: result.ran,
          ...(result.ran ? {} : { reason: result.reason }),
          notice: result.notice,
          ...(result.ran ? { output: result.output } : {}),
          runMode: 'once',
        });
      }
    }
    batch.runs = runs;
  }

  /* ── 常驻实例与常驻计时器（#124 / #75 §3） ─────────────────────── */

  private residentKey(packId: string, hash: string, moduleId: string): string {
    return `${packId}\u0000${hash}\u0000${moduleId}`;
  }

  /** 未声明 run 时按入口代码是否引用常驻计时器端口判定（用了按常驻，否则一次性）。 */
  private moduleReferencesTimers(pack: LoadedPack, module: ModuleManifest): boolean {
    if (module.code === undefined) return false;
    const source = pack.files.get(module.code);
    if (source === undefined) return false;
    // 判定的单一来源在 schema（安装预览的常驻警告与这里共用同一条正则）。
    return entryReferencesTimers(source);
  }

  private runModeOf(pack: LoadedPack, module: ModuleManifest, hash: string): 'once' | 'resident' {
    if (module.run === 'once') return 'once';
    if (module.run === 'resident') return 'resident';
    if (module.code === undefined) return 'once';
    if (this.residentStore.isResident(pack.playbook.id, hash, module.id)) return 'resident';
    return this.moduleReferencesTimers(pack, module) ? 'resident' : 'once';
  }

  /**
   * 组装一次调用 / 常驻实例可用的端口运行时：联网 / 模型只在声明且获准时挂载；
   * 常驻计时器只给常驻模式（options.timers）。计量写入用量台账。
   */
  private buildPortRuntime(
    pack: LoadedPack,
    module: ModuleManifest,
    hash: string,
    options: {
      readonly timers: boolean;
      readonly noteNetwork?: () => string | undefined;
    },
  ): CapabilityPortRuntime | undefined {
    const packId = pack.playbook.id;
    const consent = this.capabilityConsentFor(pack, module, hash);
    const noteNetwork = options.noteNetwork;
    const capabilityFetch: FetchPort = (url, init) => {
      const over = noteNetwork?.();
      if (over !== undefined) throw new Error(over);
      return this.fetchPort(url, init);
    };
    const network =
      consent.declaredNetwork && consent.allowedNetwork
        ? {
            hosts: module.network ?? [],
            fetch: capabilityFetch,
            ...(this.opts.resolveHost === undefined ? {} : { resolve: this.opts.resolveHost }),
            blocklist: mergeBlocklist(this.opts.cfg.networkBlocklist),
          }
        : undefined;
    const model =
      consent.declaredModel && consent.allowedModel
        ? { cognition: () => this.host?.cognition }
        : undefined;
    const timers = options.timers
      ? {
          set: async (id: string, everyMs: number): Promise<unknown> =>
            this.residentStore.setTimer(packId, hash, module.id, id, everyMs, this.clock.wallNow().getTime()),
          cancel: async (id: string): Promise<unknown> =>
            this.residentStore.cancelTimer(packId, hash, module.id, id),
          list: async (): Promise<unknown> => this.residentStore.listTimers(packId, hash, module.id),
        }
      : undefined;
    if (network === undefined && model === undefined && timers === undefined) return undefined;
    return createCapabilityPortRuntime({
      ...(network === undefined ? {} : { network }),
      ...(model === undefined ? {} : { model }),
      ...(timers === undefined ? {} : { timers }),
      // 每次派发前重读当前允许：运行中途撤销后，后续调用不得再发出。
      consent: (port) => {
        const latest = this.capabilityStore().lookup(packId, hash);
        return port === 'network' ? latest.network : latest.model;
      },
      onUsage: (delta) => {
        try {
          this.capabilityUsage.add(packId, delta);
        } catch {
          // 用量台账写失败不影响工具结果。
        }
      },
    });
  }

  private portsOfRuntime(runtime: CapabilityPortRuntime | undefined): ReviewedPorts | undefined {
    if (runtime === undefined) return undefined;
    const { network, model, timers } = runtime.spec;
    if (!network && !model && !timers) return undefined;
    return { network, model, timers, call: runtime.call };
  }

  /**
   * 建立常驻实例并调用一次 run({panel}) 作为启用检查：
   * - declared `run: resident`、入口引用常驻端口、或台账已有常驻记录 → 保留实例；
   * - 否则销毁（按一次性模块处理，工具调用每次新建执行环境）。
   * 实例在停用 / 换包 / 崩溃 / 超时 / 取消时销毁并清掉该模块的计时器（重启重新来）。
   */
  private async establishResident(
    pack: LoadedPack,
    module: ModuleManifest,
    hash: string,
    level: 'worker' | 'subprocess' | 'block',
    entry: ResolvedEntry,
    files: readonly FileManifestEntry[],
    batchRef: { readonly hash: string; readonly runs: ModuleCodeRun[] },
  ): Promise<RunReviewedResult> {
    const packId = pack.playbook.id;
    const moduleId = module.id;
    this.disposeResident(this.residentKey(packId, hash, moduleId));
    const notice = isolationNotice(level);
    if (level === 'block') {
      this.tryClearResidentModule(packId, hash, moduleId);
      return { ran: false, reason: '隔离级别为阻断：不加载常驻实例', notice };
    }
    const runtime = this.buildPortRuntime(pack, module, hash, {
      timers: true,
      // 后台启用的联网与工具调用同样有每次 8 次上限；用独立预算，不重置在途工具调用的计数。
      noteNetwork: this.backgroundNetworkBudget(),
    });
    const ports = this.portsOfRuntime(runtime);
    const started = startResidentSandbox({ level, entry, packDir: pack.dir, files });
    if (!started.ok) {
      this.tryClearResidentModule(packId, hash, moduleId);
      return { ran: false, reason: started.reason, notice: started.notice };
    }
    const sandbox = started.sandbox;
    this.startingResidents.add(sandbox);
    let result: RunReviewedResult;
    try {
      result = await sandbox.invoke({
        context: reviewedContext(this.panelReadsOf(pack, module) ?? {}),
        ...(ports === undefined ? {} : { ports }),
      });
    } catch (error) {
      sandbox.destroy();
      this.tryClearResidentModule(packId, hash, moduleId);
      return { ran: false, reason: `常驻实例调用失败：${messageOf(error)}`, notice };
    } finally {
      this.startingResidents.delete(sandbox);
    }
    if (this.codeBatch !== batchRef) {
      // 被更新的启动取代或世界已 stop：旧启动不得清理共享台账（新启动或跨重启还要用）。
      sandbox.destroy();
      return result;
    }
    if (!sandbox.alive) {
      sandbox.destroy();
      this.tryClearResidentModule(packId, hash, moduleId);
      return result;
    }
    const declaredResident = module.run === 'resident';
    const referenced = module.run === undefined && this.moduleReferencesTimers(pack, module);
    const previouslyResident = this.residentStore.isResident(packId, hash, moduleId);
    const keep = declaredResident || referenced || previouslyResident;
    if (!keep) {
      sandbox.destroy();
      this.tryClearResidentModule(packId, hash, moduleId);
      return result;
    }
    if (!previouslyResident) {
      try {
        this.residentStore.markResident(packId, hash, moduleId);
      } catch (error) {
        sandbox.destroy();
        return { ran: false, reason: `常驻台账写入被拒：${messageOf(error)}`, notice };
      }
    }
    this.residents.set(this.residentKey(packId, hash, moduleId), sandbox);
    return result;
  }

  /** 工具调用走常驻实例：同一实例复用模块级内存；实例缺失 / 已销毁按执行前确定失败。 */
  private async invokeResident(
    pack: LoadedPack,
    module: ModuleManifest,
    options: RunReviewedOptions,
  ): Promise<RunReviewedResult> {
    const packId = pack.playbook.id;
    const hash = this.packContentHash(pack);
    const key = this.residentKey(packId, hash, module.id);
    const handle = this.residents.get(key);
    if (handle === undefined || !handle.alive) {
      if (handle !== undefined) this.destroyResidentModule(packId, hash, module.id);
      return {
        ran: false,
        reason: '常驻实例未建立或已销毁：等待下一次启动或保存隔离级别时重新建立',
        notice: isolationNotice(options.level),
        notStarted: true,
      };
    }
    if (handle.level !== options.level) {
      this.destroyResidentModule(packId, hash, module.id);
      return {
        ran: false,
        reason: '隔离级别已变化：常驻实例已销毁，等待下一次启动或保存隔离级别时重新建立',
        notice: isolationNotice(options.level),
        notStarted: true,
      };
    }
    const result = await handle.invoke({
      context: options.context,
      ...(options.dataPort === undefined ? {} : { dataPort: options.dataPort }),
      ...(options.ports === undefined ? {} : { ports: options.ports }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    // 只有本次调用自己导致实例销毁（超时 / 取消 / 超限 / 崩溃：map 中仍登记着该实例）时才清台账；
    // stop() 与重建销毁的实例同样会 alive=false，但那是外部销毁——计时器台账跨重启保留（#159 P1）。
    if (!handle.alive && this.residents.get(key) === handle) {
      this.destroyResidentModule(packId, hash, module.id);
    }
    return result;
  }

  private disposeResident(key: string): void {
    const handle = this.residents.get(key);
    if (handle === undefined) return;
    handle.destroy();
    this.residents.delete(key);
  }

  private disposeAllResidents(): void {
    for (const handle of this.residents.values()) handle.destroy();
    this.residents.clear();
    for (const handle of this.startingResidents) handle.destroy();
    this.startingResidents.clear();
  }

  /** 后台一次调用（启用检查 / 单次计时器触发）的联网预算：与工具调用同上限，互不重置计数。 */
  private backgroundNetworkBudget(): () => string | undefined {
    let count = 0;
    return () => {
      count += 1;
      return count > COMPOSITION_LIMITS.maxNetworkCalls
        ? `常驻后台联网次数超过壳上限 ${COMPOSITION_LIMITS.maxNetworkCalls}`
        : undefined;
    };
  }

  private tryClearResidentModule(packId: string, hash: string, moduleId: string): void {
    try {
      this.residentStore.clearModule(packId, hash, moduleId);
    } catch {
      // 写权不在本世界：后台清理不得抛出，也不覆盖台账。
    }
  }

  private tryClearAllResidents(): void {
    try {
      this.residentStore.clearAll();
    } catch {
      // 写权不在本世界：后台清理不得抛出。
    }
  }

  private destroyResidentModule(packId: string, hash: string, moduleId: string): void {
    this.disposeResident(this.residentKey(packId, hash, moduleId));
    this.tryClearResidentModule(packId, hash, moduleId);
  }

  /**
   * 触发到期的常驻计时器（由 refresh 的非阻塞调用驱动；也可直接 await 用于测试）。
   * 串行不重入；每轮触发一个到期计时器并推进其 nextAt（错过多次只补一次）。
   */
  tickResidents(): Promise<void> {
    if (this.residentTickRunning !== undefined) return this.residentTickRunning;
    const running = this.processDueResidentTimers()
      .catch((error) => {
        this.host?.log.warn(`人味·重制：常驻计时器求值失败：${messageOf(error)}`);
      })
      .finally(() => {
        if (this.residentTickRunning === running) this.residentTickRunning = undefined;
      });
    this.residentTickRunning = running;
    return running;
  }

  private residentFireBlockedReason(
    pack: LoadedPack,
    module: ModuleManifest,
    hash: string,
    handle: ResidentSandboxHandle,
    defaults: ReadonlyMap<string, unknown>,
    preset: PresetName,
  ): string | undefined {
    if (!this.packState.ok || this.packContentHash(this.packState.pack) !== hash) return '包或内容已变化';
    const lookup = this.isolationStore().lookup(pack.playbook.id, hash);
    if (lookup.level === 'block' || lookup.needsPrompt) return '当前隔离级别为阻断或未确认';
    if (lookup.level !== handle.level) return '隔离级别已变化';
    const consent = this.capabilityConsentFor(pack, module, hash);
    if (consent.blockedReason !== undefined) return consent.blockedReason;
    const disabled = this.moduleDisabledReason(pack, module, defaults, preset);
    if (disabled !== undefined) return disabled;
    return undefined;
  }

  private async processDueResidentTimers(): Promise<void> {
    for (;;) {
      // 写权不在本世界：后台不触发计时器、不写台账，等写权恢复后再继续。
      if (this.writerBlocked('resident') !== undefined) return;
      const pack = this.packState.ok ? this.packState.pack : undefined;
      if (pack === undefined) {
        // 没有挂载的包：按换包 / 停用处理，销毁全部常驻实例并清掉台账。
        this.tryClearAllResidents();
        this.disposeAllResidents();
        return;
      }
      const packId = pack.playbook.id;
      const hash = this.packContentHash(pack);
      try {
        this.residentStore.retainOnly(packId, hash);
      } catch {
        return;
      }
      for (const [key, handle] of [...this.residents]) {
        if (!key.startsWith(`${packId}\u0000${hash}\u0000`)) {
          handle.destroy();
          this.residents.delete(key);
        }
      }
      const nowMs = this.clock.wallNow().getTime();
      const defaults = panelDefaults(pack.files, pack.playbook.panel);
      const preset = this.presetOf(pack);
      let fired = false;
      // 先核对每个常驻实例的现行资格：停用、撤销能力 / 隔离或打包变化即销毁实例与计时器。
      for (const module of pack.modules) {
        if (module.code === undefined) continue;
        const key = this.residentKey(packId, hash, module.id);
        const handle = this.residents.get(key);
        if (handle === undefined) continue;
        const blocked = this.residentFireBlockedReason(pack, module, hash, handle, defaults, preset);
        if (blocked !== undefined) {
          this.destroyResidentModule(packId, hash, module.id);
          this.host?.log.warn(`人味·重制：常驻模块 ${module.id} 已销毁（${blocked}），计时器一并清除`);
          fired = true;
        }
      }
      if (fired) continue;
      for (const module of pack.modules) {
        if (module.code === undefined) continue;
        const key = this.residentKey(packId, hash, module.id);
        const handle = this.residents.get(key);
        if (handle === undefined) continue;
        const due = this.residentStore
          .listTimers(packId, hash, module.id)
          .filter((timer) => timer.nextAt <= nowMs)
          .sort((a, b) => a.nextAt - b.nextAt || a.id.localeCompare(b.id))[0];
        if (due === undefined) continue;
        const blocked = this.residentFireBlockedReason(pack, module, hash, handle, defaults, preset);
        if (blocked !== undefined) {
          this.destroyResidentModule(packId, hash, module.id);
          this.host?.log.warn(
            `人味·重制：常驻模块 ${module.id} 的计时器 ${due.id} 未触发（${blocked}），常驻实例与计时器已销毁`,
          );
          fired = true;
          break;
        }
        const runtime = this.buildPortRuntime(pack, module, hash, {
          timers: true,
          noteNetwork: this.backgroundNetworkBudget(),
        });
        const ports = this.portsOfRuntime(runtime);
        const timeoutMs = effectivePackTimeoutMs({
          userMs: this.packCodeTimeoutMs(),
          ...(module.recommendedTimeoutMs === undefined
            ? {}
            : { recommendedMs: module.recommendedTimeoutMs }),
        });
        let result: RunReviewedResult;
        try {
          const base = reviewedContext(this.panelReadsOf(pack, module) ?? {});
          result = await handle.invoke({
            context: { ...base, timer: { id: due.id } },
            ...(ports === undefined ? {} : { ports }),
            timeoutMs,
            // 排队轮到真正开始前再核一次资格与写权（可能在队列里等过一段）。
            beforeStart: () => {
              const blockedNow = this.residentFireBlockedReason(
                pack,
                module,
                hash,
                handle,
                panelDefaults(pack.files, pack.playbook.panel),
                this.presetOf(pack),
              );
              if (blockedNow !== undefined) return `常驻计时器未启动：${blockedNow}`;
              const gate = this.writerBlocked('resident');
              if (gate !== undefined) return `常驻计时器未启动：写权不在本世界（${gate}）`;
              return undefined;
            },
          });
        } catch (error) {
          result = { ran: false, reason: `常驻计时器调用失败：${messageOf(error)}`, notice: isolationNotice(handle.level) };
        }
        // 等待期间可能已停止世界、替换凭据或重建实例。旧回调不能清理或推进保留的计时器。
        if (this.host === undefined || this.residents.get(key) !== handle) return;
        if (!handle.alive) {
          this.destroyResidentModule(packId, hash, module.id);
          this.host?.log.warn(
            `人味·重制：常驻模块 ${module.id} 在计时器 ${due.id} 运行时被销毁${result.ran ? '' : `：${result.reason}`}`,
          );
          fired = true;
          break;
        }
        if (!result.ran) {
          this.host?.log.warn(`人味·重制：常驻模块 ${module.id} 的计时器 ${due.id} 运行失败：${result.reason}`);
        }
        // 回调可能已经改了同一个计时器（set 新周期）或取消它：只推进仍然是触发时那一条的登记。
        const current = this.residentStore
          .listTimers(packId, hash, module.id)
          .find((timer) => timer.id === due.id);
        if (current !== undefined && current.everyMs === due.everyMs && current.nextAt === due.nextAt) {
          const afterMs = this.clock.wallNow().getTime();
          const steps = Math.max(1, Math.floor((afterMs - due.nextAt) / due.everyMs) + 1);
          try {
            this.residentStore.advanceTimer(packId, hash, module.id, due.id, due.nextAt + steps * due.everyMs);
          } catch {
            return;
          }
        }
        fired = true;
        break;
      }
      if (!fired) return;
    }
  }

  /**
   * 包自带工具（implementation: pack.run）：实现就是本模块 code 入口的 run 导出。
   * 预审表里没有这个 id，所以只有模块声明了 code 才成立；否则仍按「实现未登记」拒绝。
   *
   * 工具说明取 input.description（JSON Schema 形状）；没写就说清它跑哪份代码。
   * 隔离选择每次调用重查，不缓存：用户可能在确认授权期间改了级别。
   */
  private packCodeRuntime(
    pack: LoadedPack,
    module: ModuleManifest,
    binding: ToolBinding,
    runtime?: PackCodeCall,
  ): RegisteredImplementation | undefined {
    if (binding.implementation !== PACK_IMPLEMENTATION) return undefined;
    const codeFile = module.code;
    if (codeFile === undefined) return undefined;
    const described = binding.input?.['description'];
    const sdk = runtime === undefined ? undefined : this.packCodeSdkPorts(pack, module, binding, runtime);
    // 凭据交付（#124/#75）：读取需 B 级授权（credential.read.<模块>），由调用级别与
    // 工具声明核对；未授权时 preflight 确定失败，凭据不进上下文。
    const credentialKeys = module.credentials ?? [];
    const credentialAllowed =
      credentialKeys.length === 0 ||
      (runtime !== undefined &&
        permissionCovered(binding.permissions, credentialReadPermission(module.id)) &&
        LEVEL_POLICY[runtime.level].rank >= LEVEL_POLICY.B.rank);
    const credentialSupply =
      credentialKeys.length === 0
        ? undefined
        : {
            keys: credentialKeys,
            allowed: credentialAllowed,
            reason: `未授权：凭据读取需要 ${credentialReadPermission(module.id)}（B 级，授权面板确认一次，启用期内有效）`,
            read: () =>
              Object.fromEntries(
                credentialKeys
                  .map((key) => [key, this.credentialStore.get(pack.playbook.id, key)] as const)
                  .filter((entry): entry is [string, string] => entry[1] !== undefined),
              ),
            // 回执脱敏用该包全部已配置凭据（#159 P1）：不只本次获准的键——撤销授权后
            // 模块内存里留存的旧值回显时也要被脱敏。
            redactValues: () =>
              Object.fromEntries(
                Object.keys(this.credentialStore.configuredKeys(pack.playbook.id))
                  .map((key) => [key, this.credentialStore.get(pack.playbook.id, key)] as const)
                  .filter((entry): entry is [string, string] => entry[1] !== undefined),
              ),
          };
    // 模型与联网（#124 / #75 §2）与常驻计时器（§3）：默认阻断；声明且允许 / 常驻时才挂载对应端口。
    const packId = pack.playbook.id;
    const contentHash = this.packContentHash(pack);
    const consent = this.capabilityConsentFor(pack, module, contentHash);
    const modelAvailable = this.host?.cognition !== undefined;
    const runMode = this.runModeOf(pack, module, contentHash);
    // 能力端口的联网请求与普通实现共用同一份调用期预算（每包最多 8 次），超限拒绝。
    const runtimePorts = this.buildPortRuntime(pack, module, contentHash, {
      timers: runMode === 'resident',
      ...(runtime?.noteNetwork === undefined ? {} : { noteNetwork: runtime.noteNetwork }),
    });
    return packCodeToolImplementation({
      toolId: binding.id,
      description:
        typeof described === 'string' && described !== ''
          ? described
          : `包自带实现：运行 ${codeFile}`,
      packDir: pack.dir,
      codeFile,
      files: manifestEntriesOf([...pack.files].map(([path, text]) => ({ path, text }))),
      panel: this.panelReadsOf(pack, module) ?? {},
      ...(credentialSupply === undefined ? {} : { credential: credentialSupply }),
      capabilities: {
        declaredNetwork: consent.declaredNetwork,
        declaredModel: consent.declaredModel,
        allowedNetwork: consent.allowedNetwork,
        allowedModel: consent.allowedModel,
        modelAvailable,
        ...(runtimePorts === undefined ? {} : { runtime: runtimePorts }),
      },
      limits: toolLimitsOf(module.toolLimits),
      isolation: () =>
        this.isolationStore().lookup(pack.playbook.id, this.packContentHash(pack)),
      timeout: {
        userMs: this.packCodeTimeoutMs(),
        ...(module.recommendedTimeoutMs === undefined
          ? {}
          : { recommendedMs: module.recommendedTimeoutMs }),
        ...(this.opts.hostRemainingMs === undefined
          ? {}
          : { hostRemainingMs: this.opts.hostRemainingMs }),
      },
      ...(runtime?.signal === undefined ? {} : { signal: runtime.signal }),
      ...(sdk === undefined ? {} : { sdk }),
      // 常驻模块（#124 / #75 §3）：工具调用交给同一常驻实例复用；一次性模块走 runReviewed。
      ...(runMode === 'resident'
        ? { runner: (options: RunReviewedOptions) => this.invokeResident(pack, module, options) }
        : {}),
    });
  }

  /** 用户设置的 pack.run 运行时限（毫秒，壳配置即时读取）；非法值退回默认 10 秒。 */
  private packCodeTimeoutMs(): number {
    const configured = this.opts.cfg.packCodeTimeoutMs;
    return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? Math.min(60_000, Math.max(100, Math.floor(configured)))
      : RUN_TIMEOUT_MS.defaultMs;
  }

  /**
   * #123 SDK 端口：runState 受控状态替换与每包 data 空间。
   * - 启动前读快照并核对读权限与作用域；启动后全量预检（值、权限、写权、范围、旧值版本、上限），
   *   再在写权闸内一次落盘；启动后任何失败抛 IndeterminateExecutionError（结果未知，不重试）。
   */
  private packCodeSdkPorts(
    pack: LoadedPack,
    module: ModuleManifest,
    binding: ToolBinding,
    runtime: PackCodeCall,
  ): PackCodeSdkPorts {
    const packId = pack.playbook.id;
    const moduleId = module.id;
    const runState = binding.runState;
    const rank = LEVEL_POLICY[runtime.level].rank;
    const canRead = permissionCovered(binding.permissions, dataReadPermission(moduleId)) && rank >= LEVEL_POLICY.A.rank;
    const canWrite = permissionCovered(binding.permissions, dataWritePermission(moduleId)) && rank >= LEVEL_POLICY.B.rank;
    const canDelete = permissionCovered(binding.permissions, dataDeletePermission(moduleId)) && rank >= LEVEL_POLICY.C.rank;
    // 提交比对用不经缓存的文件哈希（启动前从磁盘现读清单），不复用按 pack.files 身份缓存的 packContentHash。
    let diskHashAtStart = '';
    const manifestHashOfFiles = (files: ReadonlyMap<string, string>): string =>
      contentHashOf([...files].map(([path, text]) => ({ path, text })));
    let manifestHashAtStart = manifestHashOfFiles(pack.files);
    const retention = this.panelDocumentOf(pack).defaults.get('retentionDays');
    const guard = this.engineWriteGuard(runtime.signal);

    const dataSpace = new PackDataSpaceStore({
      rootDir: join(this.opts.dataDir, DATA_NAMESPACE, DATA_SPACE_DIR_NAME),
      packId,
      guard,
      ...(this.integrity === undefined ? {} : { integrity: this.integrity }),
    });
    const dataScope = runtime.facts.scope;
    const scopeDecide = (action: 'read' | 'write' | 'delete', at?: number): string | undefined => {
      const decision = runtime.dataPlane.decide(runtime.facts.scope, dataScope, action, {
        ...(at === undefined ? {} : { dataAt: at }),
      });
      return decision.allowed ? undefined : decision.reason;
    };

    const makeStateStore = (nowMs: number): DeclarativeStateStore =>
      new DeclarativeStateStore({
        packId,
        moduleId,
        declarations: module.state ?? [],
        state: new ModuleStateStore(this.stateRoot(), packId, moduleId, guard),
        request: runtime.facts.scope,
        dataPlane: runtime.dataPlane,
        ...(this.integrity === undefined ? {} : { integrity: this.integrity }),
        now: nowMs,
        ...(typeof retention === 'number' ? { retentionDays: retention } : {}),
        sources: [`runState:${binding.id}`],
        observer: (notice) => this.timeRules.observeStateWrite(notice),
      });

    let snapshot: Extract<ReturnType<typeof readRunStateSnapshot>, { ok: true }> | undefined;

    return {
      beforeRun: () => {
        try {
          diskHashAtStart = contentHashOf(readPackDirectory(pack.dir));
        } catch (error) {
          return {
            ok: false as const,
            reason: `读取包目录失败（未启动代码）：${error instanceof Error ? error.message : String(error)}`,
          };
        }
        manifestHashAtStart = manifestHashOfFiles(pack.files);
        let stateValue: { readonly value: unknown } | undefined;
        if (runState !== undefined) {
          if (
            !permissionCovered(binding.permissions, runStateReadPermission(moduleId)) ||
            rank < LEVEL_POLICY.A.rank
          ) {
            return { ok: false as const, reason: `未授权：runState 读取需要 ${runStateReadPermission(moduleId)}（A 级）` };
          }
          const snap = readRunStateSnapshot(makeStateStore(this.clock.wallNow().getTime()), runState);
          if (!snap.ok) return { ok: false as const, reason: snap.reason };
          snapshot = snap;
          stateValue = { value: snap.value };
        }

        const initialEntries: Array<{ key: string; value: unknown }> = [];
        if (canRead) {
          try {
            const ns = dataSpace.readScope(dataScope);
            for (const [key, record] of [...ns.records.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
              const denied = scopeDecide('read', record.at);
              if (denied === undefined) initialEntries.push({ key, value: record.value });
            }
          } catch (error) {
            return {
              ok: false as const,
              reason: `读取包 data 空间失败（未启动代码）：${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }

        return {
          ok: true as const,
          ...(stateValue === undefined ? {} : { stateValue }),
          dataPort: {
            canRead,
            canWrite,
            canDelete,
            permissions: {
              read: dataReadPermission(moduleId),
              write: dataWritePermission(moduleId),
              delete: dataDeletePermission(moduleId),
            },
            initialEntries,
            limits: SDK_DATA_LIMITS,
          },
        };
      },

      commit: ({ output, dataOps }) => {
        const nowMs = this.clock.wallNow().getTime();
        let proposal: ReturnType<typeof parseRunStateProposal> | undefined;
        let coercedValue: boolean | string | number | undefined;
        let coerceNote: string | undefined;

        if (runState !== undefined) {
          proposal = parseRunStateProposal(output);
          if (!proposal.ok) throw new IndeterminateExecutionError(`runState 提交被拒：${proposal.reason}`);
          if (proposal.kind === 'replace') {
            if (runState.access !== 'update') {
              throw new IndeterminateExecutionError('runState 提交被拒：access=read 的只读绑定不允许 replace');
            }
            // 此处先做声明覆盖与入口级别核对；写权与「提交时授权仍有效」在下方 willReplace 预检段统一复核。
            if (!permissionCovered(binding.permissions, runStateWritePermission(moduleId)) || rank < LEVEL_POLICY.B.rank) {
              throw new IndeterminateExecutionError(
                `runState 提交被拒：缺少 ${runStateWritePermission(moduleId)}（B 级）有效授权`,
              );
            }
            if (snapshot === undefined) throw new IndeterminateExecutionError('runState 缺少调用前快照');
            const coerced = coerceStateValue(snapshot.declaration, proposal.value);
            if (!coerced.ok) throw new IndeterminateExecutionError(`runState 提交被拒：${coerced.reason}`);
            coercedValue = coerced.value;
            coerceNote = coerced.note;
          }
        }

        const parsedOps = parseDataOps(dataOps);
        if (!parsedOps.ok) throw new IndeterminateExecutionError(`context.data 提交被拒：${parsedOps.reason}`);

        const willReplace = proposal !== undefined && proposal.ok && proposal.kind === 'replace';
        const hasDataOps = parsedOps.ops.length > 0;
        let plan: ReturnType<PackDataSpaceStore['planOps']> | undefined;

        // 只读 keep 和 data.get 也会交付内容，返回前与写入走相同的授权和范围复核。
        if (runState !== undefined || canRead || hasDataOps) {
          // ── 全量预检（未写盘，任何一项不过都不产生副作用） ──
          if (runtime.signal?.aborted === true) {
            throw new IndeterminateExecutionError('提交被拒：调用已中止，未写入状态或 data');
          }
          const writerReason = this.writerBlocked('implementation-write');
          if (writerReason !== undefined) {
            throw new IndeterminateExecutionError(`提交被拒（无写权）：${writerReason}`);
          }

          // 模型运行包代码的 C 级令牌已在启动前消费。它不能代替数据的 A/B 级授权。
          if (
            runtime.token === undefined ||
            (runtime.token.enablementId !== undefined && runtime.token.enablementId !== this.enablement.id())
          ) {
            throw new IndeterminateExecutionError('提交被拒：本次运行包代码的确认凭据无效或启用期已变化');
          }
          if (
            LEVEL_POLICY[runtime.level].standing &&
            !this.authorization.hasStandingGrant(runtime.toolRef, runtime.level, runtime.sessionId)
          ) {
            throw new IndeterminateExecutionError('提交被拒：本次调用的授权在运行期间已被撤销、过期或启用期已结束');
          }

          // 只查最初那一包、那一会话。后到的消息不能把本次写入转给另一位发言人。
          const turn = this.turns.get(this.turnKey(packId, runtime.sessionId));
          if (!sameConversation(runtime.facts, toolScope(packId, runtime.sessionId, turn))) {
            throw new IndeterminateExecutionError('提交被拒：运行期间谈话范围或工作场景发生变化');
          }

          // 解析当前挂载集合里的包与模块（不能拿闭包里旧的 pack 对象自比），并现算磁盘与清单哈希。
          const livePack = this.mounts.mounted.find((item) => item.playbook.id === packId);
          if (livePack === undefined || livePack.playbook.version !== pack.playbook.version) {
            throw new IndeterminateExecutionError('提交被拒：包已不在当前挂载集合中或包版本已变化');
          }
          const liveModule = livePack.modules.find((item) => item.id === moduleId);
          if (liveModule === undefined || this.moduleDisabledReason(livePack, liveModule) !== undefined) {
            throw new IndeterminateExecutionError('提交被拒：模块在当前挂载中已停用或不可用');
          }
          let liveDiskHash = '';
          try {
            liveDiskHash = contentHashOf(readPackDirectory(livePack.dir));
          } catch (error) {
            throw new IndeterminateExecutionError(`提交被拒：读取当前包目录哈希失败（${error instanceof Error ? error.message : String(error)}）`);
          }
          const liveManifestHash = manifestHashOfFiles(livePack.files);
          if (liveDiskHash !== diskHashAtStart || liveManifestHash !== manifestHashAtStart) {
            throw new IndeterminateExecutionError('提交被拒：包内容哈希在运行期间已变化（文件修改或包已重新装载）');
          }
          const isoNow = this.isolationStore().lookup(packId, liveManifestHash);
          if (isoNow.level === 'block' || isoNow.needsPrompt) {
            throw new IndeterminateExecutionError('提交被拒：隔离级别已变为阻断或待重新确认');
          }

          if (runState !== undefined) {
            // 时间戳精度是毫秒。面板可能在同一毫秒改值，必须同时比较实际读取的值。
            // 复用入口的可见性检查，期间删除、不可读或已失效的旧快照也不能再交付。
            const current = readRunStateSnapshot(makeStateStore(nowMs), runState);
            if (!current.ok) throw new IndeterminateExecutionError(`runState 复核失败：${current.reason}`);
            if (snapshot === undefined || current.version !== snapshot.version || current.value !== snapshot.value) {
              throw new IndeterminateExecutionError('runState 提交被拒：旧值版本已变化，不覆盖并发写入');
            }
          }

          if (hasDataOps) {
            try {
              const baseNs = dataSpace.readScope(dataScope);
              plan = dataSpace.planOps(baseNs, parsedOps.ops, {
                moduleId,
                now: nowMs,
                canWrite,
                canDelete,
                decide: (action, at) => scopeDecide(action, at),
              });
            } catch (error) {
              throw new IndeterminateExecutionError(`context.data 提交预检读取失败：${error instanceof Error ? error.message : String(error)}`);
            }
            if (!plan.ok) throw new IndeterminateExecutionError(`context.data 提交被拒：${plan.reason}`);
          }
        }

        // 两份存档各自写入。后一步失败时回报结果未知，不自动重放前一步。
        try {
          this.writeThrough('提交 runState / data', 'implementation-write', () => {
            if (willReplace && snapshot !== undefined && coercedValue !== undefined) {
              const nextAt = Math.max(nowMs, (snapshot.version ?? 0) + 1);
              makeStateStore(nextAt).write(snapshot.declaration, coercedValue, undefined, [`runState:${binding.id}`]);
            }
            if (hasDataOps && plan !== undefined && plan.ok) {
              dataSpace.saveScope(dataScope, plan.nextRecords);
            }
          });
        } catch (error) {
          throw new IndeterminateExecutionError(`写入失败（结果未知，不重试）：${error instanceof Error ? error.message : String(error)}`);
        }

        const dataSummary = plan !== undefined && plan.ok && hasDataOps
          ? `data 写入 ${plan.written} 项、删除 ${plan.deleted} 项`
          : undefined;

        if (runState !== undefined && proposal !== undefined && proposal.ok) {
          if (proposal.kind === 'replace') {
            const text = `状态 ${runState.name} 已更新为 ${JSON.stringify(coercedValue)}${coerceNote !== undefined ? `（${coerceNote}）` : ''}`;
            return { text, ...(dataSummary === undefined ? {} : { dataSummary }) };
          }
          return {
            text: proposal.text !== undefined && proposal.text !== '' ? proposal.text : `状态 ${runState.name} 保持不变`,
            ...(dataSummary === undefined ? {} : { dataSummary }),
          };
        }
        return { ...(dataSummary === undefined ? {} : { dataSummary }) };
      },
    };
  }

  private hasPackCode(pack: LoadedPack): boolean {
    return [...pack.files].some(([path, text]) => ['code', 'script'].includes(classifyFile(path, text)));
  }

  /**
   * 常驻计时器面板可见性（#159 P1-3）：列出全部常驻计时器（包 / 模块 / id / 周期 / 下次到点）。
   * 只读；后台自动运行的计划在这里全部可见，不依赖包当前是否挂载。
   */
  private residentTimersRpc() {
    return { timers: this.residentStore.snapshotTimers() };
  }

  /**
   * 一键清除常驻计时器（#159 P1-3）：面板删除指定包 / 模块 / id 的计时器。
   * 台账有签名与写权闸保护；清除后到点不再触发，常驻实例本身不受影响。
   */
  private clearResidentTimerRpc(args: unknown[]): unknown {
    const input = args[0];
    if (!isRecord(input)) throw new Error('clearResidentTimer 只接受一个对象参数');
    const packId = input['packId'];
    const moduleId = input['moduleId'];
    const id = input['id'];
    if (typeof packId !== 'string' || typeof moduleId !== 'string' || typeof id !== 'string') {
      throw new Error('clearResidentTimer 需要 { packId, moduleId, id } 三个字符串');
    }
    const pack = this.packState.ok ? this.packState.pack : undefined;
    if (pack === undefined || pack.playbook.id !== packId) {
      throw new Error(`包未挂载或不匹配：${packId}`);
    }
    const hash = this.packContentHash(pack);
    const removed = this.residentStore.cancelTimer(packId, hash, moduleId, id);
    return { packId, moduleId, id, removed };
  }

  /**
   * 模型与联网能力（#124 / #75 §2）：当前包的能力声明、用户允许状态、壳固定说明与上限。
   * 只读；没有任何包时 pack 为 null。声明了能力的模块默认阻断，显式允许后才生效。
   */
  private capabilitySnapshotRpc() {
    const pack = this.packState.ok ? this.packState.pack : undefined;
    const notices = { network: NETWORK_CAPABILITY_NOTICE, model: MODEL_CAPABILITY_NOTICE };
    const limits = {
      networkTimeoutMs: CAPABILITY_LIMITS.networkTimeoutMs,
      networkMaxResponseBytes: CAPABILITY_LIMITS.networkMaxResponseBytes,
      networkMaxRequestBytes: CAPABILITY_LIMITS.networkMaxRequestBytes,
      modelMaxCallsPerRun: CAPABILITY_LIMITS.modelMaxCallsPerRun,
      modelMaxRequestCharsPerRun: CAPABILITY_LIMITS.modelMaxRequestCharsPerRun,
      modelMaxResponseCharsPerRun: CAPABILITY_LIMITS.modelMaxResponseCharsPerRun,
    };
    if (pack === undefined) {
      return { pack: null, declarations: [], choice: null, notices, limits, usage: null, modelAvailable: false };
    }
    const hash = this.packContentHash(pack);
    const declarations = pack.modules
      .filter((module) => (module.network?.length ?? 0) > 0 || module.model === true)
      .map((module) => ({
        moduleId: module.id,
        ...(module.network === undefined || module.network.length === 0 ? {} : { network: module.network }),
        ...(module.model === true ? { model: true } : {}),
      }));
    const usage = this.capabilityUsage.get(pack.playbook.id) ?? {
      networkCalls: 0,
      modelCalls: 0,
      modelRequestChars: 0,
      modelResponseChars: 0,
    };
    return {
      pack: { id: pack.playbook.id, version: pack.playbook.version, hash },
      declarations,
      choice: this.capabilityStore().lookup(pack.playbook.id, hash),
      notices,
      limits,
      usage,
      modelAvailable: this.host?.cognition !== undefined,
    };
  }

  /**
   * 用户显式允许/撤销联网或模型能力：按「包 id + 内容哈希」保存，旧允许随哈希变化失效。
   * 保存后重跑一次模块代码检查（仍只给 panel，不挂载能力端口），并返回最新快照。
   */
  private async setCapabilitiesRpc(args: unknown[]): Promise<unknown> {
    const input = args[0];
    if (!isRecord(input)) throw new Error('setCapabilities 只接受一个对象参数');
    const allowRaw = input['allow'];
    if (!isRecord(allowRaw)) {
      throw new Error('setCapabilities 需要 allow 对象：{ network?: boolean, model?: boolean }');
    }
    const keys = Object.keys(allowRaw);
    if (keys.length === 0 || keys.some((key) => key !== 'network' && key !== 'model')) {
      throw new Error('allow 只接受 network 与 model 两个布尔开关');
    }
    const allow: { network?: boolean; model?: boolean } = {};
    for (const key of keys) {
      const value = allowRaw[key];
      if (typeof value !== 'boolean') throw new Error(`allow.${key} 必须是布尔值`);
      if (key === 'network') allow.network = value;
      else allow.model = value;
    }
    const pack = this.packState.ok ? this.packState.pack : undefined;
    if (pack === undefined) throw new Error('没有启用的包，无法保存能力允许');
    const hash = this.packContentHash(pack);
    // 保存可能改变模块加载与能力挂载，必须确认用户看到的就是这一份包。
    if (input['packId'] !== pack.playbook.id || input['hash'] !== hash) {
      throw new Error('无法确认当前包与面板显示的内容一致，请重新读取能力声明后再保存');
    }
    const blocked = this.writerBlocked('panel');
    if (blocked !== undefined) throw new Error(`能力允许保存被拒：${blocked}`);
    this.capabilityStore().choose(pack.playbook.id, hash, allow);
    await this.runPackModuleCode();
    const current = this.capabilitySnapshotRpc();
    if (current.pack?.hash !== hash) throw new Error('包或允许状态已变化，请重新读取能力声明');
    return { ...current, saved: true };
  }

  /**
   * 用户选择隔离级别：按包 id + 内容哈希保存。
   * 包内容一变，旧选择不再匹配，下次打开会重新询问（不继承旧确认）。
   * 保存后立即按新级别运行一次模块代码（这是用户的显式选择，不是后台自动执行）。
   */
  private async setIsolationRpc(args: unknown[]): Promise<unknown> {
    const input = args[0];
    if (!isRecord(input)) throw new Error('setIsolation 只接受一个对象参数');
    const level = input['level'];
    if (!isIsolationLevel(level)) throw new Error('隔离级别只能是 worker / subprocess / block');
    const pack = this.packState.ok ? this.packState.pack : undefined;
    if (pack === undefined) throw new Error('没有启用的包，无法保存隔离级别');
    if (!this.hasPackCode(pack)) {
      throw new Error('这个包没有代码或脚本，不需要隔离级别');
    }
    const blocked = this.writerBlocked('panel');
    if (blocked !== undefined) throw new Error(`隔离级别保存被拒：${blocked}`);
    const hash = this.packContentHash(pack);
    // 保存会立即尝试运行模块代码，必须确认用户看到的就是这一份包。
    if (input['packId'] !== pack.playbook.id || input['hash'] !== hash) {
      throw new Error('无法确认当前包与面板显示的内容一致，请重新读取隔离级别后再保存');
    }
    const store = this.isolationStore();
    store.choose(pack.playbook.id, hash, level);
    await this.runPackModuleCode();
    const current = this.isolationSnapshotRpc();
    if (current.pack?.hash !== hash || current.choice?.level !== level || current.choice.needsPrompt) {
      throw new Error('包或选择已变化，请重新读取隔离级别');
    }
    return { ...current, saved: true };
  }

  /* ── 自动流程运行包代码的事前明示（#122） ──────────────────────── */

  /**
   * 事前明示面板快照：当前包身份与内容哈希、隔离选择、已保存的明示、
   * pack.run 工具与权限、固定警示/免责文案（壳下发，作者不能改写）。
   * 只读；没有任何包时 pack 为 null。文案与判定都来自共享包同一份。
   */
  private flowConsentSnapshotRpc() {
    const pack = this.packState.ok ? this.packState.pack : undefined;
    const copy = FLOW_PACK_RUN_CONSENT_COPY;
    if (pack === undefined) {
      return {
        pack: null,
        runnable: false,
        isolation: null,
        consent: { granted: false, stale: false },
        canGrant: false,
        blockers: ['没有启用的包。'],
        tools: [],
        copy,
      };
    }
    const hash = this.packContentHash(pack);
    const runnable = this.hasPackCode(pack);
    const isolation = this.isolationStore().lookup(pack.playbook.id, hash);
    const consent = this.flowConsentStore().lookup(pack.playbook.id, hash);
    const authorValue = pack.playbook.author;
    const author = Array.isArray(authorValue) ? authorValue.join('、') : authorValue;
    const tools = pack.modules.flatMap((module) =>
      module.tools
        .filter((tool) => isToolBinding(tool) && tool.implementation === PACK_IMPLEMENTATION)
        .map((tool) => ({
          moduleId: module.id,
          toolId: tool.id,
          callers: [...tool.callers],
          flowCallable: toolCallableBy(tool, 'flow'),
          permissions: [...tool.permissions],
        })),
    );
    const blockers: string[] = [];
    if (!runnable) blockers.push('这个包没有代码或脚本，不需要事前明示。');
    const hasFlowTool = tools.some((tool) => tool.flowCallable);
    if (runnable && !hasFlowTool) {
      blockers.push('没有 callers 含 flow 的 pack.run 工具：自动流程不会调用这个包的代码。');
    }
    if (hasFlowTool) {
      if (isolation.level === 'worker') {
        blockers.push('隔离级别是 worker：自动流程禁用 worker 档，请先在「隔离级别」改选「子进程 + Node 权限模型」。');
      } else if (isolation.level === 'block' || isolation.needsPrompt) {
        blockers.push('隔离级别不是子进程档：自动流程只允许「子进程 + Node 权限模型」，请先在「隔离级别」选择并保存。');
      }
    }
    return {
      pack: {
        id: pack.playbook.id,
        version: pack.playbook.version,
        hash,
        ...(author === undefined || author === '' ? {} : { author }),
      },
      runnable,
      isolation: { level: isolation.level, needsPrompt: isolation.needsPrompt, changed: isolation.changed },
      consent,
      /** 当前能否做事前明示：有代码、有 callers 含 flow 的 pack.run、隔离档为子进程。 */
      canGrant: blockers.length === 0,
      blockers,
      tools,
      copy,
    };
  }

  /**
   * 保存或撤销自动流程运行包代码的事前明示（按包 id + 内容哈希）。
   * - granted=true：核对当前包与面板显示一致、前置条件满足后保存当前内容哈希；
   * - granted=false：随时可撤销（不要求前置条件仍满足）。
   * 写操作过写权闸；返回最新快照。事前明示不改变隔离级别，也不影响模型逐次确认。
   */
  private setFlowConsentRpc(args: unknown[]): unknown {
    const input = args[0];
    if (!isRecord(input)) throw new Error('setFlowConsent 只接受一个对象参数');
    const granted = input['granted'];
    if (typeof granted !== 'boolean') throw new Error('granted 必须是布尔值');
    const pack = this.packState.ok ? this.packState.pack : undefined;
    if (pack === undefined) throw new Error('没有启用的包，无法保存事前明示');
    const blocked = this.writerBlocked('panel');
    if (blocked !== undefined) throw new Error(`事前明示保存被拒：${blocked}`);
    const hash = this.packContentHash(pack);
    if (input['packId'] !== pack.playbook.id || input['hash'] !== hash) {
      throw new Error('无法确认当前包与面板显示的内容一致，请重新读取事前明示后再保存');
    }
    const store = this.flowConsentStore();
    if (granted) {
      if (!this.hasPackCode(pack)) throw new Error('这个包没有代码或脚本，不需要事前明示');
      const snapshot = this.flowConsentSnapshotRpc();
      if (!snapshot.canGrant) throw new Error(snapshot.blockers.join('；'));
      store.grant(pack.playbook.id, hash, this.clock.wallNow().toISOString());
    } else {
      // 撤销不要求当前包仍有代码或满足前置条件：包改成纯数据后旧记录仍要能清掉。
      store.revoke(pack.playbook.id);
    }
    return { ...this.flowConsentSnapshotRpc(), saved: true };
  }


  /* ── 包管理面板的授权与私人原话核对（#67） ───────────────────── */

  /**
   * 网址导入的 B 级授权：用授权服务的同一套判定与台账，不画「已授权」。
   * - 没有主包：没有可登记请求的包身份，直接拒绝；
   * - 已有 B 级常驻授权：放行（B 的范围是本次启用期）；
   * - 否则登记/复用一条待确认请求，返回 requestId，让用户去授权面板确认。
   * 只读时不登记：待确认队列本身也是写点。
   */
  private authorizeUrlImport(url: string): UrlImportAuthorization {
    const blocked = this.writerBlocked('panel');
    if (blocked !== undefined) return { ok: false, reason: `只读：${blocked}` };
    const pack = this.mounts.primary;
    if (pack === undefined) {
      return { ok: false, reason: '没有挂载主包，无法登记网址导入的 B 级授权请求；先启用一个包' };
    }
    const tool = this.urlImportToolRef(pack);
    // B 级范围是启用期，与会话无关。
    if (this.authorization.hasStandingGrant(tool, 'B', '')) return { ok: true };
    const decision = this.authorization.decide({
      tool,
      sessionId: '',
      level: 'B',
      reason: `从网址导入 Playbook 包（联网一次）：${url}`,
    });
    if (decision.state === 'authorized') return { ok: true };
    if (decision.state === 'pending' || decision.state === 'denied') {
      return {
        ok: false,
        reason:
          `网址导入需要 B 级授权：请在「授权」面板确认请求 ${decision.request.id} 后再预览` +
          `${decision.state === 'denied' ? '（上次被拒绝，可重新发起）' : ''}。`,
        requestId: decision.request.id,
      };
    }
    return { ok: false, reason: `无法登记 B 级授权请求：${decision.reason}` };
  }

  /** PackManager 的网址导入授权端口：只复核已有 B 级授权，不登记新请求。 */
  private authorizePackImport(request: PackImportAuthorizationRequest): PackImportAuthorization {
    void request;
    const pack = this.mounts.primary;
    if (pack === undefined) return { ok: false, reason: '没有挂载主包，无法核对 B 级授权' };
    return this.authorization.hasStandingGrant(this.urlImportToolRef(pack), 'B', '')
      ? { ok: true }
      : { ok: false, reason: '网址导入需要 B 级授权（尚未确认）' };
  }

  /** 包导入的授权载体：以当前主包身份登记 B 级请求（B 的范围仍是启用期）。 */
  private urlImportToolRef(pack: LoadedPack): ToolRef {
    return {
      pack: { id: pack.playbook.id, version: pack.playbook.version },
      toolId: 'packs.import_url',
    };
  }

  /**
   * 面板里的私人原话核对：没有当轮工具上下文，就用本进程收到的各会话最近一批来信
   * 逐会话核对（比只查一个会话更保守）。一个上下文都没有时 fail-closed。
   */
  private privateLeakCheckForPanel(text: string): string | undefined {
    const host = this.host;
    if (host === undefined) {
      return '无法核对是否含当前会话的私人原话（世界未启动），不把它发出去。';
    }
    const contexts = [...this.turns.values()];
    if (contexts.length === 0) {
      return (
        '无法核对是否含当前会话的私人原话（还没有收到任何来信上下文），不把它发出去。' +
        '只查本地数据，或换成要查的那个词本身。'
      );
    }
    for (const turn of contexts) {
      let leak: string | undefined;
      try {
        leak = privateLeakOf(
          {
            store: host.store,
            sessionId: turn.sessionKey,
            beforeCursor: turn.fromCursor,
            senderKeys: turn.senderKeys,
            speakerIds: turn.speakerIds,
            triggers: turn.triggers,
          },
          text,
        );
      } catch (error) {
        // 读事件库失败也 fail-closed：没核对过的文字不出去。
        return `无法核对是否含当前会话的私人原话（${messageOf(error)}），不把它发出去。`;
      }
      if (leak !== undefined) return leak;
    }
    return undefined;
  }

  /** 面板可见的已挂载工具：id、级别、说明与权限。 */
  private panelTools(): PanelTool[] {
    const tools: PanelTool[] = [];
    for (const pack of this.mounts.mounted) {
      const defaults = panelDefaults(pack.files, pack.playbook.panel);
      const preset = this.presetOf(pack);
      for (const module of pack.modules) {
        // 只列当前有效选中的模块；停用的模块不占工具面。
        if (module.enabledBy !== undefined && !this.moduleEnabled(pack, module.enabledBy, defaults, preset)) {
          continue;
        }
        for (const binding of module.tools) {
          // 预设不提供的工具不在授权面板出现：授权了也用不了，不能让人白确认。
          if (this.presetBlockReason(pack, binding) !== undefined) continue;
          tools.push({
            pack: { id: pack.playbook.id, version: pack.playbook.version },
            moduleId: module.id,
            toolId: binding.id,
            level: this.levelOf(binding),
            description: isToolBinding(binding)
              ? needsRunConfirmation(binding, this.levelOf(binding))
                ? '包代码的数据权限。模型每次执行还需要单次确认。'
                : this.implementations.get(binding.implementation)?.description ?? '实现未登记'
              : binding.description,
            permissions: binding.permissions,
            callers: [...binding.callers],
          });
        }
      }
    }
    return tools;
  }

  private packLamp(): WorldLamp {
    const mounted = this.mounts.mounted;
    if (mounted.length === 0) {
      if (!this.currentPack()) {
        return {
          label: '包',
          state: 'offline',
          hint: this.selectionError ?? '请在包管理面板选择一个包',
        };
      }
      const failed = this.mounts.failureLines();
      const primary = this.mounts.primaryResult();
      return {
        label: '包',
        state: 'error',
        hint: failed.length > 0 ? failed.join('；') : primary.ok ? '没有挂载任何包' : primary.reason,
      };
    }
    const ids = mounted.map((pack) => `${pack.playbook.id}@${pack.playbook.version}`).join('、');
    const failed = this.mounts.failureLines();
    return failed.length === 0
      ? { label: '包', state: 'online', hint: ids }
      : { label: '包', state: 'error', hint: `${ids}；未挂载：${failed.join('；')}` };
  }

  /** 同 id 用户包被内置包挡住时的状态灯；没有遮挡时不显示。 */
  private shadowLamp(): WorldLamp | undefined {
    if (!this.packState.ok) return undefined;
    const shadowed = this.packState.pack.shadowed;
    if (shadowed === undefined) return undefined;
    return {
      label: '包覆盖',
      state: 'offline',
      hint: `${shadowed.reason}（被挡住的是 ${shadowed.dir}）`,
    };
  }

  /** 启动基线状态灯：异常时显示原因与恢复方式。 */
  private baselineLamp(): WorldLamp {
    const snapshot = this.baseline.snapshot();
    if (snapshot.state === 'anomaly') {
      return {
        label: '基线',
        state: 'error',
        hint: this.baseline.blockReason() ?? snapshot.reason,
      };
    }
    if (snapshot.state === 'ok') {
      return { label: '基线', state: 'online', hint: snapshot.note ?? '启动基线与记录一致' };
    }
    return { label: '基线', state: 'offline', hint: snapshot.reason };
  }

  private prefixLamp(): WorldLamp {
    const snapshot = this.prefix.combined(this.prefixPackIds());
    if (snapshot.status === 'ok') {
      return { label: '前缀', state: 'online', hint: '静态前缀已就绪，本启用期内逐字节稳定' };
    }
    if (snapshot.status === 'stale') {
      return {
        label: '前缀',
        state: 'error',
        hint: `沿用上一份好前缀：${snapshot.reason ?? '当前包读取失败'}`,
      };
    }
    return { label: '前缀', state: 'offline', hint: snapshot.reason ?? '没有可注入的静态前缀' };
  }

  /** 主动联系的状态灯：判定在 proactiveView，这里只做映射。 */
  private proactiveLamp(): WorldLamp {
    const view = proactiveView(this.proactive.status());
    const state: WorldLamp['state'] =
      view.state === 'error' ? 'error' : view.state === 'ready' ? 'online' : 'offline';
    return { label: '主动联系', state, hint: view.hint };
  }

  /** 主动联系的徽标：与状态灯共用同一个 proactiveView 结论。 */
  private proactiveBadge(): { label: string; value: string | number; tone: 'on' | 'off' | 'plain' } {
    const view = proactiveView(this.proactive.status());
    return { label: '主动联系', value: view.badgeValue, tone: view.badgeTone };
  }

  /* ── 生命周期 ────────────────────────────────────────────────── */

  /** 断开宿主并作废旧附注：队列里还没渲染的项一律变成 null，各会话的当轮事实也一并失效。 */
  private detachHost(): void {
    this.notePump.detach();
    this.host = undefined;
    this.turns.clear();
  }

  async start(host: WorldHost): Promise<void> {
    // 启动代数：await 期间 stop 跑过就不再补挂定时器（否则停了还在每 5 秒刷新）。
    const generation = ++this.startGeneration;
    // 重复调用先清掉旧定时器与旧附注；即使本次被写权拒绝，也不留悬挂的项。
    this.ticker.stop();
    this.detachHost();
    // preflight 与 start 各复读一次，不共用一次判断。
    const blocked = this.writerBlocked('start');
    if (blocked !== undefined) throw new Error(blocked);
    // 诊断：宿主给的 packageDir 未必等于扩展包目录；内置包根是否存在一并记下。
    host.log.info(
      `人味·重制：packageDir=${this.opts.packageDir}（packs ${existsSync(join(this.opts.packageDir, 'packs')) ? '存在' : '不存在'}）`,
    );
    // 宿主在 start 抛错时只作废租约、移出挂载表，不调用 stop：这里自己拆干净再抛。
    try {
      // 启用期从 start 开始：B 级范围与 B/C 的单调过期锚点都绑它；stop 后失效。
      this.enablement.begin(this.clock.wallNow(), this.clock.monotonicMs());
      this.host = host;
      if (this.integrityWarning !== undefined) host.log.warn(this.integrityWarning);
      // 先比对基线，再迁移旧档：异常期间不把可疑内容签成合法。
      this.checkStartupBaseline(host);
      this.migrateSelection(host);
      // 新的启用期允许调度器发送；stop 时立刻收回。
      this.proactive.attach();
      // 时间规则与调度器同一代次：stop 后旧代次不再登记意图。
      this.timeRules.attach();
      // FFA 配对的生命周期跟随启用期：stop 时中止在途请求并作废内存态。
      this.pairing.start();
      // 新的启用期重新计持有者变化，不在第一轮 refresh 里误报「写权回到本世界」。
      this.lastHolder = undefined;
      // 首次挂载或游标回退只记基线：不追挂载前的历史，也不因回退长期不投递。
      this.establishBaseline(host);
      this.refresh();
      // 受审代码在包启用后运行：隔离级别决定执行方式，block 不加载。
      await this.runPackModuleCode();
      if (generation !== this.startGeneration || this.host !== host) return;
      // 附注由 refresh 统一补挂（入队失败或被静默丢弃时下一轮还能重试），这里不再单独挂一次。
      this.ticker.start(() => this.refresh(), PACK_REFRESH_MS);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.receiptPanel.clear();
    this.startGeneration += 1;
    this.codeBatch = undefined;
    this.ticker.stop();
    // 常驻实例随启用期结束销毁；计时器台账保留，跨重启由启动时的 runPackModuleCode 重新建立。
    this.disposeAllResidents();
    // 配对的中止与内存清理不依赖宿主：先做，避免在途请求带着凭据继续。
    this.pairing.stop();
    // 先收回发送权，再断开宿主：在途 pump 的下一次检查不会再推送。
    this.proactive.detach();
    this.timeRules.detach();
    this.detachHost();
    // 启用期结束：B 级授权与 B/C 待确认请求不再有效（文件里的旧记录下次读入也不匹配）。
    const previous = this.enablement.id();
    this.enablement.end();
    if (previous !== undefined) {
      this.pending.tryVoidWhere(
        (request) => !LEVEL_POLICY[request.level].survivesRestart && request.enablementId === previous,
      );
    }
  }
}
