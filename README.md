# DailyScreen

**DailyScreen 的目标是让个人投资研究者通过自然语言，把自己的选股经验和研究假设转化为可计算、可验证、可持续跟踪的指标与规则。**

在 DeepSeek Harness 里，你可以整理 A 股候选、跟踪行情，和 Agent 一起复盘选股思路。

[源码版本 `0.9.0-core.147`](package.json) · [npm: dailyscreen-dsh-plugin](https://www.npmjs.com/package/dailyscreen-dsh-plugin) · [双端验收版本 DSH `0.3.0-rc.4`](host-lock.json) · [MIT](LICENSE) · [独立版 DailyScreen Lite](https://github.com/GZONGSI/dailyscreen-dsh-plugin/tree/lite)

**推荐使用 DSH Desktop（官方桌面端）。** 在工作台里就能打开问财、读取选股结果，无需另装浏览器扩展。切到候选或观察页后再回来，刚才的问财页面还在。

[安装](#安装) · [第一次使用](#第一次使用) · [研究成果与方法](#查阅研究成果) · [更新与回退](#更新与回退) · [常见问题](#常见问题) · [开发与验证](#开发与验证)

> DailyScreen 是 DailyScreen Lite 的个人轻量插件版，供本机研究使用。本项目与同花顺、问财无隶属关系，未获其官方授权。详见[使用说明与许可](#使用说明与许可)。

## 三榜升级说明

首次使用 core.147 升级旧库时，插件移除旧六规则及其专属结果、浏览记录和留存复盘。旧监控引用失效。升级前请保留旧包和完整备份，恢复旧版要连同数据库一起恢复。候选、归类、观察关系、星标、笔记及行情继续保留。

在「统计监控 → 规则榜单」查看今日变化、当前符合和统计。默认并列 5、10、20 个交易日，另可选 30、60、120 日。上线前的日期可用统一回算研究。通过三榜参数面板或 DSH 原生会话调整参数。

## v0.9.113 更新

- 适配 DSH Web 和 Desktop `0.3.0-rc.4`。
- 候选归类改为固定工作队列：支持筛选、查找、摘要、批量处理和两轮切换；全部完成后显示归类结果页，仍可回看、返回或重新归类。
- 已完成归类的候选队列首次进入卡片页时默认显示归类结果页；回看、刷新与翻页保留当前查看选择。
- 自选观察按观察范围记住位置与排序；全局搜索、监控提醒、统计和研究成果中的证券改为打开独立「证券详情」浮层，不再打断当前页。
- 行情图拖动或缩放到历史边缘时自动加载更早数据，也支持预读相邻证券并复用图表；切换周期、复权方式和指标时保留视口。
- 导入批次切换、观察组弹窗和连续归类更快：已发布批次先显示结果，观察组提前加载并静默刷新，单股归类自动前进时一并标记下一只已查看。
- 顶部提示改为可关闭的悬浮横幅，不再挤压工具栏、队列和图表；异常与待核对提示仍会保留提示入口。
- 统一源码按 LF 检出，并在打包前拦截含 CRLF 的运行文件，避免同一版本在不同安装方式下出现运行目录摘要冲突；插件现可通过 npm 与 GitHub Release 安装。
- npm 包名与插件 id 统一为 `dailyscreen-dsh-plugin`，与 GitHub 仓库一致；旧 npm 包 `dailyscreen-plugin` 已标记弃用。已有旧包的 Profile 请先移除旧包，再安装新包，业务数据目录不变。

[下载插件包和校验文件](https://github.com/GZONGSI/dailyscreen-dsh-plugin/releases/tag/v0.9.113) · [npm 包主页](https://www.npmjs.com/package/dailyscreen-dsh-plugin) · 使用独立问财页面助手的 Web 用户，请同步更新浏览器扩展并刷新问财结果页。

## 可以用它做什么

| 想做的事 | 在 DailyScreen 里怎么做 |
| --- | --- |
| 汇总不同条件选出的股票 | 从问财传入股票代码，或导入 CSV、Excel、粘贴文本，保留每批来源 |
| 逐只筛选 | 查看个股行情，加入观察组、稍后处理或暂不关注 |
| 跟踪观察对象 | 用星标作提示，用个股笔记记录判断，结合行情回顾 |
| 收盘后复盘 | 查看量价异动、稳步上升、回撤修复的今日变化、当前符合和各榜统计。业务统计单独查看导入、归类与观察关系 |
| 和 Agent 讨论个股 | 在会话右栏打开工作台，把个股详情作为引用附到当前消息里 |

## 安装

准备好 DSH 和支持 SQLite 的 Python 3.11 或更高版本。推荐通过 npm 安装 `dailyscreen-dsh-plugin`，不需要拉取仓库源码或在本机运行构建脚本。

### 让 Agent 帮你安装

> 请用 DSH 的插件安装方式，从 npm 安装 `dailyscreen-dsh-plugin@0.9.0-core.113` 到我正在使用的 DSH Desktop。如果 Profile 仍装有旧包 `dailyscreen-plugin`，先移除旧包再安装新包。核对桌面端的 Profile、Python 和已有版本，保留原设置和数据目录。需要退出桌面端时提醒我正常退出。完成后告诉我插件版本和实际安装的 Profile。

### 使用 DSH CLI

**DSH Desktop（推荐）**　先启动一次桌面端并正常退出，再在已安装 `dsh` 命令的终端运行以下命令。

```powershell
dsh plugin --profile desktop add "dailyscreen-dsh-plugin@0.9.0-core.113"
```

**DSH Web**　下面以 `web` 为例。请使用启动 DSH 时的 Profile 名称和 `DSH_HOME`。

```powershell
dsh plugin --profile web add "dailyscreen-dsh-plugin@0.9.0-core.113"
```

### 从旧 npm 包升级

新包名为 `dailyscreen-dsh-plugin`，插件 id 同步更新；旧包 `dailyscreen-plugin` 不再更新。已有旧包的 Profile 先移除旧包，再安装新包，避免两个插件包同时加载；数据目录 `~/.dsh/dailyscreen` 不变，无需迁移或删除数据。下面以 `desktop` 为例，Web 端使用自己的 Profile 名称。

```powershell
dsh plugin --profile desktop remove dailyscreen-plugin
dsh plugin --profile desktop add "dailyscreen-dsh-plugin@0.9.0-core.113"
```

不通过 npm 时，也可以直接从 [GitHub Release](https://github.com/GZONGSI/dailyscreen-dsh-plugin/releases/tag/v0.9.113) 安装预构建 `.tgz`（同样不需要构建脚本）：

```powershell
dsh plugin --profile desktop add "https://github.com/GZONGSI/dailyscreen-dsh-plugin/releases/download/v0.9.113/dailyscreen-dsh-plugin-0.9.0-core.113.tgz"
```

也可以下载 `dailyscreen-dsh-plugin-0.9.0-core.113.tgz` 和 `SHA256SUMS.txt`，在下载目录确认两者的哈希值一致后，将上方安装命令中的地址替换为插件包的绝对路径。

```powershell
Get-FileHash .\dailyscreen-dsh-plugin-0.9.0-core.113.tgz -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

仅开发或排查源码时再从 Git 仓库安装：Git 安装会拉取源码并执行 `prepare` 构建，pnpm 会要求先在报错指定的 Profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 中放行提示给出的完整包键（值设为 `true`）再重试；详见 [DSH 官方打包与安装说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.zh.md)。日常安装请优先使用 npm 或 Release 预构建包。

安装后在 DSH 侧栏打开 **DailyScreen**。如果工作台提示运行环境未就绪，打开「插件设置 → 运行与诊断」查看 Python 检查结果。

## 第一次使用

1. **打开问财。** 在桌面端的问财工作区登录自己的账号，打开一条选股结果。使用 DSH Web 时，先安装[问财页面助手](resources/page-assistant/README.md)，点击「连接」并在浏览器弹窗确认来源。
2. **传入代码。** 读取结果并核对数量，点击「传入导入页」。这一步只把代码加入待提交列表，确认并提交后才进入候选池。
3. **挑选观察对象。** 在候选页查看个股行情，把值得跟踪的股票加入观察组，写下关注理由和下次复盘要检查的条件。
4. **带着问题开始会话。** 在会话右栏引用个股详情，例如问 Agent「根据这份行情，哪些数据支持我的关注理由？还有哪些信息需要补充？」

已有自选股文件？直接从导入页开始即可，无需登录问财或安装页面助手。

行情更新时，「数据后台」页签底部显示进度线，宽屏还显示百分比。悬停可查看本轮处理数量、当前证券和异常数量。这里显示的是全局行情更新进度，可能包含其他导入或手动更新的证券。橙色表示有异常，可点击「数据后台」核对。手动或定时的全量更新会先检查并更新待归类（待决定、稍后处理）的股票，其余股票随后在同一个后台轮次继续补齐。

## 调整插件设置

点击工作台右上角的齿轮打开「插件设置」。窄栏先选分类，再点「返回」切换分类。

- **常规**可分别指定主工作台和会话右栏的启动页、候选视图。选择「记住上次」后沿用各自的浏览习惯。
- **AI 协作**设置新会话的默认模式。已有会话从输入框切换模式、批准或停止任务。窄栏点击 DailyScreen 图标，选择「操作记录」查看本会话的结果或撤销。跨会话记录和技术详情见「运行与诊断」。
- **行情数据**可分别控制定时更新、导入后补取、AI 按需补取。共用同一数据目录的 Web 和桌面端共用这三项和新会话默认模式。如果提示配置冲突，到「运行与诊断」确认目录采用值。关闭开关不会取消已受理的更新，仍可人工刷新。
- **图表显示**可共用主区与右栏样式，也可分别保存。个股详情的「K 线设置」同步生效。预取只预读本地数据。
- **数据管理**可查看、打开和复制共用目录，重新统计空间，清理下载缓存、已入库行情或旧的自动切换备份。恢复全部本端偏好只重置常规和图表选项，保留上次浏览位置、业务数据、权限与共享设置。
- **运行与诊断**可核对版本、重新准备运行环境、查看协作诊断与 AI 操作记录。点击「运行未就绪」可直接进入此页。

### 释放空间或卸载

优先清理行情缓存。已入库的曲线仍可离线查看。需要删历史行情时，可选全部或指定日期之前，保留指定日。共享目录的 Web 和桌面端都会受影响。三榜已发布结果保留，依赖历史行情的图表和表现统计可能出现缺口。之后更新可能重新下载行情，也可能无法补齐历史。

删行后数据库可复用空闲页。如需缩小文件，单独选择「压缩数据库」。请留足临时空间并等其他任务结束。压缩失败时先重新统计，无需再删行情。

**普通卸载、退出和更新都会保留数据。** 清空业务库或彻底移除本机数据，请先到「数据管理 → 危险操作」保存独立清理工具，按提示停用所有共用端。已卸载也可以从源码或安装包中取得工具，详见[离线清理与恢复](docs/testing-and-recovery.md#离线清理与恢复)。

## 查阅研究成果

在「统计监控 → 研究成果 → 成果文件」查看本地副本。通过 DailyScreen 成果工具保存时，插件同时收录一份快照。已有文件可从本机导入，或在会话右栏点击「收录到本地」。工作区后续修改需重新收录。相同格式和内容只保留一份，同名新版本单独保存。

支持 MD、HTML、DOCX、PDF，每份最多 8 MB。页面提供纯文本预览，排版和无法提取正文的文件请下载原件查看。日期按收录时间筛选，查找历史文件可在日历中清空日期。

本地副本默认位于 `~/.dsh/dailyscreen/research-files/`。使用同一插件数据目录的 Web 和 Desktop 共用这些成果。迁移或备份时请一并复制该目录。

### 研究方法

在「研究方法」中导入 UTF-8 编码的 Markdown 或 `SKILL.md`。选择「查看正文」可在页内阅读。选择「在应用中打开」，可用 DSH 检测到的文件资源管理器、VS Code 或 Git Bash 等打开该方法的本地目录。正文文件为 `original.md`，`info.json` 是插件索引。需要修改时建议下载原件，修改后重新导入，保留原有快照。下载的原件保留方法声明和正文。

方法副本单独保存在插件数据目录 `research-methods/`，备份时请一并复制。内置研究方法和通过插件复制、保存的项目方法自动收录。已有项目方法可从会话右栏选择「收录到本地」。仅保存 Markdown 文件，不复制配套脚本，不自动安装 Skill。全局 Skills 不参与项目方法展示或自动收录。

## 更新与回退

从 `0.9.0-core.85` 起，安装并加载新版插件后，DailyScreen 会自动检查本地业务服务（Core）并自动管理运行版本。

- **只有界面更新**时，Core 文件相同就沿用原进程。插件版本和运行版本可能不同。
- **Core 有变化**时，插件会核对在线宿主，等待行情和监控等任务完成，再自动备份、切换并重连。
- **另一端不兼容**时，升级会暂缓。更新或停用提示中指出的插件后，系统会自动重试。
- **自动升级后 Core 运行失败**且上一版仍可用时，「运行与诊断」才提供「回退上次自动升级」。确认后，插件会先尝试重新连接 Core，无法连接时不会强行回退。回退只切换程序版本，保留当前数据。旧版必须兼容当前数据库。

## 常见问题

**Web 和 Desktop 能共用自选股和笔记吗？**

可以。同一台电脑上的两端指向同一个数据目录时，共享候选、观察笔记和行情数据，各自保留筛选条件和浏览位置。如果两端看到的内容不同，先在「运行与诊断」核对数据目录。

**问财要重复查询吗？**

可以复用已经打开的结果页。可用查询次数以问财页面显示的账号额度为准。

**Agent 可以直接修改我的数据吗？**

引用个股详情会给当前消息提供只读依据。需要 Agent 办理业务时，可以将对象交给指定会话，让 Agent 在授权范围内读写。遇到写入冲突时由你决定如何处理。

## 开发与验证

完成 `pnpm run setup` 后，在仓库根目录运行以下命令。

```powershell
pnpm run typecheck
pnpm run build        # Node 测试会读取构建产物
pnpm test
pnpm run test:python
```

打包使用 `pnpm run pack:plugin`。隔离宿主安装、双端业务链与适配验收步骤见[开发与打包](docs/development.md)和[测试与恢复](docs/testing-and-recovery.md)；`pnpm run wencai:verify` 使用本地样本验证页面助手连接、分页和交接，不消耗问财查询额度。

[项目定位](docs/adr/0007-screen-and-pick-positioning.md) · [协作约定](AGENTS.md) · [架构](docs/architecture.md) · [开发与打包](docs/development.md) · [测试与恢复](docs/testing-and-recovery.md) · [旧 Research 资料迁移](docs/research-retirement/README.md)

## 使用说明与许可

- **问财数据** · 点击读取后，插件会自动翻页，提取股票代码并核对结果总数。[《问财用户协议》第 3.5（3）条](https://eq.10jqka.com.cn/activepage/wencaiAgreement.html)限制自动抓取和复制。请仅在获得相应许可时使用此功能，也可以直接导入有权使用的文件或粘贴代码。
- **研究用途** · 行情、监控结果和 Agent 分析仅供个人研究参考，不构成投资建议。
- **项目许可** · 代码采用 [MIT 许可证](LICENSE)。第三方数据的使用和分发遵循各自的授权条款。
