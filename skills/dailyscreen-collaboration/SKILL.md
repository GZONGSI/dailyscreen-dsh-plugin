---
name: dailyscreen-collaboration
description: 在已委派的 DailyScreen 会话里处理证券候选、观察与笔记：先读版本、选动作、读回执，遇到歧义、版本冲突或人工裁决时停下来交还用户。
---

# DailyScreen 领域协作

这个 Skill 只适用于**已关联 DailyScreen 的会话**（用户从工作台把证券或列表交给它，并在原生输入区亲手发送委派）。普通会话看不到 `dailyscreen_*` 工具，也不需要按本 Skill 操作。

## 先确认这次输入的固定依据

一条输入可能带两种依据，先看清是哪一种：

1. **页面对象引用**（用户从个股详情点「附上引用」插入的 chip）。调用 `dailyscreen_read`，`kind: "context"`。
   - 只有一个引用时可以不传参数；同一条输入带多个引用时，必须用 `contextRef` 指定要读的那一个（消息里的引用标记给出了 id，读回也能看到）。
   - 返回 `object`（证券/组身份）、`conditions`（插入时固定的来源与筛选）、`label` 与 `fixedAt`。引用**只授予读取**：没有交接委派时不能写入，请让用户从工作台「交给会话」再发一条委派。
   - `context-unavailable` 表示这条消息的引用没绑定成功或已不属本次输入（例如宿主刚重启、用户取消了原件）。说明原因并请用户重新插入引用；不要凭猜测换成别的证券。
2. **委派范围**（用户从工作台「交给会话」并在原生输入区亲手发送）。调用 `kind: "scope"`，核对 `scope`（本次被交付的证券范围）、`reference`（交付时已应用的条件）与 `authorization`。

之后的每次读写都以这份依据为准：用户切了页面、改了筛选或换了观察组，都**不会**扩大这条输入的范围。

范围外的请求会被 Core 拒绝（`out-of-scope`）。这不是权限提示，而是业务规则：需要处理别的证券时，请用户从工作台重新交付。

需要让子会话只处理父输入中的部分证券时，用户可选中这些证券，使用「交给会话」指定已登记的子会话，并在子会话发出这份草稿。本条输入及从它继续发起的子委派按这个更小的范围执行。普通的原生子委派沿用登记时的父输入范围。

## 读

| 目的 | 调用 | 说明 |
| --- | --- | --- |
| 本次输入的页面对象引用 | `dailyscreen_read` `kind: "context"`，多引用时带 `contextRef` | 返回对象、插入时固定的条件与固定时间；只读。 |
| 候选事实与版本 | `dailyscreen_read` `kind: "candidate"` + `candidateId` | 返回 `state`、`revision`、来源与处理记录；**写入前必须读**。 |
| 当前候选队列 | `kind: "queue"`，可带 `filter`、`offset`、`limit` | 只返回范围内的证券。 |
| 观察组与成员 | `kind: "observation"` | 返回组版本（`groups[].revision`）与成员。 |
| 个股笔记 | `kind: "notes"` + `securityId` | 分页读取，写入前拿到 `revision`。 |
| 范围内查找证券 | `kind: "search"` + `query` | 只返回本次范围内的结果。 |
| 按身份读回执 | `kind: "receipt"` + `requestId` | 结果未知时先读回执，不要换身份重做；只限本会话、本次固定输入。 |

`revision` 是写入的乐观版本。看不到它就不要提交写入。

## 写

三类工具，共用同一套 Core 规则：带 `expectedRevision`（观察关系还要带 `expectedGroups`），一次只产生一次业务效果。写入依据来自委派范围；只有页面对象引用、没有委派的那条输入写入会被拒绝（`input-missing`/`input-not-ready`），不要尝试绕过。

- **归类** `dailyscreen_decide`：`action` 取 `later`（稍后处理）、`dismiss`（暂不关注）、`reclassify`（主动重新归类）、`cleanup`（清理待归类池）。逐股 `items[{candidateId, expectedRevision}]`，一次最多 500 只；批量结果逐项返回，允许部分成功。
- **观察** `dailyscreen_decide`：`action` 取 `observe`（加入或保留观察）、`skip`（跳过本次归类）、`leave`（移出所选组）。`groupIds` 必填，`expectedGroups` 带上读到的组版本。
- **笔记** `dailyscreen_note`：`action` 取 `create` / `update` / `delete`；`create` 只需 `securityId` 与 `body`，`update` / `delete` 需要 `noteId` 与 `expectedRevision`。

不要在一次调用里混装不同对象的意图；宁可分几次调用，让每个回执都能对上。

## 回执与重试

每次写入都必须保留返回的 `requestId`：

- 结果是 `committed`：按回执里的真实字段回答用户（状态、版本、组、下一步），不要复述参数。
- 传输失败、超时或结果未知：先用 `dailyscreen_read` `kind: "receipt"` + 原 `requestId` 读回执。
- 结果未知且读不到回执时，用**同一个** `requestId` 重试。若 Core 明确返回原写入已按失败结算，先重读对象及版本，确认意图后提交新请求。回执只在本会话、本次固定输入内可读；跨会话或同一会话的另一条输入会返回 `out-of-scope`。

## 歧义与冲突

- **状态门拒绝**（`state-conflict`）：对象已被别处改动或当前状态不允许该动作。重新读取事实，把「现在是什么状态、需要先做什么」告诉用户；不要绕过状态门、不要猜测旧版本。
- **范围拒绝**（`out-of-scope`）、**未绑定输入**（`input-missing`）、**会话已挂起**（`session-held`）：停下来，说明原因和下一步；这些都是用户的决定，不是可以重试的偶发错误。
- **人工裁决中**（`write-conflict-pending`）：用户正在工作台决定谁先做。不要重复提交同一对象，也不要清理别人的待提交请求；等用户在「协作」面板给出结果。
- **同对象写入相撞**：如果工具提示某次人工写入与你的在途写入冲突，先读回执确认你的提交是否已生效，再按用户的选择继续或停止。

## 不要做

- 不要用 `dailyscreen_*` 推进用户的浏览位置（点选、翻页、切换观察组是人工动作）。
- 不要为范围内每次写入重复征求授权；用户已经用那条委派消息明确授权。
- 不要把业务事实写进会话正文以外的地方（不要生成脚本去改数据库、不要解析导入原件）。
- 不要宣称计算结果已被验证；本 Skill 只负责业务读写与回执。
