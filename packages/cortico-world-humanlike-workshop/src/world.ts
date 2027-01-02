/**
 * 人味工坊 World：八个只读工具 + 六个写工具（打包、导出、导入、派生、更新、展开）。
 *
 * 只读（tags: ['read']）：workshop_schema、workshop_template、workshop_validate、
 * workshop_preview、workshop_test、workshop_simulate、workshop_debug、workshop_diff。
 * 写入（tags: ['write']）：workshop_pack、workshop_export、workshop_import、
 * workshop_derive、workshop_update、workshop_expand。
 *
 * - workshop_schema：共享包的版本常量、触发词表、注入通道、面板字段类型与错误码表。
 * - workshop_template：生成一个能被共享校验器通过的包骨架（minimal / family）。
 * - workshop_validate：对文件集合或草稿目录跑共享校验器（含测试用例的封闭语法），
 *   逐条返回 code+file+field+message。
 * - workshop_preview（#23）：给定包文件或草稿与事件事实，用共享 planTurn 分别规划
 *   开包时的静态前缀与本轮的附注/回执，返回挂载模块、各通道会注入的文本、
 *   每条通道的字符数/字节数/近似 token、冲突与跳过原因。
 * - workshop_test（#25）：解释 tests/cases.yaml 的纯静态子集（校验错误码、挂载/跳过/冲突、
 *   注入文本与通道、成本）；fixture 里的运行时键列为「需要壳运行时」跳过；可选跑工坊反例集。
 * - workshop_simulate（#53）：在一段模拟对话上运行共享规则解释器，逐轮显示挂载模块、
 *   命中规则、执行/跳过/表达与终态；只做内存模拟，不执行包内代码。
 * - workshop_pack（#25）：先校验，再打成固定命名的分发文件并列出未绑定能力。
 * - workshop_export（#24）：先重跑校验器，把制作者身份与致谢写进包根清单，再把包打成一个
 *   带格式版本与清单 sha256 的 JSON 单文件；verbatim=true 时只对清单格式版本不受支持的包
 *   按原字节原样另存为只读备份（不写署名、不重签）；只写目标文件，不写运行时数据与密钥。
 * - workshop_import（#24 / #29）：读本地文件、粘贴文本或 FFA 信封，核格式版本、清单哈希、
 *   包内容与包元信息，再写进草稿目录（不直接写壳的 packs/）；同 id 覆盖必须显式确认。
 *   网址导入尚未支持：等共享守卫落地，工具只返回明确原因，不发请求。
 *
 * 安全边界：草稿与包文件只当数据读（只读数据类扩展名），绝不 import/eval/vm 包内文件；
 * 路径走 realpath 前缀守卫，符号链接越界一律拒绝。
 *
 * 账户面板（#30）：GitHub device flow / FFA OIDC，默认关闭；登录名只作 author 的默认值。
 * 网络只在面板 RPC 的 start / complete / poll 里发生，边界全在 login/ 与 login-net.ts。
 */
import { delimiter, isAbsolute, resolve } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type {
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { WorldDefinition } from 'cortico/world.ts';
import {
  SCHEMA_VERSION,
  compositionLines,
  compositionPackIds,
  isRecord,
  parseComposition,
  resolveComposition,
  startupAuthorHints,
  validatePack,
} from 'humanlike-playbook-schema';
import type { CompositionIssue, PackClaims, PackFile, TurnFacts } from 'humanlike-playbook-schema';
import {
  HUMANLIKE_WORKSHOP_CONFIG_GROUP,
  HUMANLIKE_WORKSHOP_DEFAULTS,
  resolveDraftsRoot,
  resolveWorkshopPaths,
  type HumanlikeWorkshopSection,
} from './config.ts';
import { BUNDLE_ERROR_CODES, type BundleFailure } from './bundle.ts';
import { readDraft } from './draft.ts';
import {
  EDITOR_ERROR_CODES,
  checkDraftField,
  checkDraftName,
  checkDraftNode,
  formModelOf,
  listDrafts,
  previewDraftForm,
  readDraftForm,
  saveDraftForm,
} from './editor.ts'
import { mixInvoke } from './mix.ts'
import {
  DEVELOPER_ERROR_CODES,
  logEntry,
  readLogs,
  readSource,
  reviewInventory,
  reviewPreparation,
  runDeveloperTests,
  saveSourceEdits,
  saveSourceText,
  sdkInfo,
  signBundle,
  signingStatus,
  storeSigningKey,
  type DeveloperFailure,
  type DeveloperLogEntry,
  type DeveloperSecrets,
} from './developer.ts';
import { CANCELLED_MESSAGE } from './errors.ts';
import { unsignedExportRefusal } from './bundle-pipeline.ts';
import { exportPack, exportVerbatimPack } from './export.ts';
import {
  AUTHOR_SOURCE_LABELS,
  effectiveAuthor,
  type AuthorIdentity,
  type IdentityOptions,
} from './identity.ts';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';
import {
  HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
  LoginManager,
  loginFailure,
  type LoginRuntimeOptions,
} from './login/index.ts';
import {
  IMPORT_SOURCE_ARG,
  importBundle,
  urlImportFailure,
  type ImportSource,
  type ImportSourceKind,
} from './import.ts';
import { failureText, issueLine } from './issues.ts';
import { packBundle, unboundLabel } from './pack.ts';
import { formatPackMeta } from './pack-meta.ts';
import { DRAFT_ERROR_CODES, isInsideRoot, isUncOrDevicePath, realOrUndefined } from './paths.ts';
import { realTargetInside } from './bundle-files.ts';
import {
  EXPORT_TOOL_PARAMETERS,
  DEBUG_TOOL_PARAMETERS,
  DERIVE_TOOL_PARAMETERS,
  DIFF_TOOL_PARAMETERS,
  EXPAND_TOOL_PARAMETERS,
  IMPORT_TOOL_PARAMETERS,
  PACK_TOOL_PARAMETERS,
  PREVIEW_TOOL_PARAMETERS,
  SCHEMA_TOOL_PARAMETERS,
  SIMULATE_TOOL_PARAMETERS,
  TEMPLATE_TOOL_PARAMETERS,
  TEST_TOOL_PARAMETERS,
  UPDATE_TOOL_PARAMETERS,
  VALIDATE_TOOL_PARAMETERS,
} from './parameters.ts'
import { debugWorkshopPack } from './debug.ts'
import {
  derivePack,
  diffPack,
  expandPack,
  updatePack,
  type DerivationContext,
  type ParentSelection,
} from './derive.ts'
import { PARENT_SOURCE_LABELS } from './parents.ts'
import { previewPack } from './preview.ts'
import {
  renderSimulation,
  simulateConversation,
  type SimulatedTurnInput,
} from './simulate.ts';
import { renderPreview } from './preview-render.ts';
import { schemaText } from './schema.ts';
import { renderTestRun, runPackTests } from './test-runner.ts';
import { TEMPLATE_KINDS, isTemplateKind, templateText } from './templates.ts';
import { packageVersionOf, registerWorldVersion, versionConflict } from './version-registry.ts';
import {
  DESK_DRAWER_CONTENT,
  DESK_OWN_METHODS,
  DESK_PANEL_ID,
  deskCopyForBrowser,
  deskForward,
  deskSnapshot,
  isDeskPanel,
} from './desk.ts';
import { DESK_HANDLE_SPECS } from 'humanlike-playbook-schema';

export const TOOL_SCHEMA = 'workshop_schema';
export const TOOL_TEMPLATE = 'workshop_template';
export const TOOL_VALIDATE = 'workshop_validate';
export const TOOL_PREVIEW = 'workshop_preview';
export const TOOL_TEST = 'workshop_test';
export const TOOL_SIMULATE = 'workshop_simulate';
export const TOOL_DEBUG = 'workshop_debug';
export const TOOL_DERIVE = 'workshop_derive';
export const TOOL_DIFF = 'workshop_diff';
export const TOOL_UPDATE = 'workshop_update';
export const TOOL_EXPAND = 'workshop_expand';
export const TOOL_PACK = 'workshop_pack';
export const TOOL_EXPORT = 'workshop_export';
export const TOOL_IMPORT = 'workshop_import';

/** World id：实例、定义与版本登记共用一处。 */
export const WORKSHOP_WORLD_ID = 'humanlike-workshop';

/** 本包的版本登记：模块加载即写入；preflight 与同进程其它 World 的登记比对。 */
const SELF_VERSION = registerWorldVersion({
  worldId: WORKSHOP_WORLD_ID,
  packageVersion: packageVersionOf(),
  schemaVersion: SCHEMA_VERSION,
});

export const SCHEMA_TOOL_DESCRIPTION =
  '只读查看人味 Playbook schema：World API 与清单格式版本、触发词表、注入通道、面板字段类型、错误码表。不读任何文件。';

export const TEMPLATE_TOOL_DESCRIPTION =
  '生成一个包骨架的文件清单（路径 + 内容）。kind=minimal 给最小可校验包，kind=family 给家族模块骨架；生成结果能通过 workshop_validate。';

export const VALIDATE_TOOL_DESCRIPTION =
  '用壳与工坊共用的静态校验器检查一组包文件或一个草稿目录，返回「通过」或逐条 code、文件、字段与原因。可同时给 composition：用同一份组合校验器检查 primary/extensions/overrides，并核对包 id、版本与覆盖绑定。只读数据文件，绝不执行包内代码。';

export const PREVIEW_TOOL_DESCRIPTION =
  '在共享规划器上预览一轮：给定包文件或草稿与触发事实，返回会挂载的模块、各注入通道会进入的文本、每条通道的字符数与近似 token、冲突与跳过原因。static_prefix 按开包事实单独规划，turn_event 与 tool_receipt 按本轮事实。只读数据文件，绝不执行包内代码。';

export const TEST_TOOL_DESCRIPTION =
  '解释包里的 tests/cases.yaml（共享封闭语法；方言由根清单 testsSyntax 决定，缺省 closed）并只跑纯静态子集：validatePack 的错误码、planTurn 的挂载/跳过/冲突、挂载模块的注入正文与通道、成本。词表里归为运行时的键（fixture、settings / grants、input.text / sender / tool、工具回执、状态文件等）需要壳的真实状态，逐条列为「需要壳运行时」跳过，不假装跑过。counterexamples=true 时同时跑工坊自维护的坏包反例集（独立阶段；不通过说明运行器自身有 bug）。只读数据文件，绝不执行包内代码。';

export const SIMULATE_TOOL_DESCRIPTION =
  '在一段模拟对话上运行共享的声明式规则解释器：逐轮按 planTurn 得到挂载模块，再显示命中规则、执行与被策略挡下的动作、生成的表达、触及的上限与最终状态。每轮可给一个时刻（at）与时区（timezone），用同一份共享时间规则解释器回放到期规则、意图、occurrence 与被硬限制挡住的原因。只做内存模拟，不执行包内代码，也不读写运行时存档。';

export const DEBUG_TOOL_DESCRIPTION =
  '行为调试器：用同一份共享解释器解释一次判定为什么触发或没触发。给出挂载/跳过原因、依赖缺失、冲突组、逐原子触发树；选定模块时再解释作用域判定的每一步、规则会命中哪些动作、时间规则是否到期。只做内存回放并用注入时钟，不执行包内代码，不读写运行时存档；同一输入同一输出。';

export const DERIVE_TOOL_DESCRIPTION =
  '从父包生成派生草稿：拷贝父包全部文件，换成独立包 id 与版本，写派生记录（父包 id、版本、内容摘要与元信息快照），credits 固定以 HorizonCloudy、ALonT1 开头并追加去重父包作者与致谢（撞 500 字符 / 32 项上限就明确失败，不截断）。父包只从显式来源查找（allowedRoots、数据目录默认包根、parentBundle、parentDraft）；同 id 多候选必须用 parentVersion（精确 semver）或 parentPath 显式选择，解析不到就报不可达并给导入办法。许可以父包声明为准只记录事实并警告，不代表已获授权。'

export const DIFF_TOOL_DESCRIPTION =
  '把派生包与父包当前版本逐文件对比：新增、删除、改动、相同，并标出「派生包与父包都相对基线改过且结果不同」的冲突文件。派生记录里的基线版本可达时做三方判定；不可达时只做两方判定并明确说明。只读，不写任何文件。'

export const UPDATE_TOOL_DESCRIPTION =
  '对比上游更新并三方合并：派生包没改的文件采用父包更新，父包没改的文件保留派生包改动，两边改成同一份内容也算一致；同文件冲突必须显式报告，绝不自动覆盖。apply=false（默认）只给合并计划；apply=true 且没有冲突时写回 draft。合并后刷新派生记录的父包身份与 credits（只追加去重）。'

export const EXPAND_TOOL_DESCRIPTION =
  '把派生包展开成独立可安装的成品单文件包：删掉派生记录、确认包 id 与父包不同、重新校验后按导出管线落盘（默认导出目录下的 <id>-<version>.humanlike.json）。成品运行时不读父包，provenance 留在 credits。展开只产出未签名的纯数据包，不读取签名密钥。即使开发者模式已配置密钥，也拒绝含 code / scripts / ui 的派生包。开发者模式的「签名并打包」会保留派生记录。'

export const PACK_TOOL_DESCRIPTION =
  '先跑共享校验器，再把包打成固定命名的分发文件 <id>-<version>.humanlike.json（默认写工坊导出目录），返回清单 sha256、字节数与未绑定能力清单（实现不在共享表、附注提供者被当工具、面板键没有读取方）。与 workshop_export 的区别：export 写调用方给的任意路径，pack 只写分发命名并给未绑定清单。目标已存在时必须显式覆盖。草稿含 code / scripts / ui 文件时拒绝，不产无签名包；请走开发者模式的签名并打包。';

export const EXPORT_TOOL_DESCRIPTION =
  '把一组包文件或草稿导出成一个可分发的单文件（JSON bundle，带格式版本与清单 sha256）。导出前重跑共享校验器，把制作者身份写进包根 author、把致谢归一为 credits（HorizonCloudy、ALonT1 在前，再叠加源包声明的作者）；author 为空时明确提示填写，不编造。不通过就不写；只写目标文件，不写运行时数据与密钥。目标已存在时必须显式覆盖。草稿含 code / scripts / ui 文件时拒绝，不产无签名包；请走开发者模式的签名并打包。verbatim=true 时只用于清单格式版本不受支持的包（第 1 版已退役或版本高于当前支持）：不写署名、不重签，把输入原文按原字节原样另存为只读备份 bundle（不能安装）；当前版本请用普通导出。verbatim 的只读备份不受无签名导出的限制。';

export const IMPORT_TOOL_DESCRIPTION =
  '读入一个单文件包并写入草稿目录（不直接写壳的 packs/）：来源是本地文件、粘贴文本、FFA 内容包信封或网址（网址在共享守卫落地前明确返回「尚未支持」，不发请求）。核验格式版本、清单哈希、包内容与包元信息，并显示包作者与许可。目标草稿已存在时必须显式确认覆盖；包外路径一律拒绝。';

/** 工具规格：实例 tools() 与 describe 共用的唯一来源，顺序与字段顺序都按这里。 */
interface WorkshopToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly tags: ToolDef['tags'];
  readonly summary: string;
}

