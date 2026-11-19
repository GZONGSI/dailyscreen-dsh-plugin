# 02: 导入、候选归类、观察与笔记

**What to build:** 汇总四张子工单的交付，在 Web 与官方 Electron 实际走通导入、候选归类、观察、笔记和重开。

**Blocked by:** [02_2 文本、XLSX、链接与导入确认](02_2-import-formats-and-drafts.md)、[02_4 观察组、个股笔记与浏览恢复](02_4-observation-notes-and-reopen.md)

**Status:** done

> 2026-11-18 总验收完成。Web 与当前官方 Electron 窗口用同一份 38 行问财样本走通导入、归类、回看、观察、笔记、查找与重开。后续复验在独立数据目录补齐文件控件、观察详情写笔记和窄面板往返。完整宿主重启留给 08，各轮包与窗口证据见下方。
>
> 候选归类布局、观察组布局和个股详情信息层级的后续 Lite 对照由 [09](09-lite-frontend-alignment.md)从本工单的交付继续推进。

- [x] [02_1 CSV 导入、批次结果与中断续跑](02_1-csv-import-and-resume.md) 从实际提交产生数据，并验证原请求恢复。
- [x] [02_2 文本、XLSX、链接与导入确认](02_2-import-formats-and-drafts.md) 走通批次内确认和草稿发布。
- [x] [02_3 候选队列、个股详情与连续归类](02_3-candidate-queue-and-classification.md) 走通逐股处理、回看、批量操作与浏览恢复。
- [x] [02_4 观察组、个股笔记与浏览恢复](02_4-observation-notes-and-reopen.md) 走通分组、证券查找、共用个股详情与重开。
- [x] 用同一业务样本按 [Lite 前端体验基准](../spec.md#lite-前端体验基准)对照实际 Web 和官方 Electron。走通导入确认、从批次开始归类、处理后回看、加入观察、写笔记、查找读回与重开恢复。比较步骤、可见结果和返回位置，在窄面板核对列表与详情往返及主要动作。记录宿主差异，复用子工单的边界场景证据。
      — 2026-11-18：两端主链、窗口内链接补录/草稿发布、窄面板列表/详情往返均已走通；证据见下方。
- [x] 汇总由生产入口和真实 SQLite 生成的续跑证据，覆盖首批未提交、部分提交、已提交后响应丢失。核对原日期、来源、批次、候选和回执。
- [x] 提交并回填验收记录。记录验收提交、包摘要、宿主版本、样本和两端结果；更新父票勾选项及 [工单计划](../ticket-plan.md)。

**验证归属:** 子工单维护各自的生产入口测试。本单复用其证据，并负责两端实际工作台的跨工单用户流程。宿主与测试数据范围遵循[开发验证与宿主故障恢复](../../../docs/testing-and-recovery.md)。

## Comments

### 2026-11-18 总验收记录（agent）

**候选包与宿主**

| 项 | 值 |
| --- | --- |
| 候选包 | `dailyscreen-plugin` 0.2.1，`.local/pkgs/dailyscreen-plugin-0.2.1.tgz` |
| 包摘要 | 分开记录，不混为一份：同一 38 行主链首次回放使用 0.2.1 安装包（57 文件，SHA-256 `06a5900eea9547de63464db332858bda05ab45f261c2614ae74bc7b8becda187`）；随后的隔离回归日志实际安装的是加入两份样本后的 0.2.1 59 文件包（SHA-256 `7207a3e59fd3ded36df087813d27388b860572422f52f732ca1e460d2d3fdb85`）；本轮复审修复与重跑使用 0.2.2 59 文件包（SHA-256 `2d9ceee000ef0d675ebabbd3c199514736e300fa895cb08e41bcdd350b6deb4b`） |
| 宿主 | 官方 DSH `0.2.2-rc.3`；Node `24.19.0`；Python `3.14.6` |
| 样本 | 用户 2026-11-18 导出的「创120日新高，上市满1年」XLSX，38 行全部识别，SHA-256 `239f58687ae351f891715464e99b5b0e2202abb6e4545e4f54fe19cd993ca39b`；已随包保存为 `resources/samples/xlsx/wencai-new-high-20261118.xlsx` |
| 证券 | `600000.SH` 浦发银行（样本内；跨 Web/Electron 同一条） |

**Web（隔离 Home/Profile/数据目录 + 真实 Edge）**

- 导入：`import.submit` 经页面同源入口提交，38 行声明/解析/识别均为 38，新增 38；批次 `6f3885f6d202d575a42cf2e75c6670f2`。
- 归类：从批次点「开始归类」，筛到 600000，暂不关注并回看处理记录，再重新归类；随后加入观察组（默认组 + `验收-600000-024542`），写笔记，观察页与查找结果都读回同一笔记和来源。
- 重开：页面刷新后观察位置仍为 `groupId=group-a0fa9be410b4 / sort=code / currentSecurityId=600000.SH`；`POST /retry` 换 worker（pid 5344）后同一位置与事实仍可读。
- 证据：[web-report.json](../../../.local/acceptance/web-report.json)、[web-03-observed.png](../../../.local/acceptance/web-03-observed.png)、[web-04-note.png](../../../.local/acceptance/web-04-note.png)、[web-06-search.png](../../../.local/acceptance/web-06-search.png)、[web-07-reload.png](../../../.local/acceptance/web-07-reload.png)。

**官方 Electron 窗口（当前实例，`desktop` Profile）**

- 插件 0.2.1 已在当前窗口热加载；数据目录 `C:\Users\user\.dsh\dailyscreen`，宿主进程 6028。
- 导入同一 38 行样本：38 声明/识别，新增 37、合并 1；批次 `d3d5f694a6ffa239e80d4f8396e672a0`。
- 同一证券 600000：暂不关注 → 已处理回看（处理记录「待归类 → 暂不关注」）→ 重新归类 → 加入默认组与 `验收-600000-021403` → 笔记 1 条；观察工作区与顶部「查找证券」都读回同一来源、关系和笔记。
- 重开：页面刷新后当前组、排序与当前证券恢复；`POST /retry` 重启 worker（pid 27580）后同一位置与事实仍可读。
- 证据：[electron-review-600000.png](../../../.local/acceptance/electron-review-600000.png)、[electron-note-600000.png](../../../.local/acceptance/electron-note-600000.png)、[electron-observation-detail.png](../../../.local/acceptance/electron-observation-detail.png)、[electron-search-open.png](../../../.local/acceptance/electron-search-open.png)、[electron-after-reload-main.png](../../../.local/acceptance/electron-after-reload-main.png)、[electron-after-worker-restart.png](../../../.local/acceptance/electron-after-worker-restart.png)。

**Electron 窗口补录、草稿与窄面板**

- 链接补录：批次 `63afc4dd1a0bc41fb64cdaacf41385e3` 在窗口批次页补录 `600000 / 600009 / 600018 / 600000`，点「补录并发布」后 `published`；计数 `declared 4 / parsed 4 / unique 3 / recognized 3 / new 1`，逐股明细保留批次内重复行。证据：[electron-link-published-ui.png](../../../.local/acceptance/electron-link-published-ui.png)、[electron-link-result.json](../../../.local/acceptance/electron-link-result.json)。
- 草稿发布：窗口草稿修订 1、3 行；点「保存草稿」后再点「提交草稿」，产生批次 `3b043a8e8c3bbd13f2c4f2cf08318f35`（粘贴文本），`declared 3 / unique 2 / recognized 2 / new 0`；结果页显示「本次提交结果 · 已提交」和逐股 `002148 / 301288`、重复行。证据：[electron-draft-published.png](../../../.local/acceptance/electron-draft-published.png)、[electron-draft-result.json](../../../.local/acceptance/electron-draft-result.json)。
- 窄面板：窗口缩到 800×1000 后先显示观察列表（当前组「验收-600000-021403」、代码排序、当前证券 600000）；点「打开当前观察证券」进入详情，详情含来源、处理记录与笔记，点「返回观察列表」回到列表；`narrow-back` 结果为 `listVisible=true / detailVisible=false`。证据：[electron-narrow-list2.png](../../../.local/acceptance/electron-narrow-list2.png)、[electron-narrow-detail6.png](../../../.local/acceptance/electron-narrow-detail6.png)、[narrow-back-result.json](../../../.local/acceptance/narrow-back-result.json)。

**02_2 真实歧义 XLSX**

深交所官网 A 股列表导出（`A股代码` 2905 / `B股代码` 33）在 Web 界面停在代码列选择；点 `A股代码` 后按原批次发布，`declared 2905 / parsed 2905 / recognized 2894`，第 2 行 `000001 平安银行`。样本、SHA、计数与截图见 [02_2 验收记录](02_2-import-formats-and-drafts.md)。

**最终回归**

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 44 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 217 tests, OK（新增 SZSE 真实歧义样本、38 行问财样本回归） |
| `pnpm run pack:plugin` | 59 文件（最终工作区包） |
| `pnpm run host:verify` | exit 0，1,100 项断言，0 失败（重置隔离数据后；`.local/verify-host-02-acceptance.log`） |
| `pnpm run desktop:verify` | exit 0，549 项断言，0 失败（`.local/verify-desktop-02-acceptance.log`） |

**续跑证据（复用 02_1）**

`python/tests/test_import_recovery.py` 用生产 worker 的 JSONL 入口在三个中断点各跑一遍，并在同一数据目录重启真实 worker：

| 中断点 | 结果 |
| --- | --- |
| 受理后首批落库前 | `import.requests` 保留原 `requestId`/北京时间导入日；暂存已清理，靠归档原件续跑；发布后候选 000001、600000，回执可按原身份读回 |
| 批次之间 | 只续完未落库来源；首批不重复发布，两只候选各只有一条来源证据；回执与结果一致 |
| 已提交但响应丢失 | 没有未完成请求，业务事实与回执已落库；按原 `requestId` 读回同一结果，重放返回 `replayed`，批次与候选不增加 |

同一套还覆盖跨日续跑沿用首次导入日、原件被改写时只有该来源 `rejected`、链接原件恢复后回到待补录、以及大观察列表/旧版浏览回执的帧上限。缺点击证据的两项按当前口径记录：中断后「未完成的提交」界面、原件恢复后点击「从原件重试」；数据恢复由真实 worker 覆盖，窗口没有稳定造出这两个状态。

**仍未完成 / 未覆盖（边界）**

- **完整宿主重启**：只刷新页面和重启 Core worker；没有关闭/重开 Electron 宿主。页面刷新 + `POST /retry` 已覆盖本次“重开恢复”的业务事实，完整宿主重启留给 08 的最终安装包验收。
- **日用 `dataDir` 独立测试目录配置**：已在 2026-11-18 复审窗口回放中完成，不再作为未覆盖项（见下）。
- 02_2 的「从原件重试」按钮点击证据仍缺（真实 worker 已覆盖数据恢复）；真实问财 40 行工作簿仍是单表，歧义样本使用深交所列表。
- Electron 主进程的更新/退出检查仍按[测试与恢复](../../../docs/testing-and-recovery.md#与日用实例并行的规则)的既有豁免记录。

### 2026-11-18 复审修复（Standards 5 / Spec 4）

**修复**

- **观察动作待核对请求**：候选工作台现在保存 `observation.skip` / `observe` / `leave` 的原 `requestId`、候选和提交时浏览位置；刷新按新修订重建详情后，工作台仍显示「核对观察结果」，按原身份读回执并继续前进。回归在两端浏览器流程里先丢响应、再刷新、再核对同一回执。
- **窄面板查找打开详情**：候选与观察都在设置详情可见前保存列表 `scrollTop`；从顶部查找直接打开详情再返回，恢复同组、同排序、同证券和非零滚动。浏览器与 Electron 窗口均覆盖。
- **验收脚本观察组分页**：HTTP 与浏览器核对按 200 个一组读完观察组；`isolated-host start` 复用 `accessToken` 并等待 token，不再把地址与 token 分段到达当成已就绪。
- **Electron 独立测试数据**：临时在 `desktop` Profile 的 `cordis.patch.yml` 为 `dailyscreen` 行配置 `.local/desktop-window-02/data` 和 `.local/dev-desktop-rework` 解释器，HMR 生效后在当前窗口完成回放；完成后已还原补丁并切回 `C:\Users\user\.dsh\dailyscreen`。日用库未被本轮写入。
- **同一样本的界面导入**：Web 用真实文件控件、Electron 用原生「打开」对话框提交 38 行 XLSX，不再直接调用暂存与 `import.submit`。
- **Lite 对照**：用 Lite `0251153` + 独立 `.local/lite-acceptance-data` 回放同一文件，对照入口、确认/取消、可见计数、处理后回看、观察/笔记、查找与重开位置；详见 `.local/acceptance/lite-comparison.md`。
- **记录更正**：02_2 的上传步骤改为“同源暂存接口提交原字节，再在界面选列”，不再声称文件控件；本票包摘要分开记录 57 文件 `06a5900e…`（0.2.1 主链）、59 文件 `7207a3e5…`（0.2.1 隔离回归）和 59 文件 `2d9ceee0…`（0.2.2 本轮修复）。

**复验结果**

| 项 | 结果 |
| --- | --- |
| 候选包 | 0.2.2，59 文件，SHA-256 `2d9ceee000ef0d675ebabbd3c199514736e300fa895cb08e41bcdd350b6deb4b` |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 44 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 217 tests, OK |
| `pnpm run pack:plugin` | 59 文件 |
| `pnpm run host:verify` | exit 0，1,161 项断言，0 失败（`.local/verify-host-02-r3.log`） |
| `pnpm run desktop:verify` | exit 0，582 项断言，0 失败（`.local/verify-desktop-02-r2.log`） |
| Web UI 导入 | `wencai-38-ui-1794975984096.xlsx`，批次 `37f98cc7a2f6d679fd9579ebe47a2363`，请求 `8579ec95-8994-4350-9912-85d6ddfb6b9d`，38/38，新增 38；完整链见 `.local/acceptance/web-report.json` |
| Electron UI 导入 | `wencai-38-electron.xlsx`，批次 `fa9c9e2bd8520425a5381ba643a3bcb2`，请求 `75a83ba8-c89a-4c71-b55a-8cc06c3d7cb7`，38/38，新增 38；隔离数据目录、刷新恢复、查找读回与窄面板滚动见 `.local/acceptance/electron-r2-report.json` |
| Lite 对照 | 同一 38 行样本；Lite 显示来源 39/解析 39/识别 38/跳过 1（尾注行），插件在解析前去掉尾注行，显示解析 38/识别 38/跳过 0。`lite-*.png` 与 `lite-comparison.md` |

**剩余边界**

- 完整 Electron 宿主重启仍未回放；页面刷新与 Core worker 重启已覆盖业务事实恢复，完整宿主重启留给 08。
- 02_2「从原件重试」按钮点击证据仍缺；Electron 主进程更新/退出仍按既有豁免。
- 日用 Electron 的验收数据已切回日用库；本轮隔离数据保留在 `.local/desktop-window-02/data` 供复核，未写入 `C:\Users\user\.dsh\dailyscreen`。

### 观察动作并发与同样本笔记补验

- 候选工作台在首次提交时锁定观察动作，保留请求身份、候选和当时的浏览位置。加入／保留、跳过与移出共用一个待核对入口。恢复后至多发起一次独立导航。
- 两端浏览器回归覆盖三种动作提交后丢响应、刷新重建详情、从页面按原身份读取回执、重复点击核对按钮及单次导航。还扣住在途跳过响应并尝试选另一只证券。候选窄面板先在 40px 点击行，再在 20px 由顶部查找打开，返回须恢复到 20px。
- 本次代码候选包仍为 0.2.2，59 文件，SHA-256 `525c43678e837bc206a3dc897d5b1ec65ab65e11e03b7bf22870fc67630cb6f2`。类型检查、44 项 Node 测试、217 项 Python 测试及打包通过。隔离 Web 和桌面宿主分别通过 1,191 和 597 项断言，见 [Web 日志](../../../.local/verify-host-02-recovery.log) 与 [桌面宿主日志](../../../.local/verify-desktop-02-recovery.log)。

| 窗口或页面证据 | 包与数据 | 已核对内容 |
| --- | --- | --- |
| 首轮 Electron 窗口 | 0.2.1 57 文件 `06a5900e…`，`C:\Users\user\.dsh\dailyscreen` | 链接补录、草稿发布、Core worker 重启。见首轮记录 |
| 复审 Electron 窗口 | 0.2.2 `2d9ceee0…`，`.local/desktop-window-02/data` | 同一样本文件控件提交 38/38、归类与回看、观察、查找、页面刷新及窄面板往返。见 [窗口报告](../../../.local/acceptance/electron-r2-report.json) |
| 本次 Web 笔记补验 | 0.2.2 `525c4367…`，`.local/dev-rework/data` | 在批次 `37f98cc7…` 的 600000 观察详情新增笔记，通过顶部查找读回，归类状态及修订一致。见 [Web 笔记报告](../../../.local/acceptance/web-observation-note.json) |
| 本次 Electron 笔记补验 | 当前窗口既有 0.2.2 安装，`.local/desktop-window-02/data` | 批次 `fa9c9e2b…` 对应的观察详情保存笔记，通过顶部查找读回。SQLite 确认原件摘要、笔记、归类状态／修订和观察位置。完成后按原字节还原 Profile 补丁。见 [窗口笔记报告](../../../.local/acceptance/electron-observation-note.json) |

**提交**

- `31f53eb` 工单 02_4 最后一轮修复（分页、请求身份、观察恢复）
- `c63160d` 深交所真实歧义 XLSX 样本与解析回归
- `d47700a` 验收候选包 0.2.1 与隔离宿主登录 token 记录
- `423df2b` 02 总验收使用的 38 行问财样本
- `5d0dff9` 工单 02 总验收与 02_2 真实歧义样本记录
- `d62530f` 完成桌面链接补录、草稿发布与窄面板验收记录
- `cefe02a` 复审修复：观察动作原请求、窄面板滚动、脚本分页/令牌、UI 导入与记录更正
