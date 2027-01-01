/**
 * 包入口：默认导出 WorldDefinition，装载器按 `cortico.kind === 'world'` 认它。
 * id 与 npm 包名分开：包 cortico-world-humanlike-remake，World id humanlike-remake。
 */
import type { WorldDefinition } from 'cortico/world.ts';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from 'humanlike-playbook-schema';
import { HUMANLIKE_REMAKE_DEFAULTS, type HumanlikeRemakeSection } from './config.ts';
import { FFA_PAIRING_DEFAULTS } from './ffa-pairing/types.ts';
import { WORLD_ID } from './identity.ts';
import { PROACTIVE_DEFAULTS } from './proactive/config.ts';
import { PROACTIVE_TYPE } from './proactive/types.ts';
import { readLegacyEnableGate, writerGateOf } from './writer.ts';
import { EXEC_SUMMARY, EXEC_TOOL_PARAMETERS, LIST_SUMMARY, LIST_TOOL_PARAMETERS, TEXT } from './text.ts';
import { DEBUG_SUMMARY, DEBUG_TOOL_DESCRIPTION, DEBUG_TOOL_PARAMETERS, TOOL_DEBUG } from './debug.ts';
import { TURN_NOTE_TAGS, TURN_NOTE_TYPE } from './turn.ts';
import { packageVersionOf, registerWorldVersion, versionConflict } from './version-registry.ts';
import { HumanlikeRemakeWorld, TOOL_EXEC, TOOL_LIST } from './world.ts';

/**
 * 扩展自己的包根。宿主给 World 的 `ctx.packageDir` 是 bot 部署目录
 * （实测为 resources/app/build/cortico/bots/<bot>），不是扩展包目录，
 * 不能用来找随壳分发的 Playbook。入口在 src/ 或打包后的 dist/，上一级就是包根。
 */
const EXTENSION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 本包的版本登记：模块加载即写入；preflight 与同进程其它 World 的登记比对。 */
const SELF_VERSION = registerWorldVersion({
  worldId: WORLD_ID,
  packageVersion: packageVersionOf(),
  schemaVersion: SCHEMA_VERSION,
});

export const HUMANLIKE_REMAKE: WorldDefinition<HumanlikeRemakeSection> = {
  id: WORLD_ID,
  label: TEXT.label,
  // 嵌套的默认段也要新对象：浅拷贝会让多个实例共享同一个对象。
  defaults: () => ({
    ...HUMANLIKE_REMAKE_DEFAULTS,
    proactive: { ...PROACTIVE_DEFAULTS },
    ffaPairing: { ...FFA_PAIRING_DEFAULTS },
  }),
  preflight: (ctx) => {
    // 第 1 点复读：preflight 与 start 各读一次，不共用一次判断。
    const gate = writerGateOf(readLegacyEnableGate(ctx.botDir));
    if (gate.state === 'blocked') throw new Error(gate.reason);
    // 两包同时启用时共享 schema 必须是同一份：版本登记在各自模块加载时写入。
    const conflict = versionConflict(SELF_VERSION);
    if (conflict) throw new Error(conflict.message);
  },
  create: (ctx) =>
    new HumanlikeRemakeWorld({
      cfg: ctx.cfg,
      persist: (patch) => ctx.persist(patch),
      botDir: ctx.botDir,
      dataDir: ctx.dataDir,
      packageDir: EXTENSION_ROOT,
      timezone: ctx.timezone,
      // 完整性签名密钥优先来自部署 .env；拿不到时壳退回 0600 本地密钥文件并告警。
      secret: (name) => ctx.secret(name),
      // FFA 凭据只在用户在面板显式确认后写入；storeSecret 的明文 .env 行为由宿主负责。
      storeSecret: (name, value) => ctx.storeSecret(name, value),
    }),
  // 实例的 tools() 是这里的子集。
  describe: {
    tools: [
      {
        name: TOOL_LIST,
        description: TEXT.listDesc,
        parameters: LIST_TOOL_PARAMETERS,
        tags: ['read'],
        summary: LIST_SUMMARY,
      },
      {
        name: TOOL_EXEC,
        description: TEXT.execDesc,
        parameters: EXEC_TOOL_PARAMETERS,
        tags: ['write'],
        summary: EXEC_SUMMARY,
      },
      {
        name: TOOL_DEBUG,
        description: DEBUG_TOOL_DESCRIPTION,
        parameters: DEBUG_TOOL_PARAMETERS,
        tags: ['read'],
        summary: DEBUG_SUMMARY,
      },
    ],
    events: [
      {
        type: TURN_NOTE_TYPE,
        description: '随轮投递的模块附注：只在有新来信且命中模块时投递；不写系统前缀，不单独唤醒模型。',
        trigger: 'piggyback',
        tags: TURN_NOTE_TAGS,
      },
      {
        type: PROACTIVE_TYPE,
        description:
          '壳调度器发出的主动联系：包只登记意图，只有在静默时段外、间隔与每日额度允许且授权通过时才发送；同一事件只发一次。',
        trigger: 'flush',
      },
    ],
  },
};

