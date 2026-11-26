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
  buildContextRefLine,
  buildDeliveryDraft,
  contextRefIds,
  describeScope,
  deliveryTokens,
  isContextRef,
  type CollaborationOverview,
  type CollaborationScope,
  type CollaborationSession,
  type PageObjectRef,
  type PageReferenceConditions,
} from '../src/contracts/collaboration.ts'
import type { CandidateQueueResponse, MarketRun, MarketStatusView } from '../src/contracts/api.ts'
import { collaborationFactsSignature, deliveryFilters, marketFactsSignature } from '../src/client/collaboration-facts.ts'

const here = dirname(fileURLToPath(import.meta.url))

interface ReferenceCase {
  name: string
  sessionId: string
  object: PageObjectRef
  conditions: PageReferenceConditions
  label: string
  serialized: string
}

interface ReferenceExtractCase {
  name: string
  text: string
  refs: string[]
}

const referenceFixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'collaboration-reference.json'), 'utf8'),
) as { cases: ReferenceCase[]; extract: ReferenceExtractCase[] }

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

test('候选结果筛选以可读文案进入交付条件', () => {
  const item = fixture.cases.find((entry) => entry.name === 'candidate-result-filter')
  assert.ok(item !== undefined)
  assert.ok(item.expected.includes('结果 暂不关注'))
  assert.equal(buildDeliveryDraft(item.label, item.scope, item.token), item.expected)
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

test('规则管理范围的摘要不把 0 只当成范围大小，草稿也不列举证券', () => {
  const scope: CollaborationScope = {
    kind: 'monitoring',
    label: '监控规则',
    securities: [],
    filters: null,
  }
  assert.equal(describeScope(scope), '监控规则（不限定证券）')
  assert.equal(
    describeScope({ ...scope, label: '规则调整' }),
    '监控规则 · 规则调整（不限定证券）',
  )
  const draft = buildDeliveryDraft('监控规则', scope, 'dsi_0123456789abcdef')
  assert.ok(draft.includes('范围：监控规则（不限定证券）'))
  assert.ok(draft.includes('dailyscreen_monitor action="rule.update"'))
  assert.ok(!draft.includes('0 只'))
})

test('原生引用序列化与夹具逐字符一致', () => {
  for (const item of referenceFixture.cases) {
    assert.equal(
      buildContextRefLine({
        refId: 'dsref_0123456789ab',
        object: item.object,
        label: item.label,
      }),
      item.serialized,
      `case ${item.name} 的引用序列化与夹具不一致`,
    )
  }
})

test('引用序列化只转义会破坏标签的字符', () => {
  const line = buildContextRefLine({
    refId: 'dsref_0123456789ab',
    object: { kind: 'security', id: '000530.SZ', code: '000530', name: 'A&B <测试>' },
    label: 'A&B <测试> 000530.SZ',
  })
  assert.ok(line.includes('label="A&amp;B &lt;测试&gt; 000530.SZ"'))
  assert.ok(!line.includes('&amp;amp;'), '不重复转义 &')
})

test('从消息正文取出不同的页面对象引用 id', () => {
  for (const item of referenceFixture.extract) {
    assert.deepEqual(contextRefIds(item.text), item.refs, `case ${item.name} 的引用解析不一致`)
  }
  assert.equal(isContextRef('dsref_0123456789ab'), true)
  assert.equal(isContextRef('dsref_0123456789a'), false)
  assert.equal(isContextRef('dsref_0123456789AB'), false, '大写不算')
  assert.equal(isContextRef('dsi_0123456789ab'), false)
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

function fakeQueue(overrides: Partial<CandidateQueueResponse> = {}): CandidateQueueResponse {
  return {
    filters: {
      importDate: null,
      selectionKinds: ['first', 'repeat'],
      scopes: ['unprocessed', 'processed'],
      observation: 'all',
    },
    search: '',
    result: null,
    sort: { column: 'queue', direction: 'asc' },
    ...overrides,
  } as unknown as CandidateQueueResponse
}

test('候选队列已应用条件映射成交付依据，并带上结果筛选', () => {
  assert.deepEqual(deliveryFilters(fakeQueue({ result: 'dismissed' })), {
    importDate: null,
    selectionKinds: ['first', 'repeat'],
    scope: null,
    observation: 'all',
    result: 'dismissed',
    search: null,
    sort: 'queue:asc',
    groupId: null,
  })
  assert.equal(deliveryFilters(fakeQueue({ result: 'cleared' })).result, 'cleared')
  assert.equal(deliveryFilters(fakeQueue()).result, null, '工作台没有应用结果筛选时应固定为 null')
  const processed = deliveryFilters(fakeQueue({
    filters: {
      importDate: '2026-11-20',
      selectionKinds: ['first'],
      scopes: ['processed'],
      observation: 'member',
    },
    search: '银行',
    result: 'cleared',
    sort: { column: 'code', direction: 'desc' },
  }))
  assert.equal(processed.scope, 'processed')
  assert.equal(processed.importDate, '2026-11-20')
  assert.deepEqual(processed.selectionKinds, ['first'])
  assert.equal(processed.observation, 'member')
  assert.equal(processed.search, '银行')
  assert.equal(processed.sort, 'code:desc')
})

function fakeMarketStatus(lastRun: Partial<MarketRun> | null, pendingCount = 0): MarketStatusView {
  return {
    lastRun: lastRun === null
      ? null
      : { runId: 'run-1', status: 'running', done: 0, ...lastRun },
    pendingCount,
  } as unknown as MarketStatusView
}

test('行情事实签名忽略同一轮内的 done，只认轮次身份、状态与待补数', () => {
  assert.equal(
    marketFactsSignature(fakeMarketStatus({ done: 3 })),
    marketFactsSignature(fakeMarketStatus({ done: 4 })),
    '同一轮内每次轮询 done 都会变，不能触发回读',
  )
  assert.notEqual(
    marketFactsSignature(fakeMarketStatus({})),
    marketFactsSignature(fakeMarketStatus({ status: 'done' })),
    '轮次进入终态要回读',
  )
  assert.notEqual(
    marketFactsSignature(fakeMarketStatus({ runId: 'run-1' })),
    marketFactsSignature(fakeMarketStatus({ runId: 'run-2' })),
    '新一轮要回读',
  )
  assert.notEqual(
    marketFactsSignature(fakeMarketStatus({}, 0)),
    marketFactsSignature(fakeMarketStatus({}, 2)),
    '待补数变化要回读',
  )
  assert.equal(
    marketFactsSignature(fakeMarketStatus(null)),
    marketFactsSignature(fakeMarketStatus(null)),
    '没有轮次时签名稳定',
  )
  assert.notEqual(
    marketFactsSignature(fakeMarketStatus(null)),
    marketFactsSignature(fakeMarketStatus({})),
    '出现新一轮时签名变化',
  )
})
