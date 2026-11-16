# 02_1: CSV 导入、批次结果与中断续跑

**What to build:** 在实际插件工作台上传一份 CSV，从批次列表进入结果详情，看到已发布的候选。用同一条链证明多来源请求中断后可以恢复。

**Parent:** [02 导入、候选归类、观察与笔记](02-import-classify-observe-notes.md)

**Blocked by:** [01 隔离安装与插件运行闭环](01-isolated-plugin-runtime.md)

**Status:** done

- [x] 参考 Lite 的 `ImportWorkspace`，将来源编辑、最近批次和选中批次的结果组织在同一工作区。选择或拖入 CSV 后可逐项移除，明确提交后停在结果页。可选中历史批次，核对日期、新增、合并、重新归类、跳过及逐股明细，并从结果点「开始归类」。支持 Lite 已确认的常用 CSV 分隔符和编码，保留代码前导零。交互式消歧由 02_2 补齐。
      — 导入工作区左栏是提交区（选择/拖入、逐项移除、提交、清空）与最近批次、未完成提交；右栏是选中批次的导入日、状态、数量与逐股明细（分页 100 行）。提交成功后停在结果页并选中本次第一个来源，点「开始归类」打开候选队列。最近批次可翻页，区间按已载入的那一页显示。结果未知时这次提交的来源被锁定，重试只按当时的快照走（见下方复审记录）。CSV 规则见下方提取记录；多候选代码列的批次停在 `awaiting_selection` 并说明下一步。
- [x] 一次可提交多个 CSV 来源，每来源独立成批。显示真实的发布、零结果、代码全未识别和拒绝状态，能看到混合结果中每个来源的实际进度。同一日同一证券只产生一条每日入选，保留每条来源证据。
      — `import.submit` 一次最多 30 个来源（面板按当前列表算剩余名额，分几次选也不会突破上限），每个来源一个短事务、独立批次与状态（`published`/`empty`/`all_unknown`/`rejected`/`awaiting_selection`）；结果页逐来源显示状态与解析/识别/新增/合并/重新归类/跳过数量，中断后「未完成的提交」逐来源列出文件名与该来源的批次状态。每日入选是 `daily_selections` 的（证券, 导入日）唯一行，来源证据逐条写入 `selection_sources`；同日第二份来源只追加证据（`source_only`）。
