/**
 * 学到的词（learn）预审实现：本地笔记与外部查询严格分开。
 *
 * 从旧 src/modules/learn 移植的核心语义（不 import 根 src）：
 * - 搜到的只是材料，不是结论；真正留下的是她自己提炼过的笔记（kind/key/meaning/usage/from）；
 * - 同 kind 同 key 再记会覆盖旧条目，不攒重复；超过上限丢最旧的。
 *
 * 本票收紧的部分：
 * - 本地笔记（learn_recall / learn_note）与联网查询（learn_query）是两组工具、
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
import type { FetchPort, ImplementationContext, ImplementationResult, RegisteredImplementation } from '../registry.ts';
import { isIncomingEvent } from '../turn.ts';
import { messageOf } from '../util.ts';
import {
  ImplementationArgError,
  arrayField,
  clampText,
  loadState,
  nowOf,
  permissionsOf,
  recordOf,
  saveState,
  scanSessionEvents,
  stringField,
} from './shared.ts';

const STATE_NAME = 'learn';
const STATE_VERSION = 1;
const MAX_NOTES = 120;
const QUERY_MAX = 40;
const DISPLAY_LIMIT = 30;
/** 查询词达到这个长度才与聊天原话比对：太短的词（「吗」「好」）本来就会出现在任何句子里。 */
const LEAK_MIN = 8;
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
  at: string;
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
  return {
    kind,
    key,
    meaning,
    ...(usage === undefined ? {} : { usage }),
    ...(from === undefined ? {} : { from }),
    at: stringField(record, 'at') ?? '',
  };
}

function load(ctx: ImplementationContext): LearnData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  return {
    version: STATE_VERSION,
    notes: arrayField(record, 'notes').flatMap((item) => noteOf(item) ?? []).slice(-MAX_NOTES),
  };
}

const labelOf = (note: LearnNote): string =>
  note.kind === 'person' ? note.key : `「${note.key}」`;

export const LEARN_RECALL: RegisteredImplementation = {
  id: 'builtin.learn_recall',
  description:
    '翻本地学习笔记（按词条/人/游戏查，或列最近的）。只读本地笔记，不联网。笔记是跨会话的长期资料（按包共用，不按会话分区）：别把别的会话的私事带进当前对话。',
  permissions: permissionsOf('builtin.learn_recall'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawKind = args['kind'];
    if (rawKind !== undefined && kindOf(rawKind) === undefined) {
      throw new ImplementationArgError(`kind 只能是 ${NOTE_KINDS.join('、')}`);
    }
    const kind = kindOf(rawKind);
    const query = typeof args['query'] === 'string' ? args['query'].trim().toLowerCase() : '';
    const data = load(ctx);
    let list = [...data.notes].reverse();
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
    if (list.length === 0) {
      if (data.notes.length === 0) return { text: `${head}：还什么都没记过。` };
      const scope = kind === undefined ? '' : `${KIND_LABEL[kind]}类`;
      const what = query === '' ? '记录' : `「${String(args['query'])}」`;
      return {
        text: `${head}：${scope}里没查到${what}（共 ${data.notes.length} 条，别的类别可能有）。这只说明本地没有记录，不代表它不存在；需要外部资料时再走联网查询（要单独授权）。`,
      };
    }
    return {
      text: [
        `${head}（${data.notes.length} 条里匹配 ${list.length} 条）：`,
        ...list.slice(0, DISPLAY_LIMIT).map(
          (note) =>
            `- [${KIND_LABEL[note.kind]}] ${labelOf(note)}：${note.meaning}${note.usage === undefined ? '' : `\n  用法：${note.usage}`}${note.from === undefined ? '' : `\n  来源：${note.from}`}`,
        ),
      ].join('\n'),
    };
  },
};

