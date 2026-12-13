import { readFileSync } from 'node:fs'

// 与宿主一样，从扩展清单读取浏览器入口。缺失的产物应当让检查失败。
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const url = new URL('../' + manifest.cortico.webUiClient, import.meta.url)
const bundle = (await import(url.href)) as typeof import('../src/console/client.ts')

export default bundle.default
