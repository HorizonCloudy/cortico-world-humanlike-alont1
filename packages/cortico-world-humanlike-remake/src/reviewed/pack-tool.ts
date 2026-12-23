/**
 * 包自带工具的实现（implementation: pack.run）：把模块的受审代码跑成一次工具调用。
 *
 * 与启用时那一次运行共用同一份守卫，不另开一条执行路径：
 * - 入口只从 module.code 取，经 resolveReviewedEntry 的 realpath / 符号链接 / 类型守卫；
 * - runReviewed 在加载前复核整张模块图的 sha256；
 * - 隔离级别仍由用户选：block 不跑，没确认过（needsPrompt）也不跑；
 * - 传给包代码的只有 panel 只读值加本次的 tool 与 args，没有宿主对象、密钥与网络。
 *
 * 包代码只做计算。写状态由同一条工具声明的声明式动作与规则负责，
 * 由 implementationWithRules 在本实现之后执行，这里不开第二条写路径。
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
import { reviewedFilesProblem, runReviewed } from './isolation.ts';

/** 构建包自带工具运行时所需的环境；由 World 注入。 */
export interface PackCodeToolEnv {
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
  readonly limits: ToolLimits;
  /** 每次调用都重查隔离选择：用户可能在确认授权期间改了级别。 */
  readonly isolation: () => IsolationLookup;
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

export function packCodeToolImplementation(env: PackCodeToolEnv): RegisteredImplementation {
  return {
    id: PACK_IMPLEMENTATION,
    description: env.description,
    // 包代码拿不到任何宿主能力，所以没有要核定的权限。
    // 预审表里也没有这个 id，requiredLevelOf 因此判 C：每次调用都要确认。
    permissions: [],
    run: async (args) => {
      const bytesProblem = argsBytesProblem(args, env.limits.maxArgsBytes);
      if (bytesProblem !== undefined) throw new ImplementationArgError(bytesProblem);

      const choice = env.isolation();
      if (choice.level === 'block' || choice.needsPrompt) {
        const reason = choice.needsPrompt
          ? '等待用户在面板确认隔离级别：未确认前不运行包内代码'
          : '用户已选择阻断代码：这个工具要运行包内代码，先改隔离级别';
        return { text: reason, failed: true };
      }

      const resolved = resolveReviewedEntry(env.packDir, env.codeFile, { kind: 'code' });
      if (!resolved.ok) return { text: resolved.reason, failed: true };

      const options = {
        level: choice.level,
        entry: resolved.entry,
        packDir: env.packDir,
        files: env.files,
        context: reviewedContext(env.panel, { tool: env.toolId, args }),
      };
      // 先自己核一次清单：不通过就是确定没跑，可以换新 operationId 重试。
      const problem = reviewedFilesProblem(options);
      if (problem !== undefined) return { text: problem, failed: true };

      const result = await runReviewed(options);
      if (!result.ran) throw new IndeterminateExecutionError(result.reason);
      return { text: truncateText(outputText(result.output), env.limits.maxReceiptChars) };
    },
  };
}