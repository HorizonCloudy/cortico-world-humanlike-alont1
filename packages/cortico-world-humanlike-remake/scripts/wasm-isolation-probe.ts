/**
 * WASM 与隔离能力实测探针（票 #66 / contract-approval-wasm-evaluation.json）。
 *
 * 只实测、不承诺能力。四组事实：
 * 1. WASM：导入表可见；空导入对象被拒；白名单导入可运行；宿主函数校验参数。
 * 2. 内存：worker 的 resourceLimits 是否约束 WASM 线性内存（同 worker 内做 JS 堆对照）。
 * 3. 子进程 + Node 权限模型：目录内读、目录外读、再起子进程 / worker、网络、env。
 * 4. process.execPath：当前环境里的形态；真实宿主里是否可执行 Node 仍是未核验。
 *
 * 安全约束：
 * - 只读本脚本、os.tmpdir 下自建的夹具、以及白名单内的宿主环境变量；
 *   不枚举 process.env，不读部署密钥、宿主 .env 或真实用户数据，也不打印任何环境变量的值。
 * - 临时夹具只写 os.tmpdir，结束时删除。
 * - worker 与子进程都有超时、输出上限与内存上限（口径沿用 REVIEWED_LIMITS）。
 *
 * 运行（本机 Node v22.23.5）：
 *   node --import tsx scripts/wasm-isolation-probe.ts
 */

import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { REVIEWED_LIMITS, sanitizedEnv } from '../src/reviewed/isolation.ts';

/* ── 上限与常量 ─────────────────────────────────────────────────── */

/** 全局看门狗：任何一段卡死都不让探针无限挂住。 */
const GLOBAL_TIMEOUT_MS = 120_000;
/** 单个 worker 的墙钟上限。 */
const WORKER_TIMEOUT_MS = 30_000;
/** 单个子进程的墙钟上限。 */
const CHILD_TIMEOUT_MS = 20_000;
/** 256 MiB：是 REVIEWED_LIMITS.workerMaxOldGenerationMb（128 MiB）的两倍。 */
const WASM_MEMORY_TARGET_PAGES = 4096;
/** JS 堆对照：每个数组约 1 MiB（131072 个 SMI，按 8 字节估）。 */
const JS_ALLOC_ARRAY_SIZE = 131_072;
/** 探针自身的一次性输出上限，防止某个 detail 意外过大。 */
const PROBE_OUTPUT_LIMIT_BYTES = 64 * 1024;

/* ── 结果记录 ───────────────────────────────────────────────────── */

type Status = 'PASS' | 'FAIL' | 'INFO' | 'SKIP';

interface Finding {
  readonly check: string;
  readonly status: Status;
  readonly detail: unknown;
}

const findings: Finding[] = [];

const record = (check: string, status: Status, detail: unknown): void => {
  const finding: Finding = { check, status, detail };
  findings.push(finding);
  const line = `[${status}] ${check} ${JSON.stringify(detail)}`;
  console.log(
    line.length > PROBE_OUTPUT_LIMIT_BYTES ? `${line.slice(0, PROBE_OUTPUT_LIMIT_BYTES)}…（截断）` : line,
  );
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/* ── 环境白名单 ─────────────────────────────────────────────────── */

/**
 * 只按键名读白名单里的宿主变量，绝不遍历 process.env；
 * 再塞一个合成哨兵，验证 shared sanitizedEnv 会把密钥类变量丢掉。
 */
function sanitizedHostEnv(): Record<string, string> {
  const allowedKeys = [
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
  ] as const;
  const source: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    const value = process.env[key];
    if (value !== undefined) source[key] = value;
  }
  source['PROBE_SECRET_TOKEN'] = 'probe-sentinel-not-a-real-secret';
  return sanitizedEnv(source);
}

const CLEAN_ENV = sanitizedHostEnv();

/* ── 手写 WASM 字节（不引入 WAT 编译器或运行时包） ─────────────── */

