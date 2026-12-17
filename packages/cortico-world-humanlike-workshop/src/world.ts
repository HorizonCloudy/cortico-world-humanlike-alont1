/**
 * 人味工坊 World：四个只读工具。
 *
 * - workshop_schema：共享包的版本常量、触发词表、注入通道、面板字段类型与错误码表。
 * - workshop_template：生成一个能被共享校验器通过的包骨架（minimal / family）。
 * - workshop_validate：对文件集合或草稿目录跑共享校验器，逐条返回 code+file+field+message。
 * - workshop_preview（#23）：给定包文件或草稿与事件事实，用共享 planTurn 分别规划
 *   开包时的静态前缀与本轮的附注/回执，返回挂载模块、各通道会注入的文本、
 *   每条通道的字符数/字节数/近似 token、冲突与跳过原因。
 *
 * 安全边界：草稿只当数据读（只读数据类扩展名），绝不 import/eval/vm 包内文件；
 * 草稿路径走 realpath 前缀守卫，符号链接越界一律拒绝。
 * 不在本票：导出/导入（#24）。
 */
import type { Language } from 'cortico/core/language.ts';
import type {
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { WorldDefinition } from 'cortico/world.ts';
import { validatePack } from 'humanlike-playbook-schema';
import type { PackFile, TurnFacts } from 'humanlike-playbook-schema';
import {
  HUMANLIKE_WORKSHOP_CONFIG_GROUP,
  HUMANLIKE_WORKSHOP_DEFAULTS,
  resolveDraftsRoot,
  type HumanlikeWorkshopSection,
} from './config.ts';
import { readDraft } from './draft.ts';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';
import { failureText } from './issues.ts';
import {
  PREVIEW_TOOL_PARAMETERS,
  SCHEMA_TOOL_PARAMETERS,
  TEMPLATE_TOOL_PARAMETERS,
  VALIDATE_TOOL_PARAMETERS,
} from './parameters.ts';
import { previewPack } from './preview.ts';
import { renderPreview } from './preview-render.ts';
import { schemaText } from './schema.ts';
import { TEMPLATE_KINDS, isTemplateKind, templateText } from './templates.ts';

export const TOOL_SCHEMA = 'workshop_schema';
export const TOOL_TEMPLATE = 'workshop_template';
export const TOOL_VALIDATE = 'workshop_validate';
export const TOOL_PREVIEW = 'workshop_preview';

export const SCHEMA_TOOL_DESCRIPTION =
  '只读查看人味 Playbook schema：World API 与清单格式版本、触发词表、注入通道、面板字段类型、错误码表。不读任何文件。';

export const TEMPLATE_TOOL_DESCRIPTION =
  '生成一个包骨架的文件清单（路径 + 内容）。kind=minimal 给最小可校验包，kind=family 给家族模块骨架；生成结果能通过 workshop_validate。';

export const VALIDATE_TOOL_DESCRIPTION =
  '用壳与工坊共用的静态校验器检查一组包文件或一个草稿目录，返回「通过」或逐条 code、文件、字段与原因。只读数据文件，绝不执行包内代码。';

export const PREVIEW_TOOL_DESCRIPTION =
  '在共享规划器上预览一轮：给定包文件或草稿与触发事实，返回会挂载的模块、各注入通道会进入的文本、每条通道的字符数与近似 token、冲突与跳过原因。static_prefix 按开包事实单独规划，turn_event 与 tool_receipt 按本轮事实。只读数据文件，绝不执行包内代码。';

/* ── 工具返回 ───────────────────────────────────────────────────── */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ok = (text: string): ToolOutcome => ({ text });

const failed = (text: string): ToolOutcome => ({ text, failed: true });

const cancelled = (): ToolOutcome => failed('已取消：宿主放弃了本次调用');

/** parameters 声明了 additionalProperties:false，handler 必须同样显式拒绝未知键。 */
function unknownArgs(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  return extra.length === 0 ? undefined : extra.join('、');
}

type StringList = { readonly ok: true; readonly list: string[] } | { readonly ok: false; readonly reason: string };

/** 可选的字符串数组参数：省略为空，重复项去重并保留首次出现的顺序。 */
function stringList(value: unknown, field: string): StringList {
  if (value === undefined) return { ok: true, list: [] };
  if (!Array.isArray(value)) return { ok: false, reason: `${field} 必须是字符串数组` };
  const list: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') return { ok: false, reason: `${field}[${index}] 必须是字符串` };
    if (!list.includes(item)) list.push(item);
  }
  return { ok: true, list };
}

type ParsedFacts = { readonly ok: true; readonly facts: TurnFacts } | { readonly ok: false; readonly reason: string };

