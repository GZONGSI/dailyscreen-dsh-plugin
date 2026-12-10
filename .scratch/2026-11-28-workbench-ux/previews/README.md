# 工作台实现预览

静态 PNG 使用内置 ImageGen 生成，用于核对布局、信息层级和操作位置。候选归类、自选观察、监控统计、导入与数据后台用可交互的 HTML 原型。行情、代码、日期和计数为示例。控件尺寸、交互规则和正式宿主验收以 Spec 与各工单为准。

| 文档 | 预览 | 对照重点 |
| --- | --- | --- |
| [总览](../spec.md) | [早期 PNG](spec-overview.png) | 用旧监控布局说明共用宽窄栏、结论和主操作 |
| [01 问财](../issues/01-wencai-clean-ui.md) | [查看](01-wencai.png) | Desktop 完整读取后的交接与 Web 未连接 |
| [02 共用骨架](../issues/02-workbench-skeleton.md) | [查看](02-workbench-skeleton.png) | 宽屏一行顶栏、窄栏两行顶栏、运行异常诊断 |
| [03 候选归类](../issues/03-candidate-one-primary.md) | [查看 HTML](03-candidate-prototype.html) | 主区与 380px 右栏、同行工具栏、日期和筛选、列表与队列操作 |
| [04 自选观察](../issues/04-observation-layout.md) | [查看 HTML](04-stock-detail-prototype.html) | 顶部观察组浮层、4:6 成员表与详情、入选至今表现 |
| [05 监控统计](../issues/05-monitoring-conclusion-first.md) | [查看 HTML](05-monitoring-prototype.html) · [早期 PNG](05-monitoring.png) | 规则榜单、区间复盘、同期统计及规则分析。任意条件组合、信号后验和参数试算为探索示意 |
| [06 导入与数据中心](../issues/06-import-and-data.md) | [查看 HTML](06-import-and-data-prototype.html) · [早期 PNG](06-import-and-data.png) | 导入待提交、提交中、已受理、已发布、待选工作表与读取失败；数据中心全部成功、有待补齐、更新中、空范围与读取失败 |
| [07 文案与恢复](../issues/07-copy-and-recovery.md) | [查看](07-copy-and-recovery.png) | 结果待确认、未知状态与删除确认 |
| [08 视觉语言](../issues/08-visual-language.md) | [查看](08-visual-language.png) | 同一图表的亮暗主题、文字层级和图注 |
| [10 AI 研究取数、成果与续谈](../issues/10-ai-research-and-outcomes.md) | [查看 HTML 中的研究成果](05-monitoring-prototype.html) | 文件和 Skill 的查找与编辑、操作回执与续谈入口 |

02 图中的标记代指现有 logo。窄栏常态的问财内容只用于标示业务区，首条内容的实际位置按工单的 ≤200px 验收。01 图中的灰条代指问财嵌入页，早期 05 PNG 的两个面板是独立状态。

