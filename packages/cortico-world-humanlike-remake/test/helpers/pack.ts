/** 测试用 Playbook 包夹具：在临时目录里写出真实的包文件集合。 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ToolFixture {
  readonly id: string;
  /** 有它就是实现绑定；没有就是声明式工具（#54）。 */
  readonly implementation?: string;
  readonly permissions?: readonly string[];
  /** 调用方（#120）：缺省不写，由校验器归一化为 ['model']。 */
  readonly callers?: readonly string[];
  readonly input?: Record<string, unknown>;
  /** pack.run 的受控状态替换绑定（#123）：原样写进实现绑定。 */
  readonly runState?: Record<string, unknown>;
  readonly output?: Record<string, unknown>;
  /** 声明式工具：说明、动作序列与结果模板。 */
  readonly description?: string;
  readonly actions?: readonly Record<string, unknown>[];
  readonly result?: string;
}

export interface ModuleFixture {
  readonly id: string;
  readonly when?: readonly string[];
  readonly unless?: readonly string[];
  readonly inject?: readonly string[];
  readonly priority?: number;
  readonly prompt?: string;
  /** 提示词文件路径（相对包根）：两个模块共用一份正文时用它。 */
  readonly promptPath?: string;
  readonly enabledBy?: string;
  /** 模块读取的面板键：工具 ctx.panel 与 {{panel.key}} 都只认这些。 */
  readonly reads?: readonly string[];
  /** 凭据绑定（#124）：模块要读的凭据面板键，经 context.credential 交付。 */
  readonly credentials?: readonly string[];
  /** 模块依赖：这些模块必须先挂载。 */
  readonly requires?: readonly string[];
  /** 模块的受审代码入口（相对包根）；对应文件写在 PackFixture.code 里。 */
  readonly code?: string;
  /** 模块的沙箱 UI 文档（相对包根）；对应文件写在 PackFixture.ui 里。 */
  readonly ui?: string;
  /** 模块的 .js UI 脚本（相对包根）；对应文件写在 PackFixture.code 里。 */
  readonly uiScript?: string;
  readonly tools?: readonly ToolFixture[];
  /** 声明式状态（#52）与工具上限（#54）：原样写进模块清单。 */
  readonly state?: readonly Record<string, unknown>[];
  /** 数据集合（#60）：原样写进模块清单。 */
  readonly collections?: readonly Record<string, unknown>[];
  readonly toolLimits?: Readonly<Record<string, number>>;
  /** 作者推荐的运行时限（#124，毫秒）：只可缩短默认 10 秒。 */
  readonly recommendedTimeoutMs?: number;
  /** 联网能力（#124）：主机允许清单 + 每主机用途；原样写进模块清单。 */
  readonly network?: readonly { readonly host: string; readonly purpose: string }[];
  /** 模型代理能力（#124）：写 `model: true` 声明。 */
  readonly model?: boolean;
  /** 运行模式（#124）：写 `run: once | resident`。 */
  readonly run?: 'once' | 'resident';
  readonly rules?: readonly Record<string, unknown>[];
  /** 模块事件（#57）与事件上限：原样写进模块清单。 */
  readonly events?: Readonly<Record<string, unknown>>;
  readonly eventLimits?: Readonly<Record<string, number>>;
  /** 声明式界面（#55）与它的资源上限：原样写进模块清单。 */
  readonly uiView?: Readonly<Record<string, unknown>>;
  readonly uiLimits?: Readonly<Record<string, number>>;
  /** 状态机（#58）与它的资源上限：原样写进模块清单。 */
  readonly machine?: Readonly<Record<string, unknown>>;
  readonly machineLimits?: Readonly<Record<string, number>>;
  /** 时间规则（#59）与它的资源上限：原样写进模块清单。 */
  readonly timeRules?: readonly Record<string, unknown>[];
  readonly timeLimits?: Readonly<Record<string, number>>;
}

