---
name: dailyscreen-collaboration
description: 在已委派的 DailyScreen 会话里处理证券候选、观察与笔记，按引用范围读取行情并保存带戳的普通成果文件，按授权处理组内星标与监控规则：先读版本与覆盖、选动作、读回执，遇到歧义、版本冲突或人工裁决时停下来交还用户。
---

# DailyScreen 领域协作

这个 Skill 只适用于**已关联 DailyScreen 的会话**（用户从工作台把证券或列表交给它，并在原生输入区亲手发送委派）。普通会话看不到 `dailyscreen_*` 工具，也不需要按本 Skill 操作。

## 先确认这次输入的固定依据

一条输入可能带两种依据，先看清是哪一种：

1. **页面对象引用**（用户从个股详情点「附上引用」插入的 chip）。调用 `dailyscreen_read`，`kind: "context"`。
   - 只有一个引用时可以不传参数；同一条输入带多个引用时，必须用 `contextRef` 指定要读的那一个（消息里的引用标记给出了 id，读回也能看到）。
   - 返回 `object`（证券/组身份）、`conditions`（插入时固定的来源与筛选）、`label` 与 `fixedAt`。引用**只授予读取**：没有交接委派时不能写入，请让用户从工作台「交给会话」再发一条委派。
   - `context-unavailable` 表示这条消息的引用没绑定成功或已不属本次输入（例如宿主刚重启、用户取消了原件）。说明原因并请用户重新插入引用；不要凭猜测换成别的证券。
2. **委派范围**（用户从工作台「交给会话」并在原生输入区亲手发送）。调用 `kind: "scope"`，核对 `scope`（本次被交付的证券范围）、`reference`（交付时已应用的条件）与 `authorization`。`scope.kind: "monitoring"` 表示这条输入只被授予监控规则管理：不含证券，用来查看规则/状态并用 `dailyscreen_monitor` `action: "rule.update"` 调整规则；它不是证券写入授权。

之后的每次读写都以这份依据为准：用户切了页面、改了筛选或换了观察组，都**不会**扩大这条输入的范围。监控委派同理：规则页的委派不带证券，只能查看规则/状态并调整规则；监控提示的读取只覆盖本条输入实际交付的证券。

范围外的请求会被 Core 拒绝（`out-of-scope`）。这不是权限提示，而是业务规则：需要处理别的证券时，请用户从工作台重新交付。

需要让子会话只处理父输入中的部分证券时，用户可选中这些证券，使用「交给会话」指定已登记的子会话，并在子会话发出这份草稿。本条输入及从它继续发起的子委派按这个更小的范围执行。普通的原生子委派沿用登记时的父输入范围。

## 读

| 目的 | 调用 | 说明 |
| --- | --- | --- |
| 本次输入的页面对象引用 | `dailyscreen_read` `kind: "context"`，多引用时带 `contextRef` | 返回对象、插入时固定的条件与固定时间；只读。 |
| 引用范围内的行情 | `kind: "market"` + `securityId`，可带 `start`/`end`/`period`/`before`/`limit` | 读取同一份已提交行情的日线、换手率、区间统计与覆盖；无行情时 `available:false`，不要补值。 |
| 候选事实与版本 | `dailyscreen_read` `kind: "candidate"` + `candidateId` | 返回 `state`、`revision`、来源与处理记录；**写入前必须读**。 |
| 当前候选队列 | `kind: "queue"`，可带 `filter`、`offset`、`limit` | 只返回范围内的证券。 |
| 观察组与成员 | `kind: "observation"` | 返回组版本（`groups[].revision`）与成员。 |
| 个股笔记 | `kind: "notes"` + `securityId` | 分页读取，写入前拿到 `revision`。 |
| 范围内查找证券 | `kind: "search"` + `query` | 只返回本次范围内的结果。 |
| 监控状态与规则 | `dailyscreen_monitor` `action: "status"` / `"rules"` | 最近评估交易日、运行状态与规则版本；全局只读，不要求委派；调整规则需要本条输入固定 `monitoring` 范围。 |
| 监控提示与依据 | `action: "hits"` / `"hit"`，可带 `contextRef` | 仅附监控页面引用时，按引用固定的评估日与结果 ID 读回当时依据（补数后仍读旧值）；有委派时只返回本次输入固定的证券或观察组。`viewedAt`/`isNew`/`newRuleKeys` 区分已浏览、未读与新增原因/方向。 |
| 按身份读回执 | `kind: "receipt"` + `requestId` | 结果未知时先读回执，不要换身份重做；只限本会话、本次固定输入。 |

