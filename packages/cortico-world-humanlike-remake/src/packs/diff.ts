/**
 * 包升级/替换的权限与工具差异：只比较静态声明，不执行包内任何内容。
 *
 * 权限取「包声明 ∪ 预审实现要求」的并集：包多报的权限也要给人看（它可能影响
 * 将来的实现核定），实现要求的权限更不能因包少报而消失。
 * 实现绑定的工具级别按实现核定（与授权服务同一套 requiredLevelOf），不按包自报；
 * 声明式工具没有实现，级别按它声明的权限取最宽（与壳 levelOf 同一张表）。
 */
import { isToolBinding, type ImplementationInfo, type ModuleManifest } from 'humanlike-playbook-schema';
import {
  LEVEL_POLICY,
  levelOfPermission,
  maxLevel,
  requiredLevelOf,
  type AuthLevel,
} from '../authorization/levels.ts';
import { byCodePoints } from '../util.ts';

export interface PackToolSummary {
  readonly toolId: string;
  /** 声明这个工具的模块 id；授权迁移写新记录时用它，不沿用旧模块身份。 */
  readonly moduleId: string;
  readonly implementation: string;
  /** 声明 ∪ 实现要求，排序去重。 */
  readonly permissions: readonly string[];
  /** 宿主按实现核定的级别。 */
  readonly level: AuthLevel;
}

export interface PackSummary {
  readonly tools: ReadonlyMap<string, PackToolSummary>;
}

export interface LevelChange {
  readonly toolId: string;
  readonly from: AuthLevel;
  readonly to: AuthLevel;
}

export interface ToolChange {
  readonly toolId: string;
  readonly implementationFrom?: string;
  readonly implementationTo?: string;
  readonly permissionsAdded: readonly string[];
  readonly permissionsRemoved: readonly string[];
}

export interface PackPermissionDiff {
  /** 新包里出现、旧包没有的权限名（跨工具聚合）。 */
  readonly added: readonly string[];
  /** 旧包有、新包没有的权限名。 */
  readonly removed: readonly string[];
  /** 同一工具的实现级别变宽。 */
  readonly broadened: readonly LevelChange[];
  /** 同一工具的实现级别变窄（也要显示，不能只报扩大的）。 */
  readonly narrowed: readonly LevelChange[];
  readonly toolsAdded: readonly string[];
  readonly toolsRemoved: readonly string[];
  readonly toolsChanged: readonly ToolChange[];
}

/** 校验通过的模块 → 带工具权限摘要的包快照。 */
export function summarizePack(
  modules: readonly ModuleManifest[],
  implementations: ReadonlyMap<string, ImplementationInfo>,
): PackSummary {
  const tools = new Map<string, PackToolSummary>();
  for (const module of modules) {
    for (const tool of module.tools) {
      if (isToolBinding(tool)) {
        const implementation = implementations.get(tool.implementation);
        const permissions = [
          ...new Set([...tool.permissions, ...(implementation?.permissions ?? [])]),
        ].sort(byCodePoints);
        tools.set(tool.id, {
          toolId: tool.id,
          moduleId: module.id,
          implementation: tool.implementation,
          permissions,
          level: requiredLevelOf(implementation),
        });
        continue;
      }
      // 声明式工具没有实现：级别取声明权限里最宽的一级（与壳 levelOf 同一张表）。
      const permissions = [...new Set(tool.permissions)].sort(byCodePoints);
      tools.set(tool.id, {
        toolId: tool.id,
        moduleId: module.id,
        implementation: 'declarative',
        permissions,
        level: maxLevel(tool.permissions.map((permission) => levelOfPermission(permission))),
      });
    }
  }
  return { tools };
}

const permissionUnion = (summary: PackSummary | undefined): Set<string> => {
  const out = new Set<string>();
  if (summary === undefined) return out;
  for (const tool of summary.tools.values()) for (const permission of tool.permissions) out.add(permission);
  return out;
};

const sorted = (values: Iterable<string>): string[] => [...values].sort(byCodePoints);

