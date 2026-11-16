# 02_1: CSV 导入、批次结果与中断续跑

**What to build:** 在实际插件工作台上传一份 CSV，从批次列表进入结果详情，看到已发布的候选。用同一条链证明多来源请求中断后可以恢复。

**Parent:** [02 导入、候选归类、观察与笔记](02-import-classify-observe-notes.md)

**Blocked by:** [01 隔离安装与插件运行闭环](01-isolated-plugin-runtime.md)

**Status:** done

- [x] 参考 Lite 的 `ImportWorkspace`，将来源编辑、最近批次和选中批次的结果组织在同一工作区。选择或拖入 CSV 后可逐项移除，明确提交后停在结果页。可选中历史批次，核对日期、新增、合并、重新归类、跳过及逐股明细，并从结果点「开始归类」。支持 Lite 已确认的常用 CSV 分隔符和编码，保留代码前导零。交互式消歧由 02_2 补齐。
      — 导入工作区左栏是提交区（选择/拖入、逐项移除、提交、清空）与最近批次、未完成提交；右栏是选中批次的导入日、状态、数量与逐股明细（分页 100 行）。提交成功后停在结果页并选中本次第一个来源，点「开始归类」打开候选队列。CSV 规则见下方提取记录；多候选代码列的批次停在 `awaiting_selection` 并说明下一步。
- [x] 一次可提交多个 CSV 来源，每来源独立成批。显示真实的发布、零结果、代码全未识别和拒绝状态，能看到混合结果中每个来源的实际进度。同一日同一证券只产生一条每日入选，保留每条来源证据。
      — `import.submit` 一次最多 30 个来源，每个来源一个短事务、独立批次与状态（`published`/`empty`/`all_unknown`/`rejected`/`awaiting_selection`）；结果页逐来源显示状态与解析/识别/新增/合并/重新归类/跳过数量。每日入选是 `daily_selections` 的（证券, 导入日）唯一行，来源证据逐条写入 `selection_sources`；同日第二份来源只追加证据（`source_only`）。
- [x] 在任何来源发布前，按[规格](../spec.md#写入与恢复契约)固定受理事实。来源内容从受理到续跑可查证。已提交的效果可按原身份读回，未完成的来源可继续。更换命令、操作者、内容或影响解释的参数返回 `request-conflict`。未受理就丢失原件时明确提示重选，续跑时缺少依据的来源保留可查的原因和下一步。
      — 受理先写 `import_requests`（操作者、命令、北京时间导入日、逐来源内容摘要与声明）与 `import_sources`，原件复制到 `imports/<批次身份>.src`；上传暂存在受理成功后删除。有回执按原 `requestId` 读回；没有回执的请求列在 `GET /import/requests`，用记录声明原样续跑并从原件副本读内容。换命令（包括别的命令借用未完成导入的身份）、操作者、内容或声明 → HTTP 409 `request-conflict`；缺原件（未受理）→ `staging-missing` 并提示重新选择；受理后原件丢失 → 该来源落 `rejected`/`source-missing`，其余来源照常发布。
- [x] 用正式入口在空的测试目录提交至少两个结果可区分的实际 CSV 文件。分别在受理后首批落库前、批次之间和业务已提交但响应尚未到达时中断，重启真实 worker 读取同一数据目录。覆盖原始上传暂存已正常清理的场景。核对原批次、证券、来源、北京时间导入日和回执，确认原样续跑或读回、替换内容冲突、没有重复发布。跨日用例可控制时钟，业务状态由正式操作生成。
      — `python/tests/test_import_recovery.py` 在临时空目录用生产 worker 的 JSONL 入口提交两份可区分的 CSV，`support/crash_worker.py` 在三个中断点直接退出进程；随后用同一数据目录重启真实 worker，按原 requestId 读回或续跑。覆盖暂存已清理、跨日导入日不变、批次与来源不重复、回执一致、替换内容 409。跨日用例用 `DAILYSCREEN_NOW` 固定时钟，业务事实由正式提交生成。恢复用例把字节直接写进 `<数据目录>/staging/<id>` 以精确控制中断点；`POST /staging` 这条上传入口由 `host:verify`/`desktop:verify` 用正式 HTTP 入口覆盖。
- [x] 在实际 DSH Web 安装包中走通一次选择文件、移除误选来源、提交并打开历史批次的操作，核对可见的逐股结果和「开始归类」入口。故障恢复用例通过生产所用的 Core 入口运行，复用这套证据给后续格式和总验收。
      — `pnpm run host:verify` 用打包产物安装到隔离 Web Home，`scripts/lib/browser.mjs` 通过 CDP `DOM.setFileInputFiles` 往隐藏的 file input 选两份样本、移除误选、重新选择、提交、停在结果页、打开批次并在逐股明细里看到权威名称与「开始归类」，点开后进入候选队列。`scripts/lib/import-check.mjs` 同时经正式 HTTP 入口核对批次、每日入选、重放、冲突与回执。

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
