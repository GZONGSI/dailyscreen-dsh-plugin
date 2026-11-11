# 工单 02 旧实现与验证记录

本页归档插件 0.2.2 至 0.4.4 的实现记录、验收与历次复审，供回顾和复现。重做范围与完成条件见[当前工单 02](../issues/02-import-classify-observe-notes.md)和[首轮规格](../spec.md)。

- 旧版完整源码及当时文档保留在提交 `56e2bff`。用 `git diff aff96cd..56e2bff` 可与工单 01 完成后的代码比较。
- 用 `git show 56e2bff:.scratch/2026-11-10-first-release/02-review-handoff.md` 查看原评审交接。用 `git show 56e2bff:docs/testing-and-recovery.md` 查看对应测试清单。

## 旧版完成清单

**What to build:** 从独立空库导入股票来源，完成识别与必要确认，形成候选后逐股归类、维护观察组和笔记，并在重启后恢复业务事实与主要浏览位置。

**Blocked by:** 01：隔离安装与插件运行闭环

**Status:** done（0.4.4 已提交；第十一轮两轴复审的 8 条违反 + 2 项判断 + 6 项 Spec、三轮只读复审的 P1/P2/P3，以及第五轮只读复审的 6 条 Standards 与 4 条 Spec 均已修或如实记录。0.4.4 收窄旧指纹放行到「正文没有第二种解释」、用逐来源声明摘要挡住未落库来源被改成失败批次、让 0.4.0 首批未落库的请求仍能续跑、修好混合链接补码与迟到成功清掉新重试入口；仍未覆盖的项见「已知限制」）

- [x] 支持文本、CSV、XLSX 及首轮保留的链接入口，保留证券身份、代码前导零、逐来源进度和必要歧义确认。
  - 解析器在 `python/src/dailyscreen_plugin/imports/`：`csv_parser.py`（逗号/分号/制表/竖线，UTF-8、UTF-8 BOM、GBK）、`text_parser.py`（纯代码块与粘贴表格两种模式）、`xlsx_parser.py`（标准库直读 OOXML：共享字符串、前导零 `numFmt`、多工作表、公式无缓存即拒绝）、`tabular.py`（代码列别名、`MIN_CODE_RATIO=0.6`、歧义要求选择）、`codes.py`（`000001`/`000001.SZ`/`SZ000001` 归一，**前导零保留**、不补零）。
  - 链接入口：`kind: "link"` 没有任何代码时进入 `awaiting_confirmation`，带 `codes` 确认后才发布（真正抓问财是工单 04）。
  - 逐来源进度：`import.submit` 一次可带多个来源，每个来源独立成批、各开一个短事务；`completeness` 返回 `acceptedSources/completedSources/failedSources/pendingSources/complete`，面板逐批显示状态与计数。
- [x] 提供接收选股结果交接的代码草稿入口；预填与正式提交分开，取得代码或打开草稿不立即发布候选。
  - 代码草稿走 `draft.save` 存在插件库里（`workbench.view.draft` 读回），本地 `localStorage` 只做兜底；「保存草稿」不发导入命令，只有「作为来源提交」才走 `import.submit`，提交前不产生候选、不写回执。
  - 回归测试 `tests/client-render.test.ts` 断言面板里有「作为来源提交」与「保存草稿」，且草稿按钮不产生请求。
- [x] 每日入选、同日来源合并、跨日再次入选、候选合并/重新待处理、跨日重试及真实零结果沿用 Lite 的已确认规则。
  - `candidate_selections` 主键 `(candidate_id, import_date)`，一天一条；同一天第二个来源只追加 `candidate_sources`（effect `source_only`）。
  - 跨日再入选：未处理 → `merged`（保留队位与状态），已处理 → `reopened`（回 `pending`、`actionResult='reopened'`、写历史、移到队尾）。
  - 四态：`empty`（真实零结果 `empty_source`，不报错）、`rejected`（`parse-failed`/`unsupported-format`/`invalid-input`/`import-rejected`；**只有留下原件的才能** `import.retry`，没有原件的只能重新提交来源）、`all_unknown`（`all_securities_unknown`，仍留批次但不产候选）、`published`。
  - 候选身份＝证券身份（`candidate_id = security_id`），一只股票一个候选；Lite 也没有「两个候选合成一个」的功能，本票不新增。
  - 重试沿用原批次身份与导入日期（`batch_id_for(requestId, index)`（`sha256(requestId + "\0" + 序号)[:32]`，只看请求与位置，不看内容）），不会借重试多占一次当天入选。
- [x] 导入和人工操作返回真实业务操作回执；重复提交、提交后响应丢失及逐来源失败可按原请求身份核对或恢复。
  - 回执与业务事实**同一事务**提交（`Storage.transaction()` + `record_receipt_in`），replay 返回既有结果、换内容 409 `request-conflict`；缓存中断后仍按 `requestId` 读回。
  - 面板失败时保留 `requestId`，按钮变「用原 requestId 重试」，不换身份重复写入。
- [x] 贯通候选归类、加入/调整观察组、笔记和列表/详情交互；版本冲突与实际影响由同一 Core 判定，界面显示已提交事实。
  - `candidate.act`（later/dismiss/skip/clear/reclassify/observe/leave_groups/members_add/members_remove/members_replace）、`group.act`（group_create/group_rename/group_delete）、`note.save`/`note.delete`、`view.update` 全在 Core 里判定状态门、观察组准入与版本冲突；界面只显示结果。
  - 状态门文案与 Lite 一致（已处理需先 `reclassify`；有观察组的 `dismiss` 提示改用跳过；无观察组的 `skip` 被拒）。
  - 版本是对象摘要（`expected`），过期返回 409 `state-conflict`「对象状态或关系已变化，请重新读取后决定；没有覆盖人工修改」。
- [x] 笔记和主要浏览位置重启后可读回，纯读取不推进人工位置；工作台适配宿主面板与主题，并表达空列表、待确认、失败和下一步。
  - 笔记存 `notes`（一只股票可多篇、跨导入日期共用、硬删、无修订历史）；位置存 `observation_state`（组 + 排序 + 当前证券）。
  - 读 `workbench.view`/`candidate.detail` 不写库（`tests/routes.test.ts` 与 `test_candidate_service.py` 都有断言）；强制杀掉 worker 重启后 `view`/`observed`/笔记仍可读回（真实实例验证）。
  - 面板用宿主主题变量（`--dsw-alias-*`）与共享 React，空列表、待确认批次、失败与「下一步」文案都在界面里。
- [x] 按需提取规则、事务和业务视图，记录选取代码的实际来源；独立 schema 不引入旧完整应用或 Agent 装配。
  - 提取记录见 `## Comments`；schema 自建（v5），不引用 Lite 的运行时、数据库或 Agent 装配。

**验证归属：** 本票维护一套真实临时 SQLite 的导入、归类、观察、笔记及回执规则测试，复用旧业务样例并补实际差异。两端只保留少量上传/工作台接线流程；后续问财和 Agent 工单复用该测试集，不再复制业务断言。

## 实施、验证与复审记录

**2026-11-11 实施记录（插件 0.2.2）**

落地内容：

- Python Core 新增 `import_service.py`、`candidate_service.py`、`note_service.py`、`securities.py`、`imports/`（codes/models/errors/tabular/decoding/csv_parser/text_parser/xlsx_parser）；`storage.py` 升到 schema v3（业务表 + `receipts`），`core.py` 接线 10 条命令与 4 个读取，事务与回执合并提交。
- 宿主侧 `src/contracts/api.ts` 增业务类型、`runtime.read()`、路由 `/workbench`、`/candidate`；客户端工作台重写（诊断 / 导入 / 候选 / 观察组四块）。
- 随包携带证券名单 `resources/securities.json`（31 个文件核对通过）。

验证证据：

- `pnpm run typecheck` 通过；`pnpm test` **44 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 101 tests, OK**（导入 14、候选 18、笔记、解析 29、协议/CLI/存储等）。
- `pnpm run host:verify` 全绿（含 headless Edge 真实点击面板按钮，页面出现 `上次调用 … · 回执 committed · 回显「来自工作台的一次真实调用」`）。
- `pnpm run desktop:verify` 全绿（桌面宿主内加载、调用、停用收尾、`dsh://` 未改写）。
- 当前实例（`0.2.2-rc.1`，桌面宿主 pid 22736）：`import.submit` 一来源 5 行 → `published`、解析 5 / 识别 3 / 新增 3 / 跳过 1；`candidate.act`（稍后处理 → 加入观察）→ `state=observed groups=default history=selected > later > observed`，面板顶部显示 `回执 committed · requestId …`；强制杀掉 worker 后 3 秒自动重启（`restarts=1`），`view`/观察/笔记读回一致。截图 `.local/desktop-panel-import.png`、`.local/desktop-panel-observed.png`、`.local/desktop-panel-smoke-022.png`（不入包）。

提取记录（实际来源）：

- Lite 仓库 `D:\Program Files\Dailyscreen\dailyscreenlite-main`，HEAD `0251153`（2026-11-06）。
- 规则来源：`imports/publishing.py`（每日入选/合并/重开）、`imports/service.py`（批次四态与 `_classify`）、`imports/parsers/*`（表头别名、`MIN_CODE_RATIO=0.6`、编码与工作表歧义）、`securities/resolver.py`（代码归一）、`domain/models.py`（状态与数据类）、`observations/service.py` 与 `classification/service.py`（观察组准入、状态门文案、`leave_groups`）、`notes/service.py`（多篇笔记、正文 trim）。
- 测试样例来源：`backend/tests/test_csv_parser.py`、`test_parsers_more.py`（样例内联在测试里，已搬成固定样例并补 XLSX/文本/链接差异）。
- 快照来源：`data/securities/initial_snapshot.json` → `resources/securities.json`（`schema_version 1`、5551 条、`effective_trade_date 2026-08-28`）。

与 Lite 的已知差异（有意为之）：

1. `infer_market()` 按代码前缀推断板块，仅用于「未识别」行的提示；识别只认名单里的 `code`，不凭前缀建证券。
2. 观察组动作拆成 `group.act`，不混在 `candidate.act` 里。
3. XLSX 用标准库直读 OOXML（Lite 用 openpyxl），因此「公式无缓存值」一律拒绝而不是求值。
4. 版本冲突用对象摘要 `expected`（不暴露内部 revision），语义等价。

**2026-11-11 复审修补（插件 0.2.4）**

按 `code-review` 两轴报告（固定点 `aff96cd`）修掉的实际缺陷：

1. `Core._guard` 原本先求值再传给守卫，业务错误全变成 `ERR_INTERNAL`；改成 `_guard(lambda: …)` 后 `not-found`/`invalid-input`/`state-conflict` 等按原码回传（`test_domain_errors_reach_the_caller_with_their_own_code`）。
2. 导入批次身份改用真实的传输层 `request_id` 参与摘要（原来读 `payload["requestId"]`，恒为空 → 不同 requestId 交同一份内容会撞同一个 `batch_id` 并触发 UNIQUE 冲突）；`test_two_request_ids_with_same_content_stay_two_batches` 固化了这一行为。
3. 候选列表排序改正为先进先出 `queue_order ASC`（原来 DESC，与 Lite `repository/classification_repo.py` 相反）；`test_queue_is_first_in_first_out`。
4. 补上「主要浏览位置」的写入路径 `candidate.view`（写 `candidates.viewed_at` 与新的 `classification_state.current_candidate_id`，schema v4）；纯读取（`workbench.view`/`candidate.detail`）仍不推进位置，`test_mark_viewed_records_position_but_plain_reads_do_not` 与 `test_candidate_view_records_the_position_while_reads_do_not` 覆盖两侧。
5. `completeness` 把 `rejected`/`all_unknown` 记入 `failedSources` 并算作已结束（原来永远 `complete=false`，界面显示「还有 0 个来源待处理」）；`test_failed_sources_count_as_finished_not_pending`。
6. 错误码到 HTTP 的映射补 `state-conflict`/`invalid-state`/`action-not-allowed` → 409（此前落 500，实测面板点「跳过」看到的是服务器错误）。
7. 抽出 `domain.py`（`DomainError`/`digest`/`MAX_NOTE_BODY`）打断 `note_service` ↔ `candidate_service` 的循环导入；`candidate_service` 用一份 `_CANDIDATE_SELECT` 供列表与详情复用。
8. 面板的 `run()` 不再把 `refreshAll()` 放进提交的 try —— 刷新失败不会再把已提交的写入报成失败；`skip` 从面板动作里移除（未观察时必然被拒；后端保留 `leave_groups` 的跳过通路）。

