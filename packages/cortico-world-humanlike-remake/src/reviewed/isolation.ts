/**
 * 隔离级别：worker / 子进程 + Node 权限模型 / 阻断（默认）。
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
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  BLOCK_ISOLATION_NOTICE,
  RUN_TIMEOUT_MS,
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

const ISOLATION_FILE = 'isolation.json';

interface IsolationStoreOptions {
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

/** 沙箱内 context.data 端口的纯 JSON 规格（由壳生成，不含函数与宿主对象）。 */
export interface ReviewedDataSpec {
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly canDelete: boolean;
  readonly permissions: {
    readonly read: string;
    readonly write: string;
    readonly delete: string;
  };
  /** 仅放当前作用域内已通过可见性判定的档案值：跨作用域数据物理上不进沙箱。 */
  readonly initialEntries: readonly { readonly key: string; readonly value: unknown }[];
  readonly limits: {
    readonly maxKeyLength: number;
    readonly maxValueBytes: number;
    readonly maxEntriesPerScope: number;
    readonly maxBytesPerScope: number;
    readonly maxOpsPerRun: number;
  };
}

/**
 * worker 与子进程共用的上下文构建代码（一份源码字符串，两处引导代码各自拼入，不漂移）。
 * - 先 JSON 深拷贝再递归深冻结（接收端在反序列化之后才冻结）；
 * - context.data 方法只操作暂存 Map 与闭包 ops 日志，读己之写立即可见；
 * - 数据端口不持有文件或存储句柄，壳收到回传后复核并写盘。
 */
