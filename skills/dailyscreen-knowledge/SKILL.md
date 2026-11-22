---
name: dailyscreen-knowledge
description: 在已委派的 DailyScreen 会话里发现、采用或授权沉淀共享领域知识与方法：核对适用范围与版本，用 adopt 绑定本次输入，用 create/revise/disable 维护版本与停用。
---

# DailyScreen 共享知识与方法

这个 Skill 适用于**已关联 DailyScreen 且收到固定输入或成果交付的会话**。普通聊天没有这些工具，也不需要按本 Skill 操作。

共享方法会以 `dailyscreen-method-<name>` 的 Skill 出现在本会话目录里；共享知识不注册 Skill，只用领域工具读取与采用。

## 先分清发现、加载和采用

| 动作 | 工具 | 会不会留下采用记录 |
| --- | --- | --- |
| 列出有效条目 | `dailyscreen_knowledge` `action:"list"` | 不会 |
| 读取正文与适用条件 | `action:"read"` + `kind`、`name`，可带 `version` | 不会 |
| 加载方法步骤正文 | 宿主 `skill` 工具加载 `dailyscreen-method-<name>` | 不会 |
| 在本次输入明确采用 | `action:"adopt"` + `kind`、`name`、`version` | **会**：绑定本次输入、版本与内容摘要 |
| 用方法写成果 | `dailyscreen_artifact` `action:"adopt"` 的 `methods[]` | 引用必须指向本次输入已采用的当前版本 |

**只在列表里看到、或只加载正文，都不算采用。** 生成成果前先 adopt；采用结果里的 `adoptionId` 与 `contentDigest` 是本次依据。

## 采用

1. 先 `list`/`read` 或加载方法 Skill，核对 `scope.conditions` 是否适用于当前任务。
2. 调用 `dailyscreen_knowledge`：`action:"adopt"`，`kind` 为 `method` 或 `knowledge`，`name` 用稳定 kebab-case 名称，`version` 用刚读到的当前版本号。
3. 采用成功返回实际采用的正文、来源、案例与摘要。成果的 `methods[]` 写成：
   `{"methodId":"<name>","kind":"method","name":"<标题>","version":"<版本文本>"}`
   未采用、或版本已被修订/停用的引用会被 Core 拒绝。

如果 adopt 返回 `state-conflict`：说明发现与采用之间版本被替换或停用。按返回的 `message` 中的当前版本重新发现；**不要继续用旧正文**，也不要换 requestId 重复提交同一件旧版本。

## 从实际成果沉淀（有授权的关联会话）

写入前先确认本条输入固定的是哪份成果/选区（`dailyscreen_read` `kind:"scope"` 的 `reference`）。写入需要：

- `kind`、`name`（稳定 kebab-case；修订沿用同一名字）、`title`、`description`、`body`
- `scope.conditions`：什么情况下适用、什么情况下不适用；可带证券/日期/主题
- `sources[]` 与 `cases[]`：必须能在本条输入里读取，并确实被采用。成果/选区必须来自本条输入固定的成果版本；引用别的方法/知识时必须是本次输入已 adopt 的版本；`cases` 至少要有一条实际成果或选区，方法/知识本身不是验证案例。
- 自己的判断身份由 Core 记为 AI 判断，不需要也不允许在参数里自报会话或身份。

| 目的 | 调用 |
| --- | --- |
| 首版 | `action:"create"`（同名已存在时会提示改用修订） |
| 修订 | `action:"revise"` + `expectedVersion`（读到的最新版本） |
| 停用 | `action:"disable"` + `expectedVersion` |

`state-conflict` 表示当前版本已经变化：先 `read` 最新版本，再按真实版本重试。修订生成新版本供后续发现；停用后最新版本移出有效发现，历史版本与已采用记录仍可按稳定引用读取。

## 错误与下一步

| 错误码 | 含义与处理 |
| --- | --- |
| `input-missing` / `input-not-ready` | 这条输入没有固定依据；请用户从工作台重新交付并在原生输入区发送。 |
| `knowledge-not-found` | 名称/版本不存在；重新 `list`/`read`，不要猜。 |
| `knowledge-not-adopted` | 来源/案例不是本条输入实际采用的成果或知识；先把成果交给本会话，或先 adopt 该版本。 |
| `state-conflict` | 版本已修订/停用或 `expectedVersion` 过期；按返回的当前版本重新发现后再操作。 |
| `session-held` | 会话被手动挂起；等用户继续后再写入。 |
| `invalid-input` | 参数结构、引用或名称不合法；按 message 修正。 |
| `request-conflict` | 同一个 requestId 已用于另一份内容；换新 requestId 提交新内容。 |

## 不要做

- 不要把「看到了方法」写成「已经采用」；不要跳过 adopt 直接在成果里写方法版本。
- 不要用旧版本生成新成果；修订后用新版重新 adopt。
- 不要引用本条输入之外的成果或别的方法/知识。
- 不要在停用后继续尝试采用；停用是当前发现的真实状态。