验证证据（插件 0.2.4，日用实例）：

- `pnpm run typecheck` 通过；`pnpm test` **44 pass / 0 fail**；`pnpm run test:python` **Ran 109 tests, OK**。
- `pnpm run pack:plugin`：32 个文件核对通过；`install_bundle` → `version 0.2.4`、`application: applied`。
- 当前实例实测：两个 requestId 提交同一份内容得到两个不同批次（`fc4b0282…` / `91fca5a1…`），重放仍 `replayed`；`candidate.view` 写入 `viewedAt`，`workbench.view.currentCandidateId` 跟随；`skip` 已观察候选 → HTTP **409** `action-not-allowed`；未知候选 → 404 `not-found`。
- 真实窗口：`Ctrl+R` 后面板完整渲染（`插件 0.2.4`、`Worker ready · pid 32720`、`候选 待处理 1 · 已处理 2`、`观察列表：宁德时代 300750、平安银行 000001`、`证券名单 5551 只`），点候选行后面板确实写入浏览位置（`viewedAt=11/11/2026 02:39:45`）。

**2026-11-11 复审重开后的修补（插件 0.2.6）**

按 `.scratch/2026-11-10-first-release/02-review-handoff.md`（审查范围 `aff96cd...2b897f8`）的建议重开本票，逐项修完 Standards 7 项违反 + 1 项判断、Spec 10 项：

防写错事实：

1. **批次只认自己的原件**（S3/F1）：`import.submit` 把来源原件存到 `<dataDir>/imports/<batchId>.bin`（+ `.json` 元信息），批次行记 `content_digest`；`import.confirm`/`import.retry` 只收 `batchId` + 本次选择（`sheet`/`codeColumn`/`codes`），服务端从原件读回内容，指纹不符返回 `source-mismatch`。面板不再按批次列表首项猜来源（`SubmittedSource` 已删），断链后重读列表不会把另一份来源绑到旧批次。
2. **导入日期固定**（S5）：确认/重试一律沿用批次首次受理的北京时间日期，请求里带别的 `importDate` → `invalid-input`「导入日期由批次首次受理时固定为 …，不能改到别的日期」；`test_confirm_keeps_the_first_import_date_and_rejects_another`。
3. **XLSX 不再静默漏股**（F4）：`xlsx_parser._cell_text` 把「有公式但缓存值为空（`<v></v>`）」也判为无缓存值；只有公式行时拒绝该来源，混入正常行时同样拒绝，不会发布一份少了行的批次。
4. **改现有对象必须带版本**（S1）：`candidate.act`、`group.act`（改名/删除）、`note.save`（更新）与 `note.delete` 缺 `expected` 直接 `invalid-input`，过期仍 `state-conflict` 且不写库；面板加入/调整观察组时带受影响组的 `metadataVersion`。

贯通上传/确认/回执：

5. **上传走暂存**（S6/F7）：新增 `POST /dailyscreen/api/staging?name=`（原始字节，上限 20 MiB）写 `<dataDir>/staging/<id>` 并返回 `{stagingId,name,size}`；`import.submit` 的来源用 `stagingId` 引用，不再把整文件 base64 塞进 JSON。`/execute` 请求体上限收到 4 MiB。53 KB 的合法 CSV 因此能进 Core 发布。
6. **解析在事务外、逐来源短事务**（S4/F2）：`import_service.parse_outcome()` 是纯函数；`import.submit`/`confirm`/`retry` 走「deferred」路径，每个来源一个短事务，最后一个短事务写回执。一份好来源 + 一份坏来源时，好的照样发布、坏的留 `rejected` 批次，回执只有一条（`test_one_bad_source_does_not_take_down_the_good_one`）。未知 `kind` 返回 `unsupported-format` 而不是 500。
7. **两步歧义可完成**（F5）：选表后确认若还需要选列，批次留在 `awaiting_selection`、`selection.kind` 变成 `column`，面板据此再确认一次；`_confirm_source` 现在同时认 input 顶层与 `source` 里的覆盖项。
8. **链接入口能确认**（F6）：`selection === null` 的链接批次在面板里显示「取到的代码」输入框，确认时提交 `{batchId, codes:[…]}`。
9. **宿主认证**（S2）：路由在写/读之前问宿主 `connection.requestRejection({ headers })`，401 返回 `unauthenticated`、403 返回 `forbidden`；`isolated-host.mjs` 用一次性 token 换 cookie 后调 API，并记录匿名请求的实际结果（本机 Web 模板放行匿名、桌面宿主返回 401，都由宿主决定，插件不另加策略）。
10. **有界查询**（S6/F10）：`list_candidates` 支持 `limit`/`offset` 并返回 `total`（默认 50，上限 200）；`observed_stocks` 上限 200 并返回 `total`；面板有「上一页 / 下一页 / 第 x–y 条 · 共 n 条」。
11. **明确失败 vs 结果未知**（S7）：面板把 4xx 当成明确失败（显示错误码与原因，不给原样重试），网络/5xx 才先按 `requestId` 读回执，读不到才提示用原 requestId 重试。
12. **代码草稿**（F10）：新表 `code_drafts` + `draft.save` 命令 + `workbench.view.draft`；面板预填服务端草稿（本地 `localStorage` 仅兜底），不提交就不产生候选、不写回执（`test_draft_save_persists_without_publishing_candidates`）。
13. **工作台补齐**（F8/F9）：组成员逐个勾选后 `members_replace`（带版本）；未处理且已在观察组的候选显示「跳过」；进面板按 `view` 恢复组、排序与停留的候选；「查看全部观察」显式传空 `groupId` 清筛选；候选列表清掉组筛选时传空串（服务端把 `""`/`"all"` 归一成「全部组」，`test_empty_group_filter_means_all_groups`）。
14. **状态迁移收拢**（S8）：状态、队位与历史的写入集中在 `_write_state`（`_state_action` 与 `_set_state` 都走它），观察关系动作只动关系。

验证证据（插件 0.2.6）：

- `pnpm run typecheck` 通过；`pnpm test` **46 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 116 tests, OK**。
- `pnpm run pack:plugin`：32 个文件核对通过（含 `domain.py`、`imports/*`、`resources/securities.json`）。
- `pnpm run host:verify` 与 `pnpm run desktop:verify`：全绿（Web 侧含一次性 token 换 cookie、headless Edge 点开侧栏并点「执行一次测试调用」看到 `回执 committed · 回显「…」`；桌面宿主内 status 200、committed→replayed→回执、停用后 worker 随之退出、`dsh://` 未改写）。
- 日用实例（`0.2.2-rc.1`，桌面宿主 pid 22736）：`install_bundle` → `version 0.2.6`、`application: applied`；刷新窗口后面板恢复真实数据（`导入 共 3 个来源`、`候选 待处理 1 · 已处理 2`、`观察组 位置：默认观察组 · 排序 名称`、`观察列表：宁德时代 300750、平安银行 000001`、`证券名单 5551 只`、`Worker ready · pid 15544`），上次停留的候选（`浦发银行 600000`）随之展开。
- 回归过程中修掉的真实缺陷：界面清空组筛选时把空字符串当成组 id 传给 Core，`list_candidates` 抛「观察组已不存在：」把整个 `workbench.view` 打回空白面板（服务端归一到「全部组」后修复，并补测试）。

**验证范围（2026-11-11 与用户确认）**：隔离 Electron 窗口、多用户/干净机器安装、Electron 主进程专属能力、以及隔离浏览器里的逐页业务交互本机不具备条件，**放弃验证，不列为待补项**；窗口层以日用实例上的常驻安装验收为准，业务链路以 HTTP 层 + 桌面窗口核对为准。



### 2026-11-11 复审交接（Spec 轴）后的修补（插件 0.2.8）

`02-review-handoff.md` 的 10 条 Spec 问题与同上 7 项 Standards 判断项逐条处理，证据如下。

1. **XLSX 两步歧义可以走完**（F5）：`save_source` 的元信息增 `sheet`/`codeColumn`，`load_source` 读回；`import.confirm`/`import.retry` 每次确认把选择写回原件记录。选表后第二次确认即便只带 `codeColumn`，也接着用上一步的工作表，不再回到「选工作表」。回归 `test_core.test_xlsx_two_step_selection_keeps_the_chosen_sheet`（两个工作表 → `{sheet:"股票池"}` → `{codeColumn:0}` → published、识别 1 只）。
2. **解析异常不再打穿整次提交**（F2/S4）：`imports/csv_parser.py` 把 `csv.reader` 的读取包进 `except csv.Error` → `ParseFailed`；`parse_outcome` 末尾加兜底 `except Exception` → 该来源 `rejected` + `parse-failed`（注释说明为什么会 500、为什么必须兜底）。回归 `test_core.test_csv_field_limit_error_becomes_a_rejected_batch`（单字段 140000 字符 → rejected、1 条回执，不再 500）。
3. **「移出全部观察组」真的移出**（F8）：`candidate_service._membership_action` 的 `leave_groups` 在未点名观察组时把全部成员当作移出目标（`leaving = set(selected) if selected else set(existing)`），部分移出记 `skipped`、全部移出记 `dismissed`。回归 `test_leave_groups_without_names_leaves_all_groups`（`groupIds == []`、state `dismissed`）。
4. **观察组版本冲突可见**（S1）：面板在加入/调整/移出观察组时把受影响组的 `metadataVersion` 组成 `expectedGroups` 一并发给 `candidate.act`，Core 的组版本校验不再是死代码。
5. **排序真的会改变顺序**（F9）：`list_candidates`/`observed_stocks` 接受 `sort`（`joined`/`name`，未知值 `invalid-input`），`workbench.view` 透传 `sort` 并把它记进浏览位置；面板的范围/组/翻页/排序切换都带上当前排序。回归 `test_name_sort_actually_changes_the_order`。
6. **浏览位置换组也落库**（F9）：面板切换组筛选时同时发 `view.update`，重开面板按保存的组、排序与 `currentCandidateId` 恢复；「查看全部观察」显式传空 `groupId`。筛选为空但仍有上次停留候选时，文案说明「下面是你上次停留的那一只，它不在这个筛选里」。
7. **主题跟着宿主走**（验收第 6 条）：`cordis_inspect_query` 的 `Theme/listTokens` 实测只有 14 个 token，原先用的 `text-primary`/`border-primary`/`bg-accent`/`text-danger|success|warning` 一个都不存在（全部落 fallback）。现改用 `label-primary`/`label-secondary`/`border-l1`/`bg-layer-2`/`state-error-primary`/`state-success-primary`/`state-warn-primary` 等真实 token。
8. **笔记冲突不丢输入**（S7）：`onNoteSave` 返回 `Promise<boolean>`，只有成功才清空编辑框；409 时正文留在框里。
9. **待确认批次不会被 10 条上限淹没**（S6/F3）：`workbench.view` 另给 `pendingBatches`（待确认与被拒，按最近一次动作倒序、同刻按插入序，取最近 50 条），面板把它们并进待确认区。回归 `test_pending_batches_stay_reachable_beyond_the_recent_list`（最近批次 10 条、待确认 11 条）。
10. **文案与事实一致**：草稿文案改成「存在插件数据目录里（本机浏览器只做兜底）」，并说明「重发同一个 requestId 才命中同一批次，重新点提交会生成新批次」；`skip` 的说明改成「观察组关系保留」。
11. **契约跟上 Core**：`ImportBatchPayload` 增 `sourceRef`/`contentDigest`，`WorkbenchPayload` 增 `pendingBatches`，`ObservedStockPayload` 增 `candidateId`。

验证证据（插件 0.2.8）：

