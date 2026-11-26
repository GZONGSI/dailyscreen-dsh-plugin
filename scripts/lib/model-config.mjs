/**
 * 隔离宿主临时使用「当前桌面 profile 的模型配置与凭据」。
 *
 * 只读日用 `~/.dsh`（patch 与凭据），只写隔离 Home/Profile；用完由
 * `removeModelConfig` 还原隔离 Home 原有凭据并移除模型配置块。
 *
 * 调用前宿主必须已经停止：profile 补丁在宿主启动时读取。
 */
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const LIVE_HOME = path.join(os.homedir(), '.dsh')
export const LIVE_DESKTOP_PATCH = path.join(LIVE_HOME, 'profiles', 'desktop', 'cordis.patch.yml')
export const MODEL_BLOCK_IDS = new Set(['llm-pi-ai', 'agent-default-model'])
export const MODEL_BLOCK_LIST = [...MODEL_BLOCK_IDS]

function extractPatchBlocks(text) {
  const blocks = []
  let current = null
  for (const line of text.split(/\r?\n/)) {
    if (/^- id: /.test(line)) {
      if (current !== null) blocks.push(current)
      current = { id: line.replace(/^- id: /, '').trim(), lines: [line] }
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  if (current !== null) blocks.push(current)
  return blocks
}

/**
 * 把当前桌面 profile 的模型配置块与凭据复制进隔离 Home/Profile。
 * @param {{ home: string, profileDir: string, ok?: (message: string) => void }} options
 * @returns {{ blocks: string[], patchPath: string, credentials: string }}
 */
export function seedModelConfig({ home, profileDir, ok = () => {} }) {
  if (!existsSync(LIVE_DESKTOP_PATCH)) throw new Error(`找不到当前桌面 profile 的补丁：${LIVE_DESKTOP_PATCH}`)
  const liveCreds = path.join(LIVE_HOME, '.credentials.yaml')
  if (!existsSync(liveCreds)) throw new Error(`找不到当前凭据库：${liveCreds}`)
  const wanted = extractPatchBlocks(readFileSync(LIVE_DESKTOP_PATCH, 'utf8'))
    .filter((block) => MODEL_BLOCK_IDS.has(block.id))
  if (wanted.length !== MODEL_BLOCK_IDS.size) {
    throw new Error(`桌面 profile 缺少模型配置块：${MODEL_BLOCK_LIST.join('、')}`)
  }
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const current = readFileSync(patchPath, 'utf8')
  const header = current.split(/^- id: /m)[0].trimEnd()
  const kept = extractPatchBlocks(current).filter((block) => !MODEL_BLOCK_IDS.has(block.id))
  const text = [header, ...kept.map((block) => block.lines.join('\n')), ...wanted.map((block) => block.lines.join('\n'))]
    .filter((part) => part.trim() !== '')
    .join('\n') + '\n'
  writeFileSync(patchPath, text)
  // 只在隔离 Home 里临时放一份当前凭据；还原时用备份恢复隔离 Home 原有的凭据文件。
  const isolatedCreds = path.join(home, '.credentials.yaml')
  const backup = `${isolatedCreds}.dailyscreen-backup`
  if (existsSync(isolatedCreds) && !existsSync(backup)) copyFileSync(isolatedCreds, backup)
  copyFileSync(liveCreds, isolatedCreds)
  ok(`隔离 profile 已使用当前桌面 profile 的模型配置与凭据（${MODEL_BLOCK_LIST.join('、')}）`)
  return { blocks: MODEL_BLOCK_LIST, patchPath, credentials: isolatedCreds }
}

/**
 * 还原隔离 profile：移除模型配置块并恢复隔离 Home 原有凭据。
 * @param {{ home: string, profileDir: string, ok?: (message: string) => void }} options
 * @returns {{ restored: boolean, reason?: string }}
 */
export function removeModelConfig({ home, profileDir, ok = () => {} }) {
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const current = readFileSync(patchPath, 'utf8')
  const header = current.split(/^- id: /m)[0].trimEnd()
  const kept = extractPatchBlocks(current).filter((block) => !MODEL_BLOCK_IDS.has(block.id))
  const text = [header, ...kept.map((block) => block.lines.join('\n'))]
    .filter((part) => part.trim() !== '')
    .join('\n') + '\n'
  writeFileSync(patchPath, text)
  const isolatedCreds = path.join(home, '.credentials.yaml')
  const backup = `${isolatedCreds}.dailyscreen-backup`
  if (existsSync(backup)) {
    copyFileSync(backup, isolatedCreds)
    rmSync(backup, { force: true })
    ok('已从隔离 profile 移除模型配置并恢复隔离 Home 原有凭据')
    return { restored: true }
  }
  // 没有备份时（例如首次运行前就带着当前凭据做的核对）不能确定原状，保留文件但提示。
  ok(`隔离 Home 没有凭据备份；保留 ${isolatedCreds}，如需完全还原请自行删除`)
  return { restored: false, reason: '没有隔离 Home 凭据备份，保留当前文件' }
}