const TOOL_SPECS: readonly WorkshopToolSpec[] = [
  {
    name: TOOL_SCHEMA,
    description: SCHEMA_TOOL_DESCRIPTION,
    parameters: SCHEMA_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '查看 schema 版本、词表与错误码',
  },
  {
    name: TOOL_TEMPLATE,
    description: TEMPLATE_TOOL_DESCRIPTION,
    parameters: TEMPLATE_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '生成可校验的包骨架',
  },
  {
    name: TOOL_VALIDATE,
    description: VALIDATE_TOOL_DESCRIPTION,
    parameters: VALIDATE_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '静态校验草稿或文件集合',
  },
  {
    name: TOOL_PREVIEW,
    description: PREVIEW_TOOL_DESCRIPTION,
    parameters: PREVIEW_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '预览触发、注入与成本',
  },
  {
    name: TOOL_TEST,
    description: TEST_TOOL_DESCRIPTION,
    parameters: TEST_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '跑静态用例与工坊反例集',
  },
  {
    name: TOOL_SIMULATE,
    description: SIMULATE_TOOL_DESCRIPTION,
    parameters: SIMULATE_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '模拟对话并显示命中规则与状态变化',
  },
  {
    name: TOOL_DEBUG,
    description: DEBUG_TOOL_DESCRIPTION,
    parameters: DEBUG_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '解释为何触发/未触发：挂载、依赖、作用域、规则、时间',
  },
  {
    name: TOOL_DERIVE,
    description: DERIVE_TOOL_DESCRIPTION,
    parameters: DERIVE_TOOL_PARAMETERS,
    tags: ['write'],
    summary: '从父包生成派生草稿并记录父包身份',
  },
  {
    name: TOOL_DIFF,
    description: DIFF_TOOL_DESCRIPTION,
    parameters: DIFF_TOOL_PARAMETERS,
    tags: ['read'],
    summary: '与父包逐文件对比并标出冲突',
  },
  {
    name: TOOL_UPDATE,
    description: UPDATE_TOOL_DESCRIPTION,
    parameters: UPDATE_TOOL_PARAMETERS,
    tags: ['write'],
    summary: '三方合并上游更新，冲突不自动覆盖',
  },
  {
    name: TOOL_EXPAND,
    description: EXPAND_TOOL_DESCRIPTION,
    parameters: EXPAND_TOOL_PARAMETERS,
    tags: ['write'],
    summary: '展开为独立成品包（纯数据，不签名）',
  },
  {
    name: TOOL_PACK,
    description: PACK_TOOL_DESCRIPTION,
    parameters: PACK_TOOL_PARAMETERS,
    tags: ['write'],
    summary: '分发命名打包并列未绑定能力',
  },
  {
    name: TOOL_EXPORT,
    description: EXPORT_TOOL_DESCRIPTION,
    parameters: EXPORT_TOOL_PARAMETERS,
    tags: ['write'],
    summary: '校验后导出为单文件包',
  },
  {
    name: TOOL_IMPORT,
    description: IMPORT_TOOL_DESCRIPTION,
    parameters: IMPORT_TOOL_PARAMETERS,
    tags: ['write'],
    summary: '核验后导入到草稿目录',
  },
];

/** 组合问题的逐条文案：code + 字段 + 原因，与壳的面板同一口径。 */
const compositionIssueText = (issues: readonly CompositionIssue[]): string =>
  issues
    .map(
      (issue) =>
        `${issue.code}${issue.field === undefined ? '' : ` ${issue.field}`}：${issue.message}`,
    )
    .join('；');

/** 来源类型的中文名；FFA 额外带上信封声明的 origin。 */
const SOURCE_LABELS: Record<ImportSourceKind, (origin?: string) => string> = {
  file: () => '本地文件',
  paste: () => '粘贴文本',
  ffa: (origin) => (origin === undefined ? 'FFA 信封' : `FFA 信封（${origin}）`),
};

/* ── 工具返回 ───────────────────────────────────────────────────── */

const ok = (text: string): ToolOutcome => ({ text });

const failed = (text: string): ToolOutcome => ({ text, failed: true });

/** 取消只有一种表现：带码。草稿读取用 E_DRAFT_CANCELLED，导出 / 导入用 E_BUNDLE_CANCELLED。 */
const cancelled = (code: string): ToolOutcome => failed(`[${code}] ${CANCELLED_MESSAGE}`);

