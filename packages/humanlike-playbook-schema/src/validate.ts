/**
 * Playbook 静态校验：只看文件集合的路径、大小、引用与声明，不执行包内任何内容。
 * 文件读取由调用方注入（壳用 node:fs，工坊用用户选择的目录/文件），本文件保持浏览器安全。
 */
import { parse } from 'yaml'
import {
  EXECUTABLE_EXTENSIONS,
  MAX_FILES,
  MAX_FILE_BYTES,
  PACK_ID_PATTERN,
  PANEL_FIELD_TYPES,
  PANEL_KEY_PATTERN,
  ROOT_FILE,
  SCHEMA_VERSION,
  SEMVER_PATTERN,
  SUPPORTED_HOST_APIS,
  TRIGGER_VOCABULARY,
} from './constants.ts'
import type {
  ModuleManifest,
  PackSource,
  Playbook,
  ToolBinding,
  ValidateOptions,
  ValidationIssue,
  ValidationResult,
} from './types.ts'

type AddIssue = (code: string, message: string, file?: string, field?: string) => void

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const byteLength = (text: string): number => new TextEncoder().encode(text).length

type PathResult =
  | { ok: true; path: string }
  | { ok: false; code: string; message: string }

/** 安全相对路径：只用 /、不以 / 或盘符开头、不跳出包根。 */
function normalizePath(raw: string): PathResult {
  if (raw.includes('\\')) {
    return { ok: false, code: 'E_PATH_BACKSLASH', message: '路径只能用 / 作分隔符' }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, code: 'E_PATH_ABSOLUTE', message: '路径必须相对包根' }
  }
  const parts = raw.split('/')
  if (parts.some((part) => part === '..')) {
    return { ok: false, code: 'E_PATH_ESCAPE', message: '路径不能跳出包根' }
  }
  const clean = parts.filter((part) => part !== '' && part !== '.').join('/')
  if (!clean) {
    return { ok: false, code: 'E_PATH_EMPTY', message: '路径不能为空' }
  }
  return { ok: true, path: clean }
}

function extensionOf(path: string): string {
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  return dot > slash ? path.slice(dot).toLowerCase() : ''
}

/** hostApi 接受 6、'6'、'>=6' 或 '>=6 <7'。 */
function hostApiSupported(value: unknown, supported: readonly number[]): boolean {
  if (typeof value === 'number') return supported.includes(value)
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (/^\d+$/.test(text)) return supported.includes(Number(text))
  const range = /^>=\s*(\d+)(?:\s*<\s*(\d+))?$/.exec(text)
  if (!range) return false
  const min = Number(range[1] ?? '')
  const maxText = range[2]
  const max = maxText === undefined ? Number.POSITIVE_INFINITY : Number(maxText)
  return supported.some((api) => api >= min && api < max)
}

function normalizeTrigger(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value]
  if (isStringArray(value) && value.length > 0) return value
  return undefined
}

function validatePanelField(field: unknown, file: string, key: string, add: AddIssue): void {
  if (!isRecord(field)) {
    add('E_PANEL_FIELD', '字段声明必须是对象', file, key)
    return
  }
  const type = field.type
  if (typeof type !== 'string' || !(PANEL_FIELD_TYPES as readonly string[]).includes(type)) {
    add('E_PANEL_FIELD', `type 必须是 ${PANEL_FIELD_TYPES.join('、')}`, file, key)
  }
  for (const required of ['label', 'description', 'storage', 'privacy', 'recover']) {
    if (!isNonEmptyString(field[required])) {
      add('E_PANEL_FIELD', `必须写 ${required}`, file, key)
    }
  }
  if (!('default' in field)) {
    add('E_PANEL_FIELD', '必须写 default', file, key)
  }
  if (type === 'boolean' && typeof field.default !== 'boolean') {
    add('E_PANEL_FIELD', 'boolean 的 default 必须是布尔值', file, key)
  }
  if (type === 'number') {
    if (typeof field.default !== 'number') add('E_PANEL_FIELD', 'number 的 default 必须是数字', file, key)
    if (field.min !== undefined && typeof field.min !== 'number') add('E_PANEL_FIELD', 'min 必须是数字', file, key)
    if (field.max !== undefined && typeof field.max !== 'number') add('E_PANEL_FIELD', 'max 必须是数字', file, key)
    if (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) {
      add('E_PANEL_FIELD', 'min 不能大于 max', file, key)
    }
  }
  if (type === 'enum') {
    const values = field.values
    if (!isStringArray(values) || values.length === 0) {
      add('E_PANEL_FIELD', 'enum 必须有非空 values', file, key)
    } else if (!values.includes(String(field.default))) {
      add('E_PANEL_FIELD', 'enum 的 default 必须在 values 里', file, key)
    }
  }
  if (field.dependsOn !== undefined && !isStringArray(field.dependsOn)) {
    add('E_PANEL_FIELD', 'dependsOn 必须是字符串数组', file, key)
  }
}

