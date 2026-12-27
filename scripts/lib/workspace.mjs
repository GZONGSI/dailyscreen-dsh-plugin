/**
 * 隔离 DSH Home 的默认工作区切换、恢复与会话归属核对。
 *
 * Web/桌面 release 与 02 成果验收共用这一份实现；差异只在调用方给的 Home 与目录。
 * 切换后必须回读确认写入生效；会话创建后必须核对宿主已把它登记到同一工作区，
 * 然后才允许向模型发送写文件指令。恢复时若工作区已被宿主改成别的路径，不覆盖。
 *
 * @module lib/workspace
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { waitFor } from './isolation.mjs'

function workspaceFile(home) {
  return path.join(home, 'storages', 'workspace.json')
}

// 旧隔离 Home 首次启动 RC1 时会从 v2 升到 v3。只切换主目录，保留其他资源。
function mainDirectory(data, workspace) {
  if (!workspace) return null
  const directory = workspace.defaultEnvironmentId === undefined
    ? workspace
    : data.tables.environments?.[workspace.defaultEnvironmentId]?.resources?.[0]
  return typeof directory?.path === 'string' ? directory : null
}

function readWorkspaceData(file) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      // 宿主可能正在原子替换该文件：短暂重试，避免把半行当成损坏。
    }
  }
  throw new Error(`无法读取隔离工作区存储：${file}`)
}

/**
 * 把隔离 profile 的默认工作区临时指向隔离目录。
 *
 * @param {string} home 隔离 DSH Home
 * @param {string} workspaceDir 本轮隔离工作区
 * @param {{ title?: string }} [options]
 * @returns {{
 *   file: string, id: string, path: string, title: string | null, nextPath: string,
 * } | null} 无法切换（缺少默认工作区记录）时返回 null
 */
export function switchProfileWorkspace(home, workspaceDir, { title = 'release-session-workspace' } = {}) {
  const file = workspaceFile(home)
  if (!existsSync(file)) return null
  const original = readFileSync(file, 'utf8')
  const data = JSON.parse(original)
  const id = data?.global?.defaultWorkspaceId
  const workspace = id === undefined ? undefined : data?.tables?.workspaces?.[id]
  const directory = mainDirectory(data, workspace)
  if (typeof id !== 'string' || !directory) return null
  const record = {
    file,
    id,
    path: directory.path,
    title: typeof workspace.title === 'string' ? workspace.title : null,
    nextPath: path.resolve(workspaceDir),
  }
  directory.path = record.nextPath
  workspace.title = title
  const backup = `${file}.release-backup-${process.pid}`
  writeFileSync(backup, original, { flag: 'wx' })
  try {
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    const saved = readWorkspaceData(file)
    const written = mainDirectory(saved, saved.tables?.workspaces?.[id])
    if (typeof written?.path !== 'string' || path.resolve(written.path) !== record.nextPath) {
      throw new Error(`切换隔离工作区后回读不一致：${written?.path ?? '缺少记录'}`)
    }
    unlinkSync(backup)
  } catch (error) {
    try {
      renameSync(backup, file)
    } catch (rollback) {
      throw new AggregateError([error, rollback], `工作区切换及恢复失败，原配置保存在 ${backup}`)
    }
    throw error
  }
  return record
}

/**
 * 恢复切换前的工作区。只有当前仍指向本轮 nextPath 时才写回，避免覆盖宿主或用户的后续改动。
 *
 * @param {ReturnType<typeof switchProfileWorkspace>} record
 * @returns {{ restored: boolean, reason?: string }}
 */
export function restoreProfileWorkspace(record) {
  if (record === null) return { restored: false, reason: '没有临时切换工作区' }
  let data
  try {
    data = readWorkspaceData(record.file)
  } catch (error) {
    return { restored: false, reason: error instanceof Error ? error.message : String(error) }
  }
  const workspace = data?.tables?.workspaces?.[record.id]
  const directory = mainDirectory(data, workspace)
  if (!directory) return { restored: false, reason: '隔离 profile 里找不到原工作区主目录' }
  if (path.resolve(directory.path) !== path.resolve(record.nextPath)) {
    return { restored: false, reason: `工作区已被改成 ${directory.path}，不覆盖` }
  }
  directory.path = record.path
  if (record.title === null) delete workspace.title
  else workspace.title = record.title
  writeFileSync(record.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { restored: true }
}

/** 读默认工作区当前路径与会话登记；文件尚未写入或读取失败时返回 null。 */
export function workspaceSessionState(home, sessionId) {
  const file = workspaceFile(home)
  if (!existsSync(file)) return null
  let data
  try {
    data = readWorkspaceData(file)
  } catch {
    return null
  }
  const id = data?.global?.defaultWorkspaceId
  const workspace = id === undefined ? undefined : data?.tables?.workspaces?.[id]
  const directory = mainDirectory(data, workspace)
  if (typeof id !== 'string' || !directory) return null
  return {
    path: directory.path,
    listed: Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId),
  }
}

/**
 * 等到默认工作区确实是本轮隔离目录，且会话已登记在该工作区。
 *
 * 宿主的 `sessionIds` 可能在会话第一次真正创建时才写入，因此允许短轮询；
 * 超时返回 false，由调用方在发送写指令前中止。
 */
export async function waitForWorkspaceSession(home, workspaceDir, sessionId, timeoutMs = 30_000) {
  const wanted = path.resolve(workspaceDir)
  return waitFor(() => {
    const state = workspaceSessionState(home, sessionId)
    return state !== null && path.resolve(state.path) === wanted && state.listed
  }, timeoutMs, 250)
}
