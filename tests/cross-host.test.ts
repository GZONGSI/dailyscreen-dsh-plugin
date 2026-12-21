/**
 * 工单 02：宿主身份、待核对操作与恢复入口。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import type { PendingOperationsResponse } from '../src/contracts/api.ts'
import { CoreClientError } from '../src/host/core-client.ts'
import { resolveHostIdentity, readProfileContext } from '../src/host/identity.ts'
import { PendingStore } from '../src/host/pending-store.ts'
import { createApiHandler } from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dailyscreen-cross-host-'))
  return dir
}

test('升级清理共享目录下各 Profile 的旧草稿记录，保留正式导入待核对记录', () => {
  const dir = tempDir()
  try {
    const profile = path.join(dir, 'pending', 'host-old')
    mkdirSync(profile, { recursive: true })
    const seed = (requestId: string, commandName: string, suffix = ''): string => {
      const key = createHash('sha256').update(requestId).digest('hex').slice(0, 32)
      const file = path.join(profile, key + '.json' + suffix)
      writeFileSync(file, JSON.stringify({
        requestId, commandName, input: { body: '000001' }, hostKey: 'host-old',
        label: '旧宿主', createdAt: '2026-12-10', updatedAt: '2026-12-10',
      }))
      return file
    }
    const retired = ['deliver', 'hold', 'resume', 'conflict.choose', 'conflict.commit']
      .map(name => seed('old-' + name, 'collaboration.' + name))
    const draft = seed('old-draft', 'import.draft.write')
    const handoff = seed('old-handoff', 'import.draft.handoff')
    const apply = seed('old-apply', 'import.draft.apply', '.123.tmp')
    const formal = seed('formal-import', 'import.submit')

    new PendingStore({ dataDir: dir, hostKey: 'host-current', label: '当前宿主' })

    for (const file of retired) assert.equal(existsSync(file), false)
    const web = new PendingStore({ dataDir: dir, hostKey: 'web', label: 'Web' })
    web.record('new-hold', { name: 'collaboration.hold', input: { sessionId: 's', reason: '本人暂停' } })
    new PendingStore({ dataDir: dir, hostKey: 'desktop', label: '桌面端' })
    assert.equal(web.list()[0]?.requestId, 'new-hold')
    assert.equal(existsSync(draft), false)
    assert.equal(existsSync(handoff), false)
    assert.equal(existsSync(apply), false)
    assert.equal(existsSync(formal), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('同一 Profile 目录得到稳定身份，不同 Home/Profile 各自独立', () => {
  const web = resolveHostIdentity({
    profile: { name: 'web', dir: 'C:\\Users\\u\\.dsh\\profiles\\web', home: 'C:\\Users\\u\\.dsh' },
  })
  const same = resolveHostIdentity({
    profile: { name: 'web', dir: 'C:\\Users\\u\\.dsh\\profiles\\web', home: 'C:\\Users\\u\\.dsh' },
  })
  const desktop = resolveHostIdentity({
    profile: { name: 'desktop', dir: 'C:\\Users\\u\\.dsh\\profiles\\desktop', home: 'C:\\Users\\u\\.dsh' },
  })
  const otherHome = resolveHostIdentity({
    profile: { name: 'web', dir: 'D:\\test\\.dsh\\profiles\\web', home: 'D:\\test\\.dsh' },
  })
  assert.equal(web.hostKey, same.hostKey)
  assert.equal(web.profileKey, same.profileKey)
  assert.notEqual(web.hostKey, desktop.hostKey)
  assert.notEqual(web.hostKey, otherHome.hostKey)
  assert.equal(web.label, 'web')
})

test('没有 profileContext 时退回 DSH_HOME/DSH_PROFILE，且不泄漏绝对路径', () => {
  const identity = resolveHostIdentity({
    env: { DSH_HOME: 'C:\\Users\\u\\.dsh', DSH_PROFILE: 'web' },
  })
  assert.match(identity.profileKey, /^profile-[0-9a-f]{24}$/)
  assert.ok(!identity.label.includes('C:\\'))
  assert.deepEqual(readProfileContext({ name: 'web', dir: '/p', home: '/h', extra: 1 }), {
    name: 'web',
    dir: '/p',
    home: '/h',
  })
})

test('待核对操作按 requestId 落盘、读回并清理，requestId 不变成路径', () => {
  const dir = tempDir()
  try {
    const store = new PendingStore({ dataDir: dir, hostKey: 'host-a', label: 'Web' })
    store.record('../../escape', { name: 'candidate.act', input: { action: 'later', items: [] } })
    store.record('req-2', { name: 'note.create', input: { securityId: '000001.SZ', body: 'hi' } })
    const items = store.list()
    assert.equal(items.length, 2)
    assert.deepEqual(
      items.map((item) => item.requestId).sort(),
      ['../../escape', 'req-2'],
    )
    assert.equal(store.get('../../escape')?.commandName, 'candidate.act')
    // 文件名是 requestId 的摘要，目录里没有可穿越的路径。
    for (const name of readdirSync(path.join(dir, 'pending', 'host-a'))) {
      assert.match(name, /^[0-9a-f]{32}\.json$/)
    }
    store.remove('req-2')
    assert.equal(store.get('req-2'), null)
    assert.equal(store.list().length, 1)

    // 同一 requestId 换载荷时保留第一次发送的内容：Core 按指纹拒绝，重试仍用原身份。
    store.record('same-id', { name: 'note.create', input: { securityId: '000001.SZ', body: 'first' } })
    store.record('same-id', { name: 'note.create', input: { securityId: '000001.SZ', body: 'changed' } })
    assert.equal(store.get('same-id')?.input.body, 'first')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET /pending 与重试、清理路由把待核对操作交给面板', async () => {
  const items: PendingOperationsResponse['items'] = [
    {
      requestId: 'req-1',
      commandName: 'candidate.act',
      input: { action: 'later', items: [] },
      hostKey: 'profile-a',
      label: 'Web',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      status: 'unknown',
      known: false,
    },
  ]
  const retried: string[] = []
  const dismissed: string[] = []
  const acked: string[] = []
  const runtime = {
    pendingOperations: async () => items,
    retryPending: async (requestId: string) => {
      retried.push(requestId)
      if (requestId === 'missing') {
        throw new CoreClientError('pending-not-found', '没有这条待核对操作')
      }
      return { ok: true, requestId, status: 'committed', receipt: null, result: {} }
    },
    dismissPending: async (requestId: string) => { dismissed.push(requestId) },
    ackPending: async (requestId: string) => { acked.push(requestId) },
  } as unknown as PluginRuntime

  const handler = createApiHandler(runtime, () => undefined)
  let server: Server | null = null
  try {
    server = createServer((req, res) => {
      void handler(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500)
          res.end()
        }
      })
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const listed = await fetch(`${origin}/dailyscreen/api/pending`)
    assert.equal(listed.status, 200)
    assert.deepEqual((await listed.json() as PendingOperationsResponse).items[0]?.requestId, 'req-1')

    const retry = await fetch(`${origin}/dailyscreen/api/pending/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-1' }),
    })
    assert.equal(retry.status, 200)
    assert.deepEqual(retried, ['req-1'])

    const dismiss = await fetch(`${origin}/dailyscreen/api/pending/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-1' }),
    })
    assert.equal(dismiss.status, 200)
    assert.deepEqual(dismissed, ['req-1'])

    const ack = await fetch(`${origin}/dailyscreen/api/pending/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-1' }),
    })
    assert.equal(ack.status, 200)
    assert.deepEqual(acked, ['req-1'])

    const missing = await fetch(`${origin}/dailyscreen/api/pending/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(missing.status, 400)
  } finally {
    await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
  }
})
