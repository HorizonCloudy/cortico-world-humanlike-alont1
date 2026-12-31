/**
 * 授权台账：键 = 包 id + 包版本 + 工具 id + 范围 + 级别。
 * 设置文件是持久版本，内存里一份索引。
 *
 * 契约（读与写分开，不各判一套）：
 * - `refresh(now)` 重读文件；文件坏/读不了 → 台账为空并记错误（fail-closed）。
 * - 读方法（`list`、`get`、`isAuthorized`、`hasLiveGrant`）只读最近一次
 *   `refresh` 的快照，不隐式重读。
 * - 写方法（`grant`、`revoke`、`consume`、`migratePackGrants`）各自先
 *   `refresh`，再核写权守卫，落盘成功后才更新内存：守卫拒绝或写盘失败时，内存与文件都不变。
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
interface GrantKeyParts {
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

/** 一条要迁到新包版本键下的旧授权；新模块 id 取新包声明。 */
export interface GrantMigrationMove {
  /** 旧记录在台账里的键；执行时按它在刷新后的台账里查找，不拿旧快照覆盖新内容。 */
  readonly oldKey: string;
  /** 新包声明的模块 id；省略时不带模块身份。 */
  readonly newModuleId?: string;
}

/**
 * 一次包迁移的请求：
 * - from 是调用方认定的「当前已安装身份」：台账逐条核对来源记录的包 id 与版本，
 *   不是这个身份的旧键不迁（防调用方拿更旧版本的授权复活到新版本下）；
 * - to 是新身份；
 * - moves 是要保留的旧键（及其新模块 id）；
 * - voidAll 为 true 时不做任何迁移，该包全部记录（含目标版本上的）一律作废。
 */
export interface GrantMigrationRequest {
  readonly from: PackIdentity;
  readonly to: PackIdentity;
  readonly moves: readonly GrantMigrationMove[];
  readonly voidAll?: boolean;
}

/** 一次迁移的结果：迁成功几条、真正作废几条、因目标键已有授权而跳过的几条。 */
export interface PackGrantMigrationResult {
  readonly migrated: number;
  readonly revoked: number;
  /** 旧记录删了，但目标键上已有等价授权：没有真正丢失授权。 */
  readonly skipped: number;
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
interface SettingsIntegrity extends IntegrityMarker {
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
type LedgerWriteGuard = () => string | undefined;

interface LedgerOptions {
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
        if (!isRecord(values)) {
          return integrityError(
            `包 ${packId} 的面板值不是键值表`,
            '恢复备份；或在面板重新保存一次',
          );
        }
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
    // 签名表非空时空值表也要核：把整段清空成 {} 是删条目，不是「没什么可核」。
    const signed = macs === undefined ? 0 : Object.keys(macs).length;
    if (!isRecord(values)) {
      return signed === 0
        ? undefined
        : integrityError(`${what}的签名还在但整段不见了`, '恢复备份；或在面板重新保存一次');
    }
    if (Object.keys(values).length === 0 && signed === 0) return undefined;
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
    this.notifyWrite();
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
    this.notifyWrite();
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
    // 文件还不存在是正常状态（首次写入）：按 ensureSettingsFile 同一份最小骨架建，
    // 保证首次写出的形状读侧（refresh）能过校验；读不了或不是对象才拒绝。
    if (!raw.ok && !raw.missing) {
      throw new Error(`授权台账不可读：${raw.reason}`);
    }
    if (raw.ok && !isRecord(raw.value)) {
      throw new Error('授权台账不可读：设置文件不是对象');
    }
    const body: Record<string, unknown> =
      raw.ok && isRecord(raw.value) ? { ...raw.value } : { version: 1, authorizedTools: [] };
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
    if (change.modules !== undefined) this.modules = change.modules;
    if (change.panel !== undefined) this.panel = change.panel;
    this.notifyWrite();
    return change.result;
  }

