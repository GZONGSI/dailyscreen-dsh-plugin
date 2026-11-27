# 05: Research 退役与候选包两端验收

**What to build:** 在新行情读取和普通成果入口可用后，用户能按清单迁存有价值的旧 Research 资料并升级到新包。用同一候选包在 Web 与官方 Electron 确认监控、业务统计、原生分析、续谈和重启恢复可以组合使用。

**Blocked by:** [02 Agent 分析、成果保存与续谈](02-agent-market-and-workspace-files.md) · [03 监控、组内星标与周期复盘](03-monitoring-stars-and-period-review.md) · [04 日周月业务统计](04-business-statistics.md)

**Status:** ready-for-human

验收范围见[后续开发 Spec](../spec.md) · [成果文件与 Research 退役 ADR](../../../docs/adr/0006-workspace-outcomes-and-research-retirement.md) · [开发验证与恢复](../../../docs/testing-and-recovery.md)

## 验收目标

- [x] 使用 02 已通过的证据确认，Agent 直接读取 Market 与工作区普通成果链在两个宿主可用。盘点旧报告、方法、知识和未完成发布，按已确认的实际清单导出资料。
- [x] 可复用的方法迁为 DSH Skills，长期资料迁为工作区知识文件。移除旧 Research 工作台入口、工具、Core 装配、启动恢复和动态知识、方法注册后，原业务和留存的历史内容可正常读取。旧库表和文件的处置沿用独立决定。
- [x] 打包一次并记录候选包版本和摘要。使用同一候选包，在锁定版 DSH Web 和官方 Electron 上分别用独立测试数据完成从首轮基线的升级。
- [x] 两端各完成一条组合路径。导入真实样本，查看 R1 监控提示及依据，在原生会话引用并分析得到文件，加星后返回列表，留存复盘并查看同一日期范围的业务统计，再在另一会话引用文件。
- [x] 补数后，复盘仍展示原留存的监控结果，业务统计从记录按原日期范围查询。重启后读回候选、观察关系与星标、监控结果、复盘和工作区文件。按项目现行流程验证启用、停用、worker 收尾、共存及需要的恢复。
- [x] 最终验收记录引用 01–04 的有效证据，清楚标明两个宿主的实测结果、跨界面一步附引用的能力，以及验收中发现的剩余限制。

## 实施步骤

1. 读取前序票证据，准备已存在业务事实和 Research 资料的首轮安装数据副本。列出待保留、可导出和待处理的资料。按已确认清单做导出并实际打开。
2. 迁存所需方法与知识。保留经 02 验证的 Market 读取及 DSH 文件路径，撤掉旧 Research 运行时接线。更新仍以旧快照、结构化成果或方法注册为预期的验收入口，使其验证本轮目标行为。
3. 把周期复盘和业务统计接到同一所选日期。用可核对的补数或更正验证已留存结果与实时统计的各自口径。完成类型检查、构建、自动化回归和候选包装包。
4. 在 Web 和官方 Electron 使用同一候选包升级，分别走一次完整组合路径。按恢复文档读回冷启动状态，需要备份恢复时使用匹配版本和一致的数据副本，并恢复临时配置。

## 技术栈与接入边界

- TypeScript、React 与 esbuild 生成 Host 和工作台包，沿用 pnpm 与现有装包流程。Core 仍使用持久 Python worker 与 SQLite，升级采用既有 schema 迁移与备份读回流程。
- 宿主验收使用锁定 DSH `0.2.2-rc.5` 的 Web 和官方 Electron。用户成果、Skills、知识文件和引用使用 DSH 工作区及权限。

## 测试方法与证据

