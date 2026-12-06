import { readFileSync } from 'node:fs'
import { authorGuide } from 'cortico/extensions/author-guide.ts'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const lines = await authorGuide(process.cwd(), pkg)
for (const line of lines) console.log(line)
