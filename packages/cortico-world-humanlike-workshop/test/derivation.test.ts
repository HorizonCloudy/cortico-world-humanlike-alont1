/**
 * 继承与派生（#62）：派生记录、credits 追加、上游对比、三方合并冲突与独立成品。
 *
 * 覆盖票面五条（记录父包、credits 追加、对比更新、合并冲突、独立成品），
 * 外加父包不可达、credits 撞限、同文件冲突、展开后独立校验与工坊往返。
 * 全部走假宿主上的真实 World 工具，不执行任何包内代码。
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { parseBundle, validatePack, type PackFile } from 'humanlike-playbook-schema';
import {
  SIGNING_SECRET_NAME,
  TOOL_DERIVE,
  TOOL_DIFF,
  TOOL_EXPAND,
  TOOL_EXPORT,
  TOOL_IMPORT,
  TOOL_UPDATE,
  WORKSHOP_IMPLEMENTATIONS,
  readDraft,
  templateFiles,
  writePackMeta,
} from '../src/index.ts';
import { readDerivationRecord } from '../src/derivation.ts';
import { lookupParent } from '../src/parents.ts';
import { call, harness, isFailed, textOf, type Harness } from './helpers/harness.ts';
import { tempDir, writeDraft } from './helpers/draft.ts';
import { exportsDir } from './helpers/bundle.ts';

/* ── 夹具 ──────────────────────────────────────────────────────── */

interface ParentOptions {
  readonly version?: string;
  readonly author?: string;
  readonly credits?: readonly string[];
  readonly license?: string;
  readonly prompt?: string;
  readonly extra?: readonly PackFile[];
  readonly modules?: readonly string[];
  /** 追加到根清单末尾的顶层字段行。 */
  readonly rootExtra?: readonly string[];
}

/** 一个可校验的父包：最小包 + 可改的版本 / 元信息 / 提示词 / 模块列表 / 额外文件。 */
function parentFiles(options: ParentOptions = {}): PackFile[] {
  const authored = writePackMeta(templateFiles('minimal'), {
    author: options.author ?? 'parent-author',
    credits: [...(options.credits ?? ['ParentCredit'])],
  });
  assert.equal(authored.ok, true);
  const files = authored.ok ? authored.files : [];
  return files
    .map((file) => {
      if (file.path !== 'playbook.yaml') return file;
      let text = file.text;
      if (options.version !== undefined) {
        text = text.replace("version: '0.1.0'", `version: '${options.version}'`);
      }
      if (options.license !== undefined) {
        text = text.replace('modules:', `license: ${options.license}\nmodules:`);
      }
      if (options.modules !== undefined) {
        text = text.replace(
          'modules: [modules/lookup/module.yaml]',
          `modules: [${options.modules.join(', ')}]`,
        );
      }
      if (options.rootExtra !== undefined && options.rootExtra.length > 0) {
        text = `${text}${text.endsWith('\n') ? '' : '\n'}${options.rootExtra.join('\n')}\n`;
      }
      return { ...file, text };
    })
    .map((file) =>
      file.path === 'modules/lookup/prompt.md' && options.prompt !== undefined
        ? { ...file, text: options.prompt }
        : file,
    )
    .concat([...(options.extra ?? [])]);
}

/** 在 root 下写出 `<id>/` 父包目录。 */
function writeParent(root: string, files: readonly PackFile[], id = 'idiom-local'): string {
  return writeDraft(root, id, files);
}

/**
 * 每个父包一个临时根，再用这些根作为显式 allowedRoots 起工坊。
 * 不给父包时等价于普通 harness（allowedRoots 为空，只认数据目录默认包根）。
 */
