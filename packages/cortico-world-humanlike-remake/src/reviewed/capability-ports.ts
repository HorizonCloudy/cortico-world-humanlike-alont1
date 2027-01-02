/**
 * 模型与联网端口（#124 / #75 裁决 §2）：壳替包代码执行联网与模型调用。
 *
 * - 联网只走现有 guardedText：只 https、主机允许清单（模块声明）、阻止名单、拒私网与回环、
 *   DNS 解析前后比对、单次 10 秒超时、响应 64 KiB 上限、禁重定向、不重试；
 * - 模型只走宿主配置的模型端口（host.cognition），不用作者地址或密钥；
 *   每次运行有调用次数与字数上限，超限拒绝且不重试；
 * - 每次调用计数（调用次数、请求/返回字数），供回执摘要与本地用量台账；
 * - 参数在壳侧逐项复核：沙箱侧的检查只是提早报错，不是信任边界。
 */
import {
  CAPABILITY_LIMITS,
  RESIDENT_TIMER_ID_PATTERN,
  RESIDENT_TIMER_LIMITS,
  isHostBlocked,
  type NetworkHostDeclaration,
} from 'humanlike-playbook-schema';
import type { FetchPort } from '../registry.ts';
import { guardedText, type ResolveHost } from '../net/guarded.ts';
import type { ReviewedPortCall } from './isolation.ts';

/** 一次运行累计的能力用量（成功或失败的尝试都计数，超限被拒的调用不计）。 */
export interface CapabilityUsage {
  readonly networkCalls: number;
  readonly modelCalls: number;
  readonly modelRequestChars: number;
  readonly modelResponseChars: number;
}

/** 用量增量：每次实际发起调用后通知一次（给本地用量台账）。 */
export interface CapabilityUsageDelta {
  readonly networkCalls?: number;
  readonly modelCalls?: number;
  readonly modelRequestChars?: number;
  readonly modelResponseChars?: number;
}

/** 宿主模型端口的最小形状：来自 WorldHost.cognition（Persona 提供；不可用时 undefined）。 */
export interface CapabilityModelPort {
  request(req: { readonly brief: string }): Promise<{ readonly text: string } | { readonly error: string }>;
}

/** 常驻计时器端口（#124 / #75 §3）：参数由壳复核后交给宿主实现去持久化。 */
export interface CapabilityTimersPort {
  set(id: string, everyMs: number): Promise<unknown>;
  cancel(id: string): Promise<unknown>;
  list(): Promise<unknown>;
  /** 端口被调用（按常驻能力使用）时通知宿主。 */
  onUse?: () => void;
}

export interface CapabilityPortOptions {
  /** 模块声明的联网主机；未声明联网时 undefined（端口不挂载）。 */
  readonly network?: {
    readonly hosts: readonly NetworkHostDeclaration[];
    readonly fetch: FetchPort;
    readonly resolve?: ResolveHost;
    readonly blocklist: readonly string[];
  };
  /** 模块声明的模型代理；未声明时 undefined（端口不挂载）。 */
  readonly model?: {
    readonly cognition: () => CapabilityModelPort | undefined;
  };
  /** 常驻计时器端口；未声明常驻模式时 undefined（端口不挂载）。 */
  readonly timers?: CapabilityTimersPort;
  /** 每次实际调用后通知用量增量。 */
  readonly onUsage?: (delta: CapabilityUsageDelta) => void;
  /**
   * 每次派发前复核当前是否仍获准（#124）：用户在一次运行中途撤销允许后，
   * 后续调用不得再发出；返回 false 即拒绝（不计数、不发请求）。
   */
  readonly consent?: (port: 'network' | 'model') => boolean;
  /** 单次联网请求超时（毫秒）；缺省 CAPABILITY_LIMITS.networkTimeoutMs（10 秒）。 */
  readonly networkTimeoutMs?: number;
}

export interface CapabilityPortRuntime {
  /** 传给 runReviewed 的端口规格：只挂载模块声明/获准的那一侧。 */
  readonly spec: { readonly network: boolean; readonly model: boolean; readonly timers: boolean };
  readonly call: ReviewedPortCall;
  /** 本次运行至今的用量快照。 */
  usage(): CapabilityUsage;
}

