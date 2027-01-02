/**
 * 包自带工具的实现（implementation: pack.run）：把模块的受审代码跑成一次工具调用。
 *
 * 与启用时那一次运行共用同一份守卫，不另开一条执行路径：
 * - 入口只从 module.code 取，经 resolveReviewedEntry 的 realpath / 符号链接 / 类型守卫；
 * - runReviewed 在加载前复核整张模块图的 sha256；
 * - 隔离级别仍由用户选：block 不跑，没确认过（needsPrompt）也不跑；
 * - 工具调用在 panel、tool 与 args 之外可用受控的 data 端口，绑定 runState 时还可读 state 快照。
 *
 * 包代码提出变更，壳通过 SDK 端口复核并提交。绑定上的声明式动作与规则由
 * implementationWithRules 在本实现之后执行。worker 只提供有限的故障隔离。
 *
 * 失败语义：
 * - 跑之前就拒（隔离级别、参数、入口、清单）：确定失败、没有副作用，允许换 operationId 重试；
 * - 已经启动过代码却失败（超时、抛错、超限）：结果未知，抛 IndeterminateExecutionError。
 *   worker 与壳同进程，被终止的代码可能已经写过文件，不能声称没有副作用。
 */
import {
  PACK_IMPLEMENTATION,
  argsBytesProblem,
  truncateText,
  type FileManifestEntry,
  type IsolationLookup,
  type ToolLimits,
} from 'humanlike-playbook-schema';
import { ImplementationArgError } from '../implementations/shared.ts';
import { IndeterminateExecutionError } from '../operation-journal.ts';
import type { RegisteredImplementation } from '../registry.ts';
import { isRecord } from '../util.ts';
import { resolveReviewedEntry, reviewedContext } from './entry.ts';
import type { CapabilityPortRuntime, CapabilityUsage } from './capability-ports.ts';
import {
  reviewedFilesProblem,
  runReviewed,
  type ReviewedDataSpec,
  type RunReviewedOptions,
  type RunReviewedResult,
} from './isolation.ts';

/** 壳为 pack.run 工具注入的 SDK 端口：启动前准备快照、启动后复核提交（#123）。 */
export interface PackCodeSdkPorts {
  /**
   * 启动包代码之前调用：读 runState 快照与当前作用域可见 data。
   * 返回 ok:false 表示确定未启动（范围不符、未授权读、存档损坏等），按确定失败回执。
   */
  beforeRun():
    | { readonly ok: true; readonly stateValue?: { readonly value: unknown }; readonly dataPort: ReviewedDataSpec }
    | { readonly ok: false; readonly reason: string };
  /**
   * run 成功返回之后调用：严格解析返回值与 dataOps，全量预检后在写权闸内提交。
   * 越权、非法形状或版本过期均在写入前拦截。写入失败抛 IndeterminateExecutionError，
   * 已写入的文件不会自动回滚，不能据此重试。
   * text 为空时由本实现按旧规则把 output 转文本；dataSummary 非空时附上 data 变更摘要。
   */
  commit(input: { readonly output: unknown; readonly dataOps?: unknown }): {
    readonly text?: string;
    readonly dataSummary?: string;
  };
}