async function harnessWithParents(
  t: TestContext,
  ...parents: Array<readonly PackFile[] | undefined>
): Promise<{ h: Harness; roots: string[] }> {
  const roots = parents.map((files) => {
    const root = tempDir('workshop-parent-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeParent(root, files ?? parentFiles());
    return root;
  });
  const h = await harness(t, { allowedRoots: roots });
  return { h, roots };
}

/** 读草稿文件（相对草稿根）。 */
function draftFiles(h: Harness, name: string): PackFile[] {
  const read = readDraft(h.draftsRoot, name);
  assert.equal(read.ok, true, read.ok ? '' : read.reason);
  return read.ok ? read.files : [];
}

const fileText = (files: readonly PackFile[], path: string): string | undefined =>
  files.find((file) => file.path === path)?.text;

const rootRecord = (files: readonly PackFile[]) => {
  const read = readDerivationRecord(files);
  assert.equal(read.kind, 'present', read.kind === 'invalid' ? read.problem : '没有派生记录');
  return read.kind === 'present' ? read.record : undefined;
};

/** 派生一次并返回草稿名（默认草稿名 = 派生包 id）。 */
async function derive(h: Harness, args: Record<string, unknown>): Promise<string> {
  const outcome = await call(h.world, TOOL_DERIVE, args);
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const match = /→ (.+)$/m.exec(textOf(outcome));
  assert.ok(match, textOf(outcome));
  const path = (match?.[1] ?? '').trim();
  return path.slice(path.replace(/\\/g, '/').lastIndexOf('/') + 1);
}

/* ── 票面一：记录父包身份与版本 ─────────────────────────────────── */

test('派生：草稿记录父包 id、版本、摘要与元信息快照，并能通过共享校验', async (t) => {
  const { h } = await harnessWithParents(t, parentFiles({ version: '0.2.0', license: 'MIT' }));

  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /派生记录：父包 idiom-local@0\.2\.0/);

  const files = draftFiles(h, 'idiom-local-derived');
  const record = rootRecord(files);
  assert.equal(record?.parent.id, 'idiom-local');
  assert.equal(record?.parent.version, '0.2.0');
  assert.match(record?.parent.digest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(record?.parent.license, 'MIT');
  assert.deepEqual(record?.parent.credits, ['ParentCredit']);

  const validated = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.issues));
  if (validated.ok) {
    assert.equal(validated.playbook.id, 'idiom-local-derived');
    assert.equal(validated.playbook.derived?.parent.id, 'idiom-local');
  }
});

/* ── 票面二：credits 追加不覆盖 ─────────────────────────────────── */

test('credits：固定致谢在前，父包作者与致谢追加去重，原有来源一个不删', async (t) => {
  const { h } = await harnessWithParents(
    t,
    parentFiles({ author: 'parent-author', credits: ['HorizonCloudy', 'ParentCredit', 'ParentCredit'] }),
  );

  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const files = draftFiles(h, 'idiom-local-derived');
  const meta = files.find((file) => file.path === 'playbook.yaml')?.text ?? '';
  assert.match(meta, /author: workshop-tester/);
  // 固定致谢永远开头；重复项只留一次；父包原有的 HorizonCloudy 不重复。
  const creditsLine = /^credits:\n((?:  - .*\n)+)/m.exec(meta)?.[1] ?? '';
  const credits = creditsLine
    .split('\n')
    .map((line) => line.replace(/^  - /, '').trim())
    .filter((line) => line !== '');
  assert.deepEqual(credits, ['HorizonCloudy', 'ALonT1', 'parent-author', 'ParentCredit']);
});

test('credits：撞 32 项上限时明确失败，不截断、不写草稿', async (t) => {
  // 父包自己合法（正好 32 项），派生后固定 2 项 + 父包作者 + 32 项 = 35 项。
  const { h } = await harnessWithParents(
    t,
    parentFiles({ credits: Array.from({ length: 32 }, (_, index) => `credit-${index}`) }),
  );
  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /超过 32 项上限/);
  assert.match(textOf(outcome), /不截断/);
  assert.equal(existsSync(join(h.draftsRoot, 'idiom-local-derived')), false, '失败不落草稿');
});

/* ── 父包查找：不可达与多候选 ───────────────────────────────────── */

test('父包不可达：报来源不可达并给导入办法，不猜', async (t) => {
  const h = await harness(t);
  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'no-such-pack' });
  assert.equal(isFailed(outcome), true);
  const text = textOf(outcome);
  assert.match(text, /父包来源不可达/);
  assert.match(text, /导入办法/);
  assert.match(text, /workshop_import/);
  assert.match(text, /allowedRoots/);
});

