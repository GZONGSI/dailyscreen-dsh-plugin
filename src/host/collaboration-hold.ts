/**
 * 协作挂起的原生半体：把 Core 的持久 `held` 意图翻译成原生「先停止、再占住领取」。
 *
 * DSH 没有领域挂起能力，能用的只有两个公开动作：
 * - `agent.cancel(cause, {keepInbox:true})`：结束当前执行，把已入队输入留在原生 inbox；
 * - `agent.runMaintenance(task)`：在真正 idle 时同步占住领取，直到 task 结算。
 *
 * 因此这里维护一小张 sessions 状态表：`release` 是 maintenance task 的结算函数。
 * 关键竞态（见 `.local/probe/05/wiring-report.md` 第 7 条）：
 * - cancel 后 driver 尚未收敛时 `runMaintenance` 会同步抛错 → 有界重试；
 * - maintenance 期间公开 `status` 仍是 `idle`，所以只能用本表的 `active` 判断是否已占位，
 *   不能看 `status`；
 * - 插件停用/agent 释放时 resolve 占位，避免留下永不结算的 task。
 *
 * 这里只做原生接线；「是否该挂起」由 Core 的持久事实决定，本类不写 Core。
 * @module host/collaboration-hold
 */

/** 挂起只需要 agent 的这几个公开成员（不 import 宿主包）。 */
export interface HeldAgent {
  readonly id: string
  readonly status: 'idle' | 'running'
  cancel(cause: unknown, options?: { keepInbox?: boolean }): void
  whenIdle(): Promise<void>
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** 一次原生挂起尝试的结果；失败时 reason 是可直接展示给用户的原因。 */
export interface NativeHoldOutcome {
  held: boolean
  reason?: string
}

export interface HoldControllerOptions {
  log?: (line: string) => void
  /** `runMaintenance` 同步抛错后的重试间隔；默认 250ms。 */
  retryDelayMs?: number
  /** 等待 `whenIdle()` 的上限；默认 15s，超时先尝试占位，失败再由重试兜底。 */
  idleTimeoutMs?: number
  /** 传给 `agent.cancel` 的原因；默认 `{kind:'user'}`。 */
  cancelCause?: unknown
}

interface HoldState {
  /** 当前 task 的结算函数；null 表示没有正在占位的 maintenance。 */
  release: (() => void) | null
  /** 已成功发起 maintenance（未结算）。 */
  active: boolean
  /** 正在 cancel/whenIdle/发起 maintenance 的过程中。 */
  starting: boolean
  /** 同步抛错后的重试定时器。 */
  retryTimer: NodeJS.Timeout | null
  /** 这个 session 当前观察到的 live agent。 */
  agent: HeldAgent | null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 持久挂起的原生控制面。一个插件实例一个；`dispose()` 后不接受新的挂起。
 */
export class HoldController {
  readonly #states = new Map<string, HoldState>()
  readonly #options: HoldControllerOptions
  #disposed = false

  constructor(options: HoldControllerOptions = {}) {
    this.#options = options
  }

  /** 记录持久挂起意图（Core 已经写入后调用），并给 live agent 上原生控制。 */
  async hold(agent: HeldAgent): Promise<NativeHoldOutcome> {
    if (this.#disposed) return { held: false, reason: '插件已停用，未执行原生挂起' }
    const state = this.#state(agent.id)
    state.agent = agent
    return this.#apply(agent, state)
  }

  /** 只记录意图、暂不上原生控制；等 `agent/created` 或下一轮 idle 再占位。 */
  markHeld(sessionId: string): void {
    this.#state(sessionId)
  }

  /** 显式继续：结算占位。没有占位时什么也不做（原生队列自然继续）。 */
  release(sessionId: string): boolean {
    const state = this.#states.get(sessionId)
    if (state === undefined) return false
    this.#clearRetry(state)
    const release = state.release
    state.release = null
    state.active = false
    state.starting = false
    this.#states.delete(sessionId)
    if (release !== null) release()
    return true
  }

  /** 当前是否有持久挂起意图（不包含已经被 remove 的）。 */
  isHeld(sessionId: string): boolean {
    return this.#states.has(sessionId)
  }

  /** agent 出现（或恢复）时：如果这个 session 有挂起意图，立刻尝试占位。 */
  async attach(agent: HeldAgent): Promise<NativeHoldOutcome> {
    const state = this.#states.get(agent.id)
    if (state === undefined) return { held: false }
    state.agent = agent
    if (state.active || state.starting) return { held: true }
    return this.#apply(agent, state)
  }

  /** `agent/status` 变为 idle 时重试占位（覆盖同步抛错与迟到 idle）。 */
  onStatus(agent: HeldAgent, status: 'idle' | 'running'): void {
    const state = this.#states.get(agent.id)
    if (state === undefined) return
    state.agent = agent
    if (status !== 'idle' || state.active || state.starting) return
    this.#clearRetry(state)
    this.#start(agent, state)
  }

  /** agent 离开：结算占位，但保留持久意图（重启后由 Core 状态重新恢复）。 */
  detach(agent: HeldAgent): void {
    const state = this.#states.get(agent.id)
    if (state === undefined) return
    this.#clearRetry(state)
    const release = state.release
    state.release = null
    state.active = false
    state.starting = false
    state.agent = null
    if (release !== null) release()
  }

  /** 插件停用：结算全部占位并停止重试。 */
  dispose(): void {
    this.#disposed = true
    for (const state of this.#states.values()) {
      this.#clearRetry(state)
      const release = state.release
      state.release = null
      state.active = false
      state.starting = false
      state.agent = null
      if (release !== null) release()
    }
    this.#states.clear()
  }

  #state(sessionId: string): HoldState {
    const existing = this.#states.get(sessionId)
    if (existing !== undefined) return existing
    const created: HoldState = { release: null, active: false, starting: false, retryTimer: null, agent: null }
    this.#states.set(sessionId, created)
    return created
  }