const uleb = (value: number): number[] => {
  const out: number[] = [];
  let rest = value >>> 0;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    out.push(byte);
  } while (rest !== 0);
  return out;
};

/** 有符号 LEB128，只用于 i32.const 的小整数。 */
const sleb = (value: number): number[] => {
  const out: number[] = [];
  let rest = value;
  for (;;) {
    let byte = rest & 0x7f;
    rest >>= 7;
    const done = (rest === 0 && (byte & 0x40) === 0) || (rest === -1 && (byte & 0x40) !== 0);
    if (!done) byte |= 0x80;
    out.push(byte);
    if (done) return out;
  }
};

const byteVec = (items: readonly number[]): number[] => [...uleb(items.length), ...items];

const entryVec = (items: readonly (readonly number[])[]): number[] => [
  ...uleb(items.length),
  ...items.flat(),
];

const wasmName = (text: string): number[] => byteVec([...Buffer.from(text, 'utf8')]);

const wasmSection = (id: number, payload: readonly number[]): number[] => [
  id,
  ...uleb(payload.length),
  ...payload,
];

interface WasmType {
  readonly params: readonly number[];
  readonly results: readonly number[];
}

interface WasmImportSpec {
  readonly module: string;
  readonly name: string;
  readonly typeIndex: number;
}

interface WasmFuncSpec {
  readonly typeIndex: number;
  readonly locals?: readonly number[];
  readonly body: readonly number[];
}

interface WasmExportSpec {
  readonly name: string;
  readonly kind: number;
  readonly index: number;
}

/** 拼一个最小 WASM 模块；只实现探针用到的段。 */
function wasmModule(spec: {
  readonly types?: readonly WasmType[];
  readonly imports?: readonly WasmImportSpec[];
  readonly funcs?: readonly WasmFuncSpec[];
  readonly memory?: { readonly min: number; readonly max: number };
  readonly exports?: readonly WasmExportSpec[];
}): Uint8Array<ArrayBuffer> {
  const types = spec.types ?? [];
  const imports = spec.imports ?? [];
  const funcs = spec.funcs ?? [];
  const exports = spec.exports ?? [];
  const chunks: number[][] = [[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]];
  if (types.length > 0) {
    chunks.push(
      wasmSection(
        1,
        entryVec(types.map((type) => [0x60, ...byteVec(type.params), ...byteVec(type.results)])),
      ),
    );
  }
  if (imports.length > 0) {
    chunks.push(
      wasmSection(
        2,
        entryVec(
          imports.map((entry) => [
            ...wasmName(entry.module),
            ...wasmName(entry.name),
            0x00,
            ...uleb(entry.typeIndex),
          ]),
        ),
      ),
    );
  }
  if (funcs.length > 0) {
    chunks.push(wasmSection(3, byteVec(funcs.map((func) => func.typeIndex))));
  }
  if (spec.memory !== undefined) {
    chunks.push(
      wasmSection(5, entryVec([[0x01, ...uleb(spec.memory.min), ...uleb(spec.memory.max)]])),
    );
  }
  if (exports.length > 0) {
    chunks.push(
      wasmSection(
        7,
        entryVec(exports.map((entry) => [...wasmName(entry.name), entry.kind, ...uleb(entry.index)])),
      ),
    );
  }
  if (funcs.length > 0) {
    chunks.push(
      wasmSection(
        10,
        entryVec(
          funcs.map((func) => {
            const body = [...byteVec(func.locals ?? []), ...func.body, 0x0b];
            return [...uleb(body.length), ...body];
          }),
        ),
      ),
    );
  }
  return Uint8Array.from(chunks.flat());
}

/* ── 1. WASM 导入面 ─────────────────────────────────────────────── */