export default HUMANLIKE_REMAKE;

/* 只导出测试与外部真正用到的符号；内部模块不整体转出。 */
export type { HumanlikeRemakeSection } from './config.ts';
export { HumanlikeRemakeWorld, TOOL_EXEC, TOOL_LIST } from './world.ts';
export { TOOL_DEBUG } from './debug.ts';
export { AUTHORIZATION_PANEL } from './authorization/panel.ts';
export {
  LEVEL_POLICY,
  levelOfPermission,
  maxLevel,
  requiredLevelOf,
} from './authorization/levels.ts';
export type { AuthLevel } from './authorization/levels.ts';
export { sameScope, sessionScope } from './authorization/scope.ts';
export type { AuthorizationScope } from './authorization/scope.ts';
export { AuthorizationLedger, authorizationKey, moduleSwitchKey } from './ledger.ts';
export type { AuthorizationGrant, SettingsSnapshot, ShellSettingsFile } from './ledger.ts';
export {
  CUSTOM_INITIAL_MODULES,
  DEFAULT_PACK_ID,
  MODULE_IDS,
  PRESET_MODULES,
  PRESET_NAMES,
  PRESET_POLICIES,
  exemptModuleIdsOf,
  normalizePreset,
  presetExemptOf,
  presetPolicy,
  selectModules,
  toolBlockedByPreset,
  zeroToolModuleIdsOf,
} from './presets.ts';
export type { ModuleId, ModuleSelection, PresetName, PresetPolicy } from './presets.ts';
export {
  PANEL_SETTINGS_DEFAULTS,
  normalizeRpBoost,
  panelSettingsOf,
} from './panel-settings.ts';
export type { PackPanelSettings, PanelSettingKey, RpBoostMode } from './panel-settings.ts';
export { renderRpBoost, rpBoostEffect, rpBoostUsesCustomPrompt } from './style.ts';
export type { RpBoostEffect } from './style.ts';
export type { PendingRequest } from './pending.ts';
export {
  RECEIPTS_PANEL,
  RECEIPT_STATUS_POLICY,
  ReceiptStore,
  invokeReceipts,
  receiptKey,
  replayText,
} from './receipts.ts';
export type {
  Receipt,
  ReceiptBase,
  ReceiptPatch,
  ReceiptStatus,
  ReceiptStatusPolicy,
  ReceiptStoreOptions,
  ReceiptView,
} from './receipts.ts';
export { readLegacyEnableGate } from './writer.ts';
export type { LegacyGate } from './writer.ts';
export { isInsideRoot, loadPack, locatePack, readPackDirectory, realTargetInside, toolIdProblemIn, builtinPacksRoot } from './loader.ts';
export type { LoadedPack, PackLocation, PackLocationResult, PackOrigin, ShadowedPack } from './loader.ts';
export { LegacyImporter } from './legacy-importer.ts';
export type {
  LegacyConfigItem,
  LegacyConflict,
  LegacyDataFile,
  LegacyImportDone,
  LegacyImportError,
  LegacyImportPreview,
  LegacyImportResult,
  LegacyImportSource,
  LegacyImportStopped,
  LegacyModuleSelection,
  LegacyOverwrite,
  LegacyPreviousImport,
  LegacyPreviewResult,
  LegacyRestoredRecord,
  LegacyRollbackDone,
  LegacyRollbackResult,
  LegacyRollbackStopped,
  LegacySkippedFile,
  LegacyUnreadLocation,
  LegacyWrittenRecord,
} from './legacy-importer.ts';
export { PackManager, metaOfPlaybook } from './packs/manager.ts';
export type {
  PackAction,
  PackApplyFailure,
  PackApplyResult,
  PackApplySuccess,
  PackCandidate,
  PackCurrent,
  PackManagerOptions,
  PackPlan,
  PackPlanOptions,
  PackProposal,
  PackRejectCode,
} from './packs/manager.ts';
export { readPackImportSource } from './packs/import.ts';
export type {
  PackImportAuthorization,
  PackImportAuthorizationRequest,
  PackImportAuthorizer,
  PackImportCode,
  PackImportPorts,
  PackImportRead,
  PackImportSource,
  PackImportSourceKind,
} from './packs/import.ts';
export { diffLines, diffPacks, summarizePack } from './packs/diff.ts';
export type {
  LevelChange,
  PackPermissionDiff,
  PackSummary,
  PackToolSummary,
  ToolChange,
} from './packs/diff.ts';
export { FINGERPRINT_PATTERN, fingerprintFiles, isFingerprint, sameStamp } from './packs/fingerprint.ts';
export type { PackStamp } from './packs/fingerprint.ts';
export { compareSemver, isSemver, parseSemver } from './packs/semver.ts';
export type { SemverParts } from './packs/semver.ts';
export { overridesPath, readOverrides, writeOverrides } from './packs/overrides.ts';
export type { OverridesSnapshot, PackOverrideRecord, PackOverridesFile } from './packs/overrides.ts';
export { PACKS_PANEL, PacksPanel, parseImportSource } from './packs/panel.ts';
export type {
  PacksPanelPorts,
  UrlImportAuthorization,
  PackListEntry,
  PackSummaryView,
} from './packs/panel.ts';
export { TURN_NOTE_TYPE } from './turn.ts';
export { PROACTIVE_DEFAULTS, PROACTIVE_LIMITS } from './proactive/config.ts';
export type { ProactiveConfig } from './proactive/config.ts';
export { PROACTIVE_TYPE } from './proactive/types.ts';
export type { ProactiveDeclaration, ProactiveOrigin, ProactiveOutcome } from './proactive/types.ts';
export { PROACTIVE_PANEL } from './proactive/panel.ts';
export { ProactiveScheduler } from './proactive/scheduler.ts';
export type { ProactiveFeedbackResult, ProactiveSchedulerOptions } from './proactive/scheduler.ts';
export {
  TIME_BACKGROUND_SESSION,
  TIME_MAX_INTENTS_PER_TICK,
  TIME_MAX_MODULES_PER_TICK,
  TIME_OCCURRENCE_STATE_NAME,
  TIME_OCCURRENCE_VERSION,
  TimeRulesEngine,
  intentTtlMs,
  parseTimeOccurrenceFile,
  timeLocalParts,
} from './time-rules.ts';
export type {
  TimeOccurrenceFile,
  TimeOccurrenceRead,
  TimePackIdentity,
  TimeRulesEngineOptions,
  TimeStateEntry,
  TimeStateEntryRead,
  TimeTickReport,
} from './time-rules.ts';
export type { StateWriteNotice, StateWriteObserver } from './declarative-state.ts';
export {
  GUARD_INTEGRITY_PREFIX,
  INTEGRITY_SECRET_NAME,
  RecordIntegrity,
  integrityError,
  resolveIntegrityKey,
} from './integrity.ts';
export type { IntegrityKey, IntegrityVerdict } from './integrity.ts';
export { GUARD_MARKER, GuardCanary, countGuardMarkers } from './guard.ts';
export type { GuardSnapshot } from './guard.ts';
export {
  BASELINE_ITEMS,
  BASELINE_ITEM_TITLES,
  StartupBaseline,
  directoryNames,
  fileDigest,
  jsonSectionDigest,
} from './baseline.ts';
export type { BaselineDifference, BaselineItem, BaselineSnapshot } from './baseline.ts';
export { RISK_WORLDS, readDeploymentRisks } from './risks.ts';
export type { DeploymentRisk, DeploymentRiskReport } from './risks.ts';
export {
  conversationScopeFacts,
  legacyScopeOf,
  managementScopeOf,
  scopeKeyOf,
  uniqueLocationOf,
} from './scope.ts';
export type { ConversationScopeInput, LegacyScopeInput, ScopeFacts } from './scope.ts';
export {
  SUPPRESSION_FILE,
  TOMBSTONE_CAP,
  TombstoneLedger,
  deriveTombstoneKey,
} from './tombstones.ts';
export type {
  SuppressionTarget,
  SuppressionVerdict,
  TombstoneEntry,
  TombstoneKey,
  TombstoneStatus,
} from './tombstones.ts';
export { DeletionCascade, REDACTED_MARKER, matches, needlesOf } from './deletion.ts';
export type {
  DataPlanePort,
  DeletedRecord,
  DeletionPort,
  DeletionPreview,
  DeletionReport,
  DeletionRequest,
  ExportAuditInput,
  ExportAuditPort,
  ExportAuditView,
  SuppressionPort,
} from './data-plane.ts';
export { EXPORT_AUDIT_LIMIT, ExportAuditStore } from './export-audit.ts';
export type { ExportAuditEntry, ExportAuditStoreOptions } from './export-audit.ts';
export { SCOPED_STATE_VERSION, ScopedState } from './scoped-state.ts';
export type { ScopedStateEnvelope, ScopedStateOptions } from './scoped-state.ts';
export {
  LEGACY_FAMILY_PACK_IDS,
  LEGACY_FAMILY_STATE_MARKER,
  ModuleStateStore,
  legacyFamilyNamespaceOf,
  migrateLegacyFamilyState,
  moduleNamespace,
} from './state.ts';
export type { ImplementationState, LegacyFamilyStateMigrationResult, StateWriteGuard } from './state.ts';
