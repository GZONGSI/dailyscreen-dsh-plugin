import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat as fileStat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { loadBuiltinSkills } from '../src/host/builtin-skills.ts'
import { createOutcomeFileWriter, type FileSystemLike } from '../src/host/outcome-writer.ts'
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
  const env = { pluginRoot: root }
  for (const action of ['read-method', 'save-method']) {
    await assert.rejects(accessResearchFile(env, cwd, {}, { action, name: 'review' }, global), { code: 'outside-project' })
  }
  const name = 'dailyscreen-method-stock-review'
  await assert.rejects(accessResearchFile(env, homedir(), {}, { action: 'copy-method', name }, { name }), { code: 'outside-project' })
  const linked = join(cwd, '.agents', 'skills', 'linked')
  await symlink(join(root, '.agents', 'skills', 'review'), linked, 'junction')
  assert.deepEqual(await projectMethods(cwd, [{ ...global, name: 'linked', path: join(linked, 'SKILL.md') }]), [])
})

function workbenchEnv(root: string, cwd: string, session: object) {
  const fs: FileSystemLike = {
    async resolve(path: string, opts?: { cwd?: string }) {
      const absolute = resolve(opts?.cwd ?? cwd, path)
      return { displayPath: absolute, targetKey: absolute }
    },
    processPath: (target: { displayPath: string }) => target.displayPath,
    async stat(target: { displayPath: string }) {
      try {
        const info = await fileStat(target.displayPath)
        return info.isFile()
          ? { type: 'file' as const, size: info.size, version: String(info.mtimeMs) }
          : { type: info.isDirectory() ? 'directory' as const : 'other' as const }
      } catch {
        return undefined
      }
    },
    async writeBytes(): Promise<never> { throw new Error('复制方法只能写文本') },
    async writeText(target, text, intent, _signal, policy) {
      assert.deepEqual(policy, { mode: 'workspace-write', workspaceRoot: cwd })
      if ((intent as { kind: string }).kind === 'createIfAbsent' && await fs.stat(target)) {
        throw Object.assign(new Error('已存在'), { code: 'FS_NOT_OBSERVED' })
      }
      await mkdir(dirname(target.displayPath), { recursive: true })
      await writeFile(target.displayPath, text, 'utf8')
      return { operation: 'create' as const, version: String((await fileStat(target.displayPath)).mtimeMs) }
    },
    async readBytes(target: { displayPath: string }) {
      return new Uint8Array(await readFile(target.displayPath))
    },
  }
  return {
    pluginRoot: root,
    fs,
    sandboxPolicy: {
      resolve: (input?: { session?: unknown; mode?: string }) => {
        assert.equal(input?.session, session)
        return { mode: input?.mode === 'workspace-write' ? 'workspace-write' as const : 'read-only' as const, workspaceRoot: cwd }
      },
    },
  }
}

test('复制内置方法到项目只经宿主文本写入，缺失的 .agents 父目录不依赖子进程创建', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-copy-method-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  await mkdir(cwd, { recursive: true })
  const pluginRoot = resolve(import.meta.dirname, '..')
  const name = 'dailyscreen-method-stock-review'
  const method = loadBuiltinSkills(pluginRoot).find(item => item.name === name)
  assert.ok(method, '内置复盘方法应可由宿主发现')
  const session = {}
  const env = workbenchEnv(pluginRoot, cwd, session)
  const copied = await accessResearchFile(env, cwd, session, { action: 'copy-method', name }, method)
  const localName = `${name}-local`
  const target = join(cwd, '.agents', 'skills', localName, 'SKILL.md')
  const saved = await readFile(target, 'utf8')
  assert.equal(copied.path, target)
  assert.equal(copied.methodName, localName)
  assert.equal(copied.text, saved)
  assert.match(saved, new RegExp(`^name: ${localName}$`, 'm'))
  assert.ok(saved.endsWith(method.content))
  const updated = await accessResearchFile(env, cwd, session, {
    action: 'save-method', name: localName, path: target, version: copied.version, text: '我的方法',
  }, { name: localName, path: target })
  assert.equal(updated.text, '我的方法')
  await assert.rejects(accessResearchFile(env, cwd, session, { action: 'copy-method', name }, { name }), { code: 'method-exists' })
  assert.equal(await readFile(target, 'utf8'), '我的方法')
})

test('只读会话的人工保存限于工作区成果，不影响 Agent 权限，也不覆盖其他修改', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-manual-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  await mkdir(join(cwd, 'dailyscreen/outcomes'), { recursive: true })
  const session = {}
  const env = workbenchEnv(root, cwd, session)
  const access = (request: Record<string, unknown>) => accessResearchFile(env, cwd, session, request)
  for (const ext of ['md', 'html']) {
    const path = 'dailyscreen/outcomes/report.' + ext
    await writeFile(join(cwd, path), '原文')
    const { version } = await access({ action: 'read', path })
    const save = { action: 'save', path, version, text: '人工修改', mode: 'danger-full-access' }
    await assert.rejects(access({ ...save, version: 'old' }), { code: 'research-file-changed' })
    assert.equal((await access(save)).text, '人工修改')
    assert.equal(env.sandboxPolicy.resolve({ session }).mode, 'read-only')
  }
  const path = 'dailyscreen/outcomes/report.md'
  const save = { action: 'save', path, version: (await access({ action: 'read', path })).version, text: '冲突修改' }
  for (const invalid of ['other.md', 'dailyscreen/outcomes/../other.md', 'dailyscreen/outcomes/x.pdf', join(root, 'outside.md')]) {
    await assert.rejects(access({ ...save, path: invalid }), { code: 'invalid-input' })
  }
  env.fs.writeText = async (_target, _text, _intent, _signal, policy) => {
    const code = (policy as { mode: string }).mode === 'read-only' ? 'FS_SANDBOX_DENIED' : 'FS_STALE_VERSION'
    throw Object.assign(new Error(code), { code })
  }
  await assert.rejects(access(save), { code: 'research-file-changed' })
  await assert.rejects(createOutcomeFileWriter(env)({ session, cwd, path, text: 'Agent', bytes: null, format: 'markdown' }), { code: 'sandbox-denied' })
  assert.equal(await readFile(join(cwd, path), 'utf8'), '人工修改')
  const linked = join(root, 'linked')
  await mkdir(linked)
  await symlink(join(cwd, 'dailyscreen'), join(linked, 'dailyscreen'), 'junction')
  await assert.rejects(accessResearchFile(workbenchEnv(root, linked, session), linked, session, save), { code: 'outside-workspace' })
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
