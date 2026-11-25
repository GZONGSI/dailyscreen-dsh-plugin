/**
 * 三个领域工具的手写定义：`dailyscreen_read` / `dailyscreen_decide` / `dailyscreen_note`。
 *
 * 这里刻意不 import 宿主包、也不使用 `defineTool` DSL：DSH 的 `ToolDefinition` 只要能
 * 提供 `{ name, description, parameters, output: { schema, render }, execute }` 就能注册
 * （`.local/probe/05/wiring-report.md` 第 1 条，rc.5 的 `output` 必填）。
 *
 * 参数与返回按 `src/contracts/collaboration.ts` 的 `Dailyscreen*Args` / `ScopeView` /
 * `DomainToolResult`；实际的 Core 调用、范围核对、写 begin/settle 都在 Adapter 里。
 * 工具执行失败时返回 `{ error: { code, message, nextStep? } }` 的结构化结果，而不是
 * 抛出裸异常：模型能读到可定位的错误码，SKILL.md 也会教它按错误码停下或改读事实。
 * @module host/collaboration-tools
 */

import type {
  DailyscreenDecideArgs,
  DailyscreenNoteArgs,
  DailyscreenReadArgs,
} from '../contracts/collaboration.ts'

/** 工具执行上下文里 Adapter 真正需要的成员（`exec.agent` 契约上可能缺失）。 */
export interface CollaborationToolExecution {
  callId: string
  signal?: AbortSignal
  agent?: {
    id: string
    status?: 'idle' | 'running'
    session?: {
      header?: {
        origin?: 'subagent' | string
        parentSession?: string
      }
    }
  }
}

/** Adapter 提供给三个工具的真实实现。 */
export interface CollaborationToolHost {
  runRead(args: DailyscreenReadArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
  runDecide(args: DailyscreenDecideArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
  runNote(args: DailyscreenNoteArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
}

/** 可定位的领域工具失败：Adapter 抛出它，工具边界统一转成结构化信封。 */
export class CollaborationToolFailure extends Error {
  readonly code: string
  readonly nextStep: string | undefined
  /** 自动生成/调用方给定的领域请求身份；传输超时时必须回显以便按原身份查回执。 */
  readonly requestId: string | undefined

  constructor(code: string, message: string, nextStep?: string, requestId?: string) {
    super(message)
    this.name = 'CollaborationToolFailure'
    this.code = code
    this.nextStep = nextStep
    this.requestId = requestId
  }
}

/**
 * 工具失败信封。返回值是 canonical JSON：模型读到的是 `code`/`message`/`nextStep`，
 * 而不是宿主生成的堆栈；SKILL.md 按同一组错误码说明下一步。
 */
export function toolErrorEnvelope(error: unknown): Record<string, unknown> {
  if (error instanceof CollaborationToolFailure) {
    return {
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      error: {
        code: error.code,
        message: error.message,
        ...(error.nextStep === undefined ? {} : { nextStep: error.nextStep }),
        ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      },
    }
  }
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    const failure = error as { code: string; message?: unknown }
    return {
      error: {
        code: failure.code,
        message: typeof failure.message === 'string' ? failure.message : String(failure.message ?? ''),
      },
    }
  }
  return {
    error: {
      code: 'internal',
      message: error instanceof Error ? error.message : String(error),
    },
  }
}

/** 手写的最小 ToolDefinition 形状；不 import 宿主包，避免 Profile 解析失败。 */
export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: unknown, exec: CollaborationToolExecution) => Promise<unknown>
}

const FILTER_PROPERTIES = {
  importDate: { type: 'string', description: '导入日 YYYY-MM-DD；只解释来源，不参与范围判定' },
  states: { type: 'array', items: { type: 'string' }, description: '候选状态列表（如 pending/later）' },
  scope: { type: 'string', enum: ['unprocessed', 'processed'], description: '处理范围' },
  search: { type: 'string', description: '搜索词' },
  sort: { type: 'string', description: '排序标识（排序字段:方向）' },
  groupId: { type: 'string', description: '观察组 id' },
} as const

/** 所有工具共用的宽松输出 schema：成功是契约类型，失败是 `{ error }` 信封。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  description: 'DomainToolResult，或 { error: { code, message, nextStep? } }',
  properties: {
    requestId: { type: 'string' },
    status: { type: 'string' },
    receipt: { type: 'object' },
    result: { type: 'object' },
    kind: { type: 'string' },
    sessionId: { type: 'string' },
    inputId: { type: 'string' },
    scope: { type: 'object' },
    reference: { type: 'object' },
    authorization: { type: 'object' },
    hold: { type: 'object' },
    contextRef: { type: 'string' },
    nativeMessageId: { type: 'string' },
    conditions: { type: 'object' },
    label: { type: 'string' },
    fixedAt: { type: 'string' },
    items: { type: 'array' },
    total: { type: 'integer' },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    view: { type: 'object' },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        nextStep: { type: 'string' },
      },
      required: ['code', 'message'],
    },
  },
  additionalProperties: true,
} as const

function renderValue(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function toolDefinition(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  execute: ToolDefinitionLike['execute'],
): ToolDefinitionLike {
  return {
    name,
    description,
    parameters,
    output: { schema: OUTPUT_SCHEMA as unknown as Record<string, unknown>, render: renderValue },
    execute,
  }
}

/**
 * 构造三个工具定义。注册和条件可见性由 Adapter 负责；这里只负责参数/输出 schema 与
 * 把模型参数原样交给 Adapter。
 */
