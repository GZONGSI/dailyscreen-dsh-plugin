import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
// @ts-expect-error -- 隔离验收脚本没有类型声明。
import { restoreProfileWorkspace, switchProfileWorkspace, workspaceSessionState } from '../scripts/lib/workspace.mjs'

test('隔离工作区跨 v2 → v3 恢复主目录，保留其他目录和新会话', t => {
  const home = mkdtempSync(path.join(tmpdir(), 'dailyscreen-workspace-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(path.join(home, 'storages'))
  const file = path.join(home, 'storages', 'workspace.json')
  const original = path.join(home, 'original')
  const target = path.join(home, 'target')
  const other = path.join(home, 'other')
  const save = (tables: object) => writeFileSync(file, JSON.stringify({ global: { defaultWorkspaceId: 'w' }, tables }))
  const read = () => JSON.parse(readFileSync(file, 'utf8')).tables
  save({ workspaces: { w: { path: original, title: '原工作区' } } })
  const backup = switchProfileWorkspace(home, target)
  assert.equal(read().workspaces.w.path, target)
  save({
    workspaces: { w: { defaultEnvironmentId: 'e', sessionIds: ['s'] } },
    environments: { e: { resources: [{ kind: 'dir', path: target }, { kind: 'dir', path: other }] } },
  })
  assert.deepEqual(workspaceSessionState(home, 's'), { path: target, listed: true })
  assert.equal(restoreProfileWorkspace(backup).restored, true)
  assert.deepEqual(read().workspaces.w, { defaultEnvironmentId: 'e', sessionIds: ['s'], title: '原工作区' })
  assert.equal(workspaceSessionState(home, 's').path, original)
  const next = switchProfileWorkspace(home, target)
  assert.equal(workspaceSessionState(home, 's').path, target)
  switchProfileWorkspace(home, path.join(home, 'changed'))
  assert.equal(restoreProfileWorkspace(next).restored, false)
  assert.equal(workspaceSessionState(home, 's').path, path.join(home, 'changed'))
  assert.equal(read().environments.e.resources[1].path, other)
})
