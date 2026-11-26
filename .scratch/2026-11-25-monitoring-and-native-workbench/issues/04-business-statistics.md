# 04: 日周月业务统计

**What to build:** 用户从监控工作台查看导入、归类和观察组的业务统计，切换日、周、月及图表，从数字点开批次、证券和动作明细。同一段时间可以对照活动量与期末状态。

**Blocked by:** [01 原生会话与共用工作台](01-native-session-workbench.md)。本票可与 03 并行。

**Status:** ready-for-human

统计范围和日期口径见[后续开发 Spec](../spec.md) · [监控中的业务统计](../../../docs/architecture.md#监控中的业务统计)

## 验收目标

- [x] 三类统计共用日期区间和日、周、月切换，按北京时间自然日、周一至周日及自然月统计。范围只覆盖部分周或月时显示实际起止日期。（自动化覆盖日/周/月、部分周月实际起止与跨周末；隔离 Web 宿主真实浏览器切到周并显示“当前范围包含部分周或月”）
- [x] 导入区分发布批次、去重证券、按日入选、首次入选、跨日再次入选、区间内多次入选及来源或重复行。同一证券同日两个来源、跨日再次出现时，各数字可对回实际记录。同请求重试沿用原批次与回执。（真实问财样本回放：9/10 两个来源、9/11 跨日再入选；77 只、首次 77、跨日 2、来源 120、重复行 84、同日多来源 41；同请求重放读回原批次。明细总数与汇总逐项一致）
- [x] 归类按操作日期统计成功动作与涉及证券，显示入队或重新入队，并独立显示各期末的待归类、稍后处理、暂不关注、观察等业务状态分布。周末操作按实际日期计。（真实样本 9/12 周六动作按周六计；期末状态按桶截止日回放；涉及证券与首次入队各有同口径明细）
- [x] 观察组显示成员加入、移出、净变化和期末数量。全体观察组的证券按证券身份去重，可区分跨组移动与全体观察范围净变化。统计说明有依据的历史区间，缺口保留未知。（真实样本：加入 4、移出 2、跨组移动 1、A 组期末 2、删除 B 组保留组名；升级前历史在覆盖说明中保留未知；单组过滤可用）
- [x] 期末走势可用折线图看，期间动作量与构成可用柱状图比较，单一时点的状态可用饼图查看。汇总、图表和点开的明细按同一日期与分桶口径计算。（ECharts 折线/分组柱/饼图；隔离 Web 宿主确认真实页面渲染 2 个 canvas、观察组饼图；点数字按同一范围打开明细，点柱/线/饼按对应周期打开明细）
- [x] 能按指定日期范围只读查询业务统计。05 用该入口验证周期复盘查看同一日期范围的数字，留存复盘固定当次监控结果。（`GET /stats/business` 与三类明细路由；复盘页/已留存复盘均可「查看同期业务统计」带入同一范围。05 的复盘组合流程仍待验）

## 实施步骤

1. 盘点 Import 的发布批次、每日入选和来源，Classification 的候选状态与历史，Observation 的关系、增删及成功操作回执。对观察组各写入入口核对历史可重建范围，确定能作为期初依据的记录。
2. 使用 Core 只读查询集中生成时间桶与汇总，按周期实际范围重新去重、读取期末状态并附历史覆盖。导入用已保存的导入日，归类与观察组按操作发生日。为图表汇总与明细使用同一条件。
3. 在共用工作台中提供监控业务统计入口，交付三类视图、日期范围、日周月切换和图表。点击数值或图表项，按同一区间打开实际批次、证券或操作明细。
4. 用一份连续样本把图表上的数与业务明细逐项对齐。结合 DSLite 已有的期间动作、期末状态和观察关系思路，复用到插件当前已保存的数据中。通过固定日期范围入口与 05 的组合流程对接。

## 技术栈与接入边界

- Python Core 经既有 SQLite 业务记录和操作回执计算统计。Import、Classification 和 Observation 继续拥有事实及各自写入。工作台通过 TypeScript Host Adapter 读取汇总和相关明细。
- React 负责日期切换、折线、柱状和饼图及明细展现。优先复用适用的现有图表能力，所有视图共用 Core 提供的统计口径。统计周期与 Market 的监控评估交易日各自按已定口径解释。

## 测试方法与证据

- **组合样本。** 复用真实问财导出，在独立数据目录用正式入口构造两个同日来源、跨日再入选、同身份重试、周末归类、同股多次操作、改组及删组。对照真实回执明确期望数量，验证日期边界和期末读回。用现有 Core 读接口和 Python `unittest` 核验核心统计。
- **计算对照。** 选一只在同一周内多日入选的证券，核对周去重只计一只及按日入选计多次。选一只在 A、B 组间移动的证券，核对组内各有变化、全体去重数保持一致。覆盖部分周月、历史覆盖起点与当前无动作的真实零值。
- **界面抽验。** 在已确认的工作台入口完成一次业务统计验收，逐项切换日周月、图表和细节列表。至少用一段已知日期核对三类数据的图、数和明细，并记录样本来源及可回放步骤。共享查询与图形口径共用一套证据，两端装包组合由 05 核对。

## Comments

### 2026-11-27 实现（`0.8.0-native.19`）

- **Core 统计**：新增 `python/src/dailyscreen_plugin/statistics/`（models/store/service）。只读 `stats.business` 与 `stats.import.items`/`stats.classification.items`/`stats.observation.items`；日期按北京自然日、周一至周日、自然月分桶，部分周/月返回实际起止日与 `partial`；周/月桶按周期重新去重，不把日桶相加。导入用已保存 `import_date` 与成功发布批次，统计批次、去重证券、按日入选、首次/跨日再次/区间多次入选、来源行、批次内重复行、同日多来源；归类按 `candidate_history.acted_at` 的北京日期统计成功动作（含 `reopened`/`cleared`）并回放到桶实际截止日的状态分布；观察组按 schema v22 事件回放期末成员、净变化与跨组移动，全体按证券去重，删除组保留组名。早于覆盖起点的期末状态/成员返回 `null`。
- **观察关系事件（schema v22）**：`observation_membership_events` 在 `observation.observe/skip/leave`、`observation.membership.save` 与 `observation.group.delete` 的同一事务追加加入/移出事件（含组名快照）；迁移回填现有关系的加入时间。若升级时已有遗留关系或自建组，`observation_event_coverage` 记录迁移时刻，统计把该时刻之前的期末成员标为未知，而不是把缺失历史当成 0；回填与覆盖写入重放幂等。
- **Host/契约/UI**：新增 `src/contracts/statistics.ts`、四条 GET 路由 `/stats/business|import/items|classification/items|observation/items` 与 `client/api.ts` 包装；监控页新增「业务统计」页签（导入/归类/观察组、日期范围、日周月切换、时点选择），用 ECharts（`stats-charts.tsx` + `stats-options.ts`，按需注册折线/柱状/饼图与 Canvas 渲染器）画期末走势、期间动作量与状态/组占比；点数字打开批次、证券或动作明细，点柱/线/饼按对应周期与所点指标打开明细（导入去重证券、各动作、加入/移出）；周期复盘页与已留存复盘可「查看同期业务统计」带入同一范围。图表颜色从宿主主题解析，无 DOM 时回退；`groupsSeriesOmitted` 在长范围×多组时省略逐桶组行，避免超过协议单帧上限。
- **评审修复**：`stateAt > end` 真正抛 `invalid-input`；旧库升级后的观察历史覆盖不再错误声称完整，跨过缺口时加入/移出/净变化也返回 `null` 而不是部分回填数字；「去重证券」「涉及证券」「首次入队」「同日多来源」新增同口径明细入口；部分月标签写明实际起止日；清理动作单列 `cleared`；未识别状态计入 `other` 并在界面提示；删除组使用最新事件的组名；导入枚举/分页与 Core 通过 `test_protocol_parity` 钉住；跨午夜导入的首日取「首次入选导入日」与候选创建日中更早的北京日期。
- **自动化**：新增 `python/tests/test_business_statistics.py`（16 项：分桶、周末、部分周月、期末回放、跨组移动、删组、覆盖未知、长范围响应预算、参数校验、明细一致，含 `stateAt` 拒绝）、`python/tests/test_business_statistics_sample.py`（5 项真实问财样本回放）、`tests/statistics-routes.test.ts`（8 项路由）、`tests/stats-options.test.ts`（12 项图表 option）、`tests/workbench-render.test.ts` 新增统计渲染、点数字读明细、点柱按系列与周期读明细、切周、复盘预填与返回复盘用例；`python/tests/test_storage.py` 增加 v22 回填幂等，`test_protocol_parity.py` 增加 stats 读种类与枚举/分页同步。`pnpm run typecheck` 通过；`pnpm test` **295 项**、Python `unittest` **509 项**全部通过。
- **真实样本回放**：`resources/samples/csv/wencai-api-20260910.csv`（84 行、去重 42、识别 41）在 9/10 同日两个来源导入，`wencai-new-high-20261118.xlsx`（38 只）在 9/11 跨日再次导入；9/12 周六做归类与观察组操作。区间 9/8–9/13 实测：批次 3、去重证券 77、按日入选 79、首次 77、跨日再次 2、区间多次 2、来源 120、批次内重复 84、同日多来源 41；归类动作 5、涉及证券 3、期末状态 75 待归类/1 暂不关注/1 观察；观察加入 4、移出 2、跨组移动 1、A 组期末 2、B 组已删除。证据 `.local/acceptance/04/business-stats-real-sample-20261127T021241.json`；重启 Core 后同身份读回一致。
- **Web 宿主**：隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 使用独立数据目录 `data-04-stats-round1`（中间构建 `0.8.0-native.17`）全通过（`.local/verify-host-04-round1.log`）。最终候选 `0.8.0-native.19` 用 `data-04-stats-final19` 复跑：业务统计断言在启用态与重新启用态均通过（汇总/覆盖读取、折线+柱状 canvas 2、切周与部分周期提示、点数字看批次明细、观察组页签与饼图）。两次复跑都只在“重新启用”阶段的既有工单 01 原生 turn 等待上超时（`按预期到达模型请求：null`），与工单 03 记录的同类等待时序问题一致，本轮未改协作/引用代码，统计相关断言没有失败（`.local/verify-host-04-final19.log`）。候选包 `0.8.0-native.19`（101 文件，SHA-256 `D6B52C9BF8089C7C5274783F259B09B9822F2457160BDFAAD5EB56AD3432BB3B`）已装进当前 desktop Profile，`package.json` 版本与 `dist` 内容核对一致；浏览器新增「复盘页 → 查看同期业务统计」断言，带入范围一致。
- **桌面宿主**：官方 Electron 内置宿主 `node scripts/isolated-desktop.mjs verify` 通过（`.local/verify-desktop-04-final19.log`），桌面端启用态的业务统计读取、切周、点数字看批次明细、复盘同期范围带入、观察组饼图与折线/柱状 canvas 2 均通过。官方 Electron 窗口内的人工点击仍待 05 复核。\n- **仍缺证据**：官方 Electron 窗口内的业务统计人工点击；复盘同范围入口与 05 的留存复盘组合流程；图表项点击（柱/线/饼）有渲染测试与真实图表回调接线，但浏览器脚本仍只点了数字；暗色/窄屏/缩放只有代码路径；跨年周/月、23:30/00:30 边界和旧库升级后的统计语义只有部分自动化覆盖。

### 2026-11-27 运行修复（`0.8.0-native.20`）

- **现象**：业务统计页报 `OperationalError: no such table: observation_event_coverage`。
- **原因**：当前 Profile 的库曾被工单 04 的早期 v22 中间构建（`.17`）迁移到 schema 22，但当时 v22 只建了 `observation_membership_events`，`observation_event_coverage` 是评审修复后加入 v22 的。后续 `.18`/`.19` 启动时看到版本已是 22，不会重跑 v22 迁移，覆盖表一直缺失；统计读取该表时直接失败。
- **修复**：schema v23 以幂等方式补建 `observation_membership_events`/`observation_event_coverage`、索引、legacy join 回填与覆盖行，无论早期 v22 库缺哪部分都能恢复；`legacy_observation_gap` 对缺表返回 `None` 兜底，避免一个可选覆盖标记拖垮整页。
- **验证**：`python/tests/test_storage.py` 新增 v22→v23 缺表修复与重放幂等用例，`python/tests/test_business_statistics.py` 新增真实 Core 打开旧 v22 库后读取统计的用例；`pnpm run typecheck` 通过，Node **295** 项、Python **511** 项全部通过。
- **现场修复**：安装 `0.8.0-native.20` 后停用并重新启用 `include:dailyscreen`，worker 重启执行 v23；实际 Profile 库 `schema_meta=23`，`observation_event_coverage` 已存在（worker 新 pid），业务统计恢复可读。候选包 101 文件，SHA-256 `A9AC48BB5678E2D7A702F1554235C17D9411102A224AF52CA0392BCD50A616C2`。官方桌面宿主 `desktop:verify` 用新数据目录复跑通过（`.local/verify-desktop-04-v20.log`）。
