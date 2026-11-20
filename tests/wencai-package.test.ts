/**
 * 问财页面助手包的 Host 侧测试：ZIP 可逐字节核对、静态资产只暴露清单内文件、
 * 三个只读路由的 200/401/405/503 都有断言。
 *
 * ZIP 不用第三方解压依赖，测试里自己解本地头与中央目录并核对 CRC32；源码全部
 * 写进临时目录，不依赖仓库里仍在编辑的 resources/page-assistant。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import {
  ASSISTANT_ARCHIVE_ROOT,
  ASSISTANT_PACKAGE_FILENAME,
  createAssistantPackage,
  type AssistantPackage,
} from '../src/host/assistant-package.ts'
import {
  createApiHandler,
  WENCAI_ASSISTANT_EXTRACT_PATH,
  WENCAI_ASSISTANT_PATH,
  WENCAI_ASSISTANT_ZIP_PATH,
} from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'
import { buildZip, crc32 } from '../src/host/zip.ts'

/** 三个页面助手路由都用不到 runtime，给个空壳即可。 */
const runtime = {} as unknown as PluginRuntime

/** 临时目录里造的页面助手源码；内容带中文，同时验证 UTF-8 文件名与正文。 */
const SOURCES: Record<string, string> = {
  'manifest.json': `${JSON.stringify({
    manifest_version: 3,
    name: 'DailyScreen 问财页面助手',
    version: '1.2.3',
    description: '在问财结果页把完整代码集合交给 DailyScreen',
    content_scripts: [{ matches: ['https://www.iwencai.com/*'], js: ['content.js'] }],
  }, null, 2)}\n`,
  'extract.js': '(() => { window.__dailyscreenWencai = { ready: true } })()\n',
  'content.js': 'console.log("页面助手桥")\n',
  'connect.html': '<!doctype html><title>确认工作台</title>\n',
  'connect.js': 'console.log("确认工作台")\n',
  'README.md': '# DailyScreen 问财页面助手\n\n解压后用「加载解压后的助手文件夹」安装本目录。\n',
}

function sourceOf(name: string): string {
  return SOURCES[name] ?? ''
}

function sortedSourceNames(): string[] {
  return Object.keys(SOURCES).sort()
}

let tempRoot = ''
let pluginRoot = ''

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'dailyscreen-wencai-package-'))
  pluginRoot = join(tempRoot, 'plugin')
  const assistantDir = join(pluginRoot, 'resources', 'page-assistant')
  await mkdir(join(assistantDir, 'tmp'), { recursive: true })
  for (const [name, body] of Object.entries(SOURCES)) {
    await writeFile(join(assistantDir, name), body, 'utf8')
  }
  // 清单外的文件必须被忽略（包括子目录里的）。
  await writeFile(join(assistantDir, 'notes.txt'), '不该被打包\n', 'utf8')
  await writeFile(join(assistantDir, 'tmp', 'scratch.txt'), '也不该被打包\n', 'utf8')
})

after(async () => {
  if (tempRoot !== '') await rm(tempRoot, { recursive: true, force: true })
})

interface ParsedEntry {
  name: string
  method: number
  flags: number
  crc: number
  size: number
  dosTime: number
  dosDate: number
  data: Buffer
}

/**
 * 解析 ZIP：结尾目录 → 中央目录 → 每个条目的本地头与内容，顺带核对
 * 本地头与中央目录一致、store 方法、CRC32 与正文匹配。
 */
