/**
 * 数据作用域：五个词、组合规则、判定、派生交集与导出清单。
 *
 * 五个词（本文件是唯一定义处，别处不许各写一套）：
 * - pack：根容器。任何数据都先属于一个包；跨包一律不可见。
 * - group / private：谈话位置（location）。群聊是 group:<群 id>，私聊是 private:<人 id>。
 * - session：位置下的叶子会话。同一位置可以有多个会话；位置级数据（没有 session）
 *   在该位置的所有会话里可见，叶子数据只在它自己的会话里可见。
 * - person：主体轴（subject）。它回答「这是谁的数据」，与「在哪段谈话里」正交。
 *   单独出现（没有 location 也没有 session）只用于管理面（面板/导出）。
 *
 * 组合规则（validateScope）：
 * - 至多一个 location、至多一个 subject（结构上就只能有一个）；
 * - private + subject 必须是同一个 id（私聊里的人是通道的那个人，不是别人）；
 * - group + subject：这个人只在该群可见（由 decideScope 的位置匹配保证）；
 * - session + subject：这个人只在该会话可见（同上）；
 * - person 单独：只在管理面（plane=management）合法。
 *
 * 默认最小：缺省字段就是最窄的范围；扩大只能由用户显式选择或逐次授权，
 * 本模块只做判定，不提供「自动放宽」的入口。
 *
 * senderKey 的 group:/private: 前缀是产生方约定，不是宿主契约：
 * 解析失败时调用方必须回退成「仅 session、无 subject」，绝不猜（见壳的 scope.ts）。
 *
 * 纯函数：不读环境、不写盘、不依赖宿主。
 */

/** 五个作用域词；pack 是根，group/private 是位置，session 是叶子，person 是主体。 */
export const SCOPE_SPACES = ['pack', 'group', 'private', 'session', 'person'] as const;
export type ScopeSpace = (typeof SCOPE_SPACES)[number];

/** 谈话位置的两种正规形状。 */
export const SCOPE_LOCATION_KINDS = ['group', 'private'] as const;
export type ScopeLocationKind = (typeof SCOPE_LOCATION_KINDS)[number];

export interface ScopeLocation {
  readonly kind: ScopeLocationKind;
  readonly id: string;
}

/** 一个作用域描述：pack 必填，其余按需收窄。 */
export interface ScopeDescriptor {
  readonly pack: string;
  readonly location?: ScopeLocation;
  readonly session?: string;
  readonly subject?: string;
}

/** 判定所在的平面：谈话面（有当轮上下文）或管理面（面板/导出，只有显式参数）。 */
export type ScopePlane = 'conversation' | 'management';

/**
 * 作用域 id 的字符集：非空、最长 128、不含空白、斜杠、反斜杠与控制字符。
 * 各来源的 id（群号、账号、会话键）本来就各不相同，这里只约束「能安全拼进键与路径」。
 */
export const SCOPE_ID_PATTERN = /^[^\s/\\\u0000-\u001f\u007f]{1,128}$/;

export function isScopeId(value: unknown): value is string {
  return typeof value === 'string' && SCOPE_ID_PATTERN.test(value);
}

export function isScopeLocationKind(value: unknown): value is ScopeLocationKind {
  return typeof value === 'string' && (SCOPE_LOCATION_KINDS as readonly string[]).includes(value);
}

export function isScopeLocation(value: unknown): value is ScopeLocation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isScopeLocationKind(record['kind']) && isScopeId(record['id']);
}

/** 构造一个位置；非法 id 直接抛错，不产生半截键。 */
export function scopeLocation(kind: ScopeLocationKind, id: string): ScopeLocation {
  if (!isScopeId(id)) throw new Error(`作用域位置 id 不合法：${JSON.stringify(id)}`);
  return { kind, id };
}

/* ── 组合规则 ─────────────────────────────────────────────────── */

export interface ScopeValidationOptions {
  /** 所在平面；缺省按谈话面。管理面允许 person 单独出现。 */
  readonly plane?: ScopePlane;
}

/**
 * 组合规则校验：返回全部问题（空数组表示合法）。
 * 不猜：字段缺失是合法的（最小范围），字段存在但不合法才报错。
 */
