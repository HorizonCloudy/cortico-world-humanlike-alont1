/**
 * 子模块注册表：查询、加载期对账与迁移等价。
 *
 * 只测壳内身份表与包清单的一致性：不启动 World、不联网、不读用户数据。
 * 迁移等价用随壳分发的包清单本身对账（工具顺序、开关键、面板声明），
 * 行为等价另由现成的 memory / learn / world 测试覆盖。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isToolBinding, panelSpecs, validatePack } from 'humanlike-playbook-schema';
import type { ModuleManifest } from 'humanlike-playbook-schema';
import { createModuleRegistry } from '../src/modules/registry.ts';
import { moduleKeyOf } from '../src/modules/types.ts';
import {
  IMPLEMENTATION_INFOS,
  IMPLEMENTATIONS,
  MODULE_REGISTRY,
  TURN_NOTE_PROVIDERS,
} from '../src/registry.ts';
import { MEMORY_IMPLEMENTATIONS, MEMORY_PANEL, MEMORY_TURN_NOTE } from '../src/implementations/memory.ts';
import { readPackDirectory } from '../src/loader.ts';
import { DEFAULT_PACK_DIR } from './helpers/default-pack.ts';
import { MEMORY_PACK_DIR } from './helpers/memory-pack.ts';

/** 最小模块清单：查询只看 id/reads/requires，其余字段给合法占位。 */
const manifest = (id: string, extra: Partial<ModuleManifest> = {}): ModuleManifest => ({
  id,
  when: ['always'],
  unless: [],
  inject: ['turn_event'],
  prompt: `modules/${id}/prompt.md`,
  tools: [],
  ...extra,
});

test('注册表查询：按模块 id 取实现、附注、面板键与 reads/requires 视图', () => {
  assert.equal(MODULE_REGISTRY.keyOf('memory'), moduleKeyOf('humanlike-memory', 'memory'));
  assert.equal(MODULE_REGISTRY.get('learn')?.packId, 'humanlike-default');
  assert.deepEqual(
    MODULE_REGISTRY.implementationIdsOf('memory'),
    MEMORY_IMPLEMENTATIONS.map((implementation) => implementation.id),
  );
  assert.deepEqual(
    MODULE_REGISTRY.implementationsOf('memory').map((implementation) => implementation.id),
    MEMORY_IMPLEMENTATIONS.map((implementation) => implementation.id),
  );
  // 附注只挂在标志性工具上，不按单个工具各写一份。
  assert.equal(MODULE_REGISTRY.toolNoteOf('memory', 'builtin.memory_recall'), MEMORY_TURN_NOTE);
  assert.equal(MODULE_REGISTRY.toolNoteOf('memory', 'builtin.memory_remember'), undefined);
  assert.equal(MODULE_REGISTRY.panelIdOf('memory'), MEMORY_PANEL);
  assert.equal(MODULE_REGISTRY.switchKeyOf('memory'), 'memory.enabled');
  assert.deepEqual(MODULE_REGISTRY.panelKeysOf('memory'), ['memory.enabled']);
  assert.equal(MODULE_REGISTRY.moduleOfPanelId(MEMORY_PANEL)?.moduleId, 'memory');
  assert.equal(MODULE_REGISTRY.moduleOfPanelKey('memory.enabled')?.moduleId, 'memory');

  const view = MODULE_REGISTRY.viewOf(
    'humanlike-memory',
    manifest('memory', { reads: ['memory.enabled'], requires: ['affinity'] }),
  );
  assert.ok(view);
  assert.deepEqual(view.reads, ['memory.enabled']);
  assert.deepEqual(view.requires, ['affinity']);
  assert.equal(view.key, 'humanlike-memory/memory');

  // 同名模块在别的包里不借用身份：视图为空，reads/requires 退回 manifest 原值。
  assert.equal(MODULE_REGISTRY.viewOf('other-pack', manifest('memory')), undefined);
  assert.deepEqual(MODULE_REGISTRY.readsOf('other-pack', manifest('memory', { reads: ['x'] })), ['x']);
  assert.deepEqual(MODULE_REGISTRY.requiresOf('other-pack', manifest('memory')), []);
});

