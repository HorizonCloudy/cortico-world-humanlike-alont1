/**
 * 老用户自定义提示词与自定义模块存储（<dataDir>/humanlike/custom.json）。
 *
 * 设计原则：
 * - 绝不改写用户的 CONSTITUTION.md 或 Persona Memory；
 * - 支持 append（保留内置 rpBoost 并追加）、replace（用自定义提示词替代 rpBoost）、off（仅注入自定义内容）；
 * - 支持最多 12 个独立开关的自定义模块，停用后 0 token 占用。
 */
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store-util.ts'

export type RpBoostMode = 'append' | 'replace' | 'off'
export type CustomModuleScope = 'all' | 'private' | 'group'

export interface CustomModule {
  id: string
  title: string
  content: string
  enabled: boolean
  scope: CustomModuleScope
  updatedAt: string
}

export interface CustomStoreData {
  version: 1
  rpBoostMode: RpBoostMode
  /** 仅在同一模型、同一会话多次出现同类套话时才提醒。旧档默认逐轮。 */
  repeatStyle?: boolean
  customPrompt: string
  modules: CustomModule[]
}

const MAX_PROMPT_CHARS = 3000
const MAX_MODULES = 12
const MAX_TITLE_CHARS = 32
const MAX_CONTENT_CHARS = 1500

function defaultData(): CustomStoreData {
  return { version: 1, rpBoostMode: 'append', customPrompt: '', modules: [] }
}

function normalizeScope(v: unknown): CustomModuleScope {
  return v === 'private' || v === 'group' ? v : 'all'
}

function normalizeMode(v: unknown): RpBoostMode {
  return v === 'replace' || v === 'off' ? v : 'append'
}

export class CustomStore {
  private readonly file: string
  private data: CustomStoreData = defaultData()

  constructor(dataDir: string) {
    this.file = join(dataDir, 'custom.json')
    this.load()
  }

  get(): CustomStoreData {
    return structuredClone(this.data)
  }

  get repeatStyle(): boolean {
    return this.data.repeatStyle === true
  }

  setPrompt(patch: { rpBoostMode?: RpBoostMode; customPrompt?: string; repeatStyle?: boolean }): CustomStoreData {
    if (patch.repeatStyle !== undefined) this.data.repeatStyle = patch.repeatStyle === true
    if (patch.rpBoostMode !== undefined) this.data.rpBoostMode = normalizeMode(patch.rpBoostMode)
    if (patch.customPrompt !== undefined) {
      this.data.customPrompt = String(patch.customPrompt ?? '').trim().slice(0, MAX_PROMPT_CHARS)
    }
    this.save()
    return this.get()
  }

  upsertModule(input: { id?: string; title: string; content: string; enabled?: boolean; scope?: CustomModuleScope }): CustomModule {
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
    const content = String(input.content ?? '').trim().slice(0, MAX_CONTENT_CHARS)
    if (!title) throw new Error('模块标题不能为空')
    if (!content) throw new Error('模块内容不能为空')
    const now = new Date().toISOString()
    const scope = normalizeScope(input.scope)
    const id = typeof input.id === 'string' && input.id.trim()
      ? input.id.trim()
      : `cm_${Date.now().toString(36).slice(-6)}_${Math.random().toString(36).slice(2, 5)}`
    const idx = this.data.modules.findIndex((m) => m.id === id)
    if (idx >= 0) {
      const prev = this.data.modules[idx]
      const next: CustomModule = {
        id,
        title,
        content,
        enabled: typeof input.enabled === 'boolean' ? input.enabled : prev.enabled,
        scope,
        updatedAt: now,
      }
      this.data.modules[idx] = next
      this.save()
      return structuredClone(next)
    }
    if (this.data.modules.length >= MAX_MODULES) {
      throw new Error(`最多支持 ${MAX_MODULES} 个自定义模块，请先删除不需要的模块`)
    }
    const created: CustomModule = {
      id,
      title,
      content,
      enabled: input.enabled !== false,
      scope,
      updatedAt: now,
    }
    this.data.modules.push(created)
    this.save()
    return structuredClone(created)
  }

