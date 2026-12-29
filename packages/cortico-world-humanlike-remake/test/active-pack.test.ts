import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HumanlikeRemakeWorld } from '../src/world.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { WORLD_ID } from '../src/identity.ts';
import { tempDir, writePack } from './helpers/pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';

type BootMode =
  | 'ok'
  | 'fail'
  | 'fail-once'
  | 'race'
  | 'after'
  | 'after-race'
  | 'revert-all'
  | 'revert-pack'
  | 'drop-baseline';

async function fixture(t: TestContext, primary = 'old-a', enabled = true, initialPack = 'new-b') {
  const botDir = tempDir('single-pack-');
  t.after(() => rmSync(botDir, { recursive: true, force: true }));
  const dataDir = join(botDir, 'data');
  const dir = join(dataDir, 'humanlike-remake');
  mkdirSync(dir, { recursive: true });
  for (const id of ['old-a', 'new-b']) writePack(join(dir, 'packs'), { id, version: '1.0.0' });
  const file = join(botDir, 'config.json');
  const legacy = join(dir, 'composition.json');
  const baseline = join(dir, 'baseline.json');
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir }));
  const old = JSON.stringify(integrity.sign({ formatVersion: 1, primary,
    extensions: [{ id: 'new-b', enabled }], overrides: [] }));

  const read = () => JSON.parse(readFileSync(file, 'utf8')).worlds[WORLD_ID];
  const save = (cfg: object) => writeFileSync(file, JSON.stringify({ worlds: { humanlike: { enabled: false }, [WORLD_ID]: cfg } }));
  save({ enabled: true, activePack: initialPack, packsRoot: '' });
  async function boot(mode: BootMode = 'ok') {
    const cfg = read();
    let failedOnce = false;
    const world = new HumanlikeRemakeWorld({ botDir, dataDir, packageDir: botDir, timezone: 'UTC', cfg,
      persist: (patch: object) => {
        const before = read();
        Object.assign(cfg, patch);
        if (mode === 'fail' || (mode === 'fail-once' && !failedOnce)) {
          failedOnce = true;
          throw new Error('磁盘不可写');
        }
        const next = { ...before, ...patch };
        if (mode === 'race' || mode === 'after-race') (next as Record<string, unknown>).unrelated = true;
        if (mode === 'revert-all') save(before);
        else if (mode === 'revert-pack') save({ ...next, activePack: before.activePack });
        else save(next);
        if (mode === 'drop-baseline') rmSync(baseline, { force: true });
        if (mode === 'after' || mode === 'after-race') throw new Error('清理备份失败');
      },
    });
    await world.start(makeFakeHost());
    t.after(async () => { await world.stop(); });
    const call = (method: string, arg?: object) => world.webUi().invoke!('packs', method, arg ? [arg] : []);
    const mounted = async () => {
      const list = await call('list') as { packs: {id:string; mount: { status:string } | null}[] };
      return list.packs.filter(p => p.mount?.status === 'mounted').map(p => p.id);
    };
    return { world, call, mounted, cfg };
  }
  // 模拟已有可信基线的旧版。缺失基线时不应自动信任旧数据。
  const initial = await boot();
  await initial.world.stop();
  writeFileSync(legacy, old);
  return { boot, read, save, legacy, old, dataDir, botDir, baseline };
}

test('旧档只读迁移一次，切包、重启、卸载、重启都以当前选择为准', async t => {
  const f = await fixture(t);
  const a = await f.boot();
  assert.equal(f.read().activePack, 'old-a');
  assert.equal(f.read().compositionMigrated, true);
  assert.deepEqual(await a.mounted(), ['old-a']);
  await a.call('selectPack', { packId: 'new-b' });
  await a.world.stop();
  const b = await f.boot();
  assert.deepEqual(await b.mounted(), ['new-b']);
  const plan = await b.call('uninstallPlan', { packId: 'new-b' }) as {preview:{token:string}};
  const result = await b.call('uninstallApply', {token: plan.preview.token}) as {ok:boolean};
  assert.equal(result.ok, true);
  await b.world.stop();
  const empty = await f.boot();
  assert.equal(f.read().activePack, '');
  assert.deepEqual(await empty.mounted(), []);
  assert.equal(readFileSync(f.legacy, 'utf8'), f.old);
});