const REVIEWED_SANDBOX_PRELUDE = [
  'const __deepFreeze = (value) => {',
  '  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;',
  '  for (const key of Object.getOwnPropertyNames(value)) __deepFreeze(value[key]);',
  '  return Object.freeze(value);',
  '};',
  'const __cloneJson = (value) => JSON.parse(JSON.stringify(value));',
  'const __isJsonData = (value, depth = 0) => {',
  '  if (depth > 16) return false;',
  '  if (value === null || typeof value === "boolean" || typeof value === "string") return true;',
  '  if (typeof value === "number") return Number.isFinite(value);',
  '  if (Array.isArray(value)) return value.every((item) => __isJsonData(item, depth + 1));',
  '  if (typeof value !== "object") return false;',
  '  const proto = Object.getPrototypeOf(value);',
  '  if (proto !== Object.prototype && proto !== null) return false;',
  '  for (const key of Object.keys(value)) {',
  '    if (key === "__proto__" || key === "prototype" || key === "constructor") return false;',
  '    if (!__isJsonData(value[key], depth + 1)) return false;',
  '  }',
  '  return true;',
  '};',
  // JSON 序列化会悄悄丢掉 undefined 等字段。先保住原始形状，壳再核对 keep / replace。
  'function __result(sb, output) {',
  '  if (sb.context.state !== undefined && !__isJsonData(output)) {',
  '    throw new Error("runState 返回值包含无法用 JSON 表示的字段");',
  '  }',
  '  return { ok: true, output: output ?? null, ...(sb.ops !== null && sb.ops.length > 0 ? { dataOps: sb.ops } : {}) };',
  '}',
  'function __makeSandbox(rawContext, dataSpec) {',
  '  const frozenBase = __deepFreeze(__cloneJson(rawContext));',
  '  if (!dataSpec) return { context: frozenBase, ops: null };',
  '  const limits = dataSpec.limits;',
  '  const entries = new Map();',
  '  const byteSizes = new Map();',
  '  for (const item of (dataSpec.initialEntries || [])) {',
  '    entries.set(item.key, item.value);',
  '    byteSizes.set(item.key, Buffer.byteLength(JSON.stringify([item.key, item.value]), "utf8"));',
  '  }',
  '  const ops = [];',
  '  let totalBytes = 0;',
  '  for (const size of byteSizes.values()) totalBytes += size;',
  '  const checkKey = (key) => {',
  '    if (typeof key !== "string" || key.length === 0 || key.length > limits.maxKeyLength || key.includes("\\u0000")) {',
  '      throw new Error("data 键必须是 1–" + limits.maxKeyLength + " 字符的非空字符串且不含 NUL");',
  '    }',
  '  };',
  '  const get = (key) => {',
  '    if (!dataSpec.canRead) throw new Error("未授权：data.get 需要 " + dataSpec.permissions.read + "（A 级）");',
  '    checkKey(key);',
  '    if (!entries.has(key)) return undefined;',
  '    return __deepFreeze(__cloneJson(entries.get(key)));',
  '  };',
  '  const list = () => {',
  '    if (!dataSpec.canRead) throw new Error("未授权：data.list 需要 " + dataSpec.permissions.read + "（A 级）");',
  '    return Object.freeze([...entries.keys()].sort());',
  '  };',
  '  const set = (key, value) => {',
  '    if (!dataSpec.canWrite) throw new Error("未授权：data.set 需要 " + dataSpec.permissions.write + "（B 级）");',
  '    checkKey(key);',
  '    if (value === undefined || (typeof value !== "string" && !__isJsonData(value))) {',
  '      throw new Error("data.set 的值必须是文本或纯 JSON（不能含函数、NaN 或超深嵌套）");',
  '    }',
  '    const valueBytes = Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");',
  '    if (valueBytes > limits.maxValueBytes) throw new Error("data.set 单条超过字节上限 " + limits.maxValueBytes);',
  '    // 与壳 data-space.ts 的 dataEntryBytes 完全同口径：JSON.stringify([key, value]) 的 UTF-8 字节。',
  '    const bytes = Buffer.byteLength(JSON.stringify([key, value]), "utf8");',
  '    const prevBytes = byteSizes.get(key) || 0;',
  '    const nextCount = entries.has(key) ? entries.size : entries.size + 1;',
  '    if (nextCount > limits.maxEntriesPerScope) throw new Error("data.set 条数超过当前作用域上限 " + limits.maxEntriesPerScope);',
  '    if (totalBytes - prevBytes + bytes > limits.maxBytesPerScope) throw new Error("data.set 总字节超过当前作用域上限 " + limits.maxBytesPerScope);',
  '    if (ops.length + 1 > limits.maxOpsPerRun) throw new Error("data 暂存操作次数超过单次上限 " + limits.maxOpsPerRun);',
  '    const cloned = __cloneJson(value);',
  '    entries.set(key, cloned);',
  '    byteSizes.set(key, bytes);',
  '    totalBytes = totalBytes - prevBytes + bytes;',
  '    ops.push({ op: "set", key, value: cloned });',
  '    return true;',
  '  };',
  '  const remove = (key) => {',
  '    if (!dataSpec.canDelete) throw new Error("未授权：data.delete 需要 " + dataSpec.permissions.delete + "（C 级，每次确认）");',
  '    checkKey(key);',
  '    if (ops.length + 1 > limits.maxOpsPerRun) throw new Error("data 暂存操作次数超过单次上限 " + limits.maxOpsPerRun);',
  '    const had = entries.has(key);',
  '    if (had) { totalBytes -= (byteSizes.get(key) || 0); entries.delete(key); byteSizes.delete(key); }',
  '    ops.push({ op: "delete", key });',
  '    return had;',
  '  };',
  '  const data = Object.freeze({ get, set, list, delete: remove });',
  '  const hasCredential = Object.hasOwn(frozenBase, "credential");',
  '  const hasState = Object.hasOwn(frozenBase, "state");',
  '  const context = Object.freeze({',
  '    panel: frozenBase.panel,',
  '    tool: frozenBase.tool,',
  '    args: frozenBase.args,',
  '    ...(hasCredential ? { credential: frozenBase.credential } : {}),',
  '    ...(hasState ? { state: frozenBase.state } : {}),',
  '    data,',
  '  });',
  '  return { context, ops };',
  '}',
].join('\n');

/**
 * worker 的引导代码。只从 workerData 取入口与上下文（纯 JSON）：
 * 不读 process.env、不把宿主对象带进去。
 */
export const REVIEWED_WORKER_BOOTSTRAP = [
  "import { parentPort, workerData } from 'node:worker_threads';",
  REVIEWED_SANDBOX_PRELUDE,
  'try {',
  '  const sb = __makeSandbox(workerData.context, workerData.dataPort);',
  '  const mod = await import(workerData.entry);',
  '  const output = typeof mod.run === "function" ? await mod.run(sb.context) : undefined;',
  '  parentPort.postMessage(__result(sb, output));',
  '} catch (error) {',
  '  parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) });',
  '}',
].join('\n');