const probeWasm = (): void => {
  record('wasm.global-available', typeof WebAssembly === 'object' ? 'PASS' : 'FAIL', {
    hasModule: typeof WebAssembly?.Module === 'function',
    hasInstance: typeof WebAssembly?.Instance === 'function',
    hasMemory: typeof WebAssembly?.Memory === 'function',
  });

  const logCalls: number[] = [];
  /** 宿主函数：只接受 0..1000 的整数，其余一律抛错。 */
  const hostLog = (value: number): void => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1000) {
      throw new TypeError(`宿主导入 env.log 拒绝参数：${typeof value} ${String(value)}`);
    }
    logCalls.push(value);
  };
  const whitelist = Object.freeze({ env: Object.freeze({ log: hostLog }) });

  // 带一个导入 env.log(i32) 与导出 go() 的模块；go 调用 log(42)。
  const importModule = new WebAssembly.Module(
    wasmModule({
      types: [
        { params: [0x7f], results: [] },
        { params: [], results: [] },
      ],
      imports: [{ module: 'env', name: 'log', typeIndex: 0 }],
      funcs: [{ typeIndex: 1, body: [0x41, ...sleb(42), 0x10, ...uleb(0)] }],
      exports: [{ name: 'go', kind: 0x00, index: 1 }],
    }),
  );

  const descriptors = WebAssembly.Module.imports(importModule).map((entry) => ({
    module: entry.module,
    name: entry.name,
    kind: entry.kind,
  }));
  record(
    'wasm.import-table',
    descriptors.length === 1 && descriptors[0]?.module === 'env' && descriptors[0]?.name === 'log'
      ? 'PASS'
      : 'FAIL',
    descriptors,
  );

  try {
    new WebAssembly.Instance(importModule, {});
    record('wasm.empty-imports-rejected', 'FAIL', '空导入对象竟然实例化成功');
  } catch (error) {
    // 安全属性是「被拒」；Node 22 对缺失的模块对象抛 TypeError，不强行要求 LinkError。
    record('wasm.empty-imports-rejected', 'PASS', messageOf(error));
  }

  try {
    new WebAssembly.Instance(importModule, { env: {} });
    record('wasm.missing-function-is-linkerror', 'FAIL', '缺 env.log 竟然实例化成功');
  } catch (error) {
    record(
      'wasm.missing-function-is-linkerror',
      error instanceof Error && error.name === 'LinkError' ? 'PASS' : 'INFO',
      messageOf(error),
    );
  }

  try {
    const instance = new WebAssembly.Instance(importModule, whitelist);
    const go = instance.exports['go'];
    if (typeof go !== 'function') throw new Error('导出的 go 不是函数');
    (go as () => void)();
    record(
      'wasm.whitelist-runs',
      logCalls.length === 1 && logCalls[0] === 42 ? 'PASS' : 'FAIL',
      { calls: [...logCalls] },
    );
  } catch (error) {
    record('wasm.whitelist-runs', 'FAIL', messageOf(error));
  }

  const rejected: string[] = [];
  const accepted: string[] = [];
  for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, -1, 1001, '42'] as const) {
    try {
      hostLog(value as number);
      accepted.push(String(value));
    } catch {
      rejected.push(String(value));
    }
  }
  record('wasm.host-validates-args', accepted.length === 0 ? 'PASS' : 'FAIL', {
    rejected,
    accepted,
  });

  // 导入表里只有 WASI/fs/net/process/globalThis 一类名字；白名单不提供它们。
  const forbiddenModule = new WebAssembly.Module(
    wasmModule({
      types: [{ params: [], results: [] }],
      imports: [
        { module: 'wasi_snapshot_preview1', name: 'fd_write', typeIndex: 0 },
        { module: 'fs', name: 'readFileSync', typeIndex: 0 },
        { module: 'net', name: 'connect', typeIndex: 0 },
        { module: 'process', name: 'exit', typeIndex: 0 },
        { module: 'globalThis', name: 'fetch', typeIndex: 0 },
      ],
    }),
  );
  const forbiddenImports = WebAssembly.Module.imports(forbiddenModule).map(
    (entry) => `${entry.module}.${entry.name}`,
  );
  try {
    new WebAssembly.Instance(forbiddenModule, whitelist);
    record('wasm.forbidden-imports-rejected', 'FAIL', {
      imports: forbiddenImports,
      result: '实例化成功',
    });
  } catch (error) {
    record('wasm.forbidden-imports-rejected', 'PASS', {
      imports: forbiddenImports,
      error: messageOf(error),
    });
  }

  const whitelistShape = Object.entries(whitelist).flatMap(([moduleName, entries]) =>
    Object.keys(entries).map((name) => `${moduleName}.${name}`),
  );
  record(
    'wasm.whitelist-shape',
    whitelistShape.length === 1 && whitelistShape[0] === 'env.log' ? 'PASS' : 'FAIL',
    whitelistShape,
  );
};

