/**
 * 图片事实提取：内容哈希、可选感知哈希、表情/上下文标签、可选视觉描述。
 *
 * 默认零依赖：sharp 只在装了的时候用于 dHash；没装就退回内容哈希。
 * 像素级 CLIP 需要模型与图像解码，未配置时由调用方降级到 tags/caption。
 */
import { createHash } from 'node:crypto'
import { clipText } from './redact.ts'

const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>

export interface ImageFacts {
  contentHash: string
  perceptualHash: string
  mime: string
  kb: number
  tags: string[]
}

export function contentHashOf(bytes: Uint8Array): string {
  return createHash('sha1').update(bytes).digest('hex').slice(0, 16)
}

/** 8x8 差值哈希；没有图像解码器时返回空串，调用方回退到内容哈希。 */
export async function perceptualHashOf(bytes: Uint8Array): Promise<string> {
  try {
    const mod = await dynamicImport('sharp') as {
      default?: (input: Uint8Array) => {
        greyscale(): { resize(w: number, h: number, opts: { fit: string }): { raw(): { toBuffer(): Promise<Buffer> } } }
      }
    }
    const sharp = mod.default
    if (!sharp) return ''
    const raw = await sharp(bytes).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer()
    let bits = ''
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) bits += raw[y * 9 + x]! > raw[y * 9 + x + 1]! ? '1' : '0'
    }
    return BigInt(`0b${bits}`).toString(16).padStart(16, '0')
  } catch {
    return ''
  }
}

const EMOJI_RE = /(?:\p{Extended_Pictographic}|\p{Emoji_Component})[\u{FE0F}\u{20E3}\u{1F3FB}-\u{1F3FF}\u{200D}\p{Extended_Pictographic}]*/gu

/** 从文本里抽表情符号（含 ZWJ 组合与肤色修饰）。 */
export function emojiTags(text: string): string[] {
  const out = new Set<string>()
  for (const match of String(text ?? '').matchAll(EMOJI_RE)) {
    const value = match[0].trim()
    if (value && /\p{Extended_Pictographic}/u.test(value)) out.add(value)
  }
  return [...out].slice(0, 12)
}

/** 图片没有像素语义时的标签：平台占位符、上下文表情、文件名线索。 */
export function contextTags(input: { fallbackText?: string; nearbyText?: string; name?: string }): string[] {
  const tags = new Set<string>()
  const blob = `${input.fallbackText ?? ''} ${input.nearbyText ?? ''} ${input.name ?? ''}`
  if (/表情|sticker|meme|梗图/i.test(blob)) tags.add('表情包')
  if (/图片|image|photo|截图|screenshot/i.test(blob)) tags.add('图片')
  if (/截图|screenshot/i.test(blob)) tags.add('截图')
  for (const tag of emojiTags(blob)) tags.add(tag)
  return [...tags].slice(0, 16)
}

export async function imageFacts(bytes: Uint8Array, mime: string, ctx: { fallbackText?: string; nearbyText?: string; name?: string } = {}): Promise<ImageFacts> {
  const perceptual = await perceptualHashOf(bytes)
  return {
    contentHash: contentHashOf(bytes),
    perceptualHash: perceptual,
    mime,
    kb: Math.round(bytes.byteLength / 102.4) / 10,
    tags: contextTags(ctx),
  }
}

/** 可选的视觉描述：只在用户配置了 OpenAI 兼容视觉模型时调用。 */
export async function captionImage(bytes: Uint8Array, mime: string, opts: { baseUrl: string; apiKey?: string; model: string; timeoutMs?: number }): Promise<string> {
  if (!opts.baseUrl || !opts.model) return ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000)
  timer.unref?.()
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`
    const res = await fetch(`${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: opts.model,
        max_tokens: 120,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '用一句不超过 40 字的中文描述这张表情包/梗图：画面、文字、情绪。不要客套。' },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` } },
          ],
        }],
      }),
    })
    if (!res.ok) return ''
    const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
    return clipText((body.choices?.[0]?.message?.content ?? '').trim(), 120)
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}
