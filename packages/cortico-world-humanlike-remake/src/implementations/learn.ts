/**
 * 学到的词（learn）预审实现：本地笔记与外部查询严格分开。
 *
 * 从旧 src/modules/learn 移植的核心语义（不 import 根 src）：
 * - 搜到的只是材料，不是结论；真正留下的是她自己提炼过的笔记（kind/key/meaning/usage/from）；
 * - 同 kind 同 key 再记会覆盖旧条目，不攒重复；容量满了拒绝新条目，绝不静默丢最旧；
 * - key 归一化（NFKC、小写、去空白、保留标点）后完全相等算同主题：硬拦（force 可越过），
 *   互相包含只提示；同 kind 同 key 原文是覆盖，不算重复；
 * - 人物档案（affinity）是正本：已经写在档案里的内容硬拦，force 也不越过；
 * - canonical/source 是指针：更新时没显式给就保留，显式 null 才清空，超长直接拒绝。
 *
 * 本票收紧的部分：
 * - 本地笔记（learn_recall / learn_note / learn_forget）与联网查询（learn_query）是两组工具、
 *   两组权限：联网是 network.search（B 级），没有授权时执行不到这里。
 * - 联网只经壳注入的 fetch 端口，不摸全局对象；只请求 https 允许清单里的主机，
 *   带超时、不重试、响应有字节上限、不跟随重定向。
 * - 不把私人聊天内容发出去：查询词过长、带换行，或与当前会话里的一条来信原话重合
 *   （≥ 8 字）时拒绝；无法核对（没有历史边界或发送者范围）时也拒绝，而不是跳过核对。
 *   这是尽力而为的边界：只比对当前会话窗口内的最近 200 条来信、逐字包含，抓不到改写、
 *   缩写、别的会话或更早的原话；真正的保护是「查询词只放要查的那个词」。
 *
 * 精简掉的部分：三源并发抓取、前缀计数、备份重建。
 */
import type {
  FetchPort,
  ImplementationContext,
  ImplementationResult,
  PersonProfile,
  RegisteredImplementation,
} from '../registry.ts';
import { messageOf } from '../util.ts';
import { guardedText } from '../net/guarded.ts';
import {
  decideEntry,
  entryScopeOf,
  moduleScopeOf,
  parsedScopeAxes,
  type ModuleScope,
} from './scope-bridge.ts';
import type { ScopeAxes, ScopeDescriptor } from 'humanlike-playbook-schema';
import {
  ImplementationArgError,
  argText,
  arrayField,
  clampText,
  loadState,
  nowOf,
  permissionsOf,
  privateLeakOf,
  recordOf,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'learn';
const STATE_VERSION = 1;
const MAX_NOTES = 120;
const QUERY_MAX = 40;
const DISPLAY_LIMIT = 30;
/** 笔记字段上限：key/meaning/usage/from 与旧世界一致；canonical/source 是指针，超长拒绝。 */
const KEY_MAX = 120;
const MEANING_MAX = 200;
const USAGE_MAX = 300;
const FROM_MAX = 120;
const CANONICAL_MAX = 120;
const SOURCE_MAX = 300;
/** 满额回执里列出的最旧条目数。 */
const OLDEST_SHOWN = 5;
/** 联网超时：一次调用最多等这么久，超时即失败，不重试。 */
const FETCH_TIMEOUT_MS = 8_000;
/** 响应字节上限：超过就丢弃，不把整个页面读进上下文。 */
const FETCH_MAX_BYTES = 64 * 1024;
/** 返回给模型的材料条数与每条长度上限。 */
const MATERIAL_LIMIT = 3;
const MATERIAL_MAX = 300;
/**
 * https 允许清单：查询只发往这里列出的主机。新增主机属于契约变更，
 * 同时要考虑它会收到什么内容。
 */
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(['zh.wikipedia.org']);
const SEARCH_ENDPOINT = 'https://zh.wikipedia.org/w/api.php';

const NOTE_KINDS = ['term', 'person', 'game'] as const;
type NoteKind = (typeof NOTE_KINDS)[number];

const KIND_LABEL: Readonly<Record<NoteKind, string>> = {
  term: '词',
  person: '人',
  game: '游戏',
};

function kindOf(value: unknown): NoteKind | undefined {
  return NOTE_KINDS.find((kind) => kind === value);
}

interface LearnNote {
  kind: NoteKind;
  key: string;
  meaning: string;
  usage?: string;
  from?: string;
  /** 正本在哪（affinity:<personId>、直播道具表……）；本条只是引用或补充时填。 */
  canonical?: string;
  /** 这条理解的材料来源（链接、截图名、档案名）。 */
  source?: string;
  at: string;
  /** 数据作用域的轴（位置/会话/主体）：分类后的笔记才参与召回。 */
  scope?: ScopeAxes;
  /**
   * 旧笔记没有范围：未分类，不参与全包召回，也不可删。
   * 用 learn_note 以同 kind 同 key 重记（或带 classify: true）后才有范围。
   */
  unclassified?: boolean;
}

interface LearnData {
  version: 1;
  notes: LearnNote[];
}

const emptyData = (): LearnData => ({ version: STATE_VERSION, notes: [] });

function noteOf(value: unknown): LearnNote | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const kind = kindOf(record['kind']);
  const key = stringField(record, 'key');
  const meaning = stringField(record, 'meaning');
  if (kind === undefined || key === undefined || meaning === undefined) return undefined;
  const usage = stringField(record, 'usage');
  const from = stringField(record, 'from');
  const canonical = stringField(record, 'canonical');
  const source = stringField(record, 'source');
  return {
    kind,
    key,
    meaning,
    ...(usage === undefined ? {} : { usage }),
    ...(from === undefined ? {} : { from }),
    ...(canonical === undefined || canonical === '' ? {} : { canonical }),
    ...(source === undefined || source === '' ? {} : { source }),
    at: stringField(record, 'at') ?? '',
    ...(parsedScopeAxes(record['scope']) === undefined
      ? {}
      : { scope: parsedScopeAxes(record['scope']) }),
    ...(record['unclassified'] === true ? { unclassified: true } : {}),
  };
}