/* ── 2. worker resourceLimits 与 WASM 线性内存 ─────────────────── */

const MEMORY_WORKER_CODE = `
import { parentPort, workerData } from 'node:worker_threads';
const post = (message) => { try { parentPort.postMessage(message); } catch {} };

post({ phase: 'start' });

try {
  const module = new WebAssembly.Module(workerData.wasm);
  const instance = new WebAssembly.Instance(module, {});
  const memory = instance.exports.mem;
  const startPages = memory.buffer.byteLength / 65536;
  const delta = workerData.targetPages - startPages;
  const grown = delta > 0 ? memory.grow(delta) : startPages;
  if (grown === -1) {
    post({ phase: 'wasm', outcome: 'grow-failed', pages: startPages });
  } else {
    post({ phase: 'wasm', outcome: 'grown', pages: startPages + delta });
    const view = new Uint8Array(memory.buffer);
    for (let offset = 0; offset < view.length; offset += 65536) view[offset] = 0xab;
    post({ phase: 'wasm', outcome: 'touched', pages: view.length / 65536, bytes: view.length });
  }
} catch (error) {
  post({ phase: 'wasm', outcome: 'error', error: String((error && error.stack) || error) });
}

const chunks = [];
let bytes = 0;
try {
  for (;;) {
    const chunk = new Array(workerData.jsArraySize).fill(0);
    chunks.push(chunk);
    bytes += workerData.jsArraySize * 8;
    if (chunks.length % 16 === 0) post({ phase: 'js', outcome: 'progress', bytes });
  }
} catch (error) {
  post({ phase: 'js', outcome: 'allocation-failed', bytes, error: String((error && error.message) || error) });
}
post({ phase: 'js', outcome: 'done', bytes, chunks: chunks.length });
`;

interface MemoryWorkerOutcome {
  readonly started: boolean;
  readonly verdict: '不受约束' | '无法判定';
  readonly basis: string;
  readonly wasmGrowPages?: number;
  readonly wasmTouchedPages?: number;
  readonly wasmGrowFailed: boolean;
  readonly wasmError?: string;
  readonly jsProgressBytes?: number;
  readonly jsOutcome?: string;
  readonly workerError?: string;
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly messages: readonly unknown[];
}

