/**
 * 子模块注册表：查询与加载期对账。
 *
 * 登记项只描述身份（实现绑定、附注提供者、面板键），不携带任意 hook：
 * 运行期行为仍由包清单的 when/inject/tools/reads/requires 与实现本身的 run 决定。
 *
 * 对账在构造时一次做完，失败即抛错（fail-closed，不静默落空）：
 * - 每个登记的实现 id 必须在运行期实现表里；
 * - 工具附注提供者必须指向本模块登记的实现；
 * - 模块 id、面板 id、面板键、附注提供者 id 都不得重复。
 */
import { BUILTIN_TURN_NOTE_PROVIDERS } from 'humanlike-playbook-schema';
import type { ModuleManifest } from 'humanlike-playbook-schema';
import type { RegisteredImplementation, TurnNoteProvider } from '../registry.ts';
import {
  moduleKeyOf,
  type ModuleKey,
  type ModuleRegistration,
  type RegisteredModule,
} from './types.ts';

/** 没有登记项的模块：查询返回空，不共享可变 Map。 */
const EMPTY_TOOL_NOTES: ReadonlyMap<string, TurnNoteProvider> = new Map();

/**
 * 登记表的问题清单：空数组表示可加载。
 * 不抛错，方便测试同时看全部问题；生产由 ModuleRegistry 在加载期一次失败。
 */
export function moduleRegistryIssues(
  registrations: readonly ModuleRegistration[],
  implementations: ReadonlyMap<string, RegisteredImplementation>,
): string[] {
  const issues: string[] = [];
  const moduleIds = new Map<string, string>();
  const panelIds = new Map<string, string>();
  const panelKeys = new Map<string, string>();
  const toolNotes = new Map<string, string>();
  const moduleNotes = new Map<string, string>();

  for (const registration of registrations) {
    const key = moduleKeyOf(registration.packId, registration.moduleId);
    const knownModule = moduleIds.get(registration.moduleId);
    if (knownModule !== undefined) {
      issues.push(`模块 id 重复：${registration.moduleId}（${knownModule}、${key}）`);
    } else {
      moduleIds.set(registration.moduleId, key);
    }

    for (const id of registration.implementationIds) {
      if (!implementations.has(id)) {
        issues.push(`模块 ${registration.moduleId} 登记的实现 ${id} 没有运行时实现`);
      }
    }

    for (const [id] of registration.toolNotes ?? []) {
      if (!registration.implementationIds.includes(id)) {
        issues.push(`模块 ${registration.moduleId} 的附注提供者 ${id} 不指向本模块登记的实现`);
      }
      const owner = toolNotes.get(id);
      if (owner !== undefined) {
        issues.push(`工具附注提供者 ${id} 重复登记：${owner}、${registration.moduleId}`);
      } else {
        toolNotes.set(id, registration.moduleId);
      }
    }

    const moduleNote = registration.moduleNote;
    if (moduleNote !== undefined) {
      const owner = moduleNotes.get(moduleNote.id);
      if (owner !== undefined) {
        issues.push(`模块附注提供者 ${moduleNote.id} 重复登记：${owner}、${registration.moduleId}`);
      } else {
        moduleNotes.set(moduleNote.id, registration.moduleId);
      }
      const info = BUILTIN_TURN_NOTE_PROVIDERS.get(moduleNote.id);
      if (info === undefined) {
        issues.push(`模块 ${registration.moduleId} 的附注提供者 ${moduleNote.id} 不在共享附注表`);
      } else {
        const expected = [...(info.permissions ?? [])].sort();
        const actual = [...moduleNote.permissions].sort();
        if (expected.join('\u0000') !== actual.join('\u0000')) {
          issues.push(
            `模块 ${registration.moduleId} 的附注提供者 ${moduleNote.id} 权限与共享附注表不一致：` +
              `运行时 ${actual.join('、')}，共享表 ${expected.join('、')}`,
          );
        }
      }
    }

    if (registration.panelId !== undefined) {
      const owner = panelIds.get(registration.panelId);
      if (owner !== undefined) {
        issues.push(`面板 id 重复：${registration.panelId}（${owner}、${registration.moduleId}）`);
      } else {
        panelIds.set(registration.panelId, registration.moduleId);
      }
    }
    for (const panelKey of [
      ...(registration.switchKey === undefined ? [] : [registration.switchKey]),
      ...(registration.panelKeys ?? []),
    ]) {
      const owner = panelKeys.get(panelKey);
      if (owner !== undefined) {
        issues.push(`面板键重复：${panelKey}（${owner}、${registration.moduleId}）`);
      } else {
        panelKeys.set(panelKey, registration.moduleId);
      }
    }
  }
  return issues;
}

