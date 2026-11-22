# 08: 首轮装包、插件共存与外部恢复验收

**What to build:** 用最终插件包在 Web 和官方 Desktop 完成一次完整业务链，并证明与实际常用插件共存、故障可定位、宿主外部恢复及匹配业务备份读回。

**Blocked by:** 04：问财两端一键代码交接；07：共享知识与方法的跨会话采用

**Status:** ready-for-human

- [x] 用最终包在独立 Web 与桌面宿主运行根比较基础宿主、仅装本插件和常用插件组合，记录实际核对的行为与版本。桌面窗口按[开发验证与宿主故障恢复](../../../docs/testing-and-recovery.md)使用当前官方 Electron 实例和独立插件测试数据，验收后停用插件并保留安装与数据。按该文档记录已豁免的宿主项目。
- [ ] 两端分别完成一次[首轮主流程](../spec.md#用户主流程)。从问财交接并导入一批实际证券，沿用工单 02 的人工操作路径，选其中一股在详情和数据中心核对更新，再把对象交给明确会话，继续验证结构化成果与共享知识/方法。按 [Lite 前端体验基准](../spec.md#lite-前端体验基准)记录关键操作、结果、返回位置及宿主差异。各工作区的细节对照复用前序证据。
- [x] 在独立测试运行根演练插件加载或 Host 故障后的宿主外部恢复，验证可用的停用或离线移除路径，以及重新装回已知可用包。演练从宿主入口或 CLI 完成。
- [x] 用独立测试数据生成一致的临时备份，按匹配版本验证业务事实和成果读回。记录所用版本、目录与恢复结果，演练完成后清理临时备份。
- [x] 区分本插件、插件组合、DSH 自身缺陷和运行环境问题，按版本核对官方讨论/问题与修复依据。
- [x] 记录基础/完整依赖、准备、启动、闲置和更新成本，以及确实验证的共存范围和剩余限制。

**验证归属：** 复用 01–07 的测试与证据。本票负责最终包的共存、宿主故障与外部恢复、独立测试备份读回及两端各一次主流程。[09](09-lite-frontend-alignment.md) 复用本票的最终包与两端结果，完成前端对齐验收。

## Comments

### 2026-11-22 首轮最终包两端主流程、共存、外部恢复与备份验收

**版本与边界**：最终包 `dailyscreen-plugin@0.7.0-knowledge.2`（91 文件，SHA-256 `1389E695DB1A9C0D6A601357A6890E61695FF6372EBC63A19C3BBAEEAA5EF194`），宿主 `0.2.2-rc.5`，Python 3.14.6，schema 16。本票未改产品代码；`pnpm run typecheck`、171 项 Node、384 项 Python 复跑通过，日志 `.local/acceptance/08/tests-final.log`。按 [测试与恢复](../../../docs/testing-and-recovery.md#环境选择) 的默认边界，日用实例可复用；本轮因需空库/独立故障注入，使用独立运行根 `.local/dev-rework`（Web 主流程、真实模型、真实问财）、`.local/dev-08-coexist`（共存）、`.local/dev-08-recovery`（故障与外部恢复）、`.local/dev-08-desktop-readback`（桌面冷启动读回/备份），以及当前官方 Electron 窗口的独立测试数据目录 `~/.dsh/dailyscreen-08-window/`；日用 `~/.dsh` 库未被写入（桌面验收前后 SHA-256 `3FF23D62…`、大小与 mtime 不变）。

**1. 基础 / 仅本插件 / 常用插件组合（两端）**：Web 与桌面各三组（共六组）全部通过——基础宿主、仅装 DailyScreen、DailyScreen+dshmarket@1.73.21。Web 启动到打印地址约 6.1–7.8s、到 status 200 约 7.1–8.8s；桌面宿主入口约 2.0–2.5s / 2.6–3.2s。dshmarket 与锁定宿主兼容；其默认隐藏侧栏行时用 `POST /dsh-market/sidebar-entry {"enabled":true}` 打开，两侧栏/面板与其余路由同时可用；分别停用任一插件不影响另一个。桌面宿主以 Node 模式直接启动时 stderr 的 telemetry `serviceVersion` 警告在空宿主同样出现，与插件无关。证据 `.local/acceptance/08/coexist/`。

**2. Web 端主流程（真实问财 + 真实模型）**：独立 Home/Profile、空库起步。真实问财 `股价大于500元`（**只 1 次查询**，声明 7 == 去重 7 == 读 1/1 页；代码 600519/688836/688256/002371/688072/688498/688808，登录态只读自 Lite secrets，未打印）→「传入导入页」空草稿直接预填、候选仍 0 → 明确提交为文本批次 `c989bfa3580c156124840dd7ede0482e`（published 7/7）→ `600519.SH` 加入 `08 Web 验收组`（observed）并写笔记 `note-9f2f2df3d251` → 真实联网单股更新 `market-8c15efb3abf5`（success 1/1，来源 `tdx.raw+sina.qfq-factor`，行情日 2026-11-20）→ 数据中心同轮结果 → 固定输入 `snap-eedf46476ef6`（请求 2025-11-22—2026-11-22、实际 2025-11-24—2026-11-20、241 根、覆盖 32/32、换手 20/32、前复权元/手/%、预览 8/241、完整数据 241/241）。随后真实模型（`workbuddy2api/deepseek-v4.1-flash`，profile 补丁 + 启动 env 注入 key，未打印）在成果页交付后采用 v1 `artifact-c9540baf7db3`（6 论断/3 图表/8 依据；首次 `sources[0].kind` 非法被 `invalid-input` 拒绝、坏版本未发布，新身份重试成功）→ 从 v1 图表 `chart-monthly-close` 精确续谈（reference 固定第 1 版原选区）并提交 v2（8 论断/4 图表/11 依据，changeNote 明确改动，v1 不变），比较页与 `GET /research/compare` 均通过 → A 从 v1 沉淀共享方法 `maotai-range-review` v1（来源快照、案例 v1）→ 新会话 B 发现并采用 `adoption-0dee3a73fb64`（contentDigest 一致）→ B 用采用版本生成 `artifact-bb27dd14fe63`（8 论断/3 图表/14 依据，methods 引用 adoptionId/contentDigest）→ 同数据目录冷启动读回全部事实/成果/采用/续谈引用 → 运行时一致备份 6 文件 915,920 B（DB 802,816 B，排除 market-cache）→ 改名模拟丢失 → 副本恢复冷启动读回一致 → 清理并复位。证据 `.local/acceptance/08/web/`（`flow-state.json`、`flow-report.md`、`agent-report.md`、`agent-summary.json`、`screenshots/`、`screenshots-agent/`）。

**3. 桌面端主流程（官方 Electron 窗口 + 独立测试数据）**：`desktop` Profile 原位升级到最终包（`application: "applied"`），临时 `dataDir`/`python` 指向 `~/.dsh/dailyscreen-08-window/data`、`marketAuto: false`；窗口诊断显示最终包、测试数据目录与 worker ready。从真实问财导出工作簿 `wencai-new-high-20261118.xlsx` 取 38 个代码，以窗口「粘贴文本」纯代码来源导入（批次 `9fde3bbf57bd…`，`kind=text`，published 38/38）→ `000530.SZ` 加入默认观察组（observed）并写笔记 → 真实联网单股更新（成功，来源 `tdx.raw+sina.qfq-factor`，行情日 2026-11-20）→ 固定输入 `snap-5351307767ff`（122 根、覆盖 32/32、换手 20/32）→ 交给新建会话 `session-7197556b…`（交付 `delivery-d22bbe3d3220`/token `dsi_bef433810b1e4ac5`）→ 真实模型 `dailyscreen_research` + `dailyscreen_artifact adopt` 采用 v1 `artifact-eb0de852a0b0`（7 论断/4 图表/21 依据；一次 `invalid-input` 后重试）→ 从 v1 数据行精确续谈（`objectKind=row`、`objectId=chart-turnover:row:1`，交付 `delivery-a6028a0c4028`）→ 真实模型提交 v2（8 论断/4 图表/23 依据，标题「（修订版）」），窗口同时显示第 1/2 版与「本版变化」。验收后按票面停用 `include:dailyscreen`（`application: "applied"`，status 404、worker 退出），保留安装与测试数据。独立桌面宿主（官方安装包入口、独立 Home/profile）对同一测试数据冷启动读回 124 项检查全部通过（批次/候选/观察/笔记/行情/固定输入 122 根/成果 v1+v2/续谈交付）；运行时一致备份（DB 798,720 B + 4 业务文件 124,947 B，排除 528 MB market-cache）→ 改名模拟丢失 → 副本恢复冷启动逐字段读回 18 组事实 diff=0 → 清理并复位（主库 SHA 不变）。Profile 最终补丁中的临时 `dataDir`/`python` 已移除，另由停用操作写入 `id: dailyscreen, disabled: true`（当前 SHA-256 `68B6A88A…`；操作前原字节备份 `7217A116…` 在 `profile-backup/`）。证据 `.local/acceptance/08/desktop/`。桌面问财段说明：应用重启后受管 guest 登录态失效，本轮未重复真实登录；问财真实交接沿用[工单 04](04-wencai-code-handoff.md) 同窗口证据，导入使用同一业务来源的真实导出工作簿。

**4. 宿主故障与外部恢复**：独立根 `.local/dev-08-recovery/`，8 阶段 143 项检查通过。一次性 fixture 在 `apply()` 同步抛错时宿主仍启动并打印地址，stderr 为 `dsh: warning: 1 entry did not activate` + 堆栈，DailyScreen status/真实调用/回执/客户端半体仍可用；分离定时器未捕获异常则宿主约 8.3s 后 exit 1、不打印地址、无残留进程。宿主退出后用官方桌面 CLI（隔离 Home）`plugin list`（600ms）→ `remove ds08-broken-plugin`（676ms）/`remove ds08-fatal-plugin`（692ms）→ 重启干净启动；再 `remove dailyscreen-plugin`（758ms）→ 404、原生 GUI 正常；重装最终包（882ms，91/91 文件一致）→ 401/登录 200/worker ready/真实调用 committed→replayed/回执读回/停用启用往返；恢复阶段约 23s。真实强杀宿主（只按命令行归属 `taskkill /F`）：worker 1ms 内退出、无残留、`worker.lock` 为陈旧 JSON、重启后首次调用直接成功（无 `data-dir-busy`），新 worker ready 约 7.3s。证据 `.local/acceptance/08/recovery/`。

**5. 成本与归因**：tarball 1.06 MiB/91 文件、解包 3.35 MB；空 venv 3,825ms/12.4 MB；`pack:plugin` 2,871ms；profile 创建 199ms；官方 CLI `plugin add` 821ms；Web 宿主启动到 status 200 约 7.7–8.5s、worker ready 8.2–9.0s；闲置 3 分钟宿主 CPU 均值 0.93% 单核、RSS 约 305 MiB、worker 39 MiB；remove+add 1,440ms；停宿主→worker 退出约 52ms。测量条件（温缓存、`marketAuto=false`、同机并发 CPU 20–36%）和原始数据见 `.local/acceptance/08/cost-audit/costs.md`，不能把温缓存安装耗时当首次安装成本。归因（`.local/acceptance/08/upstream.md`）：本机 pnpm 12.3.4/Windows hoisted 的 `0xC000001D`/`ERR_PNPM_EPERM` 用官方随附 pnpm 11.28.5 绕过（官方提交 d9f6afeb），不在本机复现 #13492；`plugin remove` 残留、桌面恢复边界（#913/#917/#9658）仍为上游开放问题；可选插件加载失败属宿主 documented best-effort（[#2463](https://github.com/deepseek-ai/deepseek-harness/discussions/2463)），未捕获异常 fatal 属官方策略（[#9904](https://github.com/deepseek-ai/deepseek-harness/discussions/9904)）。**归因修正**：#3536/#2752 记录的是 client 半体白屏，不能解释锁定版 required 条目启动失败；required 启动失败应按 rc.5 [启动/重载规则](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/boot/app-boot/README.md#startup-and-reload-failures) 归因。窗口 UIA 内容树塌缩只有现象与截图+坐标替代操作记录，根因未确认，不归为插件错误。文档已回写 `docs/development.md` 的 08 节与 `docs/testing-and-recovery.md` 的「工单 08 最终包组合与恢复证据」。

**仍未覆盖 / 需要人复核**：
- 官方 Electron 应用整体重启未做（窗口会话运行在宿主内，重启会中断当前会话）；用独立宿主进程在同一测试数据上冷启动读回替代，并已记录这一差异。
- 桌面窗口内**没有**点「比较版本」两版对照，也**没有**点共享知识/方法的创建与跨会话采用；这两段由 Web 端真实模型验收（比较页/compare、方法创建/采用/B 成果）与 06/07 探针覆盖，但严格意义的两端逐项前端对照未完成。
- 共享方法的**修订/停用**与“旧成果保留旧版正文”只由 07 探针与单测覆盖，本轮真实模型只做 create → discover → adopt → 用采用版本生成成果，没有在 08 的真实模型链路里修订/停用方法。
- 动态方法 Skill 在模型侧的目录/加载正文未单独核对（采用走 `dailyscreen_knowledge` 工具；静态目录证据见工单 07/08 Web 报告）。
- 自动补取（16:30–22:30 定时、启动补更）与来源/worker 失败注入未按真实墙钟验证：隔离验收统一 `marketAuto=false`，只验证了单股真实联网更新成功路径与最后可用数据读回；失败保留最后数据、数据中心进度/失败/重试沿用 03 的证据。
- 桌面问财真实登录与一键交接未在本轮窗口重复（复用 04）；Web 首次 run 曾在观察组异步加载处中止，**未第二次查询问财**，在同一数据目录续跑后通过（记录在 `.local/acceptance/08/web/flow-resume.json`/`flow-finish.json`）。
- 返回位置与宿主差异：本轮只记录了从导入结果进入候选/观察的应用内返回；分页/筛选/列表位置恢复与 Web/桌面差异沿用 02/03/09 的前端对照证据，未在 08 新增逐项记录。
- Electron 恢复对话框实际点击、宿主假死（不是退出）、Electron userData/单实例锁、干净机器安装仍按既有豁免不在本轮。
- 官方 Electron 窗口验收后段 Chromium UIA 内容树塌缩为仅窗口按钮（宿主可访问性状态，不是插件错误），后续用截图+坐标真实点击完成；若需完整 UIA 交互证据需重启应用后再补。
- 备份恢复未注入磁盘级损坏；备份/恢复目录已按票面清理，仅保留报告中的摘要与路径。

**过程与治理记录**：本轮按 `docs/local-artifacts.md` 做了 `.local` 盘点：`dev-rework`（约 806 MB）、`dev-desktop-rework`（约 1.14 GB）、`.local/tmp/2026-11-22-08`（清理浏览器资料目录后余约 20 MB）与各 `dev-08-*` 隔离根保留到 09/复核；`.local/acceptance/08` 证据（约 107 MB）保留；已删除 web-agent 遗留的 Edge 浏览器资料目录（446 MB）。`~/.dsh/dailyscreen-08-window/` 测试数据（约 553 MB，含可再获取的 `market-cache`）按票面保留，复核日期 2026-12-06；日用库与 Profile 只保留安装与 `disabled: true`，未迁移/重建日常业务数据。

### 2026-11-23 双轴评审修复补验

**依据**：以 `6cc785d` 为基线审查 `8f1275f` 的四份验收文档；本轮只补验证据与修正记录，未改产品代码，最终包仍为 `0.7.0-knowledge.2`（91 文件，SHA-256 `1389E695…`）。

**Standards 修复**：
- **汇总不再提前标为已验收**：`docs/development.md` 的基线表和 08 节改为“验收执行完成，桌面窗口主流程待人工复核”，明确列出未完成的问财一键交接、版本比较点击、跨会话采用与动态方法 Skill 模型侧加载。
- **桌面 Profile 摘要前后矛盾**：统一记录为“临时 `dataDir`/`python` 已移除；停用项写入后补丁 SHA-256 `68B6A88A…`，操作前原字节备份 `7217A116…`”。本轮复核再次停用后恢复同一 `68B6A88A…`，status 404、worker 退出，日用库未被写入。
- **故障归因收紧**：#3536/#2752 只作为 client 半体白屏参考，不再解释 required 条目启动失败；required 失败按 rc.5 启动/重载规则归因。窗口 UIA 内容树塌缩只记录现象与截图+坐标替代操作，根因未确认。
- **成本汇总直达测量报告**：08 节链接 `.local/acceptance/08/cost-audit/costs.md`，注明温缓存、`marketAuto=false`、同机并发 CPU 20–36% 等条件，并提示不能把温缓存安装耗时当首次安装成本。

**Spec 补验**：
- **桌面宿主故障后的外部恢复（P1）**：新增独立根 `.local/dev-08-desktop-recovery`，用官方 Electron 安装包内的 `dsh-desktop-host/lib/index.js` 入口和独立 Home/profile 启动桌面宿主。安装一次性致命 fixture 后宿主 exit 1、不监听端口；用同一安装包自带的桌面 CLI 离线 `list` → `remove ds08-desktop-fatal-plugin` → `remove dailyscreen-plugin`，宿主干净启动且插件路由 404；`plugin add` 重装最终包 91/91 文件一致，重启后无会话 401、登录后 200、`smoke.echo` committed/replayed、worker ready、客户端半体可访问。**50/50 项通过**，日用库 SHA-256 前后不变。证据 `.local/acceptance/08/recovery/desktop-host/desktop-host-recovery.json` 与 `logs/`。该证据是 desktop host 进程，不等同于 Electron 恢复对话框/应用整体重启，后者仍未点击。
- **数据中心逐股结果（P1 证据缺口）**：从桌面测试库只读核对同一轮次 `market-3533cb93b943`（trigger=single，target 2026-11-20，total/done=1/1，failed=0），逐股行 `000530.SZ` status=ok、source `tdx.raw+sina.qfq-factor`、trade_date `2026-11-20`、elapsed 154ms。证据 `.local/acceptance/08/desktop/data-center-run.json`。窗口锁屏导致未补数据中心页面截图，页面/接口层复核仍建议在下一轮做一次。
- **桌面窗口主流程仍未闭合**：本轮解锁后能打开问财和成果页，但 Windows 会话随后自动锁屏；受管 guest 未登录，guest 内坐标点击无法稳定到达（点击落到宿主会话列表），因此未完成：最终包上的真实问财一键交接、窗口「比较版本」点击、窗口共享方法创建/跨会话采用、动态方法 Skill 的模型侧加载正文。Web 端最终包已完成真实模型创建/采用，作为领域链路证据保留；这些窗口项继续未勾选，不冒充完成。

**结论**：桌面宿主外部恢复与逐股数据中心证据已补齐；两端主流程的桌面窗口子项仍缺，工单继续 `ready-for-human`，主流程勾选项保持未勾选。
