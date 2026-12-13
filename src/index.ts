/**
 * DailyScreen 插件 host 半体：注册同源 API，并把 Python 领域 worker 的生命周期
 * 交给 `PluginRuntime`。所有注册都在 `ctx.effect` 内完成，停用时随之释放。
 * @module index
 */

import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { API_PREFIX, PLUGIN_ID } from './contracts/api.ts'
import { createAssistantPackage } from './host/assistant-package.ts'
import { CollaborationAdapter } from './host/collaboration.ts'
import { storeLocalResearch } from './host/local-research.ts'
import { createApiHandler } from './host/routes.ts'
import { PluginRuntime, type PluginConfig } from './host/runtime.ts'
import type { SubprocessService } from './host/subprocess.ts'

export type { PluginConfig }

/** 宿主 webServer 服务的最小结构（不 import 宿主包，避免 Profile 解析失败）。 */
interface WebServerService {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse, peer?: object) => void | Promise<void>
  }): (() => void) | { dispose(): void } | void
}

interface ConnectionService {
  requestRejection(request: { headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** `apply` 需要的宿主上下文切片。 */
interface HostContext {
  webServer: WebServerService
  subprocess: SubprocessService
  effect(callback: () => () => void, label?: string): unknown
  get?(name: string): unknown
  on?(event: string, listener: (...args: never[]) => unknown): unknown
}

/** 需要的宿主服务；缺任何一个插件都不会被启用。 */
export const inject = ['webServer', 'subprocess']

/** 插件名，与 package.json 一致。 */
export const name = PLUGIN_ID

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')

/** 从包内 package.json 读版本；读不到就退回 0.0.0，不影响加载。 */
function readVersion(): string {
  try {
    const raw = readFileSync(join(pluginRoot, 'package.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
      const version = (parsed as { version?: unknown }).version
      if (typeof version === 'string' && version !== '') return version
    }
  } catch {
    // 包结构被裁剪时不该让插件加载失败。
  }
  return '0.0.0'
}

/**
 * 宿主加载入口。
 * @param ctx - 宿主上下文。
 * @param config - `cordis.patch.yml` 里的 `config`，全部可选。
 */
export function apply(ctx: HostContext, config?: PluginConfig): void {
  // 锁定版宿主在根上下文提供 profileContext（name/dir/home）；测试或旧宿主可能没有。
  const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  const runtime = new PluginRuntime({
    pluginRoot,
    version: readVersion(),
    ...(config === undefined ? {} : { config }),
    ...(profile === undefined ? {} : { profile }),
    subprocess: ctx.subprocess,
  })

  ctx.effect(() => {
    // 页面助手包随包分发；缺文件时只在访问相应路由时给出可诊断的失败。
    const assistant = createAssistantPackage(pluginRoot)
    // 协作 Adapter 的 Core 面：全部走 runtime 的懒启动与错误码，不绕开 worker 生命周期。
    const collaboration = new CollaborationAdapter({
      pluginRoot,
      identity: runtime.identity,
      archiveResearch: async (name, bytes, kind) => storeLocalResearch((await runtime.prepare()).dataDir, name, bytes, kind),
      core: {
        read: (kind, input) => runtime.read(kind, input),
        execute: (input) => runtime.command(input),
        withNativeEffect: (effect) => runtime.withNativeEffect(effect),
        receipt: async (requestId) => {
          const found = await runtime.receipt(requestId)
          return { receipt: found.receipt, result: found.result }
        },
      },
      outcome: {
        // 二进制成果（Word/PDF）通过随包 Python 助手写入；解释器仍走同一套运行准备。
        python: async () => {
          try {
            const preparation = await runtime.prepare()
            return preparation.ready ? preparation.python.executable : null
          } catch {
            return null
          }
        },
      },
      log: (line) => {
        // 监听器与工具里的失败必须可定位；写到 stderr，绝不产生未处理拒绝。
        console.error(`[dailyscreen:collaboration] ${line}`)
      },
    })
    collaboration.start(ctx)
    const handler = createApiHandler(runtime, (req, peer) => {
      // 0.3 默认由 webServer 先认证并传入 Peer；0.2 仍须逐次核对 connection。
      if (peer != null) return undefined
      const connection = typeof ctx.get === 'function'
        ? ctx.get('connection') as ConnectionService | undefined
        : undefined
      return typeof connection?.requestRejection === 'function' ? connection.requestRejection(req) : 503
    }, assistant, collaboration)
    const registration = ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler })
    // 自动补取启用时，插件加载即准备并启动 worker；关闭时不占用进程。
    void runtime.startForAutoUpdate().then(() => {
      // 生产包启用自动补取：worker 就绪后从 Core 恢复已关联会话与持久挂起。
      // 自动补取关闭时保持懒启动，等首个 agent/created 或协作面板读取再恢复。
      if (runtime.workerReady) void collaboration.restore()
    })
    return () => {
      if (typeof registration === 'function') registration()
      else if (registration !== undefined && typeof registration.dispose === 'function') registration.dispose()
      collaboration.dispose()
      void runtime.dispose()
    }
  }, 'dailyscreen:api')
}
