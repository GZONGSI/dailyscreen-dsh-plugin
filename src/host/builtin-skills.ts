import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface BuiltinSkill {
  name: string
  description: string
  content: string
}

/** 只读取插件自带的 skills/<名称>/SKILL.md。打包时严格检查，运行时可逐项报告错误。 */
export function loadBuiltinSkills(pluginRoot: string, warn?: (message: string) => void): BuiltinSkill[] {
  const root = join(pluginRoot, 'skills')
  const skills: BuiltinSkill[] = []
  function report(name: string, error: unknown) {
    const message = '未加载 ' + name + '：' + (error instanceof Error ? error.message : String(error))
    if (!warn) throw new Error(message)
    warn(message)
  }

  let names: string[]
  try {
    names = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  } catch (error) {
    report('skills', error)
    return skills
  }
  for (const name of names) {
    const path = join(root, name, 'SKILL.md')
    if (!existsSync(path)) continue
    try {
      const raw = readFileSync(path, 'utf8')
      const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
      if (!match) throw new Error('SKILL.md 缺少头部声明')
      const meta: Record<string, string> = {}
      for (const line of match[1]!.split(/\r?\n/)) {
        const field = /^(name|description):\s*(.*)$/.exec(line)
        if (field) meta[field[1]!] = field[2]!.trim().replace(/^["']|["']$/g, '')
      }
      if (meta.name !== name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        throw new Error('name 应与目录名一致，使用小写字母、数字和连字符')
      }
      if (!meta.description || !match[2]!.trim()) throw new Error('请填写 description 和正文')
      skills.push({ name, description: meta.description, content: match[2]! })
    } catch (error) {
      report('skills/' + name + '/SKILL.md', error)
    }
  }
  return skills
}
