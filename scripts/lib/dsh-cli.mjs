/**
 * 隔离实例上的 DSH CLI 操作：建 profile、装/卸插件、读 profile、取宿主版本。
 *
 * Web 与桌面两个核对脚本共用这一份；差异（Home、profile 名、env）由参数注入。
 * 规则：插件包必须是 `.local/pkgs` 里打好的 tarball——用仓库目录装会掩盖打包问题。
 *
 * 包管理优先使用同版本官方桌面 CLI 自带的 pnpm，避开本机 PATH 上的 pnpm 12 崩溃。
 * 给候选包使用带摘要的文件名，让包管理器重新解析变化后的 tarball。
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { assertInsideDev, dshCliEntry } from './isolation.mjs'
import { asarHas, readAsarText } from '../asar-index.mjs'

/** 带摘要的包名：`<base>-<12 位十六进制>.tgz`。用于把「同版本的其他构建」和别的版本区分开。 */
const stampedPattern = (base) => new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{12}\\.tgz$`)

/**
 * 仍被 Profile 指向的 tarball。
 *
 * `.local/pkgs` 是隔离实例和日用 Profile 共用的包目录：日用 Profile 的 `package.json`
 * 里就是这些 `file:` 路径。清理同版本旧构建时不能把还在被引用的包删掉，
 * 否则日用 Profile 下次重装会指向不存在的文件（tarball 摘要随打包时间变化，删了就复现不出来）。
 */
function referencedTarballs(packageName, ...homes) {
  const referenced = new Set()
  for (const home of homes) {
    if (typeof home !== 'string' || home === '') continue
    const profilesDir = path.join(home, 'profiles')
    if (!existsSync(profilesDir)) continue
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifest = path.join(profilesDir, entry.name, 'package.json')
      if (!existsSync(manifest)) continue
      try {
        const specifier = JSON.parse(readFileSync(manifest, 'utf8'))?.dependencies?.[packageName]
        if (typeof specifier === 'string' && specifier.startsWith('file:')) {
          referenced.add(path.resolve(specifier.slice(5)))
        }
      } catch {
        // 读不了或格式不对的 Profile 不参与判断，别让它挡住收尾。
      }
    }
  }
  return referenced
}

export function desktopInstallRoot() {
  return process.env.DAILYSCREEN_DESKTOP_ROOT ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness')
}

function bundledPluginCli(dshVersion) {
  if (process.platform !== 'win32') return null
  const root = desktopInstallRoot()
  const executable = path.join(root, 'DeepSeek Harness.exe')
  const asar = path.join(root, 'resources', 'app.asar')
  const innerEntry = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
  if (!existsSync(executable) || !existsSync(asar) || !asarHas(asar, innerEntry)) return null
  if (JSON.parse(readAsarText(asar, 'dsh/package.json')).version !== dshVersion) return null
  // 按已锁定版本的 resources/runtime/cli/bin/dsh.cmd 调用，保留独立参数和环境。
  return { executable, entry: path.join(asar, innerEntry) }
}

/**
 * @param {object} options
 * @param {string} options.root 仓库根
 * @param {string} options.devRoot 隔离运行根
 * @param {string} options.dshVersion 锁定的官方 DSH 版本
 * @param {string} options.home 隔离 DSH_HOME
 * @param {string} options.profile profile 名
 * @param {() => NodeJS.ProcessEnv} options.env 运行 CLI 用的环境
 * @param {string} options.packagesDir tarball 目录
 * @param {string} options.packageName 包名
 * @param {string} options.version 包版本
 */
export function createDshCli({ root, devRoot, dshVersion, home, profile, env, packagesDir, packageName, version }) {
  if (!/^[\w-][\w.-]*$/.test(profile)) throw new Error(`隔离 profile 名称不合法：${profile}`)
  const cliEntry = dshCliEntry()
  const profileDir = path.join(home, 'profiles', profile)
  const profileManifest = path.join(profileDir, 'package.json')
  const modules = path.join(profileDir, 'node_modules')
  const destination = path.join(modules, packageName)
  const tarball = path.join(packagesDir, `${packageName}-${version}.tgz`)

  function assertProfilePaths() {
    const realDevRoot = path.resolve(realpathSync(root), path.relative(root, devRoot))
    for (const target of [devRoot, home, path.dirname(profileDir), profileDir, profileManifest, modules, destination]) {
      assertInsideDev(devRoot, target, '隔离安装路径')
      if (existsSync(target)) assertInsideDev(realDevRoot, realpathSync(target), '隔离安装路径')
    }
  }

  function runDsh(args) {
    const bundled = args[0] === 'plugin' ? bundledPluginCli(dshVersion) : null
    if (bundled === null && !existsSync(cliEntry)) {
      throw new Error(`找不到 dsh CLI 入口：${cliEntry}；可设置 DAILYSCREEN_DSH_ENTRY 指向 lib/bin.js`)
    }
    const command = bundled === null ? [cliEntry, ...args] : ['--expose-internals', bundled.entry, ...args]
    const childEnv = env()
    if (bundled !== null) childEnv.ELECTRON_RUN_AS_NODE = '1'
    if (args[0] === 'plugin') {
      const launcher = bundled === null ? 'npm dsh（PATH 中的 pnpm）' : `DSH ${dshVersion} 自带插件管理器与 pnpm`
      console.log(`通过 ${launcher} 执行 plugin ${args[3]}`)
    }
    const result = spawnSync(bundled?.executable ?? process.execPath, command, {
      cwd: root,
      env: childEnv,
      encoding: 'utf8',
      timeout: 180_000,
    })
    if (result.error) throw new Error(`无法运行 dsh：${result.error.message}`)
    if (result.status !== 0) {
      throw new Error(
        `dsh ${args.join(' ')} 退出码 ${String(result.status)}\n${(result.stdout ?? '').trim()}\n${(result.stderr ?? '').trim()}`,
      )
    }
    return result
  }

  function hostVersion() {
    const result = runDsh(['--version'])
    return (result.stdout ?? '').trim() || (result.stderr ?? '').trim()
  }

  function readProfile() {
    if (!existsSync(profileManifest)) return null
    return JSON.parse(readFileSync(profileManifest, 'utf8'))
  }

  /** 建（或复用）以 web 模板为基础的隔离 profile。 */
  function ensureProfile() {
    assertProfilePaths()
    mkdirSync(home, { recursive: true })
    if (existsSync(profileManifest)) {
      console.log(`复用已有隔离 profile：${profileDir}`)
      return false
    }
    console.log(`创建隔离 profile ${profile}（模板 web）：${profileDir}`)
    // 该命令用模板重建 profile 并打印合成配置后退出，不会常驻。
    runDsh(['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
    return true
  }

  function requireTarball() {
    if (!existsSync(tarball)) {
      throw new Error(`缺少插件包：${tarball}；请先运行 pnpm run pack:plugin（核对只认真实打包产物）`)
    }
    return tarball
  }

  /**
   * 把 tarball 复制成带内容摘要的文件名；同一版本的其他构建会被清掉。
   * 只有 specifier 变了，pnpm 才会重新解析并复制新代码。
   */
  function stampedTarball(source, { reuse } = {}) {
    const content = readFileSync(source)
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 12)
    const base = path.basename(source, '.tgz')
    const stamped = path.join(packagesDir, `${base}-${digest}.tgz`)
    const matches = () => existsSync(stamped) && content.equals(readFileSync(stamped))
    if (!matches()) {
      // 双端可能同时首次写入。先写完本次计算摘要的字节，再在同目录原子替换。
      const temporary = `${stamped}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, content)
        renameSync(temporary, stamped)
      } catch (error) {
        // Windows 下另一端可能已经发布并打开了目标包。
        if (!matches()) throw error
      } finally {
        rmSync(temporary, { force: true })
      }
    }
    // 双端并行使用同一个包，避免在另一端装包期间轮换旧包。
    if (reuse) return stamped
    // 只清理同一版本的其他构建：`<base>-<12 位摘要>.tgz`。
    // 不能按前缀删——`…core.14` 的前缀也命中 `…core.14-b-<摘要>.tgz`，
    // 那是另一个版本（派生候选）的包，可能是日用 Profile 正在用的。
    // 仍被 Profile 指向的文件一律跳过，删了日用 Profile 就指向不存在的包。
    const pattern = stampedPattern(base)
    const referenced = referencedTarballs(packageName, path.join(homedir(), '.dsh'), home)
    for (const entry of readdirSync(packagesDir)) {
      if (entry === path.basename(stamped) || !pattern.test(entry)) continue
      const candidate = path.resolve(packagesDir, entry)
      if (referenced.has(candidate)) {
        console.log(`保留仍被 Profile 引用的包：${entry}`)
        continue
      }
      rmSync(candidate, { force: true })
    }
    return stamped
  }

  /** 安装指定 tarball（基线或候选）；不逐文件校验，调用方决定是否校验。 */
  function installTarball(sourceTarball, { verify = false, reuse = false } = {}) {
    assertProfilePaths()
    if (!existsSync(sourceTarball)) throw new Error(`缺少插件包：${sourceTarball}`)
    const stamped = stampedTarball(sourceTarball, { reuse })
    if (readProfile()?.dependencies?.[packageName] !== undefined) {
      if (reuse) {
        try {
          checkInstalled(stamped)
          console.log(`复用逐文件核对一致的安装：${path.basename(stamped)}`)
          return stamped
        } catch (error) {
          console.log(`重新安装候选包：${error.message}`)
        }
      }
      console.log(`插件已装，先移除再装以确认真实打包产物：${packageName}`)
      removePlugin()
    }
    const result = runDsh(['plugin', '--profile', profile, 'add', stamped])
    console.log(tailLines(result.stdout))
    if (verify) checkInstalled(stamped)
    return stamped
  }

  function checkInstalled(stamped) {
    assertProfilePaths()
    const expected = mkdtempSync(path.join(devRoot, '.candidate-package-'))
    assertInsideDev(devRoot, expected, '候选包校验目录')
    try {
      extractTarball(stamped, expected)
      verifyInstalled(stamped, expected)
      console.log(`已核对官方安装后的候选包全部文件：${path.basename(stamped)}`)
    } finally {
      rmSync(expected, { recursive: true, force: true })
    }
  }

  /** 通过官方插件管理器安装候选包，再逐文件验证。 */
  function installPlugin({ reuse = false } = {}) {
    return installTarball(requireTarball(), { verify: true, reuse })
  }

  function verifyInstalled(stamped, expected) {
    const specifier = readProfile()?.dependencies?.[packageName]
    if (typeof specifier !== 'string' || !specifier.startsWith('file:') ||
        path.resolve(profileDir, specifier.slice(5)) !== stamped) {
      throw new Error(`profile 中 ${packageName} 没有登记本次候选包：${stamped}`)
    }
    if (!existsSync(path.join(expected, 'dist', 'index.js'))) throw new Error('候选包缺少插件入口 dist/index.js')
    for (const entry of readdirSync(expected, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = path.join(entry.parentPath, entry.name)
      const relative = path.relative(expected, file)
      const installed = path.join(destination, relative)
      if (!existsSync(installed) || !readFileSync(installed).equals(readFileSync(file))) {
        throw new Error(`安装后的文件与候选包不一致：${relative}`)
      }
    }
  }

  function extractTarball(tarballPath, directory) {
    const unpacked = spawnSync('tar', ['-xzf', tarballPath, '-C', directory, '--strip-components=1'], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    if (unpacked.error) throw new Error(`无法解包插件：${unpacked.error.message}`)
    if (unpacked.status !== 0) {
      throw new Error(`解包插件失败（退出码 ${String(unpacked.status)}）：${(unpacked.stderr ?? '').trim()}`)
    }
  }

  function removePlugin() {
    assertProfilePaths()
    if (readProfile()?.dependencies?.[packageName] === undefined) return
    const result = runDsh(['plugin', '--profile', profile, 'remove', packageName])
    console.log(tailLines(result.stdout))
  }

  return { cliEntry, profileDir, tarball, runDsh, hostVersion, readProfile, ensureProfile, installPlugin, installTarball, checkInstalled, removePlugin }
}

function tailLines(text, count = 4) {
  return (text ?? '')
    .trim()
    .split(/\r?\n/)
    .slice(-count)
    .join('\n')
}