  /** 真正做原生挂起：停止在执行的动作 → 等 idle → 发起 maintenance 占位。 */
  async #apply(agent: HeldAgent, state: HoldState): Promise<NativeHoldOutcome> {
    if (this.#disposed) return { held: false, reason: '插件已停用，未执行原生挂起' }
    if (state.active || state.starting) return { held: true }
    state.starting = true
    this.#clearRetry(state)
    try {
      if (agent.status === 'running') {
        try {
          agent.cancel(this.#options.cancelCause ?? { kind: 'user' }, { keepInbox: true })
        } catch (error) {
          this.#log(`取消执行失败（session=${agent.id}）：${messageOf(error)}`)
        }
      }
      await this.#waitIdle(agent)
      // 竞态：等待 idle 期间用户点了「显式继续」→ state 已移除，或插件已停用。
      // 此时旧流程绝不能再去建立 maintenance（否则会话被永久占住）。
      if (!this.#isCurrent(agent.id, state)) {
        return { held: false, reason: '挂起意图已解除，未建立原生占位' }
      }
      this.#start(agent, state)
      return state.active
        ? { held: true }
        : { held: false, reason: '当前执行尚未结束，稍后会自动重试挂起' }
    } finally {
      state.starting = false
    }
  }

  async #waitIdle(agent: HeldAgent): Promise<void> {
    const timeout = this.#options.idleTimeoutMs ?? 15_000
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeout)
      timer.unref?.()
    })
    try {
      await Promise.race([agent.whenIdle().catch(() => undefined), deadline])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** 发起 maintenance；同步抛错（driver 仍有占用）时安排有界重试。 */
  #start(agent: HeldAgent, state: HoldState): void {
    // 迟到的 start（例如排队中的 retry 或刚 resolve 的 whenIdle）必须确认挂起意图
    // 仍属于这个 state；release 会删表，旧流程不能借此再建立 maintenance。
    if (!this.#isCurrent(agent.id, state)) return
    if (state.active) return
    let release = (): void => {}
    const task = new Promise<void>((resolve) => {
      release = resolve
    })
    state.release = release
    let maintenance: Promise<unknown>
    try {
      maintenance = agent.runMaintenance(async (signal) => {
        if (signal.aborted) return
        await task
      })
    } catch (error) {
      // 公共文档：turn 或另一个 maintenance 占住时同步抛错；下一轮 idle 再试。
      state.release = null
      state.active = false
      this.#log(`发起原生挂起占位失败（session=${agent.id}）：${messageOf(error)}；稍后重试`)
      this.#scheduleRetry(agent.id, agent, state)
      return
    }
    state.active = true
    void maintenance.catch((error: unknown) => {
      // task 正常结算时这里不会跑；异常只记录，不能让 maintenance 变成未处理拒绝。
      this.#log(`原生挂起占位异常结束（session=${agent.id}）：${messageOf(error)}`)
    }).finally(() => {
      if (state.release === release) state.release = null
      state.active = false
    })
  }

  #scheduleRetry(sessionId: string, agent: HeldAgent, state: HoldState): void {
    if (this.#disposed || !this.#states.has(sessionId)) return
    this.#clearRetry(state)
    const timer = setTimeout(() => {
      state.retryTimer = null
      if (this.#disposed) return
      if (!this.#isCurrent(sessionId, state)) return
      state.agent = agent
      if (state.active || state.starting) return
      state.starting = true
      void agent.whenIdle()
        .catch(() => undefined)
        .then(() => {
          state.starting = false
          this.#start(agent, state)
        })
    }, this.#options.retryDelayMs ?? 250)
    timer.unref?.()
    state.retryTimer = timer
  }

  #clearRetry(state: HoldState): void {
    if (state.retryTimer !== null) {
      clearTimeout(state.retryTimer)
      state.retryTimer = null
    }
  }

  /** 这个 state 仍是当前挂起意图（未被 release/dispose 移除）。 */
  #isCurrent(sessionId: string, state: HoldState): boolean {
    return !this.#disposed && this.#states.get(sessionId) === state
  }

  #log(line: string): void {
    this.#options.log?.(line)
  }
}
