# 02_2: 文本、XLSX、链接与导入确认

**What to build:** 在导入工作区完成其他来源与批次内确认，用户能继续先前未完成的批次，也能编辑交接代码后明确发布。

**Parent:** [02 导入、候选归类、观察与笔记](02-import-classify-observe-notes.md)

**Blocked by:** [02_1 CSV 导入、批次结果与中断续跑](02_1-csv-import-and-resume.md)

**Status:** done

- [x] 在同一导入工作区把纯代码文本、粘贴表格、XLSX 和保留的链接来源加入待提交列表。可混合提交并逐批查看结果。当前方式决定编辑区显示哪些输入。用实际文件核对编码、工作表、代码列、前导零与证券身份，对缺少公式缓存等无法解析的输入给出批次结果与下一步。
      — 提交区有三个方式（文件 / 粘贴文本 / 链接），文件接受 CSV/TSV、TXT 与 XLSX；待提交列表按来源类型标记，可以逐项移除并混合提交（一次 ≤30 个来源）。文本：纯代码模式与粘贴表格分开，纯代码不扫描正文数字；XLSX：标准库读取，多工作表/多代码列停在待选择，数值单元格按 `000000` 显示格式补回前导零，公式无缓存明确拒绝并说明"改为数值后重新上传"；链接：只保留 URL，停在待确认等补录（自动读取由工单 04 交付）。真实问财工作簿（100 行）逐行核对工作表「选股结果」、代码列「股票代码」与证券名称。
- [x] 在原批次内查看最小预览，选择工作表、代码列或补录链接代码。取消后批次仍待确认，用户可从历史记录返回继续。确认沿用原来源与导入日，并记录实际选择。区分待确认、真实零结果、全未识别与被拒绝。可重试的失败来源从保留原件继续；原件缺失时说明应如何重新提交。
      — `import.resolve` 在同一个批次身份上继续：选项累积在 `resolved.options`（先选工作表、再选代码列），每次动作（工作表与代码列下标、补录行数与内容摘要）记在 `resolved.steps`；仍歧义时保持待选择。结果页给选项（工作表名/列名 + 说明）与最小预览（前 5 行、最多 12 列），"不做选择"就是取消、批次保持待确认，可从最近批次回来继续。状态区分 `awaiting_selection`（选工作表/代码列）、`awaiting_confirmation`（链接补录）、`empty`（真实零结果）、`all_unknown` 与 `rejected`。`import.retry` 只对被拒批次生效、重新读受理时保留的原件并在原批次发布；原件丢失/被改写时下一步明确说明"用新的请求重新选择同一份文件"，原件暂时读不出来可以先释放占用再重试（批次摘要的 `retryable` 控制界面入口）。