export function scopeProblems(
  scope: ScopeDescriptor,
  options: ScopeValidationOptions = {},
): string[] {
  const problems: string[] = [];
  if (!isScopeId(scope.pack)) problems.push(`pack 不合法：${JSON.stringify(scope.pack)}`);
  if (scope.location !== undefined && !isScopeLocation(scope.location)) {
    problems.push(`location 不合法：${JSON.stringify(scope.location)}（须为 group/private + 合法 id）`);
  }
  if (scope.session !== undefined && !isScopeId(scope.session)) {
    problems.push(`session 不合法：${JSON.stringify(scope.session)}`);
  }
  if (scope.subject !== undefined && !isScopeId(scope.subject)) {
    problems.push(`subject 不合法：${JSON.stringify(scope.subject)}`);
  }
  if (problems.length > 0) return problems;
  const location = scope.location;
  const subject = scope.subject;
  if (location?.kind === 'private' && subject !== undefined && subject !== location.id) {
    problems.push(
      `private 位置与 subject 必须是同一个人：位置是 ${location.id}，主体是 ${subject}`,
    );
  }
  if (
    subject !== undefined &&
    location === undefined &&
    scope.session === undefined &&
    (options.plane ?? 'conversation') !== 'management'
  ) {
    problems.push('person 单独出现只用于管理面：谈话面必须带 location 或 session');
  }
  return problems;
}

export function isValidScope(
  scope: ScopeDescriptor,
  options: ScopeValidationOptions = {},
): boolean {
  return scopeProblems(scope, options).length === 0;
}

/* ── 格式化与解析 ─────────────────────────────────────────────── */

/**
 * 正规格式：`pack:<pack>[/group:<id>|/private:<id>][/session:<id>][/subject:<id>]`。
 * 顺序固定，缺省段省略；id 不允许含斜杠（SCOPE_ID_PATTERN）。
 */
export function formatScope(scope: ScopeDescriptor): string {
  const parts = [`pack:${scope.pack}`];
  if (scope.location !== undefined) parts.push(`${scope.location.kind}:${scope.location.id}`);
  if (scope.session !== undefined) parts.push(`session:${scope.session}`);
  if (scope.subject !== undefined) parts.push(`subject:${scope.subject}`);
  return parts.join('/');
}

export type ScopeParseResult =
  | { readonly ok: true; readonly scope: ScopeDescriptor }
  | { readonly ok: false; readonly reason: string };

/** 按正规格式解析字符串；重复段、未知段、空 id 一律拒绝，不猜。 */
export function parseScopeText(text: string): ScopeParseResult {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, reason: '作用域文本是空的' };
  const segments = trimmed.split('/');
  let pack: string | undefined;
  let location: ScopeLocation | undefined;
  let session: string | undefined;
  let subject: string | undefined;
  for (const segment of segments) {
    const colon = segment.indexOf(':');
    if (colon <= 0) return { ok: false, reason: `作用域段没有前缀：${JSON.stringify(segment)}` };
    const prefix = segment.slice(0, colon);
    const id = segment.slice(colon + 1);
    if (!isScopeId(id)) return { ok: false, reason: `作用域段 id 不合法：${JSON.stringify(segment)}` };
    switch (prefix) {
      case 'pack':
        if (pack !== undefined) return { ok: false, reason: 'pack 段重复' };
        pack = id;
        break;
      case 'group':
      case 'private':
        if (location !== undefined) return { ok: false, reason: 'location 段重复（至多一个）' };
        location = { kind: prefix, id };
        break;
      case 'session':
        if (session !== undefined) return { ok: false, reason: 'session 段重复' };
        session = id;
        break;
      case 'subject':
        if (subject !== undefined) return { ok: false, reason: 'subject 段重复' };
        subject = id;
        break;
      default:
        return { ok: false, reason: `未知的作用域段：${prefix}` };
    }
  }
  if (pack === undefined) return { ok: false, reason: '缺少 pack 段（作用域的根容器）' };
  const scope: ScopeDescriptor = {
    pack,
    ...(location === undefined ? {} : { location }),
    ...(session === undefined ? {} : { session }),
    ...(subject === undefined ? {} : { subject }),
  };
  const problems = scopeProblems(scope, { plane: 'management' });
  return problems.length > 0 ? { ok: false, reason: problems.join('；') } : { ok: true, scope };
}

