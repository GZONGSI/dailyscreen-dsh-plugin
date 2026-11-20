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
import { createApiHandler } from './host/routes.ts'
import { PluginRuntime, type PluginConfig } from './host/runtime.ts'
import type { SubprocessService } from './host/subprocess.ts'

export type { PluginConfig }

/** 宿主 webServer 服务的最小结构（不 import 宿主包，避免 Profile 解析失败）。 */
interface WebServerService {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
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
  get(name: 'connection'): ConnectionService | undefined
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
  const runtime = new PluginRuntime({
    pluginRoot,
    version: readVersion(),
    ...(config === undefined ? {} : { config }),
    subprocess: ctx.subprocess,
  })

  ctx.effect(() => {
    // 页面助手包随包分发；缺文件时只在访问相应路由时给出可诊断的失败。
    const assistant = createAssistantPackage(pluginRoot)
    const handler = createApiHandler(runtime, (req) => {
      // connection 可以晚于插件装载，按请求读取服务，未就绪时拒绝调用。
      const connection = ctx.get('connection')
      return connection == null ? 503 : connection.requestRejection(req)
    }, assistant)
    const registration = ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler })
    // 自动补取启用时，插件加载即准备并启动 worker；关闭时不占用进程。
    void runtime.startForAutoUpdate()
    return () => {
      if (typeof registration === 'function') registration()
      else if (registration !== undefined && typeof registration.dispose === 'function') registration.dispose()
      void runtime.dispose()
    }
  }, 'dailyscreen:api')
}