/**
 * 已对账的登记表。按模块 id 查询（构造时保证不重复）；
 * 运行期视图只在包 id 一致时合并 manifest，同名模块不跨包借用身份。
 */
export class ModuleRegistry {
  readonly entries: readonly ModuleRegistration[];
  private readonly byModuleId: ReadonlyMap<string, ModuleRegistration>;
  private readonly implementations: ReadonlyMap<string, RegisteredImplementation>;

  constructor(
    registrations: readonly ModuleRegistration[],
    implementations: ReadonlyMap<string, RegisteredImplementation>,
  ) {
    const issues = moduleRegistryIssues(registrations, implementations);
    if (issues.length > 0) {
      throw new Error(`子模块注册表加载失败：\n${issues.join('\n')}`);
    }
    this.entries = [...registrations];
    this.byModuleId = new Map(
      registrations.map((registration) => [registration.moduleId, registration] as const),
    );
    this.implementations = implementations;
  }

  /** 按模块 id 取登记项；没有登记返回 undefined（调用方退回旧路径）。 */
  get(moduleId: string): ModuleRegistration | undefined {
    return this.byModuleId.get(moduleId);
  }

  /** 复合键：`<包 id>/<模块 id>`；没有登记返回 undefined。 */
  keyOf(moduleId: string): ModuleKey | undefined {
    const registration = this.get(moduleId);
    return registration === undefined
      ? undefined
      : moduleKeyOf(registration.packId, registration.moduleId);
  }

  /** 本模块登记的实现 id（声明顺序）。 */
  implementationIdsOf(moduleId: string): readonly string[] {
    return this.get(moduleId)?.implementationIds ?? [];
  }

  /** 本模块登记的实现对象（与实现表同源，不另造一份）。 */
  implementationsOf(moduleId: string): readonly RegisteredImplementation[] {
    const out: RegisteredImplementation[] = [];
    for (const id of this.implementationIdsOf(moduleId)) {
      const implementation = this.implementations.get(id);
      // 构造时已对账；这里再守一次，避免以后有人绕过构造器改表。
      if (implementation === undefined) throw new Error(`模块 ${moduleId} 的实现 ${id} 不在运行期实现表`);
      out.push(implementation);
    }
    return out;
  }

  /** 本模块登记过的某个实现；不属于本模块时返回 undefined。 */
  implementationOf(moduleId: string, implementationId: string): RegisteredImplementation | undefined {
    if (!this.implementationIdsOf(moduleId).includes(implementationId)) return undefined;
    return this.implementations.get(implementationId);
  }

  /** 工具附注提供者：只在它绑定到本模块登记的实现时返回。 */
  toolNoteOf(moduleId: string, implementationId: string): TurnNoteProvider | undefined {
    return this.get(moduleId)?.toolNotes?.get(implementationId);
  }

  /** 模块级附注提供者（纯提示词模块）。 */
  moduleNoteOf(moduleId: string) {
    return this.get(moduleId)?.moduleNote;
  }

  panelIdOf(moduleId: string): string | undefined {
    return this.get(moduleId)?.panelId;
  }

  switchKeyOf(moduleId: string): string | undefined {
    return this.get(moduleId)?.switchKey;
  }

