/**
 * 包管理与升级策略：内置包/用户包分开，同 id 默认拒绝，显式确认后才替换或升级。
 *
 * 两步，缺一不可：
 * 1. plan(sourceDir, options)：只读。校验来源包、定位当前包、算权限/工具差异，
 *    返回带确认令牌的提案；同 id 内置包、同版本「升级」都在这里被拒。
 * 2. apply(proposal, confirmation)：令牌必须是 plan 发出、未过期、未使用过的一次性
 *    nonce，且提案内容（包、当前包、替换台账快照）与发令牌时一致。
 *
 * 确认令牌不是可重算的哈希：它由服务端随机生成，只存在本进程内存里，apply 取走即作废。
 * 重算或伪造的令牌不在表里，一律拒绝；过期或失败的提案都要重新 plan。
 *
 * apply 的提交顺序可回滚：先写完整副本并复核，再备份要改的文件，然后按
 * 「旧授权/待确认 → 替换台账 → 公钥与隔离选择 → 包目录」提交；失败时按相反顺序恢复。
 * `ok:false` 且没有 `partial` 时保证没有任何文件被改动；回滚本身失败才返回 `partial`，
 * 并给出人工恢复步骤。
 *
 * plan/apply 只供面板 RPC 与测试调用，不注册成模型可见工具：模型不能自己确认替换或升级。
 * 不执行包内代码，不调模型，不出网。
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_ISOLATION_LEVEL,
  ERROR_CODES,
  SCHEMA_VERSION,
  applySourceEdits,
  bundleText,
  classifyFile,
  documentRecord,
  entryReferencesTimers,
  fileManifestText,
  formatPackMeta,
  listOf,
  manifestEntriesOf,
  normalizePath,
  parseSourceDocument,
  samePackMeta,
  undeclaredPackFiles,
  validatePack,
} from 'humanlike-playbook-schema';
import type {
  Bundle,
  HostApi,
  ImplementationInfo,
  IsolationLevel,
  IsolationLookup,
  PackFile,
  PackMeta,
  Playbook,
  ValidationIssue,
} from 'humanlike-playbook-schema';
import type { Clock } from '../clock.ts';
import { SYSTEM_CLOCK } from '../clock.ts';
import type { AuthorizationLedger } from '../ledger.ts';
import {
  grantMigrationDecision,
  grantMigrationLines,
  grantMigrationMoves,
  planGrantMigration,
} from '../authorization/migration.ts';
import type { GrantMigrationPreview } from '../authorization/migration.ts';
import {
  builtinPacksRoot,
  isInsideRoot,
  locatePack,
  packsRootProblem,
  readPackDirectory,
  realOrUndefined,
  realTargetInside,
  resolvePacksRoot,
  toolIdProblemIn,
} from '../loader.ts';
import type { PackOrigin } from '../loader.ts';
import type { PendingStore } from '../pending.ts';
import type { FetchPort } from '../registry.ts';
import { IMPLEMENTATION_INFOS } from '../registry.ts';
import type { ResolveHost } from '../implementations/corpus/url.ts';
import { compareCodePoints } from 'humanlike-playbook-schema';
import { TOKEN_TTL_MS, firstIssueDetail, messageOf } from '../util.ts';
import { diffLines, diffPacks, summarizePack } from './diff.ts';
import type { PackPermissionDiff, PackSummary } from './diff.ts';
import { fingerprintFiles, sameStamp } from './fingerprint.ts';
import type { PackStamp } from './fingerprint.ts';
import {
  readPackImportSource,
  type PackImportAuthorizer,
  type PackImportSource,
  type PackImportSourceKind,
} from './import.ts';
import { overridesPath, readOverrides, writeOverrides } from './overrides.ts';
import type { OverridesSnapshot, PackOverrideRecord } from './overrides.ts';
import { compareSemver } from './semver.ts';
import { IsolationStore } from '../reviewed/isolation.ts';
import { TrustStore } from '../reviewed/trust.ts';
import {
  REVIEW_ERROR_CODES,
  contentHashOf,
  ed25519Verifier,
  reviewBundle,
  type ReviewedContent,
} from '../reviewed/manifest.ts';
import { installPreview } from '../reviewed/install.ts';

/**
 * 包动作。语义收在一张表里（摘要文案、替换台账策略），不在流程里散落 if。
 * - install：同 id 没有任何现有包（内置/用户都没有）。
 * - replace-builtin：同 id 内置包被显式替换（必须先预览）。
 * - upgrade / downgrade：现有用户包按 semver 比较；降级同样要显式确认。
 */
export type PackAction = 'install' | 'replace-builtin' | 'upgrade' | 'downgrade';

export interface PackCandidate extends PackStamp {
  readonly files: readonly PackFile[];
}

export interface PackCurrent extends PackCandidate {
  readonly origin: PackOrigin;
}

/**
 * 受审代码预览：签名/信任状态、代码文件、隔离级别选择。
 * 只是给人看的决定材料；真正的判定在 reviewBundle 与 apply 的复核里。
 */
interface PackReviewSummary {
  readonly signature: 'valid' | 'not_required';
  readonly trust: 'new' | 'trusted' | 'not_required';
  /** 只在有签名时出现。 */
  readonly publicKey?: string;
  readonly codeFiles: readonly string[];
  readonly scriptFiles: readonly string[];
  readonly uiFiles: readonly string[];
  /** 作者建议的运行时限（#124）：安装预览展示，只可缩短。 */
  readonly recommendedTimeouts?: readonly { readonly moduleId: string; readonly timeoutMs: number }[];
  readonly isolation?: IsolationLookup;
  /** 安装预览全文（代码文件、作者、签名/信任、隔离级别选项）。 */
  readonly previewText: string;
}

/** 一次预览的完整结果；confirmToken 是唯一能推动 apply 的凭证（一次性）。 */
export interface PackProposal {
  readonly action: PackAction;
  readonly id: string;
  /** 来源类型：local（目录/文件）、paste、url、ffa。 */
  readonly source: PackImportSourceKind;
  readonly current?: PackCurrent;
  readonly incoming: PackCandidate;
  readonly permissionDiff: PackPermissionDiff;
  /**
   * 升级后的授权去向：哪些 A 级会迁到新版本键、哪些要重问及原因。
   * 安装/降级是 mode=void（不迁移，旧授权一律作废）。apply 按同一份计划执行。
   */
  readonly grantMigration: GrantMigrationPreview;
  /** 包根元信息（author / credits / license / homepage）：预览时显示，安装后随包保留。 */
  readonly meta?: PackMeta;
  /** 受审代码预览；纯数据包也有（说明不需要签名）。 */
  readonly review?: PackReviewSummary;
  /**
   * 已核验的受审内容（内部凭证）：apply 在写盘前用它复核签名与逐文件哈希。
   * 不放进对外文案；调用方原样传回 proposal 即可。
   */
  readonly reviewed?: ReviewedContent;
  readonly confirmToken: string;
  readonly summary: string;
  readonly lines: readonly string[];
}

