import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { exportDescribe } from 'cortico/extensions/describe-export.ts'
import { HUMANLIKE } from './src/definition.ts'

const scratchDir = mkdtempSync(join(tmpdir(), 'official-desc-'))
try {
  const official = await exportDescribe('world', HUMANLIKE as never, { scratchDir, packageDir: process.cwd() })
  const disk = JSON.parse(readFileSync('describe.json', 'utf8'))
  console.log('official tools', official?.tools.length, 'events', official?.events.length, 'prompts', official?.prompts?.length)
  console.log('equal:', isDeepStrictEqual(official, disk))
  if (!isDeepStrictEqual(official, disk)) {
    writeFileSync('/tmp/describe.official.json', JSON.stringify(official, null, 2) + '\n')
    console.log('wrote /tmp/describe.official.json')
  }
} finally {
  rmSync(scratchDir, { recursive: true, force: true })
}