test('只有启用扩展时拒绝迁移，手选后可恢复', async t => {
  const f = await fixture(t, '');
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), []);
  assert.equal(f.read().compositionMigrated, undefined);
  assert.match(JSON.stringify(await h.call('list')), /选择.*包/);
  await h.call('selectPack', { packId: 'old-a' });
  assert.deepEqual(await h.mounted(), ['old-a']);
  assert.equal(f.read().compositionMigrated, true);
});

test('切包不能确认同期的其他配置更改', async t => {
  const f = await fixture(t);
  const h = await f.boot();
  f.save({...f.read(), packsRoot: 'external-edit'});
  await assert.rejects(h.call('selectPack', {packId:'new-b'}), /配置/);
  assert.equal(f.read().activePack, 'old-a');
  assert.equal(f.read().packsRoot, 'external-edit');
});

test('迁移写入失败不认领标记，恢复写入后重试', async t => {
  const f = await fixture(t);
  const failed = await f.boot('fail');
  assert.deepEqual(await failed.mounted(), []);
  assert.equal(f.read().compositionMigrated, undefined);
  assert.equal(f.read().activePack, 'new-b');
  await failed.world.stop();
  assert.deepEqual(await (await f.boot()).mounted(), ['old-a']);
});

test('宿主写入期间并发改动配置时保持异常，不把额外改动签进基线', async t => {
  const f = await fixture(t);
  const h = await f.boot('race');
  assert.equal(f.read().unrelated, true);
  assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  await h.world.stop();
  assert.match(JSON.stringify(await (await f.boot()).call('list')), /基线异常/);
});

test('旧档没有主包且扩展全部停用时迁移为空，后续忽略坏档', async t => {
  const f = await fixture(t, '', false);
  const h = await f.boot();
  assert.equal(f.read().compositionMigrated, true);
  assert.equal(f.read().activePack, '');
  await h.world.stop();
  writeFileSync(f.legacy, 'broken');
  const empty = await f.boot();
  assert.deepEqual(await empty.mounted(), []);
  assert.doesNotMatch(JSON.stringify(await empty.call('list')), /不可读/);
});

test('旧档签名失效时保留文件，提示手选且不写标记', async t => {
  const f = await fixture(t);
  const corrupted = f.old.replace('old-a', 'third-pack');
  writeFileSync(f.legacy, corrupted);
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), []);
  assert.match(JSON.stringify(await h.call('list')), /签名/);
  assert.equal(f.read().compositionMigrated, undefined);
  assert.equal(readFileSync(f.legacy,'utf8'), corrupted);
});

test('旧档存在却缺失安全基线时不自动迁移或删除旧档', async t => {
  const f = await fixture(t);
  rmSync(f.baseline);
  const h = await f.boot();
  assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  assert.equal(f.read().compositionMigrated, undefined);
  assert.equal(readFileSync(f.legacy, 'utf8'), f.old);
});

test('卸载预览之后切包，旧令牌不能删包或清空新选择', async t => {
  const f = await fixture(t);
  const h = await f.boot();
  const plan = await h.call('uninstallPlan', {packId:'old-a'}) as {preview:{token:string}};
  await h.call('selectPack', {packId:'new-b'});
  const applied = await h.call('uninstallApply', {token:plan.preview.token}) as {ok:boolean};
  assert.equal(applied.ok, false);
  assert.deepEqual(await h.mounted(), ['new-b']);
  await h.call('selectPack', {packId:'old-a'});
  assert.deepEqual(await h.mounted(), ['old-a']);
});

