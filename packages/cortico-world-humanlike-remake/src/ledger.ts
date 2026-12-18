/**
 * 授权台账：键 = 包 id + 包版本 + 工具 id + 范围 + 级别。
 * 设置文件是持久版本，内存里一份索引。
 *
 * 契约（读与写分开，不各判一套）：
 * - `refresh(now)` 重读文件；文件坏/读不了 → 台账为空并记错误（fail-closed）。
 * - 读方法（`list`、`get`、`isAuthorized`、`hasLiveGrant`）只读最近一次
 *   `refresh` 的快照，不隐式重读。
 * - 写方法（`grant`、`revoke`、`revokeWhere`、`consume`）各自先 `refresh`，再核写权守卫，
 *   落盘成功后才更新内存：守卫拒绝或写盘失败时，内存与文件都不变。
 *
 * 三级：
 * - A 会话级：范围 = session:<会话 id>；≤24h。
 * - B 启用级：范围 = enablement:<启用期 id>；≤8h，stop 后不再匹配。
 * - C 逐次：范围 = session:<会话 id>；单次授权，用掉即焚（consume）。
 *
 * 过期同时看墙上时钟与单调时钟：墙上到期时刻在文件里，单调锚点只在同一启用期内可比。
 * 系统时间被拨回去时，单调读数仍会把授权判过期；读入时也核每级上限，不只写入时核。
 */
import { readJsonFile, writeJsonFile } from './io.ts';
import type { Clock } from './clock.ts';
import { SYSTEM_CLOCK } from './clock.ts';
import {
  integrityError,
  isIntegrityMarker,
  type IntegrityMarker,
  type RecordIntegrity,
} from './integrity.ts';
import { isAuthLevel, LEVEL_POLICY, type AuthLevel } from './authorization/levels.ts';
import {
  isAuthorizationScope,
  scopeId,
  type AuthorizationScope,
} from './authorization/scope.ts';
import { isRecord } from './util.ts';
import { toolIdProblem, type PackIdentity, type ToolRef } from './identity.ts';

/** 一条授权记录的键组件。 */
export interface GrantKeyParts {
  readonly tool: ToolRef;
  readonly scope: AuthorizationScope;
  readonly level: AuthLevel;
}

export interface AuthorizationGrant extends GrantKeyParts {
  readonly key: string;
  readonly grantedAt: string;
  readonly expiresAt: string;
  /** 授权时长；缺省（旧文件）按墙上时钟判定。 */
  readonly ttlMs?: number;
  /** 授予时的启用期 id；单调锚点只在同一启用期内可比。 */
  readonly enablementId?: string;
  readonly grantedAtMonoMs?: number;
}

/**
 * 授权键：结构化 JSON 编码，组件之间不会互相吞并。
 * 旧的 `a|b|c` 拼接在组件含 `|` 时可碰撞；这里不再有分隔符歧义。
 */
export function authorizationKey(parts: GrantKeyParts): string {
  const problem = toolIdProblem(parts.tool.toolId);
  if (problem !== undefined) throw new Error(problem);
  const { pack } = parts.tool;
  const [scopeKind, id] = [parts.scope.kind, scopeId(parts.scope)];
  return JSON.stringify([pack.id, pack.version, parts.tool.toolId, scopeKind, id, parts.level]);
}

/**
 * 设置文件的产品形状。测试与夹具从这里派生，不另抄一份字段名。
 * version 是文件格式版本；modules 缺失按启用。
 * modules 的键是 `moduleSwitchKey(包 id, 面板键)`：按包分层，切包不沿用上一包的停用状态。
 * panel 放非布尔的包面板值（预设、rpBoost、customPrompt 等），同样按包分层；
 * 旧档里没有这一段时按空处理，读取不重写文件。
 */
export interface ShellSettingsFile {
  version: 1;
  authorizedTools: AuthorizationGrant[];
  /** 面板键（含包 id）→ 是否启用。 */
  modules?: Record<string, boolean>;
  /** 包 id → 面板键 → 原值（只收 JSON 对象里的标量/数组/对象）。 */
  panel?: Record<string, Record<string, unknown>>;
  /** 非数组段的逐项签名；数组记录的签名在每条记录的 mac 字段上。 */
  integrity?: SettingsIntegrity;
}

