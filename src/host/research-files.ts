import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { outcomeFormatOfPath, parseOutcomeMarker } from '../contracts/outcome.ts'
import { PROJECT_SKILL_DIRECTORY, RESEARCH_DIRECTORY, type ResearchFileDescription, type ResearchMethod, type ResearchTextFile } from '../contracts/research.ts'
import { HttpError } from './http.ts'
import { extractOutcomeText } from './outcome-files.ts'
import type { FsTargetLike, OutcomeWriteRequest, OutcomeWriterEnvironment } from './outcome-writer.ts'

export const RESEARCH_TEXT_LIMIT = 256 * 1024
const DESCRIBE_LIMIT = 1024 * 1024

function outcomeName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith(`${RESEARCH_DIRECTORY}/`)) return null
  const name = value.slice(RESEARCH_DIRECTORY.length + 1)
  return /^[^/\\:\u0000-\u001f]+\.(md|html|docx|pdf)$/i.test(name) ? name : null
}

async function checkWorkspacePath(cwd: string, path: string): Promise<void> {
  const root = await realpath(cwd)
  let target = join(root, path)
  for (;;) {
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (info !== null) {
      const location = relative(root, target)
      if (info.isSymbolicLink() || relative(target, await realpath(target)) !== '' ||
          location === '..' || location.startsWith(`..${sep}`) || isAbsolute(location)) {
        throw new HttpError(403, 'outside-workspace', '文件必须位于当前会话工作区内')
      }
      return
    }
    if (target === root) throw new HttpError(409, 'workspace-changed', '工作区已变更，请重新打开')
    target = dirname(target)
  }
}

// 宿主目录同时包含全局和项目 Skill。只接受当前项目的实际文件，不跟随指向其他目录的链接。
async function projectMethodPath(cwd: string, name: unknown, writing = false) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name)) return null
  const root = await realpath(cwd)
  if (!relative(await realpath(homedir()), root)) return null
  const path = join(root, PROJECT_SKILL_DIRECTORY, name, 'SKILL.md')
  let current = writing ? dirname(path) : path
  while (current !== root) {
    try {
      if (relative(current, await realpath(current)) !== '') return null
      break
    } catch (error) {
      if (!writing || (error as NodeJS.ErrnoException).code !== 'ENOENT') return null
      current = dirname(current)
    }
  }
  return path
}

export async function projectMethods(cwd: string, skills: ResearchMethod[], builtin: readonly ResearchMethod[] = []) {
  const items: ResearchMethod[] = []
  for (const skill of skills) {
    if (!skill.path || !isAbsolute(skill.path) || builtin.some(item => item.name === skill.name)) continue
    if (relative(join(cwd, PROJECT_SKILL_DIRECTORY, skill.name, 'SKILL.md'), skill.path)) continue
    if (await projectMethodPath(cwd, skill.name)) items.push(skill)
  }
  return items
}

function workspaceFs(env: OutcomeWriterEnvironment) {
  if (!env.fs) throw new HttpError(503, 'research-files-unavailable', '宿主文件服务尚未就绪')
  return env.fs
}

