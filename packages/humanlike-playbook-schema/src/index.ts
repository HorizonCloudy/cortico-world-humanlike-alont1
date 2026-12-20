/** 公共入口：壳与工坊只从这里取东西，不深引内部文件。 */
export {
  ERROR_CODES,
  INJECTION_CHANNELS,
  INJECTION_DELIVERY,
  MAX_FILE_BYTES,
  PACK_ID_PATTERN,
  PANEL_FIELD_TYPES,
  SCHEMA_VERSION,
  SEMVER_PATTERN,
  SUPPORTED_HOST_APIS,
  TRIGGER_VOCABULARY,
  WORLD_API,
} from './constants.ts'
export type {
  ErrorCode,
  FileKind,
  InjectionChannel,
  InjectionDelivery,
  PanelFieldType,
} from './constants.ts'
export {
  PACK_META_FIELDS,
  formatPackMeta,
  listOf,
  metaValueOf,
  samePackMeta,
} from './meta.ts'
export type { PackMeta } from './meta.ts'
export {
  BUNDLE_CANCELLED_MESSAGE,
  BUNDLE_ERROR_CODES,
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  MAX_BUNDLE_BYTES,
  buildBundle,
  bundleDigest,
  bundleFailure,
  bundleFiles,
  bundleText,
  cancelledFailure,
  compareCodePoints,
  manifestEntriesOf,
  normalizeBundleFiles,
  parseBundle,
  sortBundleFiles,
  undeclaredPackFiles,
  verifyBundle,
} from './bundle.ts'
export type {
  Bundle,
  BundleContent,
  BundleFailure,
  BundleFile,
  BundleSignature,
} from './bundle.ts'
export {
  DEFAULT_TEST_CASE_SYNTAX,
  TEST_CASE_PLAN_KEYS,
  checkTestCases,
  isTestCaseSyntax,
} from './cases.ts'
export type { TestCase, TestCaseCheck, TestCaseSyntax } from './cases.ts'
export { BYTES_PER_TOKEN, utf8Length } from './measure.ts'
export { SKIP_REASON_TEXT, requiresUnmetHint } from './text.ts'
export { isRecord, pemPublicKeyProblem } from './guards.ts'
export { BUILTIN_IMPLEMENTATIONS, BUILTIN_TURN_NOTE_PROVIDERS } from './implementations.ts'
export { minimalPackFiles } from './samples.ts'
export { planTurn, triggerTokensOf } from './plan.ts'
export type { PlanConflict, SkippedModule, TurnFacts, TurnPlan } from './plan.ts'
export type {
  HostApi,
  ImplementationInfo,
  ModuleManifest,
  PackFile,
  Playbook,
  ToolBinding,
  ValidationIssue,
  ValidationResult,
  WhenExpr,
  WhenNode,
  WhenOperand,
} from './types.ts'
export {
  SCOPE_EXPORT_FORMAT,
  SCOPE_EXPORT_VERSION,
  SCOPE_ID_PATTERN,
  SCOPE_LOCATION_KINDS,
  SCOPE_SPACES,
  buildScopeExportManifest,
  decideScope,
  effectiveSubject,
  formatScope,
  isScopeId,
  isScopeLocation,
  isScopeLocationKind,
  isValidScope,
  intersectScopes,
  parseScope,
  parseScopeAxes,
  parseScopeExportManifest,
  parseScopeObject,
  parseScopeText,
  scopeAllows,
  scopeAxesOf,
  scopeLabel,
  scopeLocation,
  scopeProblems,
  scopeWithPack,
  scopeWithin,
} from './scope.ts'
export type {
  ScopeAction,
  ScopeAxes,
  ScopeDecision,
  ScopeDecisionFacts,
  ScopeDescriptor,
  ScopeExportManifest,
  ScopeExportManifestInput,
  ScopeExportManifestResult,
  ScopeExportSection,
  ScopeIntersection,
  ScopeLocation,
  ScopeLocationKind,
  ScopeParseResult,
  ScopePlane,
  ScopeRule,
  ScopeScene,
  ScopeSourceTag,
  ScopeSpace,
  ScopeValidationOptions,
} from './scope.ts'
export { panelDefaults, panelDependencies, panelEntries, panelSpecs } from './panel.ts'
export { normalizePath, validatePack } from './validate.ts'
export { renderPanelTemplate, resolvePanelReads, resolvePanelValue } from './reads.ts'
export type { PanelFieldSpec } from './reads.ts'
export {
  DEFAULT_STATE_SCOPE,
  STATE_DESCRIPTION_MAX,
  STATE_LABEL_MAX,
  STATE_MAX_PER_MODULE,
  STATE_NAME_PATTERN,
  STATE_RETENTION_MAX_DAYS,
  STATE_SCOPE_WORDS,
  STATE_TYPES,
  coerceStateValue,
  deriveStateScope,
  readStateDeclaration,
  resolveStateValue,
  stateFieldSpec,
  stateScopeText,
} from './state.ts'
export type {
  DerivedStateScope,
  ResolvedStateValue,
  StateDeclaration,
  StateProblem,
  StateScopeAxis,
  StateScopeWord,
  StateType,
  StateWriteResult,
} from './state.ts'
export {
  APPEND_MAX,
  EXPRESSION_MAX,
  EXPRESSION_STATE_REF,
  EXPRESSION_TOTAL_MAX,
  RULE_ACTION_TYPES,
  RULE_COMPARE_OPS,
  RULE_HARD_LIMITS,
  RULE_ID_PATTERN,
  RULE_LIMIT_KEYS,
  RULE_MAX_ACTIONS,
  RULE_MAX_PER_MODULE,
  RULE_PERMISSION_PROMPT_INJECT,
  RULE_PERMISSION_STATE_WRITE,
  TAG_ITEM_MAX,
  TAG_MAX_ITEMS,
  applyRuleAction,
  evaluateRuleCondition,
  evaluateRules,
  expressionStateRefs,
  permissionCovered,
  readRuleDeclaration,
  readRuleLimits,
  renderRuleExpression,
  ruleActionPermission,
  ruleMatches,
  ruleStateRefs,
  ruleTriggerTokens,
} from './rules.ts'
export type {
  RuleAction,
  RuleActionType,
  RuleApplyResult,
  RuleChange,
  RuleCompareOp,
  RuleConditionValue,
  RuleDeclaration,
  RuleEvaluation,
  RuleEvaluationInput,
  RuleExpression,
  RuleExpressionAction,
  RuleHit,
  RuleLimitKey,
  RuleLimits,
  RuleNode,
  RuleOperand,
  RuleProblem,
  RuleStateAction,
  RuleStop,
} from './rules.ts'
export { classifyFile, fileManifestText, isPackFileKind } from './files.ts'
export type { FileManifestEntry } from './files.ts'
export {
  bundleManifestText,
  changedKeyWarning,
  trustDecision,
  verifyBundleSignature,
} from './signature.ts'
export type { SignatureVerifier, TrustAnchors, TrustDecision } from './signature.ts'
export {
  BLOCK_ISOLATION_NOTICE,
  DEFAULT_ISOLATION_LEVEL,
  ISOLATION_OPTIONS,
  WORKER_ISOLATION_NOTICE,
  isIsolationLevel,
  isolationFor,
  isolationNotice,
  parseIsolationBook,
  recordIsolation,
} from './isolation.ts'
export type { IsolationBook, IsolationLevel, IsolationLookup } from './isolation.ts'