for (const mode of ['relative', 'absolute'] as const) {
  test(`自定义旧档缺基线先只读，人工核对后重试并沿用选择（${mode}）`, async t => {
    const f = await fixture(t);
    const name = mode === 'relative' ? 'prior.json' : 'second.json';
    const path = join(f.dataDir, name);
    const compositionFile = mode === 'relative' ? name : path;
    f.save({ ...f.read(), compositionFile });
    rmSync(f.legacy);
    rmSync(f.baseline);
    writeFileSync(path, f.old);
    const before = f.read();
    const h = await f.boot();
    const list = await h.call('list') as { blockedReason: string | null };
    assert.match(list.blockedReason ?? '', /基线异常/);
    assert.equal(existsSync(f.baseline), false);
    assert.deepEqual(f.read(), before);
    assert.equal(f.read().compositionMigrated, undefined);
    assert.deepEqual(await h.mounted(), []);
    assert.equal(readFileSync(path, 'utf8'), f.old);

    const invoke = h.world.webUi().invoke!;
    const accepted = await invoke('authorization', 'acceptBaseline', []);
    assert.deepEqual(await h.mounted(), ['old-a']);
    assert.equal(f.read().compositionMigrated, true);
    assert.equal(f.read().activePack, 'old-a');
    assert.doesNotMatch(JSON.stringify(await h.call('list')), /基线异常/);
    const fresh = await invoke('authorization', 'baseline', []) as { snapshot: unknown };
    assert.deepEqual(accepted, fresh.snapshot);
    await h.call('selectPack', { packId: 'new-b' });
    await h.world.stop();
    assert.deepEqual(await (await f.boot()).mounted(), ['new-b']);
    assert.equal(readFileSync(path, 'utf8'), f.old);
  });
}

test('仅配置了不存在的旧档路径时仍可首次建立基线', async t => {
  const f = await fixture(t);
  rmSync(f.legacy);
  rmSync(f.baseline);
  f.save({ ...f.read(), compositionFile: 'unused/missing.json' });
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), ['new-b']);
  assert.equal(existsSync(f.baseline), true);
  assert.equal(f.read().compositionMigrated, undefined);
});

test('重建基线后复读旧档，核对期间签名已失效时继续提示手选', async t => {
  const f = await fixture(t);
  rmSync(f.baseline);
  const h = await f.boot();
  const invalid = f.old.replace('old-a', 'changed');
  writeFileSync(f.legacy, invalid);
  await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
  const list = await h.call('list') as { hint: string; blockedReason: string | null };
  assert.equal(list.blockedReason, null);
  assert.match(list.hint, /签名/);
  assert.deepEqual(await h.mounted(), []);
  assert.equal(f.read().compositionMigrated, undefined);
  assert.equal(readFileSync(f.legacy, 'utf8'), invalid);
});

test('已迁移后丢失基线，即使旧档已移走，也不能自动重建信任', async t => {
  const f = await fixture(t);
  const h = await f.boot();
  assert.equal(f.read().compositionMigrated, true);
  await h.world.stop();
  rmSync(f.baseline);
  rmSync(f.legacy);
  const restarted = await f.boot();
  assert.match(JSON.stringify(await restarted.call('list')), /基线异常/);
  assert.equal(existsSync(f.baseline), false);
});

test('旧档待手选时卸载被遮蔽的已存包，只清选择，保留迁移提示', async t => {
  const f = await fixture(t, '');
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), []);
  const plan = await h.call('uninstallPlan', { packId: 'new-b' }) as {
    preview: { token: string; clearsSelection: boolean };
  };
  assert.equal(plan.preview.clearsSelection, true);
  const result = await h.call('uninstallApply', { token: plan.preview.token }) as { ok: boolean };
  assert.equal(result.ok, true);
  assert.equal(f.read().activePack, '');
  assert.equal(f.read().compositionMigrated, undefined);
  assert.match(JSON.stringify(await h.call('list')), /没有主包/);
  assert.equal(readFileSync(f.legacy, 'utf8'), f.old);
  await h.world.stop();
  rmSync(f.legacy);
  assert.deepEqual(await (await f.boot()).mounted(), []);
});

for (const action of ['切包', '卸载']) {
  test(action + '已落盘但基线核对失败时立即刷新挂载，仍阻止写入', async t => {
    const f = await fixture(t);
    rmSync(f.legacy);
    const h = await f.boot('race');
    assert.deepEqual(await h.mounted(), ['new-b']);
    if (action === '切包') {
      await assert.rejects(h.call('selectPack', { packId: 'old-a' }), /配置|基线/);
    } else {
      const plan = await h.call('uninstallPlan', { packId: 'new-b' }) as { preview: { token: string } };
      const result = await h.call('uninstallApply', { token: plan.preview.token }) as { ok: boolean; partial?: boolean };
      assert.equal(result.ok, false);
      assert.equal(result.partial, true);
      assert.ok(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'new-b')));
    }
    assert.equal(f.read().activePack, action === '切包' ? 'old-a' : '');
    assert.match(JSON.stringify(await h.call('list')), /基线异常/);
    assert.deepEqual(await h.mounted(), action === '切包' ? ['old-a'] : []);
  });
}

