---
name: dailyscreen-research
description: 在已委派的 DailyScreen 会话里使用固定输入、采用结构化成果并解析精确选区：先按引用读全量、如实解释缺数据，再提交带正文/论断/图表/依据的报告版本。
---

# DailyScreen 固定输入与结构化成果

这个 Skill 适用于**已关联 DailyScreen 且收到研究输入或成果续谈的会话**。输入正文里会有 `固定输入：snap-…` 或 `成果：artifact-… 第 N 版 · …` 一行；普通聊天没有这些工具，也不需要按本 Skill 操作。

## 先确认这条输入固定的对象

1. 调用 `dailyscreen_read`，`kind: "scope"`，核对 `reference`：
   - `reference.snapshot`：这条输入固定的快照，只能用 `dailyscreen_research` 读它；
   - `reference.artifact`：这条输入来自某版成果的某个选区，对应快照同样固定。
2. 后续读取与采用都以这份引用为准。用户切换工作台版本、发布新版或改筛选，**不会**改变这条输入的快照与版本。

范围外的快照/版本会被拒绝（`snapshot-not-fixed`）。需要别的快照时，请用户从工作台重新交付。

## 读固定输入

| 目的 | 调用 | 说明 |
| --- | --- | --- |
| 快照列表 | `dailyscreen_research` `action: "list"` | 只列出本条输入固定的快照。 |
| 摘要与预览 | `action: "read"` + `snapshotId` | 返回请求范围、实际首末日、覆盖/缺失、单位、复权、来源与序列版本；`preview.truncated=true` 时预览**只是最近几根**。 |
| 完整数据 | `action: "data"` + `snapshotId`、`securityId`，可带 `offset`/`limit` | 按页读取完整日线与真实换手率；总数以 `total` 为准，不要用预览行数当全量。 |

解释数据时：

- 缺失交易日是**真实缺失**，不要补 0、前值或估算值；说明缺失日期与覆盖不足。
- 换手率是真实历史百分比；没有保存的日期留空，不要按当前股本推算。
- 交易日历只覆盖缓存月份时，`calendarCovered=false` 表示更早区间的应有交易日无法完整判定；如实说明。
- 价格/成交额单位为元、成交量为手；序列是前复权，锚点与来源版本见摘要。

## 采用结构化成果

一次完成分析后，用 `dailyscreen_artifact` `action: "adopt"` 提交**一份完整报告**：

- `snapshotId`：必须是本条输入固定的快照。
- `title`、`body`：标题与正文；正文可以写分析过程与结论。
- `claims[]`：至少一条论断 `{claimId?, text, evidenceRefs?}`；`evidenceRefs` 指向下面 `evidence` 的 `evidenceId`。没有引用的论断会在回执里计入 `unreferencedClaims`，界面上也会提示。
- `evidence[]`：至少一条可核对依据，`kind` 取 `snapshot`、`snapshot.security`（带 `securityId`）或 `snapshot.row`（带 `securityId` 与 `date`）。**不能引用固定输入之外的对象或日期。**
- `charts[]`（可选）：`{chartId?, title, kind, x:{label, unit?}, categories, series:[{label, unit, values}], evidenceRef}`。`categories` 里像日期的值必须存在于固定输入；`values` 随本次采用固定，写数字或 `null`，不要造数。
- `sources[]` / `methods[]`：实际采用的来源与方法版本。固定输入里的市场来源会自动合并，但你仍应写明实际使用的方法（`methodId` 供后续知识/方法版本接回）。引用共享方法/知识时，必须是本条输入已用 `dailyscreen_knowledge` `adopt` 过的当前版本；先按 `dailyscreen-knowledge` Skill 完成采用，否则成果会被拒绝。
- 修订同一成果时带上次返回的 `artifactId` 与 `changeNote`；每次修订生成可单独读取的新版本，旧版内容不变。
- 图表标题可以重复、行位置可以变化：**稳定身份是 `chartId` / `claimId` / `<chartId>:row:<行号>`**，不是标题或顺序。

采用成功会返回 `{artifactId, version, status: "published", ...}`。同一个 `requestId` 只发布一次；结果未知时先用 `artifact read` 或按原身份重试，不要换身份重复提交。

## 读取与选区

- `action: "list"` 读成果与版本；`action: "read"` + `artifactId`（可选 `version`）读完整版本。
- `action: "resolve"` 需要 `artifactId`、**明确的 `version`**、`objectKind`（`chart`/`claim`/`row`）与 `objectId`。按旧版本选区永远解析旧版本内容，不受新版影响。
- 用户从工作台发起「精确续谈」时会生成新的委派草稿，你收到的是那次选区的固定引用；先 `resolve` 再回答，不要自行改用最新版。

## 错误与下一步

| 错误码 | 含义与处理 |
| --- | --- |
| `input-missing` / `input-not-ready` | 这条输入没有固定依据；请用户从工作台重新交付并在原生输入区发送。 |
| `snapshot-not-fixed` | 快照不属于本条输入；不要读取或采用别的快照，请用户重新交付。 |
| `snapshot-not-found` / `artifact-not-found` | 引用不存在；核对 id 或让用户从成果页重新选择。 |
| `snapshot-file-missing` / `artifact-file-missing` / `snapshot-corrupt` / `artifact-corrupt` | 固定文件不可读或内容不一致；不要当作成功结果，告诉用户需要从工作台核对或重新采用。 |
| `selection-invalid` | 所选图/论断/行在该版本已不存在；让用户重新选择，不要猜一个最近的。 |
| `invalid-input` | 结构化内容不合法（引用了不存在的证据、图表日期不在快照、数值长度不一致等）。按 message 修正后重试；坏内容不会发布。 |
| `request-conflict` | 同一个 `requestId` 已用于另一份内容；换新的 `requestId` 提交新内容。 |

## 不要做

- 不要读取或采用本条输入之外的快照/成果，也不要把预览当完整数据。
- 不要编造日期、数值、来源或方法版本；没有依据的结论要标注没有可核对引用。
- 不要把「引用存在」说成「计算已被验证」；本插件只固定输入与最终报告，不承诺复算。