export type PackRejectCode =
  | 'no-source'
  | 'invalid-pack'
  | 'invalid-tool-id'
  | 'current-unreadable'
  | 'current-invalid'
  /** 授权台账读不了：无法预览或执行升级后的授权迁移。 */
  | 'ledger-unreadable'
  | 'same-id-builtin'
  | 'same-version'
  | 'unchanged'
  /** 来源不是合法的单文件 bundle（格式、版本、形状、哈希或身份不一致）。 */
  | 'invalid-bundle'
  /** 超过 bundle 字节上限。 */
  | 'too-large'
  /** 网址导入没有 B 级授权或私人原话核对。 */
  | 'unauthorized'
  /** 网址导入没有网络端口。 */
  | 'network-unavailable'
  /** 网址守卫或抓取失败（内网地址、超时、字节上限、HTTP 错误等）。 */
  | 'fetch-failed'
  /** 含代码/脚本却没有作者签名（或目录来源根本没有签名清单）。 */
  | 'unsigned-code'
  /** 第一次见到的作者公钥：需要用户确认（acceptNewKey）后重新预览。 */
  | 'untrusted-key'
  /** 作者公钥与已固定的不同：必须醒目重确认。 */
  | 'changed-key'
  /** 作者签名无效。 */
  | 'invalid-signature';

export type PackPlan =
  | { readonly ok: true; readonly proposal: PackProposal }
  | {
      readonly ok: false;
      readonly code: PackRejectCode;
      readonly reason: string;
      readonly issues?: readonly ValidationIssue[];
    };

export interface PackApplySuccess {
  readonly ok: true;
  readonly id: string;
  readonly version: string;
  readonly action: PackAction;
  readonly revokedGrants: number;
  /** 从旧版本键迁到新版本键、原样保留到期时间的 A 级授权条数。 */
  readonly migratedGrants: number;
  /** 旧记录已删、但目标键上已有等价授权：没有真正丢失授权。 */
  readonly skippedGrants: number;
  readonly voidedPending: number;
  /** 非致命遗留（例如旧目录清理失败）；新包已经装好。 */
  readonly warnings?: readonly string[];
}

export interface PackApplyFailure {
  readonly ok: false;
  readonly reason: string;
  /**
   * 只有回滚本身失败才出现：磁盘上可能留下半套状态，按 recovery 人工恢复。
   * 没有这一项时保证没有任何文件被改动。
   */
  readonly partial?: {
    readonly recovery: string;
    readonly leftover: readonly string[];
  };
}

export type PackApplyResult = PackApplySuccess | PackApplyFailure;

export interface PackPlanOptions {
  /** 显式要求替换同 id 的内置包；缺省 false（默认拒绝）。 */
  readonly replaceBuiltin?: boolean;
  /**
   * 用户已确认首次见到的作者公钥（TOFU）。缺省 false：新键返回 untrusted-key，
   * 预览里显示指纹，确认后再带着它重新 plan。
   */
  readonly acceptNewKey?: boolean;
}

/** apply 的附加确认：隔离级别是安装弹窗里的选择（默认阻断）。 */
interface PackApplyOptions {
  /**
   * 用户在弹窗里选的隔离级别。省略时用保存过的选择；没有保存过则按默认阻断
   * （弹窗的默认项）。选择按「包 id + 内容哈希」保存，包内容一变就重新询问。
   */
  readonly isolation?: IsolationLevel;
}

export interface PackManagerOptions {
  /** 壳的安装目录：内置包在 <packageDir>/packs。 */
  readonly packageDir: string;
  readonly dataDir: string;
  /** 用户包根；空 = <dataDir>/humanlike-remake/packs。传函数就每次现读（配置段热改）。 */
  readonly packsRoot?: string | (() => string);
  /**
   * 授权台账；升级/替换时按权限差异逐条迁移 A 级（见 authorization/migration.ts），
   * 安装/降级时旧授权整体作废。必填：漏传会静默跳过迁移与作废。
   */
  readonly ledger: AuthorizationLedger;
  /** 待确认队列；替换/升级成功后旧请求作废。必填：漏传会静默跳过作废。 */
  readonly pending: PendingStore;
  /** @internal 测试缝：时间来源。 */
  readonly clock?: Clock;
  /** 写权守卫：返回原因即拒绝写。必填：apply 的每个写点前都复读它。 */
  readonly assertWritable: () => string | undefined;
  /** @internal 测试缝：预审实现表；缺省用壳的真实目录。 */
  readonly implementations?: ReadonlyMap<string, ImplementationInfo>;
  /**
   * 网络端口：只有网址导入用。缺省时网址导入明确失败，不发请求。
   * 生产由入口注入（壳的 GLOBAL_FETCH），测试注入假实现。
   */
  readonly fetch?: FetchPort;
  /**
   * 网址导入的 B 级授权核对：面板 RPC 确认后传入。缺省视为未授权（不发请求）。
   * PackManager 不持有授权服务：包还没装，没有工具身份可判，授权由入口完成。
   */
  readonly authorizeImport?: PackImportAuthorizer;
  /**
   * 网址导入前的私人原话核对：返回原因即拒绝。缺省时网址导入明确失败（无法核对就不发）。
   * 生产把当轮上下文的 privateLeakOf 包成这个端口。
   */
  readonly privateLeakCheck?: (text: string) => string | undefined;
  /** @internal 测试缝：网址守卫的 DNS 解析；缺省用真实解析。 */
  readonly resolveHost?: ResolveHost;
  /** 作者公钥信任锚；缺省用 <dataDir>/humanlike-remake/reviewed-trust.json。 */
  readonly trust?: TrustStore;
  /** 隔离级别选择；缺省用 <dataDir>/humanlike-remake/isolation.json。 */
  readonly isolation?: IsolationStore;
  /**
   * 安装成功后通知入口：包目录和替换台账记进启动基线。
   * 不接这个端口，面板装完包重启就会被守卫判成异常并转只读。
   */
  readonly onInstalled?: (wroteOverrides: boolean) => void;
  /** 同步包裹整次提交，给入口延迟基线写入，失败时不把中途状态记成新基线。 */
  readonly recordOnSuccess?: (commit: () => PackApplyResult) => PackApplyResult;
}

/* ── 动作语义表 ─────────────────────────────────────────────────── */

interface PackActionSpec {
  /** 预览第一行摘要。 */
  summarize(current: PackCurrent | undefined, incoming: PackCandidate): string;
  /**
   * 替换台账策略：
   * - never：不写（全新安装没有可绑定的内置包）。
   * - always：写（显式替换内置包）。
   * - refresh-user：当前是用户包且已有记录时刷新（版本/指纹变了，批准要跟着更新）。
   */
  readonly overridePolicy: 'never' | 'always' | 'refresh-user';
}

const PACK_ACTIONS: Readonly<Record<PackAction, PackActionSpec>> = {
  install: {
    overridePolicy: 'never',
    summarize: (_current, incoming) => `安装包 ${incoming.id}@${incoming.version}`,
  },
  'replace-builtin': {
    overridePolicy: 'always',
    summarize: (current, incoming) =>
      `显式替换内置包 ${incoming.id}：内置 ${current?.version ?? '未知'} → 用户包 ${incoming.version}`,
  },
  upgrade: {
    overridePolicy: 'refresh-user',
    summarize: (current, incoming) =>
      `升级包 ${incoming.id}：${current?.version ?? '未知'} → ${incoming.version}`,
  },
  downgrade: {
    overridePolicy: 'refresh-user',
    summarize: (current, incoming) =>
      `降级包 ${incoming.id}：${current?.version ?? '未知'} → ${incoming.version}（同样需要显式确认）`,
  },
};

/* ── 确认令牌 ───────────────────────────────────────────────────── */

interface Confirmation {
  readonly binding: string;
  readonly expiresAt: number;
}

/**
 * 提案绑定摘要：动作、包内容戳、当前包戳与替换台账快照。
 * 它不是令牌（令牌是随机 nonce）；只用来确认「apply 收到的提案」与「plan 发令牌时的提案」
 * 是同一份。任何一项被改过都对不上。
 */