test('learn 登记：四个实现、开关键，没有附注与维护面板', () => {
  assert.deepEqual(MODULE_REGISTRY.implementationIdsOf('learn'), [
    'builtin.learn_recall',
    'builtin.learn_note',
    'builtin.learn_forget',
    'builtin.learn_query',
  ]);
  assert.equal(MODULE_REGISTRY.switchKeyOf('learn'), 'learn.enabled');
  assert.equal(MODULE_REGISTRY.panelIdOf('learn'), undefined);
  assert.equal(MODULE_REGISTRY.toolNoteOf('learn', 'builtin.learn_recall'), undefined);
  for (const id of MODULE_REGISTRY.implementationIdsOf('learn')) {
    assert.ok(IMPLEMENTATIONS.has(id), `实现表里有 ${id}`);
  }
});

test('加载期对账：登记的实现没有运行时实现就失败', () => {
  assert.throws(
    () =>
      createModuleRegistry(
        [{ packId: 'p', moduleId: 'm', implementationIds: ['builtin.missing'] }],
        new Map(),
      ),
    /模块 m 登记的实现 builtin\.missing 没有运行时实现/u,
  );
});

test('加载期对账：重复模块 id 失败', () => {
  const implementation = IMPLEMENTATIONS.get('builtin.learn_recall');
  assert.ok(implementation);
  assert.throws(
    () =>
      createModuleRegistry(
        [
          { packId: 'pack-a', moduleId: 'same', implementationIds: [implementation.id] },
          { packId: 'pack-b', moduleId: 'same', implementationIds: [implementation.id] },
        ],
        new Map([[implementation.id, implementation]]),
      ),
    /模块 id 重复：same/u,
  );
});

test('加载期对账：工具附注提供者必须指向本模块登记的实现', () => {
  const implementation = IMPLEMENTATIONS.get('builtin.learn_recall');
  assert.ok(implementation);
  assert.throws(
    () =>
      createModuleRegistry(
        [
          {
            packId: 'p',
            moduleId: 'm',
            implementationIds: [implementation.id],
            toolNotes: new Map([['builtin.learn_query', () => undefined]]),
          },
        ],
        new Map([[implementation.id, implementation]]),
      ),
    /附注提供者 builtin\.learn_query 不指向本模块登记的实现/u,
  );
});

test('加载期对账：模块附注提供者的权限必须与共享附注表一致', () => {
  assert.throws(
    () =>
      createModuleRegistry(
        [
          {
            packId: 'p',
            moduleId: 'm',
            implementationIds: [],
            moduleNote: {
              id: 'builtin.humanizer_calibrate',
              description: '测试用附注提供者',
              permissions: ['wrong.permission'],
              provide: () => undefined,
            },
          },
        ],
        new Map(),
      ),
    /权限与共享附注表不一致/u,
  );
});

test('迁移等价：包清单的工具、开关与面板声明与注册表逐项一致', () => {
  const cases = [
    { dir: MEMORY_PACK_DIR, moduleId: 'memory', switchKey: 'memory.enabled' },
    { dir: DEFAULT_PACK_DIR, moduleId: 'learn', switchKey: 'learn.enabled' },
  ] as const;
  for (const item of cases) {
    const files = readPackDirectory(item.dir);
    const result = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
    assert.equal(
      result.ok,
      true,
      result.ok ? '' : result.issues.map((issue) => issue.message).join('\n'),
    );
    if (!result.ok) continue;
    const module = result.modules.find((entry) => entry.id === item.moduleId);
    assert.ok(module, `${item.moduleId} 在包里`);
    assert.deepEqual(
      module.tools.filter(isToolBinding).map((tool) => tool.implementation),
      [...MODULE_REGISTRY.implementationIdsOf(item.moduleId)],
    );
    assert.equal(module.enabledBy, item.switchKey);
    const specs = panelSpecs(new Map(files.map((file) => [file.path, file.text] as const)), result.playbook.panel);
    assert.ok(Object.hasOwn(specs, item.switchKey), `${item.switchKey} 在面板声明里`);
  }
  // 迁移后附注表仍与实现同源；未迁移模块继续走旧路径。
  assert.equal(TURN_NOTE_PROVIDERS.get('builtin.memory_recall'), MEMORY_TURN_NOTE);
  assert.ok(TURN_NOTE_PROVIDERS.has('builtin.social_recall'));
});
