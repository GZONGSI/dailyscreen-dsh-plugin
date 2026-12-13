# DailyScreen 问财页面助手

这是供 DSH Web 使用的非官方浏览器扩展。DSH Desktop 已内置问财页面，无需安装此助手。

点击读取后，助手会自动翻页提取股票代码。[《问财用户协议》第 3.5（3）条](https://eq.10jqka.com.cn/activepage/wencaiAgreement.html)限制自动抓取和复制。请仅在获得相应许可时使用此功能。

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单，在 `https://www.iwencai.com` 注入脚本，使用扩展本地存储保存已确认的工作台来源 |
| `extract.js` | 两端共用的提取器：`globalThis.__dailyscreenWencai.probe()` / `startRead(onProgress)`；也供 Desktop 通过 `executeJavaScript` 注入 |
| `content.js` | 只向用户确认来源的 `window.opener` 报到，响应探测、读取和取消 |
| `connect.html`、`connect.js` | 浏览器扩展弹窗，展示待连接的工作台地址，由用户确认 |

## 安装（Edge / Chrome）

1. 在 DailyScreen「问财」工作区展开「首次安装页面助手」，下载 ZIP 并解压。
2. 在浏览器扩展管理页（Edge 的 `edge://extensions` 或 Chrome 的 `chrome://extensions`）启用开发人员模式，加载解压后的 `dailyscreen-wencai-assistant` 文件夹。
3. 回到工作台点「连接」。首次连接时，在打开的问财标签页，从浏览器扩展菜单打开「DailyScreen 问财页面助手」，核对工作台地址并点「允许连接」。

助手记住当前浏览器配置最近确认的工作台地址。地址变动后点「连接」并确认新地址即可。工作台使用 HTTPS 或本机回环地址。

从 1.1.0 或更早版本升级时，停用旧版并加载 1.2.0 一次。

## 读取和传递的数据

- 助手向你确认过的 DailyScreen 工作台发送页面状态、地址、标题、问句和结果总数。点击读取后，助手通过 `postMessage` 回传进度和 6 位股票代码，保留前导零。
- 助手在浏览器本地保存已确认的工作台来源，不读取账号密码或 Cookie。
- 上限沿用共享契约：最多 5000 个代码、200 页、整次读取 6 分钟；超限会在结果里说明未读完整。
- 完整性规则：页面声明总数 == 实际去重代码数，且读取页数覆盖总页数，才标记 `complete`；
  页面没有总数、某页为空、翻页超时或跳登录页，都会返回 `complete:false` 和具体原因。

## 未连接时怎么办

DailyScreen 没有收到页面助手、显示“没有检测到页面助手”时，按顺序检查：

1. 扩展已安装并启用，版本 1.2.0 或更高。
2. 问财页面是 `https://www.iwencai.com/...` 的结果页，不是登录页或首页。
3. 在问财页面正常登录；登录后刷新结果页。
4. 回到 DailyScreen 点「连接」，根据页面提示确认工作台来源。

问财查询额度以账号页面显示为准，优先复用已经打开的结果页。

## 合成夹具

`tests/fixtures/wencai-result-fixture.html` 模拟问财结果页结构（结果标题「选出A股 N」、
「已选条件」标签、分页、代码在第 3 个 `td`），默认 23 条 / 每页 10 条 / 共 3 页，可用 URL 参数或
`window.__fixture` 配置：

- `?total=23&pageSize=10`：结果数与每页条数。
- `?declared=25`：结果标题显示的总数与实际结果数不一致，用于验证“不完整”。
- `?chip=104`：条件标签上的命中数与结果总数不同（真实页面 104 对 103），用于验证总数只认结果标题。
- `?emptyPage=2`：让第 2 页没有结果行，用于验证空页导致的不完整。
- `?login=1`：渲染登录页，用于验证登录识别。
- `?delayMs=400`：翻页后延迟多少毫秒更新（真实问财约 400-500ms）。

夹具只用于本地验证，不随插件发布。