- `pnpm run typecheck` 通过；`pnpm test` **46 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 123 tests, OK**。
- `pnpm run pack:plugin`：`dailyscreen-plugin@0.2.8`、32 个文件核对通过。
- `pnpm run host:verify` 与 `pnpm run desktop:verify`：全绿（Web 侧含 50 KB CSV 经 `/staging` 上传并发布成批次、headless Edge 点侧栏与「执行一次测试调用」、页面无未捕获异常；桌面侧 status 200、committed→replayed→回执、退出无残留、`dsh://` 未改写）。
- 日用实例：`install_bundle` → `version 0.2.8`、`application: applied`；刷新窗口后 `panel-text.ps1` 抓到 `插件 0.2.8`、`Worker ready · pid 9984`、`导入 最近 3 个来源`、`候选 待处理 1 · 已处理 2`、`观察组 位置：默认观察组 · 排序 名称`、`观察列表：宁德时代 300750、平安银行 000001`、`证券名单 5551 只`，截图 `.local/desktop-workbench.png`。
### 2026-11-11 第二轮复审（Standards + Spec）后的修补（插件 0.2.9）

复审再次指出 3 项硬性违反与 4 处实现错误（含一个把整个工作台读崩的真实缺陷），逐条处理：

1. **原件写入是原子替换**（Standards：违反 `docs/architecture.md` §6）：`import_service.save_source` 改为 `_write_atomic`（同目录临时文件 + `os.replace`），崩溃不会再留下「有 `.bin` 没 `.json`」的半对文件。
2. **确认/重试不接受重发内容**（Spec）：`core._confirm_source` 发现 `contentBase64`/`stagingId`/`text` 一律 `invalid-input`；`save_source` 移到 `confirm_batch`/`retry_batch` **成功之后**、同一事务内——顺序反了会先把另一份字节盖到批次原件上，再被指纹拒绝，原件从此永久错位。回归 `test_core.test_confirm_refuses_to_replace_the_stored_source`（被拒后 `.bin` 字节不变，随后合法确认仍 published）。
3. **同 requestId 重放不再撞唯一键**（Spec）：`_submit_one` 在同一事务里先查 `get_batch(batch_id)`，存在就直接读回（回执丢失后的重放场景），`store_rejected` 分支同样先查。回归 `test_core.test_submit_replay_after_a_lost_receipt_reuses_the_same_batch`（删掉回执后重放 → committed、batchId 不变、仍只有一条批次）。
4. **两步歧义不再把工作表名当列号**（Spec）：面板的选项状态按「批次 + 这一步的类型」分键（`choiceKey`），第二步不会沿用第一步的值；`Number('股票池') → NaN → codeColumn:null` 的重放消失。
5. **被拒批次可达**（F3）：`pending_batches` 纳入**留了原件**的 `rejected`，`workbench.view.pendingBatches` 与面板都显示「重试这个来源」并说明沿用原批次身份与导入日；没有原件的被拒批次不进待处理（无动作可做）。回归 `test_core.test_rejected_batches_stay_in_the_waiting_list`、`test_rejected_without_a_stored_source_is_not_waiting_on_anyone`。
6. **明确失败会重读状态**（S7）：面板的 4xx 分支在报错后 `refreshAll()`，版本冲突不会让用户拿着过期版本反复重试；上传失败（`uploadStaging`）不再变成未处理的 rejection，而是就地显示「上传失败：…可以重选文件再试」。
7. **`members_replace` 的空数组能发出去**（Spec 小项）：面板改为 `groupIds === undefined ? {} : { groupIds }`，`[]`（清空成员）不再被当成「没传」。
8. **工作台读崩的真实缺陷**（本轮 host:verify 抓出）：`workbench.view` 的批次摘要原本带全部逐行明细，隔离环境里一个 1000 行批次让整帧超过 1 MiB，宿主判「worker 输出不合规」，面板掉进「结果未知」。现在批次列表/最近批次/待确认一律只回摘要（`stocks: []`），逐行明细只走 `batch.detail`（`limit` 1..500、`offset`、`stockTotal`）。同一份数据实测 `workbench.view` 从 **2,555,153 字节降到 8,353 字节**；回归 `test_core.test_workbench_stays_small_when_a_batch_has_many_rows`（400 行批次 → 摘要为空、整帧 < 256 KiB、详情分页 10 行/400 行）。
9. **观察列表上限与文档一致**：`observed_stocks` 用 `MAX_OBSERVED = 200`（原实现允许 500），排序 `joined`/`name` 都在 SQL 里生效；`_OBSERVED_ORDER` 与候选列表的 `_ORDER_BY` 分开定义。

验证证据（插件 0.2.9）：

- `pnpm run typecheck` 通过；`pnpm test` **46 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 127 tests, OK**。
- `pnpm run pack:plugin`：`dailyscreen-plugin@0.2.9`、32 个文件核对通过。
- `pnpm run host:verify`：全部核对通过，两轮（启用/重新启用）都出现 `面板显示了一次真实调用的结果（上次调用 12:44:43 / 12:45:07 · 测试调用 · requestId … · 回执 committed · 回显「来自工作台的一次真实调用」）`，此前「worker 输出不合规」的失败消失；`pnpm run desktop:verify`：桌面端核对通过（committed→replayed→回执、退出无残留、`dsh://` 未改写）。
- 日用实例：`install_bundle` → `version 0.2.9`、`application: applied`；刷新窗口后面板 55 行文本显示 `插件 0.2.9`、`Worker ready · pid 2796`、`导入 最近 3 个来源`、`候选 待处理 1 · 已处理 2`、`浦发银行 600000` 详情、`观察组 位置：默认观察组 · 排序 名称`、`证券名单 5551 只`。

### 2026-11-11 第三轮复审（Standards + Spec）后的修补（插件 0.3.0）

- 原件改成单文件 `imports/<batchId>.src`（首行元信息 + 原始字节，一次 `os.replace` 发布），启动时 `prune_sources` 按 `import_batches` 对账，删掉没有批次引用的原件与写坏的 `.tmp`。
- 重放路径（`import.submit` 命中既有批次、`import.confirm`/`import.retry` 读批次）不再带逐行明细，避免回执丢失后的恢复路径再次撞 1 MiB 帧上限。
- 构造失败（格式不支持等）的批次 `sourceRef` 为空：面板不给「重试」，只提示重新提交来源；这样不会承诺一个必然 `source-missing` 的动作。
- 面板恢复「加入观察」（`observe`）：未处理且没有任何观察组的候选可以进组；`members_replace` 只用于已观察候选调整归属。
- 笔记正文不再被刷新清空（effect 依赖从 `groupIds` 数组引用改成拼串）。
- 批次逐行明细可达：新增 `GET /dailyscreen/api/batch?batchId=&limit=&offset=`、`BatchStockPayload`/`BatchDetailPayload`，面板「查看明细」列出「已识别 / 批次内重复 / 跳过：原因」。
- 观察列表可点进详情并显示 `total`；候选分页「第 x–y 条」做夹取；`503 not-ready` 归为明确失败（什么都没执行，不该报「结果未知」）。
- `limit`/`offset`/`codeColumn` 一律排除 JSON `true/false`；`workbench.view` 不再返回客户端不用的 `notes[:20]`；`observed_stocks` 不再重复返回组列表；`ImportBatchPayload` 去掉界面不用的 `contentDigest`。

验证证据（插件 0.3.0）：

- `pnpm run typecheck` 通过；`pnpm test` **48 pass / 0 fail**（新增「未处理候选显示加入观察」与 `GET /batch`、守卫覆盖 8 条路由）；`python -m unittest discover -s python/tests` **Ran 129 tests, OK**（新增重放只回摘要、启动对账、批次明细分页）。
- `pnpm run pack:plugin`、`host:verify`、`desktop:verify` 与日用实例安装结果见提交说明。

已知限制（记录在案，不影响本票验收）：

- 观察列表一次最多返回 200 只（`MAX_OBSERVED`），面板会显示总数与「这里先列 N 只」；超过 200 只的观察股暂时只能在候选列表里按组筛选找到。要翻页需要给观察列表加 `offset`，属后续增量。
- `writeStaging` 直接写最终文件名（清理只按 24 小时），暂存目录不进批次事务，崩溃最多留下过期暂存文件。
### 2026-11-11 第四轮复审（Standards + Spec）后的修补（插件 0.3.1）

1. **中断后请求身份与导入日不再失守**（Standards 1 / Spec 1）：新增 `import_requests(request_id, fingerprint, import_date)`；`import.submit` 在第一个来源落库前先写「这次提交的指纹 + 首次受理的北京时间日期」，之后每个来源都从这一行取导入日。批次身份改成只看位置（`sha256(requestId + "\0" + 序号)`），所以同一位置换内容会被已记的 `contentDigest` 撞出来（`request-conflict`），不会顶替已发布的来源内容。回归：`test_lost_receipt_replay_keeps_the_original_import_date`（首日两个来源 → 删回执 → 次日重放仍是 `2026-11-01`、batchId 不变）、`test_same_request_id_with_other_content_is_refused`。
2. **工作台与明细都在一帧之内**（Standards 2 / Spec 3）：`pendingBatches` 上限 `MAX_PENDING_BATCHES = 50`；`batch_stocks` 默认不 SELECT `raw_extras_json`（明细只回 `position/positionLabel/rawCode/normalizedCode/outcome/securityId/reason`）；面板明细区可翻页（`第 x–y 行 / 共 n 行` + 上一页/下一页）。回归：`test_workbench_caps_the_waiting_list`（60 个被拒批次 → 50 条、帧 < 256 KiB）。
3. **确认失败不留选择**（Standards 3）：`_apply_selection` 在事务外解析，解析不成功（`rejected`）直接报错、批次留在待确认；原件记录只在事务提交后才写回，回滚不会留下「已经选过表」。回归：`test_failed_confirm_does_not_leave_a_selection_behind`（`codeColumn: 9` 报错且 `.src` 字节不变，再按 `codeColumn: 0` 发布）。
4. **观察组版本不能省**（Standards 4）：`candidate_service._require_group_versions` 要求「修改或沿用已有组」必须带 `expectedGroups`，缺失 `invalid-input`、过期 `state-conflict`。回归：`test_group_versions_cannot_be_omitted_or_stale`。
5. **复审记录归入 `## Comments`**（Standards 5）：本文件各轮复审小节统一为 `## Comments` 下的 `###` 小节，并补空行。
6. **确认/重试不再重复**（Standards 判断）：两者合成 `_apply_selection(payload, request_id, actor_id, digest, *, name, apply)`，只差 `confirm_batch`/`retry_batch` 一步。
7. **分页参数只收整数**（Standards 判断）：`routes.ts` 的 `queryInteger` 用 `/^\d+$/`，`10oops`、`-1` 一律 400 `invalid-input`，不再被 `Number.parseInt` 截成 10。回归：`tests/routes.test.ts` 的「分页参数只收整数，不把 10oops 当 10」。
8. **空来源是真实零结果**（Spec 2）：暂存路由不再对空文件回 400（空 CSV 会走 `empty` 批次并留回执）。回归：「暂存空文件也算一个真实来源」。
9. **从观察列表打开也写浏览位置**（Spec 4）：面板统一走 `openCandidate(candidateId)`（载详情 + 静默 `candidate.view`），重开按最后打开的那只恢复。
10. **跨日重开可以「保留观察」**（Spec 5）：未处理且已有观察组的候选新增「保留观察」按钮（`observe` + 现有组），归类后仍保留在观察列表里。
11. **Core 的新交接不再被本机旧草稿遮住**（Spec 6）：草稿预填以服务端为准（`resolveDraft(stored, local, editing)`：正在编辑不覆盖、Core 为空才用本机），本机 `localStorage` 只做兜底。

验证证据（插件 0.3.1）：

