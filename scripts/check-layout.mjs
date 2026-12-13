// 手动发布检查。复用开发机上的 Playwright 和 Chromium，无需把它们装进扩展。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { JsonlEventStore } from 'cortico/core/event-store.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { active } from '../src/scenes.ts'
import { HumanlikeWorld } from '../src/world.ts'

const [lib, executablePath] = process.argv.slice(2)
const { chromium } = await import(lib ? pathToFileURL(resolve(lib)).href : 'playwright-core')
const bundle = readFileSync(new URL('../dist/console.js', import.meta.url), 'utf8')
const browser = await chromium.launch({ executablePath, headless: true })
const errors = []
try {
  for (const width of [320, 390, 1024, 1366]) {
    const page = await browser.newPage({
      viewport: { width, height: 880 },
      colorScheme: width === 390 || width === 1024 ? 'dark' : 'light',
    })
    const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-layout-'))
    const timezone = 'Asia/Shanghai'
    const store = new JsonlEventStore({ dataDir, timezone, run: 'r-20261213-050000-0001' })
    const cfg = {
      ...structuredClone(HUMANLIKE_DEFAULTS),
      enabled: true,
      preset: 'custom',
      modules: active(['affinity']),
    }
    const w = new HumanlikeWorld({ cfg, dataDir, timezone })
    try {
      page.setDefaultTimeout(6000)
      page.on('pageerror', (e) => errors.push(e.message))
      await page.route('**/*', (route) => {
        errors.push('页面发出了网络请求')
        return route.abort()
      })
      await w.start({ store })
      await w
        .webUi()
        .invoke('studio', 'updatePersonProfile', [{ account: '11111', callAs: '阿梨', tags: ['桌游'] }])
      store.append({
        source: 'qqbot',
        origin: 'external',
        type: 'qq.message',
        senderKey: 'group:77777',
        ts: new Date().toISOString(),
        text: '开饭了',
        meta: { channel: 'qq', user: 11111, conv: 'group:77777' },
      })
      await page.exposeFunction('invokeWorld', (method, args) => w.webUi().invoke('studio', method, args))
      await page.setContent('<main></main>')
      await page.evaluate(async (code) => {
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
        const client = (await import(url)).default
        URL.revokeObjectURL(url)
        const root = document.querySelector('main')
        client.panels.studio.mount({
          root,
          signal: new AbortController().signal,
          invoke: (m, a = []) => window.invokeWorld(m, a),
          ui: {
            sheet() {
              const el = document.createElement('div'),
                body = document.createElement('div')
              el.append(body)
              return { el, body }
            },
          },
        })
      }, bundle)
      await page.locator('#hl-tab-relations').click()
      await page.getByRole('button', { name: '同步 11111 的聊天句数和好感' }).click()
      await page
        .getByText(/11111 · 0\.4分.*1 句/)
        .first()
        .waitFor()
      const row = page
        .locator('.hl-item')
        .filter({ has: page.locator('.hl-person-actions') })
        .first()
      if (width <= 720) {
        const gap = await row.evaluate((e) => {
          const first = e.firstElementChild
          const r = document.createRange()
          r.selectNodeContents(first)
          return e.lastElementChild.getBoundingClientRect().top - r.getBoundingClientRect().bottom
        })
        assert.ok(gap >= 0 && gap < 32, `${width}px 人物说明与按钮之间空了 ${gap}px`)
      }
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
      assert.ok(await fits(), `${width}px 人物页面超出屏幕`)
      await page.locator('#hl-tab-custom').click()
      await page.getByRole('checkbox', { name: '同类套话反复出现再提醒' }).check()
      await page.getByText('少点鱼八股', { exact: true }).click()
      assert.ok(await fits(), `${width}px 提示词页面超出屏幕`)
      assert.deepEqual(errors, [])
      console.log(`${width}px 人物和语感页面通过`)
    } finally {
      await page.close()
      await w.stop()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
} finally {
  await browser.close()
}
