import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildContextRefLine, filtersText, type FixReferenceResult } from '../src/contracts/collaboration.ts'
import {
  currentDraftHasReference, deliveryTargets, installCollaborationClient, matchReferenceText, newDeliverySession,
  prefillDeliveryDraft, prepareDelivery,
} from '../src/client/session-delivery.ts'

const reference: FixReferenceResult['reference'] = {
  refId: 'dsref_a1b2c3d4e5f6', sessionId: 'a', fixedAt: '2026-12-28',
  object: { kind: 'securities', id: 'selection', name: null, code: null },
  conditions: { source: 'candidate-list', filters: null, groupId: null },
  label: '候选列表 3 只',
}
const fixed = { reference, serialized: buildContextRefLine(reference) }

function setup() {
  const draft = { draft: '请分析', draftRev: 1, attachmentIds: ['file'],
    occurrences: [{ source: 'dailyscreen', ref: 'dsref_000000000001' }] }
  const binding = { sessionId: 'a', ctx: {} }
  const input = {
    state: { getSnapshot: () => ({ ...draft }) },
    canInsertReferences: () => true,
    addReferences(chips: { source: string; ref: string }[]) { draft.occurrences.push(...chips); return true },
  }
  const ids = ['a', 'b', 'child', 'deleted', 'legacy']
  const byId = {
    a: { title: fixed.serialized }, b: { title: fixed.serialized }, child: { origin: 'subagent' },
    legacy: { formatStatus: 'migration-required' },
  }
  const calls: string[] = []
  const services = {
    sessions: { list: { getSnapshot: () => ({ ids, byId }) }, binding: () => binding,
      retain: () => ({ ready: Promise.resolve(binding), release: () => calls.push('release') }) },
    uiWorkspace: { openSession: () => { calls.push('open') }, connectWorkspace: async () => 'a' },
    conversation: { input: { for: () => input, requestDraftInitialization: () => 'preserved' } },
  }
  const dispose = installCollaborationClient({ get: name => services[name as keyof typeof services] })
  return { draft, input, services, calls, ids, dispose }
}

test('仅显示双端目录中的可用会话，叠加挂起状态，同名可区分', async t => {
  const { dispose } = setup()
  t.after(dispose)
  const targets = deliveryTargets(['a', 'b', 'legacy', 'child', 'stale'].map(sessionId => ({
    sessionId, title: null, updatedAt: null, live: false, linked: false, held: sessionId === 'a',
  })), [{ workspaceId: 'ws', title: '复盘', sessionIds: ['a', 'b'] }])
  assert.deepEqual(targets.map(t => t.sessionId), ['a', 'b'])
  assert.equal(targets[0]?.held, true)
  assert.equal(targets[0]?.workspace, '复盘')
  assert.equal(targets[0]?.title, '【候选列表 3 只】')
  assert.notEqual(targets[0]?.suffix, targets[1]?.suffix)
  assert.equal(deliveryTargets(null, [], 'a').length, 1)
  assert.equal(await newDeliverySession('ws'), 'a')
})

test('原生插入保留旧正文、附件和多份引用，导航失败只重试打开', async t => {
  const { draft, services, calls, dispose } = setup()
  t.after(dispose)
  const prepared = await prepareDelivery('a')
  assert.equal(prepared.insert(fixed, 'native'), 'added')
  assert.equal(prepared.insert(fixed, 'native'), 'duplicate')
  assert.equal(draft.draft, '请分析')
  assert.deepEqual(draft.attachmentIds, ['file'])
  assert.deepEqual(draft.occurrences.map(c => c.ref), ['dsref_000000000001', reference.refId])
  const open = services.uiWorkspace.openSession
  services.uiWorkspace.openSession = () => { throw Error('navigation') }
  assert.throws(() => prepared.open(), /已加入草稿/)
  services.uiWorkspace.openSession = open
  assert.deepEqual(calls, [])
  prepared.open(true)
  assert.deepEqual(calls, ['open'])
  assert.equal(draft.occurrences.length, 2)
  draft.occurrences.pop()
  assert.throws(() => prepared.open(true), /手动打开/)
})