for (const mode of ['fail', 'after'] as const) {
  test('卸载按实际落盘结果报告是否已清除选择 ' + mode, async t => {
    const f = await fixture(t);
    rmSync(f.legacy);
    const h = await f.boot(mode);
    const plan = await h.call('uninstallPlan', { packId: 'new-b' }) as { preview: { token: string } };
    const result = await h.call('uninstallApply', { token: plan.preview.token }) as {
      ok: boolean; partial?: boolean; reason: string;
    };
    const saved = mode === 'after';
    assert.equal(result.ok, false);
    assert.equal(result.partial === true, saved);
    assert.match(result.reason, saved ? /清理备份失败/ : /磁盘不可写/);
    assert.ok(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'new-b')));
    assert.equal(f.read().activePack, saved ? '' : 'new-b');
    assert.deepEqual(await h.mounted(), saved ? [] : ['new-b']);
    if (saved) assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  });
}

/* ── 外部审查 #135：卸载预览绑定、基线复核、旧档重叠、并发切包 ─── */

test('卸载预览绑定磁盘选择：改内存、只改磁盘、两边一起改都使旧预览失效且保留目录（135-01）', async t => {
  for (const mode of ['memory', 'disk', 'both'] as const) {
    const f = await fixture(t);
    const h = await f.boot();
    assert.deepEqual(await h.mounted(), ['old-a']);
    await h.call('selectPack', { packId: 'new-b' });
    assert.deepEqual(await h.mounted(), ['new-b']);
    const plan = await h.call('uninstallPlan', { packId: 'old-a' }) as {
      ok: boolean; preview?: { token: string; clearsSelection: boolean };
    };
    assert.equal(plan.ok, true);
    assert.equal(plan.preview?.clearsSelection, false);
    if (mode === 'memory') {
      h.cfg.activePack = 'old-a';
    } else if (mode === 'disk') {
      f.save({ ...f.read(), activePack: 'old-a' });
    } else {
      await h.call('selectPack', { packId: 'old-a' });
    }
    const applied = await h.call('uninstallApply', { token: plan.preview!.token }) as {
      ok: boolean; reason?: string;
    };
    assert.equal(applied.ok, false, `${mode}: ${applied.reason ?? ''}`);
    assert.ok(
      existsSync(join(f.dataDir, WORLD_ID, 'packs', 'old-a')),
      `${mode}: 旧预览失效时包目录必须保留`,
    );
  }
});

function damageBaseline(path: string, kind: 'missing' | 'unreadable' | 'invalid-shape' | 'bad-signature'): void {
  if (kind === 'missing') {
    rmSync(path, { force: true });
    return;
  }
  if (kind === 'unreadable') {
    rmSync(path, { force: true });
    mkdirSync(path, { recursive: true });
    return;
  }
  const json = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  if (kind === 'invalid-shape') {
    writeFileSync(path, JSON.stringify({ version: 1 }));
    return;
  }
  json['items'] = { ...(json['items'] as Record<string, unknown>), config: 'tampered' };
  writeFileSync(path, JSON.stringify(json));
}

for (const kind of ['missing', 'unreadable', 'invalid-shape', 'bad-signature'] as const) {
  test(`启动基线${kind}时卸载被拒并保留包目录（135-02）`, async t => {
    const f = await fixture(t);
    const h = await f.boot();
    assert.deepEqual(await h.mounted(), ['old-a']);
    const plan = await h.call('uninstallPlan', { packId: 'old-a' }) as {
      ok: boolean; preview: { token: string };
    };
    assert.equal(plan.ok, true);
    damageBaseline(f.baseline, kind);
    const result = await h.call('uninstallApply', { token: plan.preview.token }) as {
      ok: boolean; partial?: boolean; reason?: string;
    };
    assert.equal(result.ok, false, result.reason ?? '');
    assert.match(result.reason ?? '', /基线/);
    assert.ok(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'old-a')));
    assert.equal(f.read().activePack, 'old-a');
    assert.deepEqual(await h.mounted(), ['old-a']);
    assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  });
}