function parseZip(zip: Buffer): Map<string, ParsedEntry> {
  const endOffset = zip.length - 22
  assert.equal(zip.readUInt32LE(endOffset), 0x06054b50, '缺少 ZIP 结尾目录签名')
  const count = zip.readUInt16LE(endOffset + 10)
  const centralSize = zip.readUInt32LE(endOffset + 12)
  const centralOffset = zip.readUInt32LE(endOffset + 16)
  assert.equal(endOffset, centralOffset + centralSize, '中央目录大小与偏移不一致')

  const entries = new Map<string, ParsedEntry>()
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50, `第 ${index + 1} 个中央目录项签名不对`)
    const flags = zip.readUInt16LE(cursor + 8)
    const method = zip.readUInt16LE(cursor + 10)
    const dosTime = zip.readUInt16LE(cursor + 12)
    const dosDate = zip.readUInt16LE(cursor + 14)
    const crc = zip.readUInt32LE(cursor + 16)
    const compressedSize = zip.readUInt32LE(cursor + 20)
    const size = zip.readUInt32LE(cursor + 24)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const extraLength = zip.readUInt16LE(cursor + 30)
    const commentLength = zip.readUInt16LE(cursor + 32)
    const localOffset = zip.readUInt32LE(cursor + 42)
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    assert.equal(zip.readUInt32LE(localOffset), 0x04034b50, `${name} 的本地头签名不对`)
    assert.equal(zip.readUInt16LE(localOffset + 6), flags, `${name} 的通用标志与中央目录不一致`)
    assert.equal(zip.readUInt16LE(localOffset + 8), method, `${name} 的压缩方法与中央目录不一致`)
    assert.equal(zip.readUInt16LE(localOffset + 10), dosTime, `${name} 的时间与中央目录不一致`)
    assert.equal(zip.readUInt16LE(localOffset + 12), dosDate, `${name} 的日期与中央目录不一致`)
    assert.equal(zip.readUInt32LE(localOffset + 14), crc, `${name} 的 CRC 与中央目录不一致`)
    assert.equal(zip.readUInt32LE(localOffset + 18), compressedSize, `${name} 的压缩长度与中央目录不一致`)
    assert.equal(zip.readUInt32LE(localOffset + 22), size, `${name} 的原始长度与中央目录不一致`)
    assert.equal(zip.readUInt16LE(localOffset + 26), nameLength, `${name} 的文件名长度不一致`)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const localName = zip.subarray(localOffset + 30, localOffset + 30 + nameLength).toString('utf8')
    assert.equal(localName, name, '本地头文件名与中央目录不一致')

    const start = localOffset + 30 + nameLength + localExtraLength
    const data = zip.subarray(start, start + size)
    assert.equal(compressedSize, size, `${name} 必须用 store（不压缩）`)
    assert.equal(crc32(data), crc, `${name} 的 CRC32 与内容不符`)
    entries.set(name, { name, method, flags, crc, size, dosTime, dosDate, data })
  }
  return entries
}

test('ZIP 生成器：CRC32 正确、文件名 UTF-8、时间固定、同样输入字节一致', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926, '标准 CRC32 校验值')

  const entries = [
    { name: '目录/问财说明.md', data: Buffer.from('# 中文标题\n', 'utf8') },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ]
  const first = buildZip(entries)
  const second = buildZip(entries)
  assert.ok(first.equals(second), '同一输入两次打包必须字节一致')
  assert.equal(first.subarray(0, 2).toString('latin1'), 'PK', 'ZIP 应以 PK 签名开头')

  const parsed = parseZip(first)
  assert.deepEqual([...parsed.keys()], ['目录/问财说明.md', 'empty.txt'])
  const chinese = parsed.get('目录/问财说明.md')
  assert.equal(chinese?.flags, 0x0800, '必须置 UTF-8 文件名标志位')
  assert.equal(chinese?.method, 0)
  assert.equal(chinese?.dosTime, 0, '时间固定为 00:00:00')
  assert.equal(chinese?.dosDate, ((2000 - 1980) << 9) | (1 << 5) | 1, '日期固定为 2000-01-01')
  assert.equal(chinese?.data.toString('utf8'), '# 中文标题\n')
  assert.equal(parsed.get('empty.txt')?.size, 0)

  assert.throws(() => buildZip([{ name: '../escape.txt', data: Buffer.from('x') }]), /非法路径段/)
  assert.throws(() => buildZip([{ name: '/abs.txt', data: Buffer.from('x') }]), /相对路径/)
  assert.throws(() => buildZip([{ name: 'C:/abs.txt', data: Buffer.from('x') }]), /相对路径/)
  assert.throws(() => buildZip([{ name: 'a\\b.txt', data: Buffer.from('x') }]), /反斜杠/)
  assert.throws(
    () => buildZip([{ name: 'same.txt', data: Buffer.from('x') }, { name: 'same.txt', data: Buffer.from('y') }]),
    /重复/,
  )
})

