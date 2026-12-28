// 并行执行同一包的独立脚本。某项失败也要等其他项跑完，尤其要让两端各自收尾。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

const runner = process.env.npm_execpath
const group = process.argv[2]
const scripts = {
  test: ['typecheck', 'test', 'test:python:parallel'],
  smoke: ['host:smoke', 'desktop:smoke'],
  replace: ['host:replace', 'desktop:replace'],
  workbench: ['host:verify', 'desktop:verify'],
  stats: ['host:verify', 'desktop:verify'],
}[group]
if (!runner || !scripts) throw new Error('请通过 package.json 中的组合命令运行')
if (group !== 'test') {
  // 避免终端上轮留下的单项开关让宿主提前返回。
  delete process.env.DAILYSCREEN_VERIFY_INDICATORS
  delete process.env.DAILYSCREEN_VERIFY_CHART
  delete process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_ONLY
  delete process.env.DAILYSCREEN_VERIFY_WORKBENCH_ONLY
  delete process.env.DAILYSCREEN_VERIFY_STATS_ONLY
  if (group === 'stats') process.env.DAILYSCREEN_VERIFY_STATS_ONLY = '1'
  if (group === 'workbench') process.env.DAILYSCREEN_VERIFY_WORKBENCH_ONLY = '1'
}
const [bin, ...args] = /\.[cm]?js$/i.test(runner) ? [process.execPath, runner] : [runner]
const start = performance.now()
const elapsed = () => ((performance.now() - start) / 1000).toFixed(1)

await Promise.all(scripts.map(async name => {
  try {
    const child = spawn(bin, [...args, 'run', name], { stdio: ['inherit', 'pipe', 'inherit'] })
    // pytest 分多次写入进度点，等整行就绪再输出，避免穿插进另一套测试的结果。
    createInterface({ input: child.stdout }).on('line', line => console.log(`[${name}] ${line}`))
    const [code, signal] = await once(child, 'close')
    if (code !== 0) throw new Error(`退出状态 ${signal ?? code}`)
    console.log(`[${name}] 通过，用时 ${elapsed()} 秒`)
  } catch (error) {
    console.error(`[${name}] 失败，${error.message}`)
    process.exitCode = 1
  }
}))
console.log(`总用时 ${elapsed()} 秒`)