带顶栏的预览图及下方原始提示词保留生成时的标签。实现采用 [Spec 的中英文页签显示名](../spec.md#顶栏页签显示名)。

## 最终生成提示词

<details>
<summary>总览</summary>

```text
Use case: ui-mockup. Create an implementation-reference PNG for the user's own Chinese DailyScreen Lite tool. Front-on 2D plugin UI, cool light-gray background, white surface, navy text, sparse neutral dividers, subdued blue current tab and sharp blue primary button, 8px controls, compact Chinese sans-serif text. No loud decoration, device frame, annotations, duplicate sections, additional UI features, or proprietary website rendering. Follow all structural constraints literally, text in quotes is verbatim.
Two panels, wide and 380px narrow, both Monitoring page. TOPBAR STRICT: narrow panel only TWO rows. Row 1 ONLY 4 small icon buttons on one line (brand placeholder dot, search magnifier, refresh arrow, ellipsis). Absolutely no title typography, search box, or fullscreen in narrow toolbar. Row 2 ONLY horizontally aligned “问财” “导入” “候选归类” “观察组” “监控” “数据中心”, one straight baseline at 13px, allow cropping far left edge if needed for selected monitoring visible, never wrap. Wide panel has title “DailyScreen Lite”, same 6 tabs, search box, refresh, fullscreen and ellipsis on one baseline. Immediately below each topbar: “2026-11-27 检出 11 条提示，5 条待看”, one filled “立即评估”, outlined “本次评估详情”, two divider rows “R5 回撤后修复 · 5 条提示” and “R2 突破前高 · 3 条提示”. Below “万科A 000002” and “阶段回撤 18.02% · 修复 4.03%”; narrow row wraps names and measurements onto two lines naturally with no table headers. No other content; keep visual calm and the topbar particularly tight.
```

</details>

<details>
<summary>01 问财</summary>

```text
Use case: ui-mockup. Create an implementation-reference PNG for the user's own Chinese DailyScreen Lite tool. Front-on 2D plugin UI, cool light-gray background, white surface, navy text, sparse neutral dividers, subdued blue current tab and sharp blue primary button, 8px controls, compact Chinese sans-serif text. No loud decoration, device frame, annotations, duplicate sections, additional UI features, or proprietary website rendering. Follow all structural constraints literally, text in quotes is verbatim.
Two panels only, no application navigation or headers in either panel, cropped starting at main content. Wide Desktop: single compact control strip flush at top above simple large unbranded neutral embedded webpage rectangle containing only very subtle abstract gray skeleton lines, never fake market figures. Strip shows “已读取 7 个代码” and subdued “完整”, filled “传入导入页”, outlined “下载 TXT”, collapsed “查看代码（7 个）”, small “50次免费选股”. A narrower 380px Web panel alongside: same style, top “还未连接问财” with optional field “问财问句（可选）”, one compact blue “连接” and collapsed “首次安装页面助手”. Align content at the top; do not make the buttons unusually tall. No other buttons in disconnected Web panel. Illustrate only plugin controls; absolutely no top navigation, query/branding or real securities text in the embedded webpage region.
```

</details>

<details>
<summary>02 共用骨架</summary>

```text
Use case: ui-mockup. Create an implementation-reference PNG for the user's own Chinese DailyScreen Lite tool. Front-on 2D plugin UI, cool light-gray background, white surface, navy text, sparse neutral dividers, subdued blue current tab and sharp blue primary button, 8px controls, compact Chinese sans-serif text. No loud decoration, device frame, annotations, duplicate sections, additional UI features, or proprietary website rendering. Follow all structural constraints literally, text in quotes is verbatim.
Exact arrangement for a compact application top bar and diagnosis dialog, no business page mockup. Top 1/4 of the sheet: a single wide toolbar, items physically on ONE baseline. “DailyScreen Lite”, six tabs “问财” “导入” “候选归类” “观察组” “监控” “数据中心”, a compact search field “搜索名称或代码”, refresh arrow icon, fullscreen icon, ellipsis icon. Below, two separate 380px proportionally narrow UI samples. LEFT sample row 1 horizontal, ONLY 4 standalone small square icon buttons: gray brand placeholder, magnifier, circular refresh, three dots. Absolutely NO search input, title/name text or fullscreen on either narrow sample. Left sample row 2 single horizontal nonwrapping tabs, visibly partially clipped at right edge to imply scroll; “问财” “导入” “候选归类” “观察组” “监控” are on ONE baseline. Beneath only short real content “还未连接问财” and one blue “连接”. RIGHT sample row 1 also has standalone icons and compact “运行未就绪 · 查看” in the same row, row 2 same scrolling tabs as left, then modal with “运行与诊断”, “结论”, “暂时无法连接运行服务”, one blue “重新准备并重试”, “运行中的 Core”, and collapsed “技术详情”. Keep clean, no third toolbar row in narrow, no made-up logo art or invented investment functionality.
```

</details>

<details>
<summary>03 候选归类旧版静态图</summary>

```text
Use case: ui-mockup. Create an implementation-reference PNG for the user's own Chinese DailyScreen Lite tool. Front-on 2D plugin UI, cool light-gray background, white surface, navy text, sparse neutral dividers, subdued blue current tab and sharp blue primary button, 8px controls, compact Chinese sans-serif text. No loud decoration, device frame, annotations, duplicate sections, additional UI features, or proprietary website rendering. Follow all structural constraints literally, text in quotes is verbatim.
Three distinct framed page content views only, beginning below navigation. No brand, search or application header anywhere. Left compact queue “43 只待归类”, closed outline “筛选” and 5 clean divider rows showing fictional examples or real name and correct six digit code including “平安银行 000001”; state “待归类”, neutral substatus “未查看”. Middle selected detail “平安银行 000001”, “待归类第 12 / 43 只”, small “返回列表”, “结论与依据” and just one neutral fact line “当日收盘 12.36 元” plus three ONLY closed disclosure rows “区间统计”, “个股笔记”, “组内星标”. Bottom action row only “加入 / 保留观察” filled blue; “跳过” “稍后处理” “暂不关注” “更多处理” outlined. Right actual narrow detail same title and position, “返回列表” at top, same fact and disclosures, action bar exactly two rows: first with filled “加入 / 保留观察” and “更多处理”, second with outlined “跳过” and previous/next arrow icons. Especially avoid investment recommendations, fundamentals metrics, analyst paragraphs, spreadsheets in detail, stock recommendations, decorative blue banners. Only show existing workspace controls.
```

</details>

<details>
<summary>04 自选观察旧版静态图</summary>

```text
Use case: ui-mockup. Make a clear target-state Chinese UI implementation reference for the user's own DailyScreen Lite plugin, flat restrained cool-white and gray surfaces, slim dividers, 8 px controls, tidy Chinese sans-serif, one blue primary button, no device frames. Two independent content-only panels, absolutely no application navigation or page topbar. Left wide panel: small group sidebar with rows “默认观察组” and “重点观察”, clicked ellipsis shows “重命名”, “周期复盘”, “删除”. Right of this sidebar, member heading “默认观察组 · 2 只证券”; two member rows “平安银行 000001” and “万科A 000002”, with “已观察” and dates “2026-11-18”, “2026-11-17”. Under first member inline show ONLY ONE “组内星标” block: two quiet chips “默认观察组 · 未加星” and “重点观察 · 已加星”; a label “目标组：默认观察组” directly adjacent to exactly ONE blue “加星” button. Do not duplicate the star button anywhere in this wide panel; no buttons or group selectors above member rows except group menu. Right narrow 380px panel: a compact group picker “默认观察组” and the same two members in two-line layout with row 1 name and six-digit code, row 2 group and joining date. No detail or star editor open in this narrow view. No duplicate controls, no fake legends or additional actions.
```

</details>

<details>
<summary>05 监控</summary>

```text
Use case: ui-mockup. High fidelity implementation-reference PNG for the user's own Chinese DailyScreen Lite plugin. Compact light gray-white application content with Chinese sans-serif, subtle divider lines, one blue primary button per independent view. Two completely separate content-only screens without any topbar, search, navigation or title brand. Left wide monitoring home: “2026-11-27 检出 11 条提示，5 条待看” and beneath a blue “立即评估” plus plain “本次评估详情”. Next section has EXACTLY TWO separate FULL-WIDTH vertical rule rows on TWO different baselines, separated by a hairline border. FIRST full-width row “R5 回撤后修复 · 5 条提示” and arrow on right. SECOND full-width row UNDER it “R2 突破前高 · 3 条提示” and arrow on right. Do not turn these into chips, checkboxes or place them next to each other. Then two plain list rows: “万科A 000002”, “阶段回撤 18.02% · 修复 4.03%”; and “平安银行 000001”, “突破前高”. Right narrower separate hit detail: “万科A 000002”, “为什么命中”, “阶段回撤 18.02% · 修复 4.03%”, “前次同规则结果”, collapsed neutral “技术详情”, a single contextual action “准备复盘” with one line “预填条件后进入复盘”. No raw keys, no URLs, no fake charts, no meaningless column headers. Clean minimalist pragmatic desktop app surfaces.
```

</details>

<details>
<summary>06 导入与数据中心</summary>

```text
Use case: ui-mockup. Two front-on independent content crops only, no app header or tabs. Chinese compact DailyScreen Lite plugin target. White surfaces, slim slate dividers, readable neutral sans-serif, 8px controls, one blue action per crop. LEFT Import: “2 个来源待提交”, three outlined source mode controls “链接”, “文件”, “粘贴文本”, the short line “支持 CSV / TSV / GBK 或 UTF-8 文本、XLSX”, then just two rows “样例.csv” and “粘贴的文本”, blue “提交导入” and quiet “清空”, then “本次结果” with “提交后在这里查看结果”, then “最近导入记录” with a single row “2026-11-26 14:20 · 44 只 · 已发布”. RIGHT Data center: “行情覆盖至 2026-11-27，2 只待补齐”, blue “更新数据”, outlined “重试待补齐”, short section “待补齐” containing only “平安银行（000001） · 缺少最近交易日行情” and “万科A（000002） · 缺少换手率”, then simple unboxed single line “42 / 44 只成功”, closed disclosures “展开全部 44 只” and “说明”, and tiny “时间为北京时间”. No facts repeated in detail under the header, no successful stock list, no invented metrics, raw IDs, gradients or decorations.
```

</details>

<details>
<summary>07 文案与恢复</summary>

```text
Use case: ui-mockup. Create an implementation-reference PNG for the user's own Chinese DailyScreen Lite tool. Front-on 2D plugin UI, cool light-gray background, white surface, navy text, sparse neutral dividers, subdued blue current tab and sharp blue primary button, 8px controls, compact Chinese sans-serif text. No loud decoration, device frame, annotations, duplicate sections, additional UI features, or proprietary website rendering. Follow all structural constraints literally, text in quotes is verbatim.
Three separate compact UI content crops with no page header, no top bars, no host chrome, no surrounding page context, no rows of example dashboards. Left candidate feedback card: exactly “这次操作是否生效还没确认，重试不会重复处理”, filled “重新确认” and collapsed “技术详情”. Center data status: one row “示例证券 600123”, neutral pill “状态待确认”, time below “2026-11-27 16:30”, “时间为北京时间” once. “状态待确认” is informational, no action adjacent. Right delete confirmation: “删除观察组？”, “将移除此组的 3 条成员关系”, neutral “取消” with visible focus ring, and a muted red outline “删除观察组”. Each is a small flat, realistic UI component, no secondary captions, no current activity copy or extra buttons.
```

</details>

<details>
<summary>08 视觉语言</summary>

```text
Use case: ui-mockup. Reference image for Chinese DailyScreen Lite stock chart component. Exactly TWO matching front-on views side by side, left LIGHT and right DARK. Content-only, no brand, toolbar of global app, tabs, search, popovers, page navigation, company paragraphs, sales or fundamentals. Both views exactly same layout and same price/time data. Three stacked pieces: first at top, “平安银行 000001” in 22px semibold and “当日收盘 12.36 元” in 17px semibold, then three terse numeric fields “开盘 12.28”, “最高 12.42”, “最低 12.20” lined up with tabular digits. Second below, a compact segmented control “日线 / 周线 / 月线” with a PALE TINT on “日线” even in dark mode, plus two outline zoom icons. Then a medium-sized authentic chart with simple identical red-up green-down Chinese candlesticks, 12px YYYY-MM-DD dates and numeric axes. The dark chart canvas must be exactly the same deep slate as its dark surface and the light canvas same white as its surface. Third UNDER the chart only, a single subdued caption “前复权 · 截至 2026-11-27”. No primary buttons in this chart crop. No fake logo, gradients, external frames, unnecessary copy, measurements beyond the designated examples or callout arrows. Flat restrained CSS-like visual style.
```

</details>
