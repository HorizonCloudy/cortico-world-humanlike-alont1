/**
 * ScopedState：模块状态的按作用域视图。
 *
 * 模块的状态目录本来就只有它自己的命名空间（state.ts）。这一层再加一条：
 * 对**声明为按作用域存**的状态名，读时只放行当前作用域允许的条目，写时把
 * 数据范围与来源标签一起封装落盘；没声明的状态名原样透传（模块自己的多范围档案，
 * 例如 memory 的 index.json）。
 *
 * 封装形状：{ version: 1, scope, sources, value }。
 * - scope：这条数据自己的范围（不是请求范围）；
 * - sources：派生来源标签（记忆、审核、摘要……），导出时能说清依据；
 * - 没有 scope 的旧值按「仅 session、无 subject」映射（不猜），且只读：
 *   下一次写入才会封装成新形状。
 *
 * 判定用共享包的 decideScope（由调用方绑定当轮事实），本文件不另写一套规则。
 */
import type { ScopeAction, ScopeDecision, ScopeDescriptor } from 'humanlike-playbook-schema';
import type { ImplementationState } from './state.ts';
import { isRecord } from './util.ts';

export const SCOPED_STATE_VERSION = 1;

/** 一条按作用域保存的状态。 */
export interface ScopedStateEnvelope {
  readonly version: typeof SCOPED_STATE_VERSION;
  readonly scope: ScopeDescriptor;
  readonly sources: readonly string[];
  readonly value: unknown;
}

export interface ScopedStateOptions {
  readonly state: ImplementationState;
  /** 当前请求范围（当轮事实归一化的结果）。 */
  readonly request: ScopeDescriptor;
  /** 判定器：由壳绑定保留期、墓碑、工作场景、发言人与场景。 */
  readonly decide: (dataScope: ScopeDescriptor, action: ScopeAction) => ScopeDecision;
  /** 哪些状态名按作用域封装；其余原样透传。 */
  readonly declared: ReadonlySet<string>;
}

export class ScopedState implements ImplementationState {
  private readonly options: ScopedStateOptions;

  constructor(options: ScopedStateOptions) {
    this.options = options;
  }

  /** 读取：声明的名字只在当前范围可见时返回值；未声明的名字原样返回。 */
  read(name: string): unknown {
    if (!this.options.declared.has(name)) return this.options.state.read(name);
    const envelope = this.readEnvelope(name);
    if (envelope === undefined) return undefined;
    const decision = this.options.decide(envelope.scope, 'read');
    return decision.allowed ? envelope.value : undefined;
  }

  /** 写入：声明的名字必须通过写判定，并带范围与来源标签封装。 */
  write(name: string, value: unknown): void {
    if (!this.options.declared.has(name)) {
      this.options.state.write(name, value);
      return;
    }
    this.writeScoped(name, this.options.request, value, []);
  }

  /** 显式写一条：数据范围可以与请求范围不同（只会更窄），来源标签随数据保存。 */
  writeScoped(
    name: string,
    dataScope: ScopeDescriptor,
    value: unknown,
    sources: readonly string[],
  ): void {
    if (!this.options.declared.has(name)) throw new Error(`状态 ${name} 没有声明为按作用域保存`);
    const decision = this.options.decide(dataScope, 'write');
    if (!decision.allowed) throw new Error(`按作用域写状态被拒：${decision.reason}`);
    const envelope: ScopedStateEnvelope = {
      version: SCOPED_STATE_VERSION,
      scope: { ...dataScope },
      sources: [...new Set(sources)].sort(),
      value,
    };
    this.options.state.write(name, envelope);
  }

  /** 读取封装（不判可见性；诊断与删除预览用）。坏封装返回 undefined，不当成空值。 */
  readEnvelope(name: string): ScopedStateEnvelope | undefined {
    const raw = this.options.state.read(name);
    if (raw === undefined) return undefined;
    if (!isRecord(raw) || raw['version'] !== SCOPED_STATE_VERSION) return undefined;
    const scope = raw['scope'];
    if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return undefined;
    const value = raw['value'];
    const sources = Array.isArray(raw['sources'])
      ? raw['sources'].filter((item): item is string => typeof item === 'string')
      : [];
    return {
      version: SCOPED_STATE_VERSION,
      scope: scope as ScopeDescriptor,
      sources,
      value,
    };
  }

  /** 删除：只有当前范围能删它时才会真的删（删除判定与读不同，单独过）。 */
  remove(name: string): boolean {
    if (!this.options.declared.has(name)) throw new Error(`状态 ${name} 没有声明为按作用域保存`);
    const envelope = this.readEnvelope(name);
    if (envelope === undefined) return false;
    const decision = this.options.decide(envelope.scope, 'delete');
    if (!decision.allowed) throw new Error(`按作用域删状态被拒：${decision.reason}`);
    const remove = this.options.state.remove;
    if (remove === undefined) throw new Error('当前状态存储不支持删除');
    remove.call(this.options.state, name);
    return true;
  }
}