function bindingOf(
  proposal: Pick<PackProposal, 'action' | 'id' | 'incoming' | 'current' | 'grantMigration'>,
  overridesDigest: string,
): string {
  // 授权迁移也在绑定里：apply 按 kept/mode 执行，拿提案与令牌的人不能把
  // 应重问的记录塞进保留，也不能把作废改成迁移。
  const migration = proposal.grantMigration;
  return createHash('sha256')
    .update(
      JSON.stringify([
        proposal.action,
        proposal.id,
        proposal.incoming.id,
        proposal.incoming.version,
        proposal.incoming.fingerprint,
        proposal.current?.origin ?? null,
        proposal.current?.id ?? null,
        proposal.current?.version ?? null,
        proposal.current?.fingerprint ?? null,
        migration.mode,
        migration.from?.id ?? null,
        migration.from?.version ?? null,
        migration.to.id,
        migration.to.version,
        migration.kept.map((item) => [item.grantKey, item.moduleId]),
        overridesDigest,
      ]),
    )
    .digest('hex');
}

/** 替换台账的稳定摘要：记录逐字段拼接并按 id 排序，不依赖 JSON 键顺序。 */
function overridesDigest(snapshot: OverridesSnapshot): string {
  const records = Object.keys(snapshot.overrides)
    .sort(compareCodePoints)
    .map((id) => {
      const record = snapshot.overrides[id];
      return [
        record.id,
        record.packVersion,
        record.fingerprint,
        record.approvedAt,
        record.builtin.id,
        record.builtin.version,
        record.builtin.fingerprint,
      ].join('\u0000');
    });
  return createHash('sha256')
    .update(JSON.stringify([snapshot.error ?? null, records]))
    .digest('hex');
}

/* ── 文件备份与恢复 ─────────────────────────────────────────────── */

interface FileBackup {
  readonly path: string;
  /** undefined = 文件原本不存在。 */
  readonly text: string | undefined;
}