- `pnpm run typecheck` 通过；`pnpm test` **50 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 133 tests, OK**。
- `pnpm run pack:plugin`：`dailyscreen-plugin@0.3.1`、32 个文件核对通过。
- `pnpm run host:verify`：全部核对通过（两轮都出现 `面板显示了一次真实调用的结果（上次调用 15:25:55 · 测试调用 · requestId 25eec1a9-… · 回执 committed · 回显「来自工作台的一次真实调用」）`、`页面没有未捕获异常`）；`pnpm run desktop:verify`：桌面端核对通过（宿主 pid 26204、worker pid 32816、committed→replayed→回执、退出无残留、`dsh://` 未改写）。
- 日用实例（桌面宿主 pid 22736）：停用 → `install_bundle` → `version 0.3.1`、`application: applied`（pnpm `0.3.0 + 0.3.1`）；`F5` 后面板 55 行显示 `插件 0.3.1`、`Worker ready · pid 24628`、`导入 最近 3 个来源`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`、`证券名单 5551 只`。
### 2026-11-11 第五轮 Standards 复审后的修补（插件 0.3.2）

1. **待确认列表不再把最新那条挤出去**（Standards 1）：`pending_batches` 改为 `ORDER BY received_at DESC, batch_id DESC LIMIT ?`（刚提交的一定在列表里），并新增 `count_pending`；`workbench.view` 多回 `pendingTotal`，面板标题提示「共 n 个，显示最近 50 个」。回归：`test_workbench_caps_the_waiting_list` 断言 `pendingTotal == 60` 且首条是最后提交的那份；`test_pending_batches_stay_reachable_beyond_the_recent_list` 断言倒序两端。
2. **组版本必须覆盖全部受影响的组**（Standards 2）：`_require_group_versions` 改算 `missing = affected - given`，漏任何一个组即 `invalid-input` 并点名缺哪几个；只带一个组不再能改写另一个没带版本的关系。回归：`test_group_versions_cannot_be_omitted_or_stale` 增「只带一个组」用例。
3. **草稿优先级与文档一致**（Standards 3）：预填收敛到导出的纯函数 `resolveDraft(stored, local, editing)`（正在编辑不覆盖、Core 为空才用本机、其余以 Core 为准），`docs/development.md` 与面板注释同步改成「服务端优先、本机兜底」。回归：`tests/client-render.test.ts` 的纯函数「草稿预填」用例（effect 接线仍未覆盖，见第五轮修补）。
4. **死代码与错位注释**（Standards 判断）：删除 `source_fingerprint`、`batch_id_for_raw`、`batch_stocks` 的 `include_extras`/`extras`；`core.py` 的 `contentDigest` 分支注明为 `import_requests` 丢失时的兜底；`routes.ts` 的同源守卫 JSDoc 移回 `requireSameOrigin`；`pending_batches` 的钳位当轮删过一次、随后又按接口约定恢复（见本节第 10 条）；`api.ts` 去掉已不返回的 `notes`。
5. **空文件是一条真实零结果**（Spec 补充）：Core 级回归 `test_empty_source_still_produces_a_batch_and_a_receipt`（空 CSV → `empty` 批次、`empty_source`、`declaredTotal 0`、`sourceRef` 为 `<batchId>.src`、留 1 条回执）。

验证证据（插件 0.3.2）：

- `pnpm run typecheck` 通过；`pnpm test` **51 pass / 0 fail**（新增「草稿预填」渲染用例）；`python -m unittest discover -s python/tests` **Ran 134 tests, OK**（新增空来源回执与待确认可达性断言）。
- `pnpm run pack:plugin`：`dailyscreen-plugin@0.3.2`、32 个文件核对通过。
- `pnpm run host:verify`：全部核对通过（两轮都出现 `面板显示了一次真实调用的结果` 与 `页面没有未捕获异常`，退出后 worker 随宿主收尾、无残留受管进程）；`pnpm run desktop:verify`：桌面端核对通过（worker pid 33592 退出无残留、`dsh://` 未被改写）。
- 日用实例（桌面宿主 pid 22736）：停用 → `install_bundle` → `version 0.3.2`、`application: applied`（pnpm `0.3.1 + 0.3.2`）；`F5` 后面板 55 行显示 `插件 0.3.2`、`Worker ready · pid 22204`、`导入 最近 3 个来源`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`、`观察列表共 3 只`、`证券名单 5551 只`。

### 2026-11-11 第五轮复审（Standards + Spec）报告后的修补（插件 0.3.3）

1. **同一次提交里的多个来源也能被截断后找回**（Standards H1）：`pending_batches` 的第二排序键从 `batch_id`（哈希）改成 `rowid`（插入序）。同一次 `import.submit` 的所有来源共用一个 `received_at`（毫秒精度），原先一次提交超过 50 个来源时被截掉的可能是最新那份。回归 `test_core.test_one_submit_of_many_sources_keeps_its_last_source_reachable`（一次 60 个被拒来源 → `pendingTotal 60`、列表 50 条、首条 `burst-59.pdf`）。
2. **待确认列表的顺序说法改成事实**（Spec 未达成 2）：确认/重试会刷新 `received_at`，所以真实语义是「按最近一次动作（受理/确认/重试）倒序」。`docs/development.md` 与 `pending_batches` 的 docstring 都改了，并写明同刻按插入序。
3. **缺组版本的报错点名组名**（Standards 判断）：`_require_group_versions` 用 `list_groups` 映射出组名再拼消息——界面里看不到 `group_id`，报 id 等于没说。断言改为「另一个组」。
4. **空来源的原件真的落盘**（Spec 未达成 1）：回归补 `stored.exists()` 与「元信息首行之后 0 字节」。空来源批次是终态成功，不提供重试（重试只对 `rejected`），所以记录里不再写「可重试」。
5. **草稿预填的接线风险如实记录**：`resolveDraft` 有三个语义的纯函数用例，但 effect 接线（本机旧草稿 + Core 新交接 + 重开面板）仍没有渲染级用例，已在 `02-review-handoff.md` 与本节记为已知缺口。
6. **面板文案统一**：`waiting` 已含被拒批次，标题从「N 个待确认」改成「N 个待处理」；`count_pending` 的 docstring 与提示统一用「个」。
7. **`contentDigest` 分支的注释改成真实用途**（Standards H2）：它是 `import_requests` 丢失（例如库被回退）时的兜底，正常路径已被整请求指纹拦住。
8. **`writeDraft` 移出 `setDraft` 的 updater**（Spec 额外风险）：updater 保持纯函数，本机副本在 effect 里写。
9. **渲染夹具补齐**（Standards 判断）：`WORKBENCH` 去掉已不返回的 `notes`，补 `pendingBatches`/`pendingTotal`，并断言「共 3 个，显示最近 1 个」——这条提示此前从未被执行过。
10. **`pending_batches` 的 `limit` 钳位恢复**：上限 `MAX_PENDING_BATCHES` 是接口的一部分，不该靠调用方自觉。

验证：`pnpm run typecheck` 通过；`pnpm test` **51 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 135 tests, OK**；`pnpm run pack:plugin` 0.3.3（32 文件）；`pnpm run host:verify` 全部核对通过（两轮面板真实调用、无未捕获异常、退出无残留）；`pnpm run desktop:verify` 桌面端核对通过；日用实例装 0.3.3 后 `panel-text.ps1 -Reload` 显示 `插件 0.3.3`、`Worker ready · pid 6684`、`候选 待处理 0 · 已处理 3`、`观察列表共 3 只`、`证券名单 5551 只`。

本轮**未做**的窗口级核对（如实记下）：数据目录里没有超过 50 个待处理批次的场景，所以面板上「共 n 个，显示最近 50 个」这句没有被真实渲染过（只有纯函数用例）；编辑中收到新交接时的「载入交接 / 保留我的输入」也没有在窗口里点过（UIA 无法驱动 React 文本输入，见前几轮的记录）。

### 2026-11-11 第五轮复审的 Spec 报告后的修补（插件 0.3.4）

1. **编辑中到达的交接不再被吞掉**（Spec P2）：`pendingHandoff` 状态 + 输入框上方「Core 收到新的代码交接（n 个代码）· 载入交接 / 保留我的输入」；dirty 时不推进「已应用」标记，选「载入」才替换输入，选「保留」则放弃这次交接并说明之后的保存会覆盖 Core。`docs/development.md` 同步。
2. **超过 50 条的待处理批次如实说明**（Spec P2）：`pendingHint` 的文案改成「共 n 个，显示最近 50 个；更早的请重新提交来源」——服务端没有 `offset`，这些批次确实没有入口，不再暗示能翻到。
3. **没有原件的被拒批次不再计入待处理**（Spec P2）：`_waiting_where()` 排除 `status = 'rejected' AND source_ref = ''`。它们既不能重试也没有可点的动作，留在列表里只会让 `pendingTotal` 只增不减。回归 `test_rejected_without_a_stored_source_is_not_waiting_on_anyone`；原有的「被拒批次可达」用例改成「解析失败但留了原件」的来源。
4. **「最近来源」也按插入序**（Spec P2）：`recent_batches` 改 `ORDER BY received_at DESC, rowid DESC`，与 `pending_batches` 一致；一次提交 60 个来源的用例同时断言 `batches[0]` 是最后提交的那份。
5. **有来源失败时不再说「全部完成」**（Spec P2）：`complete` 只表示没有挂着的东西；面板在 `complete` 且 `failedSources` 非空时显示「本轮结束，N 个来源没有成功」。`docs/development.md` 补这句口径。
6. **观察动作的错误优先级与 Lite 一致**（Spec P2）：`_membership_action` 的 `ensure_group` 循环移到各动作自己的门之后。已处理的候选配一个未知组 id 现在报「已处理的候选项需要先主动重新归类」，不再是「观察组已不存在」。回归 `test_state_gate_comes_before_group_lookup`。

验证：`python -m unittest discover -s python/tests` **Ran 137 tests, OK**；`pnpm run typecheck` 通过；`pnpm test` **52 pass / 0 fail**。

### 2026-11-11 第六轮复审（Standards + Spec）后的修补（插件 0.3.5）

按第六轮交接（范围 `0c486e3...42f4b38`，插件 0.3.4）逐项修补。最严重两条都是「中断之后仍能用原 `requestId` 做出不同的事实」，本轮把它们收在同一处：请求身份、解析参数与选表结果。

1. **请求指纹覆盖完整命令**（Standards 1 / Spec 1，P1）：`import.submit` 的指纹改成 `sha256(操作者 + 命令名 + 每个来源的解析指纹)`，来源指纹里带上 `sheet`/`codeColumn`/`codes`/`queryText`；`import_requests` 新增 `command` 列，另一条命令占用同一 `requestId` 也是 `request-conflict`。回归：`test_request_identity_covers_the_actor`、`test_request_identity_covers_the_chosen_sheet`（同一 XLSX 换工作表 → `request-conflict`）。`content_digest` 保留原语义（kind + 内容），批次行上的 `contentDigest` 降为 `import_requests` 丢失时的兜底。
2. **回执与最后一批同事务**（Standards 2）：`_import_submit` 逐来源各开一条短事务，最后一批的业务事实与整条命令的回执在同一条事务里提交；`_submit_one` 改成接收 `_PreparedSource` 并在调用方事务里执行，不再自己开关事务。
3. **选表结果跟批次一起落库**（Standards 3 / Spec 2，P1）：`import_batches` 新增 `source_meta`（`{sheet, codeColumn, codes}`），选择只落这张表、与批次事实同一条事务；原件文件是只读的，确认/重试不再改写它。`_confirm_source` 用 `stored_meta` 补齐上一轮的选择。回归：`test_failed_confirm_does_not_leave_a_selection_behind`（确认失败不写库也不写文件、换一个选择还能成功）。`_apply_selection` 只在 `strict`（即 `import.confirm`）时把解析失败抛成错误（批次留在待确认），`retry` 失败会落被拒批次并写回执。
4. **升级后不重复发布**（Standards 4）：`legacy_batch_id(request_id, source, index)` 按旧算法（含内容指纹）反查既有批次，命中就沿用它的 `importDate` 与批次身份。回归：`test_a_submit_from_the_previous_version_is_not_published_twice`。
5. **输出真正有界**（Standards 5 / Spec 3）：批次摘要与逐行明细的所有长字段按上限截断（`sourceName`/`sourceRef`/`errorMessage`/`queryText` 200、行列标签 40、`reason` 120、选择项 label/detail 200 且最多 50 项、预览 5×20、单元格 40），超长以「…（已截断）」结尾；明细面板可按页往后翻。回归：`test_long_fields_are_clipped_to_stay_within_a_frame`（20 万字符 `queryText` → 整帧 < 256 KiB）。
6. **提交总量有界**（Standards 6）：`MAX_SOURCES = 50`、`MAX_TOTAL_BYTES = 20 MiB`，都在解析之前就拒绝（不先把 24 个暂存文件读进内存）。回归：`test_too_many_sources_or_bytes_are_refused_before_parsing`。
7. **浏览位置写失败要说出来**（Standards 7）：`openCandidate` 的 `candidate.view` 失败不再静默，面板显示原因与那一次的 `requestId`，并提示再点一次重试。
8. **待处理批次可以翻页**（Spec 4）：`pending_batches` 支持 `offset`，`workbench.view` 回 `pendingOffset`，面板有「上一页/下一页待处理」，提示改成「共 n 个，正在看第 x–y 个」。回归：`test_pending_batches_can_be_paged_past_the_first_page`。
9. **「载入交接」跟最新值**（Spec 5）：编辑中 Core 草稿再变时 `pendingHandoff` 每次跟着换，不会把上一份当最新；`resolveDraft` 去掉没人用的 `editing` 参数。
10. **重试失败也有回执**（Spec 6）：`_apply_selection` 的 `retry` 分支不再把解析失败抛成错误，失败会落被拒批次并写回执。回归：`test_retried_failure_still_leaves_a_receipt`。
11. 维护性：`_PreparedSource` 数据类替掉位置元组（Data Clumps）；两条分页路由共用 `applyPaging`（`10oops` 仍然 400）；`_view_workbench` 的 `pendingOffset` 用 `_bounded_int` 校验。

验证：`python -m unittest discover -s python/tests` **Ran 144 tests, OK**；`pnpm run typecheck` 通过；`pnpm test` **52 pass / 0 fail**；`pnpm run pack:plugin` → `dailyscreen-plugin@0.3.5`、32 个文件。

- `pnpm run host:verify` **全部核对通过（exit 0）**：两轮（启用 / 重新启用）都走完 50 KB CSV 暂存上传与发布（解析 1000 行）、committed → replayed → 409 换内容、回执读回、worker 单实例与锁、带 cookie 页面 200、客户端半体可下载、headless Edge 点侧栏与「执行一次测试调用」得到 `上次调用 17:09:55 · 测试调用 · requestId b6023ce8-2419-4dfb-b0ce-cbb9d3b1839c · 回执 committed · 回显「来自工作台的一次真实调用」`、页面无未捕获异常、停用后 404、退出后 worker 随之退出且无残留（上一轮 Web 验证在清理隔离浏览器资料目录时的 `EPERM` 未再出现）。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：asar 内宿主版本一致、独立 Home/Profile/venv、status 200、committed → replayed → 回执、面板产物随包装入、退出后 worker（pid 38016）随之退出、`dsh://` 未被改写。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.3.5.tgz` → `application:"applied"`、`version:"0.3.5"`（pnpm `0.3.4 + 0.3.5`）；`panel-text.ps1 -Reload` 抓到 55 行真实数据：`插件 0.3.5`、`Worker ready`、`导入 最近 3 个来源`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`（来源三条、历史 selected → later → observed）、`观察列表共 3 只`、`证券名单 5551 只`。

