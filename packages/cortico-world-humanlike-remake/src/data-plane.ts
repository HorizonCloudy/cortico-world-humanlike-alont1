/**
 * 数据面端口：实现（家族包）与壳之间的作用域、抑制、删除与审计接口。
 *
 * 为什么放在壳里而不是实现里：
 * - 密钥、墓碑台账、回执与主动联系历史都属于壳的命名空间，实现拿不到它们；
 * - 实现只声明「我要读/写/删这份数据，范围是什么」，判定与级联由壳统一做；
 * - 端口是可选注入：直接调用实现的单测可以不提供，实现必须按最小范围降级，
 *   绝不因为端口缺失就放宽。
 */
import type {
  ScopeAction,
  ScopeDecision,
  ScopeDescriptor,
} from 'humanlike-playbook-schema';

/** 一条待比对的数据：id 必有，正文与范围能给就给（HMAC 只进不出）。 */
export interface SuppressionTarget {
  readonly id: string;
  readonly text?: string;
  readonly scope: ScopeDescriptor;
  /**
   * 调用方模块 id。默认包作用域按它只展开到该模块自己的旧家族包
   * （memory 只认 humanlike-memory：corpus 的删除记录压不到 memory 的同文条目）；
   * 缺省时保守起见仍按五个旧家族包各算一份（宁可多挡，不给复活留口子）。
   * 口径单一来源见 tombstones.ts 的 scopeIdentitiesOf。
   */
  readonly module?: string;
}

/**
 * 抑制表端口：墓碑只以 HMAC 形式存在。
 * isSuppressed 只回答「是不是已被删除」；restoreGate 在导入旧备份前必须过。
 */
export interface SuppressionPort {
  isSuppressed(target: SuppressionTarget): boolean;
  /** 恢复闸：不可验证的墓碑（换机/丢密钥）一律拒绝导入。 */
  restoreGate(): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** 面板诊断：条数与密钥来源，不含范围明文。 */
  status?(): {
    readonly count: number;
    readonly unverifiable: number;
    readonly truncated: boolean;
    readonly keyAvailable: boolean;
    readonly keySource: string;
    readonly problem: string | null;
  };
}

/** 一条被删除的数据：正文只用于算 HMAC，不落盘。 */
export interface DeletedRecord {
  readonly id: string;
  readonly text: string;
  readonly scope: ScopeDescriptor;
}

/** 删除级联的输入：删了哪些记录、影响范围与选择器。 */
export interface DeletionRequest {
  readonly records: readonly DeletedRecord[];
  /** 本次删除的范围（用于范围匹配的脱敏）。 */
  readonly scope?: ScopeDescriptor;
  readonly person?: string;
  readonly group?: string;
}

/** 删除预览：不写任何东西，只报会在各处命中多少条。 */
export interface DeletionPreview {
  readonly tombstones: number;
  readonly receipts: number;
  readonly proactiveQueue: number;
  readonly proactiveHistory: number;
  /** 时间规则里按作用域命中的 occurrence 条数（#59；没有时间规则时省略）。 */
  readonly timeOccurrences?: number;
  /** 没有密钥/抑制表不可用时的原因；删除仍会执行，但恢复闸会拦导入。 */
  readonly refusal?: string;
}

/** 删除结果：各段实际处理条数与被拒绝的部分。 */
export interface DeletionReport {
  readonly tombstones: number;
  readonly receipts: number;
  readonly proactiveQueue: number;
  readonly proactiveHistory: number;
  /** 时间规则里按作用域清掉的 occurrence 条数（#59；没有时间规则时省略）。 */
  readonly timeOccurrences?: number;
  readonly refusals: readonly string[];
}

/**
 * 级联里没做完的部分：没有拒绝时返回 undefined。
 * commit 把各段失败折进 refusals 而不抛，调用方必须把它拼进回执，不能当成功。
 */
export function deletionRefusals(report: DeletionReport | void): string | undefined {
  const refusals = report?.refusals ?? [];
  return refusals.length === 0 ? undefined : refusals.join('；');
}

/** 删除端口：记墓碑并级联到回执与主动联系历史（正文脱敏、id/状态保留）。 */
export interface DeletionPort {
  onDelete(request: DeletionRequest): DeletionReport | void;
  /** 预览（可选）：面板「删除预览」用它，不写任何东西。 */
  preview?(request: DeletionRequest): DeletionPreview;
}

/** 导出审计：谁、何时、按什么范围导出了什么（不含正文）。 */
export interface ExportAuditInput {
  readonly scope: ScopeDescriptor;
  readonly sections: readonly { readonly name: string; readonly count: number }[];
  /** 包级导出是否经过二次确认。 */
  readonly confirmedPack: boolean;
  /** 操作者；缺省用端口上的 operator。 */
  readonly operator?: string;
}

export interface ExportAuditPort {
  record(input: ExportAuditInput): void;
  /** 面板只读：最近的审计条目，新的在前。 */
  recent?(limit: number): readonly ExportAuditView[];
}

/** 审计条目的只读形状：与 export-audit.ts 的落盘条目一致（不含正文）。 */
export interface ExportAuditView {
  readonly at: string;
  readonly operator: string;
  readonly scope: ScopeDescriptor;
  readonly sections: readonly { readonly name: string; readonly count: number }[];
  readonly records: number;
  readonly confirmedPack: boolean;
}

/**
 * 数据面端口：一次实现调用绑定一份当轮事实。
 * decide 的顺序与规则只有共享包 decideScope 一处；这里只补齐墓碑与包身份。
 */
export interface DataPlanePort {
  /** 当前挂载包的 id：记录范围里的 pack 根容器。 */
  readonly packId: string;
  /** 操作者（当前发言人；管理面是面板操作者）。 */
  readonly operator: string;
  /**
   * 判定：request 是请求方范围，data 是数据范围。
   * extra 只带数据自己的时间、保留期与待比对的墓碑；墓碑命中由端口自己处理。
   */
  decide(
    request: ScopeDescriptor,
    data: ScopeDescriptor,
    action: ScopeAction,
    extra?: {
      readonly dataAt?: number;
      readonly retentionDays?: number;
      /** 给了就查抑制表：被压制的数据在判定第一步就拒绝。 */
      readonly tombstone?: SuppressionTarget;
      /** 数据是包级：只按包隔离（pulse/mind/feeling/voice 的包级状态）。 */
      readonly packLevel?: boolean;
    },
  ): ScopeDecision;
  readonly suppression?: SuppressionPort;
  readonly deletion?: DeletionPort;
  readonly audit?: ExportAuditPort;
}