const MAX_URL_CHARS = 2048;
const MAX_HEADERS = 16;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const MAX_BUFFER_CHARS = 1024;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'te',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface NetworkRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** 复核 network.fetch 的参数：只收 url 字符串与 method / headers / body 三个选项。 */
function parseNetworkArgs(args: unknown): NetworkRequest {
  if (!isPlainRecord(args)) throw new Error('network.fetch 参数不合法');
  const url = args['url'];
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_CHARS) {
    throw new Error(`network.fetch 的 url 必须是 1–${MAX_URL_CHARS} 字符的字符串`);
  }
  const options = args['options'] ?? {};
  if (!isPlainRecord(options)) throw new Error('network.fetch 的 options 必须是对象');
  const extra = Object.keys(options).filter((key) => !['method', 'headers', 'body'].includes(key));
  if (extra.length > 0) {
    throw new Error(`network.fetch 不支持的选项：${extra.join('、')}（只有 method / headers / body）`);
  }
  const rawMethod = options['method'] ?? 'GET';
  if (typeof rawMethod !== 'string') throw new Error('network.fetch 的 method 必须是字符串');
  const method = rawMethod.toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new Error(`network.fetch 只支持 GET / POST，收到：${rawMethod}`);
  }
  const headers: Record<string, string> = {};
  const rawHeaders = options['headers'];
  if (rawHeaders !== undefined) {
    if (!isPlainRecord(rawHeaders)) throw new Error('network.fetch 的 headers 必须是键值对象');
    const entries = Object.entries(rawHeaders);
    if (entries.length > MAX_HEADERS) {
      throw new Error(`network.fetch 的 headers 最多 ${MAX_HEADERS} 项`);
    }
    for (const [name, value] of entries) {
      if (!HEADER_NAME.test(name)) throw new Error(`network.fetch 的 header 名不合法：${name}`);
      if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
        throw new Error(`network.fetch 不允许设置 header：${name}`);
      }
      if (typeof value !== 'string' || value.length > MAX_BUFFER_CHARS || /[\r\n]/.test(value)) {
        throw new Error(`network.fetch 的 header ${name} 值不合法（字符串、无换行、不超过 ${MAX_BUFFER_CHARS} 字符）`);
      }
      headers[name] = value;
    }
  }
  const rawBody = options['body'];
  let body: string | undefined;
  if (rawBody !== undefined) {
    if (method !== 'POST') throw new Error('network.fetch 只有 POST 可以带 body');
    if (typeof rawBody !== 'string') throw new Error('network.fetch 的 body 必须是字符串');
    if (Buffer.byteLength(rawBody, 'utf8') > CAPABILITY_LIMITS.networkMaxRequestBytes) {
      throw new Error(`network.fetch 的 body 超过上限 ${CAPABILITY_LIMITS.networkMaxRequestBytes} 字节`);
    }
    body = rawBody;
  }
  return { url, method, headers, ...(body === undefined ? {} : { body }) };
}