test('取消选择已落盘但基线随后消失：报告部分完成并保留包目录（135-02）', async t => {
  const f = await fixture(t);
  const first = await f.boot();
  await first.world.stop();
  const h = await f.boot('drop-baseline');
  assert.deepEqual(await h.mounted(), ['old-a']);
  const plan = await h.call('uninstallPlan', { packId: 'old-a' }) as {
    ok: boolean; preview: { token: string };
  };
  assert.equal(plan.ok, true);
  const result = await h.call('uninstallApply', { token: plan.preview.token }) as {
    ok: boolean; partial?: boolean; reason?: string;
  };
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.match(result.reason ?? '', /已清空选择/);
  assert.match(result.reason ?? '', /基线/);
  assert.ok(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'old-a')), '部分落盘也必须保留包目录');
  assert.equal(f.read().activePack, '');
  assert.deepEqual(await h.mounted(), []);
});

for (const mode of ['relative', 'absolute'] as const) {
  test(`旧组合档在待卸载包目录内时拒绝卸载并保留旧档（135-03 ${mode}）`, async t => {
    const f = await fixture(t);
    const legacyPath = join(f.dataDir, WORLD_ID, 'packs', 'new-b', 'prior.json');
    writeFileSync(legacyPath, f.old);
    rmSync(f.legacy);
    const configured = mode === 'relative' ? `${WORLD_ID}/packs/new-b/prior.json` : legacyPath;
    f.save({ ...f.read(), compositionFile: configured });
    rmSync(f.baseline);
    const h = await f.boot();
    await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
    assert.deepEqual(await h.mounted(), ['old-a']);
    const blocked = await h.call('uninstallPlan', { packId: 'new-b' }) as {
      ok: boolean; code?: string; reason?: string;
    };
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'legacy-in-pack');
    assert.match(blocked.reason ?? '', /旧组合档/);
    assert.ok(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'new-b')));
    assert.equal(readFileSync(legacyPath, 'utf8'), f.old);
    // 卸载不含旧档的当前包不受影响；旧档仍在原处。
    const plan = await h.call('uninstallPlan', { packId: 'old-a' }) as {
      ok: boolean; preview?: { token: string };
    };
    assert.equal(plan.ok, true);
    const applied = await h.call('uninstallApply', { token: plan.preview!.token }) as { ok: boolean };
    assert.equal(applied.ok, true);
    assert.equal(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'old-a')), false);
    assert.equal(readFileSync(legacyPath, 'utf8'), f.old);
  });
}

test('默认旧档路径不挡无关包卸载，旧档原样保留（135-03 default）', async t => {
  const f = await fixture(t);
  const h = await f.boot();
  assert.equal(f.read().activePack, 'old-a');
  const plan = await h.call('uninstallPlan', { packId: 'new-b' }) as {
    ok: boolean; preview?: { token: string };
  };
  assert.equal(plan.ok, true);
  const applied = await h.call('uninstallApply', { token: plan.preview!.token }) as { ok: boolean };
  assert.equal(applied.ok, true);
  assert.equal(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'new-b')), false);
  assert.equal(readFileSync(f.legacy, 'utf8'), f.old);
});

test('卸载预览后旧档才落进包目录：确认被拒并保留包目录（135-03 confirm）', async t => {
  const f = await fixture(t);
  const relative = `${WORLD_ID}/packs/new-b/prior.json`;
  const legacyPath = join(f.dataDir, WORLD_ID, 'packs', 'new-b', 'prior.json');
  rmSync(f.legacy);
  f.save({ ...f.read(), activePack: 'new-b', compositionFile: relative });
  rmSync(f.baseline);
  const h = await f.boot();
  const initial = await h.call('list') as { blockedReason: string | null };
  if (initial.blockedReason !== null) {
    await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
  }
  assert.deepEqual(await h.mounted(), ['new-b']);
  const plan = await h.call('uninstallPlan', { packId: 'new-b' }) as {
    ok: boolean; preview?: { token: string };
  };
  assert.equal(plan.ok, true);
  writeFileSync(legacyPath, f.old);
  const applied = await h.call('uninstallApply', { token: plan.preview!.token }) as {
    ok: boolean; reason?: string;
  };
  assert.equal(applied.ok, false);
  assert.match(applied.reason ?? '', /旧组合档|旧档/);
  assert.ok(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'new-b')));
  assert.equal(f.read().activePack, 'new-b');
});

