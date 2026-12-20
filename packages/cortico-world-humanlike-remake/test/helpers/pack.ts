/** 测试用 Playbook 包夹具：在临时目录里写出真实的包文件集合。 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ToolFixture {
  readonly id: string;
  readonly implementation?: string;
  readonly permissions?: readonly string[];
  readonly input?: Record<string, unknown>;
}

export interface ModuleFixture {
  readonly id: string;
  readonly when?: readonly string[];
  readonly unless?: readonly string[];
  readonly inject?: readonly string[];
  readonly priority?: number;
  readonly prompt?: string;
  readonly enabledBy?: string;
  /** 模块读取的面板键：工具 ctx.panel 与 {{panel.key}} 都只认这些。 */
  readonly reads?: readonly string[];
  /** 模块的受审代码入口（相对包根）；对应文件写在 PackFixture.code 里。 */
  readonly code?: string;
  /** 模块的沙箱 UI 文档（相对包根）；对应文件写在 PackFixture.ui 里。 */
  readonly ui?: string;
  /** 模块的 .js UI 脚本（相对包根）；对应文件写在 PackFixture.code 里。 */
  readonly uiScript?: string;
  readonly tools?: readonly ToolFixture[];
}

export interface PackFixture {
  readonly id?: string;
  readonly version?: string;
  readonly modules?: readonly ModuleFixture[];
  /** 包级常驻内容：写进 always.md 并在清单里引用。 */
  readonly always?: string;
  /** 面板键：写一个最小合法面板文件，供模块的 enabledBy 引用。 */
  readonly panelKeys?: readonly string[];
  /** 受审代码文件：路径 → 正文；每个路径都写进根清单 code。 */
  readonly code?: Readonly<Record<string, string>>;
  /** 沙箱 UI 文件：路径 → 正文；每个路径都写进根清单 ui。 */
  readonly ui?: Readonly<Record<string, string>>;
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function defaultModule(overrides: Partial<ModuleFixture> = {}): ModuleFixture {
  return {
    id: 'lookup',
    when: ['always'],
    inject: ['static_prefix', 'tool_receipt'],
    priority: 10,
    tools: [{ id: 'lookup_local' }],
    ...overrides,
  };
}

/** 极简纯提示词包：没有工具，只走当轮事件附注，用来验证零工具调用的一轮。 */
export function purePromptPack(overrides: Partial<ModuleFixture> = {}): ModuleFixture[] {
  return [
    defaultModule({
      id: 'voice',
      when: ['always'],
      inject: ['turn_event'],
      tools: [],
      prompt: '口风提示：先听人说完，再答。\n',
      ...overrides,
    }),
  ];
}

function toolYaml(tool: ToolFixture): string[] {
  const lines = [
    `  - id: ${tool.id}`,
    `    implementation: ${tool.implementation ?? 'builtin.local_dictionary'}`,
    `    permissions: [${(tool.permissions ?? ['dictionary.read_current_session']).join(', ')}]`,
  ];
  if (tool.input !== undefined) lines.push(`    input: ${JSON.stringify(tool.input)}`);
  return lines;
}

function moduleYaml(module: ModuleFixture): string {
  const tools = module.tools ?? [];
  const lines = [
    `id: ${module.id}`,
    `when: [${(module.when ?? ['always']).join(', ')}]`,
    `unless: [${(module.unless ?? []).join(', ')}]`,
    `inject: [${(module.inject ?? ['static_prefix']).join(', ')}]`,
    ...(module.priority === undefined ? [] : [`priority: ${module.priority}`]),
    ...(module.enabledBy === undefined ? [] : [`enabledBy: ${module.enabledBy}`]),
    ...(module.reads === undefined ? [] : [`reads: [${module.reads.join(', ')}]`]),
    ...(module.code === undefined ? [] : [`code: ${module.code}`]),
    ...(module.ui === undefined ? [] : [`ui: ${module.ui}`]),
    ...(module.uiScript === undefined ? [] : [`uiScript: ${module.uiScript}`]),
    `prompt: modules/${module.id}/prompt.md`,
  ];
  if (tools.length === 0) {
    lines.push('tools: []');
  } else {
    lines.push('tools:');
    for (const tool of tools) lines.push(...toolYaml(tool));
  }
  return `${lines.join('\n')}\n`;
}

/** 写一个完整的包到 root/<id>/；返回包目录。 */
export function writePack(root: string, fixture: PackFixture = {}): string {
  const id = fixture.id ?? 'test-pack';
  const version = fixture.version ?? '0.1.0';
  const dir = join(root, id);
  const modules = fixture.modules ?? [defaultModule()];
  const modulePaths: string[] = [];

  for (const module of modules) {
    const modulePath = `modules/${module.id}/module.yaml`;
    modulePaths.push(modulePath);
    const file = join(dir, modulePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, moduleYaml(module), 'utf8');
    writeFileSync(
      join(dir, `modules/${module.id}/prompt.md`),
      module.prompt ?? `模块 ${module.id} 的固定提示词。\n`,
      'utf8',
    );
  }

  mkdirSync(dir, { recursive: true });
  const codeFiles = Object.keys(fixture.code ?? {});
  for (const [path, text] of Object.entries(fixture.code ?? {})) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  }
  const uiFiles = Object.keys(fixture.ui ?? {});
  for (const [path, text] of Object.entries(fixture.ui ?? {})) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  }
  if (fixture.always !== undefined) {
    writeFileSync(join(dir, 'always.md'), fixture.always, 'utf8');
  }
  if (fixture.panelKeys !== undefined) {
    const lines = fixture.panelKeys.flatMap((key) => [
      `${key}:`,
      '  type: boolean',
      '  default: true',
      '  label: 测试开关',
      '  description: 测试用的面板开关',
      '  storage: 壳的设置命名空间（settings.json）',
      '  privacy: 不读取聊天以外的数据',
      '  recover: 在面板里重新打开即可',
    ]);
    mkdirSync(join(dir, 'panel'), { recursive: true });
    writeFileSync(join(dir, 'panel', 'fields.yaml'), `${lines.join('\n')}\n`, 'utf8');
  }
  writeFileSync(
    join(dir, 'playbook.yaml'),
    [
      `id: ${id}`,
      `version: '${version}'`,
      'schemaVersion: 1',
      'hostApi: 6',
      `modules: [${modulePaths.join(', ')}]`,
      ...(codeFiles.length === 0 ? [] : [`code: [${codeFiles.join(', ')}]`]),
      ...(uiFiles.length === 0 ? [] : [`ui: [${uiFiles.join(', ')}]`]),
      ...(fixture.always === undefined ? [] : ['always: always.md']),
      ...(fixture.panelKeys === undefined ? [] : ['panel: panel/fields.yaml']),
      '',
    ].join('\n'),
    'utf8',
  );
  return dir;
}