export function validatePack(source: PackSource, options: ValidateOptions = {}): ValidationResult {
  const issues: ValidationIssue[] = []
  const add: AddIssue = (code, message, file, field) => {
    issues.push({
      severity: 'error',
      code,
      message,
      ...(file === undefined ? {} : { file }),
      ...(field === undefined ? {} : { field }),
    })
  }

  const maxFiles = options.maxFiles ?? MAX_FILES
  const maxBytes = options.maxFileBytes ?? MAX_FILE_BYTES
  const vocabulary = options.triggerVocabulary ?? TRIGGER_VOCABULARY
  const supportedSchema = options.supportedSchemaVersion ?? SCHEMA_VERSION
  const supportedApis = options.supportedHostApis ?? SUPPORTED_HOST_APIS
  const registry = options.implementations

  // 1. 文件集合：路径、重复、大小、可执行扩展名。
  const files = new Map<string, string>()
  for (const file of source.files) {
    const normalized = normalizePath(file.path)
    if (!normalized.ok) {
      add(normalized.code, normalized.message, file.path)
      continue
    }
    if (files.has(normalized.path)) {
      add('E_DUP_FILE', '同一路径出现了两次', normalized.path)
      continue
    }
    if (byteLength(file.text) > maxBytes) {
      add('E_FILE_SIZE', `文件超过 ${maxBytes} 字节`, normalized.path)
      continue
    }
    const ext = extensionOf(normalized.path)
    if (EXECUTABLE_EXTENSIONS.includes(ext)) {
      add('E_EXECUTABLE_FILE', `包内不允许可执行文件（${ext}）`, normalized.path)
    }
    files.set(normalized.path, file.text)
  }
  if (files.size > maxFiles) {
    add('E_FILE_COUNT', `文件数 ${files.size} 超过上限 ${maxFiles}`)
  }

  const parseDoc = (path: string): unknown => {
    const text = files.get(path)
    if (text === undefined) return undefined
    try {
      return parse(text)
    } catch (error) {
      add('E_YAML_PARSE', error instanceof Error ? error.message : String(error), path)
      return undefined
    }
  }

  // 2. 根清单。
  if (!files.has(ROOT_FILE)) {
    add('E_ROOT_MISSING', `包根必须有 ${ROOT_FILE}`, ROOT_FILE)
    return { ok: false, issues }
  }
  const root = parseDoc(ROOT_FILE)
  if (!isRecord(root)) {
    add('E_ROOT_SHAPE', `${ROOT_FILE} 必须是对象`, ROOT_FILE)
    return { ok: false, issues }
  }

  if (typeof root.id !== 'string' || !PACK_ID_PATTERN.test(root.id)) {
    add('E_ID_PATTERN', 'id 必须是 1–64 位小写字母、数字、点、下划线或连字符，且以字母或数字开头', ROOT_FILE, 'id')
  }
  if (typeof root.version !== 'string' || !SEMVER_PATTERN.test(root.version)) {
    add('E_VERSION_PACK', 'version 必须是 semver（如 0.1.0）', ROOT_FILE, 'version')
  }
  if (typeof root.schemaVersion !== 'number' || !Number.isInteger(root.schemaVersion) || root.schemaVersion < 1) {
    add('E_ROOT_FIELD', 'schemaVersion 必须是正整数', ROOT_FILE, 'schemaVersion')
  } else if (root.schemaVersion !== supportedSchema) {
    add(
      'E_VERSION_SCHEMA',
      `清单格式版本 ${root.schemaVersion} 与当前支持的 ${supportedSchema} 不一致：请升级壳，或在工坊里降级后重新导出`,
      ROOT_FILE,
      'schemaVersion',
    )
  }
  if (!hostApiSupported(root.hostApi, supportedApis)) {
    add(
      'E_VERSION_HOST',
      `hostApi ${JSON.stringify(root.hostApi)} 不包含当前支持的世界 API ${supportedApis.join('、')}：请升级壳或改包`,
      ROOT_FILE,
      'hostApi',
    )
  }

  const modulePaths: string[] = []
  if (!isStringArray(root.modules) || root.modules.length === 0) {
    add('E_ROOT_FIELD', 'modules 必须是非空的路径数组', ROOT_FILE, 'modules')
  } else {
    for (const ref of root.modules) {
      const normalized = normalizePath(ref)
      if (!normalized.ok) {
        add(normalized.code, normalized.message, ROOT_FILE, 'modules')
      } else if (!files.has(normalized.path)) {
        add('E_REF_MISSING', `引用的文件不存在：${normalized.path}`, ROOT_FILE, 'modules')
      } else {
        modulePaths.push(normalized.path)
      }
    }
  }

  // 3. 面板。
  const panelKeys = new Set<string>()
  if (root.panel !== undefined) {
    if (typeof root.panel !== 'string') {
      add('E_ROOT_FIELD', 'panel 必须是路径字符串', ROOT_FILE, 'panel')
    } else {
      const normalized = normalizePath(root.panel)
      if (!normalized.ok) {
        add(normalized.code, normalized.message, ROOT_FILE, 'panel')
      } else if (!files.has(normalized.path)) {
        add('E_REF_MISSING', `引用的文件不存在：${normalized.path}`, ROOT_FILE, 'panel')
      } else {
        const panel = parseDoc(normalized.path)
        if (!isRecord(panel)) {
          add('E_PANEL_SHAPE', '面板必须是「键 → 字段声明」的对象', normalized.path)
        } else {
          for (const [key, field] of Object.entries(panel)) {
            if (!PANEL_KEY_PATTERN.test(key)) {
              add('E_PANEL_FIELD', `面板键不合法：${key}`, normalized.path, key)
            }
            panelKeys.add(key)
            validatePanelField(field, normalized.path, key, add)
          }
        }
      }
    }
  }

  // 4. 测试用例文件：只检查形状与唯一 ID。
  if (root.tests !== undefined) {
    if (typeof root.tests !== 'string') {
      add('E_ROOT_FIELD', 'tests 必须是路径字符串', ROOT_FILE, 'tests')
    } else {
      const normalized = normalizePath(root.tests)
      if (!normalized.ok) {
        add(normalized.code, normalized.message, ROOT_FILE, 'tests')
      } else if (!files.has(normalized.path)) {
        add('E_REF_MISSING', `引用的文件不存在：${normalized.path}`, ROOT_FILE, 'tests')
      } else {
        const cases = parseDoc(normalized.path)
        if (!Array.isArray(cases)) {
          add('E_TESTS_SHAPE', '测试用例必须是数组', normalized.path)
        } else {
          const ids = new Set<string>()
          cases.forEach((item, index) => {
            if (!isRecord(item) || !isNonEmptyString(item.id)) {
              add('E_TESTS_SHAPE', '每个用例必须有非空 id', normalized.path, `[${index}].id`)
            } else if (ids.has(item.id)) {
              add('E_DUP_TEST_ID', `用例 id 重复：${item.id}`, normalized.path, `[${index}].id`)
            } else {
              ids.add(item.id)
            }
          })
        }
      }
    }
  }

  // 5. 模块。
  const modules: ModuleManifest[] = []
  const moduleIds = new Set<string>()
  const toolIds = new Set<string>()
  for (const path of modulePaths) {
    const doc = parseDoc(path)
    if (!isRecord(doc)) {
      add('E_MODULE_SHAPE', '模块声明必须是对象', path)
      continue
    }

    let moduleId = ''
    if (typeof doc.id !== 'string' || !PACK_ID_PATTERN.test(doc.id)) {
      add('E_ID_PATTERN', '模块 id 不合法', path, 'id')
    } else if (moduleIds.has(doc.id)) {
      add('E_DUP_MODULE_ID', `模块 id 重复：${doc.id}`, path, 'id')
    } else {
      moduleIds.add(doc.id)
      moduleId = doc.id
    }

    const when = normalizeTrigger(doc.when)
    if (when === undefined) {
      add('E_TRIGGER_UNKNOWN', 'when 必须是触发词或触发词数组', path, 'when')
    } else {
      for (const token of when) {
        if (!vocabulary.includes(token)) add('E_TRIGGER_UNKNOWN', `未知触发词：${token}`, path, 'when')
      }
    }

    const unless = doc.unless === undefined ? [] : normalizeTrigger(doc.unless)
    if (unless === undefined) {
      add('E_TRIGGER_UNKNOWN', 'unless 必须是触发词或触发词数组', path, 'unless')
    } else {
      for (const token of unless) {
        if (!vocabulary.includes(token)) add('E_TRIGGER_UNKNOWN', `未知触发词：${token}`, path, 'unless')
      }
    }

    if (doc.priority !== undefined && !Number.isInteger(doc.priority)) {
      add('E_MODULE_FIELD', 'priority 必须是整数', path, 'priority')
    }
    if (doc.conflictGroup !== undefined && !isNonEmptyString(doc.conflictGroup)) {
      add('E_MODULE_FIELD', 'conflictGroup 必须是非空字符串', path, 'conflictGroup')
    }

    let prompt = ''
    if (typeof doc.prompt !== 'string') {
      add('E_MODULE_FIELD', 'prompt 必须是路径', path, 'prompt')
    } else {
      const normalized = normalizePath(doc.prompt)
      if (!normalized.ok) {
        add(normalized.code, normalized.message, path, 'prompt')
      } else if (!files.has(normalized.path)) {
        add('E_REF_MISSING', `提示词文件不存在：${normalized.path}`, path, 'prompt')
      } else {
        prompt = normalized.path
      }
    }

    let enabledBy: string | undefined
    if (doc.enabledBy !== undefined) {
      if (typeof doc.enabledBy !== 'string' || !panelKeys.has(doc.enabledBy)) {
        add('E_PANEL_KEY', `enabledBy 指向的面板键不存在：${String(doc.enabledBy)}`, path, 'enabledBy')
      } else {
        enabledBy = doc.enabledBy
      }
    }

    const tools: ToolBinding[] = []
    const toolsRaw = doc.tools === undefined ? [] : doc.tools
    if (!Array.isArray(toolsRaw)) {
      add('E_TOOL_SHAPE', 'tools 必须是数组（没有工具就写 []）', path, 'tools')
    } else {
      for (const raw of toolsRaw) {
        if (!isRecord(raw)) {
          add('E_TOOL_SHAPE', '工具绑定必须是对象', path, 'tools')
          continue
        }
        let toolId = ''
        if (!isNonEmptyString(raw.id)) {
          add('E_TOOL_SHAPE', '工具 id 必须是非空字符串', path, 'tools')
        } else if (toolIds.has(raw.id)) {
          add('E_DUP_TOOL_ID', `工具 id 重复：${raw.id}`, path, 'tools')
        } else {
          toolIds.add(raw.id)
          toolId = raw.id
        }

        let implementation = ''
        if (!isNonEmptyString(raw.implementation)) {
          add('E_TOOL_SHAPE', 'implementation 必须是非空字符串', path, 'tools')
        } else {
          implementation = raw.implementation
          if (registry !== undefined && !registry.has(implementation)) {
            add('E_UNKNOWN_IMPL', `未登记的预审实现：${implementation}`, path, 'tools')
          }
        }

        let permissions: string[] = []
        if (!isStringArray(raw.permissions)) {
          add('E_PERMISSION_MISSING', '必须声明 permissions 字符串数组', path, 'tools')
        } else {
          permissions = raw.permissions
          const required = registry?.get(implementation)?.permissions
          if (required !== undefined) {
            const missing = required.filter((permission) => !permissions.includes(permission))
            if (missing.length > 0) {
              add('E_PERMISSION_MISSING', `缺少实现要求的权限：${missing.join('、')}`, path, 'tools')
            }
          }
        }

        for (const key of ['input', 'output'] as const) {
          if (raw[key] !== undefined && !isRecord(raw[key])) {
            add('E_TOOL_SHAPE', `${key} 必须是对象`, path, 'tools')
          }
        }

        tools.push({ id: toolId, implementation, permissions })
      }
    }

    modules.push({
      id: moduleId,
      when: when ?? [],
      unless: unless ?? [],
      ...(typeof doc.priority === 'number' ? { priority: doc.priority } : {}),
      ...(typeof doc.conflictGroup === 'string' ? { conflictGroup: doc.conflictGroup } : {}),
      prompt,
      ...(enabledBy === undefined ? {} : { enabledBy }),
      tools,
    })
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const playbook: Playbook = {
    id: root.id as string,
    version: root.version as string,
    schemaVersion: root.schemaVersion as number,
    hostApi: root.hostApi as number | string,
    modules: modulePaths,
    ...(typeof root.panel === 'string' ? { panel: root.panel } : {}),
    ...(typeof root.tests === 'string' ? { tests: root.tests } : {}),
    ...(typeof root.always === 'string' ? { always: root.always } : {}),
  }
  return { ok: true, issues, playbook, modules }
}