function load(ctx: ImplementationContext): LearnData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  // 旧档里可能超过上限：全部读进来，满额时只拒绝新写入，绝不静默丢最旧。
  // 未知的顶层字段原样保留：saveNotes 写回整份档，一次保存不会丢掉以后加的字段。
  const notes = arrayField(record, 'notes')
    .flatMap((item) => noteOf(item) ?? [])
    // 旧笔记没有范围：标成未分类（只在内存里），不参与召回也不可删；
    // 原档字段一个都不改写，直到用户显式重记/分类。
    .map((note) =>
      note.scope === undefined && note.unclassified !== true
        ? { ...note, unclassified: true }
        : note,
    );
  return { ...record, version: STATE_VERSION, notes } as LearnData;
}

/** 当轮的五词作用域：位置来自发送者键，主体只认唯一发言人。 */
function scopeOf(ctx: ImplementationContext): ModuleScope {
  return moduleScopeOf({
    ...(ctx.dataPlane === undefined ? {} : { pack: ctx.dataPlane.packId, dataPlane: ctx.dataPlane }),
    sessionId: ctx.sessionId,
    senderKeys: ctx.senderKeys,
    speakerIds: ctx.speakerIds,
    triggers: ctx.triggers,
    now: nowOf(ctx.now).getTime(),
  });
}

/**
 * 一条笔记自己的范围：新笔记有 scope 轴就用它；旧笔记没有轴（未分类）时
 * 只按 session 映射，但调用方先看 unclassified，未分类根本不会走到这里。
 */
function noteDataScopeOf(
  note: Pick<LearnNote, 'scope' | 'unclassified'>,
  pack: string,
): ScopeDescriptor | undefined {
  if (note.unclassified === true) return undefined;
  return entryScopeOf(pack, note, {});
}

/**
 * 分类笔记时写进档的范围：取当前请求的位置/主体，不带 session，
 * 这样同一群/同一个人换会话仍能召回；认不出位置时才退回 session。
 */
function classificationOf(scope: ModuleScope): ScopeAxes {
  const location = scope.request.location;
  if (location?.kind === 'group') {
    return {
      location,
      ...(scope.request.subject === undefined ? {} : { subject: scope.request.subject }),
    };
  }
  if (location?.kind === 'private') return { location };
  // 认不出位置时先按会话：只记主体会让请求带会话的这一次再也读不到、删不掉。
  if (scope.request.session !== undefined) return { session: scope.request.session };
  return scope.request.subject === undefined ? {} : { subject: scope.request.subject };
}