/** 与中止信号赛跑：端口不认 signal 时调用也不会挂住。 */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(message));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** 创建一次运行的能力端口运行时：计数装在闭包里，每次运行各自一份。 */
export function createCapabilityPortRuntime(options: CapabilityPortOptions): CapabilityPortRuntime {
  const counts = { networkCalls: 0, modelCalls: 0, modelRequestChars: 0, modelResponseChars: 0 };
  const notify = (delta: CapabilityUsageDelta): void => {
    if (options.onUsage !== undefined) {
      try {
        options.onUsage(delta);
      } catch {
        // 用量台账写失败不改变工具结果（审计写入失败也不影响调用）。
      }
    }
  };

  const handleNetwork = async (args: unknown, signal: AbortSignal): Promise<unknown> => {
    const network = options.network;
    if (network === undefined) throw new Error('模块未声明联网能力：network 端口未挂载');
    const request = parseNetworkArgs(args);
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      throw new Error('联网被拒：地址格式不正确。');
    }
    // 阻止名单先于任何请求判定：命中即拒，不解析 DNS、不发请求。
    if (isHostBlocked(parsed.hostname, network.blocklist)) {
      throw new Error(`联网被拒：主机命中阻止名单：${parsed.hostname}。`);
    }
    counts.networkCalls += 1;
    notify({ networkCalls: 1 });
    try {
      const reply = await guardedText({
        fetch: network.fetch,
        url: request.url,
        failures: {
          address: (message) => new Error(`联网被拒：${message}`),
          tooLarge: (message) => new Error(`联网被拒：${message}`),
          aborted: () => new Error('联网已取消（宿主中止）'),
          timeout: (milliseconds) => new Error(`联网超时（${milliseconds}ms）`),
        },
        allowHosts: network.hosts.map((item) => item.host),
        ...(network.resolve === undefined ? {} : { resolve: network.resolve }),
        method: request.method,
        ...(Object.keys(request.headers).length === 0 ? {} : { headers: request.headers }),
        ...(request.body === undefined ? {} : { body: request.body }),
        signal,
        timeoutMs: options.networkTimeoutMs ?? CAPABILITY_LIMITS.networkTimeoutMs,
        maxBytes: CAPABILITY_LIMITS.networkMaxResponseBytes,
        redirect: 'error',
      });
      if (reply.status >= 300 && reply.status < 400) {
        throw new Error(`联网被拒：不允许重定向（${reply.status}）`);
      }
      return { status: reply.status, ok: reply.ok, text: reply.text };
    } finally {
      // 失败也在 attempts 里已计数；这里不再重复计数。
    }
  };

  const handleModel = async (args: unknown, signal: AbortSignal): Promise<string> => {
    const model = options.model;
    if (model === undefined) throw new Error('模块未声明模型代理：model 端口未挂载');
    if (!isPlainRecord(args)) throw new Error('model.complete 参数不合法');
    const prompt = args['prompt'];
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw new Error('model.complete 的 prompt 必须是非空字符串');
    }
    if (prompt.length > CAPABILITY_LIMITS.modelMaxRequestCharsPerRun) {
      throw new Error(
        `模型请求字数超过上限（单次 ${CAPABILITY_LIMITS.modelMaxRequestCharsPerRun} 字/次运行）`,
      );
    }
    const cognition = model.cognition();
    if (cognition === undefined) {
      throw new Error('宿主未提供模型端口（host.cognition 不可用）：未调用模型');
    }
    if (counts.modelCalls + 1 > CAPABILITY_LIMITS.modelMaxCallsPerRun) {
      throw new Error(`模型调用次数超过上限（每次运行最多 ${CAPABILITY_LIMITS.modelMaxCallsPerRun} 次）`);
    }
    if (counts.modelRequestChars + prompt.length > CAPABILITY_LIMITS.modelMaxRequestCharsPerRun) {
      throw new Error(
        `模型请求字数超过上限（每次运行最多 ${CAPABILITY_LIMITS.modelMaxRequestCharsPerRun} 字）`,
      );
    }
    counts.modelCalls += 1;
    counts.modelRequestChars += prompt.length;
    notify({ modelCalls: 1, modelRequestChars: prompt.length });
    // 取消 / 超时只让沙箱不再等待结果；CognitionHost.request 目前不收取消信号，
    // 已派发的宿主模型调用可能继续跑完（撤销允许只拦新调用，不回收这一笔）。
    const result = await withAbort(
      cognition.request({ brief: prompt }),
      signal,
      '模型调用已取消（宿主中止）',
    );
    if ('error' in result) throw new Error(`模型端口失败：${result.error}`);
    const text = typeof result.text === 'string' ? result.text : '';
    const overBudget =
      counts.modelResponseChars + text.length > CAPABILITY_LIMITS.modelMaxResponseCharsPerRun;
    counts.modelResponseChars += text.length;
    notify({ modelResponseChars: text.length });
    if (overBudget) {
      throw new Error(
        `模型返回字数超过上限（每次运行最多 ${CAPABILITY_LIMITS.modelMaxResponseCharsPerRun} 字）：本次返回已丢弃`,
      );
    }
    return text;
  };

  const parseTimerId = (value: unknown): string => {
    if (typeof value !== 'string' || !RESIDENT_TIMER_ID_PATTERN.test(value)) {
      throw new Error(
        `timers 的 id 必须是 1–${RESIDENT_TIMER_LIMITS.maxIdLength} 个字母数字下划线连字符，且以字母或数字开头`,
      );
    }
    return value;
  };

  const handleTimers = async (method: string, args: unknown): Promise<unknown> => {
    const timers = options.timers;
    if (timers === undefined) throw new Error('模块不是常驻模式：timers 端口未挂载');
    if (method !== 'set' && method !== 'cancel' && method !== 'list') {
      throw new Error(`timers 端口没有方法：${method}`);
    }
    if (!isPlainRecord(args)) throw new Error('timers 参数不合法');
    if (method === 'list') {
      timers.onUse?.();
      return await timers.list();
    }
    const id = parseTimerId(args['id']);
    if (method === 'cancel') {
      timers.onUse?.();
      return await timers.cancel(id);
    }
    const everyMs = args['everyMs'];
    if (
      typeof everyMs !== 'number' ||
      !Number.isInteger(everyMs) ||
      everyMs < RESIDENT_TIMER_LIMITS.minIntervalMs ||
      everyMs > RESIDENT_TIMER_LIMITS.maxIntervalMs
    ) {
      throw new Error(
        `timers.set 的 everyMs 必须是 ${RESIDENT_TIMER_LIMITS.minIntervalMs}–${RESIDENT_TIMER_LIMITS.maxIntervalMs} 的整数（毫秒）`,
      );
    }
    timers.onUse?.();
    return await timers.set(id, everyMs);
  };

  return {
    spec: {
      network: options.network !== undefined,
      model: options.model !== undefined,
      timers: options.timers !== undefined,
    },
    call: async (port, method, args, signal) => {
      if (port === 'timers') return handleTimers(method, args);
      const name = port === 'network' ? 'network' : 'model';
      if (port === 'network') {
        if (method !== 'fetch') throw new Error(`network 端口没有方法：${method}`);
      } else if (method !== 'complete') {
        throw new Error(`model 端口没有方法：${method}`);
      }
      if (options.consent !== undefined && !options.consent(name)) {
        throw new Error(
          `能力允许已被撤销：${name === 'network' ? '联网' : '模型代理'}能力不再获准，未发出请求`,
        );
      }
      return port === 'network' ? handleNetwork(args, signal) : handleModel(args, signal);
    },
    usage: () => ({ ...counts }),
  };
}
