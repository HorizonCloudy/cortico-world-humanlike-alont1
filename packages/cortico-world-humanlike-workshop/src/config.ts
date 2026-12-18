/**
 * 工坊的配置段与面板声明。
 * `enabled` 由宿主管理（worlds.humanlike-workshop.enabled）；这里只声明工坊自己的草稿目录。
 */
import { isAbsolute, join, resolve } from 'node:path';
import type { ConfigGroup } from 'cortico/core/types.ts';
import {
  DRAFT_ERROR_CODES,
  draftFailure,
  isInsideRoot,
  isUncOrDevicePath,
  realOrUndefined,
  type DraftFailure,
} from './paths.ts';

/** 工坊在数据目录里的命名空间。 */
export const WORKSHOP_DATA_NAMESPACE = 'humanlike-workshop';

export interface HumanlikeWorkshopSection {
  enabled: boolean;
  /** 草稿根目录；空 = <dataDir>/humanlike-workshop/drafts。相对路径按数据目录解析。 */
  draftsRoot: string;
  /**
   * 制作者身份（GitHub / FFA handle）；空 = 从本机 git / gh / FFA 本地凭据推导。
   * 导出前仍为空就明确拒绝，不编造。
   */
  author: string;
}

export const HUMANLIKE_WORKSHOP_DEFAULTS: HumanlikeWorkshopSection = {
  enabled: false,
  draftsRoot: '',
  author: '',
};

export type DraftsRootResult =
  | { readonly ok: true; readonly path: string }
  | ({ readonly ok: false } & DraftFailure);

/**
 * 草稿根：
 * - 留空：`<dataDir>/humanlike-workshop/drafts`；
 * - 相对路径：按数据目录解析，解析后必须在 dataDir 之内（先词法前缀，再 realpath 前缀）；
 * - 绝对路径：视为用户明确给定的目录，原样使用（内部条目读取时仍逐个 realpath 守卫），
 *   但 UNC 与设备路径一律拒绝，避免 realpath 触发网络访问。
 */
export function resolveDraftsRoot(dataDir: string, draftsRoot: string): DraftsRootResult {
  const trimmed = draftsRoot.trim();
  const absolute = isAbsolute(trimmed);
  if (trimmed !== '' && isUncOrDevicePath(trimmed)) {
    return {
      ok: false,
      ...draftFailure(DRAFT_ERROR_CODES.PATH, `不支持 UNC 或设备路径：${trimmed}`),
    };
  }

  const base = resolve(dataDir);
  const target =
    trimmed === ''
      ? join(base, WORKSHOP_DATA_NAMESPACE, 'drafts')
      : absolute
        ? resolve(trimmed)
        : resolve(base, trimmed);

  if (!absolute) {
    if (!isInsideRoot(base, target)) {
      return {
        ok: false,
        ...draftFailure(DRAFT_ERROR_CODES.ROOT, `草稿根越出数据目录，拒绝使用：${target}`),
      };
    }
    const baseReal = realOrUndefined(base);
    const targetReal = realOrUndefined(target);
    if (baseReal !== undefined && targetReal !== undefined && !isInsideRoot(baseReal, targetReal)) {
      return {
        ok: false,
        ...draftFailure(
          DRAFT_ERROR_CODES.ROOT,
          `草稿根经符号链接指到数据目录之外，拒绝使用：${target}`,
        ),
      };
    }
  }

  return { ok: true, path: target };
}

/**
 * 导出 / 导入共用的路径值对象：数据目录、草稿根，以及草稿根是不是用户明确给定的绝对路径。
 * 来源判定只在这里做一次，调用方不再各自 `isAbsolute(cfg.draftsRoot)`。
 */
export interface WorkshopPaths {
  readonly dataDir: string;
  readonly draftsRoot: string;
  readonly draftsRootIsUserAbsolute: boolean;
}

export type WorkshopPathsResult =
  | { readonly ok: true; readonly paths: WorkshopPaths }
  | ({ readonly ok: false } & DraftFailure);

/** 解析草稿根并带上来源判定；失败沿用 resolveDraftsRoot 的 E_DRAFT_* 码。 */
export function resolveWorkshopPaths(dataDir: string, draftsRoot: string): WorkshopPathsResult {
  const root = resolveDraftsRoot(dataDir, draftsRoot);
  if (!root.ok) return root;
  return {
    ok: true,
    paths: {
      dataDir: resolve(dataDir),
      draftsRoot: root.path,
      draftsRootIsUserAbsolute: isAbsolute(draftsRoot.trim()),
    },
  };
}

export const HUMANLIKE_WORKSHOP_CONFIG_GROUP: ConfigGroup = {
  id: 'world:humanlike-workshop',
  owner: 'world:humanlike-workshop',
  schema: {
    type: 'object',
    title: '人味工坊',
    properties: {
      'worlds.humanlike-workshop.draftsRoot': {
        type: 'string',
        title: '草稿目录',
        description:
          '留空时用数据目录下的 humanlike-workshop/drafts；相对路径按数据目录解析且不能越出数据目录；绝对路径原样使用。',
        'x-hot': true,
      },
      'worlds.humanlike-workshop.author': {
        type: 'string',
        title: '制作者身份',
        description:
          '写进导出包的 author：GitHub 或 FFA 的 handle。留空时只从本机已有的 git / gh / FFA 本地凭据推导（不联网）；仍为空则导出前提示填写，不编造。',
        'x-hot': true,
      },
    },
  },
};