  /** 模块拥有的面板键：开关键在前，其余按声明顺序。 */
  panelKeysOf(moduleId: string): readonly string[] {
    const registration = this.get(moduleId);
    if (registration === undefined) return [];
    return [
      ...(registration.switchKey === undefined ? [] : [registration.switchKey]),
      ...(registration.panelKeys ?? []),
    ];
  }

  moduleOfPanelId(panelId: string): ModuleRegistration | undefined {
    return this.entries.find((registration) => registration.panelId === panelId);
  }

  moduleOfPanelKey(panelKey: string): ModuleRegistration | undefined {
    return this.entries.find(
      (registration) =>
        registration.switchKey === panelKey || (registration.panelKeys ?? []).includes(panelKey),
    );
  }

  /** 面板 id 是运行期分派的硬身份：没有登记就是编程错误，直接抛错。 */
  requirePanelId(moduleId: string): string {
    const panelId = this.panelIdOf(moduleId);
    if (panelId === undefined) throw new Error(`模块 ${moduleId} 没有登记面板 id`);
    return panelId;
  }

  /** 模块开关键同上：调用方需要兜底值时必须来自登记，不手写字符串。 */
  requireSwitchKey(moduleId: string): string {
    const switchKey = this.switchKeyOf(moduleId);
    if (switchKey === undefined) throw new Error(`模块 ${moduleId} 没有登记模块开关`);
    return switchKey;
  }

  /**
   * 运行期视图：manifest + 登记项。
   * 包 id 与登记不一致时返回 undefined：同名模块在别的包里不借用这份身份。
   */
  viewOf(packId: string, manifest: ModuleManifest): RegisteredModule | undefined {
    const registration = this.get(manifest.id);
    if (registration === undefined || registration.packId !== packId) return undefined;
    return {
      key: moduleKeyOf(registration.packId, registration.moduleId),
      packId: registration.packId,
      moduleId: registration.moduleId,
      manifest,
      implementations: this.implementationsOf(registration.moduleId),
      ...(registration.moduleNote === undefined ? {} : { moduleNote: registration.moduleNote }),
      toolNotes: registration.toolNotes ?? EMPTY_TOOL_NOTES,
      ...(registration.switchKey === undefined ? {} : { switchKey: registration.switchKey }),
      ...(registration.panelId === undefined ? {} : { panelId: registration.panelId }),
      panelKeys: [...(registration.panelKeys ?? [])],
      reads: [...(manifest.reads ?? [])],
      requires: [...(manifest.requires ?? [])],
    };
  }

  /**
   * reads 的运行期视图：已登记模块取视图；未登记模块退回 manifest 原值。
   * 返回值永远是新数组，调用方改它不污染 manifest。
   */
  readsOf(packId: string, manifest: ModuleManifest): readonly string[] {
    return this.viewOf(packId, manifest)?.reads ?? [...(manifest.reads ?? [])];
  }

  /** requires 的运行期视图，规则与 readsOf 相同。 */
  requiresOf(packId: string, manifest: ModuleManifest): readonly string[] {
    return this.viewOf(packId, manifest)?.requires ?? [...(manifest.requires ?? [])];
  }

  /** 全部已登记模块的工具附注（实现 id → 提供者），供 TURN_NOTE_PROVIDERS 汇总。 */
  toolNotes(): ReadonlyMap<string, TurnNoteProvider> {
    const out = new Map<string, TurnNoteProvider>();
    for (const registration of this.entries) {
      for (const [id, provider] of registration.toolNotes ?? []) out.set(id, provider);
    }
    return out;
  }
}

/** 生产与测试共用入口：构造即对账，失败抛错。 */
export function createModuleRegistry(
  registrations: readonly ModuleRegistration[],
  implementations: ReadonlyMap<string, RegisteredImplementation>,
): ModuleRegistry {
  return new ModuleRegistry(registrations, implementations);
}