function backupFile(path: string): FileBackup {
  try {
    return { path, text: readFileSync(path, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path, text: undefined };
    throw error;
  }
}

/* ── 服务 ────────────────────────────────────────────────────────── */

type PackSnapshot =
  | { readonly ok: true; readonly current?: PackCurrent; readonly summary?: PackSummary }
  | { readonly ok: false; readonly reason: string };

const ROOT_MANIFEST = 'playbook.yaml';

/**
 * 已安装的旧清单格式包（版本已退役/不受支持）的只读身份：只从根清单顶层取 id 与 version。
 * 解析不出可用值返回 undefined，由调用方仍按「校验失败」拒绝。
 */
function installedLegacyIdentity(
  files: readonly PackFile[],
): { readonly id: string; readonly version: string } | undefined {
  const root = files.find((file) => file.path === ROOT_MANIFEST);
  if (root === undefined) return undefined;
  const parsed = parseSourceDocument(ROOT_MANIFEST, root.text);
  if (!parsed.ok) return undefined;
  const record = documentRecord(parsed.doc, ROOT_MANIFEST);
  if (!record.ok) return undefined;
  const id = record.record['id'];
  const version = record.record['version'];
  if (typeof id !== 'string' || id.trim() === '') return undefined;
  if (typeof version !== 'string' || version.trim() === '') return undefined;
  return { id, version };
}

/**
 * 旧格式已安装包的兼容摘要：只在内存里把根清单 schemaVersion 改成当前版本再校验一次，
 * 成功就用它的模块算权限摘要；不写盘、不改原始 files。失败返回 undefined，迁移会更保守地 reask。
 */
function installedLegacySummary(
  files: readonly PackFile[],
  implementations: ReadonlyMap<string, ImplementationInfo>,
): PackSummary | undefined {
  if (!files.some((file) => file.path === ROOT_MANIFEST)) return undefined;
  const edited = applySourceEdits(files, [
    { file: ROOT_MANIFEST, path: ['schemaVersion'], op: 'set', value: SCHEMA_VERSION },
  ]);
  if (!edited.ok) return undefined;
  const validation = validatePack({ files: edited.files }, { implementations });
  if (!validation.ok) return undefined;
  return summarizePack(validation.modules, implementations);
}

export class PackManager {
  private readonly packageDir: string;
  private readonly dataDir: string;
  private readonly packsRoot: () => string;
  private readonly ledger: AuthorizationLedger;
  private readonly pending: PendingStore;
  private readonly clock: Clock;
  private readonly assertWritable: () => string | undefined;
  private readonly implementations: ReadonlyMap<string, ImplementationInfo>;
  private readonly fetchPort: FetchPort | undefined;
  private readonly authorizeImport: PackImportAuthorizer | undefined;
  private readonly privateLeakCheck: ((text: string) => string | undefined) | undefined;
  private readonly resolveHost: ResolveHost | undefined;
  private readonly onInstalled: PackManagerOptions['onInstalled'];
  private readonly recordOnSuccess: NonNullable<PackManagerOptions['recordOnSuccess']>;
  private readonly trust: TrustStore;
  private readonly isolation: IsolationStore;
  /** 一次性确认令牌：plan 放、apply 取走；只在本进程内存里。 */
  private readonly confirmations = new Map<string, Confirmation>();

  constructor(options: PackManagerOptions) {
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    const configuredRoot = options.packsRoot ?? '';
    this.packsRoot = () =>
      resolvePacksRoot(
        options.dataDir,
        typeof configuredRoot === 'function' ? configuredRoot() : configuredRoot,
      );
    this.ledger = options.ledger;
    this.pending = options.pending;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.assertWritable = options.assertWritable;
    this.implementations = options.implementations ?? IMPLEMENTATION_INFOS;
    this.fetchPort = options.fetch;
    this.authorizeImport = options.authorizeImport;
    this.privateLeakCheck = options.privateLeakCheck;
    this.resolveHost = options.resolveHost;
    this.onInstalled = options.onInstalled;
    this.recordOnSuccess = options.recordOnSuccess ?? ((commit) => commit());
    this.trust = options.trust ?? new TrustStore(options.dataDir);
    this.isolation = options.isolation ?? new IsolationStore(options.dataDir);
  }

  private builtinRoot(): string {
    return builtinPacksRoot(this.packageDir);
  }

  private loadOptions(activePack: string) {
    return {
      dataDir: this.dataDir,
      packsRoot: this.packsRoot(),
      activePack,
      builtinPacksRoot: this.builtinRoot(),
    };
  }

  /** 写点前复读写权；返回原因即拒绝写。 */
  private writeBlocked(what: string): string | undefined {
    const blocked = this.assertWritable();
    return blocked === undefined ? undefined : `${what}被拒：写权不在本世界：${blocked}`;
  }

  /**
   * 当前生效的包快照：定位、读取、校验一次，同时给出摘要供 plan 算差异（不重复校验）。
   * 找不到是正常（current 缺省），路径问题才是错误。
   */
  private currentSnapshot(id: string): PackSnapshot {
    const located = locatePack(this.loadOptions(id));
    if (!located.ok) {
      return located.code === 'missing' ? { ok: true } : { ok: false, reason: located.reason };
    }
    let files: PackFile[];
    try {
      files = readPackDirectory(located.location.dir);
    } catch (error) {
      return { ok: false, reason: `读不了现有包：${messageOf(error)}` };
    }
    const validation = validatePack({ files }, { implementations: this.implementations });
    if (!validation.ok) {
      const validationFailure = `现有包 ${id} 校验失败（${validation.issues.length} 处），先修好再谈升级`;
      const versionOnly =
        validation.issues.length > 0 &&
        validation.issues.every((issue) => issue.code === ERROR_CODES.VERSION_SCHEMA);
      if (!versionOnly) {
        return { ok: false, reason: validationFailure };
      }
      // 已安装的旧清单格式包（第 1 版已退役或更高/未知版本）：读取只读兼容快照，允许被新版本替换升级。
      const identity = installedLegacyIdentity(files);
      if (identity === undefined) {
        return { ok: false, reason: validationFailure };
      }
      if (identity.id !== id) {
        return {
          ok: false,
          reason: `现有包目录 ${id} 里的清单 id 是 ${identity.id}，与请求的包 id 不一致；拒绝升级`,
        };
      }
      const summary = installedLegacySummary(files, this.implementations);
      return {
        ok: true,
        current: {
          id: identity.id,
          version: identity.version,
          fingerprint: fingerprintFiles(files),
          files,
          origin: located.location.origin,
        },
        ...(summary === undefined ? {} : { summary }),
      };
    }
    // 清单 id 必须与请求的 id 一致：目录名对不上时不能把别的包当成「当前包」。
    if (validation.playbook.id !== id) {
      return {
        ok: false,
        reason: `现有包目录 ${id} 里的清单 id 是 ${validation.playbook.id}，与请求的包 id 不一致；拒绝升级`,
      };
    }
    return {
      ok: true,
      current: {
        id: validation.playbook.id,
        version: validation.playbook.version,
        fingerprint: fingerprintFiles(files),
        files,
        origin: located.location.origin,
      },
      summary: summarizePack(validation.modules, this.implementations),
    };
  }

  /** 清掉过期的确认令牌，避免长进程里越攒越多。 */
  private pruneConfirmations(): void {
    const now = this.clock.wallNow().getTime();
    for (const [token, entry] of this.confirmations) {
      if (entry.expiresAt <= now) this.confirmations.delete(token);
    }
  }

  /**
   * 预览：只读，返回差异与一次性确认令牌。默认拒绝同 id 覆盖内置包；
   * replaceBuiltin: true 只是允许生成替换提案，真正生效仍要 apply 收到令牌。
   *
   * 这是原有的本地目录入口，行为保持不变；四源统一入口是 planImport。
   */
  plan(sourceDir: string, options: PackPlanOptions = {}): PackPlan {
    const sourceReal = realOrUndefined(sourceDir);
    if (sourceReal === undefined) {
      return { ok: false, code: 'no-source', reason: `来源目录不可读：${sourceDir}` };
    }
    let files: PackFile[];
    try {
      files = readPackDirectory(sourceReal);
    } catch (error) {
      return { ok: false, code: 'no-source', reason: `读不了来源包：${messageOf(error)}` };
    }
    return this.planFromFiles(files, 'local', options);
  }

  /**
   * 四源导入预览（#29）：本地目录/文件、粘贴文本、网址、FFA 信封。
   * 取来源之后与 plan 完全同一条管线：共享校验 → 身份一致 → 同 id 覆盖策略 →
   * 预览与一次性令牌；apply 与 plan 的提案通用。
   *
   * 网址是唯一的异步来源，所以本入口统一返回 Promise；plan 保持同步。
   */
  async planImport(source: PackImportSource, options: PackPlanOptions = {}): Promise<PackPlan> {
    const read = await readPackImportSource(source, {
      ...(this.fetchPort === undefined ? {} : { fetch: this.fetchPort }),
      ...(this.authorizeImport === undefined ? {} : { authorizeImport: this.authorizeImport }),
      ...(this.privateLeakCheck === undefined ? {} : { privateLeakCheck: this.privateLeakCheck }),
      ...(this.resolveHost === undefined ? {} : { resolveHost: this.resolveHost }),
    });
    if (!read.ok) return { ok: false, code: read.code, reason: read.reason };
    return this.planFromFiles(read.files, source.kind, options, read.bundle);
  }

  /** 管线主体：四源共用，不接受来源形状，只接受已取到的文件集合。 */
  private planFromFiles(
    files: readonly PackFile[],
    source: PackImportSourceKind,
    options: PackPlanOptions,
    bundle?: Bundle,
  ): PackPlan {
    const reject = (code: PackRejectCode, reason: string, issues?: readonly ValidationIssue[]): PackPlan =>
      ({ ok: false, code, reason, ...(issues === undefined ? {} : { issues }) });

    const validation = validatePack({ files }, { implementations: this.implementations });
    if (!validation.ok) {
      return reject(
        'invalid-pack',
        `来源包校验失败（${validation.issues.length} 处）${firstIssueDetail(validation.issues)}`,
        validation.issues,
      );
    }
    // 工具 id 是授权键的组件：装一个永远挂载不了的包没有意义。
    const toolProblem = toolIdProblemIn(validation.modules);
    if (toolProblem !== undefined) {
      return reject('invalid-tool-id', `来源包的工具 id 不合法：${toolProblem}`);
    }
    // 未被清单引用的文件一律不装：目录来源与单文件包同一口径，不给目录开后门。
    const undeclared = undeclaredPackFiles(files, validation.playbook, validation.modules);
    if (undeclared.length > 0) {
      return reject(
        'invalid-pack',
        `包里有 ${undeclared.length} 个未被清单引用的文件（运行时数据或杂项不该装进包）：${undeclared.join('、')}`,
      );
    }

    const meta = bundle?.packMeta ?? metaOfPlaybook(validation.playbook);
    const runnable = files.filter((file) => {
      const kind = classifyFile(file.path, file.text);
      return kind === 'code' || kind === 'script';
    });

    // 受审代码门禁：签名、信任与安装预览都在这里接进同一条管线。
    let reviewed: ReviewedContent | undefined;
    let reviewSummary: PackReviewSummary | undefined;
    let reviewWarnings: readonly string[] = [];
    if (bundle === undefined) {
      // 目录来源没有可验证的清单与签名：含代码/脚本就拒绝，纯数据照旧。
      if (runnable.length > 0) {
        return reject(
          'unsigned-code',
          `这个目录含 ${runnable.length} 个代码/脚本文件，但没有可验证的清单与作者签名：` +
            '请让作者用带签名的单文件包分发，再用 bundle 导入。',
        );
      }
    } else {
      const identity = bundleIdentityProblem(bundle, validation.playbook);
      if (identity !== undefined) return reject('invalid-bundle', identity);
      const rootMeta = metaOfPlaybook(validation.playbook);
      if (bundle.packMeta !== undefined && !samePackMeta(bundle.packMeta, rootMeta)) {
        const shown = (value: PackMeta): string => {
          const text = formatPackMeta(value);
          return text === '' ? '未声明' : text;
        };
        return reject(
          'invalid-bundle',
          `包元信息不一致：bundle 声明 ${shown(bundle.packMeta)}，包根清单是 ${shown(rootMeta)}`,
        );
      }
      const review = reviewBundle(bundleText(bundle), this.trust.anchors(), {
        implementations: this.implementations,
        ...(options.acceptNewKey === true ? { acceptNewKey: true } : {}),
      });
      if (!review.ok) {
        switch (review.code) {
          case REVIEW_ERROR_CODES.UNSIGNED:
            return reject('unsigned-code', review.reason);
          case REVIEW_ERROR_CODES.TRUST_NEW:
            return reject('untrusted-key', review.reason);
          case REVIEW_ERROR_CODES.TRUST_CHANGED:
            return reject('changed-key', review.reason);
          case REVIEW_ERROR_CODES.SIGNATURE:
            return reject('invalid-signature', review.reason);
          default:
            return reject('invalid-bundle', review.reason);
        }
      }
      reviewed = review.reviewed;

      // 隔离选择按「包 id + 内容哈希」：内容一变，旧确认作废，弹窗重新询问。
      const hash = contentHashOf(files);
      const isolation =
        runnable.length === 0
          ? { level: DEFAULT_ISOLATION_LEVEL, needsPrompt: false, changed: false }
          : this.isolation.lookup(validation.playbook.id, hash);
      const author = listOf(meta.author).join('、');
      // 作者建议的运行时限（#124）：模块清单里显式声明的推荐值；无则空（预览不额外加行）。
      const recommendedTimeouts = validation.modules
        .filter((module) => module.recommendedTimeoutMs !== undefined)
        .map((module) => ({ moduleId: module.id, timeoutMs: module.recommendedTimeoutMs as number }));
      const permissions = [
        ...new Set(
          validation.modules.flatMap((module) => module.tools.flatMap((tool) => tool.permissions)),
        ),
      ];
      // 模型与联网能力声明 + 常驻模块（#124 / #159 P1-3）：安装预览必须醒目列出（壳固定文案）。
      // 常驻判定与壳侧 runModeOf 同源：显式 run: resident，或未声明时入口源码提到 timers。
      const isResidentModule = (module: { readonly id: string; readonly run?: string; readonly code?: string }): boolean => {
        if (module.run === 'resident') return true;
        if (module.run !== undefined || module.code === undefined) return false;
        const source = files.find((file) => file.path === module.code)?.text;
        return source !== undefined && entryReferencesTimers(source);
      };
      const capabilityModules = validation.modules
        .filter((module) => (module.network?.length ?? 0) > 0 || module.model === true || isResidentModule(module))
        .map((module) => ({
          moduleId: module.id,
          ...(module.network === undefined || module.network.length === 0
            ? {}
            : { network: module.network }),
          ...(module.model === true ? { model: true } : {}),
          ...(isResidentModule(module) ? { resident: true as const } : {}),
        }));
      const preview = installPreview({
        packId: validation.playbook.id,
        version: validation.playbook.version,
        ...(author === undefined || author === '' ? {} : { author }),
        files: manifestEntriesOf(files),
        permissions,
        signature: reviewed.signature,
        trust: reviewed.trust,
        isolation,
        ...(recommendedTimeouts.length === 0 ? {} : { recommendedTimeouts }),
        ...(capabilityModules.length === 0 ? {} : { capabilities: capabilityModules }),
      });
      reviewWarnings = preview.warnings;
      reviewSummary = {
        signature: reviewed.signature,
        trust: reviewed.trust,
        ...(reviewed.publicKey === undefined ? {} : { publicKey: reviewed.publicKey }),
        codeFiles: reviewed.codeFiles.map((file) => file.path),
        scriptFiles: reviewed.scriptFiles.map((file) => file.path),
        uiFiles: reviewed.uiFiles.map((file) => file.path),
        ...(recommendedTimeouts.length === 0 ? {} : { recommendedTimeouts }),
        ...(runnable.length === 0 ? {} : { isolation }),
        previewText: preview.text,
      };
    }

    const incoming: PackCandidate = {
      id: validation.playbook.id,
      version: validation.playbook.version,
      fingerprint: fingerprintFiles(files),
      files,
    };
    const after = summarizePack(validation.modules, this.implementations);

    const snapshot = this.currentSnapshot(incoming.id);
    if (!snapshot.ok) return reject('current-unreadable', snapshot.reason);
    const current = snapshot.current;
    const before = snapshot.summary;

    if (current !== undefined && current.origin === 'user' && current.version === incoming.version) {
      return current.fingerprint === incoming.fingerprint
        ? reject('unchanged', `包 ${incoming.id}@${incoming.version} 已安装且内容相同，无需升级`)
        : reject(
            'same-version',
            `包 ${incoming.id} 的新内容仍是版本 ${incoming.version}：版本相同不是升级，不能当成新版本生效。请先提升版本号再预览；否则旧授权会被误当成对新内容的授权。`,
          );
    }

    if (current?.origin === 'builtin' && options.replaceBuiltin !== true) {
      return reject(
        'same-id-builtin',
        `同 id 覆盖被拒：${incoming.id} 是随壳分发的内置包（内置版本 ${current.version}）。` +
          '内置包默认不可被用户包覆盖；如确要替换，请先调用 plan(..., { replaceBuiltin: true }) 查看权限与工具差异，' +
          '再把返回的确认令牌原样传给 apply。',
      );
    }

    const action: PackAction =
      current === undefined
        ? 'install'
        : current.origin === 'builtin'
          ? 'replace-builtin'
          : compareSemver(incoming.version, current.version) < 0
            ? 'downgrade'
            : 'upgrade';

    const permissionDiff = diffPacks(before, after);

    // 授权迁移预览：先读台账，再按与执行同一份判据分类。
    // 台账读不了就拒绝预览：apply 会因同一错误中止，不能先给出迁移承诺。
    this.ledger.refresh(this.clock.wallNow());
    const ledgerError = this.ledger.error();
    if (ledgerError !== undefined) {
      return reject('ledger-unreadable', `授权台账不可读，无法预览升级后的授权迁移：${ledgerError}`);
    }
    // 迁移策略与 world 共用一份：升级/同版本或更高版本的显式替换才迁移，
    // 安装、降级与来源回退一律作废。
    const decision = grantMigrationDecision({
      ...(current === undefined
        ? {}
        : { from: { identity: { id: current.id, version: current.version }, origin: current.origin } }),
      to: { identity: { id: incoming.id, version: incoming.version }, origin: 'user' },
    });
    const grantMigration = planGrantMigration({
      grants: this.ledger.list(),
      current: current === undefined ? undefined : { id: current.id, version: current.version },
      incoming: { id: incoming.id, version: incoming.version },
      before,
      after,
      migrate: decision === 'migrate',
      now: this.clock.wallNow(),
    });

    const summary = PACK_ACTIONS[action].summarize(current, incoming);
    const metaText = formatPackMeta(meta);

    // 令牌是服务端随机 nonce，绑定到这份提案与此刻的替换台账；不是可重算的哈希。
    const overrides = readOverrides(this.dataDir);
    const confirmToken = randomBytes(24).toString('hex');
    this.pruneConfirmations();
    this.confirmations.set(confirmToken, {
      binding: bindingOf(
        {
          action,
          id: incoming.id,
          incoming,
          grantMigration,
          ...(current === undefined ? {} : { current }),
        },
        overridesDigest(overrides),
      ),
      expiresAt: this.clock.wallNow().getTime() + TOKEN_TTL_MS,
    });

    return {
      ok: true,
      proposal: {
        action,
        id: incoming.id,
        source,
        ...(current === undefined ? {} : { current }),
        incoming,
        permissionDiff,
        grantMigration,
        ...(Object.keys(meta).length === 0 ? {} : { meta }),
        ...(reviewSummary === undefined ? {} : { review: reviewSummary }),
        ...(reviewed === undefined ? {} : { reviewed }),
        confirmToken,
        summary,
        lines: [
          summary,
          ...(metaText === '' ? [] : [`包元信息：${metaText}`]),
          ...(reviewSummary === undefined
            ? []
            : [
                `受审代码：签名 ${reviewSummary.signature === 'valid' ? '有效' : '不需要（纯数据包）'}；` +
                  `公钥信任 ${reviewSummary.trust === 'trusted' ? '已固定' : reviewSummary.trust === 'new' ? '首次（已确认，安装时固定）' : '不需要'}`,
                ...(reviewSummary.codeFiles.length === 0
                  ? []
                  : [`代码文件：${reviewSummary.codeFiles.join('、')}`]),
                ...(reviewSummary.isolation === undefined
                  ? []
                  : [
                      `预览时的隔离级别：${reviewSummary.isolation.level}` +
                        `${reviewSummary.isolation.needsPrompt ? '（默认阻断，安装时可更改）' : '（沿用上次选择）'}` +
                        `${reviewSummary.isolation.changed ? '；包内容变了，旧选择作废' : ''}`,
                    ]),
              ]),
          // 预览警告（含模型/联网等壳固定风险文案）也放进可见摘要，不只藏在折叠的预览全文里。
          ...reviewWarnings.map((warning) => `注意：${warning}`),
          ...diffLines(permissionDiff),
          ...grantMigrationLines(grantMigration),
          `确认令牌：${confirmToken}`,
        ],
      },
    };
  }

  /**
   * 执行：一次性令牌有效、提案未被改过、包与台账在预览后未变化，才写盘。
   * 见文件头：失败可回滚；`ok:false` 不带 `partial` 时没有任何文件被改动。
   */
  apply(proposal: PackProposal, confirmation: string, options: PackApplyOptions = {}): PackApplyResult {
    const reject = (reason: string): PackApplyFailure => ({ ok: false, reason });

    // 一次性：先取走，之后无论成败这个令牌都不能再用。
    const entry = this.confirmations.get(confirmation);
    this.confirmations.delete(confirmation);
    if (entry === undefined) {
      return reject('确认令牌无效或已使用：请重新 plan 预览后再 apply');
    }
    if (confirmation !== proposal.confirmToken) {
      return reject('确认令牌与提案不一致：未做任何改动');
    }
    if (entry.expiresAt <= this.clock.wallNow().getTime()) {
      return reject('确认令牌已过期：请重新 plan 预览后再 apply');
    }
    if (
      proposal.incoming.id !== proposal.id ||
      (proposal.current !== undefined && proposal.current.id !== proposal.id)
    ) {
      return reject('提案身份不一致（包 id 与当前包 id 不同）：未做任何改动');
    }
    if (!Object.hasOwn(PACK_ACTIONS, proposal.action)) {
      return reject('未知的包动作：未做任何改动');
    }

    // 提案内容（含替换台账快照）与令牌绑定一致才算数；重算或手改的提案对不上。
    const overrides = readOverrides(this.dataDir);
    if (bindingOf(proposal, overridesDigest(overrides)) !== entry.binding) {
      return reject('提案在预览后已变化（包内容或替换台账不同）：未做任何改动，请重新预览');
    }
    if (fingerprintFiles(proposal.incoming.files) !== proposal.incoming.fingerprint) {
      return reject('预览的包内容已变化：未做任何改动，请重新预览');
    }
    // 受审代码：写盘前重验签名与逐文件清单，不因为 plan 时验过就跳过（TOCTOU）。
    if (proposal.reviewed !== undefined) {
      const reviewProblem = this.recheckReviewed(proposal, proposal.reviewed);
      if (reviewProblem !== undefined) return reject(`${reviewProblem}（未做任何改动）`);
    }

    const snapshot = this.currentSnapshot(proposal.id);
    if (!snapshot.ok) return reject(snapshot.reason);
    if (!sameCurrent(snapshot.current, proposal.current)) {
      return reject('包在预览后已变化（版本、来源或内容不同）：未做任何改动，请重新预览');
    }

    const spec = PACK_ACTIONS[proposal.action];
    const shouldWriteOverride =
      spec.overridePolicy === 'always' ||
      (spec.overridePolicy === 'refresh-user' &&
        proposal.current?.origin === 'user' &&
        overrides.overrides[proposal.id] !== undefined);
    // 只有真要写台账时才因台账损坏拒绝：不写它的安装不该被无关的坏文件挡住。
    if (shouldWriteOverride && overrides.error !== undefined) {
      return reject(`替换台账不可用，拒绝写入：${overrides.error}`);
    }

    const existingRecord = overrides.overrides[proposal.id];
    const builtinStamp: PackStamp | undefined =
      proposal.current?.origin === 'builtin'
        ? {
            id: proposal.current.id,
            version: proposal.current.version,
            fingerprint: proposal.current.fingerprint,
          }
        : existingRecord?.builtin;
    if (shouldWriteOverride && builtinStamp === undefined) {
      return reject('替换台账缺少内置包绑定，拒绝写入：请先替换内置包并重新预览');
    }

    const blocked = this.writeBlocked('安装包');
    if (blocked !== undefined) return reject(`${blocked}（未做任何改动）`);

    const dataDirReal = realOrUndefined(this.dataDir);
    if (dataDirReal === undefined) return reject(`数据目录不可读：${this.dataDir}`);

    const packsRoot = this.packsRoot();
    const rootProblem = packsRootProblem(this.dataDir, packsRoot);
    if (rootProblem !== undefined) return reject(`${rootProblem}（未做任何改动）`);

    // 先守卫、再建目录：不能先 mkdir 再检查真实路径（那可能已经在根外建好了）。
    const planned = realTargetInside(dataDirReal, packsRoot);
    if (!planned.ok) {
      return reject(`用户包目录不在数据目录内，拒绝写入：${packsRoot}`);
    }
    const rootExisted = realOrUndefined(packsRoot) !== undefined;
    try {
      mkdirSync(packsRoot, { recursive: true });
    } catch (error) {
      return reject(`用户包目录不可写：${messageOf(error)}（未做任何改动）`);
    }
    const userRootReal = realOrUndefined(packsRoot);
    if (userRootReal === undefined || !isInsideRoot(dataDirReal, userRootReal)) {
      if (!rootExisted) {
        try {
          rmdirSync(packsRoot);
        } catch {
          // 非空或删不掉就留着；下面的原因已经说明拒绝。
        }
      }
      return reject(`用户包目录不在数据目录内，拒绝写入：${packsRoot}`);
    }

    // staging：写完整副本并复核，之后才动任何既有状态。
    const staging = join(userRootReal, `.staging-${proposal.id}-${randomBytes(6).toString('hex')}`);
    const staged = this.stage(proposal, staging);
    if (!staged.ok) {
      if (!rootExisted) {
        try {
          rmdirSync(packsRoot);
        } catch {
          // staging 已清理；根目录非空说明有并发写入，留着。
        }
      }
      return reject(staged.reason);
    }

    const result = this.recordOnSuccess(() =>
      this.commit(proposal, { options, staging, userRootReal, overrides, shouldWriteOverride, builtinStamp }),
    );
    if (!result.ok && !rootExisted) {
      try {
        rmdirSync(packsRoot);
      } catch {
        // 回滚后应为空；非空说明还留着东西（partial 会在 reason 里说明）。
      }
    }
    return result;
  }

  private recheckReviewed(proposal: PackProposal, reviewed: ReviewedContent): string | undefined {
    const current = fileManifestText(manifestEntriesOf(proposal.incoming.files));
    if (current !== fileManifestText(reviewed.files)) {
      return '包内容在预览后变化，与签名清单不再一致';
    }
    if (reviewed.signature === 'valid') {
      if (reviewed.publicKey === undefined || reviewed.signatureText === undefined) {
        return '受审记录缺少公钥或签名原文，无法重验';
      }
      if (
        !ed25519Verifier(reviewed.manifestText, reviewed.signatureText, reviewed.publicKey)
      ) {
        return '作者签名在预览后重验失败';
      }
      if (this.trust.decide(proposal.id, reviewed.publicKey).kind !== reviewed.trust) {
        return '作者公钥的信任记录已变化，请重新预览';
      }
    }
    if (reviewed.codeFiles.length > 0 || reviewed.scriptFiles.length > 0) {
      const shown = proposal.review?.isolation;
      const currentChoice = this.isolation.lookup(proposal.id, contentHashOf(proposal.incoming.files));
      if (
        shown?.level !== currentChoice.level ||
        shown.needsPrompt !== currentChoice.needsPrompt ||
        shown.changed !== currentChoice.changed
      ) {
        return '隔离选择在预览后已变化，请重新预览';
      }
    }
    return undefined;
  }

  /** 把提案的包文件写进 staging 并逐项复核；失败时清掉 staging，不动别的。 */
  private stage(proposal: PackProposal, staging: string): { ok: true } | { ok: false; reason: string } {
    const blocked = this.writeBlocked('写包副本');
    if (blocked !== undefined) return { ok: false, reason: `${blocked}（未做任何改动）` };
    try {
      mkdirSync(staging, { recursive: true });
      for (const file of proposal.incoming.files) {
        const normalized = normalizePath(file.path);
        if (!normalized.ok) throw new Error(`包内路径不合法：${normalized.message}`);
        const target = resolve(staging, normalized.path);
        if (!isInsideRoot(staging, target)) throw new Error(`包内路径越出包目录：${file.path}`);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.text, 'utf8');
      }
      const stagedFiles = readPackDirectory(staging);
      const stagedValidation = validatePack(
        { files: stagedFiles },
        { implementations: this.implementations },
      );
      if (!stagedValidation.ok) {
        throw new Error(
          `落盘副本校验失败：${stagedValidation.issues.map((issue) => issue.code).join('、')}`,
        );
      }
      const stagedToolProblem = toolIdProblemIn(stagedValidation.modules);
      if (stagedToolProblem !== undefined) throw new Error(`落盘副本的工具 id 不合法：${stagedToolProblem}`);
      if (stagedValidation.playbook.id !== proposal.id) {
        throw new Error(
          `落盘副本的清单 id 是 ${stagedValidation.playbook.id}，与提案的 ${proposal.id} 不一致`,
        );
      }
      if (fingerprintFiles(stagedFiles) !== proposal.incoming.fingerprint) {
        throw new Error('落盘副本与预览内容不一致');
      }
    } catch (error) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // 清理失败不掩盖原始错误。
      }
      return { ok: false, reason: `写入包副本失败：${messageOf(error)}（现有包未改动）` };
    }
    return { ok: true };
  }

  /**
   * 提交事务：先备份将要改的文件，再按顺序写；任一步失败按相反顺序恢复。
   * 只有回滚也失败时才返回 partial，并给出恢复步骤。
   */
  private commit(
    proposal: PackProposal,
    context: {
      readonly options: PackApplyOptions;
      readonly staging: string;
      readonly userRootReal: string;
      readonly overrides: OverridesSnapshot;
      readonly shouldWriteOverride: boolean;
      readonly builtinStamp: PackStamp | undefined;
    },
  ): PackApplyResult {
    const { staging, userRootReal, overrides, shouldWriteOverride, builtinStamp } = context;
    const finalDir = join(userRootReal, proposal.id);
    const backupDir = `${finalDir}.backup-${randomBytes(6).toString('hex')}`;

    // 先备份：备份失败时还没写任何东西，直接放弃。
    let settingsBackup: FileBackup;
    let pendingBackup: FileBackup;
    let overridesBackup: FileBackup | undefined;
    const publicKey = proposal.reviewed?.trust === 'new' ? proposal.reviewed.publicKey : undefined;
    const level = proposal.review?.isolation === undefined
      ? undefined
      : context.options.isolation ?? proposal.review.isolation.level;
    let trustBackup: FileBackup | undefined;
    let isolationBackup: FileBackup | undefined;
    try {
      settingsBackup = backupFile(this.ledger.path);
      pendingBackup = backupFile(this.pending.path);
      if (shouldWriteOverride) overridesBackup = backupFile(overridesPath(this.dataDir));
      if (publicKey !== undefined) trustBackup = backupFile(this.trust.path);
      if (level !== undefined) isolationBackup = backupFile(this.isolation.path);
    } catch (error) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // 清理失败不掩盖原始错误。
      }
      return { ok: false, reason: `无法备份现有文件，拒绝写入：${messageOf(error)}（未做任何改动）` };
    }

    let revokedGrants = 0;
    let migratedGrants = 0;
    let skippedGrants = 0;
    let voidedPending = 0;
    let movedOld = false;
    let installed = false;
    const wrote: FileBackup[] = [];

    const fail = (reason: string): PackApplyFailure => {
      // 回滚只恢复原字节，不应用任何新状态，所以不再过写权闸：
      // 在途写要么带回执完成，要么带着「已恢复 / partial」的结果中止。
      const problems: string[] = [];
      // 目录：先移开新内容，再放回旧内容。
      if (installed || movedOld) {
        if (realOrUndefined(finalDir) !== undefined) {
          try {
            renameSync(finalDir, staging);
          } catch (error) {
            problems.push(`移开新包目录失败：${messageOf(error)}`);
          }
        }
        if (movedOld && realOrUndefined(backupDir) !== undefined) {
          try {
            renameSync(backupDir, finalDir);
          } catch (error) {
            problems.push(`恢复旧包目录失败（旧目录仍在 ${backupDir}）：${messageOf(error)}`);
          }
        }
      }
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // 不掩盖原始错误。
      }
      // 文件：逆序恢复；内容没变的跳过。
      for (const backup of [...wrote].reverse()) {
        const problem = restoreFile(backup);
        if (problem !== undefined) problems.push(problem);
      }
      try {
        this.ledger.refresh();
        this.pending.refresh();
      } catch {
        // refresh 只读文件，失败会记在各自 error() 里。
      }
      if (problems.length === 0) {
        return { ok: false, reason: `${reason}（已恢复：未做任何改动）` };
      }
      return {
        ok: false,
        reason: `${reason}；回滚也失败，磁盘上可能留下半套状态`,
        partial: {
          leftover: problems,
          recovery:
            `先停用本世界并备份 ${this.dataDir}；再按下列问题逐项恢复：${problems.join('；')}。` +
            `包目录在 ${userRootReal}，旧包目录（若存在）是 ${backupDir}；替换台账在 ${overridesPath(this.dataDir)}。`,
        },
      };
    };

    // 1. 旧授权：升级/替换逐条迁移 A 级，安装/降级全部作废（写 settings.json，一次原子提交）。
    {
      const blocked = this.writeBlocked('处理旧授权');
      if (blocked !== undefined) return fail(blocked);
      wrote.push(settingsBackup);
      try {
        const result = this.ledger.migratePackGrants({
          // 全新安装没有当前身份：voidAll 只按包 id 清理，版本取新包即可。
          from: {
            id: proposal.id,
            version: proposal.current?.version ?? proposal.incoming.version,
          },
          to: { id: proposal.incoming.id, version: proposal.incoming.version },
          moves: grantMigrationMoves(proposal.grantMigration.kept),
          voidAll: proposal.grantMigration.mode !== 'migrate',
        });
        migratedGrants = result.migrated;
        revokedGrants = result.revoked;
        skippedGrants = result.skipped;
      } catch (error) {
        return fail(`旧授权处理失败：${messageOf(error)}`);
      }
    }

    // 2. 旧待确认请求作废（写 pending.json）。
    {
      const blocked = this.writeBlocked('作废旧待确认请求');
      if (blocked !== undefined) return fail(blocked);
      const pendingError = this.pending.error();
      if (pendingError !== undefined) return fail(`待确认队列不可用：${pendingError}`);
      wrote.push(pendingBackup);
      const voided = this.pending.tryVoidWhere((request) => request.tool.pack.id === proposal.id);
      if (voided.error !== undefined) {
        return fail(`旧待确认请求作废失败：${voided.error}`);
      }
      const remaining = this.pending
        .all()
        .filter((request) => request.tool.pack.id === proposal.id).length;
      if (remaining > 0) return fail(`还有 ${remaining} 条待确认请求无法作废`);
      voidedPending = voided.removed;
    }

    // 3. 替换台账：只在内置包绑定存在时写（策略见 PACK_ACTIONS）。
    if (shouldWriteOverride) {
      // 这两个前提在 apply 入口已核过；这里再收窄一次类型，缺失就中止而不是静默跳过。
      if (overridesBackup === undefined || builtinStamp === undefined) {
        return fail('替换台账缺少写入前提（内置包绑定或备份），拒绝继续');
      }
      const blocked = this.writeBlocked('写替换台账');
      if (blocked !== undefined) return fail(blocked);
      const nextOverrides: Record<string, PackOverrideRecord> = { ...overrides.overrides };
      nextOverrides[proposal.id] = {
        id: proposal.id,
        packVersion: proposal.incoming.version,
        fingerprint: proposal.incoming.fingerprint,
        approvedAt: this.clock.wallNow().toISOString(),
        builtin: builtinStamp,
      };
      wrote.push(overridesBackup);
      try {
        writeOverrides(this.dataDir, nextOverrides);
      } catch (error) {
        return fail(`写替换台账失败：${messageOf(error)}`);
      }
    }

    // 4. 先保存本次确认，再让包可见。不能让保存失败的「阻断」退回同哈希的旧运行许可。
    if (trustBackup !== undefined && publicKey !== undefined) {
      const blocked = this.writeBlocked('固定作者公钥');
      if (blocked !== undefined) return fail(blocked);
      wrote.push(trustBackup);
      try {
        const pinned = this.trust.pin(proposal.id, publicKey);
        if (!pinned.ok) return fail('作者公钥未能固定：' + pinned.reason);
      } catch (error) {
        return fail('作者公钥未能固定：' + messageOf(error));
      }
    }
    if (isolationBackup !== undefined && level !== undefined) {
      const blocked = this.writeBlocked('保存隔离级别');
      if (blocked !== undefined) return fail(blocked);
      wrote.push(isolationBackup);
      try {
        this.isolation.choose(proposal.id, contentHashOf(proposal.incoming.files), level);
      } catch (error) {
        return fail('隔离级别未能保存：' + messageOf(error));
      }
    }

    // 5. 包目录：旧目录先挪到备份，再把 staging 换进来。
    {
      const blocked = this.writeBlocked('替换包目录');
      if (blocked !== undefined) return fail(blocked);
      try {
        if (realOrUndefined(finalDir) !== undefined) {
          renameSync(finalDir, backupDir);
          movedOld = true;
        }
        renameSync(staging, finalDir);
        installed = true;
      } catch (error) {
        return fail(`替换包目录失败：${messageOf(error)}`);
      }
    }

    // 6. 清理：失败只算警告，新包已经装好。
    const warnings: string[] = [];
    if (movedOld) {
      const blocked = this.writeBlocked('清理旧包目录');
      if (blocked !== undefined) {
        warnings.push(`${blocked}；旧包目录留在 ${backupDir}`);
      } else {
        try {
          rmSync(backupDir, { recursive: true, force: true });
        } catch (error) {
          warnings.push(`旧包目录清理失败（可手动删除 ${backupDir}）：${messageOf(error)}`);
        }
      }
    }

    // 包目录已经换好：立刻记进基线，别等下次启动把自家写入当异常。
    this.onInstalled?.(shouldWriteOverride);

    return {
      ok: true,
      id: proposal.id,
      version: proposal.incoming.version,
      action: proposal.action,
      revokedGrants,
      migratedGrants,
      skippedGrants,
      voidedPending,
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  }
}

