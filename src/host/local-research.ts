import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { outcomeFormatOfPath, parseOutcomeMarker, OUTCOME_EXTENSIONS } from '../contracts/outcome.ts'
import { LOCAL_RESEARCH_LIMIT, type LocalResearchFile, type ResearchKind } from '../contracts/research.ts'
import { HttpError } from './http.ts'
import { extractOutcomeText } from './outcome-files.ts'

const validId = /^[a-f0-9]{64}\.(md|html|docx|pdf)$/

// 旧版自动收录的单股方法已并入综合研究。仅隐藏原版快照，保留原件和修改过的版本。
const retiredMethodId = '869253e14bf124216cf6a74d098e841b25c4f381a778a9e5fa18398cd8162bba.md'

function directory(dataDir: string | null, kind: ResearchKind): string {
  if (!dataDir) throw new HttpError(503, 'storage-unavailable', '插件数据目录尚未就绪')
  return join(dataDir, kind === 'methods' ? 'research-methods' : 'research-files')
}

function preview(id: string, bytes: Uint8Array): string {
  const format = outcomeFormatOfPath(id)!
  let text = extractOutcomeText(format, bytes) ?? ''
  if (format === 'html') {
    text = text.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<\/(p|div|li|h[1-6]|tr)>|<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  }
  return text.replace(/DailyScreen-Outcome v\d+ [a-zA-Z0-9+/=]+/g, '').replace(/\n{3,}/g, '\n\n').trim()
}

async function metadata(root: string, id: string): Promise<LocalResearchFile> {
  return JSON.parse(await readFile(join(root, id, 'info.json'), 'utf8'))
}

export async function listLocalResearch(dataDir: string | null, kind: ResearchKind = 'files') {
  const root = directory(dataDir, kind)
  const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = await Promise.all(names
    .filter(name => validId.test(name) && !(kind === 'methods' && name === retiredMethodId))
    .map(id => metadata(root, id)))
  if (kind === 'methods') {
    for (const file of files) file.directory = join(root, file.id)
  }
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

export async function readLocalResearch(dataDir: string | null, id: string, kind: ResearchKind = 'files') {
  if (!validId.test(id)) throw new HttpError(400, 'invalid-id', '请选择本地成果')
  const root = directory(dataDir, kind)
  const info = await metadata(root, id)
  const bytes = await readFile(join(root, id, 'original.' + id.split('.')[1]))
  return { info, bytes, text: kind === 'methods' ? bytes.toString('utf8') : preview(id, bytes) }
}

// 内容与格式相同只保留一份。原件和目录信息一次发布，双端并发时沿用先完成的版本。
export async function storeLocalResearch(dataDir: string | null, path: string, bytes: Uint8Array, kind: ResearchKind = 'files') {
  const root = directory(dataDir, kind)
  const format = outcomeFormatOfPath(path)
  if (!format || /[\\/\x00-\x1f]/.test(path) || bytes.length === 0) throw new HttpError(400, 'invalid-file', '请选择非空的 MD、HTML、PDF 或 DOCX 文件')
  if (bytes.length > LOCAL_RESEARCH_LIMIT) throw new HttpError(413, 'file-too-large', '单份成果不能超过 8 MB')
  const ext = OUTCOME_EXTENSIONS[format]
  const id = createHash('sha256').update(bytes).digest('hex') + '.' + ext
  if (kind === 'methods' && format !== 'markdown') throw new HttpError(400, 'invalid-method', '研究方法仅支持 Markdown 文件')
  try { return await metadata(root, id) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let text = extractOutcomeText(format, bytes) ?? ''
  if (kind === 'methods') {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new HttpError(415, 'invalid-method', '请导入 UTF-8 编码的研究方法') }
    if (!text.trim()) throw new HttpError(400, 'invalid-method', '研究方法内容为空')
  }
  const stamp = kind === 'methods' ? null : parseOutcomeMarker(text)
  const title = typeof stamp?.title === 'string' ? stamp.title : /^#\s+(.+)$/m.exec(text)?.[1] || path
  const info: LocalResearchFile = { id, path, title, stamp, modifiedAt: new Date().toISOString() }
  if (kind === 'methods') {
    const meta = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? ''
    const name = /^name:[ \t]*(.+)$/m.exec(meta)?.[1]?.trim().replace(/^["']|["']$/g, '')
    const description = /^description:[ \t]*(.+)$/m.exec(meta)?.[1]?.trim().replace(/^["']|["']$/g, '')
    if (name) info.title = name
    if (description) info.description = description
  }
  await mkdir(root, { recursive: true })
  const temp = await mkdtemp(join(root, '.saving-'))
  try {
    await writeFile(join(temp, 'original.' + ext), bytes)
    await writeFile(join(temp, 'info.json'), JSON.stringify(info))
    await rename(temp, join(root, id))
    return info
  } catch (error) {
    await rm(temp, { recursive: true, force: true })
    if (['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return metadata(root, id)
    throw error
  }
}
