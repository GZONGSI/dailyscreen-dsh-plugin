/**
 * 隔离宿主临时使用「当前桌面 profile 的模型配置与凭据」。
 *
 * 只读日用 `~/.dsh`（patch 与凭据），只写隔离 Home/Profile。seed 之前先备份隔离
 * profile 的 `cordis.patch.yml` 原文，并记录隔离 Home `.credentials.yaml` 原本是否存在
 * （存在则备份内容，不存在则留 marker）；`removeModelConfig` 按这两份原状还原，
 * 不允许把“复制的桌面凭据”留在隔离 Home 里冒充原有文件。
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

/** 隔离 profile 补丁原文的备份后缀（与补丁同目录）。 */
export const PATCH_BACKUP_SUFFIX = '.dailyscreen-backup'
/** 隔离 Home 原有凭据内容的备份后缀。 */
export const CREDENTIALS_BACKUP_SUFFIX = '.dailyscreen-backup'
/** 隔离 Home 原本没有凭据时留下的标记后缀；有它才允许 remove 删除 seed 写入的文件。 */
export const CREDENTIALS_ABSENT_SUFFIX = '.dailyscreen-absent'

function desktopPatchFor(liveHome) {
  return path.join(liveHome, 'profiles', 'desktop', 'cordis.patch.yml')
}

/** 隔离 profile 补丁原文备份路径。 */
export function patchBackupPath(profileDir) {
  return `${path.join(profileDir, 'cordis.patch.yml')}${PATCH_BACKUP_SUFFIX}`
}

/** 隔离 Home 凭据的备份/缺失标记路径。 */
export function credentialsBackupPath(home) {
  return `${path.join(home, '.credentials.yaml')}${CREDENTIALS_BACKUP_SUFFIX}`
}

export function credentialsAbsentMarkerPath(home) {
  return `${path.join(home, '.credentials.yaml')}${CREDENTIALS_ABSENT_SUFFIX}`
}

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
 * 把当前桌面 profile 的模型配置块与凭据临时复制进隔离 Home/Profile。
 *
 * 备份先于写入：隔离 profile 的补丁原文写入 `cordis.patch.yml.dailyscreen-backup`；
 * 隔离 Home 原本有凭据时备份内容，原本没有时写 `.dailyscreen-absent` 标记。
 * 任一备份/标记已存在说明上一轮没有收尾：直接报错，绝不覆盖原备份。
 *
 * @param {{
 *   home: string, profileDir: string,
 *   liveHome?: string, livePatch?: string | null,
 *   ok?: (message: string) => void,
 * }} options
 * @returns {{
 *   blocks: string[], patchPath: string, credentials: string,
 *   patchBackup: string, credentialsExisted: boolean,
 * }}
 */