/** 对象形状的解析：未知字段拒绝，字段类型逐项校验，不静默忽略。 */
export function parseScopeObject(value: unknown): ScopeParseResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: '作用域必须是对象或正规格式字符串' };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (!['pack', 'location', 'session', 'subject'].includes(key)) {
      return { ok: false, reason: `作用域不支持字段 ${key}` };
    }
  }
  const pack = record['pack'];
  if (!isScopeId(pack)) return { ok: false, reason: 'pack 必须是非空字符串' };
  const rawLocation = record['location'];
  let location: ScopeLocation | undefined;
  if (rawLocation !== undefined) {
    if (!isScopeLocation(rawLocation)) {
      return { ok: false, reason: 'location 必须是 {kind: group|private, id: 非空字符串}' };
    }
    location = { kind: rawLocation.kind, id: rawLocation.id };
  }
  const session = record['session'];
  if (session !== undefined && !isScopeId(session)) {
    return { ok: false, reason: 'session 必须是非空字符串' };
  }
  const subject = record['subject'];
  if (subject !== undefined && !isScopeId(subject)) {
    return { ok: false, reason: 'subject 必须是非空字符串' };
  }
  const scope: ScopeDescriptor = {
    pack,
    ...(location === undefined ? {} : { location }),
    ...(session === undefined ? {} : { session }),
    ...(subject === undefined ? {} : { subject }),
  };
  const problems = scopeProblems(scope, { plane: 'management' });
  return problems.length > 0 ? { ok: false, reason: problems.join('；') } : { ok: true, scope };
}

/** 统一入口：字符串走正规格式，对象走字段解析。 */
export function parseScope(value: unknown): ScopeParseResult {
  return typeof value === 'string' ? parseScopeText(value) : parseScopeObject(value);
}

/* ── 去掉 pack 的轴：记录里只存「位置/会话/主体」，pack 由运行期补 ── */

export type ScopeAxes = Omit<ScopeDescriptor, 'pack'>;

/** 取出 pack 之外的轴（存储用；pack 由运行期按当前包补）。 */
export function scopeAxesOf(scope: ScopeDescriptor): ScopeAxes {
  return {
    ...(scope.location === undefined ? {} : { location: { ...scope.location } }),
    ...(scope.session === undefined ? {} : { session: scope.session }),
    ...(scope.subject === undefined ? {} : { subject: scope.subject }),
  };
}

/** 把轴补回一个完整的描述符。 */
export function scopeWithPack(pack: string, axes: ScopeAxes): ScopeDescriptor {
  return { pack, ...scopeAxesOf({ pack, ...axes }) };
}

/** 解析存储里的轴：未知字段拒绝，组合规则照常校验（pack 用占位值）。 */
export function parseScopeAxes(
  value: unknown,
): { readonly ok: true; readonly axes: ScopeAxes } | { readonly ok: false; readonly reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: '作用域轴必须是对象' };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (!['location', 'session', 'subject'].includes(key)) {
      return { ok: false, reason: `作用域轴不支持字段 ${key}` };
    }
  }
  const parsed = parseScopeObject({ pack: 'validation', ...record });
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return { ok: true, axes: scopeAxesOf(parsed.scope) };
}

/* ── 判定 ─────────────────────────────────────────────────────── */

export type ScopeAction = 'read' | 'write' | 'delete' | 'export';

/** 判定规则名：拒绝时告诉调用方是哪一层挡下的。 */
export type ScopeRule = 'retention' | 'tombstone' | 'pack' | 'work' | 'location' | 'subject' | 'scene';

export type ScopeDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly rule: ScopeRule; readonly reason: string };

const ALLOW: ScopeDecision = { allowed: true };

const deny = (rule: ScopeRule, reason: string): ScopeDecision => ({ allowed: false, rule, reason });

/** 场景词与壳的注入场景同名；quiet 只用于读/导出，不拦显式写与删。 */
export type ScopeScene = 'default' | 'group' | 'private' | 'quiet';

export interface ScopeDecisionFacts {
  readonly action: ScopeAction;
  readonly now: number;
  /** 数据的时刻与保留天数：给了就按保留期判（写不受保留期限制）。 */
  readonly dataAt?: number;
  readonly retentionDays?: number;
  /** 数据已被墓碑压制：任何动作都不再放行（防复活）。 */
  readonly tombstoned?: boolean;
  /** 工作/技术场景：只允许群级、无 subject。 */
  readonly workScene?: boolean;
  /**
   * 数据是包级（没有位置/会话/主体）：只按包隔离。
   * 位置、主体与场景规则都不适用（包级数据不是任何人的私人数据）。
   */
  readonly packLevel?: boolean;
  /** 当前会话实际发言的人；谈话面必给，空集表示无法确定。 */
  readonly speakers?: ReadonlySet<string>;
  readonly scene?: ScopeScene;
  readonly plane?: ScopePlane;
}

