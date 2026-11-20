/**
 * 问财页面助手包：把 `resources/page-assistant` 下的扩展文件整理成一份可下载的
 * ZIP，并把同一份源码作为静态资产交给页面注入。
 *
 * 文件只从插件包内读取，对外只出现插件内逻辑名（如 `extract.js`），响应里绝不带
 * 宿主绝对路径。缺文件时抛出带“下一步”的 Error，由路由映射成 503，而不是 500。
 * @module host/assistant-package
 */

import { readFileSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'

import { buildZip, type ZipEntry } from './zip.ts'

/** 下载文件固定名。 */
export const ASSISTANT_PACKAGE_FILENAME = 'dailyscreen-wencai-assistant.zip'

/** ZIP 内的顶层目录：解压后直接把这一层当作“已解压的扩展”。 */
export const ASSISTANT_ARCHIVE_ROOT = 'dailyscreen-wencai-assistant'

/** 允许打包的扩展文件；其它文件（编辑器临时文件、无关素材）不参与。 */
const ALLOWED_NAMES: ReadonlySet<string> = new Set(['manifest.json', 'extract.js', 'content.js', 'README.md'])

/** 静态资产的内容类型；未识别的扩展名按二进制给出。 */
const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

/** 包内一个可交付文件；`name` 是插件内逻辑名，不是宿主路径。 */
export interface AssistantFile {
  name: string
  size: number
}

/** `GET /dailyscreen/api/wencai/assistant` 的响应体。 */
export interface AssistantDescriptor {
  /** 页面助手版本（取 `manifest.json` 的 `version`；读不出来时 `0.0.0`）。 */
  version: string
  files: AssistantFile[]
  zip: { filename: string; bytes: number }
  /** 给用户的一句话下一步：下载解压后按“加载已解压的扩展”安装。 */
  nextStep: string
}

/** 一份可直接写进响应的静态资产。 */
export interface AssistantAsset {
  body: Buffer
  type: string
}

/** 路由需要的页面助手包能力；一个插件实例一个。 */
export interface AssistantPackage {
  descriptor(): AssistantDescriptor
  /** 稳定的 ZIP 字节；成功后缓存，重复调用返回同一份。 */
  zip(): Buffer
  /** 只允许 descriptor 列出的文件；其它名字（含路径穿越）返回 null。 */
  asset(name: string): AssistantAsset | null
}

interface LoadedFile {
  name: string
  body: Buffer
}

/** 读 `manifest.json` 的 version；文件写坏或没有该字段时退回占位版本。 */
function readManifestVersion(files: readonly LoadedFile[]): string {
  const manifest = files.find((file) => file.name === 'manifest.json')
  if (manifest === undefined) return '0.0.0'
  try {
    const parsed: unknown = JSON.parse(manifest.body.toString('utf8'))
    if (typeof parsed === 'object' && parsed !== null) {
      const version = (parsed as { version?: unknown }).version
      if (typeof version === 'string' && version.trim() !== '') return version.trim()
    }
  } catch {
    // manifest 写坏时仍允许下载；版本号退回占位值，界面据此提示重装。
  }
  return '0.0.0'
}

/** 递归列出允许打包的文件（相对路径用 `/`），按名字稳定排序。 */
function listPackageFiles(directory: string): string[] {
  const found: string[] = []
  const walk = (current: string, prefix: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      // 目录缺失统一由“缺 manifest.json”给出可诊断结论，这里不重复报错。
      return
    }
    for (const entry of entries) {
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(join(current, entry.name), name)
      else if (entry.isFile() && ALLOWED_NAMES.has(entry.name)) found.push(name)
    }
  }
  walk(directory, '')
  found.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return found
}

/**
 * 创建页面助手包读取器。
 * @param pluginRoot - 插件包根目录（内含 `resources/page-assistant`）。
 */
export function createAssistantPackage(pluginRoot: string): AssistantPackage {
  const directory = join(pluginRoot, 'resources', 'page-assistant')
  const missingManifest = '插件包缺少 resources/page-assistant/manifest.json；下一步：重新安装 DailyScreen 插件（确认发行包内含页面助手文件）后重试'
  let files: LoadedFile[] | null = null
  let archive: Buffer | null = null
  let summary: AssistantDescriptor | null = null

  function loadFiles(): LoadedFile[] {
    if (files !== null) return files
    const loaded: LoadedFile[] = []
    for (const name of listPackageFiles(directory)) {
      try {
        loaded.push({ name, body: readFileSync(join(directory, ...name.split('/'))) })
      } catch {
        throw new Error(`无法读取页面助手的 ${name}；下一步：重新安装 DailyScreen 插件后重试`)
      }
    }
    if (!loaded.some((file) => file.name === 'manifest.json')) throw new Error(missingManifest)
    files = loaded
    return loaded
  }

  function zip(): Buffer {
    if (archive !== null) return archive
    const entries: ZipEntry[] = loadFiles().map((file) => ({
      name: `${ASSISTANT_ARCHIVE_ROOT}/${file.name}`,
      data: file.body,
    }))
    archive = buildZip(entries)
    return archive
  }

  function descriptor(): AssistantDescriptor {
    if (summary !== null) return summary
    const loaded = loadFiles()
    const bytes = zip()
    summary = {
      version: readManifestVersion(loaded),
      files: loaded.map((file) => ({ name: file.name, size: file.body.length })),
      zip: { filename: ASSISTANT_PACKAGE_FILENAME, bytes: bytes.length },
      nextStep: `下载 ${ASSISTANT_PACKAGE_FILENAME} 解压后，在浏览器扩展页打开「开发者模式」，用「加载已解压的扩展程序」选中 ${ASSISTANT_ARCHIVE_ROOT} 文件夹，然后刷新问财结果页`,
    }
    return summary
  }

  function asset(name: string): AssistantAsset | null {
    if (typeof name !== 'string' || name === '') return null
    const file = loadFiles().find((candidate) => candidate.name === name)
    if (file === undefined) return null
    const type = CONTENT_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream'
    return { body: file.body, type }
  }

  return { descriptor, zip, asset }
}
