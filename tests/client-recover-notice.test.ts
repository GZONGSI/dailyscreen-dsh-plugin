/**
 * 维护入口提示：服务端可能「已恢复响应/继任实例接管」而根本没有终止进程。
 * 客户端提示必须跟随真实状态，不能一律显示「已终止」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { StatusPayload, WorkerRuntime } from '../src/contracts/api.ts'
import { recoverNotice } from '../src/client/api.ts'

function status(worker: Partial<WorkerRuntime>): StatusPayload {
  return {
    plugin: { name: 'dailyscreen-dsh-plugin', version: '0.9.0-core.2' },
    ready: true,
    now: '2026-11-28T00:00:00.000Z',
    isolation: { hostPid: 1, dshHome: null, dataDir: null },
    python: { executable: null, source: 'missing', checks: [] },
    worker: { phase: 'ready', restartCount: 0, stderrTail: [], ...worker },
    protocol: 2,
    runtime: {
      hostVersion: '0.9.0-core.2',
      preparedVersion: '0.9.0-core.2',
      currentVersion: null,
      launch: null,
      versions: [],
      maintenance: null,
      shared: { marketAuto: null, confirmed: false, values: [], decisionRequired: false, claims: [] },
      legacyLock: false,
      problem: null,
    },
  }
}

const before = { instanceId: 'core-old', pid: 100 }

test('恢复响应时提示未终止，而不是谎报已终止', () => {
  const notice = recoverNotice(before, status({
    phase: 'ready',
    instanceId: 'core-old',
    pid: 100,
  }))
  assert.match(notice, /已恢复响应/)
  assert.match(notice, /未终止任何进程/)
  assert.doesNotMatch(notice, /已按实例/)
})

test('继任实例接管时提示旧实例已退出、未终止', () => {
  const notice = recoverNotice(before, status({
    phase: 'ready',
    instanceId: 'core-new',
    pid: 200,
  }))
  assert.match(notice, /旧实例已退出/)
  assert.match(notice, /core-new/)
  assert.match(notice, /未终止任何进程/)
})

test('真正终止成功时提示已终止旧 PID', () => {
  const notice = recoverNotice(before, status({ phase: 'stopped' }))
  assert.match(notice, /已按实例 core-old 终止 pid 100/)
})

test('维护没有推进时提示当前状态，不谎报终止', () => {
  const notice = recoverNotice(before, status({
    phase: 'failed',
    code: 'core-unresponsive',
  }))
  assert.match(notice, /未终止进程/)
  assert.match(notice, /core-unresponsive/)
  assert.doesNotMatch(notice, /已按实例/)
})
