import { BUILTIN_RESEARCH_METHODS, RESEARCH_DIRECTORY, type ResearchFileDescription } from '../contracts/research.ts'
import { describeResearchFile } from './api.ts'
import type { ReferenceAttachment } from './reference.tsx'

type Result<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

export interface ResearchFile extends Omit<ResearchFileDescription, 'modifiedAt'> {
  path: string
  modifiedAt: string | null
}

export interface ResearchMethod {
  name: string
  description: string
  whenToUse?: string
  path?: string
}

interface ResearchHost {
  workspaceFiles?: {
    list(sessionId: string, path: string, signal: AbortSignal): Promise<Result<{
      entries: Array<{ name: string; type: string }>; truncated: boolean
    }>>
  }
  skills?: {
    list(request: { sessionId: string }, signal: AbortSignal): Promise<Result<{ skills: ResearchMethod[] }>>
  }
}

export async function listResearchFiles(attachment: ReferenceAttachment | null, signal: AbortSignal) {
  const sessionId = attachment?.sessionId
  const remote = attachment?.host?.get?.('remote') as ResearchHost | undefined
  if (sessionId == null || remote?.workspaceFiles === undefined) {
    throw new Error('请在有工作区的 DSH 会话右栏查看成果文件。')
  }
  const files = remote.workspaceFiles
  const listing = await files.list(sessionId, RESEARCH_DIRECTORY, signal)
  if (!listing.ok) {
    if (listing.error.code === 'workspace-file/not-found') return { items: [], truncated: false }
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

export async function listResearchMethods(attachment: ReferenceAttachment | null, signal: AbortSignal) {
  const sessionId = attachment?.sessionId
  const remote = attachment?.host?.get?.('remote') as ResearchHost | undefined
  if (sessionId == null || remote?.skills === undefined) throw new Error('请在 DSH 会话右栏查看可用的研究方法。')
  const result = await remote.skills.list({ sessionId }, signal)
  if (!result.ok) throw new Error(result.error.message)
  return result.value.skills.filter((skill) => isBuiltinMethod(skill.name) || skill.path !== undefined)
}

export function isBuiltinMethod(name: string): boolean {
  return BUILTIN_RESEARCH_METHODS.some((method) => method === name)
}

export function openResearchFile(attachment: ReferenceAttachment, path: string): void {
  const sidebar = attachment.host?.get?.('sidebarRight') as { openResource?(address: string): void } | undefined
  if (attachment.sessionId === null || sidebar?.openResource === undefined) throw new Error('宿主文件预览尚未就绪')
  const encoded = path.replace(/\\/g, '/').split('/').map((part) => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/')
  sidebar.openResource(`dsh-resource://file/session/${encodeURIComponent(attachment.sessionId)}/${encoded}`)
}