  toggleModule(id: string, enabled: boolean): boolean {
    const mod = this.data.modules.find((m) => m.id === id)
    if (!mod) return false
    mod.enabled = !!enabled
    mod.updatedAt = new Date().toISOString()
    this.save()
    return true
  }

  deleteModule(id: string): boolean {
    const before = this.data.modules.length
    this.data.modules = this.data.modules.filter((m) => m.id !== id)
    if (this.data.modules.length === before) return false
    this.save()
    return true
  }

  builtinActive(enabled: boolean, configCustomPrompt?: string): boolean {
    if (!enabled || this.data.rpBoostMode === 'off') return false
    return this.data.rpBoostMode !== 'replace' || !(this.data.customPrompt || configCustomPrompt?.trim())
  }

  /** 按 rpBoostMode 合成最终的人味表达强化段（兼顾老用户原有记忆与规则）。 */
  renderRpBoost(builtinRpBoost: string, builtinEnabled: boolean, configCustomPrompt?: string): string {
    const userPrompt = this.data.customPrompt || String(configCustomPrompt ?? '').trim().slice(0, MAX_PROMPT_CHARS)
    const mode = this.data.rpBoostMode
    const active = this.builtinActive(builtinEnabled, configCustomPrompt)
    if (mode === 'off') {
      return userPrompt ? `## 自定义人味提示词\n\n${userPrompt}` : ''
    }
    if (mode === 'replace') {
      if (userPrompt) return `## 自定义人味提示词（已替代默认 rpBoost）\n\n${userPrompt}`
      return active ? builtinRpBoost : ''
    }
    // append
    const parts: string[] = []
    if (active) parts.push(builtinRpBoost)
    if (userPrompt) parts.push(`## 自定义补充提示词（优先兼顾你原有的记忆与规则）\n\n${userPrompt}`)
    return parts.join('\n\n')
  }

  /**
   * 将所有已启用的自定义模块渲染为前缀段落（停用的模块 0 token 占用）。
   * 传入 scopeFilter 时按真实场景物理裁剪：私聊不塞仅群聊模块，群聊不塞仅私聊模块。
   */
  renderEnabledModules(scopeFilter?: 'private' | 'group'): string[] {
    const out: string[] = []
    for (const m of this.data.modules) {
      if (!m.enabled || !m.content) continue
      if (scopeFilter === 'private' && m.scope === 'group') continue
      if (scopeFilter === 'group' && m.scope === 'private') continue
      const scopeTag = scopeFilter
        ? ''
        : m.scope === 'private' ? '（仅私聊生效）' : m.scope === 'group' ? '（仅群聊生效）' : ''
      out.push(`## ${m.title}${scopeTag}\n${m.content}`)
    }
    return out
  }

  /** 从磁盘重新加载自定义提示词与模块（用于备份恢复后即时生效）。 */
  reload(): void {
    this.load()
  }

  private load(): void {
    const raw = readJsonSafe<unknown>(this.file, () => null, 'custom.json')
    if (!raw || typeof raw !== 'object') {
      this.data = defaultData()
      return
    }
    const obj = raw as Partial<CustomStoreData>
    this.data = {
      version: 1,
      rpBoostMode: normalizeMode(obj.rpBoostMode),
      ...(typeof obj.repeatStyle === 'boolean' ? { repeatStyle: obj.repeatStyle } : {}),
      customPrompt: typeof obj.customPrompt === 'string' ? obj.customPrompt.slice(0, MAX_PROMPT_CHARS) : '',
      modules: Array.isArray(obj.modules)
        ? obj.modules
            .filter((m): m is CustomModule => !!m && typeof m === 'object' && typeof m.id === 'string' && typeof m.title === 'string' && typeof m.content === 'string')
            .slice(0, MAX_MODULES)
            .map((m) => ({
              id: m.id,
              title: m.title.slice(0, MAX_TITLE_CHARS),
              content: m.content.slice(0, MAX_CONTENT_CHARS),
              enabled: m.enabled !== false,
              scope: normalizeScope(m.scope),
              updatedAt: typeof m.updatedAt === 'string' ? m.updatedAt : new Date().toISOString(),
            }))
        : [],
    }
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data, 2)
  }
}
