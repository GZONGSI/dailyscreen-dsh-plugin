/**
 * 隔离实例上的 DSH CLI 操作：建 profile、装/卸插件、读 profile、取宿主版本。
 *
 * Web 与桌面两个核对脚本共用这一份；差异（Home、profile 名、env）由参数注入。
 * 规则：插件包必须是 `.local/pkgs` 里打好的 tarball——用仓库目录装会掩盖打包问题。
 *
 * 安装细节：pnpm 对同一个 `file:` 路径不会重新复制内容（即使 tarball 内容变了），
 * 而且 `plugin remove` 在 profile 里可能失败；直接 add 会让旧版代码继续生效。因此这里
 * 先把 tarball 复制成带内容摘要的文件名，再按这个新路径安装——新的 specifier 才会让
 * pnpm 重新解析并复制新代码，装完后还会核对 profile 里记录的确实是这个摘要。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { dshCliEntry } from './isolation.mjs'

/**
 * @param {object} options
 * @param {string} options.root 仓库根
 * @param {string} options.home 隔离 DSH_HOME
 * @param {string} options.profile profile 名
 * @param {() => NodeJS.ProcessEnv} options.env 运行 CLI 用的环境
 * @param {string} options.packagesDir tarball 目录
 * @param {string} options.packageName 包名
 * @param {string} options.version 包版本
 */
