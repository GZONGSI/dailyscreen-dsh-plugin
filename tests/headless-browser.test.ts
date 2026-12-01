/**
 * 验收浏览器收尾：CDP 断线或关闭请求无响应时，收尾仍要结束并删除临时资料目录。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

// @ts-expect-error -- 验收脚本是无类型 .mjs，测试只做运行时核对。
import { CdpConnection, closeHeadlessBrowser } from '../scripts/lib/headless-browser.mjs'

class FakeSocket extends EventTarget {
  sent: string[] = []

  send(payload: string): void {
    this.sent.push(payload)
  }

  close() {
    this.dispatchEvent(new Event('close'))
  }
}

test('CDP 断线时挂起的请求立即失败，不会无限等待 Browser.close', async () => {
  const socket = new FakeSocket()
  const cdp = new CdpConnection(socket)
  const pending = cdp.send('Browser.close')
  socket.dispatchEvent(new Event('close'))
  await assert.rejects(pending, /CDP 连接已关闭/)
  await assert.rejects(cdp.send('Browser.close'), /CDP 连接已关闭/)
})

test('关闭请求无响应时仍会结束收尾并删除临时资料目录', async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'dsh-headless-root-'))
  const profileDir = mkdtempSync(path.join(rootDir, 'profile-'))
  writeFileSync(path.join(profileDir, 'Preferences'), '{}')
  const browser = { exitCode: 0, signalCode: null, pid: 999_999 }
  const cdp = { send: () => new Promise(() => undefined), close: () => undefined }
  const started = Date.now()
  await closeHeadlessBrowser({ browser, cdp, profileDir, rootDir })
  assert.equal(existsSync(profileDir), false, '临时资料目录已删除')
  assert.ok(Date.now() - started < 10_000, '收尾在有限时间内结束')
})
