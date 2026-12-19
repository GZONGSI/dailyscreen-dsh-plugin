import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accessResearchFile, projectMethods } from '../src/host/research-files.ts'
import { listLocalResearch, readLocalResearch, storeLocalResearch } from '../src/host/local-research.ts'

test('同名全局 Skill、全局目录链接及用户主目录不属于项目研究方法', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-project-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  async function skill(dir: string) {
    const folder = join(dir, '.agents', 'skills', 'review')
    await mkdir(folder, { recursive: true })
    const path = join(folder, 'SKILL.md')
    await writeFile(path, 'review')
    return { name: 'review', description: 'sample', path }
  }
  const global = await skill(root)
  const project = await skill(cwd)
  assert.deepEqual(await projectMethods(cwd, [global, project]), [project])
  assert.deepEqual(await projectMethods(homedir(), [{ ...global, path: join(homedir(), '.agents/skills/review/SKILL.md') }]), [])
  const env = { pluginRoot: root, python: async () => null }
  for (const action of ['read-method', 'save-method']) {
    await assert.rejects(accessResearchFile(env, cwd, {}, { action, name: 'review' }, global.path), { code: 'outside-project' })
  }
  await assert.rejects(accessResearchFile(env, homedir(), {}, { action: 'copy-method', name: 'dailyscreen-method-selection-review' }), { code: 'outside-project' })
  const linked = join(cwd, '.agents', 'skills', 'linked')
  await symlink(join(root, '.agents', 'skills', 'review'), linked, 'junction')
  assert.deepEqual(await projectMethods(cwd, [{ ...global, name: 'linked', path: join(linked, 'SKILL.md') }]), [])
})

test('研究方法与成果文件分开保存，保留原始 Markdown 和同名修订版', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-methods-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = '---\r\nname: review\r\ndescription: "区间复盘"\r\n---\r\n# 方法'
  const save = (text: string) => storeLocalResearch(root, 'SKILL.md', Buffer.from(text), 'methods')
  const first = await save(source)
  assert.equal(first.title, 'review')
  assert.equal(first.description, '区间复盘')
  assert.equal((await save(source)).id, first.id)
  await save(source + '修订')
  assert.equal((await listLocalResearch(root, 'methods')).length, 2)
  assert.deepEqual(await listLocalResearch(root), [])
  assert.equal((await readLocalResearch(root, first.id, 'methods')).text, source)
  await assert.rejects(storeLocalResearch(root, 'bad.pdf', Buffer.from('bad'), 'methods'))
  await assert.rejects(save('  '))
})