/** 构建包自带工具运行时所需的环境；由 World 注入。 */
interface PackCodeToolEnv {
  /** 本次被调用的工具 id：包代码按它分派。 */
  readonly toolId: string;
  readonly description: string;
  readonly packDir: string;
  /** 模块的 code 入口（包内相对路径）。 */
  readonly codeFile: string;
  /** 整包逐文件清单：加载前复核模块图用。 */
  readonly files: readonly FileManifestEntry[];
  /** 本模块 reads 解析出的只读面板值。 */
  readonly panel: Readonly<Record<string, unknown>>;
  /**
   * 凭据（#124）：模块 credentials 绑定的键。allowed=false 时 preflight 直接拒绝
   * （确定失败，未启动）；allowed=true 时 read() 返回键 → 明文（未配置的键省略），
   * 经 context.credential 交付——不混进 panel，不进提示词与回执。
   */
  readonly credential?: {
    readonly keys: readonly string[];
    readonly allowed: boolean;
    readonly reason: string;
    readonly read: () => Readonly<Record<string, unknown>>;
    /** 回执脱敏（#159 P1）：该包全部已配置凭据（不只本次获准的键）——常驻内存跨会话保留，撤销后回显也要脱敏。 */
    readonly redactValues: () => Readonly<Record<string, unknown>>;
  };
  readonly limits: ToolLimits;
  /** 每次调用都重查隔离选择：用户可能在确认授权期间改了级别。 */
  readonly isolation: () => IsolationLookup;
  /** 运行时限（#124）：min(用户设置, 宿主剩余, 作者推荐值)。 */
  readonly timeout: PackCodeTimeoutLimits;
  /**
   * 宿主中止信号（#124）：只由壳持有，不进 context。
   * 启动前已中止 → 预检拒绝（确定失败）；运行中中止 → 终止并丢弃迟到结果（结果未知）。
   */
  readonly signal?: AbortSignal;
  /** 由 World 按当次 exec 授权与作用域注入的 runState / data 端口。 */
  readonly sdk?: PackCodeSdkPorts;
  /**
   * 模型与联网（#124 / #75 §2）：可选能力、默认阻断。
   * - declared* 表示模块清单声明了该能力；allowed* 是用户对这个包版本的显式允许；
   * - 声明了但未允许 → 预检确定失败（不启动包代码）；
   * - 声明了模型且已允许但 modelAvailable=false → 预检确定失败（宿主没有模型端口）；
   * - runtime 只在声明且允许时由 World 提供（带端口调用与本次运行用量）。
   */
  readonly capabilities?: PackCodeCapabilities;
  /**
   * 常驻模块的执行器（#124 / #75 §3）：世界把工具调用交给常驻实例复用；
   * 缺省（一次性模块）走 runReviewed 新建执行环境。
   */
  readonly runner?: (options: RunReviewedOptions) => Promise<RunReviewedResult>;
}

/** 模块清单声明与用户允许的合成视图。 */
export interface PackCodeCapabilities {
  readonly declaredNetwork: boolean;
  readonly declaredModel: boolean;
  readonly allowedNetwork: boolean;
  readonly allowedModel: boolean;
  /** 宿主是否提供模型端口（host.cognition 可用）。 */
  readonly modelAvailable: boolean;
  /** 声明且允许的端口运行时；未声明或未允许时缺席。 */
  readonly runtime?: CapabilityPortRuntime;
}

/** 本次运行的能力用量摘要（没有调用时为 undefined）；写进回执，不记提示词与返回正文。 */
export function capabilityUsageSummary(usage: CapabilityUsage | undefined): string | undefined {
  if (usage === undefined) return undefined;
  const parts: string[] = [];
  if (usage.networkCalls > 0) parts.push(`联网 ${usage.networkCalls} 次`);
  if (usage.modelCalls > 0) {
    parts.push(
      `模型调用 ${usage.modelCalls} 次（发送 ${usage.modelRequestChars} 字，返回 ${usage.modelResponseChars} 字）`,
    );
  }
  return parts.length === 0 ? undefined : parts.join('；');
}

/**
 * 回执正文 + 用量摘要：正文单独截断，为摘要预留位置（总码点数不超过上限）。
 * 摘要本身比上限还长时只保留摘要（截断），不退化成只有正文。
 */
export function receiptTextWithUsage(
  redactedText: string,
  usage: string | undefined,
  maxChars: number,
): string {
  if (usage === undefined) return truncateText(redactedText, maxChars);
  const suffix = `（${usage}）`;
  const suffixPoints = [...suffix].length;
  if (suffixPoints >= maxChars) return truncateText(suffix, maxChars);
  return `${truncateText(redactedText, maxChars - suffixPoints)}${suffix}`;
}

/** 运行时限的三个来源（#124）：默认看 10 秒、用户可调、作者推荐值只可缩短、宿主剩余是硬上限。 */
export interface PackCodeTimeoutLimits {
  /** 用户设置的上限（壳配置 packCodeTimeoutMs），正有限数。 */
  readonly userMs: number;
  /** 作者推荐值（模块 recommendedTimeoutMs）：只可缩短，不可放宽。 */
  readonly recommendedMs?: number;
  /** 宿主剩余时间（毫秒）。未提供 / undefined / Infinity 视为不限；≤0 或 NaN 视为宿主已无剩余。 */
  readonly hostRemainingMs?: () => number | undefined;
}

