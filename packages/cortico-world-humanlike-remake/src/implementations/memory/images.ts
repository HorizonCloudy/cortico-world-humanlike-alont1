/**
 * 图片记忆：没有解码器时只做内容哈希 + 上下文标签，不做 OCR、不做 CLIP。
 *
 * - 有字节：contentHash = sha256 前缀（16 位十六进制，带 `sha256-` 前缀便于识别）。
 * - 没有字节：contentHash = 上下文文本的 FNV 哈希（与文本记录同一套哈希）。
 * - 标签 = 显式标签 + 表情符号 + 上下文线索（表情包/图片/截图）。
 * - 正文 = `[图片] <标签> <旁边文字>`：与文本记录进同一条索引，按同一套嵌入检索。
 * - 不存像素本体；mime 只接受 image/*，字节长度只记数字。
 *
 * 字节来源只有宿主注入的 blob 端口：当前会话事件里的图片附件句柄，或调用方显式给的句柄。
 * 没有端口/句柄/字节时如实退回上下文哈希，不假装算过像素。
 */
import { createHash } from 'node:crypto';
import type { ImplementationContext, IncomingImageBlob } from '../../registry.ts';
import { clipText, memoryHash, memoryTagOf, normalizeMime } from './embedding.ts';

const EMOJI_RE =
  /(?:\p{Extended_Pictographic}|\p{Emoji_Component})[\u{FE0F}\u{20E3}\u{1F3FB}-\u{1F3FF}\u{200D}\p{Extended_Pictographic}]*/gu;

/** 从文本里抽表情符号（含 ZWJ 组合与肤色修饰）。 */
export function emojiTags(text: string): string[] {
  const out = new Set<string>();
  for (const match of String(text ?? '').matchAll(EMOJI_RE)) {
    const value = match[0].trim();
    if (value !== '' && /\p{Extended_Pictographic}/u.test(value)) out.add(value);
  }
  return [...out].slice(0, 12);
}

export interface ContextTagInput {
  readonly text?: string;
  readonly nearbyText?: string;
  readonly fallbackText?: string;
  readonly name?: string;
}

/** 没有像素语义时的标签：平台占位符、上下文表情、文件名线索。 */
export function contextTags(input: ContextTagInput): string[] {
  const blob = [input.text ?? '', input.nearbyText ?? '', input.fallbackText ?? '', input.name ?? ''].join(' ');
  const tags = new Set<string>();
  if (/表情|sticker|meme|梗图/i.test(blob)) tags.add('表情包');
  if (/图片|image|photo/i.test(blob)) tags.add('图片');
  if (/截图|screenshot/i.test(blob)) tags.add('截图');
  for (const tag of emojiTags(blob)) tags.add(tag);
  return [...tags].slice(0, 16);
}

/** sha256 前缀：不存原字节，只留可对账的短哈希。 */
export function sha256Prefix(bytes: Uint8Array, length = 16): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, Math.max(8, Math.min(64, length)));
}

export interface ImageDescriptorInput {
  /** 调用方给的说明/旁边文字（已脱敏）。 */
  readonly text: string;
  readonly nearbyText?: string;
  readonly fallbackText?: string;
  readonly name?: string;
  readonly tags?: readonly string[];
  readonly bytes?: Uint8Array;
  readonly mime?: string;
}

export interface ImageDescriptor {
  readonly text: string;
  readonly tags: string[];
  readonly contentHash: string;
  readonly mime?: string;
  readonly bytes?: number;
}

/**
 * 图片事实：标签先合并显式值、上下文线索与表情，再拼检索正文。
 * 有字节就哈希字节；没有就哈希正文（同一内容同一哈希）。
 */
export function imageDescriptor(input: ImageDescriptorInput): ImageDescriptor {
  const tags = [
    ...new Set(
      [...(input.tags ?? []), ...contextTags(input)]
        .map((tag) => memoryTagOf(tag))
        .filter((tag): tag is string => tag !== undefined),
    ),
  ].slice(0, 16);
  const body = clipText(input.text.replace(/^\[图片\]\s*/u, '').trim(), 320);
  const label = tags.length === 0 ? '[图片]' : `[图片] ${tags.join(' ')}`;
  const text = body === '' ? label : `${label} ${body}`;
  const mime = normalizeMime(input.mime);
  const contentHash =
    input.bytes === undefined ? memoryHash(text) : `sha256-${sha256Prefix(input.bytes)}`;
  return {
    text,
    tags,
    contentHash,
    ...(mime === undefined ? {} : { mime }),
    ...(input.bytes === undefined ? {} : { bytes: input.bytes.byteLength }),
  };
}

/**
 * 当轮来信里可自动选用的图片附件：只读当轮上下文里的 BlobRef，不扫历史。
 * 多人各发一张时发送者不唯一，宁可不选也不把别人的图并进新记录；
 * 没有唯一候选时返回 undefined，由调用方退回上下文哈希。
 */
export function latestImageBlob(ctx: ImplementationContext): IncomingImageBlob | undefined {
  const blobs = ctx.imageBlobs ?? [];
  if (blobs.length === 0) return undefined;
  const owners = new Set(blobs.map((blob) => blob.senderId ?? blob.senderKey));
  if (owners.size > 1) return undefined;
  return blobs[blobs.length - 1];
}

/** 解析句柄；没有 blob 端口或句柄无效时返回 undefined，由调用方退回上下文。 */
export function resolveBlob(
  ctx: ImplementationContext,
  handle: string,
): { bytes: Uint8Array; mime: string } | undefined {
  if (ctx.blob === undefined || handle.trim() === '') return undefined;
  try {
    return ctx.blob(handle.trim()) ?? undefined;
  } catch {
    return undefined;
  }
}