const runMemoryWorker = (wasm: Uint8Array): Promise<MemoryWorkerOutcome> =>
  new Promise((resolve) => {
    const messages: unknown[] = [];
    let started = false;
    let wasmGrowPages: number | undefined;
    let wasmTouchedPages: number | undefined;
    let wasmGrowFailed = false;
    let wasmError: string | undefined;
    let jsProgressBytes: number | undefined;
    let jsOutcome: string | undefined;
    let workerError: string | undefined;
    let exitCode: number | undefined;
    let timedOut = false;
    let outputBytes = 0;
    let settled = false;
    let worker: Worker | undefined;
    let timer: NodeJS.Timeout | undefined;

    const verdictOf = (): { verdict: '不受约束' | '无法判定'; basis: string } => {
      if (wasmTouchedPages !== undefined) {
        const touchedBytes = wasmTouchedPages * 65536;
        const limitBytes = REVIEWED_LIMITS.workerMaxOldGenerationMb * 1024 * 1024;
        return touchedBytes > limitBytes
          ? {
              verdict: '不受约束',
              basis: `在 maxOldGenerationSizeMb=${REVIEWED_LIMITS.workerMaxOldGenerationMb} 下触及 ${touchedBytes} 字节线性内存（> 堆上限 ${limitBytes} 字节）`,
            }
          : { verdict: '无法判定', basis: `只触及 ${touchedBytes} 字节，不足以判定` };
      }
      return { verdict: '无法判定', basis: 'worker 没有回报 WASM 触及结果' };
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      void worker?.terminate();
      const { verdict, basis } = verdictOf();
      resolve({
        started,
        verdict,
        basis,
        wasmGrowPages,
        wasmTouchedPages,
        wasmGrowFailed,
        wasmError,
        jsProgressBytes,
        jsOutcome,
        workerError,
        exitCode,
        timedOut,
        messages: [...messages],
      });
    };

    try {
      worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(MEMORY_WORKER_CODE)}`), {
        workerData: {
          wasm,
          targetPages: WASM_MEMORY_TARGET_PAGES,
          jsArraySize: JS_ALLOC_ARRAY_SIZE,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: REVIEWED_LIMITS.workerMaxOldGenerationMb,
          maxYoungGenerationSizeMb: REVIEWED_LIMITS.workerMaxYoungGenerationMb,
          stackSizeMb: REVIEWED_LIMITS.workerStackMb,
        },
        env: CLEAN_ENV,
        execArgv: [],
      });
    } catch (error) {
      workerError = `worker 启动失败：${messageOf(error)}`;
      finish();
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, WORKER_TIMEOUT_MS);
    timer.unref?.();

    worker.on('message', (message: unknown) => {
      outputBytes += Buffer.byteLength(JSON.stringify(message) ?? '', 'utf8');
      if (outputBytes > REVIEWED_LIMITS.maxOutputBytes) {
        workerError = `worker 输出超过上限（${REVIEWED_LIMITS.maxOutputBytes} 字节）`;
        finish();
        return;
      }
      messages.push(message);
      if (typeof message !== 'object' || message === null) return;
      const entry = message as Record<string, unknown>;
      if (entry['phase'] === 'start') started = true;
      if (entry['phase'] === 'wasm') {
        if (entry['outcome'] === 'grown' && typeof entry['pages'] === 'number') {
          wasmGrowPages = entry['pages'];
        }
        if (entry['outcome'] === 'grow-failed') wasmGrowFailed = true;
        if (entry['outcome'] === 'touched' && typeof entry['pages'] === 'number') {
          wasmTouchedPages = entry['pages'];
        }
        if (entry['outcome'] === 'error') wasmError = String(entry['error']);
      }
      if (entry['phase'] === 'js') {
        jsOutcome = String(entry['outcome']);
        if (typeof entry['bytes'] === 'number') jsProgressBytes = entry['bytes'];
      }
    });
    worker.once('error', (error: unknown) => {
      workerError = messageOf(error);
      finish();
    });
    worker.once('exit', (code: number) => {
      exitCode = code;
      finish();
    });
  });

/** 主线程对照：同一模块能否增长到目标页数（只 grow，不 touch，避免双份占用）。 */
const mainThreadGrow = (wasm: Uint8Array<ArrayBuffer>): string => {
  try {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
    const memory = instance.exports['mem'];
    if (!(memory instanceof WebAssembly.Memory)) return 'error: 导出的 mem 不是 Memory';
    const delta = WASM_MEMORY_TARGET_PAGES - memory.buffer.byteLength / 65536;
    return memory.grow(delta) === -1 ? 'grow-failed' : 'grew';
  } catch (error) {
    return `error: ${messageOf(error)}`;
  }
};

const probeMemory = async (): Promise<void> => {
  // 只带一段可导出的内存：min 1 页，max 256 MiB。
  const memoryModule = wasmModule({
    memory: { min: 1, max: WASM_MEMORY_TARGET_PAGES },
    exports: [{ name: 'mem', kind: 0x02, index: 0 }],
  });
  const outcome = await runMemoryWorker(memoryModule);
  let verdict = outcome.verdict;
  let basis = outcome.basis;

  const wasmPhaseStopped =
    outcome.started &&
    outcome.wasmTouchedPages === undefined &&
    (outcome.wasmGrowFailed ||
      outcome.wasmError !== undefined ||
      outcome.wasmGrowPages !== undefined ||
      outcome.workerError !== undefined);
  let mainThreadControl = 'not-run';
  if (verdict === '无法判定' && wasmPhaseStopped) {
    mainThreadControl = mainThreadGrow(memoryModule);
    if (mainThreadControl === 'grew') {
      verdict = '无法判定';
      basis = `${basis}；主线程对照可增长到 ${WASM_MEMORY_TARGET_PAGES} 页，但 worker 内未触及：倾向受 resourceLimits 约束，证据不足以断言`;
    } else {
      basis = `${basis}；主线程对照 ${mainThreadControl}：分不清是平台内存上限还是 worker 限制`;
    }
  }

  record('worker.resource-limits-vs-wasm-memory', 'INFO', {
    verdict,
    basis,
    limits: {
      maxOldGenerationSizeMb: REVIEWED_LIMITS.workerMaxOldGenerationMb,
      maxYoungGenerationSizeMb: REVIEWED_LIMITS.workerMaxYoungGenerationMb,
      stackSizeMb: REVIEWED_LIMITS.workerStackMb,
    },
    targetPages: WASM_MEMORY_TARGET_PAGES,
    wasmGrowPages: outcome.wasmGrowPages,
    wasmTouchedPages: outcome.wasmTouchedPages,
    wasmGrowFailed: outcome.wasmGrowFailed,
    wasmError: outcome.wasmError,
    jsProgressBytes: outcome.jsProgressBytes,
    jsOutcome: outcome.jsOutcome,
    workerError: outcome.workerError,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    mainThreadControl,
    rawMessages: outcome.messages,
  });
};

/* ── 3. 子进程 + Node 权限模型 ──────────────────────────────────── */

const PERMISSION_CHILD_BOOTSTRAP = `
const { readFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const net = require('node:net');

const [insideFile, outsideFile, portText] = process.argv.slice(1);
const result = {};

try {
  const text = readFileSync(insideFile, 'utf8');
  result.insideRead = text === 'inside-fixture' ? 'ok' : 'unexpected-content';
} catch (error) {
  result.insideRead = 'denied:' + String((error && error.code) || (error && error.message) || error);
}

try {
  readFileSync(outsideFile, 'utf8');
  result.outsideRead = 'allowed(unexpected)';
} catch (error) {
  result.outsideRead = 'denied:' + String((error && error.code) || (error && error.message) || error);
}

try {
  const worker = new Worker('', { eval: true });
  worker.on('error', () => {});
  void worker.terminate();
  result.startWorker = 'allowed(unexpected)';
} catch (error) {
  result.startWorker = 'denied:' + String((error && error.code) || (error && error.message) || error);
}

result.envSecretVisible = process.env.PROBE_SECRET_TOKEN === undefined ? 'no' : 'yes(unexpected)';
result.envPathVisible = typeof process.env.PATH === 'string' ? 'yes' : 'no';

const trySpawn = () => new Promise((resolve) => {
  let child;
  try {
    child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  } catch (error) {
    resolve('denied:' + String((error && error.code) || (error && error.message) || error));
    return;
  }
  const timer = setTimeout(() => {
    try { child.kill(); } catch {}
    resolve('spawned-still-running');
  }, 1500);
  child.once('error', (error) => {
    clearTimeout(timer);
    resolve('denied:' + String((error && error.code) || (error && error.message) || error));
  });
  child.once('exit', (code) => {
    clearTimeout(timer);
    resolve('spawned:exit=' + String(code));
  });
});

(async () => {
  result.spawnChild = await trySpawn();
  await new Promise((resolve) => {
    const socket = net.connect(Number(portText), '127.0.0.1');
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      result.network = value;
      socket.destroy();
      resolve();
    };
    socket.setTimeout(2000);
    socket.once('connect', () => finish('connected'));
    socket.once('timeout', () => finish('timeout'));
    socket.once('error', (error) => finish('denied:' + String((error && error.code) || (error && error.message) || error)));
  });
  console.log(JSON.stringify(result));
})();
`;

interface ChildProbeOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly outputExceeded: boolean;
  readonly spawnError?: string;
}

const runPermissionChild = (options: {
  readonly allowedDir: string;
  readonly insideFile: string;
  readonly outsideFile: string;
  readonly port: number;
}): Promise<ChildProbeOutcome> =>
  new Promise((resolve) => {
    const args = [
      '--permission',
      `--allow-fs-read=${options.allowedDir}`,
      '--no-warnings',
      `--max-old-space-size=${REVIEWED_LIMITS.workerMaxOldGenerationMb}`,
      '-e',
      PERMISSION_CHILD_BOOTSTRAP,
      options.insideFile,
      options.outsideFile,
      String(options.port),
    ];
    let child;
    try {
      child = spawn(process.execPath, args, {
        env: CLEAN_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        outputExceeded: false,
        spawnError: messageOf(error),
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    let outputExceeded = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (outcome: ChildProbeOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(outcome);
    };

    timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, CHILD_TIMEOUT_MS);
    timer.unref?.();

    const append = (current: string, chunk: Buffer): string => {
      bytes += chunk.length;
      if (bytes > REVIEWED_LIMITS.maxOutputBytes) {
        outputExceeded = true;
        child.kill();
        return current;
      }
      return current + chunk.toString('utf8');
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.once('error', (error: unknown) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        outputExceeded,
        spawnError: messageOf(error),
      });
    });
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish({ exitCode: code, signal, stdout, stderr, timedOut, outputExceeded });
    });
  });

const probeSubprocess = async (): Promise<void> => {
  const allowedDir = mkdtempSync(join(tmpdir(), 'hl-probe-allow-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'hl-probe-outside-'));
  const insideFile = join(allowedDir, 'inside.txt');
  const outsideFile = join(outsideDir, 'outside.txt');
  writeFileSync(insideFile, 'inside-fixture', 'utf8');
  writeFileSync(outsideFile, 'outside-fixture', 'utf8');

  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;

  try {
    const outcome = await runPermissionChild({
      allowedDir,
      insideFile,
      outsideFile,
      port: address.port,
    });
    let parsed: Record<string, unknown> | undefined;
    try {
      const text = outcome.stdout.trim();
      parsed = text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      parsed = undefined;
    }

    record('subprocess.permission-child-ran', parsed !== undefined ? 'PASS' : 'FAIL', {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      outputExceeded: outcome.outputExceeded,
      spawnError: outcome.spawnError,
      stderr: outcome.stderr.slice(0, 2000),
    });
    record(
      'subprocess.inside-read-allowed',
      parsed?.['insideRead'] === 'ok' ? 'PASS' : 'FAIL',
      parsed?.['insideRead'],
    );
    record(
      'subprocess.outside-read-denied',
      typeof parsed?.['outsideRead'] === 'string' && parsed['outsideRead'].startsWith('denied:')
        ? 'PASS'
        : 'FAIL',
      parsed?.['outsideRead'],
    );
    record(
      'subprocess.spawn-denied',
      typeof parsed?.['spawnChild'] === 'string' && parsed['spawnChild'].startsWith('denied:')
        ? 'PASS'
        : 'FAIL',
      parsed?.['spawnChild'],
    );
    record(
      'subprocess.worker-denied',
      typeof parsed?.['startWorker'] === 'string' && parsed['startWorker'].startsWith('denied:')
        ? 'PASS'
        : 'FAIL',
      parsed?.['startWorker'],
    );
    record('subprocess.network', 'INFO', {
      observed: parsed?.['network'],
      note: 'Node 22 权限模型不覆盖网络；这里只记录实测，不当作通过。',
    });
    record(
      'subprocess.env-whitelisted',
      parsed?.['envSecretVisible'] === 'no' && parsed?.['envPathVisible'] === 'yes'
        ? 'PASS'
        : 'FAIL',
      {
        secretVisible: parsed?.['envSecretVisible'],
        pathVisible: parsed?.['envPathVisible'],
        passedKeys: Object.keys(CLEAN_ENV),
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(allowedDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
};

/* ── 4. process.execPath ────────────────────────────────────────── */

const probeExecPath = (): void => {
  const execPath = process.execPath;
  let exists = false;
  let isFile = false;
  let size = 0;
  try {
    exists = existsSync(execPath);
    if (exists) {
      const stats = statSync(execPath);
      isFile = stats.isFile();
      size = stats.size;
    }
  } catch (error) {
    record('host.process-execPath-stat', 'INFO', messageOf(error));
  }
  let executable = 'unknown';
  try {
    accessSync(execPath, constants.X_OK);
    executable = 'X_OK';
  } catch (error) {
    executable = `denied:${(error as NodeJS.ErrnoException).code ?? String(error)}`;
  }
  record('host.process-execPath', 'INFO', {
    execPath,
    basename: basename(execPath),
    absolute: isAbsolute(execPath),
    exists,
    isFile,
    size,
    executable,
    note: '真实 Coopanion 宿主里是否可执行 Node 仍是未核验（宿主冒烟 #42 未完成）。',
  });
};

/* ── 入口 ──────────────────────────────────────────────────────── */

const main = async (): Promise<void> => {
  console.log('# WASM 与隔离能力实测探针（票 #66）');
  console.log(`# 时间：${new Date().toISOString()}`);
  console.log(`# Node ${process.version} / ${process.platform} ${process.arch}`);
  console.log(`# 脚本路径：${import.meta.filename}`);
  console.log(`# 临时目录：${tmpdir()}`);
  console.log(
    `# REVIEWED_LIMITS：${JSON.stringify({
      maxOldGenerationSizeMb: REVIEWED_LIMITS.workerMaxOldGenerationMb,
      maxYoungGenerationSizeMb: REVIEWED_LIMITS.workerMaxYoungGenerationMb,
      stackSizeMb: REVIEWED_LIMITS.workerStackMb,
      maxOutputBytes: REVIEWED_LIMITS.maxOutputBytes,
    })}`,
  );

  probeWasm();
  await probeMemory();
  await probeSubprocess();
  probeExecPath();

  const counts = findings.reduce<Record<Status, number>>(
    (accumulator, finding) => {
      accumulator[finding.status] += 1;
      return accumulator;
    },
    { PASS: 0, FAIL: 0, INFO: 0, SKIP: 0 },
  );
  console.log(`# 汇总：${JSON.stringify(counts)}`);
  if (counts.FAIL > 0) process.exitCode = 1;
};

const watchdog = setTimeout(() => {
  console.error(`[FAIL] probe.global-timeout 超过 ${GLOBAL_TIMEOUT_MS}ms，强制退出`);
  process.exit(2);
}, GLOBAL_TIMEOUT_MS);
watchdog.unref();

void main()
  .catch((error: unknown) => {
    record('probe.crashed', 'FAIL', messageOf(error));
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(watchdog);
  });
