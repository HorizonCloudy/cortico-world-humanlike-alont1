import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDescribe } from 'cortico/extensions/describe-export.ts'
import { parseExtensionManifest } from 'cortico/extensions/manifest.ts'
import { HUMANLIKE } from './src/definition.ts'
import { readFileSync } from 'node:fs'

const scratchDir = mkdtempSync(join(tmpdir(), 'official-check-'))
try {
  const report = await checkDescribe('world', HUMANLIKE as never, 'describe.json', { scratchDir, packageDir: process.cwd() })
  console.log('OK:', report.ok.length, 'WARN:', report.warnings.length, 'FAIL:', report.failures.length)
  for (const x of report.warnings) console.log('WARN', x)
  for (const x of report.failures) console.log('FAIL', x)
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const manifest = parseExtensionManifest(pkg, 'zh')
  console.log('manifest:', manifest.ok, manifest.issues ?? manifest.problems ?? 'no-issues')
} finally {
  rmSync(scratchDir, { recursive: true, force: true })
}
