/**
 * 数据目录的运行记录：当前运行版本、已准备版本、目录级共享配置与维护阶段。
 *
 * 一个数据目录只有一个活动 Core，两端宿主读同一份记录：日常连接、断线重连和
 * 冷启动都遵循 `current` 里的版本与解释器，而不是各自插件包版本。显式维护切换
 * 在 `maintenance` 里留下冻结、备份、交班、迁移与恢复接单边界，中断后依据持久
 * 阶段和实际 schema 决定继续迁移还是回到原版本。
 *
 * 记录由宿主（准备候选、登记目录配置主张）与 Core（确认当前版本、维护阶段）共同
 * 读写；写入先写临时文件再原子替换，读取对缺失字段保持宽容。字段名与
 * python/src/dailyscreen_plugin/runtime_record.py 一致，由
 * python/tests/test_protocol_parity.py 核对文件名与阶段。
 * @module contracts/runtime
 */

/** 运行记录文件名；由宿主准备版本、Core 确认当前版本时共同维护。 */
export const RUNTIME_FILE = 'core-runtime.json'

/** 不可变运行版本目录；每个版本包含完整 Core 代码与随包静态资源。 */
export const VERSIONS_DIR = 'versions'

/** 维护备份目录：一致数据库副本与对应导入原件。 */
export const BACKUPS_DIR = 'backups'

/** 记录格式版本。 */
export const RUN_VERSION_SCHEMA = 1

/** 只自动推进正式编号的 Core，开发包和其他发行系列留给手动维护。 */
export function newerCore(target: string, current: string): boolean {
  const pattern = /^(\d+)\.(\d+)\.(\d+)-core\.(\d+)$/
  const next = pattern.exec(target)
  const active = pattern.exec(current)
  if (!next || !active) return false
  for (let i = 1; i <= 4; i++) {
    const delta = Number(next[i]) - Number(active[i])
    if (delta !== 0) return delta > 0
  }
  return false
}

/** 维护阶段：只能沿迁移/交班/自检/恢复前进，回退由失败路径记录。 */
export const MAINTENANCE_PHASES = [
  'frozen',
  'backed-up',
  'handover',
  'migrating',
  'self-checking',
  'resumed',
  'failed',
  'rolled-back',
] as const

export type MaintenancePhase = (typeof MAINTENANCE_PHASES)[number]

/** 一个已准备（`ready`）或准备中的运行版本。 */
export interface RunVersionEntry {
  version: string
  /** 版本目录绝对路径；Core 从这里加载代码与 `resources/`。 */
  dir: string
  /** 该版本实际使用的 Python 解释器。 */
  python: string
  /** 该版本能协商的协议集合。 */
  protocols: number[]
  /** 该版本声明的 Core 能力。 */
  capabilities: string[]
  /** 该版本支持的最高 schema；准备自检给出。 */
  schemaVersion: number | null
  preparedAt: string
  /** 文件完整且自检通过才可选；不完整的目录不会被用于启动。 */
  ready: boolean
  /** 版本目录内容摘要；同一版本重复准备时用来判断能否复用。 */
  digest?: string
  /** 版本目录内的文件数（诊断用）。 */
  fileCount?: number
}

/** 一份维护备份的摘要；详细清单在同目录 `backup.json`。 */
export interface MaintenanceBackup {
  at: string
  dbBytes: number
  dbSha256: string
  schemaVersion: number | null
  receipts: number
  originals: Record<string, { files: number; bytes: number }>
}

/** 维护记录里的版本引用。 */
export interface VersionRef {
  version: string
  dir?: string
  python?: string
  schemaVersion?: number | null
}

/** 恢复接单边界：只有它持久化之后，新业务与后台写入才允许开始。 */
export interface ResumeBoundary {
  at: string
  version: string
  schemaVersion: number
  receipts: number
  instanceId: string
  backupDir?: string | null
}

/** 一次维护切换的持久阶段与证据。 */
export interface MaintenanceState {
  phase: MaintenancePhase
  /** 发起端身份；另一端的交班/中止会被拒绝，失联后由看护线程恢复。 */
  owner?: {
    instanceId?: string
    pid?: number
    hostKey?: string | null
    profileKey?: string | null
    label?: string | null
    at?: string
  }
  reason?: string
  source?: VersionRef
  target?: VersionRef
  backupDir?: string | null
  backup?: MaintenanceBackup | null
  resumeBoundary?: ResumeBoundary | null
  failure?: { stage: string; code: string; message: string; at: string } | null
  rollback?: { at: string; reason: string; restoredBackup: boolean } | null
  startedAt?: string
  updatedAt?: string
}

/** 一个宿主登记的目录级配置主张。 */
export interface SharedConfigClaim {
  marketAuto: boolean
  at: string
}

/**
 * 目录级共享配置。
 *
 * 行情自动补取由数据目录持有：两端配置不一致时不能按启动顺序决胜，必须由用户
 * 明确确认采用值；确认后所有冷启动与重连都用这个值。
 */
export interface SharedConfigState {
  marketAuto: boolean | null
  confirmed: boolean
  /** 只有一个取值时自动确认；出现不同主张后需要用户重新确认采用值。 */
  autoConfirmed?: boolean
  confirmedBy?: string
  claims: Record<string, SharedConfigClaim>
}

/** 数据目录运行记录。 */
export interface RuntimeRecord {
  schema: number
  dataDir?: string
  current: RunVersionEntry | null
  versions: Record<string, RunVersionEntry>
  shared: SharedConfigState
  maintenance: MaintenanceState | null
  updatedAt?: string
}

/** 启动时选择哪个版本目录；由运行记录与维护阶段决定。 */
export interface LaunchPlan {
  version: string
  /** 包含 `python/src` 与 `resources/securities.json` 的版本目录。 */
  pluginRoot: string
  python: string
  /** 行情自动补取采用值；确认后来自数据目录而不是本端配置。 */
  marketAuto: boolean
  /** 依据：`current` 日常连接、`target` 继续切换、`recovery` 回退原版本。 */
  mode: 'current' | 'target' | 'recovery'
  /** 目标版本启动前不可用而改走回退时的原因；调用方据此登记维护失败。 */
  recovery?: {
    stage: string
    code: string
    message: string
    fromVersion: string
  }
}
