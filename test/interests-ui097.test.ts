import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import client from './packaged-client.ts'
import { renderInsightsCards } from '../src/console/insights-card.ts'

function browser(t: TestContext) {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>')
  const globals = globalThis as unknown as Record<string, unknown>
  const originals = new Map(['window', 'document'].map(k => [k, Object.getOwnPropertyDescriptor(globals, k)]))
  Object.assign(globals, { window, document: window.document })
  window.scrollTo = () => {}
  t.after(() => {
    window.close()
    for (const [k, desc] of originals) {
      if (desc) Object.defineProperty(globals, k, desc)
      else delete globals[k]
    }
  })
  return window.document.body
}

const sample = {
  id: 'idea_a', topic: '桥下的回声', why: '同一座桥两头听着不一样', createdAt: 100, expiresAt: Date.now() + 86_400_000,
  waiting: true, target: 'private:987654321',
  steps: [
    { at: 200, finding: '第一段有回声', reaction: '有点像合唱' },
    { at: 300, finding: '第二段多响了一下', reaction: '我喜欢第二段 <img src=x>', next: '换个角度呢？' },
  ],
}

test('养成台兼容旧数据，兴趣为空时可以记下一个话题', t => {
  const root = browser(t)
  const calls: unknown[] = []
  const act = async (action: string, payload: object) => { calls.push([action, payload]) }
  assert.equal(renderInsightsCards({}, act).length, 2)
  const [card] = renderInsightsCards({ agency: { interests: [] } }, act)
  root.append(card)
  assert.match(card.textContent ?? '', /还没记下/)
  const [topic, why] = card.querySelectorAll('input')
  const add = card.querySelector('button')!
  topic.value = '   '
  add.click()
  assert.equal(calls.length, 0)
  topic.value = '  关于回声 '
  why.value = ' 想试试看  '
  add.click()
  assert.deepEqual(calls, [['addInterest', { topic: '关于回声', why: '想试试看' }]])
})

test('话题卡展示新发现与自己的想法，旧进展折叠，不渲染 HTML 或收件账号', t => {
  browser(t)
  const [card] = renderInsightsCards({ agency: { interests: [sample, { ...sample, id: 'idea_b', waiting: false, steps: [] }] } }, async () => {})
  const text = card.textContent ?? ''
  for (const word of [sample.topic, sample.why, '待分享', '第二段多响了一下', '我喜欢第二段 <img src=x>', '换个角度呢？', '还没有新发现']) assert.ok(text.includes(word))
  assert.equal(card.querySelector('img'), null)
  assert.doesNotMatch(card.outerHTML, /987654321/)
  assert.match(card.querySelector('details')!.textContent ?? '', /第一段有回声/)
  assert.equal(card.querySelector('details')!.open, false)
  const items = [1, 2, 3, 4].map(i => ({ ...sample, id: String(i), topic: `话题${i}`, steps: [], createdAt: i }))
  const [many] = renderInsightsCards({ agency: { interests: items } }, async () => {})
  assert.equal(many.querySelector('strong')!.textContent, '话题4')
  assert.equal(many.querySelector('details strong')!.textContent, '话题1')
  assert.equal(items[0].topic, '话题1')
})

test('挂载养成台后按 ID 搁置和恢复，删除要点两次确认', async t => {
  const root = browser(t)
  const sheet = document.createElement('section')
  const calls: unknown[] = []
  let pausedUntil = 0
  const ctx = {
    root,
    ui: { sheet: () => ({ el: sheet, body: sheet }) },
    async invoke(method: string, args: unknown[]) {
      if (method === 'overview') return {
        enabledModules: [], custom: { rpBoostMode: 'off' },
        agency: { interests: [{ ...sample, pausedUntil }] },
      }
      calls.push([method, args])
      pausedUntil = method === 'pauseInterest' ? Date.now() + 86_400_000 : 0
      return { message: '已更新' }
    },
  }
  const mount = client.panels.studio.mount
  mount(ctx as unknown as Parameters<typeof mount>[0])
  await tick()
  const click = (label: string) => {
    const card = Array.from(root.querySelectorAll('.hl-card')).find(c => c.querySelector('h4')?.textContent?.includes('最近在琢磨什么'))
    assert.ok(card)
    const button = Array.from(card.querySelectorAll('button')).find(b => b.textContent === label)
    assert.ok(button, label)
    button.click()
  }
  click('搁置一天')
  await tick()
  assert.match(root.textContent ?? '', /暂时搁置/)
  click('恢复')
  await tick()
  click('删除')
  assert.equal(calls.length, 2)
  click('再点一次确认')
  await tick()
  assert.deepEqual(calls, ['pauseInterest', 'resumeInterest', 'dropInterest'].map(m => [m, [{ id: sample.id }]]))
})
