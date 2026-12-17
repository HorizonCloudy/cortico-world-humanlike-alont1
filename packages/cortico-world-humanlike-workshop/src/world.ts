/**
 * 人味工坊 World：本票（#22）只提供三个只读工具。
 *
 * - workshop_schema：共享包的版本常量、触发词表、注入通道、面板字段类型与错误码表。
 * - workshop_template：生成一个能被共享校验器通过的包骨架（minimal / family）。
 * - workshop_validate：对文件集合或草稿目录跑共享校验器，逐条返回 code+file+field+message。
 *
 * 安全边界：草稿只当数据读（只读数据类扩展名），绝不 import/eval/vm 包内文件；
 * 草稿路径走 realpath 前缀守卫，符号链接越界一律拒绝。
 * 不在本票：预览（#23）、导出/导入（#24）。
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
import type { PackFile, ValidationIssue } from 'humanlike-playbook-schema';
import {
  HUMANLIKE_WORKSHOP_CONFIG_GROUP,
  HUMANLIKE_WORKSHOP_DEFAULTS,
  resolveDraftsRoot,
  type HumanlikeWorkshopSection,
} from './config.ts';
import { readDraft } from './draft.ts';
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts';
import { schemaText } from './schema.ts';
import { TEMPLATE_KINDS, isTemplateKind, templateText } from './templates.ts';

export const TOOL_SCHEMA = 'workshop_schema';
export const TOOL_TEMPLATE = 'workshop_template';
export const TOOL_VALIDATE = 'workshop_validate';

export const SCHEMA_TOOL_DESCRIPTION =
  '只读查看人味 Playbook schema：World API 与清单格式版本、触发词表、注入通道、面板字段类型、错误码表。不读任何文件。';

export const TEMPLATE_TOOL_DESCRIPTION =
  '生成一个包骨架的文件清单（路径 + 内容）。kind=minimal 给最小可校验包，kind=family 给家族模块骨架；生成结果能通过 workshop_validate。';

export const VALIDATE_TOOL_DESCRIPTION =
  '用壳与工坊共用的静态校验器检查一组包文件或一个草稿目录，返回「通过」或逐条 code、文件、字段与原因。只读数据文件，绝不执行包内代码。';

export const SCHEMA_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

export const TEMPLATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: [...TEMPLATE_KINDS],
      description: '骨架种类：minimal 最小可校验包；family 家族模块骨架。',
    },
  },
  required: ['kind'],
  additionalProperties: false,
};

export const VALIDATE_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    files: {
      type: 'array',
      description: '包文件集合：相对包根的路径与原文。与 draft 二选一。',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对包根的路径，只用 / 分隔。' },
          text: { type: 'string', description: '文件原文。' },
        },
        required: ['path', 'text'],
        additionalProperties: false,
      },
    },
    draft: {
      type: 'string',
      description:
        '草稿目录：相对草稿根的名字，或用户明确给定的绝对目录。与 files 二选一；仅在工坊启用时读取。',
    },
  },
  additionalProperties: false,
};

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

export function issueLine(issue: ValidationIssue): string {
  const where =
    issue.file === undefined
      ? '（包级）'
      : issue.field === undefined
        ? issue.file
        : `${issue.file} · ${issue.field}`;
  return `- [${issue.code}] ${where}：${issue.message}`;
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

    const filesArg = args['files'];
    const draftArg = args['draft'];
    if (filesArg !== undefined && draftArg !== undefined) {
      return failed('files 与 draft 只能给一个');
    }

    let files: PackFile[];
    if (filesArg !== undefined) {
      if (!Array.isArray(filesArg)) return failed('files 必须是 {path, text} 数组');
      const parsed: PackFile[] = [];
      for (const [index, item] of filesArg.entries()) {
        if (!isRecord(item) || typeof item['path'] !== 'string' || typeof item['text'] !== 'string') {
          return failed(`files[${index}] 必须是 {path: string, text: string}`);
        }
        parsed.push({ path: item['path'], text: item['text'] });
      }
      files = parsed;
    } else if (draftArg !== undefined) {
      if (typeof draftArg !== 'string' || draftArg.trim() === '') {
        return failed('draft 必须是非空字符串');
      }
      if (!this.opts.cfg.enabled) {
        return failed(
          '工坊未启用（worlds.humanlike-workshop.enabled=false），不读草稿目录；请直接传 files',
        );
      }
      const root = resolveDraftsRoot(this.opts.dataDir, this.opts.cfg.draftsRoot);
      if (!root.ok) return failed(`[${root.code}] ${root.reason}`);
      const drafted = readDraft(root.path, draftArg.trim(), ctx.signal);
      if (!drafted.ok) return failed(`[${drafted.code}] ${drafted.reason}`);
      files = drafted.files;
    } else {
      return failed('必须给 files 或 draft 之一');
    }

    if (ctx.signal?.aborted) return cancelled();

    const result = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
    if (result.ok) {
      return ok(
        `通过：包 ${result.playbook.id}@${result.playbook.version}，模块 ${result.modules.length} 个，文件 ${files.length} 个。`,
      );
    }
    return failed(
      `校验失败：${result.issues.length} 处\n${result.issues.map(issueLine).join('\n')}`,
    );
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
    ],
    events: [],
  },
};