/** 一天毫秒数：与壳里的同名常量同值，但这是共享包的独立常数（不跨包引实现）。 */
const DAY_MS = 86_400_000;

/** 位置匹配：请求范围必须能完整覆盖数据位置（同 kind 同 id）。 */
function locationMatches(data: ScopeDescriptor, request: ScopeDescriptor): boolean {
  if (request.location === undefined) return true;
  const wanted = request.location;
  if (data.location === undefined) return false;
  return data.location.kind === wanted.kind && data.location.id === wanted.id;
}

/** 有效主体：private 位置隐含主体就是通道里的人（字段没写也不猜别人）。 */
export function effectiveSubject(scope: ScopeDescriptor): string | undefined {
  if (scope.subject !== undefined) return scope.subject;
  return scope.location?.kind === 'private' ? scope.location.id : undefined;
}

/**
 * 判定的一步：哪条规则、哪项检查、结果与原因。
 * status 的含义：pass 通过；deny 拒绝（判定到此为止）；stop 不再适用后续规则（仍放行）；
 * skip 这一步不适用于本次判定（不改变结论）。
 */
export interface ScopeStep {
  readonly rule: ScopeRule
  readonly check: string
  readonly status: 'pass' | 'deny' | 'stop' | 'skip'
  readonly reason?: string
  /**
   * reason 里嵌着的标识（人 / 会话 / 群）。判定回执原样用它，
   * 诊断渲染前按这些值逐条脱敏，不靠猜字符串。
   */
  readonly ids?: readonly string[]
}

/**
 * 判定：按固定顺序逐层收窄，第一个拒绝就返回。
 * 1 保留期 / 墓碑 → 2 pack（→ 包级数据到此为止）→ 3 工作收窄 → 4 group/private/session 匹配
 * → 5 subject ∈ 当前发言人 → 6 场景。
 *
 * data 是数据自己的范围，request 是请求方（当前会话或管理面参数）的范围。
 * 顺序是契约的一部分：先否掉过期/已删的，再谈包与身份，避免把别人的数据拿来判身份。
 *
 * 本函数是判定的唯一实现；decideScope 只取第一步拒绝，行为调试器读同一份步骤。
 */