export interface PackFixture {
  readonly id?: string;
  readonly version?: string;
  readonly modules?: readonly ModuleFixture[];
  /** 包级常驻内容：写进 always.md 并在清单里引用。 */
  readonly always?: string;
  /** 面板键：写一个最小合法面板文件，供模块的 enabledBy 引用。 */
  readonly panelKeys?: readonly string[];
  /** 凭据字段（#124）：写一个 type=credential 的面板字段（无 default）。 */
  readonly credentialKeys?: readonly string[];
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
    `    permissions: [${(tool.permissions ?? ['dictionary.read_current_session']).join(', ')}]`,
  ];
  if (tool.callers !== undefined) lines.push(`    callers: [${tool.callers.join(', ')}]`);
  // 有 actions 才是声明式工具；否则仍是实现绑定（缺省绑本地词典，保持旧夹具语义）。
  if (tool.actions !== undefined) {
    lines.push(`    description: ${JSON.stringify(tool.description ?? `工具 ${tool.id}`)}`);
    lines.push(`    actions: ${JSON.stringify(tool.actions)}`);
    if (tool.result !== undefined) lines.push(`    result: ${JSON.stringify(tool.result)}`);
  } else {
    lines.push(`    implementation: ${tool.implementation ?? 'builtin.local_dictionary'}`);
  }
  if (tool.input !== undefined) lines.push(`    input: ${JSON.stringify(tool.input)}`);
  if (tool.runState !== undefined) lines.push(`    runState: ${JSON.stringify(tool.runState)}`);
  if (tool.output !== undefined) lines.push(`    output: ${JSON.stringify(tool.output)}`);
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
    ...(module.credentials === undefined ? [] : [`credentials: [${module.credentials.join(', ')}]`]),
    ...(module.requires === undefined ? [] : [`requires: [${module.requires.join(', ')}]`]),
    ...(module.code === undefined ? [] : [`code: ${module.code}`]),
    ...(module.ui === undefined ? [] : [`ui: ${module.ui}`]),
    ...(module.uiScript === undefined ? [] : [`uiScript: ${module.uiScript}`]),
    ...(module.state === undefined ? [] : [`state: ${JSON.stringify(module.state)}`]),
    ...(module.collections === undefined ? [] : [`collections: ${JSON.stringify(module.collections)}`]),
    ...(module.rules === undefined ? [] : [`rules: ${JSON.stringify(module.rules)}`]),
    ...(module.events === undefined ? [] : [`events: ${JSON.stringify(module.events)}`]),
    ...(module.eventLimits === undefined ? [] : [`eventLimits: ${JSON.stringify(module.eventLimits)}`]),
    ...(module.toolLimits === undefined ? [] : [`toolLimits: ${JSON.stringify(module.toolLimits)}`]),
    ...(module.recommendedTimeoutMs === undefined ? [] : [`recommendedTimeoutMs: ${module.recommendedTimeoutMs}`]),
    ...(module.network === undefined ? [] : [`network: ${JSON.stringify(module.network)}`]),
    ...(module.model === true ? ['model: true'] : []),
    ...(module.run === undefined ? [] : [`run: ${module.run}`]),
    ...(module.uiView === undefined ? [] : [`uiView: ${JSON.stringify(module.uiView)}`]),
    ...(module.uiLimits === undefined ? [] : [`uiLimits: ${JSON.stringify(module.uiLimits)}`]),
    ...(module.machine === undefined ? [] : [`machine: ${JSON.stringify(module.machine)}`]),
    ...(module.machineLimits === undefined ? [] : [`machineLimits: ${JSON.stringify(module.machineLimits)}`]),
    ...(module.timeRules === undefined ? [] : [`timeRules: ${JSON.stringify(module.timeRules)}`]),
    ...(module.timeLimits === undefined ? [] : [`timeLimits: ${JSON.stringify(module.timeLimits)}`]),
    `prompt: ${module.promptPath ?? `modules/${module.id}/prompt.md`}`,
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
    const promptFile = join(dir, module.promptPath ?? `modules/${module.id}/prompt.md`);
    mkdirSync(dirname(promptFile), { recursive: true });
    writeFileSync(promptFile, module.prompt ?? `模块 ${module.id} 的固定提示词。\n`, 'utf8');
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
  if (fixture.panelKeys !== undefined || fixture.credentialKeys !== undefined) {
    const lines = (fixture.panelKeys ?? []).flatMap((key) => [
      `${key}:`,
      '  type: boolean',
      '  default: true',
      '  label: 测试开关',
      '  description: 测试用的面板开关',
      '  storage: 壳的设置命名空间（settings.json）',
      '  privacy: 不读取聊天以外的数据',
      '  recover: 在面板里重新打开即可',
    ]);
    // 凭据字段（#124）：type=credential，没有 default/min/max/values。
    for (const key of fixture.credentialKeys ?? []) {
      lines.push(
        `${key}:`,
        '  type: credential',
        '  label: 测试凭据',
        '  description: 测试用的凭据字段',
        '  storage: 宿主密钥存储',
        '  privacy: 不回显、不进提示词与回执',
        '  recover: 在面板里重新填写即可',
      );
    }
    mkdirSync(join(dir, 'panel'), { recursive: true });
    writeFileSync(join(dir, 'panel', 'fields.yaml'), `${lines.join('\n')}\n`, 'utf8');
  }
  writeFileSync(
    join(dir, 'playbook.yaml'),
    [
      `id: ${id}`,
      `version: '${version}'`,
      'schemaVersion: 2',
      'hostApi: 6',
      `modules: [${modulePaths.join(', ')}]`,
      ...(codeFiles.length === 0 ? [] : [`code: [${codeFiles.join(', ')}]`]),
      ...(uiFiles.length === 0 ? [] : [`ui: [${uiFiles.join(', ')}]`]),
      ...(fixture.always === undefined ? [] : ['always: always.md']),
      ...(fixture.panelKeys === undefined && fixture.credentialKeys === undefined
        ? []
        : ['panel: panel/fields.yaml']),
      '',
    ].join('\n'),
    'utf8',
  );
  return dir;
}