/** 导出 / 导入失败：稳定错误码 + 原因；只有 E_BUNDLE_PACK 才逐条列共享错误码。 */
function bundleFailureText(failure: BundleFailure): string {
  const head = `[${failure.code}] ${failure.reason}`;
  if (failure.code !== BUNDLE_ERROR_CODES.PACK || failure.issues.length === 0) return head;
  return `${head}\n${failure.issues.map(issueLine).join('\n')}`;
}

/** 导出 / 打包 / 导入成功：第一行人话，第二行格式版本、清单摘要与（有则）字节数。 */
function bundleSuccessText(
  head: string,
  result: { readonly formatVersion: number; readonly digest: string; readonly bytes?: number },
): string {
  const parts = [`格式版本：${result.formatVersion}`, `清单 sha256：${result.digest}`];
  if (result.bytes !== undefined) parts.push(`字节数：${result.bytes}`);
  return [head, parts.join('；')].join('\n');
}

type Arg<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/** 必填非空字符串参数。 */
function stringArg(args: Record<string, unknown>, field: string): Arg<string> {
  const value = args[field];
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, reason: `${field} 必须是非空字符串` };
  }
  return { ok: true, value };
}

/** 可选布尔参数：省略为 false，给了就必须是布尔值。 */
function booleanArg(args: Record<string, unknown>, field: string): Arg<boolean> {
  const value = args[field];
  if (value === undefined) return { ok: true, value: false };
  if (typeof value !== 'boolean') return { ok: false, reason: `${field} 必须是布尔值` };
  return { ok: true, value };
}

/** 面板 RPC 的参数：约定是单个对象，其余形状显式拒绝。 */
function argRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

const editorArgFailure = (hint: string): Record<string, unknown> => ({
  ok: false,
  code: EDITOR_ERROR_CODES.ARG,
  reason: `参数形状不对：${hint}`,
});

/** parameters 声明了 additionalProperties:false，handler 必须同样显式拒绝未知键。 */
function unknownArgs(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  return extra.length === 0 ? undefined : extra.join('、');
}

type StringList = { readonly ok: true; readonly list: string[] } | { readonly ok: false; readonly reason: string };

/** 可选的字符串数组参数：省略为空，重复项去重并保留首次出现的顺序。 */
function stringList(value: unknown, field: string): StringList {
  if (value === undefined) return { ok: true, list: [] };
  if (!Array.isArray(value)) return { ok: false, reason: `${field} 必须是字符串数组` };
  const list: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') return { ok: false, reason: `${field}[${index}] 必须是字符串` };
    if (!list.includes(item)) list.push(item);
  }
  return { ok: true, list };
}

type ParsedFacts = { readonly ok: true; readonly facts: TurnFacts } | { readonly ok: false; readonly reason: string };

function parseFacts(args: Record<string, unknown>): ParsedFacts {
  const triggers = stringList(args['triggers'], 'triggers');
  if (!triggers.ok) return triggers;
  const disabled = stringList(args['disabled'], 'disabled');
  if (!disabled.ok) return disabled;
  const unauthorized = stringList(args['unauthorized'], 'unauthorized');
  if (!unauthorized.ok) return unauthorized;
  return {
    ok: true,
    facts: {
      triggers: new Set(triggers.list),
      disabledModules: new Set(disabled.list),
      unauthorizedModules: new Set(unauthorized.list),
    },
  };
}

/* ── World ──────────────────────────────────────────────────────── */

export interface HumanlikeWorkshopOptions {
  readonly cfg: HumanlikeWorkshopSection;
  readonly dataDir: string;
  /** 身份推导的来源覆盖（测试用）；省略时读真实的家目录、当前目录与环境。 */
  readonly identity?: IdentityOptions;
  /** 登录的出网、时钟与密钥读取；省略时用全局 fetch 与真实时钟。 */
  readonly login?: LoginRuntimeOptions;
  /**
   * 开发者模式的密钥端口：私钥只经它读、只经它写（宿主 secret / storeSecret）。
   * 省略时签名入口明确拒绝，不生成默认密钥。
   */
  readonly secrets?: DeveloperSecrets;
}

export class HumanlikeWorkshopWorld implements World {
  readonly id = WORKSHOP_WORLD_ID;

  private readonly opts: HumanlikeWorkshopOptions;
  private readonly login: LoginManager;
  /** 开发者模式自己的运行记录：只有操作、结果码与文件数，环形缓冲。 */
  private readonly developerLog: DeveloperLogEntry[] = [];

  constructor(opts: HumanlikeWorkshopOptions) {
    this.opts = opts;
    this.login = new LoginManager({
      cfg: opts.cfg.login ?? HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
      ...(opts.login ?? {}),
    });
  }

  /** 制作者身份：手填优先，其次本次运行登录的账户，再次本机 git / gh / FFA 配置；都不联网。 */
  private authorIdentity(): AuthorIdentity {
    return effectiveAuthor(this.opts.cfg.author, {
      ...(this.opts.identity ?? {}),
      loginAccount: this.login.account(),
    });
  }

  /** 工坊不注入任何环境前缀。 */
  envPromptVars(): Record<string, string> | null {
    return null;
  }

  tools(): ToolDef[] {
    const handlers: Record<string, ToolDef['handler']> = {
      [TOOL_SCHEMA]: async (args) => {
        const extra = unknownArgs(args, []);
        return extra === undefined
          ? ok(schemaText())
          : failed(`未知参数：${extra}；${TOOL_SCHEMA} 不接受参数`);
      },
      [TOOL_TEMPLATE]: async (args) => this.template(args),
      [TOOL_VALIDATE]: async (args, ctx) => this.validate(args, ctx),
      [TOOL_PREVIEW]: async (args, ctx) => this.preview(args, ctx),
      [TOOL_TEST]: async (args, ctx) => this.test(args, ctx),
      [TOOL_SIMULATE]: async (args, ctx) => this.simulate(args, ctx),
      [TOOL_DEBUG]: async (args, ctx) => this.debug(args, ctx),
      [TOOL_DERIVE]: async (args, ctx) => this.derive(args, ctx),
      [TOOL_DIFF]: async (args, ctx) => this.diff(args, ctx),
      [TOOL_UPDATE]: async (args, ctx) => this.update(args, ctx),
      [TOOL_EXPAND]: async (args, ctx) => this.expand(args, ctx),
      [TOOL_PACK]: async (args, ctx) => this.pack(args, ctx),
      [TOOL_EXPORT]: async (args, ctx) => this.export(args, ctx),
      [TOOL_IMPORT]: async (args, ctx) => this.import(args, ctx),
    };
    return TOOL_SPECS.map((spec) => {
      const handler = handlers[spec.name];
      if (handler === undefined) throw new Error(`缺少工具处理函数：${spec.name}`);
      return {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        tags: spec.tags,
        handler,
      };
    });
  }

  private template(args: Record<string, unknown>): ToolOutcome {
    const extra = unknownArgs(args, ['kind']);
    if (extra !== undefined) return failed(`未知参数：${extra}；${TOOL_TEMPLATE} 只接受 kind`);

    const kind = args['kind'];
    if (!isTemplateKind(kind)) {
      return failed(`kind 必须是 ${TEMPLATE_KINDS.join(' 或 ')}，现在是 ${String(kind)}`);
    }
    // 与导出同一份身份推导：手填优先，其次本机 gh / git / FFA 配置。
    return ok(templateText(kind, this.authorIdentity().author));
  }

  private validate(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);

    const extra = unknownArgs(args, ['files', 'draft', 'composition']);
    if (extra !== undefined) {
      return failed(`未知参数：${extra}；${TOOL_VALIDATE} 只接受 files、draft 或 composition`);
    }

    const hasPackInput = args['files'] !== undefined || args['draft'] !== undefined;
    const compositionArg = args['composition'];
    if (!hasPackInput && compositionArg === undefined) {
      return failed('必须给 files、draft 或 composition 之一');
    }

    let packLine: string | undefined;
    let pack:
      | { readonly id: string; readonly version: string; readonly claims: PackClaims }
      | undefined;
    if (hasPackInput) {
      const input = this.readPackFiles(args['files'], args['draft'], ctx);
      if (!input.ok) return failed(input.reason);
      const files = input.files;

      if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);