/** settings.json 的完整性标记：marker 本身 + modules/panel 每项的 HMAC。 */
export interface SettingsIntegrity extends IntegrityMarker {
  modules?: Record<string, string>;
  panel?: Record<string, Record<string, string>>;
}

/** 设置文件里由本壳管理的三段快照（导出、备份与断言用）。 */
export interface SettingsSnapshot {
  readonly grants: readonly AuthorizationGrant[];
  readonly modules: Readonly<Record<string, boolean>>;
  readonly panel: Readonly<Record<string, Record<string, unknown>>>;
}

/**
 * 模块开关的存储键：包 id + 面板键。
 * 面板键由包声明（如 affinity.enabled），只在一个包内有意义；加上包 id 后，
 * 同名的两个模块不会互相取消停用状态。包 id 与面板键都不含 `/`，键无歧义。
 */
export function moduleSwitchKey(packId: string, panelKey: string): string {
  return `${packId}/${panelKey}`;
}

/** 写台账前的守卫：返回原因即拒写（写权不在本世界时由壳传入）。 */
export type LedgerWriteGuard = () => string | undefined;

export interface LedgerOptions {
  /** @internal 测试缝：时间来源；缺省用系统时钟。 */
  readonly clock?: Clock;
  /** 当前启用期 id；B/C 记录只在这一启用期内有效。 */
  readonly enablementId?: () => string | undefined;
  /**
   * 记录完整性：给了就逐条签名并校验；不给保持旧行为（只有单元测试的裸构造）。
   * 生产由 World 传入，密钥来自 ctx.secret() 或 0600 本地密钥文件。
   */
  readonly integrity?: RecordIntegrity;
  /** 落盘成功后的通知：启动基线据此更新自己的记录，不把本面板的写入当成外部改动。 */
  readonly onWrite?: () => void;
}

export class AuthorizationLedger {
  /** 落盘文件路径；备份/恢复与诊断用。 */
  readonly path: string;
  private readonly guard: LedgerWriteGuard;
  private readonly clock: Clock;
  private readonly enablementId: () => string | undefined;
  private readonly integrity: RecordIntegrity | undefined;
  private readonly onWrite: (() => void) | undefined;
  private entries = new Map<string, AuthorizationGrant>();
  private modules: Record<string, boolean> = {};
  private panel: Record<string, Record<string, unknown>> = {};
  private lastError: string | undefined;
  /** 读到了没有签名的旧文件：一次性导入，下一次写入时签名。 */
  private legacyUnsigned = false;
  /** 本次实例已经见过签名文件：之后签名被整体移除要拒绝，而不是当旧档再导入。 */
  private sawSigned = false;

  constructor(settingsPath: string, guard: LedgerWriteGuard, options: LedgerOptions = {}) {
    this.path = settingsPath;
    this.guard = guard;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.enablementId = options.enablementId ?? (() => undefined);
    this.integrity = options.integrity;
    this.onWrite = options.onWrite;
    this.refresh();
  }

  error(): string | undefined {
    return this.lastError;
  }

  /**
   * 重读文件：面板撤销、外部改文件、过期都按这一次读取判定。
   * 读入时也核每级 TTL 上限与范围种类：超过上限的记录一律失效，而不是被反复读取续期。
   */
  refresh(now: Date = this.clock.wallNow()): void {
    this.lastError = undefined;
    this.legacyUnsigned = false;
    const read = readJsonFile(this.path);
    if (!read.ok) {
      this.entries = new Map();
      this.modules = {};
      this.panel = {};
      if (!read.missing) this.lastError = `授权台账不可读：${read.reason}`;
      return;
    }

    const parsed = read.value;
    const list = isRecord(parsed) ? parsed['authorizedTools'] : undefined;
    if (!Array.isArray(list)) {
      this.entries = new Map();
      this.modules = {};
      this.panel = {};
      this.lastError = '授权台账不是合法设置文件：authorizedTools 必须是数组';
      return;
    }

    // 完整性先于解析：被改过的记录不能先进入内存再被丢掉。
    if (this.integrity !== undefined) {
      const problem = this.checkIntegrity(parsed, list);
      if (problem !== undefined) {
        this.entries = new Map();
        this.modules = {};
        this.panel = {};
        this.lastError = problem;
        return;
      }
    }

    const nowMs = now.getTime();
    const currentEnablement = this.enablementId();
    const next = new Map<string, AuthorizationGrant>();
    for (const item of list) {
      const grant = this.parseGrant(item, nowMs, currentEnablement);
      if (grant !== undefined) next.set(grant.key, grant);
    }
    this.entries = next;

    const modules: Record<string, boolean> = {};
    const rawModules = isRecord(parsed) ? parsed['modules'] : undefined;
    if (isRecord(rawModules)) {
      for (const [key, value] of Object.entries(rawModules)) {
        if (typeof value === 'boolean') modules[key] = value;
      }
    }
    this.modules = modules;

    // 面板非开关值：只收「包 id → 对象」；坏条目丢弃，不让一段坏数据拖垮授权。
    const panel: Record<string, Record<string, unknown>> = {};
    const rawPanel = isRecord(parsed) ? parsed['panel'] : undefined;
    if (isRecord(rawPanel)) {
      for (const [packId, values] of Object.entries(rawPanel)) {
        if (isRecord(values)) panel[packId] = { ...values };
      }
    }
    this.panel = panel;
  }

