/**
 * 工单 06 隔离 Web 验收：在固定行情样本上走真实 HTTP 入口。
 *
 * 只通过插件同源路由生成状态：更新固定样本 → 统计入口固定输入 → 预览/完整数据 →
 * 多快照并存 → 交给会话并模拟原生发送绑定 → 起一个第二会话做精确续谈。界面渲染由
 * `verifyWorkbench` 的成果页步骤核对；成果采用由 `research-integration.mjs` 的
 * 真实 Host 适配器探针覆盖（HTTP 路由不接受自报 Agent 身份）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { requestJson, waitFor } from './isolation.mjs'

const API = '/dailyscreen/api'

/** 与行情固定样本一致的节假日集合；数据日与交易日历必须用同一份。 */
const RESEARCH_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-23', '2026-04-06', '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-09-25', '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06',
  '2026-10-07', '2026-10-08', '2026-11-26',
])

function tradeDays(start, end) {
  const days = []
  const cursor = new Date(`${start}T00:00:00Z`)
  const last = new Date(`${end}T00:00:00Z`)
  while (cursor <= last) {
    const iso = cursor.toISOString().slice(0, 10)
    const weekday = cursor.getUTCDay()
    if (weekday >= 1 && weekday <= 5 && !RESEARCH_HOLIDAYS.has(iso)) days.push(iso)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

function monthCalendar(year, month) {
  const days = []
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  for (let day = 1; day <= last; day += 1) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const weekday = new Date(`${iso}T00:00:00Z`).getUTCDay()
    if (weekday >= 1 && weekday <= 5 && !RESEARCH_HOLIDAYS.has(iso)) days.push(iso)
  }
  return days
}

//: 有意在 600000.SH 的 2026-11-10 留一个缺口：固定输入必须如实记录缺失。
const GAP = { securityId: '600000.SH', date: '2026-11-10' }
const TARGET_END = '2026-11-13'
const CAPTURE_START = '2026-09-01'

/** 在隔离根里生成研究固定样本，并返回宿主脚本要设置的环境变量值。 */
export function prepareResearchFixture(devRoot) {
  const target = path.join(devRoot, 'market-fixture-research.json')
  writeResearchFixture(target)
  return target
}

/** 把一次研究/共享知识验收的标识写进对应的 `.local/acceptance/06|07/`，供工单引用。 */
export function writeResearchReport({ root, kind, pluginVersion, hostVersion, fixture, research, knowledge }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const ticket = knowledge === undefined ? '06' : '07'
  const directory = path.join(root, '.local', 'acceptance', ticket, `${kind}-${stamp}`)
  mkdirSync(directory, { recursive: true })
  const file = path.join(directory, `${kind}-${ticket === '06' ? 'research' : 'knowledge'}-report.json`)
  writeFileSync(
    file,
    `${JSON.stringify({ at: new Date().toISOString(), plugin: pluginVersion, host: hostVersion, fixture, research, ...(knowledge === undefined ? {} : { knowledge }) }, null, 2)}\n`,
    'utf8',
  )
  return file
}

/**
 * 工单 07 的只读入口核对：共享知识/方法路由在全新数据目录里如实给出空列表，
 * 缺条目与参数错误可定位。写入/采用需要已委派会话，由真实 Host 适配器探针与
 * Python 领域测试覆盖（隔离 Web 宿主没有模型凭据，不能伪造 Agent 身份）。
 */
export async function verifyKnowledge({ origin, cookie, label, reporter }) {
  const { assert } = reporter
  const list = await api(origin, cookie, `${API}/research/knowledge`)
  assert(list.status === 200, `${label}：共享知识/方法列表可读（HTTP ${list.status}）`)
  assert(Array.isArray(list.body?.items), `${label}：共享知识/方法列表返回 items 数组`)
  assert(list.body?.total === 0, `${label}：全新数据目录没有共享条目（实际 ${list.body?.total}）`)
  assert(
    typeof list.body?.nextStep === 'string' && list.body.nextStep.length > 0,
    `${label}：空列表说明下一步`,
  )
  const filtered = await api(origin, cookie, `${API}/research/knowledge?kind=method&includeDisabled=true`)
  assert(filtered.status === 200, `${label}：按方法/含停用筛选可读（HTTP ${filtered.status}）`)
  const missing = await api(origin, cookie, `${API}/research/knowledge/item?kind=method&name=missing`)
  assert(missing.status === 404, `${label}：不存在的共享方法返回 404（实际 HTTP ${missing.status}）`)
  assert(missing.body?.error?.code === 'knowledge-not-found', `${label}：缺失条目错误码可定位`)
  const badKind = await api(origin, cookie, `${API}/research/knowledge?kind=skill`)
  assert(badKind.status === 400, `${label}：不支持的 kind 返回 400（实际 HTTP ${badKind.status}）`)
  return { total: list.body?.total ?? 0, missingCode: missing.body?.error?.code ?? null }
}

/**
 * 生成随包固定样本同形的行情夹具。
 * @param {string} target 写入路径（必须位于隔离根内）
 */
export function writeResearchFixture(target) {
  const days = tradeDays('2026-01-05', TARGET_END)
  const series = {}
  for (const [position, securityId] of ['000001.SZ', '600000.SH'].entries()) {
    const bars = []
    for (const [index, day] of days.entries()) {
      if (securityId === GAP.securityId && day === GAP.date) continue
      const close = Number((10 + position + index * 0.01).toFixed(2))
      bars.push({
        date: day,
        open: Number((close - 0.05).toFixed(2)),
        high: Number((close + 0.1).toFixed(2)),
        low: Number((close - 0.1).toFixed(2)),
        close,
        volumeLots: 1000 + index,
        amountYuan: 1_000_000 + index * 1000,
      })
    }
    series[securityId] = {
      source: 'tdx.raw+sina.qfq-factor',
      bars,
      factors: [{ date: '2016-01-01', factor: 1.0 }, { date: '2026-06-01', factor: 2.0 }],
      turnover: days
        .filter((day) => day >= '2026-09-01')
        .map((day, index) => ({ date: day, pct: Number((1 + (index % 10) * 0.1).toFixed(2)) })),
    }
  }
  const calendarMonths = {}
  for (let month = 1; month <= 11; month += 1) {
    calendarMonths[`2026-${String(month).padStart(2, '0')}`] = monthCalendar(2026, month)
  }
  const directory = path.dirname(target)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    target,
    `${JSON.stringify({ source: 'fixture.market', series, calendarMonths, suspensions: [] }, null, 2)}\n`,
    'utf8',
  )
  return target
}

