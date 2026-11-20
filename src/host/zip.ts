/**
 * 极简 ZIP 写入器：只做 store（不压缩），用来把页面助手扩展原样打包给用户下载。
 *
 * 不引第三方库的理由：需求只有“按固定路径打包几个小文件”，而字节必须可复现——
 * 同样的输入两次打包结果完全一致，便于用户核对、也便于测试。因此时间戳、
 * 外部属性、版本号全部写死，绝不读系统时钟。
 * @module host/zip
 */

const LOCAL_SIGNATURE = 0x04034b50
const CENTRAL_SIGNATURE = 0x02014b50
const END_SIGNATURE = 0x06054b50

/** 通用位标记里的 UTF-8 文件名位；固定置位，名字一律按 UTF-8 写入。 */
const FLAG_UTF8 = 0x0800

/** 写死的 DOS 时间 2000-01-01 00:00:00；全 0 表示“时间未知”，部分解压工具会拒绝。 */
const DOS_TIME = 0
const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1

/** 一个待打包的文件；`name` 用 `/` 分隔，是 ZIP 内的固定路径。 */
export interface ZipEntry {
  name: string
  data: Buffer
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

/** 标准 CRC-32（IEEE 802.3，与 ZIP 一致）；返回无符号 32 位整数。 */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 校验条目名：ZIP 内只允许普通相对路径，拒绝绝对路径、反斜杠与 `..`。 */
function assertEntryName(name: string): void {
  if (name === '') throw new Error('ZIP 条目名不能为空')
  if (name.includes('\\')) throw new Error(`ZIP 条目名不能包含反斜杠：${name}`)
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) throw new Error(`ZIP 条目名必须是相对路径：${name}`)
  if (name.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`ZIP 条目名包含非法路径段：${name}`)
  }
}

/**
 * 打包一组文件；条目顺序即调用顺序，同一输入总是得到同一份字节。
 * 采用 store 方法（不压缩），解压后内容与源文件逐字节一致。
 */
export function buildZip(entries: readonly ZipEntry[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  const seen = new Set<string>()
  let offset = 0

  for (const entry of entries) {
    assertEntryName(entry.name)
    if (seen.has(entry.name)) throw new Error(`ZIP 条目名重复：${entry.name}`)
    seen.add(entry.name)

    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    if (name.length > 0xffff) throw new Error(`ZIP 条目名过长（最多 65535 字节）：${entry.name}`)
    if (data.length > 0xffffffff) throw new Error(`ZIP 条目过大（最多 4 GiB）：${entry.name}`)
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIGNATURE, 0)
    local.writeUInt16LE(20, 4) // 解压所需版本 2.0（UTF-8 文件名）
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(0, 8) // 方法 0 = store
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28) // 无扩展字段
    parts.push(local, name, data)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(CENTRAL_SIGNATURE, 0)
    header.writeUInt16LE(20, 4) // 生成版本 2.0（MS-DOS）
    header.writeUInt16LE(20, 6) // 解压所需版本 2.0
    header.writeUInt16LE(FLAG_UTF8, 8)
    header.writeUInt16LE(0, 10)
    header.writeUInt16LE(DOS_TIME, 12)
    header.writeUInt16LE(DOS_DATE, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(data.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt16LE(0, 30) // 无扩展字段
    header.writeUInt16LE(0, 32) // 无注释
    header.writeUInt16LE(0, 34) // 起始磁盘
    header.writeUInt16LE(0, 36) // 内部属性
    header.writeUInt32LE(0, 38) // 外部属性（普通文件）
    header.writeUInt32LE(offset, 42)
    central.push(header, name)

    offset += local.length + name.length + data.length
  }

  const centralSize = central.reduce((total, part) => total + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_SIGNATURE, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...parts, ...central, end])
}
