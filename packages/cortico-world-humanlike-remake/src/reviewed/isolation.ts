/**
 * 隔离级别：worker（默认）/ 子进程 + Node 权限模型 / 阻断。
 *
 * 诚实的边界（契约硬约束二、三）：
 * - worker 与壳同进程：**不隔离文件、网络、密钥**，只是故障隔离；
 * - 子进程的权限模型只挡它实际挡住的（越界文件读写、再起子进程/worker），
 *   **不挡网络**；环境变量按白名单清洗，绝不整份继承 process.env；
 * - 阻断时不加载任何包内代码。
 *
 * 选择按「包 id + 内容哈希」保存：包内容一变就重新询问。
 * 传给包代码的上下文只有 reviewedContext 造出的只读面板值，没有 secret 与 env。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  BLOCK_ISOLATION_NOTICE,
  DEFAULT_ISOLATION_LEVEL,
  WORKER_ISOLATION_NOTICE,
  isolationFor,
  isolationNotice,
  isIsolationLevel,
  parseIsolationBook,
  recordIsolation,
} from 'humanlike-playbook-schema';
import type {
  FileManifestEntry,
  IsolationBook,
  IsolationLevel,
  IsolationLookup,
} from 'humanlike-playbook-schema';
import { DATA_NAMESPACE } from '../identity.ts';
import { readJsonObject, writeJsonFile } from '../io.ts';
import type { RecordIntegrity } from '../integrity.ts';
import { walkModuleGraph, type ResolvedEntry } from './entry.ts';

export const ISOLATION_FILE = 'isolation.json';

export interface IsolationStoreOptions {
  /** 记录完整性：给了就写签名，并在读取时核签。 */
  readonly integrity?: RecordIntegrity;
  /** 成功落盘后的通知（基线把 isolation.json 的新哈希记进去）。 */
  readonly onWrite?: () => void;
}

/**
 * 隔离选择的持久表；文件坏掉或签名不符时当作没选过
 * （重新询问，不当成已确认）。签名与其它台账共用同一套 RecordIntegrity。
 */
export class IsolationStore {
  readonly path: string;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;

  constructor(dataDir: string, options: IsolationStoreOptions = {}) {
    this.path = join(dataDir, DATA_NAMESPACE, ISOLATION_FILE);
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
  }

  book(): IsolationBook {
    const raw = readJsonObject(this.path);
    if (raw === undefined) return {};
    // 签名不符：当作没选过（重新询问）。改过的选择不能代表用户的确认。
    if (this.integrity !== undefined && this.integrity.verify(raw) === 'invalid') return {};
    return parseIsolationBook(raw);
  }

  lookup(packId: string, hash: string): IsolationLookup {
    return isolationFor(this.book(), packId, hash);
  }

  choose(packId: string, hash: string, level: IsolationLevel): IsolationBook {
    if (!isIsolationLevel(level)) throw new Error(`未知隔离级别：${String(level)}`);
    const next = recordIsolation(this.book(), packId, hash, level);
    writeJsonFile(
      this.path,
      this.integrity === undefined
        ? next
        : this.integrity.sign(next as unknown as Record<string, unknown>),
    );
    this.onWrite?.();
    return next;
  }
}

/**
 * worker 的引导代码。只从 workerData 取入口与上下文：
 * 不读 process.env、不把宿主对象带进去。
 */
export const REVIEWED_WORKER_BOOTSTRAP = [
  "import { parentPort, workerData } from 'node:worker_threads';",
  'try {',
  '  const mod = await import(workerData.entry);',
  '  const output = typeof mod.run === "function" ? await mod.run(workerData.context) : undefined;',
  '  parentPort.postMessage({ ok: true, output: output ?? null });',
  '} catch (error) {',
  '  parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) });',
  '}',
].join('\n');

/** 子进程的引导代码：入口与上下文只从 argv 取。 */
export const REVIEWED_SUBPROCESS_BOOTSTRAP = [
  'const entry = process.argv[1];',
  'const context = JSON.parse(process.argv[2] || "{}");',
  'import("node:url").then(async ({ pathToFileURL }) => {',
  '  const mod = await import(entry.startsWith("file:") ? entry : pathToFileURL(entry).href);',
  '  const output = typeof mod.run === "function" ? await mod.run(context) : undefined;',
  '  process.stdout.write(JSON.stringify({ ok: true, output: output ?? null }));',
  '}).catch((error) => {',
  '  process.stderr.write(String((error && error.stack) || error));',
  '  process.exit(1);',
  '});',
].join('\n');

/**
 * 子进程环境变量的白名单：只留运行 Node 必需的路径/临时目录。
 * 任何名字像密钥的变量都不传，即使它在白名单前缀里。
 */