/** 恢复一份备份：当前内容与备份相同就跳过；文件原本不存在就删掉。 */
function restoreFile(backup: FileBackup): string | undefined {
  let current: string | undefined;
  try {
    current = readFileSync(backup.path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return `读不了 ${backup.path}：${messageOf(error)}`;
    }
    current = undefined;
  }
  if (current === backup.text) return undefined;
  try {
    if (backup.text === undefined) {
      rmSync(backup.path, { force: true });
      // 目录也是这次写点新建的：空的话一并收回，别留下空壳。
      try {
        rmdirSync(dirname(backup.path));
      } catch {
        // 非空或本来就有：留着。
      }
    } else {
      writeFileSync(backup.path, backup.text, 'utf8');
    }
    return undefined;
  } catch (error) {
    return `恢复 ${backup.path} 失败：${messageOf(error)}`;
  }
}

const sameCurrent = (a: PackCurrent | undefined, b: PackCurrent | undefined): boolean => {
  if (a === undefined || b === undefined) return a === b;
  return a.origin === b.origin && sameStamp(a, b);
};

/* ── bundle 身份与元信息 ────────────────────────────────────────── */

/** hostApi 的数值写法归一：6 与 '6' 视为同一个，'>=6' 原样保留。 */
function hostApiKey(value: HostApi): string {
  if (typeof value === 'number') return String(value);
  const text = value.trim();
  return /^\d+$/.test(text) ? String(Number(text)) : text;
}