本轮**未做**的窗口级核对（如实记下）：待处理批次翻页与「载入交接」仍无法用 UIA 驱动（React 文本输入与多页列表），只做了纯函数与渲染夹具级验证。
### 2026-11-11 第七轮复审（Standards + Spec）后的修补（插件 0.3.6）

按第七轮两轴报告逐项修补。最严重的是「`legacy_batch_id` 用了错误公式、回归用例自证」，以及「整帧仍可能超 1 MiB」「总量在读完暂存之后才检查」。

1. **旧批次身份按真正的老公式重算**（Standards 4 / Spec 未达成 1，P1）：`legacy_batch_ids()` 用单层 `sha256(payload)` 拼 `kind\0name\0摘要`，再 `sha256(requestId\0指纹\0序号)[:32]`；两种正文优先级（0.3.1 的 `content→text`、0.3.2 起的 `text→content→queryText`）各算一次并去重，`legacy_rejected_id()` 覆盖「连来源都没建起来」的旧批次，`json.dumps` 补 `ensure_ascii=False`（中文文件名才认得出来）。回归改成**手写旧公式**：`test_a_submit_from_the_previous_version_is_not_published_twice`、`test_a_rejected_submit_from_the_previous_version_keeps_its_identity`。
2. **升级前登记的请求还能原样重放**（Spec 一·1 末段）：`reserve_request(accepted=…)` 接受旧形态指纹；`_legacy_fingerprints()` 只在「所有来源都没带解析参数」时才给旧形态，带选表/选列/补码的请求仍按新指纹判，不会把「换工作表也能重放」重新打开。回归：`test_requests_registered_by_the_previous_version_still_replay`。
3. **总量在读取之前就判**（Standards 6 / Spec 未达成 2）：`_source_size()` 按声明估算（暂存 `stat`、base64 按 `len//4*3+2`、文本按 UTF-8 长度、补码累加），先算总和再 `_prepare_source`；暂存文件不存在时抛 `staging-missing` 而不是 `FileNotFoundError`。回归：`test_too_many_sources_or_bytes_are_refused_before_parsing`。**0.3.7 修正**：求和走 `_safe_source_size()`，量不出来的来源按 0 计——它随后在自己的批次里报 `staging-missing`，不再把整次提交带走。
4. **解析移出写事务**（Standards 3 行为面）：`_PreparedSource` 带 `outcome`，`parse_outcome` 在 `_prepare_source` 里、事务外算完；`_submit_one` 只落库。
5. **整帧预算**（Standards 5 / Spec 部分达成）：`_clip_selection` 收紧到选项 20 项、`label`/`detail` 各 24 字符、预览 3 行×8 列、单元格 24。**0.3.7 修正**：`value` 只截到 64 而不是 24——XLSX 工作表名最长 31 字符、面板会原样发回当作 `sheet`，截短会让确认永远失败。回归：`test_workbench_with_many_pending_selections_stays_within_a_frame`（50 个待选批次 × 50 长选项 + 预览 → 整帧 < `MAX_FRAME_BYTES`）。
6. **面板翻页**（Spec 部分达成）：新增纯函数 `pendingBack`/`pendingNext`/`clampPendingOffset`——上一页按整页退（末页不满时不再退进上一页中间）、下一页到边界停、总数变小把起点夹回最后一页；换范围/换组/换排序都 `setPendingOffset(0)`。回归：`tests/client-render.test.ts` 的「待处理翻页」用例。**0.3.7 修正**：`workbenchSeq` 改在 `await` 之前取号（原来取在响应之后，比较恒真，守卫等于没有）；这四个回调不再自己 `loadWorkbench`，交给 `refreshAll` 的依赖重取，一次交互只发一个请求。
7. **说明文字与实现对齐**（Standards 1）：`docs/development.md` 的确认流程改成「选择只落 `source_meta`、原件只读、确认/重试不再改写文件」；补「两层指纹各管一件事」「旧形态只对无解析参数的来源生效」「选择项 20 项、预览 3×8」。
8. 维护性：`batch_stocks` 改 SQL `LIMIT/OFFSET`（不再全量取回再切片），`count_batch_stocks` 单独计数；`completeness`/`confirm_batch`/`retry_batch` 的 `get_batch` 改 `include_stocks=False`；`_apply_selection` 用 `strict` 参数替掉「按命令名分支」；`MAX_BATCH_STOCKS` 挪到默认参数可见的位置。

验证：`python -m unittest discover -s python/tests` **Ran 147 tests, OK**；`pnpm run typecheck` 通过；`pnpm test` **53 pass / 0 fail**。
- `pnpm run host:verify` **全部核对通过（exit 0）**：两轮（启用 / 重新启用）都走完暂存上传与发布、committed → replayed → 换内容 409、回执读回、worker 单实例与锁、带 cookie 页面 200、headless Edge 点侧栏与「执行一次测试调用」、页面无未捕获异常、停用后 404、退出后 worker 随之退出且无残留。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：asar 内宿主版本一致、独立 Home/Profile/venv、status 200、committed → replayed → 回执、面板产物随包装入、退出后 worker（pid 37052）随之退出、`dsh://` 未被改写。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.3.6.tgz` → `application:"applied"`、`version:"0.3.6"`（pnpm `0.3.5 + 0.3.6`）；`panel-text.ps1 -Reload` 抓到 55 行真实数据：`插件 0.3.6`、`Worker ready · pid 34292`、`导入 最近 3 个来源`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`（来源三条、历史 selected → later → observed）、`观察列表共 3 只`、`证券名单 5551 只`。

本轮**未做**的窗口级核对（如实记下）：待处理批次翻页（含 50 条以上与越界夹回）与「载入交接」仍无法用 UIA 驱动（React 文本输入与长列表），只有纯函数与渲染夹具级验证。
### 2026-11-11 第八轮 Standards 复审后的修补（插件 0.3.7）

第八轮 Standards 报告（对象 0.3.6）指出：`_source_size` 在求和时抛 `staging-missing` 会把整次提交带走（与「一个来源失败不影响别人」相反）；另外三条新风险——选择项的 `value` 被截到 24 会让 25–31 字符的工作表名永远确认不了、`workbenchSeq` 取号在 `await` 之后等于没有守卫、`get_batch` 仍留着 `include_stocks=True` 默认。

1. **量不出体积的来源按 0 计**：新增 `_safe_source_size()`，`_import_submit` 的求和使用它；该来源随后在自己的批次里报 `staging-missing`，同一次提交的其它来源照常发布。回归 `test_a_missing_staging_file_only_rejects_its_own_source`（3 个来源、中间那个暂存缺失 → `["published","rejected","published"]`、`failedSources` 长度 1、回执仍是 `committed`）。
2. **选择项的 `value` 不再截短**：`_clip_selection` 只截到 64（XLSX 工作表名最长 31，面板原样发回当 `sheet`）；`docs/development.md` 的截断说明同步。
3. **翻页守卫与请求数**：`workbenchSeq` 改在 `await` 之前取号；`onScope`/`onGroup`/`onPage`/`onPendingPage`/`onView` 不再各自 `loadWorkbench`，只改状态、交给 `refreshAll` 的依赖重取（一次交互一个请求）；明细分页统一 `STOCK_PAGE` 常量，空页的范围文案用 `Math.min` 收口，不再出现「第 101–100 行」。
4. **旧身份兼容补齐**：新增 `legacy_source_digest()`（0.3.4 的 `source_fingerprint` 形态：kind + 名称 + 载荷摘要），`_legacy_fingerprints()` 改用它——之前拿新版 `content_digest` 当旧指纹，旧登记行永远对不上；`_legacy_content_payload` 的 0.3.0 分支按 `is None` 判断（`content=b""` 且带 text 时旧版用的是空字节）。回归 `test_requests_registered_by_the_previous_version_still_replay` 改为**手写旧公式**，并断言「带 `codeColumn` 重放 → `request-conflict`」。
5. 维护性：`_PreparedSource` 删掉没有读者的 `size`；删掉无调用者的 `legacy_batch_id()`；`get_batch(..., include_stocks=False)` 改默认值；确认/重试拒绝 `name`/`queryText`（名字与链接口径属于原件身份，改了会与 `.src` 分叉）。