  /**
   * 整份设置文件的完整性判定：
   * - 有记录签名不符 → 拒绝整份文件；
   * - 已签名与未签名混在一起 → 拒绝（有人在剥离签名）；
   * - 完全没有签名 → 旧档，一次性导入，下一次写入时签名；
   * - marker 在时，modules/panel 的每个条目都必须有对应签名，且键集一致
   *   （多一条 = 被加过，少一条 = 被删过）。
   */
  private checkIntegrity(parsed: unknown, list: readonly unknown[]): string | undefined {
    const integrity = this.integrity;
    if (integrity === undefined) return undefined;
    const rawMarker = isRecord(parsed) ? parsed['integrity'] : undefined;
    if (rawMarker !== undefined && !isIntegrityMarker(rawMarker)) {
      return integrityError(
        '设置文件的完整性标记形状不对',
        '恢复备份；或在面板重新授权一次以重写设置文件',
      );
    }
    const marker = rawMarker === undefined ? undefined : (rawMarker as SettingsIntegrity);

    let signed = 0;
    let missing = 0;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const verdict = integrity.verify(item);
      if (verdict === 'invalid') {
        return integrityError(
          '设置文件里有授权记录的签名不符（记录被改过）',
          '在面板撤销可疑授权并重新确认；不要手改 settings.json',
        );
      }
      if (verdict === 'missing') missing += 1;
      else signed += 1;
    }
    if (missing > 0 && (signed > 0 || marker !== undefined)) {
      return integrityError(
        '设置文件里有授权记录缺少签名（与已签名记录混在一起）',
        '恢复备份；或删除该记录后在面板重新授权',
      );
    }
    if (signed > 0 && marker === undefined) {
      return integrityError(
        '授权记录有签名，但文件缺少完整性标记',
        '恢复备份；或在面板重新授权一次以重写设置文件',
      );
    }
    if (signed === 0 && marker === undefined) {
      if (this.sawSigned) {
        return integrityError(
          '设置文件的签名被整体移除',
          '恢复备份；若确认是旧档，请重启后让壳一次性导入并签名',
        );
      }
      // 纯旧档（可能带一批无签名记录）：一次性导入，下一次写入时签名。
      this.legacyUnsigned = true;
      return undefined;
    }

    const modules = isRecord(parsed) ? parsed['modules'] : undefined;
    if (!isRecord(modules) && marker?.modules !== undefined && Object.keys(marker.modules).length > 0) {
      return integrityError('模块开关的签名还在但整段不见了', '恢复备份；或在面板重新保存一次');
    }
    const moduleProblem = this.checkMap(modules, marker?.modules, '模块开关', (key, value) => ({
      key,
      value,
    }));
    if (moduleProblem !== undefined) return moduleProblem;

    const panel = isRecord(parsed) ? parsed['panel'] : undefined;
    if (isRecord(panel)) {
      for (const [packId, values] of Object.entries(panel)) {
        if (!isRecord(values)) continue;
        const problem = this.checkMap(
          values,
          marker?.panel?.[packId],
          `包 ${packId} 的面板值`,
          (key, value) => ({ packId, key, value }),
        );
        if (problem !== undefined) return problem;
      }
      for (const packId of Object.keys(marker?.panel ?? {})) {
        if (!Object.hasOwn(panel, packId)) {
          return integrityError(
            `面板值 ${packId} 的签名还在但整段不见了`,
            '恢复备份；或在面板重新保存一次',
          );
        }
      }
    } else if (marker?.panel !== undefined && Object.keys(marker.panel).length > 0) {
      return integrityError('面板值的签名还在但整段不见了', '恢复备份；或在面板重新保存一次');
    }