export function createCollaborationToolDefinitions(host: CollaborationToolHost): ToolDefinitionLike[] {
  const read = toolDefinition(
    'dailyscreen_read',
    [
      '读取 DailyScreen 领域事实。先用 kind="scope" 确认本次输入固定采用的证券范围与授权依据，',
      '再按需要读 candidate（含 revision）、queue、observation、notes、search，或按 requestId 读回执。',
      '本条输入附有页面对象引用时，用 kind="context" 读取实际采用的引用依据；多条引用用 contextRef 指定。',
      '写入前必须读取对象当前版本；范围外的对象会被拒绝。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: {
          type: 'string',
          enum: ['scope', 'candidate', 'queue', 'observation', 'notes', 'search', 'receipt', 'context'],
          description: '要读取的事实种类；context 读取本条输入采用的页面对象引用',
        },
        candidateId: { type: 'string', description: '候选 id（与 securityId 同形，如 000001.SZ）' },
        securityId: { type: 'string', description: '证券身份，如 600000.SH' },
        query: { type: 'string', description: '查找词（kind=search）' },
        requestId: { type: 'string', description: '要读回执的领域 requestId（kind=receipt）' },
        contextRef: {
          type: 'string',
          description: '本条输入采用的页面对象引用 id（kind=context；多条引用时必须显式指定）',
        },
        filter: {
          type: 'object',
          additionalProperties: false,
          description: '可选列表条件（只解释来源，不扩大固定范围）',
          properties: FILTER_PROPERTIES,
        },
        offset: { type: 'integer', minimum: 0, description: '分页偏移，默认 0' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: '分页大小' },
      },
      required: ['kind'],
    },
    async (args, exec) => {
      try {
        return await host.runRead(args as DailyscreenReadArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  )

  const decide = toolDefinition(
    'dailyscreen_decide',
    [
      '写入选股结果：归类（later/dismiss/reclassify/cleanup）与观察（observe/skip/leave）。',
      '必须带读到的最新版本；每次调用返回真实回执，同一个 requestId 只产生一次效果。',
      '观察类动作一次只处理一只证券；需要批量时逐只调用并各自保留 requestId。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['later', 'dismiss', 'reclassify', 'cleanup', 'observe', 'skip', 'leave'],
          description: '业务动作',
        },
        items: {
          type: 'array',
          maxItems: 500,
          description: '逐股动作（归类必填；观察类动作只接受 1 项）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              candidateId: { type: 'string', description: '候选 id' },
              expectedRevision: { type: 'integer', minimum: 0, description: '读到的候选版本' },
            },
            required: ['candidateId', 'expectedRevision'],
          },
        },
        groupIds: { type: 'array', items: { type: 'string' }, description: '观察组 id（observe/leave 必填）' },
        expectedGroups: {
          type: 'array',
          description: '观察组版本（写入前读到的 revision）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              groupId: { type: 'string' },
              revision: { type: 'integer', minimum: 0 },
            },
            required: ['groupId', 'revision'],
          },
        },
        requestId: { type: 'string', description: '幂等身份；缺省由 Host 生成并在返回里回显' },
      },
      required: ['action'],
    },
    async (args, exec) => {
      try {
        return await host.runDecide(args as DailyscreenDecideArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  )

  const note = toolDefinition(
    'dailyscreen_note',
    [
      '写个股笔记：create 需要 securityId 与正文；update/delete 需要 noteId 与读到的版本。',
      '返回真实回执；结果未知时先用同一个 requestId 读回执，不要换身份重做。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'delete'], description: '笔记动作' },
        securityId: { type: 'string', description: 'create 必填：证券身份' },
        noteId: { type: 'string', description: 'update/delete 必填：笔记 id' },
        body: { type: 'string', maxLength: 10000, description: 'create/update 的正文' },
        expectedRevision: { type: 'integer', minimum: 0, description: 'update/delete 读到的版本' },
        requestId: { type: 'string', description: '幂等身份；缺省由 Host 生成并在返回里回显' },
      },
      required: ['action'],
    },
    async (args, exec) => {
      try {
        return await host.runNote(args as DailyscreenNoteArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  )

  return [read, decide, note]
}
