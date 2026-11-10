/**
 * 只读解析 Electron 的 app.asar 目录表（安装目录是宿主的，绝不修改）。
 *
 * asar 布局：8 字节 pickle 头（offset 4 起是 header 长度），随后是 header JSON，
 * 文件数据从 `8 + headerSize` 开始。
 */
import { closeSync, openSync, readSync } from 'node:fs'

export function readAsarIndex(asarPath) {
  const fd = openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(8)
    readSync(fd, head, 0, 8, 0)
    const headerSize = head.readUInt32LE(4)
    const headerBuffer = Buffer.alloc(headerSize)
    readSync(fd, headerBuffer, 0, headerSize, 8)
    const text = headerBuffer.toString('utf8')
    const jsonStart = text.indexOf('{"files"')
    if (jsonStart < 0) throw new Error(`无法定位 asar 头部 JSON：${asarPath}`)
    const header = JSON.parse(text.slice(jsonStart).replace(/\0+$/, ''))
    const entries = new Map()
    const walk = (node, prefix) => {
      if (node.files === undefined) {
        entries.set(prefix, { size: node.size, offset: Number(node.offset) })
        return
      }
      for (const [name, child] of Object.entries(node.files)) {
        walk(child, prefix === '' ? name : `${prefix}/${name}`)
      }
    }
    walk(header, '')
    return { entries, dataOffset: 8 + headerSize }
  } finally {
    closeSync(fd)
  }
}

/** asar 内的路径是否存在（`innerPath` 用 `/` 分隔）。 */
export function asarHas(asarPath, innerPath) {
  const normalized = innerPath.replace(/\\/g, '/')
  return readAsarIndex(asarPath).entries.has(normalized)
}

/** 读取 asar 内单个文件的文本内容（`existsSync`/`readFileSync` 看不到 asar 内路径）。 */
export function readAsarText(asarPath, innerPath) {
  const normalized = innerPath.replace(/\\/g, '/')
  const { entries, dataOffset } = readAsarIndex(asarPath)
  const entry = entries.get(normalized)
  if (entry === undefined) throw new Error(`asar 内不存在 ${normalized}`)
  const fd = openSync(asarPath, 'r')
  try {
    const buffer = Buffer.alloc(entry.size)
    readSync(fd, buffer, 0, entry.size, dataOffset + entry.offset)
    return buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
}
