/**
 * `dailyscreen_knowledge` 工具定义：共享领域知识与方法的发现、读取、采用与授权写入。
 *
 * 与另外几个领域工具相同的原则：不 import 宿主包、不用 defineTool DSL，只提供
 * `{ name, description, parameters, output, execute }`；真正的 Core 调用、输入授权、
 * 版本冲突与"需要重新发现"的判断都在 `CollaborationAdapter`/Python Core 里。
 *
 * 工具只给已关联会话；方法正文另经宿主 Skills Interface 发现与加载，本工具负责把
 * 「加载了正文」变成一条绑定实际版本与内容的采用记录。
 *
 * @module host/knowledge-tools
 */

import type { DailyscreenKnowledgeArgs } from '../contracts/research.ts'
import {
  toolErrorEnvelope,
  type CollaborationToolExecution,
  type ToolDefinitionLike,
} from './collaboration-tools.ts'

/** Adapter 提供给知识工具的窄实现。 */
export interface KnowledgeToolHost {
  runKnowledge(
    args: DailyscreenKnowledgeArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>>
}

const OUTPUT_SCHEMA = {
  type: 'object',
  description: '共享知识/方法列表、版本详情或采用回执，或 { error: { code, message, nextStep? } }',
  properties: {
    requestId: { type: 'string' },
    status: { type: 'string' },
    receipt: { type: 'object' },
    result: { type: 'object' },
    items: { type: 'array' },
    total: { type: 'integer' },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    knowledge: { type: 'object' },
    version: { type: 'object' },
    history: { type: 'array' },
    adoptions: { type: 'array' },
    adoption: { type: 'object' },
    alreadyAdopted: { type: 'boolean' },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        nextStep: { type: 'string' },
        requestId: { type: 'string', description: '自动生成的领域请求身份；结果未知时按它查回执' },
      },
      required: ['code', 'message'],
    },
  },
  additionalProperties: true,
} as const

function renderValue(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

const SCOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: '适用范围：文字条件与可选证券/日期/主题',
  properties: {
    conditions: { type: 'string', maxLength: 1000, description: '什么情况下适用/不适用' },
    securityIds: { type: 'array', items: { type: 'string' }, description: '可选证券范围，如 600000.SH' },
    start: { type: 'string', description: '可选起始日 YYYY-MM-DD' },
    end: { type: 'string', description: '可选结束日 YYYY-MM-DD' },
    topic: { type: 'string', maxLength: 200, description: '可选主题' },
  },
  required: ['conditions'],
} as const

const REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: '实际来源/案例引用；成果与选区必须来自本条输入固定的成果，方法/知识必须已在本条输入采用',
  properties: {
    kind: {
      type: 'string',
      enum: ['artifact', 'selection', 'snapshot', 'knowledge', 'method'],
    },
    artifactId: { type: 'string' },
    version: { type: 'integer', minimum: 1 },
    objectKind: { type: 'string', enum: ['chart', 'claim', 'row'] },
    objectId: { type: 'string' },
    snapshotId: { type: 'string' },
    name: { type: 'string' },
  },
  required: ['kind'],
} as const

/**
 * 构造知识工具定义。注册与条件可见性由 Adapter 负责；这里只负责参数/输出 schema
 * 与把模型参数原样交给 Adapter。
 */
export function createKnowledgeToolDefinition(host: KnowledgeToolHost): ToolDefinitionLike {
  return {
    name: 'dailyscreen_knowledge',
    description: [
      '发现/读取共享领域知识与方法，或在本次输入明确采用一个版本；有授权的关联会话可以创建、修订与停用。',
      '方法正文通过会话的 Skill 目录提供（名称形如 dailyscreen-method-<name>）；只列条目或加载正文不算采用。',
      '采用时提交 kind/name/version，Core 会绑定实际内容与本次输入；修订/停用后旧版本不能再被新成果引用，按返回的当前版本重新发现。',
      '写入需要 kind/name/title/description/body/scope/sources/cases；来源与案例必须能在本条输入读取且实际采用。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'adopt', 'create', 'revise', 'disable'],
          description: 'list=有效发现；read=正文/历史/采用记录；adopt=本次输入明确采用；create/revise/disable=授权写入',
        },
        kind: { type: 'string', enum: ['knowledge', 'method'], description: '知识或方法' },
        name: { type: 'string', description: '稳定 kebab-case 名称；read/adopt/write 必填' },
        version: { type: 'integer', minimum: 1, description: 'read 可指定历史版本；adopt 必填' },
        query: { type: 'string', description: 'list 的检索词（名称/标题/描述）' },
        includeDisabled: { type: 'boolean', description: 'list 是否包含已停用条目' },
        title: { type: 'string', maxLength: 200, description: 'create/revise 必填' },
        description: { type: 'string', maxLength: 500, description: 'create/revise 必填' },
        body: { type: 'string', maxLength: 20000, description: 'create/revise 必填：正文/步骤' },
        scope: SCOPE_SCHEMA,
        sources: { type: 'array', maxItems: 20, items: REF_SCHEMA, description: 'create/revise 必填' },
        cases: { type: 'array', maxItems: 20, items: REF_SCHEMA, description: 'create/revise 必填；至少一条成果或选区' },
        expectedVersion: {
          type: 'integer',
          minimum: 0,
          description: 'revise/disable 必填：读到的当前版本；首版 create 为 0',
        },
        reason: { type: 'string', maxLength: 300, description: 'disable 的可选原因' },
        requestId: { type: 'string', description: '幂等身份；缺省由 Host 生成并在返回里回显' },
        offset: { type: 'integer', minimum: 0, description: 'list 分页偏移' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 分页大小' },
      },
      required: ['action'],
    },
    output: { schema: OUTPUT_SCHEMA as unknown as Record<string, unknown>, render: renderValue },
    async execute(args, exec) {
      try {
        return await host.runKnowledge(args as DailyscreenKnowledgeArgs, exec)
      } catch (error) {
        return toolErrorEnvelope(error)
      }
    },
  }
}