      // 方言来自包根清单（testsSyntax）：这里不传任何覆盖，壳与工坊同一入口同一结果。
      const result = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
      if (!result.ok) return failed(failureText(result.issues));
      const baseLine = `通过：包 ${result.playbook.id}@${result.playbook.version}，模块 ${result.modules.length} 个，文件 ${files.length} 个。`;
      const hints = startupAuthorHints(result.modules);
      packLine = hints.length === 0 ? baseLine : `${baseLine}\n启停提示：\n${hints.map((line) => `- ${line}`).join('\n')}`;
      pack = {
        id: result.playbook.id,
        version: result.playbook.version,
        claims: {
          id: result.playbook.id,
          version: result.playbook.version,
          modules: result.modules.map((module) => ({
            id: module.id,
            toolIds: module.tools.map((tool) => tool.id),
            eventNames:
              module.events === undefined
                ? []
                : [
                    ...module.events.emit.map((item) => item.name),
                    ...module.events.on.map((item) => item.event),
                  ],
            stateNames: (module.state ?? []).map((item) => item.name),
            promptKeys: [
              module.prompt,
              ...(module.reads ?? []),
              ...(module.enabledBy === undefined ? [] : [module.enabledBy]),
            ],
          })),
        },
      };
    }

    if (compositionArg === undefined) return ok(packLine ?? '通过');
    const composition = this.checkComposition(compositionArg, pack);
    if (!composition.ok) return failed(composition.reason);
    return ok([packLine, composition.text].filter((line) => line !== undefined).join('\n'));
  }

  /**
   * 组合文档的校验（#61）：与壳共用共享包的 parseComposition / resolveComposition。
   * 只给文档时核对文档自身；同时给包时再核对包 id 已声明、覆盖绑定的版本是否陈旧，
   * 并用该包声明的事实跑一遍冲突裁决（工坊没有壳的面板登记表，面板键不参与）。
   */
  private checkComposition(
    value: unknown,
    pack?: { readonly id: string; readonly version: string; readonly claims: PackClaims },
  ): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
    const first = parseComposition(value);
    if (!first.ok) return { ok: false, reason: `组合档不合法：${compositionIssueText(first.issues)}` };
    const declared = compositionPackIds(first.composition);
    // 第二遍把「覆盖只能指向已声明的包」也核上：与壳保存组合时同一条规则。
    const second = parseComposition(first.composition, { knownPackIds: declared });
    if (!second.ok) return { ok: false, reason: `组合档不合法：${compositionIssueText(second.issues)}` };
    if (pack !== undefined && !declared.includes(pack.id)) {
      return {
        ok: false,
        reason:
          `包 ${pack.id} 不在组合声明的包里：` +
          `${declared.length === 0 ? '组合为空' : declared.join('、')}`,
      };
    }
    const enabled = second.composition.extensions.filter((item) => item.enabled).length;
    const lines = [
      `组合通过：primary ${second.composition.primary === '' ? '（空）' : second.composition.primary}，` +
        `扩展 ${second.composition.extensions.length} 个（启用 ${enabled}），覆盖 ${second.composition.overrides.length} 条。`,
    ];
    if (pack === undefined) {
      if (declared.length > 0) lines.push(`  声明的包：${declared.join('、')}`);
      lines.push('  只校验了组合文档本身；再给包文件才能跑冲突裁决与覆盖版本核对。');
    } else {
      lines.push(...compositionLines(resolveComposition([pack.claims], second.composition.overrides)));
    }
    return { ok: true, text: lines.join('\n') };
  }

  /** allowedRoots 配置拆成目录列表：多个目录用系统路径分隔符分隔。 */
  private allowedRootList(): string[] {
    return this.opts.cfg.allowedRoots
      .split(delimiter)
      .map((item) => item.trim())
      .filter((item) => item !== '')
  }

  /**
   * 模型给的绝对路径只允许落在数据目录或用户显式配置的白名单目录内
   * （worlds.humanlike-workshop.allowedRoots）。相对路径不受影响：它们已经按
   * 数据目录 / 草稿根解析，并由 realpath 前缀守卫逐段核对。
   */
  /** 未启用时不碰数据目录：相对路径与落在数据目录内的绝对路径都拒。 */
  private disabledOutProblem(out: string, message: string): string | undefined {
    if (this.opts.cfg.enabled) return undefined;
    const trimmed = out.trim();
    if (trimmed === '' || !isAbsolute(trimmed)) return message;
    const dataReal = realOrUndefined(resolve(this.opts.dataDir));
    return dataReal !== undefined && realTargetInside(dataReal, resolve(trimmed)).ok
      ? message
      : undefined;
  }

  private absolutePathProblem(raw: string, label: string): string | undefined {
    const trimmed = raw.trim();
    if (trimmed === '' || !isAbsolute(trimmed)) return undefined;
    // UNC / 设备路径交给各入口原有的守卫拒绝（带 [E_BUNDLE_PATH] / E_DRAFT_* 码）。
    if (trimmed.replace(/\//g, '\\').startsWith('\\\\')) return undefined;
    const target = resolve(trimmed);
    const roots = [resolve(this.opts.dataDir), ...this.allowedRootList().map((item) => resolve(item))];
    // 词法比较挡不住 junction：白名单目录自己可能就是指向别处的链接，按真实路径比。
    const inside = roots.some((root) => {
      const rootReal = realOrUndefined(root);
      return rootReal !== undefined && realTargetInside(rootReal, target).ok;
    });
    if (inside) return undefined;
    return (
      `${label} 的绝对路径不在允许目录内：${target}；` +
      '只允许数据目录或 worlds.humanlike-workshop.allowedRoots 里显式配置的目录，或改用相对路径'
    );
  }

  /**
   * files / draft 的统一读取与守卫：validate 与 preview 共用同一套路径检查。
   * 只读数据文件，绝不执行包内代码。
   */
  private readPackFiles(
    filesArg: unknown,
    draftArg: unknown,
    ctx: ToolCallContext,
  ): { readonly ok: true; readonly files: PackFile[] } | { readonly ok: false; readonly reason: string } {
    if (filesArg !== undefined && draftArg !== undefined) {
      return { ok: false, reason: 'files 与 draft 只能给一个' };
    }

    if (filesArg !== undefined) {
      if (!Array.isArray(filesArg)) return { ok: false, reason: 'files 必须是 {path, text} 数组' };
      const parsed: PackFile[] = [];
      for (const [index, item] of filesArg.entries()) {
        if (!isRecord(item) || typeof item['path'] !== 'string' || typeof item['text'] !== 'string') {
          return { ok: false, reason: `files[${index}] 必须是 {path: string, text: string}` };
        }
        parsed.push({ path: item['path'], text: item['text'] });
      }
      return { ok: true, files: parsed };
    }

    if (draftArg !== undefined) {
      if (typeof draftArg !== 'string' || draftArg.trim() === '') {
        return { ok: false, reason: 'draft 必须是非空字符串' };
      }
      const draftProblem = this.absolutePathProblem(draftArg, 'draft');
      if (draftProblem !== undefined) return { ok: false, reason: draftProblem };
      if (!this.opts.cfg.enabled) {
        return {
          ok: false,
          reason: '工坊未启用（worlds.humanlike-workshop.enabled=false），不读草稿目录；请直接传 files',
        };
      }
      const root = resolveDraftsRoot(this.opts.dataDir, this.opts.cfg.draftsRoot);
      if (!root.ok) return { ok: false, reason: `[${root.code}] ${root.reason}` };
      const drafted = readDraft(root.path, draftArg.trim(), ctx.signal);
      if (!drafted.ok) return { ok: false, reason: `[${drafted.code}] ${drafted.reason}` };
      return { ok: true, files: drafted.files };
    }

    return { ok: false, reason: '必须给 files 或 draft 之一' };
  }

  private preview(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);

    const extra = unknownArgs(args, ['files', 'draft', 'triggers', 'disabled', 'unauthorized']);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_PREVIEW} 只接受 files、draft、triggers、disabled、unauthorized`,
      );
    }

    const parsed = parseFacts(args);
    if (!parsed.ok) return failed(parsed.reason);

    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);

    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);

    const result = previewPack(input.files, parsed.facts);
    if (!result.ok) return failed(failureText(result.issues));
    return ok(renderPreview(result));
  }

  private test(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);

    const extra = unknownArgs(args, ['files', 'draft', 'counterexamples']);
    if (extra !== undefined) {
      return failed(`未知参数：${extra}；${TOOL_TEST} 只接受 files、draft、counterexamples`);
    }
    const counterexamples = booleanArg(args, 'counterexamples');
    if (!counterexamples.ok) return failed(counterexamples.reason);

    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);

    const result = runPackTests(input.files, {
      counterexamples: counterexamples.value,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });
    const text = renderTestRun(result);
    return result.ok ? ok(text) : failed(text);
  }

  /**
   * 模拟一段对话（#53）：共享解释器 + 内存状态，与壳同一套权限/包级判据。
   * 不执行包内代码，不读写运行时存档。
   */
  private simulate(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);
    const extra = unknownArgs(args, ['files', 'draft', 'turns', 'state', 'permissions', 'timezone']);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_SIMULATE} 只接受 files、draft、turns、state、permissions、timezone`,
      );
    }
    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);

    const turns = this.simulatedTurns(args['turns']);
    if (!turns.ok) return failed(turns.reason);
    const state = this.simulatedState(args['state']);
    if (!state.ok) return failed(state.reason);
    const permissions = this.simulatedPermissions(args['permissions']);
    if (!permissions.ok) return failed(permissions.reason);
    const rawTimezone = args['timezone'];
    if (rawTimezone !== undefined && (typeof rawTimezone !== 'string' || rawTimezone.trim() === '')) {
      return failed('timezone 必须是非空字符串（IANA 时区名）');
    }
    const timezone = typeof rawTimezone === 'string' ? rawTimezone.trim() : undefined;

    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);
    const result = validatePack({ files: input.files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
    if (!result.ok) return failed(failureText(result.issues));
    return ok(
      renderSimulation(
        simulateConversation({
          modules: result.modules,
          turns: turns.value,
          state: state.value,
          permissions: permissions.value,
          ...(timezone === undefined ? {} : { timezone }),
        }),
      ),
    );
  }

  /**
   * 行为调试器（#56）：共享解释器 + 内存回放 + 注入时钟。
   * 只读数据文件与内存状态，不执行包内代码，不读写运行时存档。
   */
  private debug(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);
    const extra = unknownArgs(args, [
      'files',
      'draft',
      'moduleId',
      'triggers',
      'disabled',
      'unauthorized',
      'state',
      'at',
      'timezone',
      'maxChars',
    ]);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_DEBUG} 只接受 files、draft、moduleId、triggers、disabled、unauthorized、state、at、timezone、maxChars`,
      );
    }
    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);

    const moduleId = args['moduleId'];
    if (moduleId !== undefined && (typeof moduleId !== 'string' || moduleId.trim() === '')) {
      return failed('moduleId 必须是非空字符串');
    }
    const triggers = stringList(args['triggers'], 'triggers');
    if (!triggers.ok) return failed(triggers.reason);
    const disabled = stringList(args['disabled'], 'disabled');
    if (!disabled.ok) return failed(disabled.reason);
    const unauthorized = stringList(args['unauthorized'], 'unauthorized');
    if (!unauthorized.ok) return failed(unauthorized.reason);
    const state = this.simulatedState(args['state']);
    if (!state.ok) return failed(state.reason);

    let at: number | undefined;
    if (args['at'] !== undefined) {
      if (typeof args['at'] !== 'string' || !Number.isFinite(Date.parse(args['at']))) {
        return failed('at 必须是 ISO 8601 时间字符串');
      }
      at = Date.parse(args['at']);
    }
    const timezone = args['timezone'];
    if (timezone !== undefined && (typeof timezone !== 'string' || timezone.trim() === '')) {
      return failed('timezone 必须是非空字符串（IANA 时区名）');
    }
    const maxChars = args['maxChars'];
    if (
      maxChars !== undefined &&
      (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 1)
    ) {
      return failed('maxChars 必须是正整数');
    }
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);

    const result = debugWorkshopPack({
      files: input.files,
      ...(moduleId === undefined ? {} : { moduleId: moduleId as string }),
      triggers: triggers.list,
      disabled: disabled.list,
      unauthorized: unauthorized.list,
      state: state.value,
      ...(at === undefined ? {} : { at }),
      ...(timezone === undefined ? {} : { timezone: timezone as string }),
      ...(maxChars === undefined ? {} : { maxChars: maxChars as number }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });
    return result.ok ? ok(result.document.text) : failed(result.text);
  }

  /* ── 继承与派生（#62） ──────────────────────────────────────── */

  /** 派生工具共用的上下文：草稿根、显式 allowedRoots 与本次制作者身份。 */
  private derivationContext(
    ctx: ToolCallContext,
  ): { readonly ok: true; readonly context: DerivationContext } | { readonly ok: false; readonly reason: string } {
    const resolved = resolveWorkshopPaths(this.opts.dataDir, this.opts.cfg.draftsRoot);
    if (!resolved.ok) return { ok: false, reason: `[${resolved.code}] ${resolved.reason}` };
    return {
      ok: true,
      context: {
        paths: resolved.paths,
        allowedRoots: this.allowedRootList(),
        author: this.authorIdentity().author,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      },
    };
  }

  /**
   * 父包选择参数（不带 parent id）：版本只接受精确 semver（查找时再核一次），
   * parentPath 必须是绝对路径，parentBundle 绝对路径过 allowedRoots 守卫，
   * parentDraft 只在工坊启用时可读。
   */
  private parentSelector(
    args: Record<string, unknown>,
  ): { readonly ok: true; readonly value: Omit<ParentSelection, 'parent'> } | { readonly ok: false; readonly reason: string } {
    const text = (field: string): string | undefined | { readonly reason: string } => {
      const raw = args[field];
      if (raw === undefined) return undefined;
      if (typeof raw !== 'string' || raw.trim() === '') return { reason: `${field} 必须是非空字符串` };
      return raw.trim();
    };
    const parentVersion = text('parentVersion');
    if (parentVersion !== undefined && typeof parentVersion === 'object') return { ok: false, reason: parentVersion.reason };
    const parentPath = text('parentPath');
    if (parentPath !== undefined && typeof parentPath === 'object') return { ok: false, reason: parentPath.reason };
    if (parentPath !== undefined && !isAbsolute(parentPath)) {
      return { ok: false, reason: `parentPath 必须是绝对路径（回执里列出的那个）：${parentPath}` };
    }
    const parentBundle = text('parentBundle');
    if (parentBundle !== undefined && typeof parentBundle === 'object') return { ok: false, reason: parentBundle.reason };
    const parentDraft = text('parentDraft');
    if (parentDraft !== undefined && typeof parentDraft === 'object') return { ok: false, reason: parentDraft.reason };
    if (parentDraft !== undefined && (isAbsolute(parentDraft) || isUncOrDevicePath(parentDraft))) {
      return {
        ok: false,
        reason: `parentDraft 只能是草稿根下的相对路径，不接受绝对路径或 UNC 路径：${parentDraft}`,
      };
    }

    for (const [value, label] of [
      [parentPath, 'parentPath'],
      [parentBundle, 'parentBundle'],
    ] as const) {
      if (value === undefined) continue;
      const problem = this.absolutePathProblem(value, label);
      if (problem !== undefined) return { ok: false, reason: problem };
    }
    if (parentDraft !== undefined && !this.opts.cfg.enabled) {
      return {
        ok: false,
        reason: '工坊未启用（worlds.humanlike-workshop.enabled=false），不读草稿目录；请先启用，或改用 parentBundle / 目录来源',
      };
    }
    return {
      ok: true,
      value: {
        ...(parentVersion === undefined ? {} : { parentVersion }),
        ...(parentPath === undefined ? {} : { parentPath }),
        ...(parentBundle === undefined ? {} : { parentBundle }),
        ...(parentDraft === undefined ? {} : { parentDraft }),
      },
    };
  }

  private derive(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(BUNDLE_ERROR_CODES.CANCELLED);
    const extra = unknownArgs(args, [
      'parent',
      'parentVersion',
      'parentPath',
      'parentBundle',
      'parentDraft',
      'id',
      'version',
      'name',
      'overwrite',
    ]);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_DERIVE} 只接受 parent、parentVersion、parentPath、parentBundle、parentDraft、id、version、name、overwrite`,
      );
    }
    const parent = stringArg(args, 'parent');
    if (!parent.ok) return failed(parent.reason);
    const selector = this.parentSelector(args);
    if (!selector.ok) return failed(selector.reason);
    const overwrite = booleanArg(args, 'overwrite');
    if (!overwrite.ok) return failed(overwrite.reason);
    const optional = (field: string): string | undefined | ToolOutcome => {
      const raw = args[field];
      if (raw === undefined) return undefined;
      if (typeof raw !== 'string' || raw.trim() === '') return failed(`${field} 必须是非空字符串`);
      return raw.trim();
    };
    const id = optional('id');
    if (id !== undefined && typeof id !== 'string') return id;
    const version = optional('version');
    if (version !== undefined && typeof version !== 'string') return version;
    const name = optional('name');
    if (name !== undefined && typeof name !== 'string') return name;

    if (!this.opts.cfg.enabled) {
      return failed('工坊未启用（worlds.humanlike-workshop.enabled=false），不写草稿目录；请先启用');
    }
    const context = this.derivationContext(ctx);
    if (!context.ok) return failed(context.reason);

    const result = derivePack({
      parent: parent.value,
      ...selector.value,
      ...(id === undefined ? {} : { id }),
      ...(version === undefined ? {} : { version }),
      ...(name === undefined ? {} : { name }),
      overwrite: overwrite.value,
      context: context.context,
    });
    if (!result.ok) return failed(bundleFailureText(result));

    const lines = [
      `派生完成：包 ${result.id}@${result.version} → ${result.draft}`,
      `父包：${result.parent.id}@${result.parent.version}（来源 ${PARENT_SOURCE_LABELS[result.parent.source]}）${result.parent.path}`,
      `派生记录：父包 ${result.record.parent.id}@${result.record.parent.version}` +
        `${result.record.parent.digest === undefined ? '' : `；基线摘要 ${result.record.parent.digest}`}`,
      `credits（${result.credits.length} 项）：${result.credits.join('、')}`,
      ...result.warnings,
    ];
    return ok(lines.join('\n'));
  }

  private diff(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);
    const extra = unknownArgs(args, ['files', 'draft', 'parentVersion', 'parentPath', 'parentBundle', 'parentDraft']);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_DIFF} 只接受 files、draft、parentVersion、parentPath、parentBundle、parentDraft`,
      );
    }
    const selector = this.parentSelector(args);
    if (!selector.ok) return failed(selector.reason);
    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);
    const context = this.derivationContext(ctx);
    if (!context.ok) return failed(context.reason);

    const result = diffPack({ files: input.files, ...selector.value, context: context.context });
    if (!result.ok) return failed(bundleFailureText(result));

    const counts = { added: 0, removed: 0, changed: 0, unchanged: 0 };
    for (const entry of result.entries) counts[entry.status] += 1;
    const lines = [
      `派生包：${result.child.id}@${result.child.version} ← 父包 ${result.parent.id}@${result.parent.version}（${result.parent.path}）`,
      result.baseAvailable
        ? `基线：${result.baseVersion} 可达，三方判定${result.baseReason === undefined ? '' : `（注意：${result.baseReason}）`}`
        : `基线：${result.baseVersion} 不可达${result.baseReason === undefined ? '' : `（${result.baseReason}）`}，只做两方判定`,
      `文件：新增 ${counts.added}、删除 ${counts.removed}、改动 ${counts.changed}、相同 ${counts.unchanged}`,
    ];
    for (const entry of result.entries) {
      if (entry.status === 'unchanged') continue;
      const mark = entry.status === 'added' ? '+' : entry.status === 'removed' ? '-' : '~';
      lines.push(`  ${mark} ${entry.path}${entry.conflict ? '（冲突）' : ''}`);
    }
    lines.push(
      result.conflicts.length === 0
        ? '冲突：无'
        : `冲突（${result.conflicts.length}）：${result.conflicts.map((entry) => `${entry.path}（${entry.reason ?? '冲突'}）`).join('；')}`,
    );
    return ok(lines.join('\n'));
  }

  private update(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(DRAFT_ERROR_CODES.CANCELLED);
    const extra = unknownArgs(args, ['files', 'draft', 'parentVersion', 'parentPath', 'parentBundle', 'parentDraft', 'apply']);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_UPDATE} 只接受 files、draft、parentVersion、parentPath、parentBundle、parentDraft、apply`,
      );
    }
    const apply = booleanArg(args, 'apply');
    if (!apply.ok) return failed(apply.reason);
    if (apply.value && args['files'] !== undefined) {
      return failed('apply=true 时必须用 draft 输入（合并结果要写回草稿目录），不能传 files');
    }
    const selector = this.parentSelector(args);
    if (!selector.ok) return failed(selector.reason);
    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);
    const draftName = typeof args['draft'] === 'string' ? args['draft'].trim() : undefined;
    const context = this.derivationContext(ctx);
    if (!context.ok) return failed(context.reason);

    const result = updatePack({
      files: input.files,
      ...(draftName === undefined || draftName === '' ? {} : { draft: draftName }),
      ...selector.value,
      apply: apply.value,
      context: context.context,
    });
    if (!result.ok) return failed(bundleFailureText(result));

    const lines = [
      `更新检查：派生包 ${result.child.id}@${result.child.version} ← 父包 ${result.parent.id}@${result.parent.version}`,
      result.applied ? `已写回草稿：${draftName ?? ''}` : '仅报告，未写入（apply=false）',
    ];
    for (const entry of result.merged) {
      if (entry.action === 'keep-child') continue;
      lines.push(`  ${entry.action} ${entry.path}：${entry.reason ?? ''}`);
    }
    lines.push(`冲突：${result.conflicts.length === 0 ? '无' : result.conflicts.map((entry) => entry.path).join('、')}`);
    lines.push(`credits（${result.credits.length} 项）：${result.credits.join('、')}`);
    lines.push(...result.warnings);
    return ok(lines.join('\n'));
  }

  private expand(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(BUNDLE_ERROR_CODES.CANCELLED);
    const extra = unknownArgs(args, ['files', 'draft', 'out', 'overwrite']);
    if (extra !== undefined) {
      return failed(`未知参数：${extra}；${TOOL_EXPAND} 只接受 files、draft、out、overwrite`);
    }
    const overwrite = booleanArg(args, 'overwrite');
    if (!overwrite.ok) return failed(overwrite.reason);
    let out = '';
    if (args['out'] !== undefined) {
      const parsed = stringArg(args, 'out');
      if (!parsed.ok) return failed(parsed.reason);
      out = parsed.value;
      const problem = this.absolutePathProblem(out, 'out');
      if (problem !== undefined) return failed(problem);
    }
    const disabledOut = this.disabledOutProblem(
      out,
      '工坊未启用（worlds.humanlike-workshop.enabled=false），不写工坊数据目录；请先启用，或把 out 写成数据目录之外的绝对路径',
    );
    if (disabledOut !== undefined) return failed(disabledOut);
    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);
    const context = this.derivationContext(ctx);
    if (!context.ok) return failed(context.reason);

    const result = expandPack({ files: input.files, out, overwrite: overwrite.value, context: context.context });
    if (!result.ok) return failed(bundleFailureText(result));

    return ok(
      [
        `展开完成：独立成品包 ${result.id}@${result.version} → ${result.out}`,
        `清单 sha256：${result.digest}；字节数：${result.bytes}`,
        `父包记录：${result.parentId}@${result.parentVersion}（成品不再引用父包）`,
        result.unsigned,
        ...result.warnings,
      ].join('\n'),
    );
  }

  /** turns：每轮的事实；省略是一轮空事实。 */
  private simulatedTurns(    value: unknown,
  ): { readonly ok: true; readonly value: SimulatedTurnInput[] } | { readonly ok: false; readonly reason: string } {
    if (value === undefined) return { ok: true, value: [{}] };
    if (!Array.isArray(value)) return { ok: false, reason: 'turns 必须是数组' };
    const turns: SimulatedTurnInput[] = [];
    for (const [index, item] of value.entries()) {
      if (!isRecord(item)) return { ok: false, reason: `turns[${index}] 必须是对象` };
      const extra = unknownArgs(item, ['triggers', 'disabled', 'unauthorized', 'at']);
      if (extra !== undefined) return { ok: false, reason: `turns[${index}] 未知参数：${extra}` };
      const triggers = stringList(item['triggers'], `turns[${index}].triggers`);
      if (!triggers.ok) return triggers;
      const disabled = stringList(item['disabled'], `turns[${index}].disabled`);
      if (!disabled.ok) return disabled;
      const unauthorized = stringList(item['unauthorized'], `turns[${index}].unauthorized`);
      if (!unauthorized.ok) return unauthorized;
      const rawAt = item['at'];
      if (rawAt !== undefined && (typeof rawAt !== 'string' || !Number.isFinite(Date.parse(rawAt)))) {
        return { ok: false, reason: `turns[${index}].at 必须是 ISO 8601 时间字符串` };
      }
      turns.push({
        triggers: triggers.list,
        disabled: disabled.list,
        unauthorized: unauthorized.list,
        ...(rawAt === undefined ? {} : { at: rawAt as string }),
      });
    }
    return { ok: true, value: turns };
  }

  /** state：模块 id → 状态名 → 初始值。 */
  private simulatedState(
    value: unknown,
  ): { readonly ok: true; readonly value: Record<string, Record<string, unknown>> } | { readonly ok: false; readonly reason: string } {
    if (value === undefined) return { ok: true, value: {} };
    if (!isRecord(value)) return { ok: false, reason: 'state 必须是对象（模块 id → 状态值）' };
    const out: Record<string, Record<string, unknown>> = {};
    for (const [moduleId, values] of Object.entries(value)) {
      if (!isRecord(values)) return { ok: false, reason: `state.${moduleId} 必须是对象` };
      out[moduleId] = { ...values };
    }
    return { ok: true, value: out };
  }

  /** permissions：模块 id → 声明的权限数组。 */
  private simulatedPermissions(
    value: unknown,
  ): { readonly ok: true; readonly value: Record<string, readonly string[]> } | { readonly ok: false; readonly reason: string } {
    if (value === undefined) return { ok: true, value: {} };
    if (!isRecord(value)) return { ok: false, reason: 'permissions 必须是对象（模块 id → 权限数组）' };
    const out: Record<string, readonly string[]> = {};
    for (const [moduleId, list] of Object.entries(value)) {
      const parsed = stringList(list, `permissions.${moduleId}`);
      if (!parsed.ok) return parsed;
      out[moduleId] = parsed.list;
    }
    return { ok: true, value: out };
  }

  /**
   * pack / export 共用的参数骨架：未知键、out、overwrite、启用检查与包输入读取。
   * outRequired=true 时 out 必填（export）；否则省略 / 空 = 导出目录（pack）。
   */
  private bundleArgs(
    args: Record<string, unknown>,
    ctx: ToolCallContext,
    options: { readonly tool: string; readonly outRequired: boolean; readonly allowVerbatim?: boolean },
  ):
    | {
        readonly ok: true;
        readonly files: PackFile[];
        readonly out: string;
        readonly overwrite: boolean;
        readonly verbatim: boolean;
      }
    | { readonly ok: false; readonly outcome: ToolOutcome } {
    const allowed = [
      'files',
      'draft',
      'out',
      'overwrite',
      ...(options.allowVerbatim === true ? ['verbatim'] : []),
    ];
    const extra = unknownArgs(args, allowed);
    if (extra !== undefined) {
      return {
        ok: false,
        outcome: failed(`未知参数：${extra}；${options.tool} 只接受 ${allowed.join('、')}`),
      };
    }

    let out = '';
    if (args['out'] !== undefined) {
      const parsed = stringArg(args, 'out');
      if (!parsed.ok) return { ok: false, outcome: failed(parsed.reason) };
      out = parsed.value;
    } else if (options.outRequired) {
      return { ok: false, outcome: failed('out 必须是非空字符串') };
    }
    const overwrite = booleanArg(args, 'overwrite');
    if (!overwrite.ok) return { ok: false, outcome: failed(overwrite.reason) };
    let verbatim = false;
    if (options.allowVerbatim === true) {
      const parsed = booleanArg(args, 'verbatim');
      if (!parsed.ok) return { ok: false, outcome: failed(parsed.reason) };
      verbatim = parsed.value;
    }
    const outProblem = this.absolutePathProblem(out, 'out');
    if (outProblem !== undefined) return { ok: false, outcome: failed(outProblem) };
    const disabledOut = this.disabledOutProblem(
      out,
      options.outRequired
        ? '工坊未启用（worlds.humanlike-workshop.enabled=false），不写工坊数据目录；请先启用，或把 out 写成数据目录之外的绝对路径'
        : '工坊未启用（worlds.humanlike-workshop.enabled=false），不写工坊数据目录；请先启用，或把 out 写成数据目录之外已存在的绝对目录',
    );
    if (disabledOut !== undefined) return { ok: false, outcome: failed(disabledOut) };

    const input = this.readPackFiles(args['files'], args['draft'], ctx);
    if (!input.ok) return { ok: false, outcome: failed(input.reason) };
    return { ok: true, files: input.files, out, overwrite: overwrite.value, verbatim };
  }

  private pack(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(BUNDLE_ERROR_CODES.CANCELLED);
    const parsed = this.bundleArgs(args, ctx, { tool: TOOL_PACK, outRequired: false });
    if (!parsed.ok) return parsed.outcome;

    const packRefusal = unsignedExportRefusal(parsed.files);
    if (packRefusal !== undefined) return failed(`[E_BUNDLE_UNSUPPORTED] ${packRefusal}`);

    const result = packBundle({
      files: parsed.files,
      outDir: parsed.out,
      overwrite: parsed.overwrite,
      dataDir: this.opts.dataDir,
      author: this.authorIdentity().author,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });
    if (!result.ok) return failed(bundleFailureText(result));

    const lines = [
      bundleSuccessText(
        `打包完成：包 ${result.id}@${result.version}，文件 ${result.files} 个 → ${result.file}`,
        result,
      ),
    ];
    const meta = formatPackMeta(result.meta);
    if (meta !== '') lines.push(meta);
    if (result.unbound.length === 0) {
      lines.push('未绑定能力：无');
    } else {
      lines.push(`未绑定能力（${result.unbound.length} 项）：`);
      for (const item of result.unbound) {
        lines.push(`- [${item.kind}] ${unboundLabel(item)}：${item.reason}`);
      }
    }
    return ok(lines.join('\n'));
  }

  private export(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(BUNDLE_ERROR_CODES.CANCELLED);
    const parsed = this.bundleArgs(args, ctx, {
      tool: TOOL_EXPORT,
      outRequired: true,
      allowVerbatim: true,
    });
    if (!parsed.ok) return parsed.outcome;

    if (parsed.verbatim) {
      const result = exportVerbatimPack({
        files: parsed.files,
        out: parsed.out,
        overwrite: parsed.overwrite,
        dataDir: this.opts.dataDir,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      });
      if (!result.ok) return failed(bundleFailureText(result));
      const tier = result.schemaVersion < SCHEMA_VERSION ? '已退役' : '版本高于当前支持';
      return ok(
        bundleSuccessText(
          `原样另存完成：包 ${result.id}@${result.version}（清单格式第 ${result.schemaVersion} 版，${tier}）、文件 ${result.files} 个 → ${result.out}；文件逐字节未改写、未写署名、未签名`,
          result,
        ),
      );
    }

    // verbatim 只读备份豁免；普通导出是无签名分发出口，含代码 / 脚本 / 界面文件的草稿拒绝。
    const exportRefusal = unsignedExportRefusal(parsed.files);
    if (exportRefusal !== undefined) return failed(`[E_BUNDLE_UNSUPPORTED] ${exportRefusal}`);

    const result = exportPack({
      files: parsed.files,
      out: parsed.out,
      overwrite: parsed.overwrite,
      dataDir: this.opts.dataDir,
      author: this.authorIdentity().author,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });
    if (!result.ok) return failed(bundleFailureText(result));
    const meta = formatPackMeta(result.meta);
    return ok(
      bundleSuccessText(
        `导出完成：包 ${result.id}@${result.version}，文件 ${result.files} 个 → ${result.out}`,
        result,
      ) + (meta === '' ? '' : `\n${meta}`),
    );
  }

  private import(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled(BUNDLE_ERROR_CODES.CANCELLED);

    const sourceKeys = [...Object.values(IMPORT_SOURCE_ARG), 'url'] as const;
    const extra = unknownArgs(args, [...sourceKeys, 'name', 'overwrite']);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_IMPORT} 只接受 ${[...sourceKeys, 'name', 'overwrite'].join('、')}`,
      );
    }
    const given = sourceKeys.filter((key) => args[key] !== undefined);
    if (given.length !== 1) {
      return failed(`${sourceKeys.join('、')} 必须给且只给一个`);
    }

    const sourceKey = given[0];
    if (sourceKey === undefined) {
      return failed(`${sourceKeys.join('、')} 必须给且只给一个`);
    }
    if (sourceKey === 'url') {
      const url = stringArg(args, 'url');
      if (!url.ok) return failed(url.reason);
      // 共享守卫还没落地：不发请求，也不另写一份更弱的守卫。
      return failed(bundleFailureText(urlImportFailure()));
    }

    let source: ImportSource;
    if (sourceKey === 'bundle') {
      const bundle = stringArg(args, 'bundle');
      if (!bundle.ok) return failed(bundle.reason);
      const bundleProblem = this.absolutePathProblem(bundle.value, 'bundle');
      if (bundleProblem !== undefined) return failed(bundleProblem);
      source = { kind: 'file', bundlePath: bundle.value };
    } else if (sourceKey === 'text') {
      const text = stringArg(args, 'text');
      if (!text.ok) return failed(text.reason);
      source = { kind: 'paste', text: text.value };
    } else if (sourceKey === 'ffa') {
      const ffa = args['ffa'];
      if (typeof ffa === 'string') {
        if (ffa.trim() === '') return failed('ffa 必须是非空字符串或对象');
        source = { kind: 'ffa', envelope: ffa };
      } else if (isRecord(ffa)) {
        source = { kind: 'ffa', envelope: ffa };
      } else {
        return failed('ffa 必须是 FFA 信封 JSON 字符串或对象');
      }
    } else {
      const unreachable: never = sourceKey;
      return failed(`未知导入来源：${String(unreachable)}`);
    }

    const name = args['name'];
    if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
      return failed('name 必须是非空字符串');
    }
    const overwrite = booleanArg(args, 'overwrite');
    if (!overwrite.ok) return failed(overwrite.reason);

    if (!this.opts.cfg.enabled) {
      return failed(
        '工坊未启用（worlds.humanlike-workshop.enabled=false），不写草稿目录；请先启用',
      );
    }
    const resolved = resolveWorkshopPaths(this.opts.dataDir, this.opts.cfg.draftsRoot);
    if (!resolved.ok) return failed(`[${resolved.code}] ${resolved.reason}`);

    const result = importBundle({
      source,
      ...(name === undefined ? {} : { name: name as string }),
      overwrite: overwrite.value,
      paths: resolved.paths,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });
    if (!result.ok) return failed(bundleFailureText(result));
    const backupNote =
      result.backup !== undefined && !result.backup.removed
        ? `\n旧草稿备份未清理：${result.backup.path}（请手工删除）`
        : '';
    const sourceLabel = SOURCE_LABELS[result.kind](
      result.kind === 'ffa' ? result.origin : undefined,
    );
    const meta = formatPackMeta(result.meta);
    return ok(
      bundleSuccessText(
        `导入完成：包 ${result.id}@${result.version}，文件 ${result.files} 个 → ${result.draft}${
          result.replaced ? '（已覆盖同路径草稿）' : ''
        }；来源：${sourceLabel}`,
        result,
      ) + (meta === '' ? '' : `\n${meta}`) + backupNote,
    );
  }

  webUi(language?: Language): WorldWebUiDecl {
    void language;
    const identity = this.authorIdentity();
    const login = this.login.snapshot();
    return {
      label: '人味工坊',
      lamps: [
        {
          label: '工坊',
          state: this.opts.cfg.enabled ? 'online' : 'offline',
          hint: this.opts.cfg.enabled ? '已启用' : '未启用（不读草稿目录）',
        },
        {
          label: '身份',
          state: identity.author === '' ? 'offline' : 'online',
          hint:
            identity.author === ''
              ? '未填写，导出前会提示'
              : `${identity.author}（${AUTHOR_SOURCE_LABELS[identity.source]}）`,
        },
        {
          label: '账户',
          state: login.account !== null ? 'online' : 'offline',
          hint:
            login.account !== null
              ? `已登录：${login.account}`
              : login.supported
                ? '未登录（登录只作 author 默认值）'
                : `未支持：${login.unavailableReason ?? '未配置'}`,
        },
      ],
      // 装订台：只声明一个面板，与壳同一套原件。五个抽屉由台面自己的把手条切换。
      // 原 4 个面板的 RPC 与 mount 都保留，由抽屉的 call 转发进去。
      panels: [
        {
          id: DESK_PANEL_ID,
          title: '装订台',
          description: DESK_HANDLE_SPECS.map(
            (handle) => `${handle.title}：${handle.question}${handle.plain}${DESK_DRAWER_CONTENT[handle.id]}`,
          ).join(' '),
        },
      ],
      config: [HUMANLIKE_WORKSHOP_CONFIG_GROUP],
      invoke: async (panel, method, args) => this.invoke(panel, method, args),
    };
  }

  /** 抽屉自己的三个方法。call 校验参数后原样交回 invoke，不缓存、不改写结果。 */
  private async invokeDesk(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'copy') return deskCopyForBrowser();
    if (method === 'snapshot') {
      const state = this.state();
      const rootError = state['draftsRootError'] as { reason?: string } | undefined;
      return deskSnapshot({
        enabled: state['enabled'] === true,
        draftsRoot: typeof state['draftsRoot'] === 'string' ? state['draftsRoot'] : null,
        author: typeof state['author'] === 'string' ? state['author'] : '',
        authorSourceLabel:
          typeof state['authorSourceLabel'] === 'string' ? state['authorSourceLabel'] : '',
        ...(rootError?.reason === undefined ? {} : { error: rootError.reason }),
      });
    }
    if (method === 'call') {
      const forward = deskForward(args);
      return this.invoke(forward.target, forward.method, forward.args);
    }
    throw new Error(`未知的装订台方法：${method}（只支持 ${DESK_OWN_METHODS.join(' / ')}）`);
  }

  /** 面板 RPC：status 只有 state；account 管登录与登出；editor 管草稿表单（全部 POST）。 */
  private async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    // 装订台抽屉：文案、快照与一个转发。转发原样交回本方法，判据都在原处。
    if (isDeskPanel(panel)) return this.invokeDesk(method, args);
    if (panel === 'status') {
      if (method !== 'state') throw new Error(`未知方法：${method}`);
      return this.state();
    }
    if (panel === 'editor') return this.editorInvoke(method, args);
    if (panel === 'developer') return this.developerInvoke(method, args);
    if (panel !== 'account') throw new Error(`未知面板：${panel}`);

    switch (method) {
      case 'state':
        return this.state();
      case 'ffaStart': {
        const result = await this.login.beginFfa(args[0] === true);
        return result.ok ? { ok: true, ...result.value } : result;
      }
      case 'ffaComplete': {
        const callback = args[0];
        if (typeof callback !== 'string' || callback.trim() === '') {
          return loginFailure('E_LOGIN_STATE', '回调地址必须是非空字符串');
        }
        const result = await this.login.completeFfa(callback.trim());
        return result.ok ? { ok: true, ...result.value } : result;
      }
      case 'githubStart': {
        const result = await this.login.beginGithub(args[0] === true);
        return result.ok ? { ok: true, ...result.value } : result;
      }
      case 'githubPoll':
        return this.login.pollGithub();
      case 'cancel':
        this.login.cancel();
        return { ok: true };
      case 'logout':
        this.login.logout();
        return this.state();
      default:
        throw new Error(`未知方法：${method}`);
    }
  }

  /**
   * 表单编辑面板的 RPC。全部是普通请求（宿主按 POST 路由），没有 signal：
   * 改动数 / 字节 / 草稿名长度由 editor.ts 自设上限，读写都是同步操作。
   * 工坊未启用时一律拒绝并提示，不建草稿根、不读目录。
   */
  private editorInvoke(method: string, args: readonly unknown[]): unknown {
    if (!this.opts.cfg.enabled) {
      return {
        ok: false,
        code: EDITOR_ERROR_CODES.DISABLED,
        reason:
          '工坊未启用（worlds.humanlike-workshop.enabled=false），不能读写草稿；请先在设置里启用',
      };
    }
    const resolved = resolveWorkshopPaths(this.opts.dataDir, this.opts.cfg.draftsRoot);
    if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason };
    const paths = resolved.paths;

    switch (method) {
      case 'drafts':
        return listDrafts(paths);
      case 'mixSource':
      case 'mixHistory':
      case 'mixArchiveHistory':
      case 'mixPreview':
      case 'mixApply':
      case 'mixUndo':
      case 'mixExport':
        return mixInvoke(paths, method, argRecord(args[0]), () => this.authorIdentity().author);
      case 'read': {
        const arg = argRecord(args[0]);
        if (arg === undefined) return editorArgFailure('read 的参数是 [{ name }]');
        return readDraftForm(paths, arg['name']);
      }
      case 'model': {
        const arg = argRecord(args[0]);
        if (arg === undefined) return editorArgFailure('model 的参数是 [{ name }]');
        return formModelOf(paths, arg['name']);
      }
      case 'validateField': {
        const arg = argRecord(args[0]);
        if (arg === undefined) return editorArgFailure('validateField 的参数是 [{ name, file, key, value }]');
        return checkDraftField(paths, arg['name'], arg['file'], arg['key'], arg['value']);
      }
      case 'validateNode': {
        const arg = argRecord(args[0]);
        if (arg === undefined) return editorArgFailure('validateNode 的参数是 [{ name, edit }]');
        return checkDraftNode(paths, arg['name'], arg['edit']);
      }
      case 'preview': {
        const arg = argRecord(args[0]);
        if (arg === undefined) return editorArgFailure('preview 的参数是 [{ name, edits?, nodeEdits?, removeUnknown? }]');
        return previewDraftForm(paths, arg['name'], arg['edits'], arg['nodeEdits'], arg['removeUnknown']);
      }
      case 'save': {
        const arg = argRecord(args[0]);
        if (arg === undefined) return editorArgFailure('save 的参数是 [{ name, edits?, nodeEdits?, removeUnknown?, expectedHash }]');
        return saveDraftForm(paths, arg['name'], arg['edits'], arg['expectedHash'], arg['nodeEdits'], arg['removeUnknown']);
      }
      default:
        throw new Error(`未知方法：${method}`);
    }
  }

  /**
   * 开发者模式面板的 RPC。全部是同步内存 / 草稿操作，没有 signal：
   * 改动数、字节、日志大小由共享包与 developer.ts 自设上限；
   * 不在任何分支 import / eval / vm 包内代码，也不起 worker 或子进程。
   */
  private developerInvoke(method: string, args: readonly unknown[]): unknown {
    if (!this.opts.cfg.enabled) {
      return {
        ok: false,
        code: EDITOR_ERROR_CODES.DISABLED,
        reason:
          '工坊未启用（worlds.humanlike-workshop.enabled=false），不能读写草稿；请先在设置里启用',
      }
    }
    const resolved = resolveWorkshopPaths(this.opts.dataDir, this.opts.cfg.draftsRoot)
    if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason }
    const paths = resolved.paths
    const arg = argRecord(args[0])
    const need = (hint: string): DeveloperFailure => ({
      ok: false,
      code: DEVELOPER_ERROR_CODES.ARG,
      reason: `参数形状不对：${hint}`,
    })
    /** 读草稿；失败沿用 E_DRAFT_* / E_EDITOR_* 码。 */
    const draft = (name: unknown): { readonly ok: true; readonly files: PackFile[] } | DeveloperFailure => {
      const checked = checkDraftName(name)
      if (typeof checked !== 'string') return checked
      const read = readDraft(paths.draftsRoot, checked)
      if (!read.ok) return { ok: false, code: read.code, reason: read.reason }
      return { ok: true, files: read.files }
    }

    const run = (): unknown => {
      switch (method) {
        case 'drafts':
          return listDrafts(paths)
        case 'sdk':
          return sdkInfo()
        case 'source':
          return arg === undefined ? need('source 的参数是 [{ name }]') : readSource(paths, arg['name'])
        case 'sourceSave':
          return arg === undefined
            ? need('sourceSave 的参数是 [{ name, edits, expectedHash }]')
            : saveSourceEdits(paths, arg['name'], arg['edits'], arg['expectedHash'])
        case 'sourceReplace':
          return arg === undefined
            ? need('sourceReplace 的参数是 [{ name, file, text, expectedHash }]')
            : saveSourceText(paths, arg['name'], arg['file'], arg['text'], arg['expectedHash'])
        case 'reviewed': {
          if (arg === undefined) return need('reviewed 的参数是 [{ name }]')
          const read = draft(arg['name'])
          return read.ok ? reviewInventory(read.files) : read
        }
        case 'logs':
          return readLogs(
            this.developerLog,
            arg === undefined ? undefined : arg['external'],
            { dataDir: this.opts.dataDir, configuredRoots: this.allowedRootList() },
          )
        case 'tests': {
          if (arg === undefined) return need('tests 的参数是 [{ name, counterexamples? }]')
          const read = draft(arg['name'])
          return read.ok
            ? runDeveloperTests(read.files, { counterexamples: arg['counterexamples'] === true })
            : read
        }
        case 'signing':
          return signingStatus(this.opts.secrets)
        case 'key':
          return arg === undefined
            ? need('key 的参数是 [{ value }]')
            : storeSigningKey(this.opts.secrets, arg['value'])
        case 'sign': {
          if (arg === undefined) return need('sign 的参数是 [{ name, out?, overwrite? }]')
          const read = draft(arg['name'])
          if (!read.ok) return read
          const out = arg['out']
          if (typeof out === 'string' && out.trim() !== '') {
            const guard = this.absolutePathProblem(out, 'out')
            if (guard !== undefined) {
              return { ok: false, code: BUNDLE_ERROR_CODES.PATH, reason: guard }
            }
          }
          return signBundle({
            files: read.files,
            author: this.authorIdentity().author,
            secrets: this.opts.secrets,
            dataDir: this.opts.dataDir,
            ...(typeof out === 'string' ? { out } : {}),
            overwrite: arg['overwrite'] === true,
          })
        }
        case 'review': {
          if (arg === undefined) return need('review 的参数是 [{ name, bundle? }]')
          const read = draft(arg['name'])
          if (!read.ok) return read
          const bundleText = arg['bundle']
          return reviewPreparation(
            read.files,
            typeof bundleText === 'string' ? { bundleText } : {},
          )
        }
        default:
          throw new Error(`未知方法：${method}`)
      }
    }

    const result = run()
    this.recordDeveloper(
      logEntry(
        method,
        isRecord(result)
          ? {
              ok: result['ok'] === true,
              ...(typeof result['code'] === 'string' ? { code: result['code'] } : {}),
            }
          : { ok: true },
      ),
    )
    return result
  }

  /** 记一条开发者运行记录：环形缓冲，绝不记参数、路径或密钥。 */
  private recordDeveloper(entry: DeveloperLogEntry): void {
    this.developerLog.push(entry)
    const limit = 200
    if (this.developerLog.length > limit) {
      this.developerLog.splice(0, this.developerLog.length - limit)
    }
  }

  private state(): Record<string, unknown> {
    const root = resolveDraftsRoot(this.opts.dataDir, this.opts.cfg.draftsRoot);
    const identity = this.authorIdentity();
    return {
      world: this.id,
      enabled: this.opts.cfg.enabled,
      draftsRoot: root.ok ? root.path : null,
      ...(root.ok ? {} : { draftsRootError: { code: root.code, reason: root.reason } }),
      author: identity.author,
      authorSource: identity.source,
      authorSourceLabel: AUTHOR_SOURCE_LABELS[identity.source],
      implementations: [...WORKSHOP_IMPLEMENTATIONS.keys()],
      login: this.login.snapshot(),
    };
  }

  /* ── 生命周期：本票不连平台、不推事件、不调模型；stop 只中止登录请求 ── */

  async start(_host: WorldHost): Promise<void> {}

  async stop(): Promise<void> {
    this.login.stop();
  }
}

export const HUMANLIKE_WORKSHOP: WorldDefinition<HumanlikeWorkshopSection> = {
  id: WORKSHOP_WORLD_ID,
  label: '人味工坊',
  // 嵌套的 login 段每次也给新对象：部署侧合并会就地改它，不能共享默认值。
  defaults: () => ({
    ...HUMANLIKE_WORKSHOP_DEFAULTS,
    login: { ...HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS },
  }),
  preflight: () => {
    // 两包同时启用时共享 schema 必须是同一份：版本登记在各自模块加载时写入。
    const conflict = versionConflict(SELF_VERSION);
    if (conflict) throw new Error(conflict.message);
  },
  create: (ctx) =>
    new HumanlikeWorkshopWorld({
      cfg: ctx.cfg,
      dataDir: ctx.dataDir,
      // 只传读取入口：FFA secret 在兑换那一步才按名字读。
      login: { secret: (name) => ctx.secret(name) },
      // 开发者模式的签名私钥只经宿主 secret 读、storeSecret 写；工坊不自己落盘。
      secrets: {
        secret: (name) => ctx.secret(name),
        storeSecret: (name, value) => ctx.storeSecret(name, value),
      },
    }),
  // 实例的 tools() 与这里一一对应；本票不推出事件。
  describe: {
    tools: TOOL_SPECS.map(({ name, description, parameters, tags, summary }) => ({
      name,
      description,
      parameters,
      tags,
      summary,
    })),
    events: [],
  },
};