export function scopeSteps(
  data: ScopeDescriptor,
  request: ScopeDescriptor,
  facts: ScopeDecisionFacts,
): ScopeStep[] {
  const plane = facts.plane ?? 'conversation';
  const steps: ScopeStep[] = [];
  const add = (
    rule: ScopeRule,
    check: string,
    status: ScopeStep['status'],
    reason?: string,
    ids?: readonly string[],
  ): void => {
    steps.push({
      rule,
      check,
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(ids === undefined || ids.length === 0 ? {} : { ids }),
    });
  };

  // 1 保留期 / 墓碑
  if (facts.tombstoned === true) {
    add('tombstone', 'tombstone', 'deny', '这条数据已被删除（墓碑压制），任何读写都不再放行');
    return steps;
  }
  add('tombstone', 'tombstone', 'pass');
  if (
    facts.action !== 'write' &&
    facts.dataAt !== undefined &&
    facts.retentionDays !== undefined &&
    facts.dataAt < facts.now - facts.retentionDays * DAY_MS
  ) {
    add('retention', 'retention', 'deny', `超过保留期 ${facts.retentionDays} 天，不可见也不可导出`);
    return steps;
  }
  add(
    'retention',
    'retention',
    'pass',
    facts.action === 'write' ? '写不受保留期限制' : undefined,
  );

  // 2 pack：跨包一律不可见，管理面也一样。
  if (data.pack !== request.pack) {
    add('pack', 'pack', 'deny', `包不同：数据属于 ${data.pack}，请求来自 ${request.pack}`);
    return steps;
  }
  add('pack', 'pack', 'pass');

  // 2b 包级数据：只按包隔离。没有位置可匹配，也没有主体可冒充。
  if (facts.packLevel === true) {
    add('pack', 'packLevel', 'stop', '包级数据只按包隔离：位置、主体与场景规则不适用');
    return steps;
  }
  add('pack', 'packLevel', 'skip', '不是包级数据');

  // 3 工作场景收窄：只允许群级、无主体的数据。
  // 请求里带着当前发言人（subject）是正常的谈话事实，不因此拒绝；
  // 拒绝的是「数据本身按人或按私聊位置」。私聊内容与按人记录都在这里被挡住。
  if (facts.workScene === true) {
    if (data.subject !== undefined) {
      add('work', 'work.subject', 'deny', '工作场景不读私人（按人）数据：这里只提供群级内容');
      return steps;
    }
    if (data.location?.kind === 'private') {
      add('work', 'work.location', 'deny', '工作场景只在群级范围里工作：私聊位置一律不可见');
      return steps;
    }
    add('work', 'work', 'pass', '工作场景：只收群级、无主体数据');
  } else {
    add('work', 'work', 'skip', '不是工作场景');
  }

  // 4 位置与会话匹配。group G → group H、private → group 都在这里被否。
  if (request.location !== undefined) {
    if (!locationMatches(data, request)) {
      add('location', 'location.match', 'deny', '谈话位置不一致：数据只属于它自己的群或私聊');
      return steps;
    }
    add('location', 'location.match', 'pass');
    if (data.session !== undefined && data.session !== request.session) {
      add('location', 'location.session', 'deny', '会话不一致：叶子会话的数据只在它自己的会话里可见');
      return steps;
    }
    add(
      'location',
      'location.session',
      data.session === undefined ? 'skip' : 'pass',
      data.session === undefined ? '数据不是叶子会话数据' : undefined,
    );
  } else if (request.session !== undefined) {
    // 请求只有会话（旧口径或未知前缀）：只认同一片叶子，不拿它去匹配群/私聊位置的数据。
    if (data.location !== undefined) {
      add('location', 'location.noLocation', 'deny', '请求只有会话、数据带位置：无法确认是同一处谈话，不猜');
      return steps;
    }
    add('location', 'location.noLocation', 'pass');
    if (data.session !== request.session) {
      add('location', 'location.session', 'deny', '会话不一致');
      return steps;
    }
    add('location', 'location.session', 'pass');
  } else if (plane !== 'management') {
    add('location', 'location.request', 'deny', '请求没有位置也没有会话：无法确定范围，不猜');
    return steps;
  } else {
    add('location', 'location.request', 'skip', '管理面：请求只按显式参数判定');
  }

  // 5 主体：数据的主体必须就是当前发言的人；P → Q 永远不允许。
  const dataSubject = effectiveSubject(data);
  const requestSubject = effectiveSubject(request);
  if (dataSubject !== undefined && requestSubject !== undefined && dataSubject !== requestSubject) {
    add(
      'subject',
      'subject.mismatch',
      'deny',
      `主体不一致：数据属于 ${dataSubject}，请求者是 ${requestSubject}`,
      [dataSubject, requestSubject],
    );
    return steps;
  }
  add('subject', 'subject.mismatch', 'pass');
  if (plane === 'conversation') {
    const speakers = facts.speakers ?? new Set<string>();
    if (dataSubject !== undefined && !speakers.has(dataSubject)) {
      add('subject', 'subject.dataSpeaker', 'deny', `数据主体 ${dataSubject} 不是当前发言人，不读他人数据`, [dataSubject]);
      return steps;
    }
    if (requestSubject !== undefined && !speakers.has(requestSubject)) {
      add('subject', 'subject.requestSpeaker', 'deny', `请求主体 ${requestSubject} 不是当前发言人，不冒充他人`, [requestSubject]);
      return steps;
    }
    add('subject', 'subject.speakers', 'pass');
  } else {
    add('subject', 'subject.speakers', 'skip', '管理面不核对当前发言人');
  }

  // 6 场景：只收窄读与导出；显式写/删由授权管，不由注入场景管。
  if (facts.action === 'read' || facts.action === 'export') {
    const scene = facts.scene ?? 'default';
    if (scene === 'quiet') {
      add('scene', 'scene.quiet', 'deny', '安静场景不注入、不导出');
      return steps;
    }
    add('scene', 'scene.quiet', 'pass');
    if (scene === 'group' && request.location?.kind !== 'group') {
      add('scene', 'scene.group', 'deny', '群聊场景只允许群级范围');
      return steps;
    }
    add('scene', 'scene.group', 'pass');
    if (scene === 'private' && request.location?.kind !== 'private') {
      add('scene', 'scene.private', 'deny', '私聊场景只允许私聊范围');
      return steps;
    }
    add('scene', 'scene.private', 'pass');
    if (scene === 'private' && facts.workScene === true) {
      add('scene', 'scene.work', 'deny', '工作场景没有私聊注入');
      return steps;
    }
    add('scene', 'scene.work', 'pass');
  } else {
    add('scene', 'scene', 'skip', '写与删不由注入场景判定');
  }

  return steps;
}

