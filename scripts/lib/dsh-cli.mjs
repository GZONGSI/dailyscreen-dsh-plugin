/**
 * 隔离实例上的 DSH CLI 操作：建 profile、装/卸插件、读 profile、取宿主版本。
 *
 * Web 与桌面两个核对脚本共用这一份；差异（Home、profile 名、env）由参数注入。
 * 规则：插件包必须是 `.local/pkgs` 里打好的 tarball——用仓库目录装会掩盖打包问题。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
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
   * 安装插件：**先卸载再安装**。
   * pnpm 对同一个 `file:` 依赖不会重新复制内容，直接 add 会让旧版代码继续生效。
   */
  function installPlugin() {
    const target = requireTarball()
    if (readProfile()?.dependencies?.[packageName] !== undefined) {
      console.log(`插件已装，先移除再装以确认真实打包产物：${packageName}`)
      removePlugin()
    }
    const result = runDsh(['plugin', '--profile', profile, 'add', target])
    console.log(tailLines(result.stdout))
  }

  function removePlugin() {
    if (readProfile()?.dependencies?.[packageName] === undefined) return
    const result = runDsh(['plugin', '--profile', profile, 'remove', packageName], { allowFailure: true })
    console.log(tailLines(result.stdout))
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
