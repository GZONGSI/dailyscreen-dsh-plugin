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
  deliveryTokens,
  type CollaborationOverview,
  type CollaborationScope,
  type CollaborationSession,
} from '../src/contracts/collaboration.ts'
import { collaborationFactsSignature } from '../src/client/collaboration-facts.ts'

const here = dirname(fileURLToPath(import.meta.url))

interface FixtureCase {
  name: string
  label: string
  token: string
  scope: CollaborationScope
  reference?: import('../src/contracts/collaboration.ts').DeliveryReference
  expected: string
}

const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'collaboration-draft.json'), 'utf8'),
) as { cases: FixtureCase[] }

test('草稿正文与夹具逐字符一致', () => {
  for (const item of fixture.cases) {
    assert.equal(
      buildDeliveryDraft(item.label, item.scope, item.token, item.reference ?? null),
      item.expected,
      `case ${item.name} 的草稿正文与夹具不一致`,
    )
  }
})

test('研究交付的草稿带固定输入或成果版本行', () => {
  const snapshot = fixture.cases.find((item) => item.name === 'research-snapshot')
  const artifact = fixture.cases.find((item) => item.name === 'artifact-selection')
  assert.ok(snapshot?.expected.includes('范围：固定输入'))
  assert.ok(snapshot?.expected.includes('固定输入：snap-0123456789ab'))
  assert.ok(artifact?.expected.includes('范围：成果范围'))
  assert.ok(artifact?.expected.includes('artifact-0123456789ab 第 2 版 · 数据行'))
})

test('声明总数超过列举上限时明确说明完整列表的读法', () => {
  const many = fixture.cases.find((item) => item.scope.securities.length > 12)
  assert.ok(many !== undefined)
  const draft = buildDeliveryDraft(many.label, many.scope, many.token)
  assert.ok(draft.includes('dailyscreen_read kind=scope'))
  assert.ok(draft.includes(`（${many.scope.securities.length} 只）`))
})

test('区分原生输入里的不同交付标记', () => {
  assert.deepEqual(deliveryTokens('无标记的普通聊天'), [])
  assert.deepEqual(deliveryTokens('输入依据 dsi_0123456789abcdef 后面还有 dsi_fedcba9876543210'),
    ['dsi_0123456789abcdef', 'dsi_fedcba9876543210'])
  assert.deepEqual(deliveryTokens('dsi_0123456789ABCDEF 大写不算'), [])
  assert.deepEqual(deliveryTokens('dsi_0123456789abcde 少一位不算'), [])
})

test('范围摘要把种类、标签与数量说成一句', () => {
  const scope = fixture.cases[1]!.scope
  assert.equal(describeScope(scope), '候选/观察列表 · 候选列表 2 只 · 2 只')
})

function fakeOverview(
  factsRevision: string,
  session: Partial<CollaborationSession> = {},
): CollaborationOverview {
  return {
    sessions: [{
      sessionId: 'session-1',
      title: null,
      linkedAt: '2026-11-20T00:00:00.000Z',
      hold: { state: 'none', reason: null, heldAt: null, releasedAt: null },
      parentSessionId: null,
      children: [],
      deliveryCount: 1,
      inputCount: 1,
      inflightWrites: 0,
      pendingConflicts: 0,
      ...session,
    }],
    conflicts: [],
    writes: [],
    factsRevision,
  }
}

test('协作事实签名纳入 factsRevision：写入在两次轮询之间提交也会触发回读', () => {
  assert.equal(
    collaborationFactsSignature(fakeOverview('1:10')),
    collaborationFactsSignature(fakeOverview('1:10')),
    '读数不变时签名稳定',
  )
  assert.notEqual(
    collaborationFactsSignature(fakeOverview('1:10')),
    collaborationFactsSignature(fakeOverview('2:11')),
    '只提交了写入（冲突/在途数量都可能是 0）也要变化',
  )
  assert.notEqual(
    collaborationFactsSignature(fakeOverview('1:10')),
    collaborationFactsSignature(fakeOverview('1:10', { inputCount: 2 })),
    '原有会话计数仍参与比较',
  )
  assert.equal(
    collaborationFactsSignature(fakeOverview('')),
    collaborationFactsSignature(fakeOverview('')),
    '旧 Core 没有 factsRevision 时签名保持一致',
  )
})