test('主区和右栏只把同一会话中的同一份原生或文字引用视为重复', async t => {
  const { draft, calls, dispose } = setup()
  t.after(dispose)
  draft.draft += reference.label
  assert.equal(currentDraftHasReference(fixed), false)
  draft.occurrences.push({ source: 'dailyscreen', ref: reference.refId })
  assert.equal(currentDraftHasReference(fixed), true)
  assert.equal(currentDraftHasReference({ ...fixed, reference: { ...reference, sessionId: 'b' } }), false)
  draft.occurrences.pop()
  draft.draft += fixed.serialized
  assert.equal(currentDraftHasReference(fixed), true)
  const prepared = await prepareDelivery('a')
  assert.equal(prepared.insert(fixed, 'native'), 'duplicate')
  assert.deepEqual(calls, [])
  assert.equal(draft.occurrences.length, 1)
  prepared.release()
})

test('输入锁定、草稿变更、切换绑定、失效目标、子会话均不导航', async t => {
  const { input, services, calls, draft, ids, dispose } = setup()
  t.after(dispose)
  for (const id of ['missing', 'child', 'legacy', 'deleted']) await assert.rejects(prepareDelivery(id))
  const prepared = await prepareDelivery('a')
  input.canInsertReferences = () => false
  assert.throws(() => prepared.available('native'), /输入框正忙/)
  input.canInsertReferences = () => true
  input.addReferences = () => false
  assert.throws(() => prepared.insert(fixed, 'native'), /原草稿已保留/)
  assert.throws(() => prepared.insert(fixed, 'append'), /没有写入/)
  assert.throws(() => prepared.insert({ ...fixed, reference: { ...reference, sessionId: 'x' } }, 'native'), /不匹配/)
  draft.draftRev++
  assert.throws(() => prepared.insert(fixed, 'replace'), /变化/)
  services.sessions.binding = () => ({ sessionId: 'a', ctx: {} })
  assert.throws(() => prepared.insert(fixed, 'native'), /会话已变化/)
  ids.length = 0
  assert.throws(() => prepared.insert(fixed, 'native'), /已移除/)
  prepared.release()
  assert.deepEqual(calls, ['release'])
})

test('兼容预填被拒绝或保留旧稿时只释放，不打开目标', async t => {
  const { services, calls, dispose } = setup()
  t.after(dispose)
  for (const status of ['preserved', 'blocked']) {
    services.conversation.input.requestDraftInitialization = () => status
    const result = await prefillDeliveryDraft('a', '新内容', 'keep')
    assert.deepEqual(result, { kind: 'result', result: status, openFailed: false })
  }
  assert.deepEqual(calls, ['release', 'release'])
})

test('只美化完整标签，保留原文、转义和多份引用顺序', () => {
  const first = buildContextRefLine({ ...reference, label: '组 & “选” <A> "B"' })
  const message = '问题 ' + first + ' 和 ' + fixed.serialized
  const a = matchReferenceText(message, 0)!
  assert.deepEqual(a.data, { text: first, display: '【组 & “选” <A> "B"】' })
  const b = matchReferenceText(message, a.end)!
  assert.equal(b.data.display, '【候选列表 3 只】')
  assert.equal(matchReferenceText(message, b.end), undefined)
  for (const text of ['普通提问', reference.refId, '<dailyscreen-context ref="123" />', first.slice(0, -2)]) {
    assert.equal(matchReferenceText(text, 0), undefined)
  }
})

test('范围摘要保留结束时间、投研依据和实际排序', () => {
  const summary = filtersText({ importDate: '2026-12-01', importDateEnd: '2026-12-28',
    states: ['later'], observation: 'all', sort: 'queue:asc' })!
  assert.match(summary, /2026-12-01 至 2026-12-28.*稍后处理.*队列顺序升序/)
  assert.doesNotMatch(summary, /later|all|queue/)
  assert.match(filtersText({ investment: { kind: 'result', id: 'a', version: 2,
    targetDate: '2026-12-28', adjust: { 天数: 3 }, conditions: { filters: { state: 'pending' } } } })!,
    /2026-12-28.*v2.*临时试算.*天数 3.*待归类/)
})