- **自动化和包。** 用现有 `pnpm run typecheck`、`pnpm test`、`pnpm run test:python` 运行组合前回归，再用 `pnpm run pack:plugin` 生成候选包。核对实际包内容、安装后运行版本和适用的回归断言。
- **升级与两端组合。** 首选现有 Web 及官方 Electron 窗口和独立插件测试数据。沿用既有 Web、桌面验收入口，有需要时才按恢复文档使用隔离宿主。在每端记录一份真实样本的主线、一次安装或启动状态及冷启动读回；文件四格式及六条规则逐项计算复用前票证据。
- **迁移与恢复。** 在旧库副本上以正常业务入口核对迁前后对象、导出文件、当前普通会话、导入和归类等关键事实。按变更验证必要的备份恢复，记录候选包摘要、宿主版本、测试数据与结果。
- **证据归属。** 01 提供引用与协作恢复证据，02 提供直接取数和四格式文件证据，03 提供规则、星标及复盘证据，04 提供统计汇总和明细对照。本票补足升级、旧资料迁存、两端组合及冷启动恢复证据。

## 完成记录（2026-11-27）

候选包：`dailyscreen-plugin-0.8.0-native.25.tgz`，94 文件，SHA-256 `78581A49507B228CABEC6100E4F648ADDA07A3295104ECD19FC6E2B1ECC2F7CA`。锁定宿主 `0.2.2-rc.5`，Web 与官方 Electron 内置宿主各跑一遍。

`.25` 是 `.24` 的封版重打：只删除 `src/host/routes.ts` 中已无调用的 `requiredVersion()` 并更新版本号；右栏「开始」页入口与 Research 退役行为均未变化。下表两端结果均用 `.25` 重新取证。

### 旧 Research 退役与资料迁存

- 实际盘点：3 个来源；0 个未完成发布；0 个未跟踪文件。导出产物在 `docs/research-retirement/`（6 份报告版本、1 个方法、3 个快照及原始 JSON）。导出脚本 `scripts/export-research.py` 只读 SQLite/JSON，不改旧库。导出文件已实际打开核对：`reports/artifact-c9540baf7db3-v2-…md` 的标题、来源库 `web-main`、成果/版本、固定输入 `snap-eedf46476ef6` 与实际区间与清单一致。
- 迁移方法 `skills/dailyscreen-method-range-review/SKILL.md` 使用 `dailyscreen_read kind="market"` + `dailyscreen_outcome`，保留原方法来源摘要；旧 Research/Knowledge Skill 不再进入包。
- 已删除旧工作台「成果」页、`dailyscreen_research`/`dailyscreen_artifact`/`dailyscreen_knowledge` 工具、`/research/*` 路由、Core Research/Knowledge 装配、启动恢复与动态方法/知识注册。schema 14/15 旧表与 `artifacts/`、`snapshots/` 文件保留，供历史资料读取/导出；表与文件清理按独立决定处理。

### 首轮基线升级

- Web：`.local/dev-rework/data-08-web-main`（schema 16、1 个候选、2 个 artifact、1 个 snapshot）→ 候选包 schema 25；升级前后逐项读回候选（含状态）、导入批次、观察组、行情证券、笔记，以及 `artifacts/` 3 个文件（75,266 B）和 `snapshots/` 1 个文件（37,790 B）的摘要一致。旧 `/research/artifacts` 返回 404，文件仍在原目录。
- 桌面：`~/.dsh/dailyscreen-08-window/data`（schema 16、38 个候选、1 个 artifact、1 个 snapshot）→ 候选包 schema 25；同样逐项读回一致（候选 38、批次 1、观察组 1、行情 38、笔记 1、artifact 2 文件 105,879 B、snapshot 1 文件 18,803 B）。两侧升级后均再次冷启动确认。

### 两端组合路径

同一真实样本：Lite 留存的 `wencai-api-20260910.csv`，声明 84 行、识别 41 只，两端均发布 1 个批次。R1 在 2026-09-24 的真实命中为 002011.SZ 盾安环境（10 日 +7.15%、回撤 4.61%，证据 `monev-54c0e87cc8ce:security:002011.SZ`）。

两端均完成：

