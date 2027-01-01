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
import { resolveReviewedEntry, reviewedContext } from './entry.ts';
import { reviewedFilesProblem, runReviewed, type ReviewedDataSpec } from './isolation.ts';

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
  };
  readonly limits: ToolLimits;
  /** 每次调用都重查隔离选择：用户可能在确认授权期间改了级别。 */
  readonly isolation: () => IsolationLookup;
  /** 由 World 按当次 exec 授权与作用域注入的 runState / data 端口。 */
  readonly sdk?: PackCodeSdkPorts;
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
  const options = {
    level: choice.level,
    entry: resolved.entry,
    packDir: env.packDir,
    files: env.files,
    context,
    ...(pre !== undefined ? { dataPort: pre.dataPort } : {}),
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

      const result = await runReviewed(pre.options);
      const sdk = env.sdk;
      if (!result.ran) throw new IndeterminateExecutionError(result.reason);
      // 凭据不进回执（#75/#124）：模块自己把凭据明文回进输出时，壳按精确串脱敏。
      // （编码绕过属模块自担；这里堵的是最直接的明文落 receipts.json 通道。）
      const credentialValues =
        env.credential !== undefined && env.credential.keys.length > 0 && env.credential.allowed
          ? env.credential.read()
          : {};
      const redact = (text: string): string => redactCredentialText(text, credentialValues);
      if (sdk !== undefined) {
        let committed: { readonly text?: string; readonly dataSummary?: string };
        try {
          committed = sdk.commit({
            output: result.output,
            ...(result.dataOps === undefined ? {} : { dataOps: result.dataOps }),
          });
        } catch (error) {
          if (error instanceof IndeterminateExecutionError) throw error;
          throw new IndeterminateExecutionError(
            error instanceof Error ? error.message : String(error),
          );
        }
        const baseText = committed.text ?? outputText(result.output);
        const text = committed.dataSummary !== undefined && committed.dataSummary !== ''
          ? `${baseText}（${committed.dataSummary}）`
          : baseText;
        return { text: truncateText(redact(text), env.limits.maxReceiptChars) };
      }
      return { text: truncateText(redact(outputText(result.output)), env.limits.maxReceiptChars) };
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