验证：`pnpm run typecheck` 通过；`pnpm test` **53 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 148 tests, OK**；`pnpm run pack:plugin` **0.3.7（32 个文件）**。
- `pnpm run host:verify` **全部核对通过（exit 0）**：两轮启用/重新启用都走完暂存上传与发布、committed → replayed → 换内容 409、回执读回、单 worker 与锁、带 cookie 页面 200、headless Edge 点侧栏 + `面板显示了一次真实调用的结果（上次调用 17:48:46 · 测试调用 · requestId 98fd4303-8b63-4c01-af8c-f2e2cb86c3ea · 回执 committed · 回显「来自工作台的一次真实调用」）`、`页面没有未捕获异常`、退出后无残留。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：asar 版本一致、独立 Home/Profile/venv、status 200、committed → replayed → 回执、面板产物随包装入、退出后 worker（pid 2428）随之退出、`dsh://` 未被改写。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.3.7.tgz` → `application:"applied"`、`version:"0.3.7"`（pnpm `0.3.6 + 0.3.7`）；`panel-text.ps1 -Reload` 抓到 55 行真实数据：`插件 0.3.7`、`Worker ready · pid 452`、`导入 最近 3 个来源`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`（来源三条、历史 selected → later → observed）、`观察列表共 3 只`、`证券名单 5551 只`。

本轮**未做**：窗口级点「上一页/下一页待处理」与「载入交接」（UIA 驱动不了长列表与 React 文本输入），只有纯函数与渲染夹具级验证；`_clip_selection` 的整帧预算仍按常数估算，没有逐字节断言。
### 2026-11-11 第九轮 Spec 复审后的修补（插件 0.3.8）

第九轮 Spec 报告（对象 0.3.6）指出两处未达成：`option.value` 被截到 24 会让 25–31 字符的工作表名永远确认不了、`options[:20]` 把第 21 个以后的对象从面板删掉；另有链接来源旧行重放、`candidate.detail` 未限条数、注释与工单措辞不实。

1. **`value` 是回传字段，不再截断**：`_clip_selection` 只截 `label`/`detail`（各 24 字符），`value` 原样保留（工作表名、列号原封不动）。回归 `test_sheet_names_survive_clipping_and_options_report_their_total`（31 字符表名出现在选项里，并用它确认成功）。
2. **选项上限提到 100 并给出总数**：`MAX_SELECTION_OPTIONS = 100`，选择结构新增 `optionTotal`；面板在 `optionTotal > options.length` 时说明「共有 N 个可选对象，这里只列出前 M 个」。`docs/development.md:118` 同步。
3. **链接来源旧行可以重放**：`_legacy_fingerprints` 只在 `queryText` 与 content/text 并存（此时它是筛选条件）才算解析参数；链接来源的正文就是 `queryText`，旧指纹对它是内容完备的。回归 `test_a_link_request_registered_by_the_previous_version_still_replays`（手写旧公式，未补码的链接请求次日重放仍是原导入日）。
4. **旧批次身份的注释与实现一致**：`legacy_batch_ids` 只覆盖 0.3.0/0.3.1 的 content-first 与两种 `is None` 语义（0.3.2 起批次身份已与内容无关），docstring 不再声称 0.3.2 用 text-first。
5. **候选详情有界**：来源与历史各 200 条（`MAX_DETAIL_ITEMS`）、笔记 50 条（`MAX_DETAIL_NOTES`），历史取最近 200 条后按时间正序显示。回归 `test_a_long_running_candidate_detail_stays_within_a_frame`（3 次导入 + 55 条笔记 → 详情 < 256 KiB、条数在上限内）。
6. **空页文案**：`pendingHint` 在当页为空时不再写「第 101–100 个」，改成「共 N 个，正在看第 X 个之前的位置」；用例补 `pendingHint(20, 0, 100)`。

验证：`pnpm run typecheck` 通过；`pnpm test` **53 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 151 tests, OK**；`pnpm run pack:plugin` **0.3.8（32 个文件）**。
- `pnpm run host:verify` **全部核对通过（exit 0）**；`pnpm run desktop:verify` **桌面端核对通过（exit 0）**（退出后 worker pid 11864 随之退出、`dsh://` 未改写）。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.3.8.tgz` → `version:"0.3.8"`（pnpm `0.3.7 + 0.3.8`）；`panel-text.ps1 -Reload` 55 行真实数据：`插件 0.3.8`、`Worker ready · pid 25816`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`、`观察列表共 3 只`、`证券名单 5551 只`。

本轮**未做**：21+ 工作表或 100+ 选项的真实工作簿只在合成数据里验过（`test_sheet_names_survive_clipping_and_options_report_their_total` 用 31 张表），没有在桌面窗口里点过多工作表确认；`candidate.detail` 的整帧只有 55 条笔记的样本。
### 2026-11-11 第十轮复审（Standards + Spec）后的修补（插件 0.3.9）

第十轮报告（范围 `42f4b38...083b4fa`、插件 0.3.8）最严重的一条是「中断后仍能用原 requestId 替换 CSV 文件内容并发布另一只股票」，另有一组续跑与帧上限问题。逐项修补：

1. **一个 requestId 只属于一条命令**（Standards 1）：`Core.execute` 在算完内容指纹后调 `_assert_request_owner`，`import_requests.command` 非空且不等于本次命令名时抛 `request-conflict`（消息点明原命令）。导入中断后 `smoke.echo` 再也借不走这个 id，原导入仍可续跑。回归 `test_an_unfinished_import_cannot_be_claimed_by_another_command`。
2. **指纹与解析读同一份内容**（Standards 3 / Spec 1）：`import_service._payload` 改为「有非空文件字节就看文件字节」（解析器对 csv/xlsx 只读 `content`），`content_digest` 与请求指纹都走它。保留 `text` 换掉文件字节现在会 `request-conflict`。回归 `test_file_bytes_are_what_the_request_fingerprint_covers`。
3. **0.3.4 旧指纹按真实公式兼容**（Standards 2）：`legacy_source_digest` 改为 `sha256(kind + "\0" + sha256(payload))`（不含名称），正文优先级按版本各算一遍（0.3.0/0.3.1 content 优先、只判 `is None`；0.3.2 起 text 优先），`_legacy_fingerprints` 两种都接受；`legacy_rejected_id` 用 `ensure_ascii=False` 复现旧身份。回归改为手写旧公式（不再用被测函数自证）。
4. **暂存过期不挡原样续跑**（Standards 4 / Spec 3）：`_prepare_source` 在 `staging-missing` 且按批次身份查到既存批次时走 `replay` 分支——不读暂存、指纹用已存的 `contentDigest` 重建、导入日沿用旧批次。回归 `test_staging_expiry_does_not_block_replaying_a_published_source`（删回执 + 删暂存 → 原样重放仍成功，batchId 与 importDate 不变）。
5. **提交结果与回执也进得了 1 MiB**（Standards 5 / Spec 2）：`_clip_selection` 加 2 KiB 整段预算（超了先减预览、再减半选项，最少留 5 条）并保留 `optionTotal`。实测 50 来源宽表提交：**135 901 字节**（原 1.12 MB）、回执 135 847、工作台 161 121；新增回归 `test_a_fifty_source_submit_response_stays_within_a_frame`。
6. **浏览位置重试不换身份**（Standards 6 / Spec 6）：面板把位置写入抽成 `recordViewPosition(candidateId, requestId)`；失败先按同一 requestId 查回执，查不到才报错并给「重试记下位置」按钮，按钮沿用原 requestId。
7. **旧页状态请求不再覆盖新页**（Standards 7）：`refreshAll` 在发起 `/status` 之前取 `workbenchSeq`，返回后发现已被更新请求超过就直接放弃后续列表读取。
8. **第 101 张表也能确认**（Spec 4）：选表区新增「直接输入工作表名」输入框（选项被预算裁剪时照样能确认原名）。
9. **更早的笔记可达**（Spec 5）：`notes_of` 加 `offset`、`count_notes`；`candidate_detail` 返回 `noteTotal`/`notesOffset`、一页 20 条；路由透传 `notesOffset`；面板显示「共 N 篇，正在看第 x–y 篇」并给「更早的笔记/更新的笔记」。回归 `test_older_notes_stay_reachable_by_offset`。
10. **维护性**：删掉 `candidate_service` 里重复声明的两个详情上限常量；`applyPaging` 简化成只传参数名（查询名与 input 名一致，不再维护同名字段映射）。

验证：`pnpm run typecheck` 通过；`pnpm test` **53 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 156 tests, OK**；`pnpm run pack:plugin` **0.3.9（32 个文件）**。`host:verify` / `desktop:verify` 与日用实例安装结果见下。

本轮**未做**：选表输入框、「更早的笔记」「重试记下位置」三个按钮都只有渲染夹具与纯函数级验证，没有在桌面窗口里实际点击（UIA 驱动不了 React 文本输入）；50 来源的提交响应是在临时 Core 里量的，没有经过 worker 帧编码再走一遍宿主。

- `pnpm run host:verify` **全部核对通过（exit 0）**：启用与重新启用两轮都走通 50 KB CSV 暂存上传 → published、面板调用结果显示 `上次调用 19:23:42 · 测试调用 · requestId a0a49e36-6903-43e9-b426-5a46ad9d87e7 · 回执 committed`、页面无未捕获异常、退出后 worker（pid 39900）随之退出、无残留受管进程；上一轮的隔离浏览器目录 `EPERM` 未复现。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：宿主进程就是本次启动的进程（pid 16244）、committed → replayed、worker pid 40252 随宿主退出、`dsh://` 关联未被改写。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.3.9.tgz` → `version:"0.3.9"`（pnpm `0.3.8 + 0.3.9`）；`panel-text.ps1 -Reload` 55 行真实数据：`插件 0.3.9`、`Worker ready · pid 24084`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`（来源三条、历史 selected → later → observed）、`观察列表共 3 只`、`证券名单 5551 只`。

### 2026-11-11 第十一轮复审（Standards + Spec）后的修补（插件 0.4.0）

第十一轮报告（范围 `083b4fa...d28235b`、插件 0.3.9）确认上轮普通 CSV 换字节已经拦住，但「零字节 CSV 同时带 `text`」还能换内容；另有一组升级续跑、帧上限与面板交互问题。逐项修补：

1. **空文件也算文件**（Standards 1 / Spec 1）：`import_service._payload` 改成按格式取正文——`csv`/`xlsx` 只看 `content`（零字节也算文件，不能因为空串是假值就回落到 `text`），`text` 有文件读文件、否则读 `text`，`link` 读 `text`；解析器怎么读，指纹就怎么读。回归 `test_replacing_an_empty_file_cannot_reuse_the_request`（空 CSV + `text`，把文件换成同一份 `text` → `request-conflict`，批次仍 1 条）。
2. **升级前的空命令行也算导入认领**（Standards 2 / Spec 2）：`_assert_request_owner` 把 `command=''` 的旧行按 `import.submit` 认领，`smoke.echo` 再也借不走中断导入的 id。回归 `test_a_legacy_import_request_keeps_its_id_from_other_commands`。
3. **0.3.5–0.3.9 的旧形态也接得上**（Standards 3 / Spec 2）：`_legacy_fingerprints` 对两种正文优先级各算一遍「操作者 + 命令名 + 每个来源的正文与解析参数」；v5 及以前不含操作者/参数的形态只在「这批来源没有任何解析参数」时接受。任一来源同时带非空 `content` 与 `text` 时旧形态一律不认——两种优先级会得出不同指纹，认旧形态等于允许保留 `text` 换文件。回归 `test_a_mixed_source_submit_from_the_previous_version_still_replays`。
4. **暂存清理不挡续跑，也不再放过改格式**（Standards 4 / Spec 3）：`import_requests` 新增 `declared`（操作者 + 每个来源首次受理时的指纹），未落库来源暂存过期时按它核对并记成「没有原件的被拒批次」；已落库来源回放时核对这次声明的 `kind` 与批次记录一致，SQL 改 XLSX 直接 `request-conflict`。回归 `test_staging_expiry_on_an_unrecorded_source_still_replays_the_request`、`test_staging_expiry_cannot_switch_the_format_or_the_reference`。
5. **选择摘要减到零也不超预算**（Standards 5 / Spec 4）：`_clip_selection` 的收缩循环可以一路把选项减到 0、提示压到 20 字符，直到整段 JSON ≤ 2 KiB；被拒批次的 `kind` 截到 40、名称截到 200。回归 `test_a_selection_with_many_long_options_stays_within_its_budget`、`test_a_rejected_source_with_a_long_kind_stays_within_a_frame`。
6. **候选详情有界**（Standards 6）：来源 `sourceKind` 40/`sourceName` 120、历史 `detail` 200。回归 `test_a_candidate_detail_with_long_records_stays_within_a_frame`（300 条来源 + 300 条长历史的帧 < 1 MiB）。
7. **位置重试不再覆盖最新位置**（Standards 7 / Spec 6）：`recordViewPosition` 先按明确 4xx 与 `not-ready`(503) / 结果未知分类（明确失败不查回执、不留重试，错误里带 `requestId`），结果未知才查回执；只有这一只仍是当前详情时才留「重试记下位置」，用户已经翻到 B 时 A 的迟到失败只报「不再自动重试」。
8. **超大分页起点报错而不是崩溃**（Standards 8）：`core.MAX_OFFSET = 1_000_000`，`notesOffset`/批次 `offset`/工作台 `offset`/`pendingOffset` 越界即 `invalid-input`。回归 `test_oversized_page_offsets_are_refused_instead_of_crashing`。
9. **被裁剪的列也能确认**（Spec 5）：待选列同样渲染输入框（校验 `/^\d+$/`），宽表第 60 列直接填列号即可；提示改成「直接在下面输入列号」。
10. **维护性**（两条判断）：来源参数的四段校验抽成 `_selection_params`（回放与确认共用）；位置写入改调模块级 `lookupReceipt`，不再各写一份回执查询，明确失败的分类与 `run` 完全一致（`status < 500 || code ==='not-ready'`）。

