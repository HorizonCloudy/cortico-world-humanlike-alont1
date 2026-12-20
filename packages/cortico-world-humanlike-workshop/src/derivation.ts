/**
 * 派生记录的读写与派生包的元信息口径（#62）。
 *
 * 记录形状与校验在共享包 humanlike-playbook-schema 的 derivation.ts；本文件只管工坊这边：
 * - 把记录渲染成 playbook.yaml 的 `derived:` 顶层字段块（确定性、可逐字节复现）；
 * - 从包文件里读回记录（缺失 / 不合法分开报告，不猜）；
 * - 产出包的 credits 规则：固定以 HorizonCloudy、ALonT1 开头，只追加去重；
 *   撞上限时明确失败，绝不截断；
 * - 许可只记录事实并警告，不写「已获授权」。
 *
 * 记录不引用旁车文件：它只是根清单里的一个字段，未引用文件检查不需要例外。
 */
import { parse } from 'yaml';
import {
  DERIVATION_LIMITS,
  derivationParentLabel,
  listOf,
  readDerivation,
  type DerivationRecord,
  type PackFile,
} from 'humanlike-playbook-schema';
import type { PackMeta } from './pack-meta.ts';
import { ROOT_FILE_PATH, writeRootField, yamlScalar } from './pack-meta.ts';

/** 与共享包 metaTextLength 同一口径：按码点计长，代理对算一个字。 */
const textLength = (value: string): number => [...value].length;

/* ── 读写 ──────────────────────────────────────────────────────── */

export type DerivationReadResult =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly problem: string }
  | { readonly kind: 'present'; readonly record: DerivationRecord };

/**
 * 从包文件里读派生记录。
 * 根清单缺文件 / 坏 YAML 时不在这里重复报错：调用方通常已先跑过共享校验器。
 */
export function readDerivationRecord(files: readonly PackFile[]): DerivationReadResult {
  const root = files.find((file) => file.path === ROOT_FILE_PATH);
  if (root === undefined) return { kind: 'absent' };
  let document: unknown;
  try {
    document = parse(root.text);
  } catch {
    return { kind: 'invalid', problem: `${ROOT_FILE_PATH} 不是合法 YAML，读不到派生记录` };
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return { kind: 'absent' };
  }
  const raw = (document as Record<string, unknown>)['derived'];
  if (raw === undefined || raw === null) return { kind: 'absent' };
  const read = readDerivation(raw);
  if (!read.ok) {
    return {
      kind: 'invalid',
      problem: read.problems.map((item) => `${item.field}：${item.message}`).join('；'),
    };
  }
  return { kind: 'present', record: read.record };
}

const textLines = (key: string, value: string, indent: string): string[] => [
  `${indent}${key}: ${yamlScalar(value)}`,
];

const listLines = (key: string, values: readonly string[], indent: string): string[] =>
  values.length === 0
    ? []
    : [`${indent}${key}:`, ...values.map((value) => `${indent}  - ${yamlScalar(value)}`)];

/**
 * 记录渲染成 YAML 字段块（缩进两格）。字段顺序写死，可选字段只在有值时出现：
 * 同一份记录永远同一段文本，测试可以逐字节断言。
 */
export function renderDerivationLines(record: DerivationRecord): string[] {
  const parent = record.parent;
  const lines = ['derived:', `  formatVersion: ${record.formatVersion}`, '  parent:'];
  lines.push(...textLines('id', parent.id, '    '));
  lines.push(...textLines('version', parent.version, '    '));
  if (parent.digest !== undefined) lines.push(...textLines('digest', parent.digest, '    '));
  const author = listOf(parent.author);
  if (author.length > 0) lines.push(...listLines('author', author, '    '));
  if (parent.credits !== undefined && parent.credits.length > 0) {
    lines.push(...listLines('credits', parent.credits, '    '));
  }
  if (parent.license !== undefined) lines.push(...textLines('license', parent.license, '    '));
  if (parent.homepage !== undefined) lines.push(...textLines('homepage', parent.homepage, '    '));
  if (record.note !== undefined) lines.push(...textLines('note', record.note, '  '));
  return lines;
}

export type DerivationWriteResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly reason: string };

/** 写入 / 替换派生记录；record 为 undefined 时删除该字段。 */
export function writeDerivationRecord(
  files: readonly PackFile[],
  record: DerivationRecord | undefined,
): DerivationWriteResult {
  const block = record === undefined ? [] : renderDerivationLines(record);
  return writeRootField(files, 'derived', block);
}

/** 写包身份字段（id / version）：派生与展开都要换掉它们。 */
export function writePackIdentity(
  files: readonly PackFile[],
  id: string,
  version: string,
): DerivationWriteResult {
  const withId = writeRootField(files, 'id', [`id: ${yamlScalar(id)}`]);
  if (!withId.ok) return withId;
  return writeRootField(withId.files, 'version', [`version: ${yamlScalar(version)}`]);
}

/* ── credits 与许可 ─────────────────────────────────────────────── */

/**
 * credits 上限检查：与包根元信息同一口径（每项 500 字符、最多 32 项）。
 * 撞限返回带具体数字的原因，调用方必须把它当失败——不截断、不丢来源。
 */
export function creditsProblem(credits: readonly string[]): string | undefined {
  const limit = DERIVATION_LIMITS.maxCredits;
  if (credits.length > limit) {
    return `merged credits 有 ${credits.length} 项，超过 ${limit} 项上限（深链派生不截断：请删减父包或合并来源后再派生）`;
  }
  for (const [index, credit] of credits.entries()) {
    if (textLength(credit) > DERIVATION_LIMITS.maxText) {
      return `credits[${index}] 超过 ${DERIVATION_LIMITS.maxText} 字符上限（不截断）：${credit.slice(0, 40)}…`;
    }
  }
  return undefined;
}

/**
 * 许可与主页的事实回执 + 警告。只说「父包声明了什么」，绝不说「已获授权」：
 * 能不能再分发由许可条款与用户自己决定。
 */
export function licenseWarnings(meta: PackMeta): string[] {
  const license = meta.license?.trim();
  const homepage = meta.homepage?.trim();
  const lines: string[] = [];
  if (license === undefined) {
    lines.push('许可：父包未声明许可（再分发前请自行确认权利）。');
  } else {
    lines.push(`许可：父包声明 ${license}（只记录事实，不代表已获授权）。`);
    if (
      /(?:^|[^A-Za-z])(?:NC|ND|non[- ]?commercial|no[- ]?deriv|all rights reserved|proprietary|unlicensed)(?:[^A-Za-z]|$)/i.test(
        license,
      )
    ) {
      lines.push('警告：该许可可能限制商业使用或禁止演绎，派生与再分发前请自行确认。');
    }
  }
  if (homepage !== undefined) lines.push(`主页：${homepage}`);
  return lines;
}

/** 父包身份串：错误与回执统一用这一个写法。 */
export { derivationParentLabel };