1. 真实批次导入并发布；
2. 监控页选择 R1 评估日，打开命中详情看到逐规则依据；
3. 详情内一步「附上引用」把页面对象插入原生输入，发送消息里带 `<dailyscreen-context ref="dsref_…">`；
4. 真实模型在该会话读取同一区间行情，通过 `dailyscreen_outcome save` 生成带戳 Markdown；写后校验 `valid=true`；
5. 详情内「加星」，正式候选读回 `starred=true`；返回提示列表；
6. 从提示预填周期复盘，浏览匹配结果后留存；从复盘「查看同期业务统计」，统计与复盘使用同一日期范围；
7. 另一条原生会话用 `@` 引用该成果文件并完成真实模型 turn；
8. 补数后旧复盘仍读回固定结果行；停宿主重启后读回候选、提示、星标、复盘与成果文件；
9. 从 profile 停用插件后路由 404、无残留进程；重新启用后路由可用、worker 随宿主退出。

Web 证据：`.local/acceptance/05/web/web-release-2026-11-27T07-11-43-825Z.json`（含 3 张截图与成果文件副本）。桌面证据：`.local/acceptance/05/desktop/desktop-release-2026-11-27T07-15-30-761Z.json`（含 3 张截图与成果文件副本）。`host:verify` 全通过日志 `.local/verify-host-05-final-native25.log`。

### 跨界面一步附引用

监控命中详情的「附上引用」只走一次点击：客户端固定页面对象与监控条件，宿主插入原生输入，消息发送后由 `agent/inbox/inserted` 绑定 `(session, nativeMessageId, ref)`。两端实测消息正文均带引用标签，模型可直接 `dailyscreen_read kind="context"` 读回同一对象与评估条件。01/03 的引用/协作证据继续有效；02 的直接取数与四格式保存证据复用；04 的统计汇总与明细证据复用。

### 本轮发现并修复

- Host 的 `PAGE_REFERENCE_SOURCES` 白名单漏了 `monitoring-hits`，导致监控提示的「附上引用」在固定阶段被 400 拒绝。已补白名单并加 `tests/collaboration-adapter.test.ts` 回归。否则 ticket 03 的组合路径无法在真实 UI 完成。
- 验收脚本补充了监控详情/复盘/统计的 session-surface 作用域、分组写入、星标与冷启动断言；这些只属于测试脚本，不改变产品行为。

### 验证与剩余限制

- `pnpm run typecheck` 通过；`pnpm test` 279 项全通过；Python `unittest` 488 项全通过；`host:verify` 在 `data-05-final-native25` 全通过。
- 验收使用隔离 Web/桌面 Profile 和独立数据，未重启用户正在运行的 Electron 应用。候选包已装入用户实际 `desktop` Profile（`package.json` 与 `node_modules` 均为 `0.8.0-native.25`），运行中的进程需下次启动/重载后加载新包。
- 两端成果正文由真实模型生成，脚本核对戳、对象、实际区间、文件存在与写后校验，不核对模型措辞；模型偶发先探索再保存，脚本用同会话追问补存一次（验收容错，不是产品重试）。
- **补数**：固定真实行情已到 2026-11-25，`market.refresh` 为幂等刷新（`changed=false`，无新增 bar/seriesVersion 变化）；因此本次只证明刷新后复盘仍读回原 4 行，未证明“新增真实补数后”的固定结果。需要真实增量数据时再补一次对照。
- **共存与恢复**：0.8.0-native.25 两端只跑了启用/停用/worker 收尾与冷启动；dshmarket 共存矩阵沿用 0.7.0 的 `.local/acceptance/08/coexist/` 证据，未对新包重跑。备份恢复也沿用 0.7.0 演练，新包只验证了 SQLite/WAL 冷启动读回。
- **长期知识位置**：六份报告和三个固定输入已导出为仓库工作区的普通文件（`docs/research-retirement/`），可由 DSH 会话直接引用；但尚未复制到用户日常 DSH 工作区，具体保留/归档条目仍需人工决定。
- 旧 Research 库表/文件只保留未清理；其删除、归档保留期限和迁移到长期知识文件的具体条目仍需人工决定。