/**
 * 子进程的引导代码：入口与上下文经 stdin 一次性 JSON 传入（不进 argv，防进程列表泄露状态快照）；
 * stdout 只走协议 JSON，包代码的 console.log / stdout 重定向到 stderr（受输出字节上限约束）。
 */
export const REVIEWED_SUBPROCESS_BOOTSTRAP = [
  REVIEWED_SANDBOX_PRELUDE,
  'const __writeProtocol = process.stdout.write.bind(process.stdout);',
  'process.stdout.write = process.stderr.write.bind(process.stderr);',
  'let __rawInput = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { __rawInput += chunk; });',
  'process.stdin.on("end", () => {',
  '  Promise.resolve().then(async () => {',
  '    const payload = JSON.parse(__rawInput || "{}");',
  '    const entry = String(payload.entry || "");',
  '    const sb = __makeSandbox(payload.context || { panel: {} }, payload.dataPort);',
  '    const { pathToFileURL } = await import("node:url");',
  '    const mod = await import(entry.startsWith("file:") ? entry : pathToFileURL(entry).href);',
  '    const output = typeof mod.run === "function" ? await mod.run(sb.context) : undefined;',
  '    __writeProtocol(JSON.stringify(__result(sb, output)));',
  '  }).catch((error) => {',
  '    process.stderr.write(String((error && error.stack) || error));',
  '    process.exit(1);',
  '  });',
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

interface RunReviewedOptions {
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
  /** 给了就在沙箱内挂载 context.data 端口（工具调用）；启用检查不传。 */
  readonly dataPort?: ReviewedDataSpec;
  readonly timeoutMs?: number;
  /**
   * 宿主中止信号（#124）：只由壳持有，绝不传进 context。
   * 启动前已中止就不启动（确定失败）；运行中中止则终止执行器并丢弃迟到结果（结果未知）。
   */
  readonly signal?: AbortSignal;
}

type RunReviewedResult =
  | {
      readonly ran: false;
      readonly reason: string;
      /** 该级别如实说明。 */
      readonly notice: string;
      /** 启动前就已取消：包代码从未运行，按确定失败收尾（#124）。 */
      readonly cancelledBeforeStart?: true;
    }
  | {
      readonly ran: true;
      readonly output?: unknown;
      /** 沙箱暂存的 context.data 操作日志（未调用则为 undefined）；壳提交前仍需严格解析复核。 */
      readonly dataOps?: unknown;
      /** 该级别如实说明（worker 的回执必须带「不隔离文件、网络、密钥」）。 */
      readonly notice: string;
    };

export const DEFAULT_TIMEOUT_MS = RUN_TIMEOUT_MS.defaultMs;

/** 运行中被宿主中止时给回执的原因（丢弃迟到结果，按结果未知收尾）。 */
const CANCELLED_REASON = '调用已取消（宿主中止），已终止';

/** 监听宿主中止信号：已中止立即回调一次，返回解绑函数。 */
function watchAbort(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (signal === undefined) return () => {};
  if (signal.aborted) {
    listener();
    return () => {};
  }
  const handler = (): void => listener();
  signal.addEventListener('abort', handler, { once: true });
  return () => signal.removeEventListener('abort', handler);
}

/** 有效执行时限：只接受正有限数，否则退回默认 10 秒（绝不因非法值永不超时）。 */
function effectiveTimeoutMs(requested: number | undefined): number {
  return typeof requested === 'number' && Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.floor(requested))
    : DEFAULT_TIMEOUT_MS;
}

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
  // 启动前已取消就不调用（#124）：包代码从未运行，按确定失败收尾。
  if (options.signal?.aborted === true) {
    return {
      ran: false,
      reason: '调用已取消（宿主中止）：未启动包代码',
      notice: isolationNotice(level),
      cancelledBeforeStart: true,
    };
  }
  if (level === 'block') {
    return { ran: false, reason: BLOCK_ISOLATION_NOTICE, notice: BLOCK_ISOLATION_NOTICE };
  }
  const problem = reviewedFilesProblem(options);
  if (problem !== undefined) {
    return { ran: false, reason: problem, notice: isolationNotice(level) };
  }
  const timeoutMs = effectiveTimeoutMs(options.timeoutMs);
  return level === 'worker'
    ? runInWorker(options, timeoutMs)
    : runInSubprocess(options, timeoutMs);
}

