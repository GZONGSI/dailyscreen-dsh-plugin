/**
 * 打出可安装的插件包，并核对包内确实带上了 host/client 产物、协议入口与元数据。
 * 输出到 `.local/pkgs/`，不写入日用安装目录。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const destination = path.join(root, '.local', 'pkgs')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/** 与 Host 准备运行版本时复制的载荷一致；这些内容一旦随版本发布，字节必须稳定。 */
function collectPayload(dir, relative = '') {
  const files = []
  for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue
    const next = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.isDirectory()) files.push(...collectPayload(dir, next))
    else if (entry.isFile()) files.push(next)
  }
  return files
}

const pythonRoot = path.join(root, 'python', 'src')
const payload = [
  ...(existsSync(pythonRoot) ? collectPayload(pythonRoot).map((file) => `python/src/${file}`) : []),
  ...['python/pyproject.toml', 'resources/securities.json'].filter((file) => existsSync(path.join(root, file))),
]
// Windows 的 core.autocrlf 或旧工作树可能留下 CRLF；同一版本号不能因此产出不同字节。
const crLines = payload.filter((file) => readFileSync(path.join(root, file)).includes(13))
if (crLines.length > 0) {
  console.error(`运行文件含 CR 行尾（应按 .gitattributes 以 LF 检出）：${crLines.slice(0, 5).join('、')}${crLines.length > 5 ? ` 等 ${crLines.length} 个` : ''}`)
  process.exit(1)
}

const required = [
  'LICENSE',
  'package.json',
  'cordis.patch.yml',
  'icon.svg',
  'locale/zh.json',
  'locale/en.json',
  'dist/index.js',
  'dist/client.js',
  'python/pyproject.toml',
  'python/src/dailyscreen_plugin/__init__.py',
  'python/src/dailyscreen_plugin/__main__.py',
  'python/src/dailyscreen_plugin/worker.py',
  'python/src/dailyscreen_plugin/worker_lock.py',
  'python/src/dailyscreen_plugin/transport.py',
  'python/src/dailyscreen_plugin/imports/service.py',
  'python/src/dailyscreen_plugin/imports/publishing.py',
  'python/src/dailyscreen_plugin/imports/text_parser.py',
  'python/src/dailyscreen_plugin/imports/xlsx.py',
  'python/src/dailyscreen_plugin/classification/__init__.py',
  'python/src/dailyscreen_plugin/classification/queue.py',
  'python/src/dailyscreen_plugin/classification/models.py',
  'python/src/dailyscreen_plugin/classification/store.py',
  'python/src/dailyscreen_plugin/classification/service.py',
  'python/src/dailyscreen_plugin/observation/__init__.py',
  'python/src/dailyscreen_plugin/observation/models.py',
  'python/src/dailyscreen_plugin/observation/store.py',
  'python/src/dailyscreen_plugin/observation/service.py',
  'python/src/dailyscreen_plugin/notes/__init__.py',
  'python/src/dailyscreen_plugin/notes/models.py',
  'python/src/dailyscreen_plugin/notes/store.py',
  'python/src/dailyscreen_plugin/notes/service.py',
  'python/src/dailyscreen_plugin/market/__init__.py',
  'python/src/dailyscreen_plugin/market/models.py',
  'python/src/dailyscreen_plugin/market/http.py',
  'python/src/dailyscreen_plugin/market/adjust.py',
  'python/src/dailyscreen_plugin/market/series.py',
  'python/src/dailyscreen_plugin/market/statistics.py',
  'python/src/dailyscreen_plugin/market/calendar.py',
  'python/src/dailyscreen_plugin/market/sources.py',
  'python/src/dailyscreen_plugin/market/security_sources.py',
  'python/src/dailyscreen_plugin/market/security_lists.py',
  'python/src/dailyscreen_plugin/market/fixture_sources.py',
  'python/src/dailyscreen_plugin/market/config.py',
  'python/src/dailyscreen_plugin/market/store.py',
  'python/src/dailyscreen_plugin/market/service.py',
  'python/src/dailyscreen_plugin/monitoring/__init__.py',
  'python/src/dailyscreen_plugin/monitoring/models.py',
  'python/src/dailyscreen_plugin/monitoring/builtin.py',
  'python/src/dailyscreen_plugin/monitoring/daily.py',
  'python/src/dailyscreen_plugin/monitoring/custom.py',
  'python/src/dailyscreen_plugin/monitoring/parameters.py',
  'python/src/dailyscreen_plugin/monitoring/history.py',
  'python/src/dailyscreen_plugin/monitoring/boards.py',
  'python/src/dailyscreen_plugin/monitoring/board_statistics.py',
  'python/src/dailyscreen_plugin/monitoring/service.py',
  'resources/securities.json',
  'resources/page-assistant/manifest.json',
  'resources/page-assistant/extract.js',
  'resources/page-assistant/content.js',
  'resources/page-assistant/connect.html',
  'resources/page-assistant/connect.js',
  'resources/page-assistant/README.md',
  'skills/dailyscreen-collaboration/SKILL.md',
  'skills/dailyscreen-creation/SKILL.md',
  'skills/dailyscreen-method-selection-review/SKILL.md',
]