export function diffPacks(before: PackSummary | undefined, after: PackSummary): PackPermissionDiff {
  const oldTools = before?.tools ?? new Map<string, PackToolSummary>();
  const newTools = after.tools;

  const oldPermissions = permissionUnion(before);
  const newPermissions = permissionUnion(after);
  const added = sorted([...newPermissions].filter((permission) => !oldPermissions.has(permission)));
  const removed = sorted([...oldPermissions].filter((permission) => !newPermissions.has(permission)));

  const broadened: LevelChange[] = [];
  const narrowed: LevelChange[] = [];
  const toolsChanged: ToolChange[] = [];
  const toolsAdded: string[] = [];
  const toolsRemoved: string[] = [];

  for (const [toolId, tool] of newTools) {
    const old = oldTools.get(toolId);
    if (old === undefined) {
      toolsAdded.push(toolId);
      continue;
    }
    if (LEVEL_POLICY[tool.level].rank > LEVEL_POLICY[old.level].rank) {
      broadened.push({ toolId, from: old.level, to: tool.level });
    } else if (LEVEL_POLICY[tool.level].rank < LEVEL_POLICY[old.level].rank) {
      narrowed.push({ toolId, from: old.level, to: tool.level });
    }

    const oldSet = new Set(old.permissions);
    const newSet = new Set(tool.permissions);
    const permissionsAdded = sorted([...newSet].filter((permission) => !oldSet.has(permission)));
    const permissionsRemoved = sorted([...oldSet].filter((permission) => !newSet.has(permission)));
    if (
      old.implementation !== tool.implementation ||
      permissionsAdded.length > 0 ||
      permissionsRemoved.length > 0
    ) {
      toolsChanged.push({
        toolId,
        implementationFrom: old.implementation,
        implementationTo: tool.implementation,
        permissionsAdded,
        permissionsRemoved,
      });
    }
  }
  for (const toolId of oldTools.keys()) {
    if (!newTools.has(toolId)) toolsRemoved.push(toolId);
  }

  return {
    added,
    removed,
    broadened,
    narrowed,
    toolsAdded: sorted(toolsAdded),
    toolsRemoved: sorted(toolsRemoved),
    toolsChanged: toolsChanged.sort((a, b) => byCodePoints(a.toolId, b.toolId)),
  };
}

/** 某个工具的级别扩大（没有则 undefined）；调用方不再自己翻 broadened 数组。 */
export function broadenedFor(diff: PackPermissionDiff, toolId: string): LevelChange | undefined {
  return diff.broadened.find((change) => change.toolId === toolId);
}

/** 某个工具新增的权限名（没有变化时为空数组）；与 broadenedFor 同一份 diff。 */
export function permissionsAddedFor(diff: PackPermissionDiff, toolId: string): readonly string[] {
  return diff.toolsChanged.find((change) => change.toolId === toolId)?.permissionsAdded ?? [];
}

/** 给人看的差异行：四类权限变化逐条列出，空类也写明「无」，不静默省略。 */
export function diffLines(diff: PackPermissionDiff): string[] {
  const list = (values: readonly string[]): string => (values.length === 0 ? '无' : values.join('、'));
  const lines = [
    `权限新增：${list(diff.added)}`,
    `权限移除：${list(diff.removed)}`,
    `权限扩大：${
      diff.broadened.length === 0
        ? '无'
        : diff.broadened.map((change) => `${change.toolId} ${change.from} → ${change.to}`).join('；')
    }`,
    `权限缩小：${
      diff.narrowed.length === 0
        ? '无'
        : diff.narrowed.map((change) => `${change.toolId} ${change.from} → ${change.to}`).join('；')
    }`,
    `工具新增：${list(diff.toolsAdded)}`,
    `工具移除：${list(diff.toolsRemoved)}`,
  ];
  for (const change of diff.toolsChanged) {
    const parts: string[] = [];
    if (change.implementationFrom !== change.implementationTo) {
      parts.push(`实现 ${change.implementationFrom ?? '无'} → ${change.implementationTo ?? '无'}`);
    }
    if (change.permissionsAdded.length > 0) parts.push(`权限 +${change.permissionsAdded.join('、')}`);
    if (change.permissionsRemoved.length > 0) parts.push(`权限 -${change.permissionsRemoved.join('、')}`);
    lines.push(`工具变化：${change.toolId}（${parts.join('；')}）`);
  }
  return lines;
}