function runInWorker(options: RunReviewedOptions, timeoutMs: number): Promise<RunReviewedResult> {
  return new Promise((resolve) => {
    let settled = false;
    let detachAbort: () => void = () => {};
    const finish = (result: RunReviewedResult): void => {
      if (settled) return;
      settled = true;
      detachAbort();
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
            ...(options.dataPort === undefined ? {} : { dataPort: options.dataPort }),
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
    // 宿主中止：终止 worker 并丢弃迟到结果（已 settled 后到达的消息一律忽略）。
    detachAbort = watchAbort(options.signal, () => {
      clearTimeout(timer);
      void worker.terminate();
      finish({ ran: false, reason: CANCELLED_REASON, notice: WORKER_ISOLATION_NOTICE });
    });
    // 消息累计也有上限：包代码可以绕过引导代码自己 postMessage，不能让它无限撑内存。
    let received = 0;
    let handled = false;
    worker.on('message', (message: unknown) => {
      if (settled) return;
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
        finish({
          ran: true,
          output: record['output'],
          ...(record['dataOps'] === undefined ? {} : { dataOps: record['dataOps'] }),
          notice: WORKER_ISOLATION_NOTICE,
        });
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
    ];
    let child;
    try {
      child = spawn(process.execPath, args, {
        env: sanitizedEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      // 上下文只走 stdin，不写命令行 argv（避免状态/data 快照泄露进进程列表）。
      child.stdin?.on('error', () => {});
      child.stdin?.end(
        JSON.stringify({
          entry: options.entry.path,
          context: options.context,
          ...(options.dataPort === undefined ? {} : { dataPort: options.dataPort }),
        }),
      );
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
    let detachAbort: () => void = () => {};
    const finish = (result: RunReviewedResult): void => {
      if (settled) return;
      settled = true;
      detachAbort();
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ran: false, reason: `子进程超时（${timeoutMs}ms），已终止`, notice: isolationNotice('subprocess') });
    }, timeoutMs);
    timer.unref?.();
    // 宿主中止：杀子进程并丢弃迟到结果（已 settled 后到达的输出 / 退出事件一律忽略）。
    detachAbort = watchAbort(options.signal, () => {
      clearTimeout(timer);
      child.kill();
      finish({ ran: false, reason: CANCELLED_REASON, notice: isolationNotice('subprocess') });
    });
    // stdout / stderr 累计有上限：按原始字节数检查（解码前），超了就杀进程并按失败回执；
    // 用 StringDecoder 跨 chunk 保留未凑齐的 UTF-8 多字节序列，结束 flush，避免 emoji 等变成 U+FFFD 损坏持久化数据。
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let flushed = false;
    const flushStreams = (): void => {
      if (flushed) return;
      flushed = true;
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
    };
    const noteChunk = (chunk: Buffer): boolean => {
      output += chunk.length;
      if (output > REVIEWED_LIMITS.maxOutputBytes) {
        clearTimeout(timer);
        child.kill();
        finish({
          ran: false,
          reason: `子进程输出超过上限（> ${REVIEWED_LIMITS.maxOutputBytes} 字节），已终止`,
          notice: isolationNotice('subprocess'),
        });
        return false;
      }
      return true;
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (noteChunk(chunk)) stdout += stdoutDecoder.write(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (noteChunk(chunk)) stderr += stderrDecoder.write(chunk);
    });
    child.once('error', (error: unknown) => {
      clearTimeout(timer);
      flushStreams();
      finish({
        ran: false,
        reason: `子进程错误：${error instanceof Error ? error.message : String(error)}`,
        notice: isolationNotice('subprocess'),
      });
    });
    child.once('close', (code: number | null) => {
      clearTimeout(timer);
      flushStreams();
      if (settled) return;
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
        finish({
          ran: true,
          output: parsed['output'],
          ...(parsed['dataOps'] === undefined ? {} : { dataOps: parsed['dataOps'] }),
          notice: isolationNotice('subprocess'),
        });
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