`revision` 是写入的乐观版本。看不到它就不要提交写入。

## 分析行情

`dailyscreen_read` `kind: "market"` 的读取范围就是本条输入的页面对象引用；没有引用时退回已交付范围。引用/交付之外的证券会被 `out-of-scope` 拒绝。

- 返回里分开给出 `requested`（请求）、`applied`（统计实际采用）、`actual`（区间内实际首末日）和 `window`（当前页的首末日）。回答“实际用了多少数据”时用 `actual`/`window`，不要用请求区间冒充实际范围。
- `statistics.coverage` 的 `missingDates`、`missingDays` 是真实缺口；`turnoverCoveredDays` 与 `turnoverExpectedDays` 分开说明换手率覆盖。缺失就写缺失，**绝不用 0、前值或估算补**。
- 长序列用 `before`（排他游标，取当前页首日的前一日）向前翻页；`window.nextBefore` 就是下一页游标。`window.total` 是请求区间内的总根数。
- `source`、`turnoverSource`、`seriesVersion`、`adjustLabel`、`upToDate`、`targetTradeDate`、`marketDataAsOf` 是口径与数据截至事实；引用它们解释结论依据。`turnoverSource` 是换手率实际采用的来源（备源补数后可能是多个），不能拿日线 `source` 代替。
- `available:false` 不是错误：照实说明“还没有已保存行情”及原因，不要改用别的证券或编造数值。

## 保存成果

需要留存分析时使用 `dailyscreen_outcome`，把成果保存为 DSH 工作区的普通文件（Markdown、HTML、Word、PDF）。分析正文与判断由你撰写，工具负责可核对的戳、渲染与落盘。

1. **先读行情**：保存前必须先用 `dailyscreen_read` `kind: "market"` 按同一组 `start`/`end` 读取要写入成果的每只证券。`prepare`/`save` 只复用这次读取的 `actual`、`marketDataAsOf` 与覆盖；之后行情补齐也不会改写旧分析的戳。没有同区间读取时返回 `market-read-required`，先补读取，不要改参数硬存。
2. **prepare**：传 `format`、`purpose`（形成缘由）、`start`/`end`（这次分析**实际采用**的行情区间）。返回 `stamp`、人读 `stampText`、机器标记 `marker`、默认 `fileName` 与 `requiredFields`。先核对对象、实际范围与 `marketDataAsOf`；对不上就重新读取或调整正文。
3. **save**：在 prepare 的同一组参数外补 `title` 与 `body`（Markdown 风格正文），可给 `path`（缺省保存到工作区 `dailyscreen/outcomes/`）。保存走当前会话的文件/执行权限；成功后返回实际 `path`、`absolutePath` 与写后 `validation`。
4. **validate**：按返回的 `path` 读回并核对戳与可见对象、区间、截至日、缘由。`valid:false` 时按 `missing` 修正；不要手写或篡改戳来“通过”校验。
5. 把实际路径告诉用户；后续会话可以用 `@<path>` 或 `read` 找回。跨会话继续讨论时重新读取文件，不要凭记忆复述旧数字。

失败时如实转述：`market-read-required`（先按同一区间读取行情再保存）、`file-write-failed`（路径/权限/磁盘问题，修好后按原内容重试）、`sandbox-denied`（不要绕过权限；换工作区可写位置或请用户调整会话权限）、`not-ready`（Python 运行准备未完成）。保存成功但 `validation.valid:false` 时说明缺了哪些项，并按同一路径重试或换格式。

## 写

以下写入口共用同一套 Core 规则：带 `expectedRevision`（观察关系还要带 `expectedGroups`），一次只产生一次业务效果。写入依据来自委派范围；只有页面对象引用、没有委派的那条输入写入会被拒绝（`input-missing`/`input-not-ready`），不要尝试绕过。