/**
 * 有效执行时限（毫秒）：min(用户设置, 宿主剩余, 作者推荐值)。
 * 宿主剩余时间 ≤0 或 NaN 时返回 0，表示宿主已无剩余、不应启动包代码。
 */
export function effectivePackTimeoutMs(limits: PackCodeTimeoutLimits): number {
  const remaining = limits.hostRemainingMs?.();
  if (remaining !== undefined && remaining !== Infinity && (Number.isNaN(remaining) || remaining <= 0)) {
    return 0;
  }
  const candidates = [limits.userMs, limits.recommendedMs, remaining].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0,
  );
  if (candidates.length === 0) return 0;
  return Math.max(1, Math.floor(Math.min(...candidates)));
}

/** 包代码的返回值转成回执照正文：字符串直接用，其余按 JSON 表示。 */
function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === undefined || output === null) return '（包代码没有返回内容）';
  try {
    return JSON.stringify(output) ?? '（包代码没有返回内容）';
  } catch {
    return '（包代码的返回值不能序列化成 JSON）';
  }
}

interface PackPreflightOk {
  readonly ok: true;
  readonly options: Parameters<typeof runReviewed>[0];
}

type PackPreflight = PackPreflightOk | { readonly ok: false; readonly reason: string };

/** 隔离、凭据授权、入口、状态快照与文件清单五项前置检查：全同步、无副作用、不启动包代码。 */
function preflightPackCode(env: PackCodeToolEnv, args: Readonly<Record<string, unknown>>): PackPreflight {
  // 启动前已取消就不调用（#124）：确定失败、不消费令牌、不启动包代码。
  if (env.signal?.aborted === true) {
    return { ok: false, reason: '调用已取消（宿主中止）：未启动包代码' };
  }
  const timeoutMs = effectivePackTimeoutMs(env.timeout);
  if (timeoutMs <= 0) {
    return { ok: false, reason: '宿主剩余时间不足：未启动包代码' };
  }
  const choice = env.isolation();
  if (choice.level === 'block' || choice.needsPrompt) {
    return {
      ok: false,
      reason: choice.needsPrompt
        ? '等待用户在面板确认隔离级别：未确认前不运行包内代码'
        : '用户已选择阻断代码：这个工具要运行包内代码，先改隔离级别',
    };
  }
  // 凭据读取是 B 级（#124/#75）：未授权时确定失败、不启动，凭据与上下文都不出现。
  const credential = env.credential;
  if (credential !== undefined && credential.keys.length > 0 && !credential.allowed) {
    return { ok: false, reason: credential.reason };
  }

  // 模型与联网（#124 / #75 §2）：可选能力、默认阻断。未获用户显式允许前不启动包代码。
  const caps = env.capabilities;
  if (caps !== undefined) {
    if (caps.declaredNetwork && !caps.allowedNetwork) {
      return {
        ok: false,
        reason: '模块声明了联网能力：默认阻断，需用户在授权面板显式允许后才生效；未启动包代码',
      };
    }
    if (caps.declaredModel && !caps.allowedModel) {
      return {
        ok: false,
        reason: '模块声明了模型代理能力：默认阻断，需用户在授权面板显式允许后才生效；未启动包代码',
      };
    }
    if (caps.declaredModel && caps.allowedModel && !caps.modelAvailable) {
      return { ok: false, reason: '宿主未提供模型端口（host.cognition 不可用）：未启动包代码' };
    }
  }

  const resolved = resolveReviewedEntry(env.packDir, env.codeFile, { kind: 'code' });
  if (!resolved.ok) return { ok: false, reason: resolved.reason };

  const sdk = env.sdk;
  const pre = sdk === undefined ? undefined : sdk.beforeRun();
  if (pre !== undefined && !pre.ok) return { ok: false, reason: pre.reason };

  const context = reviewedContext(env.panel, {
    tool: env.toolId,
    args,
    ...(pre !== undefined && pre.stateValue !== undefined ? { state: pre.stateValue } : {}),
    ...(credential !== undefined && credential.keys.length > 0 && credential.allowed
      ? { credential: credential.read() }
      : {}),
  });
  const runtime = caps?.runtime;
  const options = {
    level: choice.level,
    entry: resolved.entry,
    packDir: env.packDir,
    files: env.files,
    context,
    timeoutMs,
    ...(env.signal === undefined ? {} : { signal: env.signal }),
    ...(pre !== undefined ? { dataPort: pre.dataPort } : {}),
    ...(runtime === undefined ||
    (runtime.spec.network !== true && runtime.spec.model !== true && runtime.spec.timers !== true)
      ? {}
      : {
          ports: {
            network: runtime.spec.network === true,
            model: runtime.spec.model === true,
            timers: runtime.spec.timers === true,
            call: runtime.call,
          },
        }),
  };
  const problem = reviewedFilesProblem(options);
  if (problem !== undefined) return { ok: false, reason: problem };
  return { ok: true, options };
}