    this.sawSigned = true;
    return undefined;
  }

  /** 一段键值表的逐项签名核对；键集必须与签名表完全一致。 */
  private checkMap(
    values: unknown,
    macs: Record<string, string> | undefined,
    what: string,
    recordOf: (key: string, value: unknown) => Record<string, unknown>,
  ): string | undefined {
    const integrity = this.integrity;
    if (integrity === undefined) return undefined;
    if (!isRecord(values) || Object.keys(values).length === 0) return undefined;
    if (macs === undefined) {
      return integrityError(`${what}缺少完整性签名`, '恢复备份；或在面板重新保存一次');
    }
    for (const [key, value] of Object.entries(values)) {
      const mac = macs[key];
      if (typeof mac !== 'string') {
        return integrityError(
          `${what} ${key} 缺少签名（条目可能被加过）`,
          '在面板核对后重新保存；不要手改设置文件',
        );
      }
      if (mac !== integrity.mac(recordOf(key, value))) {
        return integrityError(`${what} ${key} 的签名不符（条目被改过）`, '恢复备份；或在面板重新保存');
      }
    }
    for (const key of Object.keys(macs)) {
      if (!Object.hasOwn(values, key)) {
        return integrityError(`${what} ${key} 的签名还在但条目不见了`, '恢复备份；或在面板重新保存');
      }
    }
    return undefined;
  }

  /**
   * 解析并校验一条落盘记录；不合格就丢。
   * 键必须与字段一致：手改文件不能把一条授权挪给别的工具或范围。
   */
  private parseGrant(
    item: unknown,
    nowMs: number,
    currentEnablement: string | undefined,
  ): AuthorizationGrant | undefined {
    if (!isRecord(item)) return undefined;
    if (typeof item['key'] !== 'string') return undefined;
    if (typeof item['expiresAt'] !== 'string') return undefined;
    if (!isAuthLevel(item['level'])) return undefined;
    const level = item['level'];

    const tool = item['tool'];
    if (!isRecord(tool)) return undefined;
    const pack = tool['pack'];
    if (!isRecord(pack)) return undefined;
    if (
      typeof pack['id'] !== 'string' ||
      typeof pack['version'] !== 'string' ||
      typeof tool['toolId'] !== 'string' ||
      (tool['moduleId'] !== undefined && typeof tool['moduleId'] !== 'string')
    ) {
      return undefined;
    }
    const toolRef: ToolRef = {
      pack: { id: pack['id'], version: pack['version'] } satisfies PackIdentity,
      toolId: tool['toolId'],
      ...(tool['moduleId'] === undefined ? {} : { moduleId: tool['moduleId'] as string }),
    };

    const scope = item['scope'];
    if (!isAuthorizationScope(scope)) return undefined;
    // 范围种类由级别策略决定：A/C 是会话，B 是启用期。
    if (scope.kind !== LEVEL_POLICY[level].scopeKind) return undefined;
    const enablementId = typeof item['enablementId'] === 'string' ? item['enablementId'] : undefined;
    // 不跨启用期的级别（B/C）只属于授予它们的启用期；A 只看会话。
    if (
      !LEVEL_POLICY[level].survivesRestart &&
      (currentEnablement === undefined || enablementId !== currentEnablement)
    ) {
      return undefined;
    }
    // 启用期范围还必须真的指向当前启用期。
    if (scope.kind === 'enablement' && scopeId(scope) !== currentEnablement) return undefined;

    const parts: GrantKeyParts = { tool: toolRef, scope, level };
    if (toolIdProblem(toolRef.toolId) !== undefined) return undefined;
    if (item['key'] !== authorizationKey(parts)) return undefined;

    const expires = Date.parse(item['expiresAt'] as string);
    if (!Number.isFinite(expires) || expires > nowMs + LEVEL_POLICY[level].ttlMs) return undefined;

    const ttlMs = typeof item['ttlMs'] === 'number' ? item['ttlMs'] : undefined;
    if (ttlMs !== undefined && (!(ttlMs > 0) || ttlMs > LEVEL_POLICY[level].ttlMs)) return undefined;
    const grantedAtMonoMs =
      typeof item['grantedAtMonoMs'] === 'number' ? item['grantedAtMonoMs'] : undefined;

    return {
      ...parts,
      key: item['key'] as string,
      grantedAt: typeof item['grantedAt'] === 'string' ? (item['grantedAt'] as string) : '',
      expiresAt: item['expiresAt'] as string,
      ...(ttlMs === undefined ? {} : { ttlMs }),
      ...(enablementId === undefined ? {} : { enablementId }),
      ...(grantedAtMonoMs === undefined ? {} : { grantedAtMonoMs }),
    };
  }

  /**
   * 面板键的显式开关；从没写过设置时 undefined（由包声明的面板默认值决定）。
   * 键按包分层，不跨包共用。
   */
  moduleSetting(packId: string, panelKey: string): boolean | undefined {
    const value = this.modules[moduleSwitchKey(packId, panelKey)];
    return typeof value === 'boolean' ? value : undefined;
  }

  /** 包内面板键是否被显式停用；缺失按启用（不看包默认值，调用方需要时自行合并）。 */
  isModuleDisabled(packId: string, panelKey: string): boolean {
    return this.moduleSetting(packId, panelKey) === false;
  }

  /** 模块开关的当前快照（导出/备份用）；键是含包 id 的存储键。 */
  modulesSnapshot(): Record<string, boolean> {
    return { ...this.modules };
  }

  /** 某个包的模块开关：面板键（不含包 id 前缀）→ 显式布尔值。 */
  moduleSettings(packId: string): Record<string, boolean> {
    const prefix = `${packId}/`;
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(this.modules)) {
      if (key.startsWith(prefix)) out[key.slice(prefix.length)] = value;
    }
    return out;
  }

  /** 三段是否都为空：回滚据此决定要不要删掉本次导入新建的设置文件。 */
  isEmpty(): boolean {
    return (
      this.entries.size === 0 &&
      Object.keys(this.modules).length === 0 &&
      Object.keys(this.panel).length === 0
    );
  }

  /**
   * 确保设置文件存在：只在文件缺失时落最小骨架，绝不覆盖已有内容。
   * 返回是否真的新建了文件（回滚据此按「原本不存在」处理）。
   */
  ensureSettingsFile(now: Date = this.clock.wallNow()): boolean {
    this.refresh(now);
    const read = readJsonFile(this.path);
    if (read.ok || !read.missing) return false;
    this.assertWritable();
    const body: Record<string, unknown> = { version: 1, authorizedTools: [] };
    this.sealBody(body);
    writeJsonFile(this.path, body);
    this.onWrite?.();
    this.refresh(now);
    return true;
  }

  /**
   * 旧的无签名台账：一次性导入并签名（同一份内容，不丢记录）。
   * 只在完整性开启、读到纯旧档、且当前可写时执行；返回是否迁移了。
   * 调用方（World.start）负责记录日志；迁移失败不掩盖原始内容。
   */
  sealLegacy(now: Date = this.clock.wallNow()): boolean {
    if (this.integrity === undefined) return false;
    this.refresh(now);
    if (this.lastError !== undefined || !this.legacyUnsigned) return false;
    this.assertWritable();
    const raw = readJsonFile(this.path);
    if (!raw.ok || !isRecord(raw.value)) return false;
    const body: Record<string, unknown> = { ...raw.value };
    this.sealBody(body);
    writeJsonFile(this.path, body);
    this.onWrite?.();
    this.refresh(now);
    return true;
  }

  /** 三段快照一次取齐：授权、模块开关与包面板值。 */
  snapshot(): SettingsSnapshot {
    return {
      grants: this.list(),
      modules: this.modulesSnapshot(),
      panel: this.panelSnapshot(),
    };
  }

  /**
   * 模块开关与包面板值的唯一写入口：先 refresh、核可读，再由 mutator 给出
   * 新值与返回值；核写权、复读原文件、保留别的段、落盘成功后才更新内存。
   * mutator 不返回新段时不落盘（例如要删的键本来就不存在）。
   */
  private writeSettings<T>(
    now: Date,
    mutate: (current: {
      readonly modules: Record<string, boolean>;
      readonly panel: Record<string, Record<string, unknown>>;
    }) => {
      readonly result: T;
      readonly modules?: Record<string, boolean>;
      readonly panel?: Record<string, Record<string, unknown>>;
    },
  ): T {
    this.refresh(now);
    this.assertReadable();
    const change = mutate({ modules: this.modules, panel: this.panel });
    if (change.modules === undefined && change.panel === undefined) return change.result;

    this.assertWritable();
    const raw = readJsonFile(this.path);
    if (!raw.ok || !isRecord(raw.value)) {
      throw new Error(`授权台账不可读：${raw.ok ? '设置文件不是对象' : raw.reason}`);
    }
    const body: Record<string, unknown> = { ...raw.value };
    // 空段一律删键：文件里不留 `"modules": {}` 这样的空壳。
    for (const [key, value] of [
      ['modules', change.modules],
      ['panel', change.panel],
    ] as const) {
      if (value === undefined) continue;
      if (Object.keys(value).length === 0) delete body[key];
      else body[key] = value;
    }
    this.sealBody(body);
    writeJsonFile(this.path, body);
    this.onWrite?.();
    if (change.modules !== undefined) this.modules = change.modules;
    if (change.panel !== undefined) this.panel = change.panel;
    return change.result;
  }

  /**
   * 面板逐项停用/启用：只改 modules 段，授权记录原样保留（重新启用不需要再授权）。
   *
   * 显式 true 也写进文件：包默认值可能是 false（如 real.enabled），删键会被读回默认关，
   * 用户刚打开就被静默关掉。写 true 让「显式值 → 包默认 → 启用」的优先级可判定。
   *
   * 「原样」是字面意思：写完先重读磁盘上的设置文件，只替换 modules，
   * authorizedTools（含本版本解析不了、尚未过期的记录）逐字段照抄，
   * 不拿内存里解析后的快照重写一遍。与其它写方法同一套前置：先 refresh、
   * 核可读、核写权；落盘成功后才更新内存。
   */
  setModule(packId: string, panelKey: string, enabled: boolean, now: Date = this.clock.wallNow()): boolean {
    const key = moduleSwitchKey(packId, panelKey);
    return this.writeSettings(now, ({ modules }) => ({
      result: enabled,
      modules: { ...modules, [key]: enabled },
    }));
  }

  /**
   * 删掉一个模块开关（回滚到「原本没有显式值」）。
   * 键本来就不存在时不落盘；与 setModule 同一个写入口与前置检查。
   */
  clearModule(packId: string, panelKey: string, now: Date = this.clock.wallNow()): boolean {
    const key = moduleSwitchKey(packId, panelKey);
    return this.writeSettings(now, ({ modules }) => {
      if (!Object.hasOwn(modules, key)) return { result: false };
      const next = { ...modules };
      delete next[key];
      return { result: true, modules: next };
    });
  }

  /** 当前台账里的全部记录（含已过期的）；判定请用 isAuthorized / hasLiveGrant。 */
  list(): AuthorizationGrant[] {
    return [...this.entries.values()];
  }

  /* ── 包面板的非开关值（ADR 0003：面板默认存壳自己的设置） ─────── */

  /** 某个包的面板值快照（缺省空对象）；不隐式重读文件。 */
  panelValues(packId: string): Record<string, unknown> {
    return { ...(this.panel[packId] ?? {}) };
  }

  /** 全部面板值快照（导出/备份用）：包 id → 面板键 → 值。 */
  private panelSnapshot(): Record<string, Record<string, unknown>> {
    return Object.fromEntries(
      Object.entries(this.panel).map(([packId, values]) => [packId, { ...values }]),
    );
  }

  /**
   * 写入一组面板值：与 setModule 同一个写入口（refresh、核可读、核写权、
   * 只替换这个包的这几个键，别的段与解析不了的旧记录逐字段照抄）。
   */
  setPanelValues(
    packId: string,
    values: Readonly<Record<string, unknown>>,
    now: Date = this.clock.wallNow(),
  ): Record<string, unknown> {
    const keys = Object.keys(values);
    if (keys.length === 0) {
      this.refresh(now);
      this.assertReadable();
      return this.panelValues(packId);
    }
    return this.writeSettings(now, ({ panel }) => {
      const merged = { ...(panel[packId] ?? {}), ...values };
      return { result: { ...merged }, panel: { ...panel, [packId]: merged } };
    });
  }

  /** 删掉一个面板键（恢复默认）；没有可删的时不落盘。 */
  clearPanelValue(packId: string, key: string, now: Date = this.clock.wallNow()): boolean {
    return this.writeSettings(now, ({ panel }) => {
      const current = panel[packId];
      if (current === undefined || !Object.hasOwn(current, key)) return { result: false };
      const merged = { ...current };
      delete merged[key];
      const next = { ...panel };
      if (Object.keys(merged).length === 0) delete next[packId];
      else next[packId] = merged;
      return { result: true, panel: next };
    });
  }

  get(key: string): AuthorizationGrant | undefined {
    return this.entries.get(key);
  }

  /** 是否有仍然有效的常驻授权。级别怎么算由调用方（授权服务）决定。 */
  hasLiveGrant(predicate: (grant: AuthorizationGrant) => boolean, now: Date = this.clock.wallNow()): boolean {
    for (const grant of this.entries.values()) {
      if (!this.isGrantLive(grant, now)) continue;
      if (predicate(grant)) return true;
    }
    return false;
  }

  /** 这条查询是否命中一条有效记录；键是唯一匹配来源。 */
  isAuthorized(parts: GrantKeyParts, now: Date = this.clock.wallNow()): boolean {
    const grant = this.entries.get(authorizationKey(parts));
    return grant !== undefined && this.isGrantLive(grant, now);
  }

  /**
   * 单次授权（C 级）：有效则从台账删除并落盘，返回被焚毁的记录；否则 undefined。
   * 删除是同步的：并发调用不可能拿到同一份授权两次。
   */
  consume(parts: GrantKeyParts, now: Date = this.clock.wallNow()): AuthorizationGrant | undefined {
    this.refresh(now);
    this.assertReadable();
    const key = authorizationKey(parts);
    const grant = this.entries.get(key);
    if (grant === undefined || !this.isGrantLive(grant, now)) return undefined;
    const next = new Map(this.entries);
    next.delete(key);
    this.commit(next);
    return grant;
  }

  /** 记账并落盘；TTL 按级别封顶。 */
  grant(
    parts: GrantKeyParts,
    now: Date = this.clock.wallNow(),
    ttlMs: number = LEVEL_POLICY[parts.level].ttlMs,
  ): AuthorizationGrant {
    this.refresh(now);
    this.assertReadable();
    const capped = Math.min(Math.max(1, ttlMs), LEVEL_POLICY[parts.level].ttlMs);
    const enablementId = this.enablementId();
    const grant: AuthorizationGrant = {
      ...parts,
      key: authorizationKey(parts),
      grantedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + capped).toISOString(),
      ttlMs: capped,
      ...(enablementId === undefined ? {} : { enablementId }),
      grantedAtMonoMs: this.clock.monotonicMs(),
    };
    const next = new Map(this.entries);
    next.set(grant.key, grant);
    this.commit(next);
    return grant;
  }

  /**
   * 一次删掉所有命中谓词的授权（包升级/替换时旧版本授权整体失效）。
   * 没有命中时不落盘；有命中时只写一次，避免逐条撤销留下半套状态。
   */
  revokeWhere(predicate: (grant: AuthorizationGrant) => boolean, now: Date = this.clock.wallNow()): number {
    return this.revokeMatching(predicate, now).removed;
  }

  /** 删掉一条授权；不存在时返回 undefined 且不落盘。 */
  revoke(key: string, now: Date = this.clock.wallNow()): AuthorizationGrant | undefined {
    return this.revokeMatching((grant) => grant.key === key, now).revoked[0];
  }

  /**
   * revoke 与 revokeWhere 的唯一核心：刷新 → 核可读 → 收集命中 → 有命中才一次落盘。
   * 返回被删掉的记录与条数，调用方只决定对外暴露哪一部分。
   */
  private revokeMatching(
    predicate: (grant: AuthorizationGrant) => boolean,
    now: Date,
  ): { readonly removed: number; readonly revoked: AuthorizationGrant[] } {
    this.refresh(now);
    this.assertReadable();
    const next = new Map(this.entries);
    const revoked: AuthorizationGrant[] = [];
    for (const [key, grant] of this.entries) {
      if (!predicate(grant)) continue;
      next.delete(key);
      revoked.push(grant);
    }
    if (revoked.length > 0) this.commit(next);
    return { removed: revoked.length, revoked };
  }

  /**
   * 一条记录是否仍然有效：只看时间。
   * 身份匹配由调用方完成（键查找或谓词），这里不再重复字段比较。
   * - 墙上时钟未到期；
   * - 同一启用期内，单调时钟走过的时长未超过授权时长（防系统时间被拨回）。
   */
  isGrantLive(grant: AuthorizationGrant, now: Date = this.clock.wallNow()): boolean {
    const expires = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expires) || expires <= now.getTime()) return false;
    if (
      grant.enablementId !== undefined &&
      grant.enablementId === this.enablementId() &&
      typeof grant.ttlMs === 'number' &&
      typeof grant.grantedAtMonoMs === 'number'
    ) {
      const elapsed = this.clock.monotonicMs() - grant.grantedAtMonoMs;
      if (elapsed >= grant.ttlMs) return false;
    }
    return true;
  }

  private assertReadable(): void {
    if (this.lastError !== undefined) throw new Error(this.lastError);
  }

  /**
   * 台账落盘也是写点：写权不在本世界时拒绝落盘。
   * 调用前刚跑过 refresh()，内存索引已经按文件重读；这里只挡写入。
   */
  private assertWritable(): void {
    const blocked = this.guard();
    if (blocked !== undefined) throw new Error(`写授权台账被拒：${blocked}`);
  }

  /** 先落盘、后更新内存：守卫拒绝或写盘失败时内存不变。 */
  private commit(next: Map<string, AuthorizationGrant>, modules: Record<string, boolean> = this.modules): void {
    this.assertWritable();
    const integrity = this.integrity;
    const body: Record<string, unknown> = {
      version: 1,
      authorizedTools: [...next.values()].map((grant) =>
        integrity === undefined
          ? grant
          : integrity.sign(grant as unknown as Record<string, unknown>),
      ),
      ...(Object.keys(modules).length === 0 ? {} : { modules }),
      ...(Object.keys(this.panel).length === 0 ? {} : { panel: this.panel }),
    };
    this.sealBody(body);
    writeJsonFile(this.path, body);
    this.onWrite?.();
    this.entries = next;
    this.modules = modules;
  }

  /**
   * 落盘前统一签名：数组记录逐条，modules/panel 逐项，marker 记算法。
   * 已有的坏签名在这里再挡一次（刷新与落盘之间文件可能被换过），
   * 不把被改过的记录重新签成「合法」。
   */
  private sealBody(body: Record<string, unknown>): void {
    const integrity = this.integrity;
    if (integrity === undefined) return;

    const list = body['authorizedTools'];
    if (Array.isArray(list)) {
      const sealed: unknown[] = [];
      for (const item of list) {
        if (!isRecord(item)) {
          sealed.push(item);
          continue;
        }
        const verdict = integrity.verify(item);
        if (verdict === 'invalid') {
          throw new Error(
            integrityError('要写回的授权记录签名不符', '先恢复备份；不要手改 settings.json'),
          );
        }
        if (verdict === 'missing' && this.sawSigned) {
          throw new Error(
            integrityError('要写回的授权记录缺少签名', '先恢复备份；不要手改 settings.json'),
          );
        }
        sealed.push(verdict === 'ok' ? item : integrity.sign(item));
      }
      body['authorizedTools'] = sealed;
    }

    const modules = isRecord(body['modules']) ? body['modules'] : undefined;
    const panel = isRecord(body['panel']) ? body['panel'] : undefined;
    const marker: SettingsIntegrity = { version: 1, algorithm: 'hmac-sha256' };
    if (modules !== undefined) {
      marker.modules = Object.fromEntries(
        Object.entries(modules).map(([key, value]) => [key, integrity.mac({ key, value })]),
      );
    }
    if (panel !== undefined) {
      marker.panel = Object.fromEntries(
        Object.entries(panel).map(([packId, values]) => [
          packId,
          isRecord(values)
            ? Object.fromEntries(
                Object.entries(values).map(([key, value]) => [
                  key,
                  integrity.mac({ packId, key, value }),
                ]),
              )
            : {},
        ]),
      );
    }
    body['integrity'] = marker;
    this.sawSigned = true;
  }
}