test('切包写前失败：磁盘、内存与挂载都留在原包（135-06）', async t => {
  const f = await fixture(t);
  const first = await f.boot();
  await first.world.stop();
  const h = await f.boot('fail');
  assert.deepEqual(await h.mounted(), ['old-a']);
  await assert.rejects(h.call('selectPack', { packId: 'new-b' }), /磁盘不可写/);
  assert.equal(f.read().activePack, 'old-a');
  assert.equal(h.cfg.activePack, 'old-a');
  assert.deepEqual(await h.mounted(), ['old-a']);
  assert.doesNotMatch(JSON.stringify(await h.call('list')), /基线异常/);
});

for (const mode of ['after', 'after-race'] as const) {
  test(`切包写后失败（${mode}）：按磁盘同步挂载，人工确认后内外一致（135-06）`, async t => {
    const f = await fixture(t);
    const first = await f.boot();
    await first.world.stop();
    const h = await f.boot(mode);
    assert.deepEqual(await h.mounted(), ['old-a']);
    await assert.rejects(h.call('selectPack', { packId: 'new-b' }), /清理备份失败/);
    assert.equal(f.read().activePack, 'new-b');
    assert.equal(h.cfg.activePack, 'new-b');
    assert.deepEqual(await h.mounted(), ['new-b']);
    assert.match(JSON.stringify(await h.call('list')), /基线异常/);
    await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
    assert.equal(f.read().activePack, 'new-b');
    assert.equal(h.cfg.activePack, 'new-b');
    assert.deepEqual(await h.mounted(), ['new-b']);
    if (mode === 'after-race') assert.equal((f.read() as Record<string, unknown>).unrelated, true);
    const list = await h.call('list') as { blockedReason: string | null; activePack: string };
    assert.equal(list.blockedReason, null);
    assert.equal(list.activePack, 'new-b');
  });
}

test('配置读不回来时拒绝重建基线并保持异常，挂载不动（135-06）', async t => {
  const f = await fixture(t);
  const h = await f.boot();
  f.save({ ...f.read(), packsRoot: 'external-edit' });
  await assert.rejects(h.call('selectPack', { packId: 'new-b' }), /配置|基线/);
  assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  const configPath = join(f.botDir, 'config.json');
  const broken = JSON.parse(readFileSync(configPath, 'utf8')) as {
    worlds: Record<string, unknown>;
  };
  broken.worlds[WORLD_ID] = 'not-an-object';
  writeFileSync(configPath, JSON.stringify(broken));
  await assert.rejects(
    h.world.webUi().invoke!('authorization', 'acceptBaseline', []),
    /读不回来/,
  );
  assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  assert.deepEqual(await h.mounted(), ['old-a']);
});

test('切包时另一写入恢复整段旧配置：报错且响应、挂载与磁盘一致（135-08）', async t => {
  const f = await fixture(t);
  rmSync(f.legacy);
  const h = await f.boot('revert-all');
  assert.deepEqual(await h.mounted(), ['new-b']);
  await assert.rejects(h.call('selectPack', { packId: 'old-a' }), /磁盘配置与预期不符|并发/);
  assert.equal(f.read().activePack, 'new-b');
  assert.equal(h.cfg.activePack, 'new-b');
  assert.deepEqual(await h.mounted(), ['new-b']);
  assert.doesNotMatch(JSON.stringify(await h.call('list')), /基线异常/);
});

test('切包时另一写入只改回包名：报错后人工确认基线，挂载与磁盘同步（135-08）', async t => {
  const f = await fixture(t);
  rmSync(f.legacy);
  const h = await f.boot('revert-pack');
  assert.deepEqual(await h.mounted(), ['new-b']);
  await assert.rejects(h.call('selectPack', { packId: 'old-a' }), /磁盘配置与预期不符|并发/);
  assert.equal(f.read().activePack, 'new-b');
  assert.equal(h.cfg.activePack, 'new-b');
  assert.deepEqual(await h.mounted(), ['new-b']);
  assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
  assert.equal(f.read().activePack, 'new-b');
  assert.equal(h.cfg.activePack, 'new-b');
  assert.deepEqual(await h.mounted(), ['new-b']);
  assert.doesNotMatch(JSON.stringify(await h.call('list')), /基线异常/);
});