export function createDshCli({ root, home, profile, env, packagesDir, packageName, version }) {
  const cliEntry = dshCliEntry()
  const profileDir = path.join(home, 'profiles', profile)
  const tarball = path.join(packagesDir, `${packageName}-${version}.tgz`)

  function runDsh(args, { allowFailure = false } = {}) {
    if (!existsSync(cliEntry)) {
      throw new Error(`找不到 dsh CLI 入口：${cliEntry}；可设置 DAILYSCREEN_DSH_ENTRY 指向 lib/bin.js`)
    }
    const result = spawnSync(process.execPath, [cliEntry, ...args], {
      cwd: root,
      env: env(),
      encoding: 'utf8',
      timeout: 180_000,
    })
    if (result.error) throw new Error(`无法运行 dsh：${result.error.message}`)
    if (result.status !== 0 && !allowFailure) {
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
    const file = path.join(profileDir, 'package.json')
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  }

  /** 建（或复用）以 web 模板为基础的隔离 profile。 */
  function ensureProfile() {
    mkdirSync(home, { recursive: true })
    if (existsSync(path.join(profileDir, 'package.json'))) {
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
  function stampedTarball() {
    const source = requireTarball()
    const digest = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12)
    const base = path.basename(source, '.tgz')
    const stamped = path.join(packagesDir, `${base}-${digest}.tgz`)
    copyFileSync(source, stamped)
    for (const entry of readdirSync(packagesDir)) {
      if (entry.startsWith(`${base}-`) && entry.endsWith('.tgz') && entry !== path.basename(stamped)) {
        rmSync(path.join(packagesDir, entry), { force: true })
      }
    }
    return { path: stamped, digest }
  }

  /**
   * 安装插件：先卸载再按带内容摘要的路径安装，装完核对 profile 记录的确实是这次构建。
   *
   * 首选插件管理器（`dsh plugin add`）；它在本机可能因为 pnpm 的存储层问题直接崩掉
   * （退出码 0xC000001D，见 docs/testing-and-recovery.md），这时退回到"把打包产物解到
   * profile 的 node_modules"——装的仍是同一个 tarball，并核对内容摘要，不碰宿主源码。
   */
  function installPlugin() {
    if (readProfile()?.dependencies?.[packageName] !== undefined) {
      console.log(`插件已装，先移除再装以确认真实打包产物：${packageName}`)
      removePlugin()
    }
    const stamped = stampedTarball()
    const result = runDsh(['plugin', '--profile', profile, 'add', stamped.path], { allowFailure: true })
    const record = JSON.stringify(readProfile()?.dependencies ?? {})
    if (result.status === 0 && record.includes(stamped.digest)) {
      console.log(tailLines(result.stdout))
      verifyInstalled()
      console.log(`已按构建摘要安装：${path.basename(stamped.path)}`)
      return
    }
    console.log(
      `插件管理器安装未成功（退出码 ${String(result.status)}）：${tailLines(result.stderr, 3) || tailLines(result.stdout, 3)}`,
    )
    extractTarball(stamped.path)
  }

  /** 装完必须核对：profile 里装的就是这次构建（版本与入口文件都在）。 */
  function verifyInstalled() {
    const directory = path.join(profileDir, 'node_modules', packageName)
    const manifest = path.join(directory, 'package.json')
    if (!existsSync(path.join(directory, 'dist', 'index.js'))) {
      throw new Error(`安装后找不到插件入口：${path.join(directory, 'dist', 'index.js')}`)
    }
    if (!existsSync(manifest)) throw new Error(`安装后找不到插件清单：${manifest}`)
    const installed = JSON.parse(readFileSync(manifest, 'utf8'))
    if (installed.version !== version) {
      throw new Error(`安装后的插件版本是 ${installed.version}，期望 ${version}`)
    }
    return installed
  }

  /** 兜底安装：把 tarball 解到 profile 的 node_modules，并在 package.json 记下依赖。 */
  function extractTarball(tarballPath) {
    const destination = path.join(profileDir, 'node_modules', packageName)
    rmSync(destination, { recursive: true, force: true })
    mkdirSync(destination, { recursive: true })
    const unpacked = spawnSync('tar', ['-xzf', tarballPath, '-C', destination, '--strip-components=1'], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    if (unpacked.error) throw new Error(`无法解包插件：${unpacked.error.message}`)
    if (unpacked.status !== 0) {
      throw new Error(`解包插件失败（退出码 ${String(unpacked.status)}）：${(unpacked.stderr ?? '').trim()}`)
    }
    const profile = readProfile()
    if (profile === null) throw new Error(`profile 没有 package.json：${profileDir}`)
    profile.dependencies = { ...(profile.dependencies ?? {}), [packageName]: `file:${tarballPath}` }
    const bundles = profile.dsh?.profile?.bundles
    if (Array.isArray(bundles) && !bundles.includes(packageName)) {
      profile.dsh.profile.bundles = [...bundles, packageName]
    }
    writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify(profile, null, 2)}\n`)
    const installed = verifyInstalled()
    console.log(`已直接解包安装（pnpm 不可用时）：${path.basename(tarballPath)}（${installed.version}）`)
  }

  function removePlugin() {
    if (readProfile()?.dependencies?.[packageName] === undefined) return
    const result = runDsh(['plugin', '--profile', profile, 'remove', packageName], { allowFailure: true })
    if (result.status === 0) {
      console.log(tailLines(result.stdout))
      return
    }
    console.log(
      `卸载没有成功（退出码 ${String(result.status)}）：${tailLines(result.stderr, 3) || tailLines(result.stdout, 3)}`,
    )
    // 兜底卸载：与插件管理器等价地撤掉依赖登记、bundle 条目与已装文件。
    const record = readProfile()
    if (record !== null) {
      const bundles = record.dsh?.profile?.bundles
      if (Array.isArray(bundles)) {
        record.dsh.profile.bundles = bundles.filter((entry) => entry !== packageName)
      }
      if (record.dependencies !== undefined) delete record.dependencies[packageName]
      writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify(record, null, 2)}\n`)
    }
    rmSync(path.join(profileDir, 'node_modules', packageName), { recursive: true, force: true })
    console.log(`已直接移除 profile 里的插件登记与文件：${packageName}`)
  }

  return { cliEntry, profileDir, tarball, runDsh, hostVersion, readProfile, ensureProfile, installPlugin, removePlugin }
}

function tailLines(text, count = 4) {
  return (text ?? '')
    .trim()
    .split(/\r?\n/)
    .slice(-count)
    .join('\n')
}
