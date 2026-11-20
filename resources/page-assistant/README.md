# DailyScreen 问财页面助手

一个只在问财（`*.iwencai.com`）结果页运行的轻量 MV3 扩展。它把当前查询结果页里
**全部页的 6 位股票代码**读出来，通过 `postMessage` 交给打开它的 DailyScreen 页面；
不保存、不上报名称或行情字段。

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单，只声明 `*.iwencai.com` 上的 content script，无权限、无后台、无网络请求 |
| `extract.js` | 两端共用的提取器：`globalThis.__dailyscreenWencai.probe()` / `startRead(onProgress)`；也供 Desktop 通过 `executeJavaScript` 注入 |
| `content.js` | 页面助手桥：向 `window.opener ?? window.parent` 报到，转发 ping / read 的进度、结果与错误 |

## 安装（Edge / Chrome）

1. 打开扩展管理页：Edge 用 `edge://extensions`，Chrome 用 `chrome://extensions`。
2. 打开右上（Chrome）或左侧（Edge）的「开发人员模式」。
3. 点「加载解压缩的扩展」，选择解压后的 `dailyscreen-wencai-assistant` 文件夹（仓库源码目录是 `resources/page-assistant`，ZIP 顶层目录与其内容相同）。
4. 确认扩展「DailyScreen 问财页面助手」已启用、版本为 1.0.0。
5. 回到 DailyScreen，刷新或重新打开问财结果页，再读取。

修改扩展文件后，在扩展管理页点该扩展的「重新加载」，并刷新问财页面。

## 能读什么、不读什么

- 读：当前问财选股结果页全部页的 6 位股票代码（字符串，保留前导零），以及页面显示的
  结果总数，用于核对是否读全。
- 不读：股票名称、行情、财务字段、Cookie、账号信息；不发起任何网络请求，不写文件。
- 代码只通过 `postMessage` 发给打开该页面的 DailyScreen 页面（opener 或 iframe 父页面）。
- 上限沿用共享契约：最多 5000 个代码、200 页、整次读取 6 分钟；超限会在结果里说明未读完整。
- 完整性规则：页面声明总数 == 实际去重代码数，且读取页数覆盖总页数，才标记 `complete`；
  页面没有总数、某页为空、翻页超时或跳登录页，都会返回 `complete:false` 和具体原因。

## 未连接时怎么办

DailyScreen 显示“未连接”或收不到页面助手时，按顺序检查：

1. 扩展已安装并启用，版本 1.0.0；改动过扩展文件后已点「重新加载」。
2. 问财页面是 `https://www.iwencai.com/...` 的结果页，不是登录页或首页。
3. 在问财页面正常登录；登录后刷新结果页。
4. 从 DailyScreen 里打开问财页面（而不是在普通浏览器标签页单独打开），
   让页面能通过 `window.opener` 或 iframe 父页面与插件通信。
5. 仍连不上时刷新问财结果页，或关闭后从 DailyScreen 重新打开。

## 合成夹具

`tests/fixtures/wencai-result-fixture.html` 模拟问财结果页结构（总数元素、分页、代码在第 3 个
`td`），默认 23 条 / 每页 10 条 / 共 3 页，可用 URL 参数或 `window.__fixture` 配置：

- `?total=23&pageSize=10`：结果数与每页条数。
- `?declared=25`：页面显示的总数与实际结果数不一致，用于验证“不完整”。
- `?emptyPage=2`：让第 2 页没有结果行，用于验证空页导致的不完整。
- `?login=1`：渲染登录页，用于验证登录识别。
- `?delayMs=400`：翻页后延迟多少毫秒更新（真实问财约 400-500ms）。

夹具只用于本地验证，不随插件发布。
