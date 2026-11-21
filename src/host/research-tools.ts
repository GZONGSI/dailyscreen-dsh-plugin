/**
 * 两个研究领域工具的手写定义：`dailyscreen_research` / `dailyscreen_artifact`。
 *
 * 与协作工具相同的原则：不 import 宿主包、不用 defineTool DSL，只提供
 * `{ name, description, parameters, output, execute }`；失败返回
 * `{ error: { code, message, nextStep? } }` 的结构化信封。真正的 Core 调用、
 * 固定输入归属核对与写入 begin/settle 都在 `CollaborationAdapter` 里。
 *
 * @module host/research-tools
 */

import type { DailyscreenArtifactArgs, DailyscreenResearchArgs } from '../contracts/research.ts'
import {
  toolErrorEnvelope,
  type CollaborationToolExecution,
  type ToolDefinitionLike,
} from './collaboration-tools.ts'

/** Adapter 提供给两个研究工具的真实实现。 */
export interface ResearchToolHost {
  runResearch(
    args: DailyscreenResearchArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>>
  runArtifact(
    args: DailyscreenArtifactArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>>
}

/** 所有工具共用的宽松输出 schema：成功是契约类型，失败是 `{ error }` 信封。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  description: '研究快照/成果投影，或 { error: { code, message, nextStep? } }',
  properties: {
    requestId: { type: 'string' },
    status: { type: 'string' },
    receipt: { type: 'object' },
    result: { type: 'object' },
    snapshot: { type: 'object' },
    securities: { type: 'array' },
    items: { type: 'array' },
    total: { type: 'integer' },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    artifact: { type: 'object' },
    index: { type: 'object' },
    versions: { type: 'array' },
    selection: { type: 'object' },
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

const SNAPSHOT_TITLE = {
  type: 'string',
  maxLength: 200,
  description: '报告标题',
} as const

const EVIDENCE_ITEM = {
  type: 'object',
  additionalProperties: false,
  description: '一条可核对依据：固定输入、固定输入里的某只证券或某一行数据',
  properties: {
    evidenceId: { type: 'string', description: '稳定标识；缺省用 evidence-<序号>' },
    kind: {
      type: 'string',
      enum: ['snapshot', 'snapshot.security', 'snapshot.row'],
      description: '依据种类',
    },
    securityId: { type: 'string', description: 'snapshot.security/row 必填，如 600000.SH' },
    date: { type: 'string', description: 'snapshot.row 必填，固定输入里已有的行情日' },
    summary: { type: 'string', maxLength: 500, description: '人读摘要' },
  },
  required: ['kind'],
} as const

/**
 * 构造两个研究工具定义。注册与条件可见性由 Adapter 负责；这里只负责参数/输出
 * schema 与把模型参数原样交给 Adapter。
 */
export function createResearchToolDefinitions(host: ResearchToolHost): ToolDefinitionLike[] {
  const research = toolDefinition(
    'dailyscreen_research',
    [
      '读取本次委派固定的研究输入（快照）。先用 action="list" 或 "read" 确认快照、实际范围、覆盖/缺失、单位与来源；',
      '预览是有意截断的，需要完整数据时用 action="data" 按 securityId 分页读取。',
      '只能读取本条输入固定的快照；覆盖缺口与未知值要如实说明，不要用 0 或估算值填补。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'data'],
          description: 'list=固定输入列表；read=摘要+预览；data=按页读取完整数据',
        },
        snapshotId: { type: 'string', description: '固定输入 id（snap-…）；read/data 必填' },
        securityId: { type: 'string', description: 'data 必填：固定输入里的证券身份' },
        offset: { type: 'integer', minimum: 0, description: 'data 分页偏移，默认 0' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'data 分页大小，默认 200' },
      },
      required: ['action'],
    },
    async (args, exec) => {
      try {
        return await host.runResearch(args as DailyscreenResearchArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  )

  const artifact = toolDefinition(
    'dailyscreen_artifact',
    [
      '读取/解析结构化成果，或在固定输入上采用一份报告。',
      'adopt 需要 snapshotId、标题、正文、至少一条论断与证据；图表数值随版本固定，日期必须存在于固定输入。',
      '图表标题可以重复、行位置可以变化：选区用 action="resolve" 与 objectKind/objectId 解析，不要按标题或行号猜测。',
      '同一个 requestId 只发布一次；结果未知时先 read 或按原 requestId 重试，不要换身份。',
    ].join(''),
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'resolve', 'adopt'],
          description: 'list=成果列表；read=完整版本；resolve=精确选区；adopt=采用/修订',
        },
        artifactId: { type: 'string', description: 'list/read/resolve 用；修订时 adopt 也传' },
        version: { type: 'integer', minimum: 1, description: 'read/resolve 的目标版本；缺省最新' },
        objectKind: {
          type: 'string',
          enum: ['chart', 'claim', 'row'],
          description: 'resolve 必填：对象种类',
        },
        objectId: {
          type: 'string',
          description: 'resolve 必填：图表/论断 id 或 `<chartId>:row:<1 起行号>`',
        },
        snapshotId: { type: 'string', description: 'adopt 必填：本条输入固定的快照' },
        title: SNAPSHOT_TITLE,
        body: { type: 'string', maxLength: 20000, description: 'adopt 必填：报告正文' },
        changeNote: { type: 'string', maxLength: 1000, description: '修订时说明本版变化' },
        claims: {
          type: 'array',
          maxItems: 50,
          description: 'adopt 必填：论断；evidenceRefs 必须指向下面 evidence 的 id',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              claimId: { type: 'string', description: '稳定标识；缺省 claim-<序号>' },
              text: { type: 'string', maxLength: 4000 },
              evidenceRefs: { type: 'array', items: { type: 'string' } },
            },
            required: ['text'],
          },
        },
        charts: {
          type: 'array',
          maxItems: 6,
          description: '可选图表；每一行数据都要能在固定输入里核对',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              chartId: { type: 'string', description: '稳定标识；缺省 chart-<序号>' },
              title: { type: 'string', maxLength: 200 },
              kind: { type: 'string', enum: ['line', 'bar', 'table'] },
              x: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  label: { type: 'string', maxLength: 80 },
                  unit: { type: 'string', maxLength: 40 },
                },
                required: ['label'],
              },
              categories: { type: 'array', maxItems: 500, items: { type: 'string' } },
              series: {
                type: 'array',
                maxItems: 8,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    label: { type: 'string', maxLength: 80 },
                    unit: { type: 'string', maxLength: 40 },
                    values: { type: 'array', items: { type: ['number', 'null'] } },
                  },
                  required: ['label', 'unit', 'values'],
                },
              },
              evidenceRef: { type: 'string', description: '指向 evidence 的 evidenceId' },
              note: { type: 'string', maxLength: 1000 },
            },
            required: ['title', 'kind', 'x', 'categories', 'series', 'evidenceRef'],
          },
        },
        evidence: {
          type: 'array',
          maxItems: 24,
          description: 'adopt 必填：至少一条固定输入/证券/数据行依据',
          items: EVIDENCE_ITEM,
        },
        sources: {
          type: 'array',
          maxItems: 20,
          description: '实际采用的来源与版本；固定输入里的市场来源会自动合并',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string' },
              name: { type: 'string', maxLength: 80 },
              version: { type: 'string', maxLength: 80 },
            },
            required: ['kind', 'name'],
          },
        },
        methods: {
          type: 'array',
          maxItems: 20,
          description: '实际采用的方法/知识版本；07 按 methodId 接回引用关系',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              methodId: { type: 'string' },
              kind: { type: 'string', enum: ['method', 'knowledge', 'other'] },
              name: { type: 'string', maxLength: 80 },
              version: { type: 'string', maxLength: 40 },
            },
            required: ['name', 'version'],
          },
        },
        requestId: { type: 'string', description: '幂等身份；缺省由 Host 生成并在返回里回显' },
        offset: { type: 'integer', minimum: 0, description: 'list 分页偏移' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 分页大小' },
      },
      required: ['action'],
    },
    async (args, exec) => {
      try {
        return await host.runArtifact(args as DailyscreenArtifactArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  )

  return [research, artifact]
}