/* ── CodeRabbit 对 PR #135 新头的 4 条 Minor ───────────────────── */

test('磁盘配置省略 activePack 时按宿主默认包解析，显式空串仍为空选（CR-01）', async t => {
  for (const scenario of ['omitted', 'explicit-empty'] as const) {
    const botDir = tempDir('default-pack-');
    t.after(() => rmSync(botDir, { recursive: true, force: true }));
    const dataDir = join(botDir, 'data');
    const dir = join(dataDir, 'humanlike-remake');
    mkdirSync(dir, { recursive: true });
    writePack(join(dir, 'packs'), { id: 'humanlike-default', version: '1.0.0' });
    const file = join(botDir, 'config.json');
    const write = (value: object) =>
      writeFileSync(file, JSON.stringify({ worlds: { humanlike: { enabled: false }, [WORLD_ID]: value } }));
    write(scenario === 'omitted' ? { enabled: true } : { enabled: true, activePack: '' });
    // 宿主把默认段合并进 ctx.cfg：省略 activePack 时内存里的有效值是默认包。
    const cfg = { enabled: true, activePack: 'humanlike-default', packsRoot: '' };
    const world = new HumanlikeRemakeWorld({
      botDir, dataDir, packageDir: botDir, timezone: 'UTC', cfg,
      persist: (patch: { activePack: string; compositionMigrated?: boolean }) => {
        const current = JSON.parse(readFileSync(file, 'utf8')).worlds[WORLD_ID] as Record<string, unknown>;
        write({ ...current, ...patch });
        Object.assign(cfg, patch);
      },
    });
    await world.start(makeFakeHost());
    t.after(async () => { await world.stop(); });
    const before = await world.webUi().invoke!('desk', 'snapshot', []) as {
      facts: { pack?: { id: string } };
    };
    assert.equal(before.facts.pack?.id, 'humanlike-default', scenario);
    await world.webUi().invoke!('authorization', 'acceptBaseline', []);
    const after = await world.webUi().invoke!('desk', 'snapshot', []) as {
      facts: { pack?: { id: string; version: string }; baselineState: string };
    };
    if (scenario === 'omitted') {
      assert.equal(cfg.activePack, 'humanlike-default', scenario);
      assert.deepEqual(after.facts.pack, { id: 'humanlike-default', version: '1.0.0' }, scenario);
    } else {
      assert.equal(cfg.activePack, '', scenario);
      assert.equal(after.facts.pack, undefined, scenario);
    }
    assert.equal(after.facts.baselineState, 'ok', scenario);
  }
});

test('确认基线时按磁盘同步 packsRoot，挂载来自被接受的包根（CR-02）', async t => {
  const f = await fixture(t);
  writePack(join(f.dataDir, 'alternative'), { id: 'new-b', version: '2.0.0' });
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), ['old-a']);
  f.save({ ...f.read(), activePack: 'new-b', packsRoot: 'alternative' });
  await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
  assert.equal(h.cfg.packsRoot, 'alternative');
  const snap = await h.world.webUi().invoke!('desk', 'snapshot', []) as {
    facts: { pack?: { id: string; version: string }; baselineState: string };
  };
  assert.equal(snap.facts.baselineState, 'ok');
  assert.deepEqual(snap.facts.pack, { id: 'new-b', version: '2.0.0' });
  assert.equal(f.read().activePack, 'new-b');
  assert.equal(f.read().packsRoot, 'alternative');
  assert.doesNotMatch(JSON.stringify(await h.call('list')), /基线异常/);
});

test('瞬时迁移失败后卸载旧档主包写入迁移标记，重启不再恢复已删包（CR-03）', async t => {
  const f = await fixture(t, 'old-a', true, 'old-a');
  const h = await f.boot('fail-once');
  assert.deepEqual(await h.mounted(), []);
  assert.equal(f.read().activePack, 'old-a');
  assert.equal(f.read().compositionMigrated, undefined);
  const plan = await h.call('uninstallPlan', { packId: 'old-a' }) as {
    ok: boolean; preview: { token: string; clearsSelection: boolean };
  };
  assert.equal(plan.ok, true);
  assert.equal(plan.preview.clearsSelection, true);
  const result = await h.call('uninstallApply', { token: plan.preview.token }) as {
    ok: boolean; reason?: string;
  };
  assert.equal(result.ok, true, result.reason ?? '');
  assert.equal(f.read().activePack, '');
  assert.equal(f.read().compositionMigrated, true);
  assert.equal(existsSync(join(f.dataDir, WORLD_ID, 'packs', 'old-a')), false);
  await h.world.stop();
  const restarted = await f.boot();
  assert.equal(f.read().activePack, '');
  assert.deepEqual(await restarted.mounted(), []);
});