// 仅工作台文本操作使用单次工作区授权，不更改会话，也不向 Agent 工具暴露权限参数。
async function writeWorkbenchText(
  env: OutcomeWriterEnvironment, cwd: string, session: unknown, target: FsTargetLike,
  text: string, intent: NonNullable<OutcomeWriteRequest['intent']>,
) {
  const fs = workspaceFs(env)
  const policy = env.sandboxPolicy?.resolve({ session, mode: 'workspace-write' })
  if (policy?.mode !== 'workspace-write') throw new HttpError(503, 'sandbox-unavailable', '无法确认工作区写入权限')
  if (relative(await realpath(cwd), await realpath(policy.workspaceRoot)) !== '') {
    throw new HttpError(409, 'workspace-changed', '会话工作区已变更，请重新打开文件')
  }
  try {
    return await fs.writeText(target, text, intent, undefined, policy)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'FS_STALE_VERSION') throw new HttpError(409, 'research-file-changed', '文件已被修改，请重新打开后合并')
    if (code === 'FS_NOT_OBSERVED' || code === 'FS_ALREADY_EXISTS') {
      throw new HttpError(409, 'method-exists', '项目中已有同名方法，请打开现有方法编辑')
    }
    if (code === 'FS_SANDBOX_DENIED' || code === 'FS_PERMISSION_DENIED') {
      throw new HttpError(403, 'file-write-denied', '工作区文件不可写，请检查文件位置和目录权限')
    }
    throw new HttpError(409, 'file-write-failed', `保存 ${target.displayPath} 失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function accessResearchFile(
  env: OutcomeWriterEnvironment,
  cwd: string,
  session: unknown,
  request: Record<string, unknown>,
  method?: Pick<ResearchMethod, 'name' | 'path'>,
): Promise<ResearchTextFile> {
  if (request.action === 'copy-method') {
    if (!method || method.path !== undefined || method.name !== request.name) {
      throw new HttpError(400, 'invalid-input', '找不到该内置研究方法')
    }
    const name = method.name
    const localName = `${name}-local`
    if (!await projectMethodPath(cwd, localName, true)) throw new HttpError(403, 'outside-project', '请在独立项目工作区复制研究方法')
    const path = `${PROJECT_SKILL_DIRECTORY}/${localName}/SKILL.md`
    const source = await readFile(join(env.pluginRoot, 'skills', name, 'SKILL.md'), 'utf8')
    await checkWorkspacePath(cwd, path)
    const target = await workspaceFs(env).resolve(path, { cwd })
    await writeWorkbenchText(env, cwd, session, target, source.replace(/^name:.*$/m, `name: ${localName}`), { kind: 'createIfAbsent' })
    return accessResearchFile(env, cwd, session, { action: 'read-method', name: localName }, { name: localName, path: join(cwd, path) })
  }
  const methodPath = method?.path
  const isMethod = request.action === 'read-method' || request.action === 'save-method'
  const saving = request.action === 'save' || request.action === 'save-method'
  const path = isMethod ? methodPath : request.path
  if (isMethod && (!methodPath || relative(join(cwd, PROJECT_SKILL_DIRECTORY, String(request.name), 'SKILL.md'), methodPath) ||
      !await projectMethodPath(cwd, request.name))) {
    throw new HttpError(403, 'outside-project', '仅支持当前工作区的项目研究方法')
  }
  if (typeof path !== 'string' || (isMethod ? !isAbsolute(path) : !/\.(md|html)$/i.test(outcomeName(path) ?? ''))) {
    throw new HttpError(400, 'invalid-input', '请选择工作区研究文本或当前会话可用的 Skill 源文件')
  }
  if (!isMethod) await checkWorkspacePath(cwd, path)
  const fs = workspaceFs(env)
  const target = await fs.resolve(path, { cwd })
  const info = await fs.stat(target)
  if (info?.type !== 'file' || typeof info.version !== 'string') {
    throw new HttpError(404, 'research-file-not-found', '文件已移走或无法读取版本')
  }
  if (info.size !== undefined && info.size > RESEARCH_TEXT_LIMIT) throw new HttpError(413, 'file-too-large', '文本超过工作台编辑上限')
  let version = info.version
  if (saving) {
    const { text, version: editedVersion } = request
    if (typeof text !== 'string' || Buffer.byteLength(text) > RESEARCH_TEXT_LIMIT || typeof editedVersion !== 'string') {
      throw new HttpError(400, 'invalid-input', '保存需要原文件版本及不超过 256 KB 的文本')
    }
    if (version !== editedVersion || path !== request.path) throw new HttpError(409, 'research-file-changed', '文件已被修改，请重新打开后合并')
    const saved = await writeWorkbenchText(env, cwd, session, target, text, { kind: 'replaceIfVersion', version })
    if (saved.version === undefined) throw new HttpError(409, 'research-file-unconfirmed', '宿主没有返回本次写入版本，请重新打开核对内容')
    version = saved.version
  } else if (request.action !== 'read' && request.action !== 'read-method') {
    throw new HttpError(400, 'invalid-input', '无法识别文件操作')
  }
  const bytes = await fs.readBytes(target, undefined, RESEARCH_TEXT_LIMIT).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'FS_TOO_LARGE') throw new HttpError(413, 'file-too-large', '文本超过工作台编辑上限')
    throw error
  })
  if ((await fs.stat(target))?.version !== version) {
    throw new HttpError(409, 'research-file-changed', '读取期间文件已更新，请重新打开')
  }
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {
    throw new HttpError(415, 'file-not-text', '工作台可以编辑 UTF-8 文本')
  }
  return { path, version, text, ...(isMethod && typeof request.name === 'string' ? { methodName: request.name } : {}) }
}

export async function readWorkspaceOutcome(env: OutcomeWriterEnvironment, cwd: string, path: unknown, limit: number) {
  const name = outcomeName(path)
  if (!name || typeof path !== 'string' || !env.fs) throw new HttpError(400, 'invalid-input', '请选择工作区成果文件')
  await checkWorkspacePath(cwd, path)
  const target = await env.fs.resolve(path, { cwd })
  if ((await env.fs.stat(target))?.type !== 'file') throw new HttpError(404, 'not-found', '未找到成果文件')
  return { name, bytes: await env.fs.readBytes(target, undefined, limit) }
}

export async function describeResearchFile(
  env: OutcomeWriterEnvironment, cwd: string, path: unknown,
): Promise<ResearchFileDescription> {
  const name = outcomeName(path)
  if (typeof path !== 'string' || name === null) throw new HttpError(400, 'invalid-input', '请选择工作区成果文件')
  await checkWorkspacePath(cwd, path)
  const format = outcomeFormatOfPath(path)
  const fs = env.fs
  if (fs === undefined || format === null) throw new HttpError(503, 'research-files-unavailable', '宿主文件服务尚未就绪')
  const target = await fs.resolve(path, { cwd })
  const info = await lstat(fs.processPath(target))
  if (!info.isFile()) throw new HttpError(404, 'research-file-not-found', '文件已移走')
  let text = ''
  if (info.size <= DESCRIBE_LIMIT) {
    const bytes = await fs.readBytes(target, undefined, DESCRIBE_LIMIT)
    text = extractOutcomeText(format, bytes) ?? ''
  }
  const stamp = parseOutcomeMarker(text)
  return { modifiedAt: info.mtime.toISOString(), title: /^#\s+(.+)$/m.exec(text)?.[1] ?? stamp?.title ?? name, stamp }
}