验证：`pnpm run typecheck` 通过；`pnpm test` **54 pass / 0 fail**；`python -m unittest discover -s python/tests` **Ran 165 tests, OK**；`pnpm run pack:plugin` **0.4.0（32 个文件）**。`host:verify` / `desktop:verify` 与日用实例安装结果见下。

本轮**未做**：待选列输入框只有渲染夹具验证，没有在桌面窗口里实际输入列号确认；`declared` 只在合成数据里验过（真实 0.3.4 库的升级重放仍只有手工插行的等价用例）。

- `pnpm run host:verify` **全部核对通过（exit 0）**：启用与重新启用两轮都走通 50 KB CSV 暂存上传 → published（1000 行）、`同一 requestId 换内容被拒（HTTP 409）`、面板调用结果显示 `上次调用 20:27:12 / 20:27:41 · 测试调用 · requestId 4ada7c00-… / 7f47df08-… · 回执 committed`、页面无未捕获异常、退出后 worker（pid 34384 / 36156）随之退出、无残留受管进程。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：宿主进程就是本次启动的进程（pid 6492）、committed → replayed、`Web 面板产物随插件装入桌面 profile`、worker pid 21996 随宿主退出、`dsh://` 关联未被改写。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.4.0.tgz` → `version:"0.4.0"`（pnpm `0.3.9 + 0.4.0`）；`panel-text.ps1 -Reload` 55 行真实数据：`插件 0.4.0`、`Worker ready · pid 27420`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`（来源三条、历史 selected → later → observed）、`观察列表共 3 只`、`证券名单 5551 只`。

### 2026-11-11 第十一轮复审的二次修补（插件 0.4.1）

第十一轮的两份只读复审（Standards / Spec）在 0.4.0 上又找到三处硬伤，均已修：

1. **中断在「被拒批次之后、回执之前」也能续跑**（Standards P1）：`import_requests.declared` 从「一次提交一个哈希」改成 `{actor, digests}`——操作者与每个来源首次受理时的指纹。重放时若整次指纹对不上，就逐来源核对：操作者必须相同、读得到的来源必须逐个相同、读不到（`staging-missing`）的跳过。这样既不会因为某个来源暂存过期整次失败，也不能借缺失来源换掉别的来源。回归 `test_a_rejected_batch_before_the_receipt_does_not_block_the_replay`（第二个来源当场缺暂存、被拒批次已落库，删回执后重放仍 committed、批次身份不变）、`test_request_identity_covers_the_actor`（换操作者重放 → `request-conflict`）。
2. **一个来源暂存过期时，别的来源不能换字节**（Standards P2）：同上逐来源核对；回归 `test_a_live_staging_source_cannot_be_swapped_when_another_source_expired`（第二条仍在暂存的来源换掉字节 → `request-conflict`）。
3. **位置写入的失败分类与 `run` 对齐**（Standards P3 / Spec S7）：`recordViewPosition` 的明确失败判据改成 `api.status < 500 || api.code === 'not-ready'`（`not-ready` 是 503，原来的 `code !== 'not-ready'` 不可达）；明确失败不查回执、清掉同一候选的旧重试、错误里带 `requestId`；成功分支只清同一候选的重试（A 的成功不再清掉 B 的入口）；「重试记下位置」在 `loadDetail` 失败时仍显示（判据用 `detail?.candidateId ?? selectedId.current`）。
4. **回归加强**：`test_a_rejected_source_with_a_long_kind_stays_within_a_frame` 现在断言 `sourceKind` 真的以「…（已截断）」结尾且长度恰为 40+后缀（原来不裁也能过）；`test_oversized_page_offsets_are_refused_instead_of_crashing` 加 `MAX_OFFSET` 接受、`MAX_OFFSET + 1` 拒绝的边界；`test_a_selection_with_many_long_options_stays_within_its_budget` 加 `value` 超 120 被截、选项可减到 0 的断言。
5. **文档更正**：`docs/development.md` 的 `declared` 语义（操作者 + 逐来源指纹，不是「不读正文的声明哈希」）、v5 接受条件（只排除 `sheet`/`codeColumn`/`codes`；链接来源的 `queryText` 就是正文）、「已落库来源在重放时先读原件、读不到才按批次回放」、位置写入的 `not-ready` 分类；`docs/testing-and-recovery.md` 的轮次编号（第九轮 → 第十一轮）与新增回归名。

验证：`pnpm run typecheck` 通过；`pnpm test` **54 pass**；`python -m unittest discover -s python/tests` **Ran 169 tests, OK**。

- `pnpm run typecheck` 通过；`pnpm test` **54 pass**；`python -m unittest discover -s python/tests` **Ran 169 tests, OK**；`pnpm run pack:plugin` **0.4.1（32 个文件）**。
- `pnpm run host:verify` **全部核对通过（exit 0）**：两轮都走通「50 KB CSV 暂存上传 → published（1000 行）」「同一 requestId 换内容被拒（HTTP 409）」、面板 `上次调用 20:51:37 · requestId 6c198168-… · 回执 committed`、无未捕获异常、worker（pid 38268）随宿主退出、无残留。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：宿主 pid 1128、committed → replayed、worker pid 37168 随宿主退出、`dsh://` 关联未被改写。
- Spec 复核（子代理 `ebb55e7f`，对 `d28235b..8f411ec`）补的两项：`test_a_rejected_batch_before_the_receipt_does_not_block_the_replay` 增断言 `replay.result.importDate == first.result.importDate`（导入日只在首次受理时固定）；新增 `test_a_request_row_written_before_0_4_1_still_replays`（把 `declared` 改回 0.4.0 的单哈希形态后原样重放仍 committed、batchId 与导入日不变）。Python 现为 **170 tests OK**。

