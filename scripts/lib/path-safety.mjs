/**
 * 隔离验收的路径安全：删除或覆盖前先核对解析后的真实路径、重解析点与归属。
 *
 * 这些规则只服务验收脚本，不进入产品运行时。核心原则是「只删本轮显式构造的路径」：
 * 调用方先给出正向白名单根，再逐段确认没有符号链接/联接点，最后才允许写或删。
 *
 * @module lib/path-safety
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

/** 单个路径项是否是重解析点（Windows 联接点同样按符号链接处理）。 */
export function isReparsePoint(target) {
  try {
    return lstatSync(target).isSymbolicLink()
  } catch {
    return true
  }
}

/**
 * 从 `target` 向上走到 `root`（不含 root）逐段检查重解析点。
 * 前置：`target` 与 `root` 的词法关系已由调用方确认在根内。
 */
export function hasReparseAncestor(root, target) {
  const resolvedRoot = path.resolve(root)
  let current = path.resolve(target)
  for (;;) {
    if (current !== resolvedRoot && existsSync(current) && isReparsePoint(current)) return true
    if (current === resolvedRoot) return false
    const parent = path.dirname(current)
    if (parent === current || !current.startsWith(`${resolvedRoot}${path.sep}`)) return true
    current = parent
  }
}

/** 词法上 `target` 必须是 `root` 的真子路径（不接受根本身）。 */
export function isLexicallyInside(root, target) {
  const resolvedRoot = path.resolve(root)
  const relative = path.relative(resolvedRoot, path.resolve(target))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** 已存在目标解析真实路径后仍在根内；不存在或解析失败一律拒绝。 */
export function realPathInside(root, target) {
  try {
    const realRoot = realpathSync.native(root)
    const realTarget = realpathSync.native(target)
    return realTarget !== realRoot && realTarget.startsWith(`${realRoot}${path.sep}`)
  } catch {
    return false
  }
}

/**
 * 一个尚未创建的新目录：词法在根内、沿途无重解析点、最近的已存在父目录解析后仍在根内。
 * 返回解析后的父目录，便于调用方创建。
 */
export function assertSafeNewDirectory(root, target, label) {
  if (!isLexicallyInside(root, target)) {
    throw new Error(`${label} 不在允许的根内：${target}（根 ${root}）`)
  }
  if (existsSync(target)) {
    throw new Error(`${label} 已存在，拒绝覆盖：${target}`)
  }
  if (hasReparseAncestor(root, target)) {
    throw new Error(`${label} 沿途包含重解析点，拒绝写入：${target}`)
  }
  let parent = path.dirname(path.resolve(target))
  while (!existsSync(parent)) {
    const next = path.dirname(parent)
    if (next === parent) break
    parent = next
  }
  try {
    const realRoot = realpathSync.native(root)
    const realParent = realpathSync.native(parent)
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`${label} 的父目录解析后不在根内：${target}`)
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('父目录解析后不在根内')) throw error
    throw new Error(`${label} 的父目录无法解析：${target}`)
  }
  return parent
}