/* ── CodeRabbit 对 PR #135 最新头的 2 条 Minor ─────────────────── */

test('确认基线后磁盘新 compositionFile 指向有效旧档时补做迁移（CR2-01）', async t => {
  const f = await fixture(t);
  // 启动时新路径还没有旧档：基线因配置改动转异常，但没有 selectionError 也不会迁移。
  f.save({ ...f.read(), compositionFile: 'later.json' });
  const h = await f.boot();
  assert.match(JSON.stringify(await h.call('list')), /基线异常/);
  assert.deepEqual(await h.mounted(), ['new-b']);
  assert.equal(f.read().compositionMigrated, undefined);
  const later = join(f.dataDir, 'later.json');
  writeFileSync(later, f.old);
  await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
  assert.deepEqual(await h.mounted(), ['old-a']);
  assert.equal(h.cfg.activePack, 'old-a');
  assert.equal(h.cfg.compositionFile, 'later.json');
  assert.equal(f.read().activePack, 'old-a');
  assert.equal(f.read().compositionMigrated, true);
  assert.equal(readFileSync(later, 'utf8'), f.old);
  const list = await h.call('list') as { blockedReason: string | null; activePack: string };
  assert.equal(list.blockedReason, null);
  assert.equal(list.activePack, 'old-a');
});

test('确认基线后磁盘新 compositionFile 只有启用的扩展时提示手选（CR2-01）', async t => {
  const f = await fixture(t);
  f.save({ ...f.read(), compositionFile: 'ext-only.json' });
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), ['new-b']);
  const extOnly = join(f.dataDir, 'ext-only.json');
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir: f.dataDir }));
  const legacy = JSON.stringify(integrity.sign({ formatVersion: 1, primary: '',
    extensions: [{ id: 'new-b', enabled: true }], overrides: [] }));
  writeFileSync(extOnly, legacy);
  await h.world.webUi().invoke!('authorization', 'acceptBaseline', []);
  const list = await h.call('list') as { hint: string | null; blockedReason: string | null };
  assert.equal(list.blockedReason, null);
  assert.match(list.hint ?? '', /只有启用的扩展|手动选择/);
  assert.deepEqual(await h.mounted(), []);
  assert.equal(f.read().activePack, 'new-b');
  assert.equal(f.read().compositionMigrated, undefined);
  assert.equal(readFileSync(extOnly, 'utf8'), legacy);
});

test('切包 noteWrite 失败时按磁盘最新选择重新挂载而非请求值（CR2-02）', async t => {
  const f = await fixture(t);
  const h = await f.boot();
  assert.deepEqual(await h.mounted(), ['old-a']);
  assert.equal(f.read().activePack, 'old-a');
  // 模拟外部编辑正好落在写后读回之后、noteWrite 核对之前：把磁盘选回旧包。
  const baseline = (h.world as unknown as {
    baseline: { noteWrite: (items: readonly string[], expectedConfig?: string) => void };
  }).baseline;
  const original = baseline.noteWrite.bind(baseline);
  let injected = false;
  baseline.noteWrite = (items, expectedConfig) => {
    if (!injected && expectedConfig !== undefined) {
      injected = true;
      f.save({ ...f.read(), activePack: 'old-a' });
    }
    original(items, expectedConfig);
  };
  await assert.rejects(h.call('selectPack', { packId: 'new-b' }), /配置写入期间出现其他改动|基线/);
  assert.equal(injected, true);
  assert.equal(f.read().activePack, 'old-a');
  assert.equal(h.cfg.activePack, 'old-a');
  assert.deepEqual(await h.mounted(), ['old-a']);
  const list = await h.call('list') as { activePack: string };
  assert.equal(list.activePack, 'old-a');
});
