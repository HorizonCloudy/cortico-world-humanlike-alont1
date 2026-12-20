/**
 * 包 UI 面板：把包内声明的 HTML/SVG/JS 交给浏览器端的沙箱帧，并把帧内动作
 * 请求转发到壳的白名单。
 *
 * 边界（#51 / ADR 0006）：
 * - 这里只读包文件的**文本**，绝不 import / eval 包内代码；.js UI 也只作为文本
 *   回传，由浏览器内联进 srcdoc 的带 nonce 脚本。
 * - 每个动作都带 pack id + 包版本 + module id，并在分派处用与挂载计划同一份
 *   停用判据（moduleDisabledReason）和当前挂载包复核：旧帧、旧包、停用模块
 *   一律拒绝。
 * - 授权确认、拒绝、授予、撤销永远不经过这条桥：这里有一份独立的硬拒名单，
 *   不依赖浏览器端的白名单。
 */
import { isToolBinding, type ModuleManifest } from 'humanlike-playbook-schema';
import type { LoadedPack } from './loader.ts';

/** 包 UI 面板 id；world.ts 的面板声明与浏览器端产物共用。 */
export const PACK_UI_PANEL = 'pack-ui';

/** 包 UI 可以请求的动作：只读，逐项复核。 */
export const PACK_UI_ACTIONS = ['module.info', 'panel.read'] as const;
export type PackUiAction = (typeof PACK_UI_ACTIONS)[number];

/**
 * 桥永不转发的动作（与共享 sandbox.ts 的 SANDBOX_FORBIDDEN_ACTIONS 同一口径；
 * 浏览器端产物不能 import 壳代码，两边由测试对照）。
 */
export const PACK_UI_FORBIDDEN_ACTIONS = [
  'confirm',
  'deny',
  'grant',
  'revoke',
  'authorize',
  'approve',
  'reject',
] as const;

/** 单个 UI 文件与脚本的读取上限：与 loader 的包内文件上限同量级。 */
export const MAX_PACK_UI_BYTES = 512 * 1024;

const ACTION_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

