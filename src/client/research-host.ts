import { BUILTIN_RESEARCH_METHODS, RESEARCH_DIRECTORY, type ResearchFileDescription } from '../contracts/research.ts'
import { describeResearchFile } from './api.ts'
import type { ReferenceAttachment } from './reference.tsx'

type Result<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

export interface ResearchFile extends Omit<ResearchFileDescription, 'modifiedAt'> {
  path: string
  modifiedAt: string | null
}

interface ResearchHost {
  workspaceFiles?: {
    list(sessionId: string, location: { path: string }, signal: AbortSignal): Promise<Result<{
      entries: Array<{ name: string; type: string }>; truncated: boolean
    }>>
  }
}

// 与 Host 的研究文件读写共用会话 header.cwd。仅向 DSH 文件接口传绝对路径。
function workspacePath(attachment: ReferenceAttachment, path: string): string {
  const sessions = attachment.host?.get?.('sessions') as {
    binding(id: string): { session: { getSnapshot(): { cwd?: string } } } | undefined
  } | undefined
  const cwd = attachment.sessionId && sessions?.binding(attachment.sessionId)?.session.getSnapshot().cwd
  if (!cwd) throw new Error('会话工作区尚未就绪，请稍后刷新。')
  return `${cwd.replace(/\\/g, '/').replace(/\/$/, '')}/${path}`
}

export async function listResearchFiles(attachment: ReferenceAttachment | null, signal: AbortSignal) {
  const sessionId = attachment?.sessionId
  const remote = attachment?.host?.get?.('remote') as ResearchHost | undefined
  if (!attachment || sessionId == null || remote?.workspaceFiles === undefined) {
    throw new Error('请在有工作区的 DSH 会话右栏查看成果文件。')
  }
  const files = remote.workspaceFiles
  const listing = await files.list(sessionId, { path: workspacePath(attachment, RESEARCH_DIRECTORY) }, signal)
  if (!listing.ok) {
    if (listing.error.code === 'workspace-file/not-found') return { items: [], truncated: false }
    if (listing.error.code === 'workspace-file/host-not-authorized') {
      throw new Error('当前会话无法访问本机工作区，请切换到本机会话查看研究成果。')
    }
    throw new Error(listing.error.message)
  }
  const entries = listing.value.entries.filter((entry) => entry.type === 'file' && /\.(md|html|docx|pdf)$/i.test(entry.name))
  const items: ResearchFile[] = []
  for (let offset = 0; offset < entries.length; offset += 8) {
    signal.throwIfAborted()
    items.push(...await Promise.all(entries.slice(offset, offset + 8).map(async ({ name }) => {
      const path = `${RESEARCH_DIRECTORY}/${name}`
      const data = await describeResearchFile(sessionId, path, signal).catch(() => null)
      return { path, ...(data ?? { title: name, stamp: null, modifiedAt: null }) }
    })))
  }
  return { items: items.sort((a, b) => (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '')), truncated: listing.value.truncated }
}

export function isBuiltinMethod(name: string): boolean {
  return BUILTIN_RESEARCH_METHODS.some((method) => method === name)
}

export function openResearchFile(attachment: ReferenceAttachment, path: string): void {
  const sidebar = attachment.host?.get?.('sidebarRight') as { openResource?(address: string): void } | undefined
  if (attachment.sessionId === null || sidebar?.openResource === undefined) throw new Error('宿主文件预览尚未就绪')
  // 项目 Skill 已经由 Host 返回绝对路径。
  const absolute = path.startsWith(`${RESEARCH_DIRECTORY}/`) ? workspacePath(attachment, path) : path
  const encoded = absolute.replace(/\\/g, '/').split('/').map((part) => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/')
  sidebar.openResource(`dsh-resource://file/session/${encodeURIComponent(attachment.sessionId)}/${encoded}`)
}