### 已知限制（0.4.1 收尾时留档）
- 浏览位置有一个**迟到成功**的竞态：A 的 `candidate.view` 在客户端已经打开 B 之后才成功返回，服务端已把 `classification_state.current_candidate_id` 写成 A；面板下一次打开会回到 A。失败的迟到请求已经按「同一候选才清重试」处理，成功的这条只保证不显示误导提示，没有回写 B（再写一次要绕开同一套回执流程，权衡后没做）。`docs/development.md:117` 只承诺「明确失败不留重试」。
- 0.4.0 的 `import_requests.declared` 是单个请求哈希，0.4.1 的逐来源核对对这类行不可用：原样重放仍能认出（整次指纹相等），只有「同 requestId 改内容」时才回落到整次比较。没有回填，也没有 0.4.0 库的迁移用例（上面新增的用例是合成行）。
- 日用实例：`set_bundle {enabled:false}` → `install_bundle .../dailyscreen-plugin-0.4.1.tgz` → `version:"0.4.1"`（pnpm `0.4.0 + 0.4.1`）；`panel-text.ps1 -Reload` 55 行：`插件 0.4.1`、`Worker ready · pid 7392`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`、`观察列表共 3 只`、`证券名单 5551 只`。

### 2026-11-11 第十一轮复审的第三轮修补（插件 0.4.2）

0.4.1 的只读复核（Standards `4c2534af`）在逐来源身份这道门上又找到一处 0.4.1 自己引入的回归，连同客户端迟到的竞态与测试自证一并修掉：

1. **被拒批次之后的第二次续跑不再永久冲突**（Standards P2，真回归）：读不到正文的来源在第一次重放里落成「没有原件的被拒批次」后，第二次重放的指纹仍是声明形态；0.4.1 的 `unread` 只在 `error` 非空时收集，重放走 `replay` 分支后 `error` 为空，这个来源就不再被跳过，而 `declared` 里存的是内容指纹 → `request-conflict`，请求从此不可续跑。修法：`_PreparedSource` 增 `opaque`（指纹只覆盖声明字段），`replay` 分支按 `rejected_raw` 与构造失败分支一样置真；`unread` 改为按 `opaque` 收集。回归 `test_a_second_resume_after_a_rejected_batch_still_works`（删两条批次 + 删第一条暂存 → 重放 #1 得 rejected/published，再删回执 → 重放 #2 仍 committed、批次身份与导入日不变）。**实证**：把 `unread` 临时改回 `()`，这条用例报 `requestId='imp-twice' 已经用于另一份提交内容`；恢复后通过。
2. **0.4.0 的 `declared` 旧格式**（Standards P2）：那片单哈希行不再有机会回填逐来源记录，`declared_record` 的 docstring 改成如实说明「认不出就按没有逐来源记录处理，只有整次指纹相等才放行」；`test_a_request_row_written_before_0_4_1_still_replays` 继续锁住「原样重放能认」这一条。暂存过期后的续跑对这类行仍会冲突，留在「已知限制」。
3. **测试不再自证**（Standards P3）：把「暂存过期时别的来源不能换字节」拆成两条——已落库来源走 `_submit_one` 的既有批次比对（`test_a_live_staging_source_cannot_be_swapped_when_another_source_expired`，docstring 写明这一点），两条批次都还没落库时走 `reserve_request` 的逐来源比对（新增 `test_a_live_source_without_a_batch_cannot_be_swapped_when_another_expired`，并断言换过的内容没有先发布出去）。
4. **位置写入的迟到竞态**（Standards P3）：新增 `viewGen`（每次 `openCandidate` 换一代），`recordViewPosition` 在发起时取走那一代——迟到的成功只清同 `requestId` 的提示，迟到的明确失败只在仍是那一代时改错误，迟到的未知结果既不留重试也不弹全局错误；清重试一律按 `requestId`（不再按候选）。`loadDetail` 切到另一只时先清掉旧详情，B 的详情读取失败不会因为「详情还是 A」把 B 的重试入口藏掉。`isExplicitFailure` 抽成模块级共用判据（`status < 500 || code === 'not-ready'`），`run` 与位置写入同一条口径。
5. **文档更正**（Standards P3）：`docs/development.md` 第 95 行把「两份整次提交的指纹」改成「通用回执指纹 + `import_requests` 请求指纹 + `declared` 逐来源记录」；第 117 行补 `viewGen` 三代守卫与「切详情先清旧详情」；`docs/testing-and-recovery.md` 的 live-swap 描述改成「另一个已落库的来源」并补两个新用例名。

验证：`pnpm run typecheck` 通过；`pnpm test` **55 pass**（新增 `isExplicitFailure` 的分类用例）；`python -m unittest discover -s python/tests` **Ran 172 tests, OK**。
### 2026-11-11 第十一轮复审的第四轮修补（插件 0.4.3）

0.4.2 的只读复核（Spec `9067b306`）在「暂存过期 + 改格式」这条上找到一个 0.4.2 自己引入的回归：`opaque` 分支把「任何构造失败 + 已有批次」都当成「可以按声明回放」，于是把已发布的 CSV 声明成 `pdf` 重放会被静默放过（实测 committed，而不是 409）。同时它指出旧版本行在暂存清理后的续跑与文档不符。本轮修掉：

1. **只允许「没有原件的被拒批次」按声明回放**：`import_service.replayable_rejection(batch)` 定义这条边界（`rejected` 且 `sourceRef == ""`）。`_prepare_source` 查到既有批次后，非这类批次且错误不是 `staging-missing` 时直接 `request-conflict`（「这次无法按声明的格式构造来源（…），不能视为同一次提交」）；`_submit_one` 的构造失败分支同样只对这类批次回放，其余抛冲突（第二道防线）。回归 `test_a_recorded_source_cannot_switch_to_an_unsupported_format`（发布 CSV → 删回执与暂存 → 用 `kind:"pdf"` 重放 → `request-conflict`，批次 `sourceKind` 仍是 `csv`）。**实证**：把 `replayable_rejection` 临时改成恒真，这条用例报 `CoreError not raised`。
2. **旧版本行在暂存清理后仍能续跑**（Spec 第 2 项）：正文读不到时，`_legacy_fingerprints` 不再对 `source is None` 的来源退回 `_raw_digest`，而是用批次里的 `contentDigest` 复原旧形态——0.3.5–0.3.9 的「内容 + 解析参数」、0.3.4 的单层内容摘要都算；解析参数是否存在也从 `_selection_params(raw)` 判断，不因为读不到正文就把 v5 形态放给一个声明了 `sheet` 的请求。回归 `test_a_0_3_4_request_with_missing_staging_still_replays`（0.3.4 形态指纹 + 删回执与暂存 → 重放 committed、批次与导入日不变）、`test_a_0_4_0_request_with_missing_staging_still_replays`（0.4.0 单哈希 `declared` 同样能续跑——`_replay_digest` 把正文摘要读回来，整次指纹重算与登记时相同）。**实证**：把 `contentDigest` 回读临时改成空串，0.3.4 用例报 `requestId='imp-old-034' 已经用于另一份提交内容`。
3. **文档**：`docs/development.md` 第 113 行补「只有没有原件的被拒批次可以按声明回放」与旧版本指纹从批次回读正文摘要；`docs/testing-and-recovery.md` 的第十一轮行补两条新用例名。
4. **Standards 复核 `71e45b39` 的三条 P3**：①改格式回放（已由 1 修好）；②浏览位置的明确 4xx 原先只在成功分支清重试，被拒的 id 会一直挂着「用原 id 重试」——现在明确失败分支按 `requestId` 先清掉（gen 检查之前，因为 id 已经被拒），成功分支改按候选清（位置已经写进这一只），`openCandidate` 的详情读取失败也加了 `selectedId` 守卫；③批次没有 `contentDigest`（schema 5 之前的行）时 `_replay_digest` 只能用声明字段顶替指纹，此时同样标 `opaque`，否则登记时记下的内容摘要会让请求第二次续跑就永久冲突。回归 `test_a_batch_without_a_content_digest_still_replays`（清空批次 `content_digest`、删回执与暂存 → 重放 committed）。**实证**：把 `opaque = rejected_raw or not contentDigest` 临时改回 `opaque = rejected_raw`，这条用例报 `requestId='imp-opaque-batch' 已经用于另一份提交内容`。
5. 复核提到的判断项：`test_a_live_staging_source_cannot_be_swapped_when_another_source_expired` 的 docstring 与 `docs/testing-and-recovery.md` 原先都说冲突来自 `_submit_one` 的既有批次比对，实际由 `reserve_request` 的逐来源比对先给出——两处已改；`run` 里 `api !== null && isExplicitFailure(api)` 的冗余判空去掉，`isExplicitFailure` 改成类型谓词（`api is { status; code }`），分类与收窄都用它。
6. 仍留档的残留（未改）：合法客户端建足够多观察组时 `list_groups`/`groupIds` 没有条数上限；`_clip_selection` 只收缩已知字段、未知的额外键不参与预算；51 篇笔记只有 offset 路径、没有单独用例；浏览位置仍有「迟到成功」不回写 B 的已知限制；重试清理只有代码路径、没有交互级用例。

验证：`pnpm run typecheck` 通过；`pnpm test` **55 pass**；`python -m unittest discover -s python/tests` **Ran 176 tests, OK**。
### 2026-11-11 第十一轮复审的第五轮修补（插件 0.4.4）

第五轮只读复审（范围 `d28235b...5933286`，插件 0.4.3）确认上一轮「空 CSV 换成有数据」已经拦住，但反向替换还有两条 P1；同时指出混合链接补码回归、0.4.0 首批未落库的续跑退化、旧回执清掉新重试入口，以及两处维护性判断。逐项处理：

1. **未落库来源不能再被改成失败批次**（Standards 1 / Spec 2，P1）：`import_requests.declared` 增 `raw`——每个来源首次受理时「声明字段」的摘要。重放时读得到正文的来源比内容指纹，读不到正文的来源比声明摘要；把仍有效的来源改成 `pdf`、或换一个无关的缺失暂存引用都会让声明摘要变化 → `request-conflict`，不会再先落一个失败批次占掉原请求的回执。0.4.1–0.4.3 的行没有 `raw`，只有当初也读不到正文（记下的内容摘要就是声明摘要）时才可能核对；升级前读得到、升级后过期的来源会按冲突处理（见本轮已知限制）。回归：`test_an_unrecorded_source_cannot_be_turned_into_a_rejection`、`test_an_unrecorded_source_cannot_be_swapped_for_a_missing_staging_reference`（修复前都 `committed`，真正的原样续跑随后 409）。
2. **旧指纹兼容只在正文选择没有歧义时生效**（Standards 2 / Spec 1，P1）：`legacy_payload_matches()` 要求旧版（先 `text`）与当前版本挑中同一份字节；`_legacy_fingerprints` 与 `matches_recorded_content()` 共用这条规则。零字节文件 `b""` 也算文件，不会因为假值回落到 `text`；非空 CSV 换成零字节文件 + 原正文不再能匹配当前登记。回归：`test_a_csv_cannot_be_replaced_by_an_empty_file_and_its_text`、`test_an_empty_file_cannot_ride_the_legacy_text_fingerprint`（修复前都是 `committed/empty`）。
3. **混合链接补码可确认**（Standards 3 / Spec 3，P2）：`save_source` 保存的字节改成 `_payload`——与登记指纹、解析器读的同一份。链接来源同时带 `text` 与文件字节时不再「指纹看文本、原件存文件」，补码确认不会 `source-mismatch`。回归：`test_a_mixed_link_source_can_be_confirmed_with_codes`（修复前报 `source-mismatch`）。
4. **0.4.0 首批未落库的续跑不再退化**（Standards 4，P2）：0.4.0 的 `declared` 是整次请求声明字段的单个哈希；正文读不到时当前整次指纹正好等于它，`reserve_request` 按这条放行，其余来源照旧各落一个没有原件的被拒批次并写回执；声明字段变了仍冲突。回归：`test_a_0_4_0_request_without_a_committed_batch_still_replays`（修复前 `request-conflict`）。
5. **旧回执不再清掉当前操作的重试入口**（Spec 4，P2）：`shouldClearViewRetry()` 要求「仍属于发起时那一代 + 同一只股票」才清「重试记下位置」。打开 A → B → 再打开 A，最后一次 A 失败后，第一次 A 的迟到成功不再把新入口清掉。回归：`tests/client-render.test.ts` 的 `shouldClearViewRetry` 用例（纯函数；交互级仍未驱动，见已知限制）。
6. **维护性**：Core 与导入模块的旧指纹放行规则收进 `matches_recorded_content()` / `legacy_payload_matches()`（Duplicated Code）；`opaque` 改名为 `declared_digest`/`declared_only`，名字只表示「指纹只覆盖声明字段」，并写明它与暂存缺失、构造失败、旧批次缺摘要的关系（Mysterious Name）。
7. **文档**：`docs/development.md` 的 `declared`、旧形态、原件字节、位置迟到成功；`docs/testing-and-recovery.md` 补本轮回归名。

验证：`pnpm run typecheck` 通过；`pnpm test` **56 pass**；`python -m unittest discover -s python/tests` **Ran 182 tests, OK**；`pnpm run pack:plugin` **0.4.4（32 个文件）**。
- `pnpm run host:verify` **全部核对通过（exit 0）**：启用与重新启用两轮都走完 50 KB CSV 暂存上传 → published（解析 1000）、committed → replayed → 换内容 409、面板调用结果 `上次调用 22:22:53 / 22:23:20 · 测试调用 · requestId ba09a5de-… / 09517340-… · 回执 committed`、页面无未捕获异常、停用后 404、退出后 worker（pid 22916 / 6308）随之退出、无残留；上一轮的隔离浏览器目录 `EPERM` 未复现。
- `pnpm run desktop:verify` **桌面端核对通过（exit 0）**：桌面宿主 pid 27276、committed → replayed → 回执、Web 面板产物随插件装入桌面 profile、worker pid 34012 随宿主退出、`dsh://` 关联未被改写。
- 日用实例（桌面宿主 pid 22736）：`install_bundle .../dailyscreen-plugin-0.4.4.tgz` → `application:"applied"`、`version:"0.4.4"`；**已加载的宿主不会因为页面刷新换版本**，按前几轮流程 `set_bundle {enabled:false}` → `set_bundle {enabled:true}` 后再 `panel-text.ps1 -Reload`，55 行真实数据显示 `插件 0.4.4`、`Worker ready · pid 16364`、`候选 待处理 0 · 已处理 3`、`浦发银行 600000 观察中`、`观察列表共 3 只`、`证券名单 5551 只`。安装目录中的 `package.json`、客户端产物（含 `shouldClearViewRetry`）与 Python 源码（含 `matches_recorded_content`）都核对为 0.4.4。
- 用**已安装包**的 Python 模块（`C:\Users\user\.dsh\profiles\desktop\node_modules\dailyscreen-plugin\python\src`）在临时数据目录复跑四条回归：未落库来源改 `pdf` / 换缺失暂存引用 → `request-conflict` 且原样续跑仍两个 `published`；非空 CSV 换零字节 + 原正文 → `request-conflict` 且原样续跑仍 `published`/识别 1 只；混合链接补码 → `committed`/`published`；0.4.0 首批未落库 + 暂存清理 → `committed`、导入日不变、批次 `rejected`，改声明字段 → `request-conflict`。均通过。
- 本轮**未做**：没有新开一个独立的 GUI 会话（桌面 profile 由 Electron 独占，CLI 无法以 `--profile desktop` 启动）；安装结果以「重新启用 bundle 后的真实窗口 + 已安装模块回归」核对。`shouldClearViewRetry` 只有纯函数级用例。

### 已知限制（0.4.4 收尾时留档）

- 4,001 个合法观察组使 `workbench.view` 达到 1,276,663 字节，超过 1 MiB 帧上限；`list_groups`/`groupIds` 仍没有条数上限（工单此前已记录）。需要分页或截断语义，属后续增量。
- 浏览位置的**迟到成功**仍会把服务端保存位置写成旧股票（本次只修了它清掉新重试入口的客户端竞态）：B 已显示并保存后，A 的迟到 `candidate.view` 成功返回，重开面板会回到 A。面板不会回写 B（工单此前已记录）。
- 0.4.1–0.4.3 登记、来源在首次受理时读得到正文、升级后暂存过期的请求，现在无法证明身份，会 `request-conflict`（只能换新 requestId 重提）。0.4.0 的行不受影响（有整次声明哈希）。
- 0.4.0–0.4.3 已经受理的混合链接批次（`.src` 存的是文件字节、登记的是文本摘要）在升级后仍无法补码确认；0.4.4 起新提交的混合链接可确认（原件字节改成与指纹同一份）。
- `shouldClearViewRetry` 只有纯函数级用例；打开 A→B→A 的迟到响应时序仍未在真实组件里驱动（渲染夹具不跑 promise 时序）。
