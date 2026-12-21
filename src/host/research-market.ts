import { access, mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HttpError } from './http.ts'

/** 两端共享数据目录。只用一个关闭标志，独立于定时及导入补取配置。 */
export async function researchMarketEnabled(directory: string | null, enable?: boolean): Promise<boolean> {
  if (!directory) throw new HttpError(503, 'storage-unavailable', '插件数据目录尚未就绪')
  const flag = join(directory, 'ai-market.disabled')
  if (enable === false) {
    await mkdir(directory, { recursive: true })
    await writeFile(flag, '')
    return false
  }
  try {
    if (enable) await unlink(flag)
    else await access(flag)
    return enable === true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}