export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const allow = new Set([
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ]);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!allow.has(key) || value === undefined) continue;
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export interface RunReviewedOptions {
  readonly level: IsolationLevel;
  readonly entry: ResolvedEntry;
  readonly packDir: string;
  /**
   * 包清单（bundle manifest.files 或落盘包的逐文件清单）。
   * runReviewed 在加载前复核整张模块图：入口与每个被 import 的文件都必须在清单里，
   * 且当前字节的 sha256 与清单一致。只给入口不够，模块图里的辅助文件同样可能被换。
   */
  readonly files: readonly FileManifestEntry[];
  /** 只读上下文：由 reviewedContext 生成，不含 secret 与 env。 */
  readonly context: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
}

export type RunReviewedResult =
  | {
      readonly ran: false;
      readonly reason: string;
      /** 该级别如实说明。 */
      readonly notice: string;
    }
  | {
      readonly ran: true;
      readonly output?: unknown;
      /** 该级别如实说明（worker 的回执必须带「不隔离文件、网络、密钥」）。 */
      readonly notice: string;
    };

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * 受审代码的资源与输出上限：worker 不是安全边界（同进程、能读文件），
 * 但堆大小与消息/输出累计字节仍要有上限，不能让它拖垮壳或撑爆内存。
 * 超限一律终止并按失败回执，不作为成功输出。
 */
export const REVIEWED_LIMITS = {
  workerMaxOldGenerationMb: 128,
  workerMaxYoungGenerationMb: 32,
  workerStackMb: 4,
  /** 单次运行累计的消息 / stdout / stderr 字节上限。 */
  maxOutputBytes: 1024 * 1024,
} as const;

/** UTF-8 字节数：输出上限按字节算，不按字符算。 */
const outputBytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * 加载前的整图复核：入口在清单里、模块图不越界、图内每个文件的哈希与清单一致。
 * 任何一项不满足都返回原因（fail-closed）。
 */
export function reviewedFilesProblem(options: RunReviewedOptions): string | undefined {
  const expected = new Map(options.files.map((file) => [file.path, file] as const));
  const entryEntry = expected.get(options.entry.rel);
  if (entryEntry === undefined) return `代码入口 ${options.entry.rel} 不在包清单里，拒绝加载`;
  if (entryEntry.sha256 !== options.entry.sha256 || entryEntry.kind !== options.entry.kind) {
    return `代码入口 ${options.entry.rel} 与包清单不一致，拒绝加载`;
  }

  const walked = walkModuleGraph(options.entry, options.packDir);
  if (!walked.ok) return walked.reason;
  for (const file of walked.files) {
    const declared = expected.get(file.rel);
    if (declared === undefined) {
      return `模块图里的 ${file.rel} 不在包清单里：未声明的代码不能加载`;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.real);
    } catch (error) {
      return `复核时读不到 ${file.rel}：${error instanceof Error ? error.message : String(error)}`;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== declared.sha256) {
      return `模块图文件在审查后被改过（${file.rel}）：清单 ${declared.sha256}，现在 ${sha256}。拒绝加载。`;
    }
  }
  return undefined;
}

