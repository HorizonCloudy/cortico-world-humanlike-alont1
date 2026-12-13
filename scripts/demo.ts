import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { HumanlikeWorld } from '../src/world.ts'
import { HUMANLIKE_DEFAULTS } from '../src/config.ts'
import { MODULE_NAMES, PRESETS, active, type Footprint, type HumanlikePreset } from '../src/scenes.ts'

const dir = resolve(process.argv[2] ?? 'preview')
const { version, name } = JSON.parse(readFileSync('package.json', 'utf8'))
const dataDir = mkdtempSync(join(tmpdir(), 'humanlike-demo-'))
const samples: Record<string, number[][]> = {}
async function measure(preset: HumanlikePreset, mask?: number) {
  const cfg = structuredClone(HUMANLIKE_DEFAULTS)
  cfg.preset = preset
  if (mask !== undefined) cfg.modules = active(MODULE_NAMES.filter((k, j) => ((mask >> j) & 1) === 1))
  const w = new HumanlikeWorld({ cfg, dataDir, timezone: 'Asia/Shanghai' })
  const bill = (await w.webUi().invoke!('studio', 'footprint', [])) as Footprint
  const parts = ([...MODULE_NAMES, 'base'] as const).map((k) => bill.rows[k])
  assert.equal(
    bill.total.prefix.bytes,
    parts.reduce((n, p) => n + p.prefix.bytes, 0),
  )
  assert.equal(bill.total.tools.count, w.tools().length)
  assert.equal(
    bill.total.tools.bytes,
    parts.reduce((n, p) => n + p.tools.bytes, 0),
  )
  samples[mask === undefined ? preset : String(mask)] = parts.map((p) => [
    p.prefix.bytes,
    p.tools.bytes,
    p.tools.count,
  ])
  return bill
}
let initial: Footprint
// 只固定离线试算的时刻和抽样值，避免不同开关组合抽到不同的活动或心情。
try {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T12:00:00+08:00') })
  mock.method(Math, 'random', () => 0.5)
  for (const preset of PRESETS) await measure(preset)
  for (let i = 0; i < 2 ** MODULE_NAMES.length; i++) await measure('custom', i)
  initial = await measure('light_chat')
  await wait(750) // 跨过作息、节奏和情绪的延迟写入窗口
  assert.deepEqual(readdirSync(dataDir), [])
} finally {
  mock.timers.reset()
  mock.restoreAll()
  rmSync(dataDir, { recursive: true, force: true })
}

const code = await build({
  stdin: {
    contents: `
 import {SceneEditor} from './src/console/scenes.ts'
 import {ensureStyles} from './src/console/ui-helpers.ts'
 import {MODULE_NAMES,selectedModules} from './src/scenes.ts'
 const samples=${JSON.stringify(samples)}
 const base=${JSON.stringify(initial)}
 const box=document.querySelector('#scene')
 const control=new AbortController()
 const label=document.querySelector('#msg')
 ensureStyles()
 let editor
 function size(bytes){return {bytes,approxTokens:Math.round(bytes/2.2)}}
 function mount(preset,custom){
   const report=structuredClone(base)
   report.preset=preset
   report.builtin=preset!=='strong_model'
   report.custom=custom
   report.live=selectedModules(preset,custom)
   const mask=MODULE_NAMES.reduce((n,k,i)=>n+(custom[k]?(1<<i):0),0)
   const rows=samples[preset==='custom'?mask:preset]
   let p=0,t=0,count=0
   ;[...MODULE_NAMES,'base'].forEach((key,i)=>{
     const [a,b,n]=rows[i]
     p+=a;t+=b;count+=n
     report.rows[key]={prefix:size(a),tools:{...size(b),count:n}}
   })
   report.total={prefix:size(p),tools:{...size(t),count}}
   editor=new SceneEditor(report,control.signal, async delta=>{
     const next=delta['worlds.humanlike.preset']??preset
     const flags={...custom}
     for(const k of MODULE_NAMES)flags[k]=delta['worlds.humanlike.modules.'+k]??flags[k]
     setTimeout(()=>{mount(next,flags);label.textContent='模拟挂载完成，数字已按空档样本更新。'},0)
   })
   box.replaceChildren(editor.render())
 }
 document.querySelector('#reset').onclick=()=>{mount(base.preset,base.custom);label.textContent='已重置离线试用。'}
 mount(base.preset,base.custom)
 `,
    resolveDir: process.cwd(),
  },
  write: false,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  minify: true,
  target: 'es2022',
  charset: 'utf8',
})
const js = code.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>人味 · 场景试用</title>
<style>
:root{--paper:#f4f7f6;--ink:#1b302e;--ink-soft:#546762;--sheet:#fff;--sheet-2:#f2f6f4;--accent:#0a725d;--line-2:#dbe5df}
@media(prefers-color-scheme:dark){:root{--paper:#10191d;--ink:#e8f3ed;--ink-soft:#b2c7c0;--sheet:#192427;--sheet-2:#222f32;--accent:#81dab9;--line-2:#374a4b}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font-family:system-ui,"Noto Sans CJK SC",sans-serif}
main{margin:auto;max-width:1120px;padding:clamp(10px,3vw,32px)}
header,footer,.demo{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}
header,footer{margin:12px 0 22px}h1{font-size:24px;margin:5px 0 0}small,footer{font-size:13px;color:var(--ink-soft)}.tag{font-size:12px;color:var(--accent);font-weight:600;letter-spacing:.08em}
section{padding:clamp(12px,2.6vw,28px);border-radius:19px;background:var(--sheet);border:1px solid var(--line-2)}.demo{font-size:13px;line-height:1.7;color:var(--ink-soft);padding:0 0 16px;border-bottom:1px solid var(--line-2);margin-bottom:18px}
#reset{border-radius:24px;padding:8px 15px;background:var(--sheet);color:var(--accent);border:1px solid var(--line-2);cursor:pointer}
</style></head><body><main><header><div><div class=tag>CORTICO　/　WORLD　${version}</div><h1>人味养成台</h1></div><button type=button id=reset>重置试用</button></header>
<section><div class=demo><b>离线试用 · 空档样本</b><span id=msg role=status>点「保存场景」模拟重新挂载。不会改变你的配置，也不会联网。</span></div>
<div id=scene></div><noscript>请在浏览器中打开，允许本地脚本运行。</noscript></section>
<footer>用同一个正午的空档案样本试算 1,024 种组合和内置场景，使用默认精简工具。你的实际开销以养成台的当前预览为准。</footer>
</main><script>${js}</script></body></html>`
mkdirSync(dir, { recursive: true })
const dest = join(dir, name + '-' + version + '-demo.html')
writeFileSync(dest, html)
console.log(dest)