test('父包多候选：必须显式选择；版本只接受精确 semver，parentPath 可消歧', async (t) => {
  const { h, roots } = await harnessWithParents(
    t,
    parentFiles({ version: '0.1.0' }),
    parentFiles({ version: '0.2.0' }),
    parentFiles({ version: '0.2.0' }),
  );

  const ambiguous = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(ambiguous), true);
  assert.match(textOf(ambiguous), /必须显式选择/);
  assert.match(textOf(ambiguous), /idiom-local@0\.1\.0/);
  assert.match(textOf(ambiguous), /idiom-local@0\.2\.0/);

  const ranged = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local', parentVersion: '^0.1.0' });
  assert.equal(isFailed(ranged), true);
  assert.match(textOf(ranged), /精确 semver/);

  const byVersion = await call(h.world, TOOL_DERIVE, {
    parent: 'idiom-local',
    parentVersion: '0.1.0',
    name: 'by-version',
  });
  assert.equal(isFailed(byVersion), false, textOf(byVersion));
  assert.equal(rootRecord(draftFiles(h, 'by-version'))?.parent.version, '0.1.0');

  // 同 id 同版本仍有两个来源：parentPath 指定具体候选。
  const stillAmbiguous = await call(h.world, TOOL_DERIVE, {
    parent: 'idiom-local',
    parentVersion: '0.2.0',
    name: 'still-ambiguous',
  });
  assert.equal(isFailed(stillAmbiguous), true);
  assert.match(textOf(stillAmbiguous), /必须显式选择/);

  const byPath = await call(h.world, TOOL_DERIVE, {
    parent: 'idiom-local',
    parentVersion: '0.2.0',
    parentPath: join(roots[1] as string, 'idiom-local'),
    name: 'by-path',
  });
  assert.equal(isFailed(byPath), false, textOf(byPath));
});

test('父包来源：数据目录默认包根（壳的 packsRoot 留空位置）也能找到', async (t) => {
  const h = await harness(t);
  writeParent(join(h.dataDir, 'humanlike-remake', 'packs'), parentFiles());
  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /数据目录默认包根/);
});

test('派生包必须用独立包 id：与父包同 id 直接拒绝', async (t) => {
  const { h } = await harnessWithParents(t, undefined);
  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local', id: 'idiom-local' });
  assert.equal(isFailed(outcome), true);
  assert.match(textOf(outcome), /独立包 id/);
});

/* ── 票面三 / 四：对比更新与合并冲突 ─────────────────────────────── */

/** 派生（父包 0.1.0）→ 改子包；另一个根放同 id 的 0.2.0。 */
async function conflictSetup(t: TestContext): Promise<Harness> {
  const { h } = await harnessWithParents(
    t,
    parentFiles({ version: '0.1.0', prompt: 'base prompt\n' }),
    parentFiles({ version: '0.2.0', prompt: 'upstream prompt\n' }),
  );
  await derive(h, { parent: 'idiom-local', parentVersion: '0.1.0' });

  // 派生包改了这个文件。
  const child = draftFiles(h, 'idiom-local-derived').map((file) =>
    file.path === 'modules/lookup/prompt.md' ? { ...file, text: 'child prompt\n' } : file,
  );
  writeDraft(h.draftsRoot, 'idiom-local-derived', child);
  return h;
}

test('对比更新：diff 标出同文件冲突，基线可达时做三方判定', async (t) => {
  const h = await conflictSetup(t);
  const outcome = await call(h.world, TOOL_DIFF, {
    draft: 'idiom-local-derived',
    parentVersion: '0.2.0',
  });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const text = textOf(outcome);
  assert.match(text, /基线：0\.1\.0 可达/);
  assert.match(text, /冲突（1）/);
  assert.match(text, /modules\/lookup\/prompt\.md/);
});

