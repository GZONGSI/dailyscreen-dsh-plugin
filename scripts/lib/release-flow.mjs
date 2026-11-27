/**
 * 候选包 release 验收的共用流程：停用/重新启用与证据收尾。
 *
 * Web 与官方 Electron 宿主只在 `launchHost`、`removePlugin`、`installTarball` 上不同；
 * 停用后的路由检查、worker 收尾和重新启用检查必须逐字一致，避免两端行为漂移。
 *
 * @module lib/release-flow
 */
import { isAlive, loginToHost, requestJson, stopSession, waitFor } from './isolation.mjs'

const STATUS = '/dailyscreen/api/status'

/**
 * 从 profile 移除插件 → 重启宿主确认路由 404 → 重新安装 → 重启确认路由与 worker。
 *
 * @param {{
 *   launchHost: () => any,
 *   removePlugin: () => void,
 *   installTarball: (tarball: string, options?: { verify?: boolean }) => unknown,
 *   tarball: string,
 *   version: string,
 *   label: string,
 *   assert: (condition: boolean, message: string) => boolean,
 *   evidence: { disabled?: object | null, reenabled?: object | null },
 * }} options
 */
export async function verifyDisableEnable({
  launchHost, removePlugin, installTarball, tarball, version, label, assert, evidence,
}) {
  removePlugin()
  try {
    const session = launchHost()
    try {
      const origin = await session.origin()
      const { cookie } = await loginToHost(origin, session)
      const probe = await requestJson(origin, STATUS, undefined, cookie)
      assert(probe.status === 404, `${label}：停用后插件路由返回 404（HTTP ${probe.status}）`)
      evidence.disabled = { status: probe.status }
    } finally {
      await stopSession(session)
      assert(await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000), `${label}：停用态宿主已退出`)
      assert(await waitFor(() => session.newPids().length === 0, 15_000), `${label}：停用态没有残留的受管进程`)
    }
  } finally {
    installTarball(tarball, { verify: true })
  }

  const session = launchHost()
  let workerPid = null
  try {
    const origin = await session.origin()
    const { cookie } = await loginToHost(origin, session)
    const probe = await requestJson(origin, STATUS, undefined, cookie)
    assert(
      probe.status === 200 && probe.body?.plugin?.version === version,
      `${label}：重新启用后候选包路由可用（HTTP ${probe.status} / ${probe.body?.plugin?.version}）`,
    )
    const candidates = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
    assert(candidates.status === 200, `${label}：重新启用后可通过 Core 读取候选`)
    const ready = await requestJson(origin, STATUS, undefined, cookie)
    workerPid = ready.body?.worker?.pid ?? null
    assert(typeof workerPid === 'number' && isAlive(workerPid), `${label}：重新启用后 worker 已启动（pid ${workerPid}）`)
    evidence.reenabled = { status: probe.status, version: probe.body?.plugin?.version ?? null, workerPid }
  } finally {
    await stopSession(session)
    assert(await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000), `${label}：重新启用态宿主已退出`)
    if (typeof workerPid === 'number') {
      assert(await waitFor(() => !isAlive(workerPid), 15_000), `${label}：重新启用后的 worker 已随宿主退出（pid ${workerPid}）`)
    }
    assert(await waitFor(() => session.newPids().length === 0, 15_000), `${label}：重新启用态没有残留的受管进程`)
  }
}

/**
 * 把 reporter（断言级失败）合并进证据 JSON。release 的 `catch` 只能收到抛出的异常；
 * 普通断言失败只进控制台与退出码，必须在这里统一收口，独立查阅 JSON 才不会看到空的 failures。
 *
 * @param {{ failures: string[], stats?: { passed: number, failed: number } }} reporter
 * @param {{ failures: string[], checks?: object }} evidence
 */
export function mergeReporterFailures(reporter, evidence) {
  for (const failure of reporter.failures) {
    if (!evidence.failures.includes(failure)) evidence.failures.push(failure)
  }
  evidence.checks = {
    passed: reporter.stats?.passed ?? 0,
    failed: reporter.stats?.failed ?? 0,
    recorded: evidence.failures.length,
  }
  return evidence
}