export interface PackUiEnvironment {
  /** 当前挂载的包；没有包时为 undefined。 */
  readonly pack: () => LoadedPack | undefined;
  /** 与挂载计划同一份停用判据；台账读不了时也必须返回原因（fail-closed）。 */
  readonly moduleBlocked: (module: ModuleManifest) => string | undefined;
  /** 模块 reads 声明过的面板键的只读端口。 */
  readonly panelValue: (module: ModuleManifest, key: string) => unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 只接受恰好一个对象参数，且键集合完全一致：多余字段一律拒绝。 */
function singleObject(args: unknown[], allowed: readonly string[], method: string): Record<string, unknown> {
  if (args.length !== 1 || !isRecord(args[0])) {
    throw new Error(`${method} 只接受一个对象参数`);
  }
  const input = args[0];
  const extra = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new Error(`${method} 不接受字段：${extra.join('、')}`);
  return input;
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${key} 必须是非空字符串`);
  }
  return value;
}

/** 动作名同时过形状与硬拒名单：授权类动作即使被请求也当场拒绝。 */
export function packUiActionProblem(action: unknown): string | undefined {
  if (typeof action !== 'string' || !ACTION_PATTERN.test(action)) {
    return '动作名不合法：只允许小写字母开头，含小写字母、数字、点、下划线、连字符';
  }
  if ((PACK_UI_FORBIDDEN_ACTIONS as readonly string[]).includes(action)) {
    return `动作 ${action} 属于授权入口，桥不转发；授权确认只能由壳自己绘制`;
  }
  return undefined;
}

/** 模块当前可请求的动作；panel.read 只在模块声明了 reads 时开放。 */
export function packUiActionsOf(module: ModuleManifest): Array<{ name: PackUiAction; title: string }> {
  const actions: Array<{ name: PackUiAction; title: string }> = [];
  for (const name of PACK_UI_ACTIONS) {
    if (name === 'panel.read' && (module.reads ?? []).length === 0) continue;
    actions.push({
      name,
      title: name === 'module.info' ? '查看模块信息' : '读取面板值',
    });
  }
  return actions;
}

interface PackUiIdentity {
  readonly pack: LoadedPack;
  readonly module: ModuleManifest;
}

/**
 * 动作/加载的共同前置：当前包 id+版本一致、模块仍在包里、模块没有被停用。
 * 任何一项不满足都抛错（面板显示原因，动作不执行）。
 */
function requireCurrent(env: PackUiEnvironment, input: Record<string, unknown>): PackUiIdentity {
  const packId = requireString(input, 'packId');
  const version = requireString(input, 'version');
  const moduleId = requireString(input, 'moduleId');
  const pack = env.pack();
  if (pack === undefined) throw new Error('当前没有挂载包，包界面不可用');
  if (pack.playbook.id !== packId || pack.playbook.version !== version) {
    throw new Error(
      `包已切换或升级：这个界面属于 ${packId}@${version}，当前挂载的是 ` +
        `${pack.playbook.id}@${pack.playbook.version}；旧界面作废，请刷新面板`,
    );
  }
  const module = pack.modules.find((item) => item.id === moduleId);
  if (module === undefined) {
    throw new Error(`模块 ${moduleId} 不在当前包 ${packId}@${version}；旧界面作废，请刷新面板`);
  }
  const blocked = env.moduleBlocked(module);
  if (blocked !== undefined) {
    throw new Error(`模块动作被拒绝：${blocked}。界面按钮不会再生效；重新启用后刷新面板`);
  }
  return { pack, module };
}

/** 文件正文的读取上限：包内单个文件已被 loader 限制，这里再守一次。 */
function textOf(pack: LoadedPack, path: string): string {
  const text = pack.files.get(path);
  if (text === undefined) throw new Error(`包内文件不存在：${path}`);
  if (new TextEncoder().encode(text).length > MAX_PACK_UI_BYTES) {
    throw new Error(`包 UI 文件超过 ${MAX_PACK_UI_BYTES} 字节上限：${path}`);
  }
  return text;
}

const extensionOf = (path: string): string => {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const dot = path.lastIndexOf('.');
  return dot > slash ? path.slice(dot).toLowerCase() : '';
};

/**
 * 面板 RPC 分派。方法只有 list / load / action：
 * - list 只给元信息（不含文件正文）；
 * - load 按当前包身份回传 UI 文档与脚本正文；
 * - action 过白名单后执行只读动作。
 */
export function invokePackUi(env: PackUiEnvironment, method: string, args: unknown[]): unknown {
  if (method === 'list') return packUiList(env);
  if (method === 'load') return packUiLoad(env, args);
  if (method === 'action') return packUiAction(env, args);
  throw new Error(`未知的包 UI 方法：${method}`);
}

/** 当前包与每个带 UI 的模块的元信息；停用的模块也列出，并带原因。 */
export function packUiList(env: PackUiEnvironment): unknown {
  const pack = env.pack();
  if (pack === undefined) return { pack: null, entries: [] };
  const entries = pack.modules
    .filter((module) => module.ui !== undefined)
    .map((module) => {
      const blocked = env.moduleBlocked(module);
      return {
        packId: pack.playbook.id,
        version: pack.playbook.version,
        moduleId: module.id,
        title: module.id,
        uiPath: module.ui ?? null,
        scriptPath: module.uiScript ?? null,
        enabled: blocked === undefined,
        disabledReason: blocked ?? null,
        actions: blocked === undefined ? packUiActionsOf(module) : [],
      };
    });
  return { pack: { id: pack.playbook.id, version: pack.playbook.version }, entries };
}

/** 按当前包身份回传一个模块的 UI 文档与脚本正文（纯文本，不执行）。 */
export function packUiLoad(env: PackUiEnvironment, args: unknown[]): unknown {
  const input = singleObject(args, ['packId', 'version', 'moduleId'], 'load');
  const { pack, module } = requireCurrent(env, input);
  if (module.ui === undefined) {
    throw new Error(`模块 ${module.id} 没有声明沙箱 UI`);
  }
  const uiPath = module.ui;
  const text = textOf(pack, uiPath);
  const extension = extensionOf(uiPath);
  const script = module.uiScript === undefined ? undefined : textOf(pack, module.uiScript);
  return {
    packId: pack.playbook.id,
    version: pack.playbook.version,
    moduleId: module.id,
    title: module.id,
    // 扩展名决定正文放进 srcdoc 的哪一段；两份都只用文本，不拼进父页面板 DOM。
    html: extension === '.html' ? text : undefined,
    svg: extension === '.svg' ? text : undefined,
    script,
    actions: packUiActionsOf(module),
  };
}

/** 帧内动作：身份、停用、白名单、动作参数逐项复核后执行。 */
export function packUiAction(env: PackUiEnvironment, args: unknown[]): unknown {
  const input = singleObject(
    args,
    ['packId', 'version', 'moduleId', 'action', 'args'],
    'action',
  );
  const problem = packUiActionProblem(input['action']);
  if (problem !== undefined) throw new Error(problem);
  const action = input['action'] as PackUiAction;
  const { module } = requireCurrent(env, input);
  if (!packUiActionsOf(module).some((item) => item.name === action)) {
    throw new Error(`动作 ${action} 不在模块 ${module.id} 的白名单里`);
  }
  const rawArgs = input['args'] === undefined ? [] : input['args'];
  if (!Array.isArray(rawArgs)) throw new Error('action.args 必须是数组');
  if (action === 'module.info') {
    if (rawArgs.length !== 0) throw new Error('module.info 不接受参数');
    return {
      moduleId: module.id,
      enabledBy: module.enabledBy ?? null,
      reads: [...(module.reads ?? [])],
      tools: module.tools.map((tool) => ({
        id: tool.id,
        // 声明式工具没有实现：如实给 null，不编一个实现名。
        implementation: isToolBinding(tool) ? tool.implementation : null,
        permissions: [...tool.permissions],
      })),
    };
  }
  // panel.read：只读模块 reads 声明过的键，别的一概拿不到。
  if (rawArgs.length !== 1 || typeof rawArgs[0] !== 'string') {
    throw new Error('panel.read 只接受一个字符串键');
  }
  const key = rawArgs[0];
  if (!(module.reads ?? []).includes(key)) {
    throw new Error(`panel.read 只能读模块 reads 声明过的键：${key} 不在其中`);
  }
  const value = env.panelValue(module, key);
  return { key, value: value === undefined ? null : value };
}
