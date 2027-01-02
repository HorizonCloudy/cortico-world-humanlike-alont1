/**
 * 常驻实例（#124 / #75 §3）：一个模块在本次启用期内保留同一个 Worker / 子进程。
 *
 * - 壳启动 / 保存隔离级别时建立；每次调用把 context 经受控消息送进同一实例，
 *   模块级内存跨调用保留；停用、换包、崩溃、超时或取消时销毁，重启重新建立。
 * - 引导代码复用 isolation.ts 的 REVIEWED_SANDBOX_PRELUDE：context 仍是深冻结 JSON 副本，
 *   端口调用（network / model / timers）经消息回给宿主逐项复核。
 * - 与一次性运行相同的输出字节上限、超时与取消语义；超时 / 取消 / 超限 / 崩溃即销毁实例。
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  WORKER_ISOLATION_NOTICE,
  isolationNotice,
  type FileManifestEntry,
} from 'humanlike-playbook-schema';
import {
  CANCELLED_REASON,
  REVIEWED_LIMITS,
  REVIEWED_SANDBOX_PRELUDE,
  answerPortCall,
  effectiveTimeoutMs,
  reviewedFilesProblem,
  sanitizedEnv,
  type ReviewedDataSpec,
  type ReviewedPorts,
  type RunReviewedResult,
} from './isolation.ts';
import type { ResolvedEntry } from './entry.ts';

export type ResidentSandboxLevel = 'worker' | 'subprocess';

export interface ResidentInvokeOptions {
  readonly context: Readonly<Record<string, unknown>>;
  readonly dataPort?: ReviewedDataSpec;
  readonly ports?: ReviewedPorts;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** 排队轮到真正开始前再核一次资格；返回原因即不启动（notStarted）。 */
  readonly beforeStart?: () => string | undefined;
}

export interface ResidentSandboxHandle {
  readonly level: ResidentSandboxLevel;
  /** 实例仍存活（未崩溃、未销毁）。 */
  readonly alive: boolean;
  invoke(options: ResidentInvokeOptions): Promise<RunReviewedResult>;
  destroy(): void;
}

export interface ResidentStartOptions {
  readonly level: ResidentSandboxLevel;
  readonly entry: ResolvedEntry;
  readonly packDir: string;
  readonly files: readonly FileManifestEntry[];
}

export type ResidentStartResult =
  | { readonly ok: true; readonly sandbox: ResidentSandboxHandle }
  | { readonly ok: false; readonly reason: string; readonly notice: string };

const outputBytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** 与一次性的 worker 引导同源，但模块常驻：按 residentInvoke 消息反复调用 run(context)。 */
const RESIDENT_WORKER_BOOTSTRAP = [
  "import { parentPort, workerData } from 'node:worker_threads';",
  REVIEWED_SANDBOX_PRELUDE,
  'let __portSeq = 0;',
  'const __portPending = new Map();',
  'const __callPort = (port, method, args) => new Promise((resolve, reject) => {',
  '  __portSeq += 1;',
  '  const id = __portSeq;',
  '  __portPending.set(id, { resolve, reject });',
  '  parentPort.postMessage({ portCall: id, port, method, args });',
  '});',
  'parentPort.on("message", (message) => {',
  '  if (!message || typeof message !== "object") return;',
  '  if (message.portReply !== undefined) {',
  '    const waiting = __portPending.get(message.portReply);',
  '    if (!waiting) return;',
  '    __portPending.delete(message.portReply);',
  '    if (message.ok === true) waiting.resolve(message.value);',
  '    else waiting.reject(new Error(String(message.error || "端口调用失败")));',
  '    return;',
  '  }',
  '  if (message.residentInvoke !== undefined) {',
  '    const id = message.residentInvoke;',
  '    Promise.resolve().then(async () => {',
  '      try {',
  '        const sb = __makeSandbox(message.context || { panel: {} }, message.dataPort, message.portSpec, __callPort);',
  '        const mod = await import(workerData.entry);',
  '        const output = typeof mod.run === "function" ? await mod.run(sb.context) : undefined;',
  '        parentPort.postMessage({ residentResult: id, ...__result(sb, output) });',
  '      } catch (error) {',
  '        parentPort.postMessage({ residentResult: id, ok: false, error: String((error && error.stack) || error) });',
  '      }',
  '    });',
  '  }',
  '});',
].join('\n');