/** 判定：取步骤里第一个拒绝；没有就放行。 */
export function decideScope(
  data: ScopeDescriptor,
  request: ScopeDescriptor,
  facts: ScopeDecisionFacts,
): ScopeDecision {
  const denied = scopeSteps(data, request, facts).find((step) => step.status === 'deny');
  if (denied === undefined) return ALLOW;
  return deny(denied.rule, denied.reason ?? '');
}

/** 只要布尔结果的调用方用这一份；判定仍只有 decideScope 一处。 */
export function scopeAllows(
  data: ScopeDescriptor,
  request: ScopeDescriptor,
  facts: ScopeDecisionFacts,
): boolean {
  return decideScope(data, request, facts).allowed;
}

/* ── 派生范围：交集，只收窄不变宽 ─────────────────────────────── */

/** 带来源标签的一份范围：派生数据保留每个来源，导出时能说清依据。 */
export interface ScopeSourceTag {
  readonly source: string;
  readonly scope: ScopeDescriptor;
}

export type ScopeIntersection =
  | {
      readonly ok: true;
      readonly scope: ScopeDescriptor;
      readonly sources: readonly ScopeSourceTag[];
    }
  | {
      readonly ok: false;
      readonly field: 'pack' | 'location' | 'session' | 'subject';
      readonly values: readonly string[];
      readonly sources: readonly ScopeSourceTag[];
      readonly reason: string;
    };

/**
 * 派生范围 = 各来源范围的最严交集。
 *
 * 规则是「只会更窄」：某个字段只有一方给出时取它（更窄），双方都给出且不同时
 * 直接冲突，绝不挑一个或放宽成 pack 级。聚合、摘要、编码都只能调用它，
 * 不得自己拼一个更宽的范围。
 */
export function intersectScopes(inputs: readonly ScopeSourceTag[]): ScopeIntersection {
  if (inputs.length === 0) {
    return {
      ok: false,
      field: 'pack',
      values: [],
      sources: [],
      reason: '没有任何来源范围：不能凭空派生',
    };
  }
  const sources = [...inputs];
  const pack = sources[0]!.scope.pack;
  for (const item of sources) {
    if (item.scope.pack !== pack) {
      return {
        ok: false,
        field: 'pack',
        values: [...new Set(sources.map((entry) => entry.scope.pack))].sort(),
        sources,
        reason: '来源属于不同的包：派生范围不能跨包',
      };
    }
  }
  const conflict = (
    field: 'location' | 'session' | 'subject',
    values: readonly string[],
    reason: string,
  ): ScopeIntersection => ({ ok: false, field, values: [...values].sort(), sources, reason });

  // location：所有给出位置的来源必须一致；只有一方给出时取它（更窄）。
  const locations = sources.filter((item) => item.scope.location !== undefined);
  let location: ScopeLocation | undefined;
  if (locations.length > 0) {
    const first = locations[0]!.scope.location!;
    for (const item of locations.slice(1)) {
      const other = item.scope.location!;
      if (other.kind !== first.kind || other.id !== first.id) {
        return conflict(
          'location',
          locations.map((entry) => `${entry.scope.location!.kind}:${entry.scope.location!.id}`),
          '来源的谈话位置不同：派生不能把两个位置并成一个，也不能挑一个',
        );
      }
    }
    location = { kind: first.kind, id: first.id };
  }

  // session：同上；不同会话不能合并。
  const sessions = sources
    .filter((item) => item.scope.session !== undefined)
    .map((item) => item.scope.session!);
  const uniqueSessions = [...new Set(sessions)];
  if (uniqueSessions.length > 1) {
    return conflict('session', uniqueSessions, '来源的会话不同：派生不能跨会话');
  }
  const session = uniqueSessions[0];

  // subject：同上；换一个人永远不允许。
  const subjects = sources
    .filter((item) => item.scope.subject !== undefined)
    .map((item) => item.scope.subject!);
  const uniqueSubjects = [...new Set(subjects)];
  if (uniqueSubjects.length > 1) {
    return conflict('subject', uniqueSubjects, '来源的主体不同：派生不能换一个人');
  }
  const subject = uniqueSubjects[0];

  const scope: ScopeDescriptor = {
    pack,
    ...(location === undefined ? {} : { location }),
    ...(session === undefined ? {} : { session }),
    ...(subject === undefined ? {} : { subject }),
  };
  const problems = scopeProblems(scope, { plane: 'management' });
  if (problems.length > 0) {
    return {
      ok: false,
      field: 'subject',
      values: scope.subject === undefined ? [] : [scope.subject],
      sources,
      reason: problems.join('；'),
    };
  }
  return { ok: true, scope, sources };
}