  /**
   * 面板逐项停用/启用：只改 modules 段，授权记录原样保留（重新启用不需要再授权）。
   *
   * 授权与模块开关是两段，停用不等于撤销：
   * - 停用不删 authorizedTools，也不动待确认队列；
   * - 重新启用不续期：B 级的范围仍是本次启用期、到期时刻不变（stop/start 后照样失效）；
   *   C 级仍是同一枚单次令牌，执行时只焚毁一次，不会因开关来回而重新发牌。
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
   * 一次写入多个模块开关意愿（#118 同组/依赖确认用）：true/false 写显式值，null 删键回跟随默认。
   * 只调用一次 writeSettings（一次原子落盘），全部键都不变化时不写盘并返回 false。
   */
  setModuleIntents(
    packId: string,
    changes: Readonly<Record<string, boolean | null>>,
    now: Date = this.clock.wallNow(),
  ): boolean {
    return this.writeSettings(now, ({ modules }) => {
      let next: Record<string, boolean> | undefined;
      for (const [panelKey, value] of Object.entries(changes)) {
        const key = moduleSwitchKey(packId, panelKey);
        if (value === null) {
          if (Object.hasOwn(modules, key)) {
            next = next ?? { ...modules };
            delete next[key];
          }
        } else if (modules[key] !== value) {
          next = next ?? { ...modules };
          next[key] = value;
        }
      }
      if (next === undefined) return { result: false };
      return { result: true, modules: next };
    });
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

  /** 删掉一条授权；不存在时返回 undefined 且不落盘。 */
  revoke(key: string, now: Date = this.clock.wallNow()): AuthorizationGrant | undefined {
    return this.revokeMatching((grant) => grant.key === key, now).revoked[0];
  }

  /** revoke 的唯一核心：刷新 → 核可读 → 收集命中 → 有命中才一次落盘。 */
  private revokeMatching(
    predicate: (grant: AuthorizationGrant) => boolean,
    now: Date,
  ): { readonly removed: number; readonly revoked: AuthorizationGrant[] } {
    return this.writeEntries(now, (entries) => {
      const revoked: AuthorizationGrant[] = [];
      for (const [key, grant] of entries) {
        if (!predicate(grant)) continue;
        entries.delete(key);
        revoked.push(grant);
      }
      return { result: { removed: revoked.length, revoked }, changed: revoked.length > 0 };
    });
  }

  /**
   * 授权记录的写入口：刷新 → 核可读 → 在副本上改 → 有变化才一次落盘。
   * mutator 只拿到刷新后的副本；没变化时不写文件，也不动内存快照。
   */
  private writeEntries<T>(
    now: Date,
    mutate: (entries: Map<string, AuthorizationGrant>) => {
      readonly result: T;
      readonly changed: boolean;
    },
  ): T {
    this.refresh(now);
    this.assertReadable();
    const next = new Map(this.entries);
    const { result, changed } = mutate(next);
    if (changed) this.commit(next);
    return result;
  }

  /* ── 包升级的逐条迁移 ─────────────────────────────────────────── */

  /**
   * 升级/替换包时的一次原子迁移（请求形状见 GrantMigrationRequest）：
   * - 先作废该包里不再成立的记录：`from` 版本上不在 moves 里的（B/C、重问、过期……），
   *   以及既不是 `from` 也不是 `to` 的更旧遗留；`to` 版本上已有的记录原样保留。
   *   版本相同时（同版本替换内置包）没有「目标版本原样保留」这一说：全部按 moves 判定。
   * - 再把每条 move 从旧键写到目标键下：`expiresAt`、级别、范围、授予时间与单调锚点
   *   逐字段照抄；模块身份取新包声明（`newModuleId`），不带旧的。
   * - `voidAll: true`（安装/降级/来源回退）不写任何迁移，连目标版本上的记录也作废。
   * - 来源记录必须是 `from` 声明的身份：更旧版本的键即使被调用方写进 moves 也不迁。
   *
   * 只有一次落盘；写权守卫拒绝或写盘失败时抛错，文件与内存都不变。
   * 旧记录若已被 `refresh` 丢弃（过期上限、时钟被拨回、文件损坏），它不会被迁移：
   * 读入判据与迁移判据是同一套，不在这里放宽。
   */
  migratePackGrants(
    request: GrantMigrationRequest,
    now: Date = this.clock.wallNow(),
  ): PackGrantMigrationResult {
    const { from, to } = request;
    if (from.id !== to.id) {
      throw new Error(`迁移的包 id 不一致：${from.id} → ${to.id}`);
    }
    const voidAll = request.voidAll === true;
    return this.writeEntries(now, (entries) => {
      const moves = new Map<string, GrantMigrationMove>();
      for (const move of request.moves) {
        // 同一个旧键重复出现：只认第一次，后面的丢弃。
        if (!moves.has(move.oldKey)) moves.set(move.oldKey, move);
      }

      let removed = 0;
      for (const [key, grant] of entries) {
        if (grant.tool.pack.id !== from.id) continue;
        if (voidAll) {
          entries.delete(key);
          removed += 1;
          continue;
        }
        if (grant.tool.pack.version === from.version) {
          // moves 里写了不继承的级别也不留：它不是合法的迁移来源。
          if (!moves.has(key) || !LEVEL_POLICY[grant.level].survivesRestart) {
            entries.delete(key);
            removed += 1;
          }
          continue;
        }
        // 已经在目标版本上的记录原样保留（版本相同时上面一支已经处理完了）。
        if (grant.tool.pack.version === to.version) continue;
        entries.delete(key);
        removed += 1;
      }

      let migrated = 0;
      let skipped = 0;
      if (!voidAll) {
        for (const [oldKey, move] of moves) {
          const current = entries.get(oldKey);
          // refresh 之后不存在：已过期/被判无效/已被别人撤走，fail-closed 不迁。
          if (current === undefined) continue;
          // 再核一次来源身份：moves 是调用方给的，不能凭它把更旧版本的授权迁上来。
          if (current.tool.pack.id !== from.id || current.tool.pack.version !== from.version) continue;
          // 只迁跨重启仍有效的级别；B/C 不继承（调用方本就不该传，这里再挡一次）。
          if (!LEVEL_POLICY[current.level].survivesRestart) continue;
          const tool: ToolRef = {
            pack: to,
            toolId: current.tool.toolId,
            ...(move.newModuleId === undefined ? {} : { moduleId: move.newModuleId }),
          };
          const parts: GrantKeyParts = { tool, scope: current.scope, level: current.level };
          const key = authorizationKey(parts);
          if (key !== oldKey && entries.has(key)) {
            // 目标键已有记录：不覆盖（它可能是用户后来显式授予的），旧记录删掉。
            entries.delete(oldKey);
            skipped += 1;
            continue;
          }
          if (key !== oldKey) entries.delete(oldKey);
          entries.set(key, {
            ...parts,
            key,
            grantedAt: current.grantedAt,
            expiresAt: current.expiresAt,
            ...(current.ttlMs === undefined ? {} : { ttlMs: current.ttlMs }),
            ...(current.enablementId === undefined ? {} : { enablementId: current.enablementId }),
            ...(current.grantedAtMonoMs === undefined
              ? {}
              : { grantedAtMonoMs: current.grantedAtMonoMs }),
          });
          migrated += 1;
        }
      }

      return {
        // 迁移成功的旧记录不算「作废」：它在目标版本下继续有效；
        // 目标键已有授权而跳过的也不算作废（授权仍在目标键上）。
        result: { migrated, revoked: removed, skipped },
        changed: removed > 0 || migrated > 0 || skipped > 0,
      };
    });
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

  /**
   * 落盘已成功后的基线通知：它失败不能把已提交的事务报成失败。
   * 基线没记上时守卫下次会看到指纹不符并转只读（fail-closed），不回滚已落盘的内容。
   */
  private notifyWrite(): void {
    try {
      this.onWrite?.();
    } catch {
      // 只影响「下次要重建基线」的判断，不影响这笔已经落盘的写入。
    }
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
    this.entries = next;
    this.modules = modules;
    this.notifyWrite();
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
