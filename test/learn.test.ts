import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { AFFINITY_DEFAULTS } from '../src/modules/affinity/config.ts'
import { AffinityWorld } from '../src/modules/affinity/world.ts'
import { LEARN_DEFAULTS, type LearnConfigSection } from '../src/modules/learn/config.ts'
import { LearnWorld, type LearnOpts, type PersonProfile } from '../src/modules/learn/world.ts'

type Tool = (args: Record<string, unknown>) => Promise<string>
type Extra = Partial<Pick<LearnOpts, 'personProfile'>>

const scratch = (t: TestContext, prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeLearn(t: TestContext, cfg: Partial<LearnConfigSection> = {}, extra: Extra = {}, dir?: string) {
  const dataDir = dir ?? scratch(t, 'humanlike-learn-')
  const build = (c: Partial<LearnConfigSection> = cfg, e: Extra = extra) => new LearnWorld({
    cfg: { ...LEARN_DEFAULTS, ...c },
    dataDir,
    timezone: 'Asia/Shanghai',
    ...e,
  } satisfies LearnOpts)
  const toolOf = (w: LearnWorld, name: string): Tool => {
    const def = w.tools().find((x) => x.name === name)
    assert.ok(def, `缺少工具 ${name}`)
    return async (args) => {
      const out = await def!.handler(args, {} as never)
      return typeof out === 'string' ? out : out.text
    }
  }
  const world = build()
  return {
    world,
    tool: (name: string) => toolOf(world, name),
    reopen: () => {
      const w = build()
      return { world: w, tool: (name: string) => toolOf(w, name) }
    },
  }
}

test('learn：canonical/source 字段落盘、recall 显示，重开后仍在', async (t) => {
  const { tool, reopen } = makeLearn(t)
  const reply = await tool('humanlike_learn_note')({
    kind: 'game',
    key: '狼人杀',
    meaning: '群里玩的推理游戏',
    usage: '天黑请闭眼',
    from: '群聊',
    canonical: 'live:game:wolf',
    source: 'https://example.com/rules',
  })
  assert.match(reply, /记住了/)
  const list = await reopen().tool('humanlike_learn_recall')({})
  assert.match(list, /正本：live:game:wolf/)
  assert.match(list, /来源：https:\/\/example\.com\/rules/)
})

test('learn：旧 learn.json（无 canonical/source）可直接读', async (t) => {
  const dir = scratch(t, 'humanlike-learn-legacy-')
  writeFileSync(join(dir, 'learn.json'), JSON.stringify({
    version: 1,
    notes: [{
      kind: 'term', key: '旧梗', meaning: '旧释义', usage: '', from: '群聊',
      at: '2026-01-01T00:00:00+08:00',
    }],
  }), 'utf8')
  const { tool } = makeLearn(t, {}, {}, dir)
  const list = await tool('humanlike_learn_recall')({})
  assert.match(list, /旧梗/)
  assert.match(list, /旧释义/)
})

test('learn：满额拒绝新 key，不静默丢最旧；更新同 key 仍可用', async (t) => {
  const { tool } = makeLearn(t, { maxNotes: 2 })
  const note = tool('humanlike_learn_note')
  const recall = tool('humanlike_learn_recall')
  await note({ kind: 'term', key: '甲', meaning: '一' })
  await note({ kind: 'term', key: '乙', meaning: '二' })
  const refused = await note({ kind: 'term', key: '丙', meaning: '三' })
  assert.match(refused, /已满/)
  assert.match(refused, /甲/)
  const list = await recall({})
  assert.match(list, /「甲」/)
  assert.match(list, /「乙」/)
  assert.doesNotMatch(list, /「丙」/)
  const updated = await note({ kind: 'term', key: '甲', meaning: '一改' })
  assert.match(updated, /更新了/)
})

test('learn：同 key 更新不清空 canonical/source/from', async (t) => {
  const { tool } = makeLearn(t)
  const note = tool('humanlike_learn_note')
  await note({
    kind: 'person', key: '42', meaning: '旧说法', from: '群聊',
    canonical: 'affinity:42', source: '截图',
  })
  await note({ kind: 'person', key: '42', meaning: '新说法' })
  const list = await tool('humanlike_learn_recall')({})
  assert.match(list, /新说法/)
  assert.doesNotMatch(list, /旧说法/)
  assert.match(list, /正本：affinity:42/)
  assert.match(list, /来源：截图/)
  assert.match(list, /群聊/)
})

test('learn：规范化 key 相同时硬拦，force 放行，模糊匹配只提示', async (t) => {
  const { tool } = makeLearn(t)
  const note = tool('humanlike_learn_note')
  await note({ kind: 'term', key: '抽象', meaning: '离谱到没法评价' })
  const blocked = await note({ kind: 'game', key: ' 抽象 ', meaning: '一个游戏' })
  assert.match(blocked, /\[duplicate\]/)
  assert.match(blocked, /抽象/)
  const forced = await note({ kind: 'game', key: ' 抽象 ', meaning: '一个游戏', force: true })
  assert.match(forced, /记住了|更新了/)
  const fuzzy = await note({ kind: 'term', key: '抽象话', meaning: '抽象的表达' })
  assert.match(fuzzy, /相近条目/)
})

test('learn：归一化保留标点差异，全角半角视为同一 key', async (t) => {
  const { tool } = makeLearn(t)
  const note = tool('humanlike_learn_note')
  await note({ kind: 'term', key: 'C++', meaning: '一门语言' })
  const sharp = await note({ kind: 'term', key: 'C#', meaning: '另一门语言' })
  assert.match(sharp, /记住了/)
  await note({ kind: 'term', key: 'ＱＱ', meaning: '即时通讯' })
  const dup = await note({ kind: 'term', key: 'QQ', meaning: '同一个东西' })
  assert.match(dup, /\[duplicate\]/)
})

test('learn：人物笔记对照只读档案，档案已有的硬拦，补充时附正本提示', async (t) => {
  const profile: PersonProfile = { callAs: '阿明', avoid: '别提加班', tags: ['夜猫子'] }
  const { tool } = makeLearn(t, {}, { personProfile: (id) => (id === '123456' ? profile : null) })
  const note = tool('humanlike_learn_note')
  const dup = await note({ kind: 'person', key: '123456', meaning: '别提加班' })
  assert.match(dup, /\[duplicate\]/)
  assert.match(dup, /人物档案/)
  // 档案标签是「夜猫子」，短词「猫子」不该被整段子串匹配误拦。
  const short = await note({ kind: 'person', key: '123456', meaning: '猫子' })
  assert.match(short, /记住了/)
  const extra = await note({ kind: 'person', key: '123456', meaning: '最近在学吉他' })
  assert.match(extra, /人物档案正本/)
  assert.match(extra, /阿明/)
})

test('learn：forget 同 key 跨 kind 时必须指定 kind，指定错 kind 明说', async (t) => {
  const { tool } = makeLearn(t)
  const note = tool('humanlike_learn_note')
  const forget = tool('humanlike_learn_forget')
  const recall = tool('humanlike_learn_recall')
  await note({ kind: 'term', key: '老张', meaning: '一个词' })
  // 同名跨 kind 默认被硬拦；显式 force 才允许并存，模拟历史数据或用户确认的情况。
  await note({ kind: 'person', key: '老张', meaning: '一个人', force: true })
  const ambiguous = await forget({ key: '老张' })
  assert.match(ambiguous, /\[ambiguous\]/)
  assert.match(ambiguous, /kind/)
  const wrong = await forget({ key: '老张', kind: 'game' })
  assert.match(wrong, /没有 game 类/)
  const one = await forget({ key: '老张', kind: 'term' })
  assert.match(one, /删掉了1条/)
  const list = await recall({})
  assert.match(list, /一个人/)
  assert.doesNotMatch(list, /一个词/)
})

test('learn：前缀块空时零占用，有笔记后显示 N/M', async (t) => {
  const { world, tool } = makeLearn(t, { maxNotes: 1 })
  assert.equal(world.toPromptBlock(), '')
  await tool('humanlike_learn_note')({ kind: 'term', key: '甲', meaning: '一' })
  assert.match(world.toPromptBlock(), /1\/1/)
})

test('affinity.personProfile：账号归一化、空记录返回 null、tags 截断到 6', (t) => {
  const dir = scratch(t, 'humanlike-aff-')
  const at = '2026-01-01T00:00:00+08:00'
  writeFileSync(join(dir, 'affinity.json'), JSON.stringify({
    version: 1,
    people: {
      '123456': {
        score: 10, msgs: 1, best: 10, firstAt: at, lastAt: at, note: '',
        callAs: '阿明', avoid: '别提加班',
        tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      },
    },
  }), 'utf8')
  const aff = new AffinityWorld({ dataDir: dir, timezone: 'Asia/Shanghai', cfg: { ...AFFINITY_DEFAULTS } })
  const p = aff.personProfile(' 123456 ')
  assert.ok(p)
  assert.equal(p.callAs, '阿明')
  assert.equal(p.tags.length, 6)
  assert.equal(aff.personProfile('999999'), null)
})