/**
 * inner 是否被 outer 完整覆盖（inner 不比 outer 宽）。
 * 导出段、派生数据、面板检查都用这一条：任何一个 outer 收窄过的字段，
 * inner 都必须同样收窄且取同一个值。
 */
export function scopeWithin(inner: ScopeDescriptor, outer: ScopeDescriptor): boolean {
  if (inner.pack !== outer.pack) return false;
  if (outer.location !== undefined) {
    if (
      inner.location === undefined ||
      inner.location.kind !== outer.location.kind ||
      inner.location.id !== outer.location.id
    ) {
      return false;
    }
  }
  if (outer.session !== undefined && inner.session !== outer.session) return false;
  if (outer.subject !== undefined) {
    const innerSubject = effectiveSubject(inner);
    if (innerSubject !== outer.subject) return false;
  }
  return true;
}

/* ── 导出清单 ─────────────────────────────────────────────────── */

export const SCOPE_EXPORT_FORMAT = 'humanlike-scope-export';
export const SCOPE_EXPORT_VERSION = 1;

/** 导出清单的一段：名字、该段自己的（更窄的）范围与条数。 */
export interface ScopeExportSection {
  readonly name: string;
  readonly scope: ScopeDescriptor;
  readonly count: number;
}

/**
 * 导出清单：谁、何时、按哪个范围导出了哪些段。
 * 清单不含正文；正文由各段自己按范围裁剪。
 */
export interface ScopeExportManifest {
  readonly format: typeof SCOPE_EXPORT_FORMAT;
  readonly version: typeof SCOPE_EXPORT_VERSION;
  readonly exportedAt: string;
  /** 操作者身份：面板导出是面板操作者，工具导出是当前发言人。 */
  readonly operator: string;
  /** 操作者所在的包；与 scope.pack 不同则拒绝（不跨包导出）。 */
  readonly operatorPack: string;
  /** 本次导出的上限范围；每段都必须被它覆盖。 */
  readonly scope: ScopeDescriptor;
  readonly sections: readonly ScopeExportSection[];
}

export interface ScopeExportManifestInput {
  readonly now: number;
  readonly operator: string;
  readonly operatorPack: string;
  readonly scope: ScopeDescriptor;
  readonly sections: readonly ScopeExportSection[];
}

export type ScopeExportManifestResult =
  | { readonly ok: true; readonly manifest: ScopeExportManifest }
  | { readonly ok: false; readonly reason: string };

/**
 * 构造导出清单：先校验上限范围与操作者包，再逐段核「不得变宽」。
 * 段范围比上限窄是正常的（例如导出里的一段只有某个会话的记忆）；
 * 段范围比上限宽（多一个位置、少一个 subject 限制）则整份拒绝。
 */
