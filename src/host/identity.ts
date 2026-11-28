/**
 * 宿主与 Profile 身份：每个 DSH Profile 一条稳定身份，用于跨端隔离浏览位置、
 * 协作会话归属与连接恢复。
 *
 * 优先使用宿主注入的 `profileContext.dir`（锁定版 DSH 提供）；测试与旧宿主
 * 退回 `DSH_HOME` + `DSH_PROFILE`。两者都没有时用数据目录与进程号兜底，
 * 此时重开无法恢复同一浏览位置，但同一宿主进程内仍能工作。
 * @module host/identity
 */

import { createHash } from 'node:crypto'
import path from 'node:path'

import type { HostIdentity } from '../contracts/protocol.ts'

/** 宿主 `profileContext` 中本插件实际使用的字段。 */
export interface ProfileContextLike {
  name?: unknown
  dir?: unknown
  home?: unknown
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

/**
 * 解析本端稳定身份。
 *
 * `profileKey` 是跨重启稳定的 Profile 身份；`hostKey` 就是该 Profile，同一
 * Profile 的主区与右栏共用浏览位置，不同 DSH Home/Profile 各自独立。
 */
export function resolveHostIdentity(input: {
  profile?: unknown
  env?: NodeJS.ProcessEnv
  dataDir?: string
  pid?: number
}): HostIdentity {
  const env = input.env ?? process.env
  const profile = input.profile !== null && typeof input.profile === 'object'
    ? (input.profile as ProfileContextLike)
    : {}
  const profileDir = text(profile.dir)
  const profileName = text(profile.name)
  const home = text(profile.home) ?? text(env.DSH_HOME)
  const fallback = text(env.DSH_PROFILE) ?? (input.dataDir === undefined ? `pid-${input.pid ?? process.pid}` : path.resolve(input.dataDir))
  const source = profileDir ?? `${home ?? ''}\u0000${profileName ?? fallback}`
  const profileKey = `profile-${digest(source)}`
  return {
    hostKey: profileKey,
    profileKey,
    label: profileName ?? (profileDir === null ? 'default' : path.basename(profileDir)),
  }
}

/** 从一个未知的宿主服务对象里读取 Profile 字段；形状不对时返回空对象。 */
export function readProfileContext(value: unknown): ProfileContextLike {
  if (value === null || typeof value !== 'object') return {}
  const record = value as Record<string, unknown>
  const profile: ProfileContextLike = {}
  if (typeof record.name === 'string') profile.name = record.name
  if (typeof record.dir === 'string') profile.dir = record.dir
  if (typeof record.home === 'string') profile.home = record.home
  return profile
}