- [x] 在任何来源发布前，按[规格](../spec.md#写入与恢复契约)固定受理事实。来源内容从受理到续跑可查证。已提交的效果可按原身份读回，未完成的来源可继续。更换命令、操作者、内容或影响解释的参数返回 `request-conflict`。未受理就丢失原件时明确提示重选，续跑时缺少依据的来源保留可查的原因和下一步。
      — 受理先写 `import_requests`（操作者、命令、北京时间导入日、逐来源内容摘要与声明）与 `import_sources`，原件复制到 `imports/<批次身份>.src`；上传暂存在受理成功后删除。回执指纹覆盖操作者、命令和逐来源声明与摘要。新暂存引用核验后记录到 `import_verified_uploads`，清理暂存后仍可按原 `requestId` 重放；没有回执的请求列在 `GET /import/requests`，用记录声明和原件副本续跑。换命令、操作者、内容或声明返回 `409 request-conflict`。首次受理前缺原件返回 `staging-missing`；原件丢失、损坏或不可读时仅对应来源拒绝，其他来源照常发布。回执落库前可重传同一份文件补回原件，落库后可另发请求重新导入失败的来源。
- [x] 用正式入口在空的测试目录提交至少两个结果可区分的实际 CSV 文件。分别在受理后首批落库前、批次之间和业务已提交但响应尚未到达时中断，重启真实 worker 读取同一数据目录。覆盖原始上传暂存已正常清理的场景。核对原批次、证券、来源、北京时间导入日和回执，确认原样续跑或读回、替换内容冲突、没有重复发布。跨日用例可控制时钟，业务状态由正式操作生成。
      — `python/tests/test_import_recovery.py` 在临时空目录用生产 worker 的 JSONL 入口提交两份可区分的 CSV，`support/crash_worker.py` 在三个中断点直接退出进程；随后用同一数据目录重启真实 worker，按原 requestId 读回或续跑。覆盖暂存已清理、跨日导入日不变、批次与来源不重复、回执一致、替换内容 409、同一份内容重新上传仍是 `replayed`、单份归档被改写只让该来源落 `source-corrupt`。跨日用例用 `DAILYSCREEN_NOW` 固定时钟，业务事实由正式提交生成。恢复用例把字节直接写进 `<数据目录>/staging/<id>` 以精确控制中断点；`POST /staging` 这条上传入口由 `host:verify`/`desktop:verify` 用正式 HTTP 入口覆盖。
- [x] 在实际 DSH Web 安装包中走通一次选择文件、移除误选来源、提交并打开历史批次的操作，核对可见的逐股结果和「开始归类」入口。故障恢复用例通过生产所用的 Core 入口运行，复用这套证据给后续格式和总验收。
      — `pnpm run host:verify` 用打包产物安装到隔离 Web Home，`scripts/lib/browser.mjs` 通过 CDP `DOM.setFileInputFiles` 往隐藏的 file input 选两份样本、移除误选、重新选择、提交、停在结果页（自动选中本次第一个来源并显示「平安银行」），再从「最近导入批次」点开一条先经正式入口提交、文件名与证券都只属于它的历史批次（标题切换为该文件名、明细显示「贵州茅台」）并看到「开始归类」，点开后进入候选队列。`scripts/lib/import-check.mjs` 同时经正式 HTTP 入口核对批次、每日入选、重放（含同内容换暂存引用）、换内容冲突与回执。

**验证归属:** 维护 CSV 发布、受理身份、多来源事务及中断恢复的共用测试。记录提取的 Lite 规则、版本、样本和实际结果。

## Comments

### 2026-11-16 实施与验收（agent）

**落地内容**

- Python：`python/src/dailyscreen_plugin/imports/`（`codes`、`decoding`、`tabular`、`csv_parser`、`publishing`、`service`、`store`、`models`、`errors`）、`securities.py`（随包证券名单）、`domain.py`（错误与指纹）、`timekit.py`（北京时间 / 固定时钟）；`storage.py` 升到 schema v4（`import_requests`、`import_sources`、`import_batches`、`batch_stocks`、`candidates`、`daily_selections`、`selection_sources`，v4 给批次补原件摘要与实际读法）；`core.py` 接 `import.submit` 与 `import.batches`/`import.batch`/`import.requests`/`candidate.queue`；`__main__.py` 支持 `DAILYSCREEN_NOW` 与 `securities-missing` 启动错误；`--check` 增加证券名单检查。
- Host：`POST /staging`（原始字节、单来源 20 MiB）、`GET /import/batches`、`GET /import/batch`、`GET /import/requests`、`GET /candidates`；`PluginRuntime.stage()` 写入 `<数据目录>/staging/` 并清理 24 小时前的遗留；分页参数只收十进制整数。
- Client：导入工作区（选择/拖入、逐项移除、提交、本次结果、未完成提交、最近批次翻页、批次结果与逐股明细分页、「开始归类」）、候选队列只读核对页、常驻「运行与诊断」；沿用宿主主题变量与共享 React，窄宽度自动折成单列。批次结果页显示「读取方式（编码/分隔符/代码列）」与原件摘要前 12 位，便于核对来源确实按预期读出。
- 脚本与资源：`scripts/lib/import-check.mjs`（正式 HTTP 入口的导入断言，Web/桌面共用）、`scripts/lib/browser.mjs`（真实浏览器选文件/移除/提交/打开批次/进入队列）、`resources/samples/csv/` 两份固定样本、`resources/securities.json`，`pack.mjs` 核对导入模块与资源随包。

**Lite 提取记录**

- 来源版本：Lite 仓库 `D:\Program Files\Dailyscreen\dailyscreenlite-main`，HEAD `0251153`（2026-11-06）。只读提取规则，运行时不引用 Lite 的运行时或数据库。
- 规则来源：`imports/parsers/tabular.py`（表头别名、`MIN_CODE_RATIO=0.6`、非代码列名不被自动采用、按列内容兜底、`AmbiguousColumns`）、`imports/parsers/csv_parser.py`（`,`/`;`/制表符/`|` 与来源声明脚注）、`imports/parsers/decoding.py`（UTF-8/BOM → GBK，严格失败）、`securities/resolver.py`（6 位数字 + 可选 SH/SZ/BJ 前后缀、保留前导零、显式市场不符不匹配）、`imports/publishing.py`（新建 / 合并 / 重新归类 / 仅追加来源）、`imports/service.py`（逐来源批次、四态 + 待选择、`declared/parsed/unique/recognized/skipped` 计数）、`frontend/src/features/import/ImportWorkspace.tsx`（左提交与批次、右结果、提交后停留、开始归类）。
- 样本：`resources/samples/csv/watchlist-utf8.csv`（UTF-8 逗号、6 行：识别 4、未知跳过 1、批次内重复 1）、`pool-gbk-semicolon.csv`（GBK 分号、3 行：识别 3；同日对 000001 只追加来源）。预期写在同目录 `README.md`。
- 证券名单：Lite `data/securities/initial_snapshot.json`（有效交易日 2026-08-28、5551 条）抽取为 `resources/securities.json`。
- 有意差异：本票只解析 CSV（XLSX、文本、链接与交互式选择列由 02_2 提供）；歧义批次停在 `awaiting_selection`，提示「只保留一列股票代码后重新提交」，选择入口在 02_2；不保存来源附带的额外列；批次内重复行不标发布影响（`outcome=duplicate` 已说明）；候选处理状态由 02_3 写入，本票只创建 `pending` 并用状态夹具覆盖 `reopened` 规则。

**契约与恢复**

- 受理：一次 ≤30 个来源、总字节 ≤40 MiB；先把每份上传读入内存（缺任一 → 整次 `staging-missing`，不写受理记录），再原子复制到 `imports/<批次身份>.src`（批次身份 = `sha256(requestId + "\0" + 来源序号)` 前 32 位），同一事务写 `import_requests` 与 `import_sources`，提交成功后删除上传暂存。启动对账删掉没有受理记录的原件与超过 24 小时的暂存。
- 发布：解析在写事务外；每个来源一个短事务（批次行、逐股明细、候选/每日入选、来源证据），只有最后一个短事务把整次命令的回执一起提交。状态：`published`、`empty`（真实零结果）、`all_unknown`、`rejected`、`awaiting_selection`。
- 身份：通用回执指纹（操作者 + 命令 + 入参）之外，`import_requests.fingerprint` 覆盖每个来源的 kind/name/内容摘要。上传暂存引用只是上传位置，不参与受理身份：把同一份文件重新选一遍（内容相同、引用不同）仍能续跑，内容变了才冲突。换命令、操作者、内容或声明 → `request-conflict`。有回执按原身份读回；没有回执的请求可从 `/import/requests` 找到，用记录的声明续跑并从原件副本读内容，因此上传暂存清理不影响恢复。批次身份只看请求与来源位置，续跑只补没有批次的来源。批次摘要带原件摘要与实际读法，用于核对"续跑读的是同一份内容"。

**验证证据**

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 43 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 81 tests, OK（新增 CSV 解析 16、证券名单 3、导入服务 22、真实 worker 恢复 6、schema v3→v4 迁移 1） |
| `pnpm run pack:plugin` | 33 个文件（含 `imports/*`、`resources/securities.json`、两份样本） |
| `pnpm run host:verify` | exit 0：两轮都完成 HTTP 导入与真实浏览器路径；无未捕获异常；停用/重新启用与收尾照旧 |
| `pnpm run desktop:verify` | exit 0：桌面宿主内同一套导入断言与浏览器路径通过；退出无残留，`dsh://` 未改写 |

`host:verify` 两轮的实际导入结果（同一隔离数据目录，第二轮的历史使前一份来源变成 `source_only`）：

- `watchlist-utf8.csv`：`declared 6 / parsed 6 / unique 5 / recognized 4 / skipped 1`；`pool-gbk-semicolon.csv`：`declared 3 / parsed 3 / unique 3 / recognized 3 / skipped 0`。
- 两个来源的 `importDate` 都是 `2026-11-16`（北京时间当天）；`000001` 的明细带名称「平安银行」、前导零与发布影响；重复行 `duplicate`、未知行 `skipped` 且原因为「未在权威证券库中识别」；第二份来源对 `000001` 是 `source_only`。
- 两份样本文本的 `readAs` 分别是 UTF-8/逗号/代码列「代码」与 GBK/分号/代码列「证券代码」，`sourceDigest` 为 64 位十六进制，说明来源确实按预期读出且内容可核对。未发布但已读出的批次同样保留读法：真实零结果与待选择代码列都能看到编码/分隔符，只有完全读不出（解码失败、格式不支持）才是空。
- 同 requestId 重放 `replayed` 且结果与首次一致；换来源 409 `request-conflict`；批次总数只增 2；`/import/requests` 为 0；候选队列里 `000001` 只有一条每日入选、来源数 ≥2。

真实 worker 恢复（`python/tests/test_import_recovery.py`）：受理后首批落库前、批次之间、已提交但响应未到达三个中断点各跑一遍；每次重启后按原 `requestId` 得到 `committed`（或 `replayed`）与首次一致的回执，`importDate` 不变（含 23:50 受理、次日续跑的用例），批次与候选没有重复；替换来源内容得到 `request-conflict`，原样重放仍读回首次结果。`python/tests/test_import_service.py` 另覆盖换操作者/来源数、未完成请求列表、原件缺失的 `source-missing` 结果、逐股明细分页与上限（来源数、单来源与总字节）。

**未覆盖与边界**

- 交互式选列、其它来源格式与批次内确认属 02_2；候选筛选、逐股归类、观察与笔记属 02_3/02_4。工作台的「候选归类」页本票只做只读队列核对，并写明逐股处理会在后续版本提供。
- `reopened` 规则由测试夹具把候选状态改为 `processed` 后驱动；真实的人工处理动作在 02_3，届时补交互级证据。
- 跨日用例用 `DAILYSCREEN_NOW` 固定时钟（生产不设该变量）；没有等待真实挂钟跨过午夜。
- 桌面端本轮核对的是官方安装包的桌面宿主入口与独立浏览器（`desktop:verify`）；Electron 窗口级验收按工单 02/08 的约定在当前实例上进行，本轮未替换日用实例中的旧插件（`0.4.4`）。

### 2026-11-16 复审修复（agent）

复审以 `04a9582` 为基线审了两笔提交：Standards 6 项、Spec 5 项，其中 4 项 P1。逐项处理如下。

**Standards**

- [P1] 打开已发布批次的明细会终止 worker（默认明细页约 1.2 MB，超过宿主 1 MiB 帧上限）：来自 CSV 的回显文本统一截断到 40 字符（`tabular.clip_for_display`，覆盖原始代码、代码、代码列表头），逐股身份仍按全文判定，完整内容以 `imports/` 里的原件为准。回归用例用 1.2 MB、101 行的 CSV 断言一页明细 < 64 KiB；修复前同一份是 2.4 MB。
- [P1] 「用原 requestId 重试」可能发出编辑过的来源：结果未知时把 requestId 与当时的来源快照一起锁住（选文件、拖入、移除都禁用），重试先 `GET /receipt` 读回已提交结果，查不到才按快照续跑；要换来源必须显式点「改用新来源重新提交」并使用新 requestId。
- [P2] 分次选文件可以突破 30 份上限：已选来源改用 ref 记账，剩余名额按当前列表计算。
- [P3] HTTP 请求体读取重复：`readJsonBody` 复用 `readRawBody`。
- [P3] `ImportService.__init__` 里从未读取的 `clock` 移除；`CommandRequest.fingerprint` 随之无人使用，一并去掉。
- [P3] `candidate_queue` 仍在导入服务里：02_3 引入 Decision 模块时与候选动作一起迁出，本票不动，避免先造一个马上要改的模块。

**Spec**

- [P1] 同内容重新上传后按原 ID 重放会冲突：`import.submit` 的回执指纹改为受理身份（操作者 + 命令 + 逐来源类型/名称/内容摘要），Core 命中回执时交给导入服务按受理摘要核对（`CommandSpec.identity`），上传暂存引用不再参与身份。HTTP 核对补了这条：同名同内容换一个暂存引用仍 `replayed` 且结果一致，换内容仍 409。
- [P1] 一份归档损坏阻断整次续跑：续跑按受理摘要逐份复原来源，丢失 → `source-missing`、被改写 → `source-corrupt`，只让这一份落 `rejected`，其余来源照常发布；重新选择同一份文件（摘要一致）会补回原件并继续该来源，不再"拒绝后还把这份可用上传清掉"。
- [P2] 中断后看不到逐来源进度：「未完成的提交」逐来源列出文件名与该来源的批次状态（未结束/已发布/…），并显示服务端给出的下一步。
- [P2] Web 脚本没真正打开历史批次：先经正式入口提交一份文件名唯一（`history-<时间戳>.csv`）、证券只属于它的历史批次，再由界面点开它、核对明细标题切换与「贵州茅台」，不再靠自动选中的本次批次满足断言；顺带补上最近批次翻页（下一页 → 上一页）的点击证据。
- [P3] 提交顺带扩张了工单 05 的验收范围：撤回 `05-agent-collaboration-and-controls.md` 里的验收段与 `docs/architecture.md` 中对应的 rc.2 接口核对要求，是否纳入由 05 自己决定。

**验证证据（修复后重跑）**

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 43 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 88 tests, OK（新增 7：回执重放 2、明细截断 1、原件缺失/被改写 2、真实 worker 单份归档损坏 1、同内容重传重放 1） |
| `pnpm run pack:plugin` | 33 个文件 |
| `pnpm run host:verify` | exit 0（`.local/verify-host-020k.log`），两轮都含新增断言 |
| `pnpm run desktop:verify` | exit 0（`.local/verify-desktop-020g.log`），同一套断言 |

新增断言的实际输出（Web 与桌面各一份，内容相同）：

- `同名同内容换一个暂存引用仍是重放（HTTP 200 / replayed）`、`同内容重新上传读回的回执与首次提交一致`。
- `同一 requestId 换来源内容被拒（HTTP 409 / request-conflict）`——同名但另一份内容，不再靠"换暂存引用"触发冲突。
- `提交后自动选中本次提交的第一个来源（期望 pool-gbk-semicolon.csv，实际 pool-gbk-semicolon.csv）`：脚本先移除又重选，第一个来源是 pool。
- `选中批次切到了历史批次（期望 history-1794802964448.csv，实际 history-1794802964448.csv）`、`历史批次的逐股明细显示它自己的证券（贵州茅台）`、`历史批次结果里有「开始归类」入口`。
- `最近批次显示第一页（{start:1,end:20,total:109}）`、`翻页后显示第二页（{start:21,end:40,total:109}）`、`翻回第一页`；桌面端在只有 32 个批次时得到 `{start:21,end:32,total:32}`。翻页断言暴露并修掉了一个显示缺陷：翻页请求还没回来时，区间按新 offset 计算，会短暂显示「第 21–40 个 / 共 32 个」。现在区间按已载入的那一页显示。

**仍未覆盖**

- 交互式选列、XLSX/文本/链接与批次内确认（02_2）；候选筛选、逐股动作、观察与笔记（02_3/02_4）；`reopened` 仍由状态夹具驱动。
- `candidate_queue` 的模块归属留到 02_3 一并处理。
- 「未完成的提交」区块只有服务级用例（`GET /import/requests` 投影），没有浏览器点击证据：造出「已受理但没有回执」的状态必须真的中断 worker，而正式插件不提供崩溃按钮。
- 跨日仍用固定时钟；恢复用例仍直接写入 `staging/`（`POST /staging` 由两端 `verify` 覆盖，组合起来的"HTTP 上传 + 中途崩溃"没有单一用例）。
- Electron 窗口级验收未在本轮进行，日用实例里的旧插件（`0.4.4`）未替换。

### 2026-11-16 第三轮复审修复（agent）

四项 P1 与三项 P2 逐条处理。

**P1 · 响应超限仍会终止 worker**

- 读取侧也截断：批次明细里的原始代码/代码、错误文本、`readAs` 各值在**读回时**按同样规则截断（`store._batch_row` 与 `batch_detail`），所以修复前写入的旧批次也不会再超过一帧。回归用例把一条批次的 `raw_code` 改成 20 000 字符、`error_message` 改成约 6 万字符后再读。
- 歧义提示：`listed_columns` 最多列举 5 列并给出总列数（`… 等 300 列`），300 列宽表用例断言提交结果与回执都在一帧内。
- 兜底：worker 写帧前再核一次大小，超限时回 `response-too-large` 错误帧并继续服务（`python/tests/test_worker.py`），不再让宿主按协议违例重启 worker。

**P1 · 缺件批次给出无法执行的续跑指引**

- 确认边界：请求一旦写过回执，按原 requestId 只会读回结论，缺件来源不会再被重新结掉。因此把下一步改成真正可执行的：**用新的请求**重新选择同一份文件导入这一份；请求还没结束时重传仍会补回原件继续（原有用例保留）。
- 结果页不再对这类批次显示「原件已保存」，改为「原件不可用（code）：见上方原因与下一步」。
- 用例：缺件拒绝后同 requestId 重传得到 `replayed`、用新的请求得到 `published`，候选最终两只都在。

**P1 · 暂存丢失后，未经核验的替换文件被当作同内容重放**

- 规则：沿用首次受理时的暂存引用 → 允许它已被正常清理；换成**新的**引用 → 必须能读到文件并核对摘要，否则 `request-conflict`。两条路线都有用例。

**P1 · 一份归档不可读会阻断同请求的其他来源**

- `_read_archive` 返回 `(内容, 原因)`：`FileNotFoundError` → `source-missing`，其他 `OSError` → 新增 `source-unreadable`（Windows 独占打开就是这一类）。每份来源独立失败，其他来源照常发布。
- 服务级与真实 worker 用例都用同名**目录**占住原件（`read_bytes` 抛 `PermissionError`，与被独占同类）。

**P2 · 重叠上传可突破 30 份上限**

- 已占额度 = 已选来源 + 正在上传的占位（`inFlight`）；每落一项立刻还一个，失败或中断在 `finally` 里把未落地的占位还回去。

**P2 · 重试时会话过期会清掉原提交 ID**

- `ApiFailure.explicit` 换成 `rejected`（只认 400/409/413/415）。401/403、5xx、断链都保留 requestId 与来源快照；401/403 额外说明可能需要重新登录。

**P2 · 共用恢复测试缺少「部分提交后替换未落库来源」**

- `python/tests/test_import_recovery.py` 新增：批次之间中断 → 只换未落库那份 → `request-conflict`、第一批保留、批次仍为 1；按原内容续跑 → 两份都发布。

**关于真实数据**

- Lite 的 `runtime/archives/` 保留了问财链接和 XLSX，可用于 02_2。02_1 也有两份 Lite 留存的真实 CSV，可从 `.scratch/` 的问财原型和研究工作台证据目录复用。来源与回放结果见文末。随包的固定样本用于复现编码、分隔符、重复行和未识别证券。

**验证证据（最终构建）**

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 43 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 96 tests, OK（本轮新增 8：读取侧截断 1、宽表提示 1、暂存引用核对 1、缺件下一步 1、不可读原件 1、真实 worker 不可读 1、部分提交替换 1、超限帧 1） |
| `pnpm run pack:plugin` | 33 个文件 |
| `pnpm run host:verify` | exit 0（`.local/verify-host-020n.log`） |
| `pnpm run desktop:verify` | exit 0（`.local/verify-desktop-020j.log`） |

**本轮未覆盖**

- Electron 窗口级验收；「未完成的提交」区块与中断后界面的点击级证据（造状态必须真的中断 worker，正式插件不提供崩溃按钮）。
- 交互式选列、XLSX/文本/链接与批次内确认（02_2）；候选筛选、逐股动作、观察与笔记（02_3/02_4）。
- 跨日仍用固定时钟；恢复用例仍直接写入 `staging/`。

### 2026-11-16 窗口级验收（agent，用户授权）

用户授权在日用 Electron 实例（`desktop` Profile，当前宿主 `0.2.2-rc.3`、进程 6028）上做窗口级验收，按 `docs/development.md` 的常驻安装循环执行。

**安装与数据接续**

- `plugin_manager install_bundle` 装 `.local/pkgs/dailyscreen-plugin-0.2.0.tgz`：`application: "applied"`、`warnings: []`，`dailyscreen-plugin` 0.4.4 → 0.2.0，组合里出现 `include:dailyscreen`。
- 日用数据目录里只有旧工单 02 实现的库（`schema_meta.version = 8`，888 832 字节，13 张表）。新包 schema 为 4，两套实现的表结构不同，不做就地迁移；把旧库按原字节保留为同目录的 `dailyscreen.schema8-2026-11-16.sqlite3`（sha256 `8FAC125E…5DC7EDF3`，与改名前一致），venv 与 `worker.guard` 原地保留，新包在标准路径 `C:\Users\user\.dsh\dailyscreen\` 重建 v4 库。没有删除任何业务数据。

**窗口与本机证据**

| 项 | 观察 |
| --- | --- |
| 侧栏与面板 | 安装后已打开的窗口侧栏出现 `DailyScreen`（`sidebar.panellist` occupant，order 40，active）；点开后是工作台。`F5` 之后重新加载的是已安装产物，面板与既有批次照常显示 |
| 运行准备 | 「运行准备就绪 · 插件 0.2.0」；四项检查通过：python-interpreter 3.14.6（venv）、data-dir、sqlite 3.50.4、worker-module |
| 谁的 worker | 面板「Worker ready · pid 34768 · 宿主进程 pid 6028」，与 `worker.lock` 的 `{pid: 34768, hostPid: 6028}` 一致 |
| 真实调用 | 点「执行一次测试调用」→「上次调用 16:54:55 · requestId f1f71c6f… · 回执 committed · 回显「来自工作台的一次真实调用」」；库里 `receipts` 是同一 requestId 的 committed 行（actor `web-panel`，`workerPid` 34768） |
| 导入 | 原生「打开」对话框选两份固定样本 → 待提交 2 个来源（202 B / 100 B）→ 提交 → 回执已提交、导入日 2026-11-16、2 个来源都已发布 |
| 批次 1 | `watchlist-utf8.csv`：解析 6 · 识别 4 · 新增 4 · 跳过 1；UTF-8 / `,` / 代码列「代码」/ 有表头；原件摘要 `eb39757…` |
| 批次 2 | `pool-gbk-semicolon.csv`：解析 3 · 识别 3 · 新增 2；GBK / `;` / 「证券代码」/ 有表头；000001 结果「仅追加来源」 |
| 库内核对 | `import_requests` 1、`import_sources` 2（摘要/结构与面板一致）、`import_batches` 2 条 published、`batch_stocks` 9 条（含 999999「未在权威证券库中识别」与第 7 行「批次内重复」）、`daily_selections` 6 条（同一证券同一天一条）、`selection_sources` 7 条（000001 两条证据）、`imports/` 两份原件、`staging/` 已清理 |
| 候选队列 | 「候选归类」待处理 6 只：000001 来源 2、队列 1；601318 / 688981 队列 2 |
| 停用 | `set_plugin false`：侧栏条目立即消失、路由 401 → 404、worker 退出并删除 `worker.lock`（`worker.guard` 保留）、库与原件不动 |
| 重新启用 | `set_plugin true`：侧栏条目立即回来（无需刷新）、路由恢复 401、重开面板批次与明细都在、worker 新 pid 35836 且 `hostPid` 仍是 6028 |

**怎么点的**

- 侧栏、提交、开始归类等用窗口消息点击（不发真实光标输入、不改前台窗口）。
- 隐藏的 `<input type=file>` 只认真实用户激活：窗口消息点击不算，必须用一次真实光标点击才弹出原生对话框；对话框的文件名框用 `WM_SETTEXT` 填入两份引号路径再发 `IDOK`。
- 截图按物理像素（Per-Monitor V2）取，避免 DPI 换算偏差；证据图在 `.local/window-acceptance/`（不入包）。

**本轮未覆盖（窗口级）**

- 「未完成的提交」与中断后界面：造这个状态必须真的中断 worker 或宿主，正式插件不提供崩溃入口，也不在日用实例上做故障注入。
- Electron `userData`/单实例锁隔离、干净机器安装、Electron 主进程更新与退出（用户已豁免）。
- 同一数据目录被两个宿主同时打开（`data-dir-busy`）：日用实例只有一个宿主。
- 观察到的小问题（不阻塞）：面板打开时「运行与诊断」只取一次快照，业务读取已经把 worker 拉起来之后仍显示 `Worker stopped`，要按「刷新状态」才更新。

### 2026-11-16 回执与上传复审修复（agent）

- 使用 `b7d5f05` 在临时目录通过 worker 生成 1,408,214 字节的旧版宽表提交响应。新版将 v4 库升级到 v5，查回执和原请求重放都能读回 10 个批次的结果。两个出口采用同一回显规则。旧回执显示当前的归档失败指引，原回执行保留首次保存的内容。
- 用 Lite 的 `.scratch/wencai-import-prototype/evidence/20260910-173647-api-base/api_codes.csv` 和 `.scratch/lite-research-workbench/evidence/20260913-161057-row-strict/codes.csv` 原字节回放。两份分别有 84 和 23 行，识别 41 和 22 只，共 48 条每日入选和 63 条来源证据。首批前、批次间和回执落库后三个中断场景均保留原导入日，替换内容返回 `request-conflict`。另在第一批发布后中断，用新暂存补回第二份归档，回执落库后再次中断。正常清理暂存后，首次引用和已核验的新引用均读回同一回执，未核验的引用返回 `request-conflict`。
- v4 中已清理的新暂存引用没有历史核验记录。升级后按原 requestId 查询回执，或用首次受理的声明重放。
- 面板将上传串行化。一组文件上传完成后可以继续选择或拖放，所有上传完成后才能提交或续跑。继续旧请求时保留另一组待提交文件及其重试身份。
- `pnpm run typecheck`、43 项 TypeScript 测试、98 项 Python 测试和打包检查均通过。`host:verify` 与 `desktop:verify` 均实测上传暂停期间选择和提交不可用，连续选择未启动重叠上传，随后正常导入。日志在 `.local/verify-host-020-upload-gate.log` 和 `.local/verify-desktop-020-upload-gate.log`。
- 日用 Electron 的窗口记录覆盖常规主流程。本次修复在独立 Web 和桌面宿主验证。通过 `dataDir` 切换独立窗口数据目录和中断后的窗口交互仍待覆盖。