- **归类** `dailyscreen_decide`：`action` 取 `later`（稍后处理）、`dismiss`（暂不关注）、`reclassify`（主动重新归类）、`cleanup`（清理待归类池）。逐股 `items[{candidateId, expectedRevision}]`，一次最多 500 只；批量结果逐项返回，允许部分成功。
- **观察** `dailyscreen_decide`：`action` 取 `observe`（加入或保留观察）、`skip`（跳过本次归类）、`leave`（移出所选组）。`groupIds` 必填，`expectedGroups` 带上读到的组版本。
- **笔记** `dailyscreen_note`：`action` 取 `create` / `update` / `delete`；`create` 只需 `securityId` 与 `body`，`update` / `delete` 需要 `noteId` 与 `expectedRevision`。
- **组内星标** `dailyscreen_decide`：`action: "star"`，带 `groupId`、`securityId`、目标 `starred`、可选 `reason` 与读到的组版本 `expectedRevision`。只能改已存在的观察关系；本次委派必须覆盖目标组（只给了证券、没给该组的委派会被拒绝），回执含前后星标与理由。
- **监控规则** `dailyscreen_monitor`：`action: "rule.update"`，带 `ruleKey`、`expectedVersion` 与可选 `enabled`/`params`/`scope`/`note`；只有本条输入固定 `monitoring`（规则管理）范围时才能提交（否则 `out-of-scope`），`scope` 用于调整 R6 的观察组范围。已发布结果与已留存复盘不会被版本调整改写；`action: "run"` 只受理到期评估并返回 `runId`，完成前继续读 `action: "status"` 或原 `requestId` 回执，不要把 `accepted` 当成已发布。

不要在一次调用里混装不同对象的意图；宁可分几次调用，让每个回执都能对上。

## 回执与重试

每次写入都必须保留返回的 `requestId`：

- 结果是 `committed`：按回执里的真实字段回答用户（状态、版本、组、下一步），不要复述参数。
- 结果是 `accepted`（目前只有 `monitoring.run`）：只代表已受理，还没有回执；用 `runId` 或 `action: "status"` 跟踪，不要把临时 `nextStep` 或 `runId` 说成已发布。worker 关闭时尚未开始的受理会以失败轮次留下同一个 `runId`，可用原 `requestId` 重新受理。
- 传输失败、超时或结果未知：先用 `dailyscreen_read` `kind: "receipt"` + 原 `requestId` 读回执。
- 结果未知且读不到回执时，用**同一个** `requestId` 重试。若 Core 明确返回原写入已按失败结算，先重读对象及版本，确认意图后提交新请求。回执只在本会话、本次固定输入内可读；跨会话或同一会话的另一条输入会返回 `out-of-scope`。

## 歧义与冲突

- **状态门拒绝**（`state-conflict`）：对象已被别处改动或当前状态不允许该动作。重新读取事实，把「现在是什么状态、需要先做什么」告诉用户；不要绕过状态门、不要猜测旧版本。
- **范围拒绝**（`out-of-scope`）、**未绑定输入**（`input-missing`）、**会话已挂起**（`session-held`）：停下来，说明原因和下一步；这些都是用户的决定，不是可以重试的偶发错误。
- **人工裁决中**（`write-conflict-pending`）：用户正在工作台决定谁先做。不要重复提交同一对象，也不要清理别人的待提交请求；等用户在「协作」面板给出结果。
- **同对象写入相撞**：如果工具提示某次人工写入与你的在途写入冲突，先读回执确认你的提交是否已生效，再按用户的选择继续或停止。

## 不要做

- 不要用 `dailyscreen_*` 推进用户的浏览位置（点选、翻页、切换观察组是人工动作）。
- 不要在 `monitoring` 委派里做证券写入；也不要拿证券委派去调整监控规则（两种授权不互相代替）。
- 不要为范围内每次写入重复征求授权；用户已经用那条委派消息明确授权。
- 不要把业务事实写进会话正文以外的地方（不要生成脚本去改数据库、不要解析导入原件）。
- 不要绕过 `dailyscreen_outcome` 手写成果戳或伪造保存路径；文件正文可以自由撰写，戳与校验交给工具。
- 不要宣称计算结果已被验证；本 Skill 只负责业务读写、行情口径与回执。