export const LEARN_NOTE: RegisteredImplementation = {
  id: 'builtin.learn_note',
  description:
    '记一条本地学习笔记（词/人/游戏、含义、在你们这儿怎么用、来源）。同 kind 同 key 覆盖旧的；写成功才回「记住了」。',
  permissions: permissionsOf('builtin.learn_note'),
  async run(args, ctx): Promise<ImplementationResult> {
    const rawKind = args['kind'];
    const kind = kindOf(rawKind);
    if (kind === undefined) throw new ImplementationArgError(`kind 只能是 ${NOTE_KINDS.join('、')}`);
    const key = clampText(typeof args['key'] === 'string' ? args['key'] : '', 120);
    const meaning = clampText(typeof args['meaning'] === 'string' ? args['meaning'] : '', 200);
    const usage = clampText(typeof args['usage'] === 'string' ? args['usage'] : '', 300);
    const from = clampText(typeof args['from'] === 'string' ? args['from'] : '', 120);
    if (key === '') throw new ImplementationArgError('key 不能为空');
    if (meaning === '') throw new ImplementationArgError('meaning 不能为空');

    const data = load(ctx);
    const note: LearnNote = {
      kind,
      key,
      meaning,
      ...(usage === '' ? {} : { usage }),
      ...(from === '' ? {} : { from }),
      at: nowOf(ctx.now).toISOString(),
    };
    const index = data.notes.findIndex((item) => item.kind === kind && item.key === key);
    if (index >= 0) data.notes[index] = note;
    else data.notes.push(note);
    data.notes = data.notes.slice(-MAX_NOTES);
    // 先落盘，再回「记住了」：写不进去就不会听到成功。
    saveState(ctx, STATE_NAME, data);
    return {
      text: `${index >= 0 ? '更新了' : '记住了'}：[${KIND_LABEL[kind]}] ${labelOf(note)} —— ${meaning.slice(0, 60)}${usage === '' ? '' : `\n（用法也记下了：${usage.slice(0, 60)}）`}`,
    };
  },
};

/**
 * 查询词里有没有当前会话的私人原话。只读当前会话、只做比对，不发出去。
 * 无法核对（没有历史边界或发送者范围）时 fail-closed：不把没核对过的查询词发出去，
 * 而不是跳过核对。边界见文件头：最近 200 条、逐字包含、只管当前会话。
 */
function privateLeakOf(ctx: ImplementationContext, query: string): string | undefined {
  const scan = scanSessionEvents(ctx, 200);
  if (!scan.ok) {
    return `无法核对查询词是否含当前会话的私人原话（${scan.reason}）不把它发出去。只查本地笔记，或换成要查的那个词本身。`;
  }
  for (const event of scan.events) {
    if (!isIncomingEvent(event)) continue;
    if (!ctx.senderKeys.has(event.senderKey ?? '')) continue;
    const text = event.text.replace(/\s+/g, ' ').trim();
    if (text.length >= LEAK_MIN && query.includes(text.slice(0, Math.min(text.length, 24)))) {
      return `查询词里像是带着当前会话的私人原话，不把它发出去。只查本地笔记，或换成要查的那个词本身。`;
    }
    if (query.length >= LEAK_MIN && text.includes(query)) {
      return `查询词与当前会话里的一条原话重合，不把它发出去。只查本地笔记，或换成要查的那个词本身。`;
    }
  }
  return undefined;
}

/** 只允许 https + 允许清单里的主机；解析不了的目标一律不发。 */
function allowedTarget(url: string): boolean {
  try {
    const target = new URL(url);
    return target.protocol === 'https:' && ALLOWED_HOSTS.has(target.hostname);
  } catch {
    return false;
  }
}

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

/** 一次联网：超时、不重试、不跟随重定向、响应有上限；只经注入的端口。 */
async function searchOnce(
  port: FetchPort,
  url: string,
  ctx: ImplementationContext,
): Promise<{ readonly ok: true; readonly materials: string[] } | { readonly ok: false; readonly text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await port(url, { signal: controller.signal, redirect: 'error' });
    if (!response.ok) {
      return {
        ok: false,
        text: `联网查询失败：HTTP ${response.status}。只试了一次，没有重试；可以先查本地笔记，稍后再试。`,
      };
    }
    const raw = await response.text();
    // 字节上限：先量再解析，超限就丢弃，不把整个页面读进上下文。
    const bytes = new TextEncoder().encode(raw).length;
    if (bytes > FETCH_MAX_BYTES) {
      return {
        ok: false,
        text: `联网查询失败：响应 ${bytes} 字节，超过上限 ${FETCH_MAX_BYTES}，已丢弃。只试了一次，没有重试。`,
      };
    }
    const materials = materialsOf(raw);
    if (materials === undefined) {
      return { ok: false, text: '联网查询失败：响应不是预期的 JSON 形状，没有结果可用。只试了一次，没有重试。' };
    }
    return { ok: true, materials };
  } catch (error) {
    const why = controller.signal.aborted ? '超时或调用已中止' : messageOf(error);
    return {
      ok: false,
      text: `联网查询失败（${why}）：只试了一次，没有重试；也没有把任何聊天内容补发出去。`,
    };
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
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
    if (!allowedTarget(url)) {
      return { text: '联网查询被拒：目标不在 https 允许清单里，未发出任何请求。', failed: true };
    }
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