/** bundle 头声明的身份必须与包根清单完全一致：id、version、schemaVersion、hostApi。 */
function bundleIdentityProblem(bundle: Bundle, playbook: Playbook): string | undefined {
  const mismatches: string[] = [];
  if (bundle.pack.id !== playbook.id) mismatches.push(`id ${bundle.pack.id} ≠ ${playbook.id}`);
  if (bundle.pack.version !== playbook.version) {
    mismatches.push(`version ${bundle.pack.version} ≠ ${playbook.version}`);
  }
  if (bundle.pack.schemaVersion !== playbook.schemaVersion) {
    mismatches.push(`schemaVersion ${bundle.pack.schemaVersion} ≠ ${playbook.schemaVersion}`);
  }
  if (hostApiKey(bundle.pack.hostApi) !== hostApiKey(playbook.hostApi)) {
    mismatches.push(`hostApi ${String(bundle.pack.hostApi)} ≠ ${String(playbook.hostApi)}`);
  }
  if (mismatches.length === 0) return undefined;
  return (
    `包身份不一致：bundle 声明 ${bundle.pack.id}@${bundle.pack.version}，` +
    `包根清单是 ${playbook.id}@${playbook.version}（${mismatches.join('；')}）`
  );
}

/** 根清单里声明的元信息；字段与 bundle.packMeta 同一张表。 */
export function metaOfPlaybook(playbook: Playbook): PackMeta {
  return {
    ...(playbook.author === undefined ? {} : { author: playbook.author }),
    ...(playbook.credits === undefined ? {} : { credits: playbook.credits }),
    ...(playbook.homepage === undefined ? {} : { homepage: playbook.homepage }),
    ...(playbook.license === undefined ? {} : { license: playbook.license }),
  };
}
