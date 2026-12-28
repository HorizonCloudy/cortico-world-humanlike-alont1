import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HumanlikeRemakeWorld } from '../src/world.ts';
import { RecordIntegrity, resolveIntegrityKey } from '../src/integrity.ts';
import { WORLD_ID } from '../src/identity.ts';
import { tempDir, writePack } from './helpers/pack.ts';
import { makeFakeHost } from './helpers/fake-host.ts';

async function fixture(t: TestContext, primary = 'old-a', enabled = true) {
  const botDir = tempDir('single-pack-');
  t.after(() => rmSync(botDir, { recursive: true, force: true }));
  const dataDir = join(botDir, 'data');
  const dir = join(dataDir, 'humanlike-remake');
  mkdirSync(dir, { recursive: true });
  for (const id of ['old-a', 'new-b']) writePack(join(dir, 'packs'), { id, version: '1.0.0' });
  const file = join(botDir, 'config.json');
  const legacy = join(dir, 'composition.json');
  const integrity = new RecordIntegrity(resolveIntegrityKey({ dataDir }));
  const old = JSON.stringify(integrity.sign({ formatVersion: 1, primary,
    extensions: [{ id: 'new-b', enabled }], overrides: [] }));

  const read = () => JSON.parse(readFileSync(file, 'utf8')).worlds[WORLD_ID];
  const save = (cfg: object) => writeFileSync(file, JSON.stringify({ worlds: { humanlike: { enabled: false }, [WORLD_ID]: cfg } }));
  save({ enabled: true, activePack: 'new-b', packsRoot: '' });
  async function boot(mode: 'ok' | 'fail' | 'race' | 'after' = 'ok') {
    const cfg = read();
    const world = new HumanlikeRemakeWorld({ botDir, dataDir, packageDir: botDir, timezone: 'UTC', cfg,
      persist: (patch: object) => {
        Object.assign(cfg, patch);
        if (mode === 'fail') throw new Error('磁盘不可写');
        save({ ...read(), ...patch, ...(mode === 'race' ? { unrelated: true } : {}) });
        if (mode === 'after') throw new Error('清理备份失败');
      },
    });
    await world.start(makeFakeHost());
    t.after(async () => { await world.stop(); });
    const call = (method: string, arg?: object) => world.webUi().invoke!('packs', method, arg ? [arg] : []);
    const mounted = async () => {
      const list = await call('list') as { packs: {id:string; mount: { status:string } | null}[] };
      return list.packs.filter(p => p.mount?.status === 'mounted').map(p => p.id);
    };
    return { world, call, mounted };
  }
  // 模拟已有可信基线的旧版。缺失基线时不应自动信任旧数据。
  const initial = await boot();
  await initial.world.stop();
  writeFileSync(legacy, old);
  return { boot, read, save, legacy, old, dataDir, baseline: join(dir, 'baseline.json') };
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
