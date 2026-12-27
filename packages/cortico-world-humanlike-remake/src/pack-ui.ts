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
import {
  buildUiRenderModel,
  isToolBinding,
  permissionCovered,
  ruleActionPermission,
  uiViewActions,
  uiViewBindings,
  type ModuleManifest,
  type ModuleTool,
  type RuleDeclaration,
  type StateDeclaration,
  type UiFormField,
  type UiNode,
  type UiRenderModel,
  type UiView,
} from 'humanlike-playbook-schema';
import { levelOfPermission, maxLevel } from './authorization/levels.ts';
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

/** 包界面 RPC 的全部方法：沙箱路径（list / load / action）与声明式路径（view / uiAction）。 */
export const PACK_UI_METHODS = ['list', 'load', 'action', 'view', 'uiAction'] as const;

/** 界面动作的结论。授权确认不在这里：需要授权时只回结论，确认由壳的授权面板绘制。 */
export interface PackUiRuleOutcome {
  readonly status: 'executed' | 'skipped' | 'failed' | 'stopped' | 'needs-authorization' | 'unavailable';
  readonly level?: string;
  readonly permissions?: readonly string[];
  readonly reason?: string;
  readonly text?: string;
  readonly values?: Readonly<Record<string, unknown>>;
}

/** 一条状态值的解析结果：不可见时给默认值与原因，不泄露已存值。 */
export interface PackUiStateValue {
  readonly value: unknown;
  readonly usedDefault: boolean;
  readonly visible: boolean;
  readonly reason?: string;
}