export function seedModelConfig({ home, profileDir, liveHome = LIVE_HOME, livePatch = null, ok = () => {} }) {
  const livePatchFile = livePatch ?? desktopPatchFor(liveHome)
  if (!existsSync(livePatchFile)) throw new Error(`找不到当前桌面 profile 的补丁：${livePatchFile}`)
  const liveCreds = path.join(liveHome, '.credentials.yaml')
  if (!existsSync(liveCreds)) throw new Error(`找不到当前凭据库：${liveCreds}`)

  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const patchBackup = patchBackupPath(profileDir)
  const isolatedCreds = path.join(home, '.credentials.yaml')
  const credsBackup = credentialsBackupPath(home)
  const credsMarker = credentialsAbsentMarkerPath(home)
  if (existsSync(patchBackup)) {
    throw new Error(
      `隔离 profile 已有未还原的补丁备份：${patchBackup}。`
      + '先运行 `node scripts/isolated-host.mjs unmodel` 还原（或手工恢复后删除备份），不能覆盖原备份。',
    )
  }
  if (existsSync(credsBackup) || existsSync(credsMarker)) {
    const found = existsSync(credsBackup) ? credsBackup : credsMarker
    throw new Error(
      `隔离 Home 已有未还原的凭据备份/缺失标记：${found}。`
      + '先运行 `node scripts/isolated-host.mjs unmodel` 还原（或手工恢复后删除），不能覆盖原备份。',
    )
  }

  const wanted = extractPatchBlocks(readFileSync(livePatchFile, 'utf8'))
    .filter((block) => MODEL_BLOCK_IDS.has(block.id))
  if (wanted.length !== MODEL_BLOCK_IDS.size) {
    throw new Error(`桌面 profile 缺少模型配置块：${MODEL_BLOCK_LIST.join('、')}`)
  }
  const original = readFileSync(patchPath, 'utf8')
  // 空模板补丁以 `[]` 结束；在它后面直接追加 `- id:` 会变成非法 YAML。
  // 保留模板注释，去掉独占一行的空数组标记后再拼接模型块。
  const header = original
    .split(/^- id: /m)[0]
    .trimEnd()
    .replace(/(^|\r?\n)\[\]\s*$/, '')
    .trimEnd()
  const kept = extractPatchBlocks(original).filter((block) => !MODEL_BLOCK_IDS.has(block.id))
  const text = [header, ...kept.map((block) => block.lines.join('\n')), ...wanted.map((block) => block.lines.join('\n'))]
    .filter((part) => part.trim() !== '')
    .join('\n') + '\n'
  // 先留原文备份，再写模型块；收尾按备份整文件恢复，不靠“删块”猜原状。
  const credentialsExisted = existsSync(isolatedCreds)
  const credentialsBackup = credentialsExisted ? credsBackup : credsMarker
  try {
    writeFileSync(patchBackup, original)
    if (credentialsExisted) {
      copyFileSync(isolatedCreds, credsBackup)
    } else {
      writeFileSync(
        credsMarker,
        `${JSON.stringify({ credentialsExisted: false, seededAt: new Date().toISOString(), liveHome }, null, 2)}\n`,
      )
    }
  } catch (error) {
    rmSync(credentialsBackup, { force: true })
    rmSync(patchBackup, { force: true })
    throw error
  }
  try {
    writeFileSync(patchPath, text)
    copyFileSync(liveCreds, isolatedCreds)
    ok(`隔离 profile 已临时使用当前桌面 profile 的模型配置与凭据（${MODEL_BLOCK_LIST.join('、')}；原补丁与凭据已备份，收尾用 unmodel 还原）`)
  } catch (error) {
    try {
      removeModelConfig({ home, profileDir })
    } catch (rollback) {
      throw new AggregateError([error, rollback], '初始化模型配置失败，原配置尚未完全恢复')
    }
    throw error
  }
  return { blocks: MODEL_BLOCK_LIST, patchPath, credentials: isolatedCreds, patchBackup, credentialsExisted }
}

/**
 * 按 seed 留下的原状备份还原隔离 profile 与隔离 Home。
 *
 * - 补丁：有备份就写回原文并删除备份；没有备份不猜原状，补丁文件保持不动。
 * - 凭据：原本有凭据→用备份恢复；原本没有→删除 seed 写入的文件；两者都无→保留文件不删。
 * - 只有两者都确认恢复才返回 `{restored:true}`；否则返回 `{restored:false, reason}`，
 *   绝不删除无法确认来源的文件。
 *
 * @param {{ home: string, profileDir: string, ok?: (message: string) => void }} options
 * @returns {{ restored: boolean, reason?: string }}
 */
export function removeModelConfig({ home, profileDir, ok = () => {} }) {
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const patchBackup = patchBackupPath(profileDir)
  const isolatedCreds = path.join(home, '.credentials.yaml')
  const credsBackup = credentialsBackupPath(home)
  const credsMarker = credentialsAbsentMarkerPath(home)
  const problems = []

  let patchRestored = false
  if (existsSync(patchBackup)) {
    copyFileSync(patchBackup, patchPath)
    rmSync(patchBackup, { force: true })
    patchRestored = true
  } else {
    problems.push(`缺少原 profile 补丁备份 ${patchBackup}，无法确认原状；未改动 ${patchPath}`)
  }

  let credentialsRestored = false
  const hasCredsBackup = existsSync(credsBackup)
  const hasAbsentMarker = existsSync(credsMarker)
  if (hasCredsBackup && hasAbsentMarker) {
    problems.push(`隔离 Home 同时存在凭据备份与“原本无凭据”标记，无法确认原状；未改动 ${isolatedCreds}`)
  } else if (hasCredsBackup) {
    copyFileSync(credsBackup, isolatedCreds)
    rmSync(credsBackup, { force: true })
    credentialsRestored = true
  } else if (hasAbsentMarker) {
    // 原本就没有凭据：seed 写入的桌面凭据必须删掉，不能留在隔离 Home 里。
    rmSync(isolatedCreds, { force: true })
    rmSync(credsMarker, { force: true })
    credentialsRestored = true
  } else {
    problems.push(`缺少隔离 Home 凭据备份或“原本无凭据”标记，无法确认原状；未删除 ${isolatedCreds}`)
  }

  const restored = patchRestored && credentialsRestored
  if (restored) {
    ok('已还原隔离 profile 补丁原文并恢复隔离 Home 原有凭据（复制的桌面凭据已移除或还原）')
    return { restored: true }
  }
  const reason = problems.join('；')
  ok(`模型配置未能完整还原：${reason}`)
  return { restored: false, reason }
}