function parseFacts(args: Record<string, unknown>): ParsedFacts {
  const triggers = stringList(args['triggers'], 'triggers');
  if (!triggers.ok) return triggers;
  const disabled = stringList(args['disabled'], 'disabled');
  if (!disabled.ok) return disabled;
  const unauthorized = stringList(args['unauthorized'], 'unauthorized');
  if (!unauthorized.ok) return unauthorized;
  return {
    ok: true,
    facts: {
      triggers: new Set(triggers.list),
      disabledModules: new Set(disabled.list),
      unauthorizedModules: new Set(unauthorized.list),
    },
  };
}

/* ── World ──────────────────────────────────────────────────────── */

export interface HumanlikeWorkshopOptions {
  readonly cfg: HumanlikeWorkshopSection;
  readonly dataDir: string;
}

export class HumanlikeWorkshopWorld implements World {
  readonly id = 'humanlike-workshop';

  private readonly opts: HumanlikeWorkshopOptions;

  constructor(opts: HumanlikeWorkshopOptions) {
    this.opts = opts;
  }

  /** 工坊不注入任何环境前缀。 */
  envPromptVars(): Record<string, string> | null {
    return null;
  }

  tools(): ToolDef[] {
    return [
      {
        name: TOOL_SCHEMA,
        description: SCHEMA_TOOL_DESCRIPTION,
        parameters: SCHEMA_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (args) => {
          const extra = unknownArgs(args, []);
          return extra === undefined
            ? ok(schemaText())
            : failed(`未知参数：${extra}；${TOOL_SCHEMA} 不接受参数`);
        },
      },
      {
        name: TOOL_TEMPLATE,
        description: TEMPLATE_TOOL_DESCRIPTION,
        parameters: TEMPLATE_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (args) => this.template(args),
      },
      {
        name: TOOL_VALIDATE,
        description: VALIDATE_TOOL_DESCRIPTION,
        parameters: VALIDATE_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (args, ctx) => this.validate(args, ctx),
      },
      {
        name: TOOL_PREVIEW,
        description: PREVIEW_TOOL_DESCRIPTION,
        parameters: PREVIEW_TOOL_PARAMETERS,
        tags: ['read'],
        handler: async (args, ctx) => this.preview(args, ctx),
      },
    ];
  }

  private template(args: Record<string, unknown>): ToolOutcome {
    const extra = unknownArgs(args, ['kind']);
    if (extra !== undefined) return failed(`未知参数：${extra}；${TOOL_TEMPLATE} 只接受 kind`);

    const kind = args['kind'];
    if (!isTemplateKind(kind)) {
      return failed(`kind 必须是 ${TEMPLATE_KINDS.join(' 或 ')}，现在是 ${String(kind)}`);
    }
    return ok(templateText(kind));
  }

  private validate(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled();

    const extra = unknownArgs(args, ['files', 'draft']);
    if (extra !== undefined) {
      return failed(`未知参数：${extra}；${TOOL_VALIDATE} 只接受 files 或 draft`);
    }

    const input = this.packInput(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);
    const files = input.files;

    if (ctx.signal?.aborted) return cancelled();

    const result = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
    if (!result.ok) return failed(failureText(result.issues));
    return ok(
      `通过：包 ${result.playbook.id}@${result.playbook.version}，模块 ${result.modules.length} 个，文件 ${files.length} 个。`,
    );
  }

  /**
   * files / draft 的统一读取与守卫：validate 与 preview 共用同一套路径检查。
   * 只读数据文件，绝不执行包内代码。
   */
  private packInput(
    filesArg: unknown,
    draftArg: unknown,
    ctx: ToolCallContext,
  ): { readonly ok: true; readonly files: PackFile[] } | { readonly ok: false; readonly reason: string } {
    if (filesArg !== undefined && draftArg !== undefined) {
      return { ok: false, reason: 'files 与 draft 只能给一个' };
    }

    if (filesArg !== undefined) {
      if (!Array.isArray(filesArg)) return { ok: false, reason: 'files 必须是 {path, text} 数组' };
      const parsed: PackFile[] = [];
      for (const [index, item] of filesArg.entries()) {
        if (!isRecord(item) || typeof item['path'] !== 'string' || typeof item['text'] !== 'string') {
          return { ok: false, reason: `files[${index}] 必须是 {path: string, text: string}` };
        }
        parsed.push({ path: item['path'], text: item['text'] });
      }
      return { ok: true, files: parsed };
    }

    if (draftArg !== undefined) {
      if (typeof draftArg !== 'string' || draftArg.trim() === '') {
        return { ok: false, reason: 'draft 必须是非空字符串' };
      }
      if (!this.opts.cfg.enabled) {
        return {
          ok: false,
          reason: '工坊未启用（worlds.humanlike-workshop.enabled=false），不读草稿目录；请直接传 files',
        };
      }
      const root = resolveDraftsRoot(this.opts.dataDir, this.opts.cfg.draftsRoot);
      if (!root.ok) return { ok: false, reason: `[${root.code}] ${root.reason}` };
      const drafted = readDraft(root.path, draftArg.trim(), ctx.signal);
      if (!drafted.ok) return { ok: false, reason: `[${drafted.code}] ${drafted.reason}` };
      return { ok: true, files: drafted.files };
    }

    return { ok: false, reason: '必须给 files 或 draft 之一' };
  }