test('页面助手包：清单、版本与 ZIP 内容一致，且字节稳定', () => {
  const pkg = createAssistantPackage(pluginRoot)
  const descriptor = pkg.descriptor()

  assert.equal(descriptor.version, '1.2.3')
  assert.deepEqual(descriptor.files.map((file) => file.name), sortedSourceNames())
  const manifest = descriptor.files.find((file) => file.name === 'manifest.json')
  assert.equal(manifest?.size, Buffer.byteLength(sourceOf('manifest.json'), 'utf8'))
  assert.equal(descriptor.zip.filename, ASSISTANT_PACKAGE_FILENAME)
  assert.equal(descriptor.zip.bytes, pkg.zip().length)
  assert.match(descriptor.nextStep, /点「连接」/)
  assert.ok(!JSON.stringify(descriptor).includes(pluginRoot), '描述里不能出现宿主绝对路径')

  const zip = pkg.zip()
  assert.ok(pkg.zip() === zip, 'zip() 成功一次后应返回同一份字节')
  assert.equal(zip.readUInt32LE(0), 0x04034b50)
  const parsed = parseZip(zip)
  const expectedNames = sortedSourceNames().map((name) => `${ASSISTANT_ARCHIVE_ROOT}/${name}`)
  assert.deepEqual([...parsed.keys()], expectedNames, 'ZIP 里只能是清单内的文件，且按名字排序')
  for (const name of sortedSourceNames()) {
    const entry = parsed.get(`${ASSISTANT_ARCHIVE_ROOT}/${name}`)
    assert.equal(entry?.data.toString('utf8'), sourceOf(name), `${name} 的解压内容必须与源文件一致`)
    assert.equal(entry?.dosDate, ((2000 - 1980) << 9) | (1 << 5) | 1)
  }

  const other = createAssistantPackage(pluginRoot)
  assert.ok(other.zip().equals(zip), '同一份输入的不同实例也必须打出同样的字节')
})

test('asset 只暴露清单内文件，并按扩展名给出内容类型', () => {
  const pkg = createAssistantPackage(pluginRoot)
  const extract = pkg.asset('extract.js')
  assert.equal(extract?.type, 'text/javascript; charset=utf-8')
  assert.equal(extract?.body.toString('utf8'), sourceOf('extract.js'))
  assert.equal(pkg.asset('content.js')?.type, 'text/javascript; charset=utf-8')
  assert.equal(pkg.asset('manifest.json')?.type, 'application/json; charset=utf-8')
  assert.equal(pkg.asset('README.md')?.type, 'text/markdown; charset=utf-8')

  assert.equal(pkg.asset('notes.txt'), null, '清单外的文件不可读')
  assert.equal(pkg.asset('../package.json'), null, '路径穿越必须返回 null')
  assert.equal(pkg.asset('resources/page-assistant/extract.js'), null, '只接受逻辑文件名')
  assert.equal(pkg.asset('目录/../extract.js'), null)
  assert.equal(pkg.asset(''), null)
})

test('缺少 manifest.json 时给出可执行的下一步，且不泄漏宿主绝对路径', async () => {
  const emptyRoot = await mkdtemp(join(tmpdir(), 'dailyscreen-wencai-empty-'))
  const brokenRoot = join(emptyRoot, 'plugin')
  const assistantDir = join(brokenRoot, 'resources', 'page-assistant')
  await mkdir(assistantDir, { recursive: true })
  await writeFile(join(assistantDir, 'extract.js'), 'console.log(1)\n', 'utf8')
  try {
    const pkg = createAssistantPackage(brokenRoot)
    assert.throws(() => pkg.descriptor(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /manifest\.json/)
      assert.match(error.message, /下一步/)
      assert.ok(!error.message.includes(brokenRoot), '错误里不能出现宿主绝对路径')
      return true
    })
    assert.throws(() => pkg.zip(), /manifest\.json/)
    assert.throws(() => pkg.asset('extract.js'), /manifest\.json/)

    // 连目录都没有时同样是“缺 manifest.json”，而不是未处理异常。
    const absent = createAssistantPackage(join(emptyRoot, 'never-created'))
    assert.throws(() => absent.descriptor(), /manifest\.json/)
  } finally {
    await rm(emptyRoot, { recursive: true, force: true })
  }
})

