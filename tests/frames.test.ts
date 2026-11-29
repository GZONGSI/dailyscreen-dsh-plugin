/**
 * 帧层测试：host 只在一个地方解析 worker 的 stdout，这里把这层的行为固定下来。
 */
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'

import { MAX_FRAME_BYTES } from '../src/contracts/protocol.ts'
import { FrameChannel, FrameReadError, parseFrameLine, writeFrame } from '../src/host/frames.ts'

test('握手帧带上协议版本、pid 与数据目录', () => {
  const frame = parseFrameLine(
    JSON.stringify({ type: 'ready', protocol: 2, instanceId: 'core-test', pid: 42, dataDir: '/tmp/ds', dbPath: '/tmp/ds/x.sqlite3', capabilities: ['read', 'execute'] }),
  )
  assert.ok('type' in frame && frame.type === 'ready')
  assert.equal(frame.protocol, 2)
  assert.equal(frame.instanceId, 'core-test')
  assert.equal(frame.pid, 42)
  assert.deepEqual(frame.capabilities, ['read', 'execute'])
})

test('握手帧保留可恢复连接身份与恢复标记', () => {
  const frame = parseFrameLine(
    JSON.stringify({
      type: 'ready',
      protocol: 2,
      instanceId: 'core-test',
      pid: 42,
      dataDir: '/tmp/ds',
      connectionId: 'conn-1',
      resumeToken: 'token-1',
      resumed: true,
    }),
  )
  assert.ok('type' in frame && frame.type === 'ready')
  assert.equal(frame.connectionId, 'conn-1')
  assert.equal(frame.resumeToken, 'token-1')
  assert.equal(frame.resumed, true)
})

test('响应帧区分成功与失败，并保留关联 id', () => {
  const ok = parseFrameLine(JSON.stringify({ id: 'a', ok: true, result: { receipts: 0 } }))
  assert.ok('ok' in ok)
  assert.equal(ok.ok, true)
  assert.equal(ok.id, 'a')

  const failed = parseFrameLine(JSON.stringify({ id: 'b', ok: false, error: { code: 'invalid-input', message: '缺少字段' } }))
  assert.ok('ok' in failed)
  assert.equal(failed.ok, false)
  if (failed.ok) return
  assert.equal(failed.error.code, 'invalid-input')
})

test('超长、非 JSON、缺字段的行都升级为帧层错误', () => {
  assert.throws(() => parseFrameLine('x'.repeat(MAX_FRAME_BYTES + 1)), FrameReadError)
  assert.throws(() => parseFrameLine('{'), FrameReadError)
  assert.throws(() => parseFrameLine('[]'), FrameReadError)
  assert.throws(() => parseFrameLine(JSON.stringify({ type: 'ready', protocol: 1 })), FrameReadError)
  assert.throws(() => parseFrameLine(JSON.stringify({ id: 'c' })), FrameReadError)
  assert.throws(() => parseFrameLine(JSON.stringify({ id: 'd', ok: true, result: 7 })), FrameReadError)
})

test('通道能处理被 chunk 切断的多字节字符，并按顺序派发', async () => {
  const stream = new PassThrough()
  const ready: string[] = []
  const responses: string[] = []
  new FrameChannel(stream, {
    onReady: (frame) => ready.push(`ready:${frame.pid}`),
    onResponse: (frame) => responses.push(frame.id),
    onViolation: (message) => assert.fail(`不该有违例：${message}`),
    onEnd: () => undefined,
  })

  const payload = Buffer.from(
    `${JSON.stringify({ type: 'ready', protocol: 2, instanceId: 'core-chunk', pid: 7, dataDir: '中文目录', dbPath: '', schemaVersion: 25, python: '3.14.6', runVersion: 'test', startedAt: '2026-11-28T00:00:00Z', capabilities: ['read', 'execute', 'receipt'] })}\n${JSON.stringify({ id: 'r1', ok: true, result: {} })}\n`,
    'utf8',
  )
  // 在第一个多字节字符中间切开，模拟真实管道分片。
  const cut = payload.indexOf(Buffer.from('中', 'utf8')) + 1
  stream.write(payload.subarray(0, cut))
  await new Promise((resolve) => setTimeout(resolve, 10))
  stream.write(payload.subarray(cut))
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.deepEqual(ready, ['ready:7'])
  assert.deepEqual(responses, ['r1'])
})

test('没有换行又超长的数据判定违例，空行被跳过', async () => {
  const stream = new PassThrough()
  const violations: string[] = []
  const responses: string[] = []
  const channel = new FrameChannel(stream, {
    onReady: () => undefined,
    onResponse: (frame) => responses.push(frame.id),
    onViolation: (message) => violations.push(message),
    onEnd: () => undefined,
  })

  stream.write('\n\n')
  stream.write(`${JSON.stringify({ id: 'ok-1', ok: true, result: {} })}\n`)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(responses, ['ok-1'])
  assert.deepEqual(violations, [])

  stream.write('y'.repeat(MAX_FRAME_BYTES + 8))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(violations.length, 1)
  channel.close()
})

test('写请求帧总是单行 JSON', () => {
  const stream = new PassThrough()
  const chunks: string[] = []
  stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')))
  writeFrame(stream, { id: 'x', method: 'read', kind: 'system.status' })
  const text = chunks.join('')
  assert.equal(text.endsWith('\n'), true)
  assert.equal(text.trim().split('\n').length, 1)
  assert.equal(JSON.parse(text.trim()).id, 'x')
})