/** 子进程常驻引导：按行 JSON 协议反复调用 run(context)，模块只加载一次。 */
const RESIDENT_SUBPROCESS_BOOTSTRAP = [
  REVIEWED_SANDBOX_PRELUDE,
  'const __writeProtocol = process.stdout.write.bind(process.stdout);',
  'const __origStderrWrite = process.stderr.write.bind(process.stderr);',
  'let __outBytes = 0;',
  'const __MAX_OUT = ' + String(REVIEWED_LIMITS.maxOutputBytes) + ';',
  'const __bumpOut = (chunk) => {',
  '  try {',
  '    const size = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : (chunk && chunk.byteLength) || 0;',
  '    __outBytes += size;',
  '  } catch {}',
  '  if (__outBytes > __MAX_OUT) {',
  '    try { __writeProtocol(JSON.stringify({ residentOutputOverflow: __outBytes }) + "\\n"); } catch {}',
  '    process.exit(1);',
  '  }',
  '};',
  'const __outWrite = (chunk, ...rest) => { __bumpOut(chunk); return __origStderrWrite(chunk, ...rest); };',
  'process.stdout.write = __outWrite;',
  'process.stderr.write = __outWrite;',
  'const __emit = (value) => { __writeProtocol(JSON.stringify(value) + "\\n"); };',
  'let __portSeq = 0;',
  'const __portPending = new Map();',
  'const __callPort = (port, method, args) => new Promise((resolve, reject) => {',
  '  __portSeq += 1;',
  '  const id = __portSeq;',
  '  __portPending.set(id, { resolve, reject });',
  '  __emit({ portCall: id, port, method, args });',
  '});',
  'let __entry = "";',
  'let __buffer = "";',
  'let __queue = Promise.resolve();',
  'const __handleReply = (message) => {',
  '  if (!message || typeof message !== "object" || message.portReply === undefined) return;',
  '  const waiting = __portPending.get(message.portReply);',
  '  if (!waiting) return;',
  '  __portPending.delete(message.portReply);',
  '  if (message.ok === true) waiting.resolve(message.value);',
  '  else waiting.reject(new Error(String(message.error || "端口调用失败")));',
  '};',
  'const __runInvoke = async (message) => {',
  '  const id = message.residentInvoke;',
  '  __outBytes = 0;',
  '  if (typeof message.entry === "string" && message.entry !== "") __entry = message.entry;',
  '  try {',
  '    const sb = __makeSandbox(message.context || { panel: {} }, message.dataPort, message.portSpec, __callPort);',
  '    const entryUrl = __entry.startsWith("file:") ? __entry : pathToFileURL(__entry).href;',
  '    const mod = await import(entryUrl);',
  '    const output = typeof mod.run === "function" ? await mod.run(sb.context) : undefined;',
  '    __emit({ residentResult: id, ...__result(sb, output) });',
  '  } catch (error) {',
  '    __emit({ residentResult: id, ok: false, error: String((error && error.stack) || error) });',
  '  }',
  '};',
  'const __consumeLines = () => {',
  '  let index = __buffer.indexOf("\\n");',
  '  while (index >= 0) {',
  '    const line = __buffer.slice(0, index);',
  '    __buffer = __buffer.slice(index + 1);',
  '    if (line.trim() !== "") {',
  '      let message = null;',
  '      try { message = JSON.parse(line); } catch { message = null; }',
  '      if (message && typeof message === "object") {',
  '        if (message.residentInvoke !== undefined) {',
  '          __queue = __queue.then(() => __runInvoke(message));',
  '        } else __handleReply(message);',
  '      }',
  '    }',
  '    index = __buffer.indexOf("\\n");',
  '  }',
  '};',
  'import { pathToFileURL } from "node:url";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { __buffer += chunk; __consumeLines(); });',
].join('\n');