// npm pack 会调用 prepare。只打一次包，核对这次实际产生的文件清单后再替换候选包。
mkdirSync(destination, { recursive: true })
const staging = mkdtempSync(path.join(destination, '.pack-'))
try {
  // 仓库路径可能带空格，给 npm 的参数只含固定相对目录及随机后缀。
  const relative = path.relative(root, staging).split(path.sep).join('/')
  const packed = spawnSync(`${npm} pack --json --pack-destination=${relative}`, {
    cwd: root, encoding: 'utf8', shell: true,
  })
  if (packed.status !== 0) throw new Error(`npm pack 失败：${packed.error?.message ?? packed.stderr.trim()}`)
  const started = packed.stdout.search(/^[ \t]*[\[{]/m)
  if (started < 0) throw new Error(`npm pack 没有输出 JSON：${packed.stdout.slice(0, 400)}`)

  // npm 不同版本会返回单元素数组、带 files 的对象或以包名为键的对象。
  const summary = JSON.parse(packed.stdout.slice(started))
  const result = Array.isArray(summary) ? summary[0] : summary.files ? summary : Object.values(summary)[0]
  const entries = (result?.files ?? []).map(file => file.path)
  const missing = required.filter(file => !entries.includes(file))
  if (missing.length) throw new Error(`包内容缺失：${missing.join('、')}`)
  const samples = entries.filter(file => file.startsWith('resources/samples/'))
  if (samples.length) throw new Error(`安装包含验收样本：${samples.join('、')}`)
  const retired = entries.filter(file => file.includes('dailyscreen-research/') || file.includes('dailyscreen-knowledge/'))
  if (retired.length) throw new Error(`包内仍含已退役的 Research/知识 Skill：${retired.join('、')}`)

  // 检查归档中的实际入口，避免漏跑 prepare 时发布带旧版本标记的宿主代码。
  const archive = path.join(staging, result.filename)
  const host = spawnSync('tar', ['-xOzf', archive, 'package/dist/index.js'], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  })
  if (host.status !== 0) throw new Error(`无法读取包内宿主入口：${host.error?.message ?? host.stderr.trim()}`)
  const marker = `// ${result.name}@${result.version}`
  if (!host.stdout.startsWith(marker + '\n')) throw new Error(`包内 dist/index.js 缺少当前版本标记：${marker}`)
  const tarball = path.join(destination, result.filename)
  renameSync(archive, tarball)
  console.log(`宿主入口版本核对通过（${result.version}）`)
  console.log(`包内容核对通过（${entries.length} 个文件）`)
  console.log(`插件包：${tarball}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