/** 运行一段受审代码；任何失败都返回未运行/无输出，绝不绕过哈希复核。 */
export async function runReviewed(options: RunReviewedOptions): Promise<RunReviewedResult> {
  const { level } = options;
  if (level === 'block') {
    return { ran: false, reason: BLOCK_ISOLATION_NOTICE, notice: BLOCK_ISOLATION_NOTICE };
  }
  const problem = reviewedFilesProblem(options);
  if (problem !== undefined) {
    return { ran: false, reason: problem, notice: isolationNotice(level) };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return level === 'worker'
    ? runInWorker(options, timeoutMs)
    : runInSubprocess(options, timeoutMs);
}

function runInWorker(options: RunReviewedOptions, timeoutMs: number): Promise<RunReviewedResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RunReviewedResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let worker: Worker;
    try {
      worker = new Worker(
        new URL(`data:text/javascript,${encodeURIComponent(REVIEWED_WORKER_BOOTSTRAP)}`),
        {
          workerData: {
            entry: pathToFileURL(options.entry.path).href,
            context: options.context,
          },
          // 不继承 process.env：worker 与子进程同一份白名单清洗，密钥类变量一律不传。
          env: sanitizedEnv(),
          // 不继承壳的 --inspect / --require 等参数。
          execArgv: [],
          // 堆、新生代与栈都有上限：超了由 Node 终止 worker，按失败回执。
          resourceLimits: {
            maxOldGenerationSizeMb: REVIEWED_LIMITS.workerMaxOldGenerationMb,
            maxYoungGenerationSizeMb: REVIEWED_LIMITS.workerMaxYoungGenerationMb,
            stackSizeMb: REVIEWED_LIMITS.workerStackMb,
          },
        },
      );
    } catch (error) {
      finish({
        ran: false,
        reason: `worker 启动失败：${error instanceof Error ? error.message : String(error)}`,
        notice: WORKER_ISOLATION_NOTICE,
      });
      return;
    }
    const timer = setTimeout(() => {
      void worker.terminate();
      finish({ ran: false, reason: `worker 超时（${timeoutMs}ms），已终止`, notice: WORKER_ISOLATION_NOTICE });
    }, timeoutMs);
    timer.unref?.();
    // 消息累计也有上限：包代码可以绕过引导代码自己 postMessage，不能让它无限撑内存。
    let received = 0;
    let handled = false;
    worker.on('message', (message: unknown) => {
      let serialized: string;
      try {
        serialized = JSON.stringify(message) ?? '';
      } catch {
        serialized = '';
      }
      received += outputBytes(serialized);
      if (received > REVIEWED_LIMITS.maxOutputBytes) {
        clearTimeout(timer);
        void worker.terminate();
        finish({
          ran: false,
          reason: `worker 输出超过上限（${received} 字节 > ${REVIEWED_LIMITS.maxOutputBytes}），已终止`,
          notice: WORKER_ISOLATION_NOTICE,
        });
        return;
      }
      if (handled) return;
      handled = true;
      clearTimeout(timer);
      void worker.terminate();
      const record =
        typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : {};
      if (record['ok'] === true) {
        finish({ ran: true, output: record['output'], notice: WORKER_ISOLATION_NOTICE });
      } else {
        finish({
          ran: false,
          reason: `包代码抛错：${String(record['error'] ?? '未知错误')}`,
          notice: WORKER_ISOLATION_NOTICE,
        });
      }
    });
    worker.once('error', (error: unknown) => {
      clearTimeout(timer);
      finish({
        ran: false,
        reason: `worker 错误：${error instanceof Error ? error.message : String(error)}`,
        notice: WORKER_ISOLATION_NOTICE,
      });
    });
  });
}

function runInSubprocess(options: RunReviewedOptions, timeoutMs: number): Promise<RunReviewedResult> {
  return new Promise((resolve) => {
    const args = [
      '--permission',
      `--allow-fs-read=${options.packDir}`,
      '--no-warnings',
      '-e',
      REVIEWED_SUBPROCESS_BOOTSTRAP,
      options.entry.path,
      JSON.stringify(options.context),
    ];
    let child;
    try {
      child = spawn(process.execPath, args, {
        env: sanitizedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        ran: false,
        reason: `子进程启动失败：${error instanceof Error ? error.message : String(error)}`,
        notice: isolationNotice('subprocess'),
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let output = 0;
    let settled = false;
    const finish = (result: RunReviewedResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ran: false, reason: `子进程超时（${timeoutMs}ms），已终止`, notice: isolationNotice('subprocess') });
    }, timeoutMs);
    timer.unref?.();
    // stdout / stderr 累计有上限：超了就杀进程并按失败回执，不把整段输出留在内存。
    const append = (current: string, chunk: Buffer): string | undefined => {
      output += chunk.length;
      if (output > REVIEWED_LIMITS.maxOutputBytes) {
        clearTimeout(timer);
        child.kill();
        finish({
          ran: false,
          reason: `子进程输出超过上限（> ${REVIEWED_LIMITS.maxOutputBytes} 字节），已终止`,
          notice: isolationNotice('subprocess'),
        });
        return undefined;
      }
      return current + chunk.toString('utf8');
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      const next = append(stdout, chunk);
      if (next !== undefined) stdout = next;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const next = append(stderr, chunk);
      if (next !== undefined) stderr = next;
    });
    child.once('error', (error: unknown) => {
      clearTimeout(timer);
      finish({
        ran: false,
        reason: `子进程错误：${error instanceof Error ? error.message : String(error)}`,
        notice: isolationNotice('subprocess'),
      });
    });
    child.once('close', (code: number | null) => {
      clearTimeout(timer);
      if (code !== 0) {
        finish({
          ran: false,
          reason: `子进程退出码 ${String(code)}：${stderr.trim() || '没有输出'}`,
          notice: isolationNotice('subprocess'),
        });
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        finish({ ran: true, output: parsed['output'], notice: isolationNotice('subprocess') });
      } catch {
        finish({
          ran: false,
          reason: `子进程输出不是 JSON：${stdout.slice(0, 200)}`,
          notice: isolationNotice('subprocess'),
        });
      }
    });
  });
}

export { DEFAULT_ISOLATION_LEVEL };
