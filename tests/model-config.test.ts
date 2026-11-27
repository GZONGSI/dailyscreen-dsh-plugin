/**
 * `scripts/lib/model-config.mjs` 的恢复语义：seed 先备份隔离 profile 补丁原文与
 * 隔离 Home 凭据原状，remove 按原状还原；无法确认原状时返回 `restored:false`
 * 且不改动不确定的文件。
 *
 * 脚本不是 TS 项目的一部分，这里用运行时动态 import（非字面量 specifier）避免
 * 给 scripts 增加类型声明；`liveHome` 由测试注入临时目录，绝不动日用 `~/.dsh`。
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

interface SeedOptions {
  home: string
  profileDir: string
  liveHome?: string
  livePatch?: string | null
  ok?: (message: string) => void
}

interface SeedResult {
  blocks: string[]
  patchPath: string
  credentials: string
  patchBackup: string
  credentialsExisted: boolean
}

interface RemoveOptions {
  home: string
  profileDir: string
  ok?: (message: string) => void
}

interface RemoveResult {
  restored: boolean
  reason?: string
}

interface ModelConfigModule {
  seedModelConfig(options: SeedOptions): SeedResult
  removeModelConfig(options: RemoveOptions): RemoveResult
}

const moduleSpecifier = new URL('../scripts/lib/model-config.mjs', import.meta.url).href
const modelConfig = (await import(moduleSpecifier)) as unknown as ModelConfigModule

const ORIGINAL_PATCH = '# 隔离 profile 原有补丁\n- id: local-theme\n  theme: light\n- id: local-extra\n  enabled: true\n'
const LIVE_PATCH = '# 桌面 profile\n- id: desktop-theme\n  theme: dark\n- id: llm-pi-ai\n  provider: pi-ai\n  model: deepseek\n- id: agent-default-model\n  model: deepseek\n'
const LIVE_CREDENTIALS = 'provider: pi-ai\napiKey: live-desktop-secret\n'
const ISOLATED_CREDENTIALS = 'apiKey: isolated-original\n'

interface Fixture {
  root: string
  home: string
  profileDir: string
  patchPath: string
  credsPath: string
  liveHome: string
  livePatch: string
}

function makeFixture(t: { after(fn: () => void): void }): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ds-model-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const liveHome = path.join(root, 'live-home')
  const livePatch = path.join(liveHome, 'profiles', 'desktop', 'cordis.patch.yml')
  mkdirSync(path.dirname(livePatch), { recursive: true })
  writeFileSync(livePatch, LIVE_PATCH)
  writeFileSync(path.join(liveHome, '.credentials.yaml'), LIVE_CREDENTIALS)

  const home = path.join(root, 'isolated-home')
  const profileDir = path.join(home, 'profiles', 'test')
  mkdirSync(profileDir, { recursive: true })
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchPath, ORIGINAL_PATCH)
  return {
    root,
    home,
    profileDir,
    patchPath,
    credsPath: path.join(home, '.credentials.yaml'),
    liveHome,
    livePatch,
  }
}

function backupOf(file: string): string {
  return `${file}.dailyscreen-backup`
}

function absentMarkerOf(file: string): string {
  return `${file}.dailyscreen-absent`
}

test('模型配置写入后的失败会恢复原补丁与凭据', (t) => {
  const fixture = makeFixture(t)
  writeFileSync(fixture.credsPath, ISOLATED_CREDENTIALS)

  assert.throws(() => modelConfig.seedModelConfig({
    home: fixture.home,
    profileDir: fixture.profileDir,
    liveHome: fixture.liveHome,
    ok: () => { throw new Error('模拟初始化失败') },
  }), /模拟初始化失败/)

  assert.equal(readFileSync(fixture.patchPath, 'utf8'), ORIGINAL_PATCH)
  assert.equal(readFileSync(fixture.credsPath, 'utf8'), ISOLATED_CREDENTIALS)
  assert.equal(existsSync(backupOf(fixture.patchPath)), false)
  assert.equal(existsSync(backupOf(fixture.credsPath)), false)
})

test('空模板补丁以 [] 结束时 seed 生成可解析的条目列表，remove 按原文还原', (t) => {
  const fixture = makeFixture(t)
  const template = '# 模板补丁注释\n[]\n'
  writeFileSync(fixture.patchPath, template)
  modelConfig.seedModelConfig({
    home: fixture.home,
    profileDir: fixture.profileDir,
    liveHome: fixture.liveHome,
    ok: () => {},
  })
  const seeded = readFileSync(fixture.patchPath, 'utf8')
  assert.doesNotMatch(seeded, /^\[\]$/m, 'seed 后不能再留独占一行的空数组标记')
  assert.match(seeded, /^# 模板补丁注释$/m)
  assert.match(seeded, /^- id: llm-pi-ai$/m)
  assert.match(seeded, /^- id: agent-default-model$/m)
  // 最小 YAML 形状：每个顶层条目都以 `- id:` 开头，条目之间没有残留的空数组行。
  const topLevel = seeded.split(/\r?\n/).filter((line) => line.startsWith('- id: ') || line.trim() === '[]')
  assert.deepEqual(topLevel, ['- id: llm-pi-ai', '- id: agent-default-model'])

  const restored = modelConfig.removeModelConfig({ home: fixture.home, profileDir: fixture.profileDir, ok: () => {} })
  assert.equal(restored.restored, true)
  assert.equal(readFileSync(fixture.patchPath, 'utf8'), template)
})

test('seed 备份原补丁；remove 按原文整文件恢复并还原原有凭据', (t) => {
  const fixture = makeFixture(t)
  writeFileSync(fixture.credsPath, ISOLATED_CREDENTIALS)
  const messages: string[] = []

  const seeded = modelConfig.seedModelConfig({ home: fixture.home, profileDir: fixture.profileDir, liveHome: fixture.liveHome, ok: (line) => messages.push(line) })
  assert.equal(seeded.credentialsExisted, true)
  assert.equal(seeded.patchBackup, backupOf(fixture.patchPath))
  assert.ok(existsSync(backupOf(fixture.patchPath)), 'seed 必须留下原补丁备份')
  assert.ok(existsSync(backupOf(fixture.credsPath)), '原本有凭据时必须留下内容备份')
  assert.ok(!existsSync(absentMarkerOf(fixture.credsPath)), '原本有凭据时不应该留“无凭据”标记')

  const seededPatch = readFileSync(fixture.patchPath, 'utf8')
  assert.match(seededPatch, /- id: llm-pi-ai/)
  assert.match(seededPatch, /- id: agent-default-model/)
  assert.match(seededPatch, /- id: local-theme/, '原有非模型块仍需保留')
  assert.equal(readFileSync(fixture.credsPath, 'utf8'), LIVE_CREDENTIALS, 'seed 后隔离 Home 使用桌面凭据')
  assert.equal(readFileSync(backupOf(fixture.credsPath), 'utf8'), ISOLATED_CREDENTIALS)
  assert.deepEqual(seeded.blocks, ['llm-pi-ai', 'agent-default-model'])

  const restored = modelConfig.removeModelConfig({ home: fixture.home, profileDir: fixture.profileDir, ok: (line) => messages.push(line) })
  assert.deepEqual(restored, { restored: true })
  assert.equal(readFileSync(fixture.patchPath, 'utf8'), ORIGINAL_PATCH, 'remove 必须按备份还原补丁原文，而不是删除模型块')
  assert.equal(readFileSync(fixture.credsPath, 'utf8'), ISOLATED_CREDENTIALS, 'remove 必须还原隔离 Home 原有凭据')
  assert.ok(!existsSync(backupOf(fixture.patchPath)), '恢复后清理补丁备份')
  assert.ok(!existsSync(backupOf(fixture.credsPath)), '恢复后清理凭据备份')
  assert.match(messages.at(-1) ?? '', /已还原/)
})

test('原本没有凭据时 seed 留缺失标记；remove 删除 seed 写入的桌面凭据', (t) => {
  const fixture = makeFixture(t)
  assert.ok(!existsSync(fixture.credsPath))

  const seeded = modelConfig.seedModelConfig({ home: fixture.home, profileDir: fixture.profileDir, liveHome: fixture.liveHome })
  assert.equal(seeded.credentialsExisted, false)
  assert.ok(existsSync(absentMarkerOf(fixture.credsPath)), '原本无凭据时必须留下“无凭据”标记')
  assert.equal(readFileSync(fixture.credsPath, 'utf8'), LIVE_CREDENTIALS)

  const restored = modelConfig.removeModelConfig({ home: fixture.home, profileDir: fixture.profileDir })
  assert.deepEqual(restored, { restored: true })
  assert.ok(!existsSync(fixture.credsPath), '原本没有凭据时 remove 必须删掉复制的桌面凭据')
  assert.ok(!existsSync(absentMarkerOf(fixture.credsPath)), '恢复后清理缺失标记')
  assert.equal(readFileSync(fixture.patchPath, 'utf8'), ORIGINAL_PATCH)
})

test('没有备份时 remove 返回 restored:false，且不改动补丁与凭据文件', (t) => {
  const fixture = makeFixture(t)
  const result = modelConfig.removeModelConfig({ home: fixture.home, profileDir: fixture.profileDir })
  assert.equal(result.restored, false)
  assert.match(result.reason ?? '', /补丁备份/)
  assert.match(result.reason ?? '', /凭据备份/)
  assert.equal(readFileSync(fixture.patchPath, 'utf8'), ORIGINAL_PATCH, '没有补丁备份时不能凭猜测删除模型块')
  assert.ok(!existsSync(fixture.credsPath), '没有凭据备份/标记时不能删除无法确认来源的文件')
  assert.ok(!existsSync(backupOf(fixture.patchPath)))
  assert.ok(!existsSync(backupOf(fixture.credsPath)))
})

test('补丁备份缺失时 remove 报 restored:false 并保留当前补丁内容', (t) => {
  const fixture = makeFixture(t)
  writeFileSync(fixture.credsPath, ISOLATED_CREDENTIALS)
  modelConfig.seedModelConfig({ home: fixture.home, profileDir: fixture.profileDir, liveHome: fixture.liveHome })
  const seededPatch = readFileSync(fixture.patchPath, 'utf8')
  rmSync(backupOf(fixture.patchPath), { force: true })

  const result = modelConfig.removeModelConfig({ home: fixture.home, profileDir: fixture.profileDir })
  assert.equal(result.restored, false)
  assert.match(result.reason ?? '', /缺少原 profile 补丁备份/)
  assert.equal(readFileSync(fixture.patchPath, 'utf8'), seededPatch, '缺备份时补丁保持原样，不能被“删块”改写')
  // 凭据部分有备份，独立还原；但整体仍报未完全恢复。
  assert.equal(readFileSync(fixture.credsPath, 'utf8'), ISOLATED_CREDENTIALS)
  assert.ok(!existsSync(backupOf(fixture.credsPath)))
})

test('重复 seed 直接报错且不覆盖已有备份', (t) => {
  const fixture = makeFixture(t)
  writeFileSync(fixture.credsPath, ISOLATED_CREDENTIALS)
  modelConfig.seedModelConfig({ home: fixture.home, profileDir: fixture.profileDir, liveHome: fixture.liveHome })
  const patchBackup = readFileSync(backupOf(fixture.patchPath), 'utf8')
  const credsBackup = readFileSync(backupOf(fixture.credsPath), 'utf8')

  assert.throws(
    () => modelConfig.seedModelConfig({ home: fixture.home, profileDir: fixture.profileDir, liveHome: fixture.liveHome }),
    /已有未还原的补丁备份/,
  )
  assert.equal(readFileSync(backupOf(fixture.patchPath), 'utf8'), patchBackup, '不允许覆盖原补丁备份')
  assert.equal(readFileSync(backupOf(fixture.credsPath), 'utf8'), credsBackup, '不允许覆盖原凭据备份')
})