class WorkerResidentSandbox implements ResidentSandboxHandle {
  readonly level = 'worker' as const;
  private worker: Worker;
  private aliveFlag = true;
  private destroyed = false;
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private active:
    | {
        id: number;
        ports: ReviewedPorts | undefined;
        abort: AbortController;
        timeout: ReturnType<typeof setTimeout>;
        detachAbort: () => void;
        finish: (result: RunReviewedResult) => void;
        received: number;
      }
    | undefined;
  constructor(entryUrl: string) {
    this.worker = new Worker(
      new URL(`data:text/javascript,${encodeURIComponent(RESIDENT_WORKER_BOOTSTRAP)}`),
      {
        workerData: { entry: entryUrl },
        env: sanitizedEnv(),
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: REVIEWED_LIMITS.workerMaxOldGenerationMb,
          maxYoungGenerationSizeMb: REVIEWED_LIMITS.workerMaxYoungGenerationMb,
          stackSizeMb: REVIEWED_LIMITS.workerStackMb,
        },
      },
    );
    this.worker.on('message', (message: unknown) => this.onMessage(message));
    this.worker.on('error', (error: unknown) => {
      this.failAlive(`worker 错误：${error instanceof Error ? error.message : String(error)}`);
    });
    this.worker.on('exit', (code: number) => {
      if (this.destroyed) return;
      this.failAlive(`worker 意外退出（退出码 ${code}）`);
    });
  }

  get alive(): boolean {
    return this.aliveFlag;
  }

  private failAlive(reason: string): void {
    this.aliveFlag = false;
    const active = this.active;
    if (active !== undefined) {
      active.finish({ ran: false, reason, notice: WORKER_ISOLATION_NOTICE });
    }
  }

  private onMessage(message: unknown): void {
    const active = this.active;
    if (active === undefined) return;
    let serialized: string;
    try {
      serialized = JSON.stringify(message) ?? '';
    } catch {
      serialized = '';
    }
    active.received += outputBytes(serialized);
    if (active.received > REVIEWED_LIMITS.maxOutputBytes) {
      const reason = `worker 输出超过上限（${active.received} 字节 > ${REVIEWED_LIMITS.maxOutputBytes}），实例已销毁`;
      this.destroy(reason);
      active.finish({ ran: false, reason, notice: WORKER_ISOLATION_NOTICE });
      return;
    }
    const record =
      typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : {};
    if (record['portCall'] !== undefined) {
      answerPortCall(active.ports, record, active.abort.signal, (reply) => {
        if (!this.aliveFlag || this.active !== active) return;
        try {
          this.worker.postMessage(reply);
        } catch {
          // worker 已终止：丢弃回复
        }
      });
      return;
    }
    if (record['residentResult'] !== active.id) return;
    if (record['ok'] === true) {
      active.finish({
        ran: true,
        output: record['output'],
        ...(record['dataOps'] === undefined ? {} : { dataOps: record['dataOps'] }),
        notice: WORKER_ISOLATION_NOTICE,
      });
    } else {
      active.finish({
        ran: false,
        reason: `包代码抛错：${String(record['error'] ?? '未知错误')}`,
        notice: WORKER_ISOLATION_NOTICE,
      });
    }
  }

  invoke(options: ResidentInvokeOptions): Promise<RunReviewedResult> {
    const timeoutMs = effectiveTimeoutMs(options.timeoutMs);
    // 截止时间从收到调用时算起：排队等待也计入时限，避免 hostRemainingMs 已耗尽还在等。
    const deadline = Date.now() + timeoutMs;
    const run = this.queue.then(() => this.dispatch(options, timeoutMs, deadline));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private dispatch(
    options: ResidentInvokeOptions,
    timeoutMs: number,
    deadline: number,
  ): Promise<RunReviewedResult> {
    if (!this.aliveFlag) {
      return Promise.resolve({
        ran: false,
        reason: '常驻实例已销毁（崩溃 / 超时 / 取消）：等待下一次启动或保存隔离级别时重新建立',
        notice: WORKER_ISOLATION_NOTICE,
        notStarted: true,
      });
    }
    if (options.signal?.aborted === true) {
      return Promise.resolve({
        ran: false,
        reason: '调用已取消（宿主中止）：未启动包代码',
        notice: WORKER_ISOLATION_NOTICE,
        cancelledBeforeStart: true,
      });
    }
    if (deadline - Date.now() <= 0) {
      return Promise.resolve({
        ran: false,
        reason: `排队等待超过运行时限（${timeoutMs}ms）：未启动本次调用`,
        notice: WORKER_ISOLATION_NOTICE,
        notStarted: true,
      });
    }
    const blocked = options.beforeStart?.();
    if (blocked !== undefined) {
      return Promise.resolve({
        ran: false,
        reason: blocked,
        notice: WORKER_ISOLATION_NOTICE,
        notStarted: true,
      });
    }
    return new Promise<RunReviewedResult>((resolveResult) => {
      this.nextId += 1;
      const id = this.nextId;
      const abort = new AbortController();
      let settled = false;
      const finish = (result: RunReviewedResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        detachAbort();
        if (!abort.signal.aborted) abort.abort();
        if (this.active?.id === id) this.active = undefined;
        resolveResult(result);
      };
      const timeout = setTimeout(() => {
        const reason = `worker 超时（${timeoutMs}ms），常驻实例已销毁`;
        this.destroy(reason);
        finish({ ran: false, reason, notice: WORKER_ISOLATION_NOTICE });
      }, Math.max(1, deadline - Date.now()));
      timeout.unref?.();
      const onAbort = (): void => {
        this.destroy(CANCELLED_REASON);
        finish({ ran: false, reason: CANCELLED_REASON, notice: WORKER_ISOLATION_NOTICE });
      };
      const detachAbort =
        options.signal === undefined
          ? () => {}
          : (() => {
              if (options.signal?.aborted === true) {
                queueMicrotask(onAbort);
                return () => {};
              }
              options.signal?.addEventListener('abort', onAbort, { once: true });
              return () => options.signal?.removeEventListener('abort', onAbort);
            })();
      this.active = {
        id,
        ports: options.ports,
        abort,
        timeout,
        detachAbort,
        finish,
        received: 0,
      };
      try {
        this.worker.postMessage({
          residentInvoke: id,
          context: options.context,
          ...(options.dataPort === undefined ? {} : { dataPort: options.dataPort }),
          ...(options.ports === undefined
            ? {}
            : {
                portSpec: {
                  network: options.ports.network === true,
                  model: options.ports.model === true,
                  timers: options.ports.timers === true,
                },
              }),
        });
      } catch (error) {
        this.destroy();
        finish({
          ran: false,
          reason: `常驻 worker 发送调用失败：${error instanceof Error ? error.message : String(error)}`,
          notice: WORKER_ISOLATION_NOTICE,
        });
      }
    });
  }

  destroy(reason?: string): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.aliveFlag = false;
    const active = this.active;
    if (active !== undefined) {
      active.finish({
        ran: false,
        reason: reason ?? '常驻实例已销毁（停用 / 换包 / 中止）',
        notice: WORKER_ISOLATION_NOTICE,
      });
    }
    void this.worker.terminate().catch(() => {});
  }
}