- [x] 接收[选股结果交接](../../../GLOSSARY.md#language)为可编辑代码草稿。已有编辑时由用户决定如何处理新交接。保存和重开草稿后仍可继续编辑，只有明确提交才发布候选。问财读取及 TXT 下载由[工单 04](04-wencai-code-handoff.md)交付。
      — 草稿持久化在数据目录（`import_drafts`），带修订号；`import.draft.write` 用 `expectedRevision` 保存，别处改过返回 409 `state-conflict` 让用户重新载入。`import.draft.handoff` 只登记待处理交接（代码去空白、按首次出现去重），**不改草稿、不发布候选**；界面给出「追加到草稿 / 替换草稿 / 保留当前编辑」三个选择，`import.draft.apply` 记录用户实际选的方式，追加只补草稿里还没有的代码。只有把草稿作为文本来源走 `import.submit` 才会识别并发布候选；交接命令已是正式入口，工单 04 可直接复用。
- [x] 用正式入口生成一个混合来源请求，包含已发布、待确认和被拒来源。重开测试目录后完成确认或重试，核对原导入日、批次状态、逐来源证据与回执。同时验证重开草稿与明确提交之间的差异。
      — `scripts/lib/import-check.mjs` 的 `verifyFormatsAndDrafts` 经正式 HTTP 入口一次提交五个来源（纯代码文本、真实 XLSX、多工作表+多代码列 XLSX、链接、公式无缓存 XLSX），五个批次分别是已发布/已发布/待选择/待确认/被拒绝、共用北京时间导入日；随后在原批次里选工作表（仍待选择，`resolved.options.sheet=候选`）→ 选代码列（发布、批次身份与导入日不变、逐股位置「候选!第2行/第3行」、股票 000001 平安银行 与 600519 贵州茅台）→ 补录链接代码（4 行按 3 只发布、批次内重复 1 行、`readAs.supplemented=true`）→ 表格来源带 `codes` 被拒（补录只用于链接）→ 按原批次身份重新运行被拒批次（批次身份不变、`resolved.steps` 记录动作）→ 已发布批次重试得到 409 `state-conflict`；回执按原 requestId 读回、重放一致、批次只增 5 个、没有未完成请求。草稿：保存（修订 +1）、旧修订 409、交接登记（3 个代码）、用户选择追加（修订 +1、无重复行）、保存与处理交接不增加候选、明确提交草稿后 000001 的来源证据增加。真实浏览器再点完同一路径（先切「粘贴文本」「链接」分别加入/移除来源，按批次 id 打开、看表格形式的最小预览、点「稍后处理」确认仍是待选择再「继续选择」、点「工作表「候选」」「代码列「股票代码」」、补录框填代码并发布、看到确定性失败不给重试入口、草稿保存/刷新/追加/提交）。重开同一数据目录后的确认与重试用真实 worker 在 `python/tests/test_import_recovery.py` 覆盖（含原件恢复可读后重试成功、草稿与交接在重启后仍可读）。

**验证归属:** 维护新增格式、批次内确认与草稿的场景，复用 02_1 的请求与恢复规则测试。

- [x] 使用一份有歧义的实际 XLSX，按界面完成选择并核对产生的股票。目前有真实单表单代码列原件及可精确复现歧义的生成样本。
      — 2026-11-18 用深交所官网 A 股列表导出补齐：同一张表同时有 `A股代码`（2905 个）与 `B股代码`（33 个），在 Web 工作台停在待选择，选 `A股代码` 后按原批次发布并核对 000001 平安银行等股票。样本、SHA 与计数见下方验收记录。

## Comments

### 2026-11-17 复审修复

- 批次确认和重试共用归档摘要校验。替换原件会被拒并提示重新提交；可读性恢复后的链接回到原批次待补录。仅有未缓存公式的工作簿按解析失败处理，超过 20 000 行的选定工作表提示拆分。
- 导入原回执读回后解除锁定。草稿提交恢复时保留其他待提交来源，刷新保留未保存编辑及其原修订号，草稿写入或交接应用丢失响应时可核对原回执。交接 ID 由完整请求 ID 计算。
- 隔离安装校验 Profile 和安装目标的实际路径，仅在 Windows `0xC000001D` 时直接解包，并核对安装文件与候选包字节。兼容性拒绝或同版本旧文件均会导致验收失败。
- TypeScript 类型检查、43 项 Node 测试、153 项 Python 测试与 43 文件打包通过。`host:verify` 与 `desktop:verify` 均退出 0，日志为 `.local/verify-host-022-recovery-review.log` 与 `.local/verify-desktop-022-recovery-review.log`。两端通过 HTTP 混合提交并重启 worker 后继续确认。浏览器从文件选择器上传三份 XLSX，与文本、链接组成同一请求，核对提交和草稿保存丢失响应后的恢复。
- **待验收**。真实歧义样本仍缺。Lite 的真实工作簿为单表单代码列，参考缓存里的两份真实板块工作簿均超过支持的行数上限。Electron 窗口里的确认、补录与草稿由 02/08 汇总。原件从不可读恢复后点击「从原件重试」的界面证据仍缺，真实 worker 已验证数据恢复。
  — 2026-11-18：真实歧义样本已用深交所官方 A 股列表补齐并通过界面验收（见下）；Electron 窗口的链接补录/草稿回放仍未完成，归父票 02 记录。
- **官方安装复验**。缩小到空项目后，原生 pnpm 12.3.4 在 `nodeLinker: hoisted` 下仍报 `0xC000001D`。验收脚本改用同版本官方桌面 CLI 和随附 pnpm 11.28.5，撤掉直接解包安装的兜底。两端重新验证均为退出码 0，日志为 `.local/verify-host-022-official-install.log` 和 `.local/verify-desktop-022-official-install.log`。日用 Electron 尚未安装本轮候选包。

### 2026-11-16 实施与验收（agent）

**落地内容**

- Python：新增 `imports/text_parser.py`（纯代码/粘贴表格）、`imports/xlsx.py`（标准库 XLSX 读取与解析）、`imports/drafts.py`（草稿与交接）；`imports/tabular.py` 增加代码列选项与最小预览、可指定列号；`imports/errors.py` 增加 `AmbiguousSheets` 与待选择负载；`imports/service.py` 支持 `text`/`xlsx`/`link` 类型、`resolve`/`retry`、`selection_json`/`resolved_json`、`retryable` 与补录；`storage.py` 升到 schema v6（批次选择/确认列 + `import_drafts` + `import_handoffs`）；`core.py` 接 `import.resolve`/`import.retry`/`import.draft.write`/`import.draft.handoff`/`import.draft.apply` 与 `import.draft` 读取。
- Host：`POST /staging` 增加 `kind`（`csv`/`text`/`xlsx`/`link`，缺省 `csv`）；新增 `GET /import/draft`；`state-conflict` 映射为 409。
- Client：提交区三个方式（文件/粘贴文本/链接）、按类型的待提交列表；批次结果页的待选择块（选项 + 最小预览）、链接补录框、从原件重试入口、确认结果未知时按原 requestId 重试；新增 `import-draft.tsx`（草稿编辑、修订冲突、交接三选一、明确提交）；最近批次按批次 id 提供可点开的行，避免同名文件点错历史批次。
- 脚本与资源：`resources/samples/text/`（纯代码、粘贴表格）、`resources/samples/xlsx/`（真实问财工作簿 100 行 + 多工作表/多代码列/公式无缓存边界样本）、`scripts/samples/make-xlsx-samples.py`（生成边界样本）、`scripts/lib/import-check.mjs` 的 `verifyFormatsAndDrafts`、`scripts/lib/browser.mjs` 的确认/草稿点击路径、`scripts/lib/dsh-cli.mjs` 的安装兜底（见下"环境问题"）。

**Lite 提取记录**

- 来源版本：Lite 仓库 `D:\Program Files\Dailyscreen\dailyscreenlite-main`，HEAD `0251153`（2026-11-06）。
- 规则来源：`imports/parsers/text_parser.py`（纯代码/表格两种入口、空白分隔、非代码行明确失败）、`imports/parsers/xlsx_parser.py`（按显示格式还原前导零、公式无缓存阻断代码列、多工作表需要选择、`AmbiguousSheets` 选项）、`imports/parsers/tabular.py`（`select_code_column(chosen=...)`、列预览、列选项说明）、`imports/service.py`（`resolve_selection` 与 `confirm_link` 在原批次继续、沿用原来源与导入日）、`imports/commands.py`（批次动作的稳定身份、`_allowed`/`_applied` 状态门、动作结果含参数）、`domain/models.py`（`AWAITING_SELECTION`/`AWAITING_CONFIRMATION`）。真实样本来自 Lite `data/runtime/archives/`（`c6a51327…-创120日新高_上市满1年.xlsx` 与 `*-问财链接` 的 URL）。
- 有意差异：XLSX 读取只用标准库（不引入 openpyxl，隔离环境无需联网装包）；问财链接的自动读取与 TXT 下载属工单 04，本票链接批次停在待确认等补录；粘贴文本在判断模式与分隔符前先删「数据来源：…」尾行（问财复制内容的常见尾注）；草稿是本插件新增的持久化对象（Lite 只有页面内的预填）。

**契约与边界**

- `import.resolve` `{batchId, sheet?, columnIndex?, codes?}`：不属于待选择/待确认 → 409 `state-conflict`；链接批次没有补录代码 → 400 `invalid-input`；原件丢失/被改写 → 409 并给出"用新的请求重新选择同一份文件"。确认沿用原批次身份、原来源与原导入日；选项累积、动作记录在批次上；仍歧义时保持待选择。回执与批次事实同一事务提交，同一 requestId 重放返回 `replayed`，换选择返回 `request-conflict`。
- `import.retry` `{batchId}`：只对被拒批次生效；重新读原件并在原批次发布。`retryable` 只在 `source-unreadable`（原件被占用）时为真——解析/解码失败是确定性的，重试只会得到同一结论，界面不提供这个入口；原件丢失/被改写时给"用新的请求重新选择同一份文件"的下一步。
- 草稿：正文上限 50 000 字符、一次交接/补录 ≤5 000 行、每行 ≤32 字符；`import.draft.write`/`apply` 都要求 `expectedRevision`，旧修订返回 409；`apply` 的 `keep` 不改草稿只标记交接已处理；新的交接到达时把还没处理的那次记为 `superseded`（只保留一次待处理）；命令回执只带摘要（修订号/行数/时间），正文从 `GET /import/draft` 读，避免整份草稿进回执。
- 补录代码只用于链接来源：表格来源带 `codes` 返回 400，否则批次内容会与保留的原件对不上。
- 回执是"当时"的事实：`import.submit` 的回执保留提交时的状态（例如待选择），确认动作有自己的回执；批次当前状态以读取接口为准。
- 输出上限沿用 02_1：一帧 ≤1 MiB；待选择选项 ≤20 个、预览 5 行 × 12 列、单元格 40 字符。

**环境问题（与业务无关但影响本机安装）**

- 隔离 profile 里的 `dsh plugin add/remove`（pnpm 12.3.4）在本机直接崩溃：退出码 `0xC000001D`（非法指令），`pnpm install` 同样；同一个 tarball 装进空目录成功。表现是"装完还是旧代码"或"卸载后依赖仍在"。`scripts/lib/dsh-cli.mjs` 因此按内容摘要复制 tarball 再安装，并在插件管理器失败时把同一个 tarball 解到 profile 的 `node_modules`、登记依赖与 bundle，停用同样兜底移除；脚本核对装进去的版本。记录见 `docs/testing-and-recovery.md`。

**验证证据**

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 43 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 148 tests, OK（工单 02_1 结束时 96；本票新增文本解析、XLSX 解析、批次内确认与草稿、真实 worker 确认/重试/草稿用例，并调整 1 个混合状态用例） |
| `pnpm run pack:plugin` | 43 个文件（含 `imports/text_parser.py`、`imports/xlsx.py`、`imports/drafts.py`、`resources/samples/text/`、`resources/samples/xlsx/`） |
| `pnpm run host:verify` | exit 0（`.local/verify-host-022-selection.log`）：两轮共 418 项断言，完成 CSV 与五种来源的 HTTP 核对，以及真实浏览器的确认/补录/稍后处理/草稿路径；停用/重新启用照旧 |
| `pnpm run desktop:verify` | exit 0（`.local/verify-desktop-022-selection.log`，208 项断言）：桌面宿主内同一套 HTTP 与浏览器路径通过；退出无残留，`dsh://` 未改写 |

实际观察到的关键值（两端一致）：真实 XLSX `declared 100 / parsed 100 / recognized 100`，读法 `工作表「选股结果」· 代码列「股票代码」`；多工作表批次 `ambiguous-sheet`（选项「说明」「候选」），选工作表后仍待选择、再选第 1 列发布（2 只识别，同日已入选的来源只追加证据），逐股位置 `候选!第2行`、`候选!第3行`；链接补录 4 行 → 3 只（批次内重复 1）；公式无缓存批次 `parse-failed`、`retryable=false`（确定性失败不引导重试），按原批次身份重新运行仍是同一结论；草稿修订 1→2、旧修订 409，交接追加后正文 `000001\n600519\n600000\n688981` 无重复，000001 的来源证据在明确提交后增加（Web 端 247 → 248）。

**未覆盖与边界**

- 日用 Electron 窗口级验收：本轮未做（两端隔离核对已包含真实浏览器点击；把新包装进日用 `desktop` Profile 要经过插件管理器，本轮撞到上面的 pnpm 崩溃）。日用实例仍停在上轮 `0.2.0` 安装与 schema 6 之前的库，窗口内的确认/补录/草稿待下一轮补。
- "有歧义的实际 XLSX"：Lite 留存的原件里只有一份真实工作簿，而它只有一个工作表、一列文本代码；多工作表/多代码列/数值前导零这几条边界用 `scripts/samples/make-xlsx-samples.py` 生成的样本覆盖（结构按真实工作簿的列与表头规则构造）。真实文件负责核对编码、工作表、代码列与证券身份；CSV 侧的前导零另有 02_1 的真实样本。
- 问财链接的自动读取与 TXT 下载属工单 04；本票链接批次只能在界面上补录。草稿的"接收交接"目前由正式命令 `import.draft.handoff` 提供，真实问财预填由 04 接入。
- 旧版二进制 `.xls` 不支持（明确拒绝并提示另存为 `.xlsx`）；XLSX 只读取单元格文本与显示格式，公式一律要求已有缓存值，不计算工作簿。
- 大工作簿上限：单表 ≤20 000 行、解压后 ≤64 MiB；超出按拒绝处理并在读法里标记 `truncated`。
- 「从原件重试」按钮只在"原件暂时读不出来"时出现，而造出这个状态必须让原件在受理后才被占用/释放；浏览器路径无法自然产生它，按下与成功恢复的证据来自 `test_import_recovery.py` 的真实 worker 用例。

### 2026-11-16 代码审查修复（agent）

以 `ed9e548` 为基线审了本票的改动（Standards 与 Spec 两轴并行）。逐项处理如下。

**Standards**

- 新增的输入框/文本框硬编码了颜色：改用宿主主题变量 `color.border`；方式切换按钮复用 `theme.tab()`，不再另写一份样式。
- 文档与实现不一致：`resolved.steps` 实际只保留最近 5 次，已在开发说明写明上限。
- 一条浏览器断言形同虚设（`includes('候选')` 恰好命中工作表名）：改为断言预览表格里出现来源首行的内容。
- 三处解析器重复"把读法挂到错误上"：收敛为 `Rejected.attach()`；交接的对外形状收敛为 `_handoff_view()`。
- `_batch_values` 与 `_BATCH_MUTABLE_COLUMNS` 是两份平行元组：加注释要求同改，插入/更新路径已有用例覆盖。
- `dsh-cli` 只靠"依赖串里含摘要"判断装成功：改为同时核对已安装包的版本与入口文件。

**Spec**

- [P1] 表格来源也接受 `codes` 补录，发布内容与保留原件不一致：只允许链接来源补录，其他来源返回 400；补了 Core 用例与 HTTP 断言。
- [P1] `retryable` 对确定性失败（解析/解码）也为真，界面会引导做无效重试：只在 `source-unreadable` 时为真；其他拒绝的下一步改成"修正来源后用新的请求重新选择文件提交"，浏览器断言确定性失败不出现重试入口。
- [P2] 原件读不出来时命令层仍说"重新提交"，与批次下一步"释放占用后重试"冲突：按错误码分流（可释放的就说释放后再试）。
- [P2] 连续两次交接时旧的那次永远处理不了：新交接把未处理的那次记为 `superseded` 并留在库里，只保留一次待处理；补了用例。
- [P2]「取消后批次仍待确认、可从历史返回继续」没有可点的取消动作：结果页加「稍后处理」/「继续选择」，浏览器核对取消不改批次状态、回来后还能继续。
- [P2] 粘贴文本/链接两个入口只有 HTTP 证据：浏览器补了切换方式、加入待提交、逐项移除的点击。
- [P3] 真实 XLSX 只有单表单列、`pasted-table.txt` 没被用到：文档写明真实样本与合成边界的覆盖分工；样本文件补了解析用例。
- `import.submit` 回执保留提交时的状态（例如待选择）：这是回执的语义（当时的事实），已在开发说明写明批次当前状态以读取接口为准。

**验证证据（修复后重跑）**

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 43 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 148 tests, OK（新增"表格来源拒绝补录"1、"新交接取代旧交接"1、样本文件解析 1、来源类型跨语言一致 1） |
| `pnpm run pack:plugin` | 43 个文件 |
| `pnpm run host:verify` | exit 0（`.local/verify-host-022-selection.log`，两轮 418 项断言） |
| `pnpm run desktop:verify` | exit 0（`.local/verify-desktop-022-selection.log`，208 项断言） |

### 2026-11-18 真实歧义 XLSX 验收（agent）

**样本**：深交所官网 A 股列表导出 `http://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=1110`，2026-11-18 下载，随包保存为 `resources/samples/xlsx/szse-a-share-list-20261118.xlsx`，SHA-256 `386f9c375365835454601ea08f6571feb343ae0a98bab9668262994f5a2de129`。它是一份在支持范围内的真实工作簿：单工作表「A股列表」、2906 行、22 列，`A股代码`（第 5 列）与 `B股代码`（第 10 列）都通过内容比例判定，且表头没有命中自动代码列别名，因此稳定停在代码列选择。

**界面验收**（隔离 Web 宿主 + 真实浏览器，插件 0.2.1）：

1. 通过插件同源暂存接口提交这份 XLSX 的原字节（Web 回放脚本的正式 HTTP 入口），随后在导入页打开该批次、在界面选列。该步不是原生文件控件的选择；0.2.2 的 Web 与 Electron 38 行样本回放已用文件控件/原生「打开」对话框覆盖文件入口。
2. 点开该批次，界面给出两个选项：`代码列「A股代码」· 2905 个形似代码的值，占比 100%` 与 `代码列「B股代码」· 33 个形似代码的值，占比 100%`。
3. 点 `A股代码` 在原批次发布；发布计数 `declared 2905 / parsed 2905 / unique 2905 / recognized 2894 / skipped 11 / new 2877`，读法记录 `sheet=A股列表 / code_column=A股代码 / column_index=4`。
4. 逐股明细第 2 行 `000001 平安银行`、第 3 行 `000002 万  科Ａ`、第 4 行 `000006 深振业Ａ`、第 5 行 `000007 全新好`、第 6 行 `000008 神州高铁`；确认后 `selection=null`，批次标题变为「已发布」。

**证据**：`.local/acceptance/web-szse-report.json`、`.local/acceptance/web-szse-01-awaiting.png`、`.local/acceptance/web-szse-02-published.png`；解析回归在 `python/tests/test_import_xlsx.py` 的 `RealAmbiguousWorkbookTest`（真实 SZSE 样本，新增 1 项测试）。该轮 Web 安装包为 0.2.1 的 57 文件 `06a5900e…`；最终工作区 59 文件包是 `7207a3e5…`，本轮复审修复后为 0.2.2 的 59 文件 `2d9ceee0…`。

**边界**：这是 02_2 的“真实歧义 XLSX”实际样本验收；Electron 窗口里的链接补录与草稿发布已在父票 02 的窗口回放中完成（见父票“Electron 窗口补录、草稿与窄面板”）。原来的真实单表工作簿仍单独覆盖编码/工作表/代码列/证券身份；真实问财 40 行单表样本用于 02 主链的 Web 与 Electron 回放。
