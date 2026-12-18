/**
 * 口风（voice）预审实现：从许可样本里提炼说话节奏，只给参考，不提供原句。
 *
 * 从旧 src/modules/voice 移植的核心语义（不 import 根 src）：
 * - 只看句长、短句占比、句尾标点习惯与高频口语虚词，不看内容；
 * - 口风是「怎么说」，不是「说什么」：回执里永远不带样本原句。
 *
 * 本票收紧的部分：
 * - 采集是单独的能力（state.write.voice，B 级）：默认没有授权，每次启用期
 *   都要在面板单独确认一次；没有授权时不读事件库、不自动收集聊天。
 * - 样本只来自调用方显式传入的 text，不扫事件库：采集的输入是用户给的，
 *   不是实现自己去找的。
 *
 * 精简掉的部分：场合分卡、候选原话缓冲、自动学话水位、审核日志、频率权重。
 */
import type { ImplementationContext, ImplementationResult, RegisteredImplementation } from '../registry.ts';
import {
  ImplementationArgError,
  arrayField,
  loadState,
  permissionsOf,
  recordOf,
  saveState,
  stringField,
} from './shared.ts';

const STATE_NAME = 'voice';
const STATE_VERSION = 1;
const MAX_SAMPLES = 40;
const MIN_SAMPLE_LEN = 2;
const MAX_SAMPLE_LEN = 120;

/** 与旧 voice 同口径的口语虚词闭集：只统计，不据此改写。 */
const FUNCTION_WORDS: readonly string[] = [
  '就',
  '很',
  '了',
  '还',
  '其实',
  '毕竟',
  '嘛',
  '吧',
  '呀',
  '啊',
  '哈',
  '倒是',
  '反正',
];

interface VoiceSample {
  text: string;
}

interface VoiceData {
  version: 1;
  samples: VoiceSample[];
}

const emptyData = (): VoiceData => ({ version: STATE_VERSION, samples: [] });

function sampleOf(value: unknown): VoiceSample | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const text = stringField(record, 'text');
  if (text === undefined || text.trim() === '') return undefined;
  return { text: text.slice(0, MAX_SAMPLE_LEN) };
}

function load(ctx: ImplementationContext): VoiceData {
  const record = loadState(ctx, STATE_NAME, STATE_VERSION);
  if (record === undefined) return emptyData();
  return {
    version: STATE_VERSION,
    samples: arrayField(record, 'samples').flatMap((item) => sampleOf(item) ?? []).slice(-MAX_SAMPLES),
  };
}

interface Distilled {
  count: number;
  avgLen: number;
  shortPct: number;
  noPeriodPct: number;
  topWords: string[];
}

/** 只从样本算节奏特征；返回里没有任何一句原文。 */
function distill(samples: readonly VoiceSample[]): Distilled {
  const texts = samples.map((sample) => sample.text);
  if (texts.length === 0) {
    return { count: 0, avgLen: 0, shortPct: 0, noPeriodPct: 0, topWords: [] };
  }
  const totalLen = texts.reduce((sum, text) => sum + text.length, 0);
  const shortCount = texts.filter((text) => text.length <= 12).length;
  const noPeriod = texts.filter((text) => !/[。！？!?]$/.test(text)).length;
  const topWords = FUNCTION_WORDS.map((word) => ({
    word,
    count: texts.reduce((sum, text) => sum + (text.includes(word) ? 1 : 0), 0),
  }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count || FUNCTION_WORDS.indexOf(a.word) - FUNCTION_WORDS.indexOf(b.word))
    .slice(0, 4)
    .map((item) => item.word);
  return {
    count: texts.length,
    avgLen: Math.round(totalLen / texts.length),
    shortPct: Math.round((shortCount / texts.length) * 100),
    noPeriodPct: Math.round((noPeriod / texts.length) * 100),
    topWords,
  };
}

export const VOICE_SUMMARY: RegisteredImplementation = {
  id: 'builtin.voice_summary',
  description:
    '看她口风样本的节奏特征（句长、短句占比、句尾标点、常带的口语词）。只给节奏，不返回样本原句，不读事件库。样本是跨会话的长期资料（按包共用，不按会话分区）。',
  permissions: permissionsOf('builtin.voice_summary'),
  async run(_args, ctx): Promise<ImplementationResult> {
    const data = load(ctx);
    if (data.samples.length === 0) {
      return {
        text:
          '还没有口风样本。采集默认关闭：要录入口风，先在面板单独确认 voice_collect 的授权（B 级），再用它收几句真实发言。',
      };
    }
    const stats = distill(data.samples);
    const cues: string[] = [];
    if (stats.shortPct >= 50 || stats.avgLen <= 20) cues.push('说话短脆直接');
    if (stats.noPeriodPct >= 40) cues.push('句尾少敲句号');
    return {
      text: [
        `口风参考（${stats.count} 句样本，跨会话共用）：均长约 ${stats.avgLen} 字，短句占 ${stats.shortPct}%，${stats.noPeriodPct}% 不敲句末标点${stats.topWords.length === 0 ? '' : `，常带「${stats.topWords.join(' / ')}」`}。`,
        `${cues.length === 0 ? '' : `节奏参考：${cues.join('、')}。`}贴近这种停顿和用词习惯，用自己的话现说，不照搬任何一句。`,
        '样本只说明「怎么说」，不说明「说什么」：事实、态度与判断仍按当下对话来。',
      ].join('\n'),
    };
  },
};

/** 一行样本：压成一行、去掉控制字符，长度在 2–120 之间才收。 */
function sampleLines(raw: string): string[] {
  return raw
    .split(/\r?\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length >= MIN_SAMPLE_LEN && line.length <= MAX_SAMPLE_LEN);
}

export const VOICE_COLLECT: RegisteredImplementation = {
  id: 'builtin.voice_collect',
  description:
    '收几句真实发言作为口风样本（采集开关，默认关闭，需要 B 级单独授权）。只存本地，只用于提炼节奏；clear=true 清空样本。',
  permissions: permissionsOf('builtin.voice_collect'),
  async run(args, ctx): Promise<ImplementationResult> {
    const clear = args['clear'] === true;
    const raw = typeof args['text'] === 'string' ? args['text'] : '';
    const lines = sampleLines(raw);
    if (!clear && lines.length === 0) {
      throw new ImplementationArgError('text 至少给一句 2–120 字的真实发言（多条用换行隔开）');
    }

    const data = clear ? emptyData() : load(ctx);
    let added = 0;
    if (!clear) {
      const existing = new Set(data.samples.map((sample) => sample.text));
      for (const line of lines) {
        if (existing.has(line)) continue;
        existing.add(line);
        data.samples.push({ text: line });
        added += 1;
      }
      data.samples = data.samples.slice(-MAX_SAMPLES);
    }
    saveState(ctx, STATE_NAME, data);
    return {
      text: clear
        ? '已清空口风样本；节奏参考随之下线。'
        : `收下了 ${added} 句新样本（输入 ${lines.length} 句，共 ${data.samples.length} 句）。只存本地，只提炼节奏，不照抄原句。`,
    };
  },
};