class SubprocessResidentSandbox implements ResidentSandboxHandle {
  readonly level = 'subprocess' as const;
  private child: ReturnType<typeof spawn>;
  private aliveFlag = true;
  private destroyed = false;
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private stdoutBuffer = '';
  private stdoutDecoder = new StringDecoder('utf8');
  private firstEntrySent = false;
  private active:
    | {
        id: number;
        ports: ReviewedPorts | undefined;
        abort: AbortController;
        timeout: ReturnType<typeof setTimeout>;
        finish: (result: RunReviewedResult) => void;
        received: number;
        stderr: string;
        stderrDecoder: StringDecoder;
      }
    | undefined;
  constructor(
    private readonly entryPath: string,
    private readonly packDir: string,
  ) {
    this.child = spawn(
      process.execPath,
      ['--permission', `--allow-fs-read=${packDir}`, '--no-warnings', '-e', RESIDENT_SUBPROCESS_BOOTSTRAP],
      { env: sanitizedEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    this.child.stdin?.on('error', () => {});
    this.child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    this.child.once('error', (error: unknown) => {
      this.failAlive(`子进程错误：${error instanceof Error ? error.message : String(error)}`);
    });
    this.child.once('close', (code: number | null) => {
      if (this.destroyed) return;
      const active = this.active;
      if (active !== undefined) {
        const tail = active.stderr.trim();
        active.finish({
          ran: false,
          reason: `子进程退出码 ${String(code)}：${tail === '' ? '没有输出' : tail}`,
          notice: isolationNotice('subprocess'),
        });
      }
      this.failAlive(`子进程意外退出（退出码 ${String(code)}）`);
    });
  }

  get alive(): boolean {
    return this.aliveFlag;
  }

  private failAlive(reason: string): void {
    this.aliveFlag = false;
    const active = this.active;
    if (active !== undefined) {
      active.finish({ ran: false, reason, notice: isolationNotice('subprocess') });
    }
  }

  private onStdout(chunk: Buffer): void {
    const active = this.active;
    if (active === undefined) return;
    active.received += chunk.length;
    if (active.received > REVIEWED_LIMITS.maxOutputBytes) {
      const reason = `子进程输出超过上限（> ${REVIEWED_LIMITS.maxOutputBytes} 字节），实例已销毁`;
      this.destroy(reason);
      active.finish({ ran: false, reason, notice: isolationNotice('subprocess') });
      return;
    }
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    let index = this.stdoutBuffer.indexOf('\n');
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line !== '') this.handleLine(line);
      if (this.active === undefined) return;
      index = this.stdoutBuffer.indexOf('\n');
    }
  }