async function api(origin, cookie, route, init) {
  return requestJson(origin, route, init, cookie)
}

/**
 * 隔离 Web 宿主的研究主路径。
 * @param {{ origin: string, cookie: string, label: string, reporter: { assert(condition: boolean, message: string): boolean } }} options
 */
export async function verifyResearch({ origin, cookie, label, reporter, runKey = 'verify' }) {
  const { assert } = reporter
  const sessionId = `session-research-${runKey}`
  const nativeMessageId = `native-research-${runKey}`
  const execute = async (requestId, name, input) => {
    const response = await api(origin, cookie, `${API}/execute`, {
      method: 'POST',
      body: JSON.stringify({ requestId, command: { name, input } }),
    })
    return response
  }
  const read = async (kind, query = '') => api(origin, cookie, `${API}/${kind}${query}`)

  // 1. 固定样本更新：只更新研究要用的两只，不联网。
  const refreshed = await execute(`research-refresh-${Date.now()}`, 'market.refresh', {
    mode: 'new',
    securityIds: ['000001.SZ', '600000.SH'],
  })
  assert(refreshed.status === 200 && refreshed.body?.ok === true, `${label}：固定样本行情更新已受理（HTTP ${refreshed.status}）`)
  const runId = refreshed.body?.result?.runId ?? refreshed.body?.result?.run?.runId
  const finished = await waitFor(async () => {
    const update = await read('market/update', `?runId=${encodeURIComponent(runId ?? '')}`)
    return ['success', 'partial', 'failed', 'cancelled'].includes(update.body?.run?.status)
  }, 60_000, 500)
  assert(finished === true, `${label}：固定样本更新已结束（run ${runId}）`)

  // 2. 统计入口固定输入：缺口、单位、复权与来源。
  const captureRequestId = `research-capture-${Date.now()}`
  const captured = await execute(captureRequestId, 'research.capture', {
    securities: [{ securityId: '000001.SZ' }, { securityId: '600000.SH' }],
    start: CAPTURE_START,
    end: TARGET_END,
    label: '研究验收 · 2 只',
  })
  assert(captured.status === 200 && captured.body?.status === 'committed', `${label}：固定输入提交成功（HTTP ${captured.status}）`)
  const snapshot = captured.body?.result
  assert(typeof snapshot?.snapshotId === 'string', `${label}：固定输入返回快照 id（${snapshot?.snapshotId ?? '缺失'}）`)
  assert(snapshot.coverage?.missingDays === 1, `${label}：固定输入如实记录 1 个缺失交易日（${snapshot.coverage?.missingDays}）`)
  assert(snapshot.coverage.missingDates?.includes(GAP.date), `${label}：缺失日期是 ${GAP.date}`)
  assert(snapshot.units?.price === '元' && snapshot.adjust === 'qfq', `${label}：单位与前复权口径写入快照`)
  assert(snapshot.securities?.every((item) => item.source === 'tdx.raw+sina.qfq-factor'), `${label}：来源与序列版本写入快照`)
  assert(snapshot.dataPreview?.truncated === true, `${label}：快照摘要声明预览已截断`)

  // 3. 同身份重放读回同一快照；同身份换内容返回 request-conflict。
  const replay = await execute(captureRequestId, 'research.capture', {
    securities: [{ securityId: '000001.SZ' }, { securityId: '600000.SH' }],
    start: CAPTURE_START,
    end: TARGET_END,
    label: '研究验收 · 2 只',
  })
  assert(replay.body?.status === 'replayed' && replay.body?.result?.snapshotId === snapshot.snapshotId, `${label}：同身份重放不重复固定（${replay.body?.status}）`)
  const conflict = await execute(captureRequestId, 'research.capture', {
    securities: [{ securityId: '000001.SZ' }],
    start: CAPTURE_START,
    end: TARGET_END,
    label: '研究验收 · 换内容',
  })
  assert(conflict.status === 409, `${label}：同身份换内容返回 request-conflict（HTTP ${conflict.status}）`)

  // 4. 摘要、预览与完整数据。
  const detail = await read('research/snapshot', `?snapshotId=${snapshot.snapshotId}`)
  assert(detail.status === 200, `${label}：固定输入摘要可读（HTTP ${detail.status}）`)
  const preview = detail.body?.securities?.[0]?.preview
  const securityId = detail.body?.securities?.[0]?.securityId
  assert(preview?.truncated === true && preview.bars.length === 8, `${label}：预览显示最近 8 根并声明截断（${preview?.bars.length}）`)
  assert(preview.totalBars > preview.bars.length, `${label}：预览行数小于完整数据总量（${preview.bars.length}/${preview.totalBars}）`)
  const fullBars = []
  let offset = 0
  for (;;) {
    const page = await read(
      'research/snapshot/data',
      `?snapshotId=${snapshot.snapshotId}&securityId=${encodeURIComponent(securityId)}&offset=${offset}&limit=25`,
    )
    assert(page.status === 200, `${label}：完整数据分页可读（HTTP ${page.status}）`)
    fullBars.push(...(page.body?.bars ?? []))
    offset += page.body?.bars?.length ?? 0
    if (page.body?.more !== true) break
  }
  assert(fullBars.length === preview.totalBars, `${label}：分页读满完整数据（${fullBars.length}/${preview.totalBars}）`)
  assert(fullBars.at(-1)?.date === TARGET_END, `${label}：完整数据末根是目标交易日（${fullBars.at(-1)?.date}）`)

  // 5. 交付快照并模拟原生发送绑定；工具白名单由此输入引用决定。
  const delivered = await execute(`research-deliver-${Date.now()}`, 'collaboration.deliver', {
    sessionId: sessionId,
    scope: {
      kind: 'securities',
      label: snapshot.label,
      securities: snapshot.securities.map((item) => ({ securityId: item.securityId, code: item.code, name: item.name })),
      filters: null,
      groupId: null,
    },
    reference: {
      source: 'research-snapshot',
      applied: null,
      securityCount: snapshot.securities.length,
      securities: snapshot.securities.map((item) => ({ securityId: item.securityId, code: item.code, name: item.name })),
      snapshot: { snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt },
    },
    label: snapshot.label,
  })
  assert(delivered.status === 200, `${label}：固定输入交给会话（HTTP ${delivered.status}）`)
  const draftText = delivered.body?.result?.delivery?.draftText ?? ''
  assert(draftText.includes(`固定输入：${snapshot.snapshotId}`), `${label}：交付草稿带固定输入引用`)
  assert(draftText.includes('范围：固定输入'), `${label}：交付草稿的范围说法是固定输入`)
  const token = delivered.body?.result?.delivery?.token
  assert(/^dsi_[0-9a-f]{16}$/.test(token ?? ''), `${label}：交付返回固定依据标记（${token}）`)
  const bound = await execute(`research-bind-${Date.now()}`, 'collaboration.input.bind', {
    sessionId: sessionId,
    nativeMessageId,
    token,
  })
  assert(bound.status === 200, `${label}：模拟原生发送绑定输入（HTTP ${bound.status}）`)
  const inputId = bound.body?.result?.input?.inputId
  const references = await read('collaboration/session', `?sessionId=${encodeURIComponent(sessionId)}`)
  assert(
    references.body?.inputs?.[0]?.reference?.snapshot?.snapshotId === snapshot.snapshotId,
    `${label}：输入依据固定同一快照`,
  )

  // 6. 第二份固定输入与第二会话：用于成果/选区/续谈的真实 HTTP 身份。
  const second = await execute(`research-capture-second-${Date.now()}`, 'research.capture', {
    securities: [{ securityId: '000001.SZ' }],
    start: '2026-10-01',
    end: TARGET_END,
    label: '研究验收 · 单只',
  })
  const secondSnapshot = second.body?.result
  assert(typeof secondSnapshot?.snapshotId === 'string' && secondSnapshot.snapshotId !== snapshot.snapshotId, `${label}：可并存第二份固定输入`)
  const list = await read('research/snapshots')
  assert(
    list.body?.items?.some((item) => item.snapshotId === snapshot.snapshotId)
      && list.body.items.some((item) => item.snapshotId === secondSnapshot.snapshotId),
    `${label}：固定输入列表同时列出两份快照`,
  )

  return {
    snapshotId: snapshot.snapshotId,
    secondSnapshotId: secondSnapshot.snapshotId,
    missingDate: GAP.date,
    previewBars: preview.bars.length,
    totalBars: preview.totalBars,
    fullBars: fullBars.length,
    inputId,
    sessionId,
  }
}