test('manifest 版本读不出来时退回 0.0.0，仍然可以下载', async () => {
  const brokenRoot = await mkdtemp(join(tmpdir(), 'dailyscreen-wencai-version-'))
  const assistantDir = join(brokenRoot, 'resources', 'page-assistant')
  await mkdir(assistantDir, { recursive: true })
  await writeFile(join(assistantDir, 'manifest.json'), '{ not json', 'utf8')
  await writeFile(join(assistantDir, 'extract.js'), 'console.log(2)\n', 'utf8')
  try {
    const pkg = createAssistantPackage(brokenRoot)
    const descriptor = pkg.descriptor()
    assert.equal(descriptor.version, '0.0.0')
    assert.deepEqual(descriptor.files.map((file) => file.name), ['extract.js', 'manifest.json'])
    assert.ok(pkg.zip().length > 0)
  } finally {
    await rm(brokenRoot, { recursive: true, force: true })
  }
})

interface RunningServer {
  origin: string
  close: () => Promise<void>
}

/** 起一个指向真实 handler 的临时 HTTP 服务。 */
async function startServer(assistant?: AssistantPackage, reject?: 401 | 403 | 503): Promise<RunningServer> {
  const handler = createApiHandler(runtime, () => reject, assistant)
  const server = createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500)
        res.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const ASSISTANT_PATHS = [WENCAI_ASSISTANT_PATH, WENCAI_ASSISTANT_ZIP_PATH, WENCAI_ASSISTANT_EXTRACT_PATH]

test('三个只读路由：描述、ZIP 下载与提取器源码都能取到', async () => {
  const pkg = createAssistantPackage(pluginRoot)
  const running = await startServer(pkg)
  try {
    const descriptorResponse = await fetch(`${running.origin}${WENCAI_ASSISTANT_PATH}`)
    assert.equal(descriptorResponse.status, 200)
    assert.equal(descriptorResponse.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(descriptorResponse.headers.get('cache-control'), 'no-store')
    const descriptor = (await descriptorResponse.json()) as {
      version: string
      files: { name: string; size: number }[]
      zip: { filename: string; bytes: number }
      nextStep: string
    }
    assert.equal(descriptor.version, '1.2.3')
    assert.deepEqual(descriptor.files.map((file) => file.name), sortedSourceNames())
    assert.equal(descriptor.zip.filename, ASSISTANT_PACKAGE_FILENAME)
    assert.equal(descriptor.zip.bytes, pkg.zip().length)
    assert.match(descriptor.nextStep, /加载解压后的助手文件夹/)
    assert.ok(!JSON.stringify(descriptor).includes(pluginRoot), '响应里不能出现宿主绝对路径')

    const zipUrl = `${running.origin}${WENCAI_ASSISTANT_ZIP_PATH}`
    const zipResponse = await fetch(zipUrl)
    assert.equal(zipResponse.status, 200)
    assert.equal(zipResponse.headers.get('content-type'), 'application/zip')
    assert.equal(zipResponse.headers.get('cache-control'), 'no-store')
    assert.equal(
      zipResponse.headers.get('content-disposition'),
      `attachment; filename="${ASSISTANT_PACKAGE_FILENAME}"`,
    )
    const downloaded = Buffer.from(await zipResponse.arrayBuffer())
    assert.ok(downloaded.equals(pkg.zip()))
    const entries = parseZip(downloaded)
    for (const name of ['connect.html', 'connect.js']) {
      assert.equal(entries.get(`${ASSISTANT_ARCHIVE_ROOT}/${name}`)?.data.toString(), sourceOf(name))
    }
    const fromAnotherAddress = await fetch(zipUrl, { headers: { referer: 'https://another-workbench.example/' } })
    assert.deepEqual(Buffer.from(await fromAnotherAddress.arrayBuffer()), downloaded)

    const extractResponse = await fetch(`${running.origin}${WENCAI_ASSISTANT_EXTRACT_PATH}`)
    assert.equal(extractResponse.status, 200)
    assert.equal(extractResponse.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(extractResponse.headers.get('cache-control'), 'no-store')
    assert.equal(await extractResponse.text(), sourceOf('extract.js'))
  } finally {
    await running.close()
  }
})

test('未认证时三个助手路由都返回 401', async () => {
  const running = await startServer(createAssistantPackage(pluginRoot), 401)
  try {
    for (const path of ASSISTANT_PATHS) {
      const response = await fetch(`${running.origin}${path}`)
      assert.equal(response.status, 401, `${path} 未认证必须 401`)
      const body = (await response.json()) as { ok: boolean; error: { code: string } }
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'unauthenticated')
    }
  } finally {
    await running.close()
  }
})

test('方法不对时三个助手路由都返回 405', async () => {
  const running = await startServer(createAssistantPackage(pluginRoot))
  try {
    for (const path of ASSISTANT_PATHS) {
      const response = await fetch(`${running.origin}${path}`, { method: 'POST' })
      assert.equal(response.status, 405, `${path} 只接受 GET`)
      const body = (await response.json()) as { error: { code: string } }
      assert.equal(body.error.code, 'method-not-allowed')
    }
  } finally {
    await running.close()
  }
})

test('没有页面助手包时三个路由返回可诊断的 503，其它端点不受影响', async () => {
  const running = await startServer()
  try {
    for (const path of ASSISTANT_PATHS) {
      const response = await fetch(`${running.origin}${path}`)
      assert.equal(response.status, 503, `${path} 缺包时必须 503`)
      const body = (await response.json()) as {
        ok: boolean
        error: { code: string; message: string; nextStep?: string }
      }
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'assistant-unavailable')
      assert.ok(body.error.nextStep !== undefined && body.error.nextStep.includes('重新安装'))
    }
    // 现有端点仍走原有分发（未知路由 404 而不是助手 503）。
    const unknown = await fetch(`${running.origin}/dailyscreen/api/nope`)
    assert.equal(unknown.status, 404)
  } finally {
    await running.close()
  }
})