  private onStderr(chunk: Buffer): void {
    const active = this.active;
    if (active === undefined) return;
    active.received += chunk.length;
    if (active.received > REVIEWED_LIMITS.maxOutputBytes) {
      const reason = `子进程输出超过上限（> ${REVIEWED_LIMITS.maxOutputBytes} 字节），实例已销毁`;
      this.destroy(reason);
      active.finish({ ran: false, reason, notice: isolationNotice('subprocess') });
      return;
    }
    active.stderr += active.stderrDecoder.write(chunk);
  }

  private handleLine(line: string): void {
    const active = this.active;
    if (active === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const reason = `子进程输出不是 JSON：${line.slice(0, 200)}`;
      this.destroy(reason);
      active.finish({ ran: false, reason, notice: isolationNotice('subprocess') });
      return;
    }
    const record =
      typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    if (record['portCall'] !== undefined) {
      answerPortCall(active.ports, record, active.abort.signal, (reply) => {
        if (this.destroyed || this.active !== active) return;
        try {
          this.child.stdin?.write(`${JSON.stringify(reply)}\n`);
        } catch {
          // 管道已断：丢弃回复
        }
      });
      return;
    }
    if (record['residentOutputOverflow'] !== undefined) {
      const reason = `子进程输出超过上限（> ${REVIEWED_LIMITS.maxOutputBytes} 字节），实例已销毁`;
      this.destroy(reason);
      active.finish({ ran: false, reason, notice: isolationNotice('subprocess') });
      return;
    }
    if (record['residentResult'] !== active.id) return;
    const tail = (active.stderr + active.stderrDecoder.end()).trim();
    if (record['ok'] === true) {
      active.finish({
        ran: true,
        output: record['output'],
        ...(record['dataOps'] === undefined ? {} : { dataOps: record['dataOps'] }),
        notice: isolationNotice('subprocess'),
      });
    } else {
      const error = String(record['error'] ?? '未知错误');
      active.finish({
        ran: false,
        reason: `包代码抛错：${error}${tail === '' ? '' : `\n${tail}`}`,
        notice: isolationNotice('subprocess'),
      });
    }
  }

