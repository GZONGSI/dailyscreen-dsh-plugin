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
  DailyscreenMonitorArgs,
  DailyscreenNoteArgs,
  DailyscreenOutcomeArgs,
  DailyscreenReadArgs,
} from '../contracts/collaboration.ts'
import { OUTCOME_FORMATS } from '../contracts/outcome.ts'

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
        /** 会话当前工作目录；成果文件相对路径的解析基准。 */
        cwd?: string
      }
    }
  }
}

/** Adapter 提供给三个工具的真实实现。 */
export interface CollaborationToolHost {
  runRead(args: DailyscreenReadArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
  runDecide(args: DailyscreenDecideArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
  runNote(args: DailyscreenNoteArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
  runMonitor(args: DailyscreenMonitorArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
  runOutcome(args: DailyscreenOutcomeArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>>
}

/** 可定位的领域工具失败：Adapter 抛出它，工具边界统一转成结构化信封。 */
export class CollaborationToolFailure extends Error {
  readonly code: string
  readonly nextStep: string | undefined
  /** 自动生成/调用方给定的领域请求身份；传输超时时必须回显以便按原身份查回执。 */
  readonly requestId: string | undefined
  /** 失败是否可通过修正条件/重试解决；工具信封会原样带出。 */
  readonly retryable: boolean | undefined

  constructor(code: string, message: string, nextStep?: string, requestId?: string, retryable?: boolean) {
    super(message)
    this.name = 'CollaborationToolFailure'
    this.code = code
    this.nextStep = nextStep
    this.requestId = requestId
    this.retryable = retryable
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
        ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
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
    receipt: { oneOf: [{ type: 'object' }, { type: 'null' }] },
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
      '要分析引用范围内的行情时用 kind="market" + securityId：返回同一份已提交行情的日线、换手率、',
      '区间统计与覆盖；start/end 限定窗口与统计，before+limit 向前翻页，缺失与口径如实保留；',
      'turnoverSource 给出换手率实际采用的来源。',
      'kind="batch" 读取指定原始导入批次在当前只读范围内的证券及研究日末归类证据，需要 batchId 与 asOf。',
      '写入前必须读取对象当前版本；范围外的对象会被拒绝。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: {
          type: 'string',
          enum: ['scope', 'candidate', 'queue', 'observation', 'notes', 'search', 'receipt', 'context', 'market', 'batch'],
          description: '要读取的事实种类；context 读取本条输入采用的页面对象引用，market 读取引用范围内的行情',
        },
        candidateId: { type: 'string', description: '候选 id（与 securityId 同形，如 000001.SZ）' },
        securityId: { type: 'string', description: '证券身份，如 600000.SH（kind=market 必填）' },
        query: { type: 'string', description: '查找词（kind=search）' },
        requestId: { type: 'string', description: '要读回执的领域 requestId（kind=receipt）' },
        batchId: { type: 'string', description: 'kind=batch：导入批次 ID，可从候选的 sources 核对' },
        asOf: { type: 'string', description: 'kind=batch：研究日，北京时间日末，YYYY-MM-DD' },
        contextRef: {
          type: 'string',
          description: '页面对象引用 id：kind=context 选择要读的引用；kind=market 用它只取其中一条引用作为范围',
        },
        filter: {
          type: 'object',
          additionalProperties: false,
          description: '可选列表条件（只解释来源，不扩大固定范围）',
          properties: FILTER_PROPERTIES,
        },
        start: { type: 'string', description: 'kind=market：统计与分页窗口起始日 YYYY-MM-DD' },
        end: { type: 'string', description: 'kind=market：统计与分页窗口结束日 YYYY-MM-DD' },
        before: { type: 'string', description: 'kind=market：只取该日之前的行情（排他游标，用于向前翻页）' },
        period: { type: 'string', enum: ['day', 'week', 'month'], description: 'kind=market：序列周期，缺省 day' },
        offset: { type: 'integer', minimum: 0, description: '分页偏移，默认 0' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: '分页大小（kind=market 的日线上限 1000）' },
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
      '写入选股结果：归类（later/dismiss/reclassify/clear）、观察（observe/leave）',
      '与组内星标（star）。必须带读到的最新版本；每次调用返回真实回执，',
      '同一个 requestId 只产生一次效果。观察类动作一次只处理一只证券；',
      'clear 只清理 items 里显式列出的已勾选证券，不接受整库或按日范围；',
      'star 需要已存在该观察关系，并带目标组、证券、目标星标、可选理由与读到的组版本。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['later', 'dismiss', 'reclassify', 'clear', 'observe', 'leave', 'star'],
          description: '业务动作',
        },
        items: {
          type: 'array',
          maxItems: 500,
          description: '逐股动作（归类与 clear 必填；观察类动作只接受 1 项）',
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
        groupId: { type: 'string', description: 'action=star：目标观察组 id' },
        securityId: { type: 'string', description: 'action=star：目标证券身份，如 600000.SH' },
        starred: { type: 'boolean', description: 'action=star：目标星标状态（true 加星，false 取消）' },
        reason: { type: 'string', description: 'action=star：可选关注理由（取消星标时忽略）' },
        expectedRevision: {
          type: 'integer',
          minimum: 0,
          description: 'action=star：读到的该观察组 revision',
        },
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

  const monitor = toolDefinition(
    'dailyscreen_monitor',
    [
      '读取监控事实与调整监控规则。status/rules 是全局只读事实，不需要委派；',
      'hits/hit 优先读本条输入附上的监控提示引用（contextRef），按引用固定的评估日与结果 ID',
      '读回当次发布的旧结果；没有引用时按本次交付固定的证券/观察组范围读取。',
      '没有证券的规则管理委派不能读取全天命中。',
      'run 按需评估到期交易日；rule.update 生成新的规则版本，需要本次输入被单独授予',
      'monitoring（规则管理）范围；R6 可用 scope.groupIds 收窄作用观察组（空数组=全部观察组）。',
      '已发布结果与已留存复盘不会被版本调整改写。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'hits', 'hit', 'rules', 'run', 'rule.update'],
          description: '读取（status/hits/hit/rules）、按需评估（run）或调整规则（rule.update）',
        },
        date: { type: 'string', description: '评估交易日 YYYY-MM-DD（hits/hit）；引用固定了评估日时必须一致' },
        ruleKey: { type: 'string', description: '规则身份 R1/R2/R3/R5/R6/R9' },
        securityId: { type: 'string', description: '按证券筛选（hits）；hits/hit 只接受本次输入固定范围内的对象' },
        groupId: { type: 'string', description: '按观察组筛选（hits）；hits/hit 只接受本次输入固定的观察组' },
        subjectKind: { type: 'string', enum: ['security', 'group'], description: 'hit 的主体种类' },
        subjectId: { type: 'string', description: 'hit 的主体身份（证券或组 id）' },
        contextRef: {
          type: 'string',
          description: '本步采用的页面引用 id：hits/hit 用它读取监控提示固定的评估日与结果；多条引用时必填',
        },
        ruleKeys: { type: 'array', items: { type: 'string' }, description: 'run 只评估这些规则' },
        params: { type: 'object', description: 'rule.update 的新参数（与当前版本合并）' },
        scope: {
          type: 'object',
          additionalProperties: false,
          description: 'rule.update 的作用范围；R6 用 groupIds，空数组表示全部观察组',
          properties: {
            groupIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'R6 作用观察组 id 列表；空数组=全部观察组',
            },
          },
        },
        enabled: { type: 'boolean', description: 'rule.update 的启停' },
        expectedVersion: { type: 'integer', minimum: 1, description: 'rule.update 读到的当前版本' },
        note: { type: 'string', description: 'rule.update 的调整说明' },
        requestId: { type: 'string', description: '幂等身份；缺省由 Host 生成并在返回里回显' },
      },
      required: ['action'],
    },
    async (args, exec) => {
      try {
        return await host.runMonitor(args as DailyscreenMonitorArgs, exec)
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

  const outcome = toolDefinition(
    'dailyscreen_outcome',
    [
      '把一次分析保存为 DSH 工作区的普通成果文件，或校验已保存的成果。',
      'prepare 先返回可核对的戳：生成时间与时区、稳定证券对象及实际采用范围、形成缘由、行情数据截至日；只读不写。',
      'save 用同一份戳渲染 Markdown/HTML/Word/PDF，经当前会话的文件与执行权限保存，返回实际工作区路径和写后校验。',
      'validate 按路径读回文件并核对戳；权限或读取失败会给出可重试的真实原因。',
      'start/end 必须是这次分析实际采用的行情区间，并且已先按同一区间调用 dailyscreen_read kind="market"；',
      'prepare/save 复用那次读取的截至日与覆盖，不会重新取数。缺少读取时返回 market-read-required。',
      '正文由你按任务撰写。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['prepare', 'save', 'validate'], description: 'prepare / save / validate' },
        format: {
          type: 'string',
          enum: [...OUTCOME_FORMATS],
          description: 'prepare/save 的文件格式；validate 可省略（按扩展名判断）',
        },
        title: { type: 'string', maxLength: 200, description: '成果标题（save 必填；prepare 可用默认）' },
        purpose: { type: 'string', maxLength: 1000, description: '形成缘由：为什么保存这份成果（prepare/save 必填）' },
        body: { type: 'string', maxLength: 60000, description: 'save 的分析正文（Markdown 风格）' },
        start: { type: 'string', description: '实际采用行情的起始日 YYYY-MM-DD（prepare/save 必填）' },
        end: { type: 'string', description: '实际采用行情的结束日 YYYY-MM-DD（prepare/save 必填）' },
        path: { type: 'string', description: 'save 的保存路径；validate 必填。缺省保存到工作区 dailyscreen/outcomes/' },
        contextRefs: {
          type: 'array',
          items: { type: 'string' },
          description: '只使用这些本步引用；缺省用本步全部页面对象引用，没有引用时用已交付范围',
        },
      },
      required: ['action'],
    },
    async (args, exec) => {
      try {
        return await host.runOutcome(args as DailyscreenOutcomeArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  )

  return [read, decide, note, monitor, outcome]
}
