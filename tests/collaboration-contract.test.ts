/**
 * 草稿正文与标记解析的跨语言一致性：TS `buildDeliveryDraft` 与 Python
 * `build_delivery_draft` 必须逐字符一致，否则同一交付在 Core 生成、Host 兜底显示
 * 时会出现两种说法。夹具同时被 `python/tests/test_collaboration_draft_parity.py` 读取。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildDeliveryDraft,
  describeScope,
  parseDeliveryToken,
  type CollaborationScope,
} from '../src/contracts/collaboration.ts'

const here = dirname(fileURLToPath(import.meta.url))

interface FixtureCase {
  name: string
  label: string
  token: string
  scope: CollaborationScope
  expected: string
}

const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'collaboration-draft.json'), 'utf8'),
) as { cases: FixtureCase[] }

test('草稿正文与夹具逐字符一致', () => {
  for (const item of fixture.cases) {
    assert.equal(
      buildDeliveryDraft(item.label, item.scope, item.token),
      item.expected,
      `case ${item.name} 的草稿正文与夹具不一致`,
    )
  }
})

test('声明总数超过列举上限时明确说明完整列表的读法', () => {
  const many = fixture.cases.find((item) => item.scope.securities.length > 12)
  assert.ok(many !== undefined)
  const draft = buildDeliveryDraft(many.label, many.scope, many.token)
  assert.ok(draft.includes('dailyscreen_read kind=scope'))
  assert.ok(draft.includes(`（${many.scope.securities.length} 只）`))
})

test('从原生消息正文里只取第一个固定依据标记', () => {
  assert.equal(parseDeliveryToken('无标记的普通聊天'), null)
  assert.equal(parseDeliveryToken('输入依据 dsi_0123456789abcdef 后面还有 dsi_fedcba9876543210'),
    'dsi_0123456789abcdef')
  assert.equal(parseDeliveryToken('dsi_0123456789ABCDEF 大写不算'), null)
  assert.equal(parseDeliveryToken('dsi_0123456789abcde 少一位不算'), null)
})

test('范围摘要把种类、标签与数量说成一句', () => {
  const scope = fixture.cases[1]!.scope
  assert.equal(describeScope(scope), '候选/观察列表 · 候选列表 2 只 · 2 只')
})