test('合并冲突：update 显式报告冲突，apply=true 也绝不覆盖', async (t) => {
  const h = await conflictSetup(t);
  const report = await call(h.world, TOOL_UPDATE, {
    draft: 'idiom-local-derived',
    parentVersion: '0.2.0',
  });
  assert.equal(isFailed(report), true);
  assert.match(textOf(report), /同文件冲突/);
  assert.match(textOf(report), /modules\/lookup\/prompt\.md/);

  const applied = await call(h.world, TOOL_UPDATE, {
    draft: 'idiom-local-derived',
    parentVersion: '0.2.0',
    apply: true,
  });
  assert.equal(isFailed(applied), true);
  assert.equal(
    fileText(draftFiles(h, 'idiom-local-derived'), 'modules/lookup/prompt.md'),
    'child prompt\n',
    '冲突时派生包一个字节都不能被覆盖',
  );
});

test('合并更新：非冲突改动取上游，apply=true 写回草稿', async (t) => {
  const h = await conflictSetup(t);
  // 把子包改回基线：上游改动可以安全取用。
  const reverted = draftFiles(h, 'idiom-local-derived').map((file) =>
    file.path === 'modules/lookup/prompt.md' ? { ...file, text: 'base prompt\n' } : file,
  );
  writeDraft(h.draftsRoot, 'idiom-local-derived', reverted);

  const applied = await call(h.world, TOOL_UPDATE, {
    draft: 'idiom-local-derived',
    parentVersion: '0.2.0',
    apply: true,
  });
  assert.equal(isFailed(applied), false, textOf(applied));
  const files = draftFiles(h, 'idiom-local-derived');
  assert.equal(fileText(files, 'modules/lookup/prompt.md'), 'upstream prompt\n');
  assert.equal(rootRecord(files)?.parent.version, '0.2.0', '派生记录跟到新版本');
});

test('合并更新：上游改了根清单时采用父包根清单，但保留派生身份与 credits', async (t) => {
  const { h } = await harnessWithParents(
    t,
    parentFiles({ version: '0.1.0' }),
    parentFiles({
      version: '0.2.0',
      modules: ['modules/lookup/module.yaml', 'modules/added/module.yaml'],
      extra: [
        {
          path: 'modules/added/module.yaml',
          text: [
            'id: added',
            'when: [always]',
            'unless: []',
            'inject: [turn_event]',
            'prompt: modules/added/prompt.md',
            'tools: []',
            '',
          ].join('\n'),
        },
        { path: 'modules/added/prompt.md', text: '新增模块。\n' },
      ],
    }),
  );
  await derive(h, { parent: 'idiom-local', parentVersion: '0.1.0' });

  const applied = await call(h.world, TOOL_UPDATE, {
    draft: 'idiom-local-derived',
    parentVersion: '0.2.0',
    apply: true,
  });
  assert.equal(isFailed(applied), false, textOf(applied));
  const files = draftFiles(h, 'idiom-local-derived');
  const validated = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.issues));
  if (!validated.ok) return;
  assert.equal(validated.playbook.id, 'idiom-local-derived', '身份仍是派生包自己的');
  assert.deepEqual(validated.playbook.modules, [
    'modules/lookup/module.yaml',
    'modules/added/module.yaml',
  ]);
  assert.match(
    files.find((file) => file.path === 'playbook.yaml')?.text ?? '',
    /credits:\n  - HorizonCloudy\n  - ALonT1/,
  );
});

/* ── 票面五：成品包独立可安装 ───────────────────────────────────── */

test('展开：成品独立（父包目录删掉也能展开），换独立 id、删派生记录并通过校验', async (t) => {
  const { h, roots } = await harnessWithParents(t, parentFiles({ prompt: '只属于父包的内容\n' }));
  await derive(h, { parent: 'idiom-local' });

  // 父包来源不可达也不影响展开：成品只依赖派生草稿自己的文件。
  rmSync(roots[0] as string, { recursive: true, force: true });

  const outcome = await call(h.world, TOOL_EXPAND, { draft: 'idiom-local-derived' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /未签名/);
  assert.ok(textOf(outcome).includes('展开不读取签名密钥'));
  assert.ok(!textOf(outcome).includes('没有可用的签名密钥来源'));

  const out = join(exportsDir(h.dataDir), 'idiom-local-derived-0.1.0.humanlike.json');
  assert.equal(existsSync(out), true);
  const parsed = parseBundle(readFileSync(out, 'utf8'));
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason);
  if (!parsed.ok) return;
  assert.equal(parsed.bundle.pack.id, 'idiom-local-derived');
  assert.notEqual(parsed.bundle.pack.id, 'idiom-local');
  const validated = validatePack(
    { files: parsed.bundle.files },
    { implementations: WORKSHOP_IMPLEMENTATIONS },
  );
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.issues));
  if (!validated.ok) return;
  assert.equal(validated.playbook.derived, undefined, '成品不再带派生记录');
  assert.equal(fileText(parsed.bundle.files, 'modules/lookup/prompt.md'), '只属于父包的内容\n');
});

