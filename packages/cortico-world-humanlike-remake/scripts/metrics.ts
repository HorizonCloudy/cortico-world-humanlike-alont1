/**
 * 度量与验收脚本（#26）的命令行入口。
 *
 * 只做三件事：解析参数、跑 scripts/metrics/harness.ts、打印命令与退出码。
 * 指标计算与场景都在库模块里；scripts/ 不随 npm 包发布，所以这条命令只在仓库检出里跑。
 *
 * 运行：pnpm --filter cortico-world-humanlike-remake metrics
 * 可选：pnpm --filter cortico-world-humanlike-remake metrics -- --baseline <基线文件>
 */
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMetrics } from './metrics/harness.ts';

const entry = process.argv[1];
// Windows 路径大小写不敏感：直接调用判定也不区分大小写。
const invokedDirectly =
  entry !== undefined &&
  resolve(entry).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (invokedDirectly) {
  const args = process.argv.slice(2);
  let baselinePath: string | false | undefined;
  let usageError: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    // pnpm 12 会把分隔符 -- 也转发进来：它只是分隔符，不是参数。
    if (arg === '--') continue;
    if (arg === '--baseline') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        usageError = '--baseline 需要一个文件路径';
        break;
      }
      baselinePath = value;
      index += 1;
    } else {
      usageError = `未知参数：${arg}`;
      break;
    }
  }

  if (usageError !== undefined) {
    console.error(`错误：${usageError}`);
    console.error('用法：tsx scripts/metrics.ts [--baseline <基线文件>]');
    process.exitCode = 2;
  } else {
    const report = await runMetrics(baselinePath === undefined ? {} : { baselinePath });
    const script = relative(process.cwd(), fileURLToPath(import.meta.url)).replaceAll('\\', '/');
    console.log(`命令: tsx ${script}${args.length === 0 ? '' : ` ${args.join(' ')}`}`);
    console.log(report.lines.join('\n'));
    console.log(`退出码: ${report.exitCode}`);
    process.exitCode = report.exitCode;
  }
}