  private preview(args: Record<string, unknown>, ctx: ToolCallContext): ToolOutcome {
    if (ctx.signal?.aborted) return cancelled();

    const extra = unknownArgs(args, ['files', 'draft', 'triggers', 'disabled', 'unauthorized']);
    if (extra !== undefined) {
      return failed(
        `未知参数：${extra}；${TOOL_PREVIEW} 只接受 files、draft、triggers、disabled、unauthorized`,
      );
    }

    const parsed = parseFacts(args);
    if (!parsed.ok) return failed(parsed.reason);

    const input = this.packInput(args['files'], args['draft'], ctx);
    if (!input.ok) return failed(input.reason);

    if (ctx.signal?.aborted) return cancelled();

    const result = previewPack(input.files, parsed.facts);
    if (!result.ok) return failed(failureText(result.issues));
    return ok(renderPreview(result));
  }

  webUi(language?: Language): WorldWebUiDecl {
    void language;
    return {
      label: '人味工坊',
      lamps: [
        {
          label: '工坊',
          state: this.opts.cfg.enabled ? 'online' : 'offline',
          hint: this.opts.cfg.enabled ? '已启用' : '未启用（不读草稿目录）',
        },
      ],
      panels: [{ id: 'status', title: '状态', description: '启用状态与草稿目录。' }],
      config: [HUMANLIKE_WORKSHOP_CONFIG_GROUP],
      invoke: async (panel, method) => this.invoke(panel, method),
    };
  }

  private invoke(panel: string, method: string): unknown {
    if (panel !== 'status') throw new Error(`未知面板：${panel}`);
    if (method !== 'state') throw new Error(`未知方法：${method}`);
    const root = resolveDraftsRoot(this.opts.dataDir, this.opts.cfg.draftsRoot);
    return {
      world: this.id,
      enabled: this.opts.cfg.enabled,
      draftsRoot: root.ok ? root.path : null,
      ...(root.ok ? {} : { draftsRootError: { code: root.code, reason: root.reason } }),
      implementations: [...WORKSHOP_IMPLEMENTATIONS.keys()],
    };
  }

  /* ── 生命周期：本票不连平台、不推事件、不调模型 ────────────────── */

  async start(_host: WorldHost): Promise<void> {}

  async stop(): Promise<void> {}
}

export const HUMANLIKE_WORKSHOP: WorldDefinition<HumanlikeWorkshopSection> = {
  id: 'humanlike-workshop',
  label: '人味工坊',
  defaults: () => ({ ...HUMANLIKE_WORKSHOP_DEFAULTS }),
  create: (ctx) => new HumanlikeWorkshopWorld({ cfg: ctx.cfg, dataDir: ctx.dataDir }),
  // 实例的 tools() 与这里一一对应；本票不推出事件。
  describe: {
    tools: [
      {
        name: TOOL_SCHEMA,
        description: SCHEMA_TOOL_DESCRIPTION,
        parameters: SCHEMA_TOOL_PARAMETERS,
        tags: ['read'],
        summary: '查看 schema 版本、词表与错误码',
      },
      {
        name: TOOL_TEMPLATE,
        description: TEMPLATE_TOOL_DESCRIPTION,
        parameters: TEMPLATE_TOOL_PARAMETERS,
        tags: ['read'],
        summary: '生成可校验的包骨架',
      },
      {
        name: TOOL_VALIDATE,
        description: VALIDATE_TOOL_DESCRIPTION,
        parameters: VALIDATE_TOOL_PARAMETERS,
        tags: ['read'],
        summary: '静态校验草稿或文件集合',
      },
      {
        name: TOOL_PREVIEW,
        description: PREVIEW_TOOL_DESCRIPTION,
        parameters: PREVIEW_TOOL_PARAMETERS,
        tags: ['read'],
        summary: '预览触发、注入与成本',
      },
    ],
    events: [],
  },
};
