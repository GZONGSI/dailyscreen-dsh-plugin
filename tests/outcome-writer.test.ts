import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createOutcomeFileWriter,
  OutcomeFileFailure,
  readOutcomeFile,
  type FileSystemLike,
} from '../src/host/outcome-writer.ts'

const session = { id: 'session' }
const policy = { mode: 'workspace-write' as const, workspaceRoot: process.cwd() }
const sandboxPolicy = { resolve: () => policy }
const bytes = Uint8Array.of(0, 255, 128, 13, 10)
const pdf = { session, path: 'nested/report.pdf', format: 'pdf' as const, text: null, bytes }
const markdown = { session, path: 'note.md', format: 'markdown' as const, text: '# 标题', bytes: null }

function fakeFs(): FileSystemLike {
  return {
    async resolve(path) { return { displayPath: path } },
    processPath: target => target.displayPath,
    async stat() { return undefined },
    async writeText() { throw new Error('不应写入文本') },
    async writeBytes() { throw new Error('不应写入字节') },
    async readBytes() { throw new Error('文件不存在') },
  }
}

for (const request of [markdown, pdf, { ...pdf, path: 'nested/report.docx', format: 'docx' as const }]) {
  test(`${request.format} 按当前会话权限原样提交内容、写入条件与取消信号`, async () => {
    const fs = fakeFs()
    const signal = new AbortController().signal
    const intent = { kind: 'createIfAbsent' as const }
    let saved = false
    fs.stat = async () => saved ? { type: 'file' } : undefined
    const write = async (target: { displayPath: string }, data: string | Uint8Array, expected?: unknown, abort?: AbortSignal, permissions?: unknown) => {
      assert.equal(target.displayPath, request.path)
      assert.equal(data, request.text ?? request.bytes)
      assert.equal(expected, intent)
      assert.equal(abort, signal)
      assert.equal(permissions, policy)
      saved = true
      return { operation: 'create' as const, version: 'v1' }
    }
    if (request.text === null) fs.writeBytes = write
    else fs.writeText = write
    const writer = createOutcomeFileWriter({
      pluginRoot: '.', fs,
      sandboxPolicy: { resolve(input) { assert.equal(input?.session, session); return policy } },
    })
    const result = await writer({ ...request, signal, intent })
    assert.equal(result.operation, 'create')
    assert.equal(result.version, 'v1')
    assert.equal(result.bytes, Buffer.byteLength(request.text ?? request.bytes))
  })
}

test('宿主拒绝文本或二进制写入时保留路径和重试提示', async () => {
  const fs = fakeFs()
  fs.writeBytes = fs.writeText = async () => {
    throw Object.assign(new Error('只读会话'), { code: 'FS_SANDBOX_DENIED' })
  }
  const writer = createOutcomeFileWriter({ pluginRoot: '.', fs, sandboxPolicy })
  for (const request of [markdown, pdf]) {
    await assert.rejects(writer(request), (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'sandbox-denied')
      assert.equal(error.path, request.path)
      assert.equal(error.retryable, true)
      assert.match(error.nextStep ?? '', /重试/)
      return true
    })
  }
})

test('缺少会话策略或文件服务时不写入', async () => {
  const fs = fakeFs()
  await assert.rejects(createOutcomeFileWriter({ pluginRoot: '.', fs })(pdf), { code: 'sandbox-unavailable' })
  await assert.rejects(createOutcomeFileWriter({ pluginRoot: '.', sandboxPolicy })(markdown), { code: 'file-write-failed' })
})

test('二进制写入后无法确认文件存在时不报告成功', async () => {
  const fs = fakeFs()
  fs.writeBytes = async () => ({ operation: 'create' })
  const writer = createOutcomeFileWriter({ pluginRoot: '.', fs, sandboxPolicy })
  await assert.rejects(writer(pdf), { code: 'file-write-failed', message: /写入后读不到/ })
})

test('readOutcomeFile 读回字节，缺失文件给出 file-read-failed', async () => {
  const fs = fakeFs()
  await assert.rejects(readOutcomeFile({ fs }, pdf), { code: 'file-read-failed' })
  fs.stat = async () => ({ type: 'file', size: bytes.length })
  fs.readBytes = async () => bytes
  assert.deepEqual((await readOutcomeFile({ fs }, pdf)).bytes, bytes)
})