  invoke(options: ResidentInvokeOptions): Promise<RunReviewedResult> {
    const timeoutMs = effectiveTimeoutMs(options.timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const run = this.queue.then(() => this.dispatch(options, timeoutMs, deadline));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private dispatch(
    options: ResidentInvokeOptions,
    timeoutMs: number,
    deadline: number,
  ): Promise<RunReviewedResult> {
    if (!this.aliveFlag) {
      return Promise.resolve({
        ran: false,
        reason: '常驻实例已销毁（崩溃 / 超时 / 取消）：等待下一次启动或保存隔离级别时重新建立',
        notice: isolationNotice('subprocess'),
        notStarted: true,
      });
    }
    if (options.signal?.aborted === true) {
      return Promise.resolve({
        ran: false,
        reason: '调用已取消（宿主中止）：未启动包代码',
        notice: isolationNotice('subprocess'),
        cancelledBeforeStart: true,
      });
    }
    if (deadline - Date.now() <= 0) {
      return Promise.resolve({
        ran: false,
        reason: `排队等待超过运行时限（${timeoutMs}ms）：未启动本次调用`,
        notice: isolationNotice('subprocess'),
        notStarted: true,
      });
    }
    const blocked = options.beforeStart?.();
    if (blocked !== undefined) {
      return Promise.resolve({
        ran: false,
        reason: blocked,
        notice: isolationNotice('subprocess'),
        notStarted: true,
      });
    }
    this.stdoutBuffer = '';
    this.stdoutDecoder = new StringDecoder('utf8');
    return new Promise<RunReviewedResult>((resolveResult) => {
      this.nextId += 1;
      const id = this.nextId;
      const abort = new AbortController();
      let settled = false;
      const finish = (result: RunReviewedResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        detachAbort();
        if (!abort.signal.aborted) abort.abort();
        if (this.active?.id === id) this.active = undefined;
        this.stdoutBuffer = '';
        resolveResult(result);
      };
      const timeout = setTimeout(() => {
        const reason = `子进程超时（${timeoutMs}ms），常驻实例已销毁`;
        this.destroy(reason);
        finish({ ran: false, reason, notice: isolationNotice('subprocess') });
      }, Math.max(1, deadline - Date.now()));
      timeout.unref?.();
      const onAbort = (): void => {
        this.destroy(CANCELLED_REASON);
        finish({ ran: false, reason: CANCELLED_REASON, notice: isolationNotice('subprocess') });
      };
      const detachAbort =
        options.signal === undefined
          ? () => {}
          : (() => {
              if (options.signal?.aborted === true) {
                queueMicrotask(onAbort);
                return () => {};
              }
              options.signal?.addEventListener('abort', onAbort, { once: true });
              return () => options.signal?.removeEventListener('abort', onAbort);
            })();
      this.active = {
        id,
        ports: options.ports,
        abort,
        timeout,
        finish,
        received: 0,
        stderr: '',
        stderrDecoder: new StringDecoder('utf8'),
      };
      try {
        const entryPart = this.firstEntrySent ? {} : { entry: this.entryPath };
        this.firstEntrySent = true;
        this.child.stdin?.write(
          `${JSON.stringify({
            residentInvoke: id,
            ...entryPart,
            context: options.context,
            ...(options.dataPort === undefined ? {} : { dataPort: options.dataPort }),
            ...(options.ports === undefined
              ? {}
              : {
                  portSpec: {
                    network: options.ports.network === true,
                    model: options.ports.model === true,
                    timers: options.ports.timers === true,
                  },
                }),
          })}\n`,
        );
      } catch (error) {
        const reason = `常驻子进程发送调用失败：${error instanceof Error ? error.message : String(error)}`;
        this.destroy(reason);
        finish({ ran: false, reason, notice: isolationNotice('subprocess') });
      }
    });
  }

  destroy(reason?: string): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.aliveFlag = false;
    const active = this.active;
    if (active !== undefined) {
      active.finish({
        ran: false,
        reason: reason ?? '常驻实例已销毁（停用 / 换包 / 中止）',
        notice: isolationNotice('subprocess'),
      });
    }
    try {
      this.child.stdin?.end();
    } catch {
      // stdin 已关闭
    }
    try {
      this.child.kill();
    } catch {
      // 进程已退出
    }
  }
}

/** 建立常驻实例：启动前复核整张模块图；block 档不启动。 */
export function startResidentSandbox(options: ResidentStartOptions): ResidentStartResult {
  const problem = reviewedFilesProblem({
    level: options.level,
    entry: options.entry,
    packDir: options.packDir,
    files: options.files,
    context: {},
  });
  if (problem !== undefined) {
    return { ok: false, reason: problem, notice: isolationNotice(options.level) };
  }
  try {
    if (options.level === 'worker') {
      return {
        ok: true,
        sandbox: new WorkerResidentSandbox(pathToFileURL(options.entry.path).href),
      };
    }
    return {
      ok: true,
      sandbox: new SubprocessResidentSandbox(options.entry.path, options.packDir),
    };
  } catch (error) {
    return {
      ok: false,
      reason: `常驻实例启动失败：${error instanceof Error ? error.message : String(error)}`,
      notice: isolationNotice(options.level),
    };
  }
}