export function buildScopeExportManifest(input: ScopeExportManifestInput): ScopeExportManifestResult {
  const problems = scopeProblems(input.scope, { plane: 'management' });
  if (problems.length > 0) return { ok: false, reason: problems.join('；') };
  if (!isScopeId(input.operator)) return { ok: false, reason: '操作者必须是非空 id' };
  if (input.operatorPack !== input.scope.pack) {
    return {
      ok: false,
      reason: `操作者属于包 ${input.operatorPack}，导出范围是 ${input.scope.pack}：不跨包导出`,
    };
  }
  const names = new Set<string>();
  for (const section of input.sections) {
    if (!isScopeId(section.name)) return { ok: false, reason: `段名不合法：${JSON.stringify(section.name)}` };
    if (names.has(section.name)) return { ok: false, reason: `段名重复：${section.name}` };
    names.add(section.name);
    if (!Number.isSafeInteger(section.count) || section.count < 0) {
      return { ok: false, reason: `段 ${section.name} 的条数必须是非负整数` };
    }
    const sectionProblems = scopeProblems(section.scope, { plane: 'management' });
    if (sectionProblems.length > 0) {
      return { ok: false, reason: `段 ${section.name}：${sectionProblems.join('；')}` };
    }
    if (!scopeWithin(section.scope, input.scope)) {
      return {
        ok: false,
        reason: `段 ${section.name} 的范围 ${formatScope(section.scope)} 比导出上限 ${formatScope(input.scope)} 宽：导出不得变宽`,
      };
    }
  }
  return {
    ok: true,
    manifest: {
      format: SCOPE_EXPORT_FORMAT,
      version: SCOPE_EXPORT_VERSION,
      exportedAt: new Date(input.now).toISOString(),
      operator: input.operator,
      operatorPack: input.operatorPack,
      scope: input.scope,
      sections: input.sections.map((section) => ({ ...section, scope: { ...section.scope } })),
    },
  };
}

/** 读回一份导出清单；格式、版本、字段与「段不得变宽」逐项核对。 */
export function parseScopeExportManifest(value: unknown): ScopeExportManifestResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: '导出清单必须是对象' };
  }
  const record = value as Record<string, unknown>;
  if (record['format'] !== SCOPE_EXPORT_FORMAT) {
    return { ok: false, reason: `导出清单 format 不是 ${SCOPE_EXPORT_FORMAT}` };
  }
  if (record['version'] !== SCOPE_EXPORT_VERSION) {
    return { ok: false, reason: `导出清单 version 不受支持：${String(record['version'])}` };
  }
  const exportedAt = record['exportedAt'];
  if (typeof exportedAt !== 'string' || !Number.isFinite(Date.parse(exportedAt))) {
    return { ok: false, reason: '导出清单 exportedAt 不是合法时间' };
  }
  const operator = record['operator'];
  const operatorPack = record['operatorPack'];
  if (!isScopeId(operator)) return { ok: false, reason: '导出清单 operator 不合法' };
  if (!isScopeId(operatorPack)) return { ok: false, reason: '导出清单 operatorPack 不合法' };
  const parsedScope = parseScope(record['scope']);
  if (!parsedScope.ok) return { ok: false, reason: `导出清单 scope：${parsedScope.reason}` };
  const rawSections = record['sections'];
  if (!Array.isArray(rawSections)) return { ok: false, reason: '导出清单 sections 必须是数组' };
  const sections: ScopeExportSection[] = [];
  for (const item of rawSections) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: '导出清单的段必须是对象' };
    }
    const section = item as Record<string, unknown>;
    const name = section['name'];
    const count = section['count'];
    if (!isScopeId(name)) return { ok: false, reason: '导出段的 name 不合法' };
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      return { ok: false, reason: `导出段 ${name} 的 count 必须是非负整数` };
    }
    const sectionScope = parseScope(section['scope']);
    if (!sectionScope.ok) return { ok: false, reason: `导出段 ${name} 的 scope：${sectionScope.reason}` };
    sections.push({ name, scope: sectionScope.scope, count });
  }
  const rebuilt = buildScopeExportManifest({
    now: Date.parse(exportedAt),
    operator,
    operatorPack,
    scope: parsedScope.scope,
    sections,
  });
  if (!rebuilt.ok) return rebuilt;
  return { ok: true, manifest: { ...rebuilt.manifest, exportedAt } };
}

/* ── 展示 ─────────────────────────────────────────────────────── */

/** 给人看的一行范围名：群/私聊/会话/主体分段，不出现内部编码。 */
export function scopeLabel(scope: ScopeDescriptor): string {
  const parts = [`包 ${scope.pack}`];
  if (scope.location !== undefined) {
    parts.push(`${scope.location.kind === 'group' ? '群' : '私聊'} ${scope.location.id}`);
  }
  if (scope.session !== undefined) parts.push(`会话 ${scope.session}`);
  if (scope.subject !== undefined) parts.push(`主体 ${scope.subject}`);
  return parts.join(' · ');
}