export function packCodeToolImplementation(env: PackCodeToolEnv): RegisteredImplementation {
  return {
    id: PACK_IMPLEMENTATION,
    description: env.description,
    // 包代码拿不到任何宿主能力，所以没有要核定的权限。
    // 预审表里也没有这个 id，requiredLevelOf 因此判 C：每次调用都要确认。
    permissions: [],
    preflight: (args) => {
      const bytesProblem = argsBytesProblem(args, env.limits.maxArgsBytes);
      if (bytesProblem !== undefined) return `参数不合法：${bytesProblem}`;
      const pre = preflightPackCode(env, args);
      return pre.ok ? undefined : pre.reason;
    },
    run: async (args) => {
      const bytesProblem = argsBytesProblem(args, env.limits.maxArgsBytes);
      if (bytesProblem !== undefined) throw new ImplementationArgError(bytesProblem);

      // 兜底复核：令牌可能在上一轮 preflight 之后才被消费，run 内仍再查一次再启动。
      const pre = preflightPackCode(env, args);
      if (!pre.ok) return { text: pre.reason, failed: true };

      // 能力用量摘要（#124）：本次运行的联网/模型调用次数与字数，计入回执与结果未知报告。
      // 启动后任何结局都取一次：调用过模型再抛错也不能丢掉用量。
      const usage = () => capabilityUsageSummary(env.capabilities?.runtime?.usage());
      // 常驻内存跨会话共享，按包脱敏（#159）。运行期间可能清除或替换凭据，
      // 还要遮住本次已交付的值。复用冻结上下文，不在调用之间另存旧明文。
      const delivered = pre.options.context['credential'];
      const redact = (text: string): string => {
        const masked = redactCredentialText(text, env.credential?.redactValues() ?? {});
        return isRecord(delivered) ? redactCredentialText(masked, delivered) : masked;
      };
      const indeterminate = (report: string): IndeterminateExecutionError => {
        const summary = usage();
        return new IndeterminateExecutionError(redact(summary === undefined ? report : `${report}（${summary}）`));
      };
      const result = await (env.runner ?? runReviewed)(pre.options);
      const sdk = env.sdk;
      // 启动前就取消（宿主在预检与启动之间中止）：包代码从未运行，按确定失败收尾（#124）。
      if (!result.ran && result.cancelledBeforeStart === true) return { text: result.reason, failed: true };
      // 执行前就确定没启动（如常驻实例已销毁）：同样按确定失败收尾，不记未知。
      if (!result.ran && result.notStarted === true) return { text: result.reason, failed: true };
      if (!result.ran) throw indeterminate(result.reason);
      if (sdk !== undefined) {
        let committed: { readonly text?: string; readonly dataSummary?: string };
        try {
          committed = sdk.commit({
            output: result.output,
            ...(result.dataOps === undefined ? {} : { dataOps: result.dataOps }),
          });
        } catch (error) {
          throw indeterminate(
            error instanceof IndeterminateExecutionError
              ? error.report
              : error instanceof Error
                ? error.message
                : String(error),
          );
        }
        const baseText = committed.text ?? outputText(result.output);
        const text = committed.dataSummary !== undefined && committed.dataSummary !== ''
          ? `${baseText}（${committed.dataSummary}）`
          : baseText;
        return {
          text: receiptTextWithUsage(redact(text), usage(), env.limits.maxReceiptChars),
        };
      }
      return {
        text: receiptTextWithUsage(redact(outputText(result.output)), usage(), env.limits.maxReceiptChars),
      };
    },
  };
}

/** 把文本里出现的凭据明文替换成占位符；空值跳过。 */
export function redactCredentialText(text: string, values: Readonly<Record<string, unknown>>): string {
  let out = text;
  for (const value of Object.values(values)) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    out = out.split(value).join('（凭据已隐藏）');
  }
  return out;
}