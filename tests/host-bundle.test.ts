import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { repoRoot } from './harness.ts'

test('覆盖升级：仅包版本变化也会改变 DSH 已加载的宿主入口', () => {
  const meta = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const entry = readFileSync(path.join(repoRoot, meta.main), 'utf8')
  assert.equal(entry.split('\n', 1)[0], `// ${meta.name}@${meta.version}`)
})