test('包目录存在但缺 manifest.json 时，三个路由返回带原因的 503', async () => {
  const emptyRoot = await mkdtemp(join(tmpdir(), 'dailyscreen-wencai-http-empty-'))
  try {
    const running = await startServer(createAssistantPackage(join(emptyRoot, 'plugin')))
    try {
      const headers = { referer: `${running.origin}/`, 'sec-fetch-site': 'same-origin' }
      for (const path of ASSISTANT_PATHS) {
        const response = await fetch(`${running.origin}${path}`, { headers })
        assert.equal(response.status, 503)
        const body = (await response.json()) as { error: { code: string; message: string } }
        assert.equal(body.error.code, 'assistant-unavailable')
        assert.match(body.error.message, /manifest\.json/)
        assert.ok(!body.error.message.includes(emptyRoot), '错误里不能出现宿主绝对路径')
      }
    } finally {
      await running.close()
    }
  } finally {
    await rm(emptyRoot, { recursive: true, force: true })
  }
})

test('包内缺 extract.js 时提取器路由返回 404，描述与下载仍可用', async () => {
  const partialRoot = await mkdtemp(join(tmpdir(), 'dailyscreen-wencai-partial-'))
  const assistantDir = join(partialRoot, 'resources', 'page-assistant')
  await mkdir(assistantDir, { recursive: true })
  await writeFile(join(assistantDir, 'manifest.json'), '{"version":"2.0.0"}', 'utf8')
  await writeFile(join(assistantDir, 'content.js'), sourceOf('content.js'), 'utf8')
  try {
    const running = await startServer(createAssistantPackage(partialRoot))
    try {
      const extract = await fetch(`${running.origin}${WENCAI_ASSISTANT_EXTRACT_PATH}`)
      assert.equal(extract.status, 404)
      const body = (await extract.json()) as { error: { code: string } }
      assert.equal(body.error.code, 'assistant-asset-missing')

      const descriptor = await fetch(`${running.origin}${WENCAI_ASSISTANT_PATH}`)
      assert.equal(descriptor.status, 200)
      assert.equal(((await descriptor.json()) as { version: string }).version, '2.0.0')

      const zip = await fetch(`${running.origin}${WENCAI_ASSISTANT_ZIP_PATH}`, {
        headers: { referer: `${running.origin}/`, 'sec-fetch-site': 'same-origin' },
      })
      assert.equal(zip.status, 200)
      assert.equal(parseZip(Buffer.from(await zip.arrayBuffer())).size, 2)
    } finally {
      await running.close()
    }
  } finally {
    await rm(partialRoot, { recursive: true, force: true })
  }
})