/** 这条笔记在本次作用域里能不能读/删。 */
function noteAllowed(scope: ModuleScope, note: LearnNote, action: 'read' | 'delete'): boolean {
  const data = noteDataScopeOf(note, scope.pack);
  return data !== undefined && decideEntry(scope, data, action).allowed;
}

const labelOf = (kind: NoteKind, key: string): string =>
  kind === 'person' ? key : `「${key}」`;

const briefOf = (note: LearnNote): string =>
  `${labelOf(note.kind, note.key)}（${KIND_LABEL[note.kind]} · ${note.at.slice(0, 10) || '无时间'}）`;

/** 记录时刻；解析不了的排最后（不拿插入序冒充时间序）。 */
function atMsOf(note: LearnNote): number {
  const ms = Date.parse(note.at);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

/** 最早记的若干条，按 at 升序；同刻保持原有顺序。 */
function oldestOf(notes: readonly LearnNote[], count: number): LearnNote[] {
  return [...notes].sort((a, b) => atMsOf(a) - atMsOf(b)).slice(0, count);
}

/** 去重比较用的 key 归一化：全角转半角，忽略大小写与空白；标点保留（C++ 与 C# 不是一回事）。 */
function normalizeNoteKey(raw: string): string {
  return raw.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

/**
 * 同主题扫描：规范化 key 完全相等算 exact（硬拦），互相包含算 near（只提示）。
 * 同 kind 且 key 原文相同是覆盖情形，不算重复。
 */
function similarNotesOf(
  notes: readonly LearnNote[],
  key: string,
  kind: NoteKind,
): { exact: LearnNote[]; near: LearnNote[] } {
  const exact: LearnNote[] = [];
  const near: LearnNote[] = [];
  const k = normalizeNoteKey(key);
  if (k === '') return { exact, near };
  for (const note of notes) {
    const nk = normalizeNoteKey(note.key);
    if (nk === '') continue;
    if (nk === k) {
      if (!(note.kind === kind && note.key === key)) exact.push(note);
    } else if (k.length >= 2 && nk.includes(k)) {
      near.push(note);
    } else if (nk.length >= 2 && k.includes(nk)) {
      near.push(note);
    }
  }
  return { exact, near };
}

/**
 * canonical/source 参数：区分「没给」（保留旧值）与「显式 null」（清空）。
 * 空串不表示清空：它既可能是省略又可能是误传，直接拒绝，让语义只有一种。
 */
interface RefArg {
  readonly present: boolean;
  /** undefined 表示显式清空。 */
  readonly value: string | undefined;
}

function refArg(
  args: Readonly<Record<string, unknown>>,
  name: string,
  max: number,
): RefArg {
  if (!Object.hasOwn(args, name)) return { present: false, value: undefined };
  const raw = args[name];
  if (raw === null) return { present: true, value: undefined };
  if (typeof raw !== 'string') {
    throw new ImplementationArgError(`${name} 必须是字符串或 null（null 表示清空）`);
  }
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean === '') {
    throw new ImplementationArgError(`${name} 不能是空串：不填就省略，要清空请传 null`);
  }
  if (clean.length > max) {
    throw new ImplementationArgError(
      `${name} 最长 ${max} 字（现在 ${clean.length}）：正本/来源是指针，截断就失效了`,
    );
  }
  return { present: true, value: clean };
}

/** 档案简报：称呼、雷点、标签；字段全空时调用方已按 null 处理。 */
function profileBrief(profile: PersonProfile): string {
  const labels: string[] = [];
  if (profile.callAs !== undefined) labels.push(`称呼「${profile.callAs}」`);
  if (profile.avoid !== undefined) labels.push(`雷点：${profile.avoid}`);
  if (profile.tags.length > 0) labels.push(`标签：${profile.tags.join('、')}`);
  return labels.join('；');
}

/**
 * 档案字段与这条 meaning 是否重复：
 * - 归一化后全等，一定重复；
 * - 事实类字段（雷点、标签）被 meaning 整段包含算重复：「别提加班，他会烦」含雷点；
 *   短片段不误拦（「猫子」不等于标签「夜猫子」）；
 * - 反过来，较长的 meaning 被字段包含也算重复。
 */
function profileHitOf(meaning: string, profile: PersonProfile): string | undefined {
  const m = normalizeNoteKey(meaning);
  if (m === '') return undefined;
  const fields: ReadonlyArray<{ readonly text: string; readonly fact: boolean }> = [
    ...(profile.callAs === undefined ? [] : [{ text: profile.callAs, fact: false }]),
    ...(profile.avoid === undefined ? [] : [{ text: profile.avoid, fact: true }]),
    ...profile.tags.map((tag) => ({ text: tag, fact: true })),
  ];
  for (const field of fields) {
    const f = normalizeNoteKey(field.text);
    if (f === '') continue;
    if (f === m) return field.text;
    if (field.fact && f.length >= 2 && m.includes(f)) return field.text;
    if (m.length >= 4 && f.includes(m)) return field.text;
  }
  return undefined;
}

/** 同主题硬拦：说清楚「直接再记不会覆盖」，不让模型以为换个 kind 就能盖掉。 */
function duplicateText(exact: readonly LearnNote[]): string {
  return (
    `[duplicate] 已有同主题条目：${exact.slice(0, 3).map(briefOf).join('、')}。\n` +
    '覆盖只发生在 kind 与 key 原文都相同时：上面这些 kind 或写法不同，直接再记不会覆盖它们。\n' +
    '先 learn_recall 看旧内容，合并后改记；若只是重名，加 force: true。'
  );
}

/** 人物档案是正本：硬拦且 force 不越过。 */
function profileBlockText(profileText: string, key: string): string {
  return (
    `[duplicate] 人物档案里已有：${profileText}。\n` +
    `档案是正本，这条不必再存；force 也不能越过这条。确需补充请换一种说法，并在 canonical 里写 affinity:${key}。`
  );
}

/**
 * 写学习笔记：成功返回 undefined，失败返回给人看的原因。
 *
 * 写的是调用方读出的整份档（`{...data, notes}`），不另造只含 version/notes 的新对象：
 * 以后加的顶层字段不会在每次保存时被静默丢掉。
 * 失败时调用方手里的 data 只是本次调用读出的副本，不写回内存里的旧档；
 * 返回原因（含底层错误）让模型知道「没记下」并可以重试（旧笔记仍在）。
 */
function saveNotes(
  ctx: ImplementationContext,
  data: LearnData,
  notes: readonly LearnNote[],
  action: '保存' | '删除',
): string | undefined {
  try {
    saveState(ctx, STATE_NAME, { ...data, notes });
    return undefined;
  } catch (error) {
    return `[storage] ${action}失败（${messageOf(error)}），笔记没有改动；旧笔记仍在，可以重试。`;
  }
}

/** 满额回执：说清楚没写、N/M、最早 5 条（按 at）、相近条目与下一步。 */
function capacityText(
  notes: readonly LearnNote[],
  kind: NoteKind,
  key: string,
  similar: readonly LearnNote[],
): string {
  const oldest = oldestOf(notes, OLDEST_SHOWN).map(briefOf).join('、');
  const near = similar.length === 0 ? '' : `\n相近条目：${similar.slice(0, 5).map(briefOf).join('、')}`;
  return (
    `[capacity] 学习笔记已满（${notes.length}/${MAX_NOTES}），没有写入：${labelOf(kind, key)}；force 也不越过满额。\n` +
    `最早记的 5 条（按记录时间）：${oldest === '' ? '（没有）' : oldest}${near}\n` +
    '先 learn_recall 看原文：同一件事就合并进旧条目（同 kind 同 key 的更新不受满额限制）；' +
    '确实要留新的，先 learn_forget key=<...> kind=<...> 腾位置。'
  );
}

export const LEARN_RECALL: RegisteredImplementation = {
  id: 'builtin.learn_recall',
  description:
    '翻本地学习笔记（按词条/人/游戏查，或列最近的）。只读本地笔记，不联网。笔记按作用域隔离：只读当前会话/本人/本群可读的已分类笔记；旧笔记未分类时不参与召回（用 classify=true 归类）。别把别的会话的私事带进当前对话。',
  permissions: permissionsOf('builtin.learn_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawKind = args['kind'];
    if (rawKind !== undefined && kindOf(rawKind) === undefined) {
      throw new ImplementationArgError(`kind 只能是 ${NOTE_KINDS.join('、')}`);
    }
    const kind = kindOf(rawKind);
    const query = typeof args['query'] === 'string' ? args['query'].trim().toLowerCase() : '';
    const data = load(ctx);
    const module = scopeOf(ctx);
    const unclassified = data.notes.filter((note) => note.unclassified === true).length;
    // 只召回已分类且当前作用域可读的笔记：未分类不参与全包召回。
    const readableNotes = data.notes.filter((note) => noteAllowed(module, note, 'read'));
    // 总数只算本作用域读得到的：别人会话里有几条，不该从这个回执里看出来。
    const readable = readableNotes.length;
    let list = readableNotes.reverse();
    if (kind !== undefined) list = list.filter((note) => note.kind === kind);
    if (query !== '') {
      list = list.filter(
        (note) =>
          note.key.toLowerCase().includes(query) ||
          note.meaning.toLowerCase().includes(query) ||
          (note.usage ?? '').toLowerCase().includes(query),
      );
    }
    const head = '本地学习笔记（没有联网）';
    const unclassifiedHint =
      unclassified === 0
        ? ''
        : `\n（另有 ${unclassified} 条未分类旧笔记：用 learn_note kind=<...> key=<...> classify=true 归类后才参与召回。）`;
    if (list.length === 0) {
      if (readable === 0 && unclassified === 0) return { text: `${head}：还什么都没记过。` };
      const scope = kind === undefined ? '' : `${KIND_LABEL[kind]}类`;
      const what = query === '' ? '记录' : `「${String(args['query'])}」`;
      return {
        text: `${head}：${scope}里没查到${what}（共 ${readable} 条，别的类别可能有）。这只说明本地没有记录，不代表它不存在；需要外部资料时再走联网查询（要单独授权）。${unclassifiedHint}`,
      };
    }
    return {
      text: [
        `${head}（${readable} 条里匹配 ${list.length} 条）：`,
        ...list.slice(0, DISPLAY_LIMIT).map((note) => {
          const lines = [
            `- [${KIND_LABEL[note.kind]}] ${labelOf(note.kind, note.key)}：${note.meaning}`,
          ];
          if (note.usage !== undefined) lines.push(`  用法：${note.usage}`);
          if (note.from !== undefined) lines.push(`  来源：${note.from}`);
          if (note.canonical !== undefined) lines.push(`  正本：${note.canonical}`);
          if (note.source !== undefined) lines.push(`  材料：${note.source}`);
          return lines.join('\n');
        }),
      ].join('\n'),
    };
  },
};

export const LEARN_NOTE: RegisteredImplementation = {
  id: 'builtin.learn_note',
  description:
    '记一条本地学习笔记（词/人/游戏、含义、在你们这儿怎么用、来源）。同 kind 同 key 覆盖旧的；满额时拒绝新条目；同主题会提示；人物档案已有的内容不重复记；写成功才回「记住了」。classify=true 只给已有的旧笔记补当前作用域（不改正文）。',
  permissions: permissionsOf('builtin.learn_note'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawKind = args['kind'];
    const kind = kindOf(rawKind);
    if (kind === undefined) throw new ImplementationArgError(`kind 只能是 ${NOTE_KINDS.join('、')}`);
    const key = clampText(typeof args['key'] === 'string' ? args['key'] : '', KEY_MAX);
    const meaning = clampText(typeof args['meaning'] === 'string' ? args['meaning'] : '', MEANING_MAX);
    const usage = clampText(typeof args['usage'] === 'string' ? args['usage'] : '', USAGE_MAX);
    const from = clampText(typeof args['from'] === 'string' ? args['from'] : '', FROM_MAX);
    if (key === '') throw new ImplementationArgError('key 不能为空');
    const classify = args['classify'] === true;
    if (meaning === '' && !classify) throw new ImplementationArgError('meaning 不能为空');
    // 参数错误在任何读写之前抛出：canonical/source 的省略、清空与超长都不碰状态。
    const canonicalArg = refArg(args, 'canonical', CANONICAL_MAX);
    const sourceArg = refArg(args, 'source', SOURCE_MAX);
    const force = args['force'] === true;

    const data = load(ctx);
    const module = scopeOf(ctx);
    // 「同 kind 同 key 覆盖旧的」只在本作用域内成立：别人的私聊笔记不是你的旧条目，
    // 认它就会把别人的正文顶掉。未分类旧笔记没有作用域，留给 classify 认领。
    const oldIndex = data.notes.findIndex(
      (item) =>
        item.kind === kind &&
        item.key === key &&
        (item.unclassified === true || noteAllowed(module, item, 'delete')),
    );
    const old = oldIndex >= 0 ? data.notes[oldIndex] : undefined;

    // 分类：只给旧笔记补当前作用域，不改正文/用法/来源，也不改别的笔记。
    if (classify) {
      if (old === undefined) {
        return { text: `没有 ${KIND_LABEL[kind]}类「${key}」这条笔记：先 learn_recall 看现有的。`, failed: true };
      }
      const { unclassified: _unclassified, ...rest } = old;
      const classified: LearnNote = { ...rest, scope: classificationOf(module) };
      const nextNotes = data.notes.map((item, index) => (index === oldIndex ? classified : item));
      const saveError = saveNotes(ctx, data, nextNotes, '保存');
      if (saveError !== undefined) return { text: saveError, failed: true };
      return { text: `已归类：[${KIND_LABEL[kind]}] ${labelOf(kind, key)}（范围已写入，之后按作用域召回）。` };
    }
    // 相近提示也只列本作用域读得到的 key，不把别人的笔记名漏出去。
    const { exact, near } = similarNotesOf(
      data.notes.filter((note) => noteAllowed(module, note, 'read')),
      key,
      kind,
    );
    // exact 排最前：force 越过 exact 时，相近条目仍要包含最相似的那条。
    const similar = [...exact, ...near];

    // 人物档案是正本：force 也不越过；已在旧条目里的同一字段不再重复拦（允许补用法/来源）。
    const profile = kind === 'person' ? (ctx.personProfile?.(key) ?? null) : null;
    const profileText = profile === null ? '' : profileBrief(profile);
    if (profile !== null) {
      const hit = profileHitOf(meaning, profile);
      const already =
        hit !== undefined &&
        old !== undefined &&
        normalizeNoteKey(old.meaning) === normalizeNoteKey(hit);
      if (hit !== undefined && !already) return { text: profileBlockText(profileText, key) };
    }

    if (old === undefined && exact.length > 0 && !force) return { text: duplicateText(exact) };
    // 满额只拦新条目：同 kind 同 key 的更新不受影响；force 也不越过。
    if (old === undefined && data.notes.length >= MAX_NOTES) {
      return { text: capacityText(data.notes, kind, key, similar) };
    }

    const canonical = canonicalArg.present ? canonicalArg.value : old?.canonical;
    const source = sourceArg.present ? sourceArg.value : old?.source;
    const usageValue = usage === '' ? old?.usage : usage;
    const fromValue = from === '' ? old?.from : from;
    const note: LearnNote = {
      kind,
      key,
      meaning,
      ...(usageValue === undefined ? {} : { usage: usageValue }),
      ...(fromValue === undefined ? {} : { from: fromValue }),
      ...(canonical === undefined ? {} : { canonical }),
      ...(source === undefined ? {} : { source }),
      at: nowOf(ctx.now).toISOString(),
      scope: classificationOf(module),
    };
    const nextNotes =
      oldIndex >= 0
        ? data.notes.map((item, index) => (index === oldIndex ? note : item))
        : [...data.notes, note];
    // 先落盘，再回「记住了」：写不进去就不会听到成功，旧笔记也不会被半改。
    const saveError = saveNotes(ctx, data, nextNotes, '保存');
    if (saveError !== undefined) return { text: saveError, failed: true };
    const refLine = (present: boolean, value: string | undefined, what: string): string =>
      !present ? (value === undefined ? '' : `（${what}：${value}）`) : value === undefined ? `（${what}已清空）` : `（${what}：${value}）`;
    const lines = [
      `${oldIndex >= 0 ? '更新了' : '记住了'}：[${KIND_LABEL[kind]}] ${labelOf(kind, key)} —— ${meaning.slice(0, 60)}`,
      usage === '' ? '' : `（用法也记下了：${usage.slice(0, 60)}）`,
      refLine(canonicalArg.present, canonical, '正本'),
      refLine(sourceArg.present, source, '材料来源'),
      profileText === ''
        ? ''
        : `（人物档案正本：${profileText}；只记档案里没有的补充，canonical 可写 affinity:${key}）`,
      similar.length === 0
        ? ''
        : `（相近条目：${similar.slice(0, 3).map(briefOf).join('、')}；若同一件事请先合并）`,
      '已存下，需要时用 learn_recall 读取。',
    ].filter((line) => line !== '');
    return { text: lines.join('\n') };
  },
};

export const LEARN_FORGET: RegisteredImplementation = {
  id: 'builtin.learn_forget',
  description:
    '删掉本地学习笔记（学错了、记混了、或满额要腾位置）。key 按归一化形式比较（全角/半角、大小写、空白不影响）；同一个 key 在多个类别里都有时必须给 kind，非法 kind 直接报错。',
  permissions: permissionsOf('builtin.learn_forget'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawKind = args['kind'];
    // 非法 kind 是参数错误，不退化成「未指定」：那会一次删掉多个类别。
    if (rawKind !== undefined && kindOf(rawKind) === undefined) {
      throw new ImplementationArgError(
        `kind 只能是 ${NOTE_KINDS.join('、')}；不指定时按 key 匹配全部类别`,
      );
    }
    const kind = kindOf(rawKind);
    const key = argText(args['key']);
    if (key === '') throw new ImplementationArgError('key 不能为空');
    const target = normalizeNoteKey(key);
    const data = load(ctx);
    const module = scopeOf(ctx);
    const allHits = data.notes.filter((note) => normalizeNoteKey(note.key) === target);
    // 只能删当前作用域可删的笔记；未分类旧笔记先归类。
    const hits = allHits.filter((note) => noteAllowed(module, note, 'delete'));
    if (allHits.length > 0 && hits.length === 0) {
      return {
        text: `「${key}」存在，但不在当前作用域可删范围（或还是未分类旧笔记）：先 learn_note classify=true 归类，再在本会话删。`,
        failed: true,
      };
    }
    if (hits.length === 0) return { text: `没学过「${key}」，没什么可删的。` };
    const kinds = [...new Set(hits.map((note) => note.kind))];
    if (kind === undefined && kinds.length > 1) {
      return {
        text: `[ambiguous] 「${key}」同时存在于 ${kinds.join('、')}。请指定 kind：${NOTE_KINDS.join('、')}。`,
      };
    }
    if (kind !== undefined && !kinds.includes(kind)) {
      return {
        text: `「${key}」没有 ${kind} 类的记录。现有：${kinds.join('、')}；不指定 kind 会删掉全部。`,
      };
    }
    const before = data.notes.length;
    // 只删 allowed 的那几个对象：同 key 在别的作用域还有一份，按 key 重筛会连它一起删。
    const doomed = new Set(hits.filter((note) => kind === undefined || note.kind === kind));
    const nextNotes = data.notes.filter((note) => !doomed.has(note));
    // 删除同样先落盘：写失败时档案与内存都不变，不能回「删掉了」。
    const saveError = saveNotes(ctx, data, nextNotes, '删除');
    if (saveError !== undefined) return { text: saveError, failed: true };
    return { text: `删掉了${before - nextNotes.length}条「${key}」${kind === undefined ? '' : `（${kind}）`}。` };
  },
};

/** 查询地址：主机与路径都在本文件里固定，查询词只进 srsearch 参数。 */
function searchUrl(query: string): string {
  const url = new URL(SEARCH_ENDPOINT);
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'search');
  url.searchParams.set('srsearch', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('utf8', '1');
  url.searchParams.set('srlimit', String(MATERIAL_LIMIT));
  return url.toString();
}

/** 去 HTML 标签与常见实体：搜索摘要带 <span class="searchmatch">，不把它们塞进正文。 */
function plainText(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从搜索响应里取材料条目：只有标题与摘要，不下载整篇。
 * 响应不是预期的 JSON 形状时返回 undefined（调用方按失败处理，不猜）。
 */
function materialsOf(raw: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const query = recordOf(recordOf(parsed)?.['query']);
  // 没有 query 段不是「零结果」，而是响应形状不对：返回 undefined，调用方按失败处理。
  if (query === undefined) return undefined;
  const items = arrayField(query, 'search');
  return items.flatMap((item) => {
    const record = recordOf(item);
    if (record === undefined) return [];
    const title = stringField(record, 'title');
    if (title === undefined || title.trim() === '') return [];
    const snippet = plainText(stringField(record, 'snippet') ?? '');
    const line = snippet === '' ? title.trim() : `${title.trim()}：${snippet}`;
    return [line.length <= MATERIAL_MAX ? line : `${line.slice(0, MATERIAL_MAX - 1)}…`];
  }).slice(0, MATERIAL_LIMIT);
}

/**
 * 一次联网：与语料导入、FFA 配对共用 net/guarded.ts 的地址守卫
 * （https + 精确主机允许清单 + 解析结果公网判定 + 请求前后各核一次地址）、
 * 超时与响应字节上限；不重试、不跟随重定向；只经注入的端口。
 */
async function searchOnce(
  port: FetchPort,
  url: string,
  ctx: ImplementationContext,
): Promise<{ readonly ok: true; readonly materials: string[] } | { readonly ok: false; readonly text: string }> {
  try {
    const reply = await guardedText({
      fetch: port,
      ...(ctx.resolveHost === undefined ? {} : { resolve: ctx.resolveHost }),
      url,
      allowHosts: [...ALLOWED_HOSTS],
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: FETCH_MAX_BYTES,
      redirect: 'error',
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      failures: {
        address: (message) => new Error(message),
        tooLarge: (message) => new Error(message),
        aborted: () => new Error('调用已中止'),
        timeout: (milliseconds) => new Error(`超时（${milliseconds} 毫秒）`),
      },
    });
    if (!reply.ok) {
      return {
        ok: false,
        text: `联网查询失败：HTTP ${reply.status}。只试了一次，没有重试；可以先查本地笔记，稍后再试。`,
      };
    }
    const materials = materialsOf(reply.text);
    if (materials === undefined) {
      return { ok: false, text: '联网查询失败：响应不是预期的 JSON 形状，没有结果可用。只试了一次，没有重试。' };
    }
    return { ok: true, materials };
  } catch (error) {
    const why = ctx.signal?.aborted === true ? '调用已中止' : messageOf(error);
    return {
      ok: false,
      text: `联网查询失败（${why}）：只试了一次，没有重试；也没有把任何聊天内容补发出去。`,
    };
  }
}

export const LEARN_QUERY: RegisteredImplementation = {
  id: 'builtin.learn_query',
  description:
    '联网查一个词/梗的外部资料（B 级授权，默认没有）。只查固定 https 允许清单、带超时、不重试；不落库、只返回材料；不把私人聊天内容发出去。',
  permissions: permissionsOf('builtin.learn_query'),
  async run(args, ctx): Promise<ImplementationResult> {
    const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
    if (query === '') throw new ImplementationArgError('query 不能为空');
    if (query.length > QUERY_MAX) {
      throw new ImplementationArgError(`query 最长 ${QUERY_MAX} 字：查一个词就行，别把整句话丢进来`);
    }
    if (/\r|\n/.test(query)) {
      throw new ImplementationArgError('query 不能带换行：只填要查的词');
    }
    // 先核对私人内容，再决定要不要联网：无法核对也拒绝。
    const leak = privateLeakOf(ctx, query);
    if (leak !== undefined) return { text: leak, failed: true };

    const port = ctx.fetch;
    if (port === undefined) {
      return {
        text:
          '联网查询在当前入口不可用：没有网络端口，未发出任何请求。' +
          '先用 learn_recall 查本地笔记，或把不懂的词记下来问人。',
        failed: true,
      };
    }
    const url = searchUrl(query);
    const result = await searchOnce(port, url, ctx);
    if (!result.ok) return { text: result.text, failed: true };
    if (result.materials.length === 0) {
      return {
        text: `联网查了「${query}」，没有找到条目。这只是外部资料没有命中，不代表这个词不存在；可以换个写法，或先记下来问人。`,
      };
    }
    return {
      text: [
        `外部资料（只查了「${query}」，来源 ${new URL(url).hostname}）：`,
        ...result.materials.map((line) => `- ${line}`),
        '这些只是材料，不是结论：自己读过再提炼，记进笔记时用自己的话。',
      ].join('\n'),
    };
  },
};