export interface PackUiEnvironment {
  /** 当前挂载的包；没有包时为 undefined。 */
  readonly pack: () => LoadedPack | undefined;
  /** 与挂载计划同一份停用判据；台账读不了时也必须返回原因（fail-closed）。 */
  readonly moduleBlocked: (module: ModuleManifest) => string | undefined;
  /** 当前包和内容哈希已确认允许执行代码。界面脚本仍只交给沙箱。 */
  readonly approvedPackHash: string | undefined;
  /** 模块 reads 声明过的面板键的只读端口。 */
  readonly panelValue: (module: ModuleManifest, key: string) => unknown;
  /** 模块声明的状态：按包级管理范围读取（可见性由 decideScope 判定）。 */
  readonly stateValue: (module: ModuleManifest, declaration: StateDeclaration) => PackUiStateValue;
  /** 执行界面按钮引用的声明动作：授权、写权、停用与作用域判定都在壳里。 */
  readonly runRuleAction: (module: ModuleManifest, ruleId: string) => PackUiRuleOutcome;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 沙箱桥的动作名：小写字母开头，只含小写字母、数字、点、下划线、连字符。 */
const ACTION_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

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
 * 面板 RPC 分派。方法分两条路径：
 * - 沙箱路径（#51）：list 只给元信息、load 按当前包身份回传 UI 文档与脚本正文、
 *   action 过白名单后执行只读动作；
 * - 声明式路径（#55）：view 回传有上限的渲染模型、uiAction 执行界面声明的动作。
 * 两条路径共用同一份 requireCurrent 与停用判据。
 */
export function invokePackUi(env: PackUiEnvironment, method: string, args: unknown[]): unknown {
  if (method === 'list') return packUiList(env);
  if (method === 'load') return packUiLoad(env, args);
  if (method === 'action') return packUiAction(env, args);
  if (method === 'view') return packUiView(env, args);
  if (method === 'uiAction') return packUiUiAction(env, args);
  throw new Error(`未知的包 UI 方法：${method}`);
}

function approvedHashOf(env: PackUiEnvironment, module: ModuleManifest): string | undefined {
  return module.uiScript === undefined ? undefined : env.approvedPackHash;
}

/** 当前包与每个带 UI 的模块的元信息；停用的模块也列出，并带原因。 */
export function packUiList(env: PackUiEnvironment): unknown {
  const pack = env.pack();
  if (pack === undefined) return { pack: null, entries: [] };
  const entries = pack.modules
    .filter((module) => module.ui !== undefined || module.uiView !== undefined)
    .map((module) => {
      const blocked = env.moduleBlocked(module);
      const packContentHash = approvedHashOf(env, module);
      return {
        packId: pack.playbook.id,
        version: pack.playbook.version,
        moduleId: module.id,
        title: module.id,
        uiPath: module.ui ?? null,
        scriptPath: packContentHash === undefined ? null : module.uiScript,
        packContentHash,
        scriptBlocked: module.uiScript !== undefined && packContentHash === undefined,
        // 声明式界面与沙箱帧是两条路径：有哪个就挂哪个。
        hasView: module.uiView !== undefined,
        enabled: blocked === undefined,
        disabledReason: blocked ?? null,
        actions: blocked === undefined && packContentHash !== undefined ? packUiActionsOf(module) : [],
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
  const packContentHash = approvedHashOf(env, module);
  const script = module.uiScript === undefined || packContentHash === undefined ? undefined : textOf(pack, module.uiScript);
  return {
    packId: pack.playbook.id,
    version: pack.playbook.version,
    moduleId: module.id,
    title: module.id,
    // 扩展名决定正文放进 srcdoc 的哪一段；两份都只用文本，不拼进父页面板 DOM。
    html: extension === '.html' ? text : undefined,
    svg: extension === '.svg' ? text : undefined,
    script,
    packContentHash,
    actions: packContentHash === undefined ? [] : packUiActionsOf(module),
  };
}

/** 帧内动作：身份、停用、白名单、动作参数逐项复核后执行。 */
export function packUiAction(env: PackUiEnvironment, args: unknown[]): unknown {
  const input = singleObject(
    args,
    ['packId', 'version', 'moduleId', 'packContentHash', 'action', 'args'],
    'action',
  );
  const problem = packUiActionProblem(input['action']);
  if (problem !== undefined) throw new Error(problem);
  const action = input['action'] as PackUiAction;
  const { module } = requireCurrent(env, input);
  const packContentHash = approvedHashOf(env, module);
  if (packContentHash === undefined) throw new Error('当前模块或隔离级别不允许包界面脚本调用动作');
  if (input['packContentHash'] !== packContentHash) throw new Error('包内容已变化，请重新加载包界面');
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

/**
 * 界面动作的静态计划：规则、所需权限、所需级别与授权载体（覆盖全部权限的工具）。
 * 失败时带上已算出的部分，回执能说清缺什么。
 */
export type PackUiRulePlanResult =
  | {
      readonly ok: true;
      readonly rule: RuleDeclaration;
      readonly permissions: readonly string[];
      readonly level: string;
      readonly carrier: ModuleTool;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly permissions?: readonly string[];
      readonly level?: string;
    };

/**
 * 把界面动作解析成可执行的计划：
 * - 规则必须是本模块声明的（调用方另外核对它在视图里声明过）；
 * - 所需权限由 ruleActionPermission 给出，级别由 levelOfPermission 同一张表给出；
 * - 授权载体必须是本模块里覆盖全部所需权限的工具：没有载体就没有授权判定对象。
 */
export function packUiRulePlan(module: ModuleManifest, ruleId: string): PackUiRulePlanResult {
  const rule = (module.rules ?? []).find((item) => item.id === ruleId);
  if (rule === undefined) return { ok: false, reason: `规则未声明：${ruleId}` };
  const permissions: string[] = [];
  for (const action of rule.actions) {
    const permission = ruleActionPermission(action, module.id);
    if (!permissions.includes(permission)) permissions.push(permission);
  }
  const level = maxLevel(permissions.map(levelOfPermission));
  const carrier = module.tools.find((tool) =>
    permissions.every((permission) => permissionCovered(tool.permissions, permission)),
  );
  if (carrier === undefined) {
    return {
      ok: false,
      level,
      permissions,
      reason: `模块没有覆盖 ${permissions.join('、')} 的工具；界面动作没有授权载体`,
    };
  }
  return { ok: true, rule, permissions, level, carrier };
}

/* ── 声明式界面（#55） ───────────────────────────────────────── */

/** 模块的声明式视图；没有就报错，不返回空视图冒充。 */
function requireView(module: ModuleManifest): UiView {
  if (module.uiView === undefined) {
    throw new Error(`模块 ${module.id} 没有声明声明式 UI`);
  }
  return module.uiView;
}

/**
 * 视图要读的值：只按绑定逐项取。
 * 面板键已经过 reads 校验；状态按模块声明的名字取，可见性由壳的 decideScope 判定。
 */
function bindingValues(
  env: PackUiEnvironment,
  module: ModuleManifest,
  view: UiView,
): { panel: Record<string, unknown>; state: Record<string, unknown> } {
  const panel: Record<string, unknown> = {};
  const state: Record<string, unknown> = {};
  const declarations = new Map((module.state ?? []).map((item) => [item.name, item] as const));
  for (const binding of uiViewBindings(view)) {
    if (binding.source === 'panel') {
      panel[binding.name] = env.panelValue(module, binding.name);
      continue;
    }
    const declaration = declarations.get(binding.name);
    if (declaration === undefined) continue;
    state[binding.name] = env.stateValue(module, declaration).value;
  }
  return { panel, state };
}

/**
 * view：按当前包身份回传声明式界面的渲染模型。
 * 模型只含文本与有上限的行；整份档案永远不进 DOM。
 */
export function packUiView(env: PackUiEnvironment, args: unknown[]): unknown {
  const input = singleObject(args, ['packId', 'version', 'moduleId'], 'view');
  const { pack, module } = requireCurrent(env, input);
  const view = requireView(module);
  const model: UiRenderModel = buildUiRenderModel(view, bindingValues(env, module, view));
  return {
    packId: pack.playbook.id,
    version: pack.playbook.version,
    moduleId: module.id,
    title: view.title ?? module.id,
    model,
    actions: uiViewActions(view),
    limits: view.limits,
  };
}

/** 一个表单节点的字段表：同一动作被多个表单引用时逐个尝试。 */
function formsFor(view: UiView, action: string): UiFormField[][] {
  const forms: UiFormField[][] = [];
  const visit = (node: UiNode): void => {
    if (node.type === 'form' && node.action === action) forms.push([...(node.fields ?? [])]);
    for (const child of node.children ?? []) visit(child);
    for (const tab of node.tabs ?? []) for (const child of tab.children) visit(child);
    for (const section of node.sections ?? []) for (const child of section.children) visit(child);
  };
  visit(view.root);
  return forms;
}

/**
 * 表单值的静态核对：未知字段、缺必填、标量类型与 enum 取值。
 * 返回 undefined 表示这组字段接受这份值。
 */
function formValuesProblem(
  fields: readonly UiFormField[],
  values: Record<string, unknown>,
): string | undefined {
  const byName = new Map(fields.map((field) => [field.name, field] as const));
  for (const key of Object.keys(values)) {
    if (!byName.has(key)) return `未声明的表单字段：${key}`;
  }
  for (const field of fields) {
    if (field.required && !Object.hasOwn(values, field.name)) return `缺少必填字段：${field.name}`;
    if (!Object.hasOwn(values, field.name)) continue;
    const value = values[field.name];
    switch (field.type) {
      case 'string':
        if (typeof value !== 'string') return `${field.name} 必须是字符串`;
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) return `${field.name} 必须是有限数字`;
        break;
      case 'boolean':
        if (typeof value !== 'boolean') return `${field.name} 必须是布尔值`;
        break;
      case 'enum':
        if (typeof value !== 'string' || !(field.options ?? []).includes(value)) {
          return `${field.name} 必须是 ${(field.options ?? []).join('、')} 之一`;
        }
        break;
      default:
        return `${field.name} 的字段类型未知：${field.type}`;
    }
  }
  return undefined;
}

/**
 * uiAction：执行界面声明的动作。
 * - 身份、停用、动作是否在视图里声明，三项都在 requireCurrent 之后复核；
 * - 表单值按表单字段核对（只收标量）；
 * - 授权、写权与作用域由壳的 runRuleAction 判定：需要授权时只回结论，
 *   真正的确认由壳的授权面板绘制，包内容不能代替它。
 */
export function packUiUiAction(env: PackUiEnvironment, args: unknown[]): unknown {
  const input = singleObject(args, ['packId', 'version', 'moduleId', 'ruleId', 'values'], 'uiAction');
  const { pack, module } = requireCurrent(env, input);
  const view = requireView(module);
  const ruleId = requireString(input, 'ruleId');
  if (!uiViewActions(view).includes(ruleId)) {
    throw new Error(`动作 ${ruleId} 不在模块 ${module.id} 的界面声明里`);
  }
  let values: Record<string, unknown> | undefined;
  const rawValues = input['values'];
  if (rawValues !== undefined) {
    if (!isRecord(rawValues)) throw new Error('uiAction.values 必须是对象');
    const forms = formsFor(view, ruleId);
    if (forms.length === 0) throw new Error(`动作 ${ruleId} 没有表单字段，不接受 values`);
    const problems = forms.map((fields) => formValuesProblem(fields, rawValues));
    if (!problems.some((item) => item === undefined)) {
      throw new Error(`表单值不合法：${problems[0] ?? '没有匹配的表单'}`);
    }
    values = { ...rawValues };
  }
  const outcome = env.runRuleAction(module, ruleId);
  return {
    packId: pack.playbook.id,
    version: pack.playbook.version,
    moduleId: module.id,
    ruleId,
    ...(values === undefined ? {} : { values }),
    ...outcome,
  };
}