for (const [key, path, text] of [
  ['code', 'run.js', 'export const x = 1\n'],
  ['scripts', 'run.sh', 'echo sample\n'],
  ['ui', 'card.html', '<p>sample</p>\n'],
] as const) {
  test('展开：即使开发者模式已配密钥也拒绝 ' + key + '，不读密钥、不写成品', async (t) => {
    const root = tempDir('workshop-parent-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeParent(root, parentFiles({ rootExtra: [key + ': [' + path + ']'], extra: [{ path, text }] }));
    const keyPair = generateKeyPairSync('ed25519');
    const pem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    let reads = 0;
    const h = await harness(t, {
      allowedRoots: [root],
      secrets: {
        secret: (name) => {
          if (name !== SIGNING_SECRET_NAME) return '';
          reads += 1;
          return pem;
        },
        storeSecret: () => assert.fail('不应写密钥'),
      },
    });
    const draft = await derive(h, { parent: 'idiom-local' });
    const before = draftFiles(h, draft);
    const outcome = await call(h.world, TOOL_EXPAND, { draft });
    assert.equal(isFailed(outcome), true);
    assert.equal(reads, 0);
    assert.equal(existsSync(join(exportsDir(h.dataDir), 'idiom-local-derived-0.1.0.humanlike.json')), false);
    assert.deepEqual(draftFiles(h, draft), before);

    // 同一草稿仍可手动签名。签名覆盖原草稿，不会代替展开删除派生记录。
    const ui = h.world.webUi();
    assert.ok(ui.invoke);
    const signed = await ui.invoke('developer', 'sign', [{ name: draft }]) as {
      ok: boolean; text: string; reason?: string;
    };
    assert.equal(signed.ok, true, signed.reason);
    assert.ok(reads > 0);
    const parsed = parseBundle(signed.text);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.ok(parsed.bundle.manifest.signature);
    assert.ok(rootRecord(parsed.bundle.files));
    assert.equal(fileText(parsed.bundle.files, path), text);
    const message = textOf(outcome);
    assert.ok(message.includes(path));
    assert.ok(message.includes('ADR 0006'));
    assert.ok(message.includes('签名并打包'));
    assert.ok(message.includes('保留派生记录'));
    assert.ok(!message.includes('没有可用的签名密钥来源'));
  });
}

/* ── 工坊往返 ─────────────────────────────────────────────────── */

test('工坊往返：派生草稿 → 导出 bundle → 导入草稿，记录原样保留且仍可对比、展开', async (t) => {
  const { h } = await harnessWithParents(t, parentFiles({ version: '0.3.0', license: 'MIT' }));
  await derive(h, { parent: 'idiom-local' });
  const before = draftFiles(h, 'idiom-local-derived');

  const exported = await call(h.world, TOOL_EXPORT, {
    draft: 'idiom-local-derived',
    out: 'derived.bundle.json',
  });
  assert.equal(isFailed(exported), false, textOf(exported));
  const imported = await call(h.world, TOOL_IMPORT, {
    bundle: 'derived.bundle.json',
    name: 'derived-handoff',
  });
  assert.equal(isFailed(imported), false, textOf(imported));

  const after = draftFiles(h, 'derived-handoff');
  assert.deepEqual(after, before, '往返后逐字节一致（派生记录在 playbook.yaml 里）');

  const diffed = await call(h.world, TOOL_DIFF, { draft: 'derived-handoff' });
  assert.equal(isFailed(diffed), false, textOf(diffed));
  assert.match(textOf(diffed), /基线：0\.3\.0 可达/);

  const expanded = await call(h.world, TOOL_EXPAND, { draft: 'derived-handoff' });
  assert.equal(isFailed(expanded), false, textOf(expanded));
});

/* ── 许可：只记录事实并警告 ─────────────────────────────────────── */

test('许可：限制性许可只记录事实并警告，不写「已获授权」', async (t) => {
  const { h } = await harnessWithParents(t, parentFiles({ license: 'CC-BY-NC-ND-4.0' }));
  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  const text = textOf(outcome);
  assert.match(text, /CC-BY-NC-ND-4\.0/);
  assert.match(text, /不代表已获授权/);
  assert.match(text, /可能限制商业使用或禁止演绎/);
  assert.equal(
    text.split('\n').filter((line) => line.includes('已获授权') && !line.includes('不代表已获授权')).length,
    0,
    '只记录事实：任何一行都不能声称已获授权',
  );
});

test('许可：父包未声明时明确说「未声明」，不编造一个许可', async (t) => {
  const { h } = await harnessWithParents(t, undefined);
  const outcome = await call(h.world, TOOL_DERIVE, { parent: 'idiom-local' });
  assert.equal(isFailed(outcome), false, textOf(outcome));
  assert.match(textOf(outcome), /父包未声明许可/);
});


test('parentDraft 只接草稿根下的相对路径：绝对路径与 UNC 一律拒绝（审查 H31）', async (t) => {
  const h = await harness(t);
  const outside = tempDir('workshop-outside-parent-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const abs = writeParent(outside, parentFiles());
  for (const parentDraft of [abs, '\\\\host\\share\\pack']) {
    const out = await call(h.world, TOOL_DERIVE, {
      parent: 'idiom-local',
      parentDraft,
      name: 'escape-attempt',
    });
    assert.equal(isFailed(out), true, `绝对/UNC parentDraft 必须被拒：${parentDraft}`);
    assert.match(textOf(out), /相对路径/);
  }
  assert.equal(existsSync(join(h.draftsRoot, 'escape-attempt')), false, '不该派生出任何草稿');
})


/* ── 父包查找的路径守卫与同版本重发布（审查 M47 / M48 / M51） ──── */

test('父包 id 必须是合法包 id：../ 与绝对路径直接拒（审查 M48）', () => {
  const dataDir = tempDir('workshop-parent-id-');
  for (const parentId of ['../evil', '..\\evil', 'C:/Windows', 'a/b']) {
    const found = lookupParent({ dataDir, allowedRoots: [], parentId });
    assert.equal(found.ok, false, parentId);
    if (!found.ok) assert.match(found.reason, /id 不合法/, parentId);
  }
  rmSync(dataDir, { recursive: true, force: true });
});

test('白名单根下的 junction 子目录不算父包候选（审查 M47）', (t) => {
  const root = tempDir('workshop-parent-root-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = tempDir('workshop-parent-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeParent(outside, parentFiles());
  const link = join(root, 'idiom-local');
  try {
    symlinkSync(join(outside, 'idiom-local'), link, 'junction');
  } catch {
    t.skip('本机不允许建 junction');
    return;
  }
  const dataDir = tempDir('workshop-parent-data-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const found = lookupParent({ dataDir, allowedRoots: [root], parentId: 'idiom-local' });
  assert.equal(found.ok, false, 'junction 指到白名单外的包不能当候选');
});

test('同版本重发布：基线 digest 对不上时 update 明说（审查 M51）', async (t) => {
  const { h, roots } = await harnessWithParents(
    t,
    parentFiles({ version: '0.1.0', prompt: 'base prompt\n' }),
  );
  await derive(h, { parent: 'idiom-local', parentVersion: '0.1.0' });
  // 父包同版本重发布：内容变了，版本号没变。
  writeParent(roots[0]!, parentFiles({ version: '0.1.0', prompt: 'republished prompt\n' }));
  const outcome = await call(h.world, TOOL_UPDATE, {
    draft: 'idiom-local-derived',
    parentVersion: '0.1.0',
  });
  assert.equal(isFailed(outcome), true, textOf(outcome));
  assert.match(textOf(outcome), /基线内容对不上/);
});
