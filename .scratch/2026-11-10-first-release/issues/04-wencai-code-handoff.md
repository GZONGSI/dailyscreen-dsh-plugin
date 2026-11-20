# 04: 问财两端一键代码交接

**What to build:** 在 Web 完成一次页面助手安装与连接后，或在官方 Desktop 使用受管网页承载，从问财当前完整结果一键预填导入草稿，也可下载同一代码集合的 TXT。

**Blocked by:** 02：导入、候选归类、观察与笔记

**Status:** done

- [x] Web 助手的安装、连接和未连接状态有清楚入口与下一步，使用独立测试浏览器和问财登录状态。
      — 「问财」工作区提供「下载页面助手（ZIP）」（版本、文件清单来自插件 Host 路由）、安装步骤、「打开问财结果页」「重新检查连接」；未安装助手时 8 秒后明确显示「没有检测到页面助手」并给出安装/刷新/启用扩展的下一步，同时保留下载入口。独立 headless Edge 加载 `resources/page-assistant` 后完成报到与读取；未装助手的独立浏览器核对未连接状态。
- [x] 在两端分别完成真实登录、查询及完整分页核对；保留前导零，只交接股票代码，不将重新查询或当前可见行冒充完整结果。
      — Web 用独立浏览器和 Lite 已保存的问财登录态（只读，不打印 Cookie）真实读取 `股价大于500元`（声明 7、1 页）与 `股价大于100元`（声明 123、3 页、去重 123），结果卡显示完整才允许交接。Desktop 在当前官方 Electron 窗口由用户完成一次真实登录，受管 guest 真实读取 `股价大于500元`（声明 7、1 页）与 `股价大于100元`（声明 124、3 页、去重 124）。读取只翻当前结果页分页，不用重新查询或可见行冒充；完整性按“声明总数 == 去重代码数 == 实际读取页数覆盖”核对，前导零按字符串保留。
- [x] 两端把同一代码集合交给[02_2 的导入草稿](02_2-import-formats-and-drafts.md)或输出为 TXT。工作台显示预填的代码，已有编辑时保留用户选择。候选只在用户明确提交后由现有导入流程发布，识别和去重沿用该入口。
      — 传入导入页调用既有 `import.draft.handoff`，只登记一次待处理交接；草稿卡显示「新交接」、来源、代码数和「预填：」代码预览，用户选择「追加到草稿」后只补草稿里没有的代码。Web 在已有 4 行草稿上追加 7 个读取代码（重复不追加）后为 10 行，候选总数保持不变；Desktop 在已有 3 行草稿上追加 7 个代码（修订 2，10 行），验收后已恢复为原 3 行（修订 3）。两处均未因交接/保存草稿发布候选，只有明确提交草稿才走导入。
- [x] Desktop 用实际包验证自有租约 guest 的页面结果读取；不依赖其他页签私有对象，也不修改宿主源码。
      — 插件通过 `window.dshDesktop.browser.acquire('dailyscreen-wencai')` 取得自有租约，创建 `name=lease`、匹配 `partition`、`src=about:blank#lease` 的 `<webview>`，`dom-ready` 后才导航；`executeJavaScript` 注入与 Web 助手相同的 `extract.js` 并轮询读取 job。实际窗口里完成真实登录、单页/多页读取；未使用官网侧栏页签或其他页签对象，也未改宿主源码。
- [x] TXT 由插件主界面使用公共文件保存能力输出，分别核对 Web 下载和 Desktop 的实际保存/取消结果。
      — Web 使用 `fileActions.save(..., 'download')`，独立浏览器 `Browser.setDownloadBehavior` 收到 `wencai-股价大于500元-20261120.txt`（7 行、49 字节），内容与读取结果一致；界面未出现“没有公共文件保存服务”。Desktop 使用同一 `fileActions.save` 的 `saveAs`：第一次弹出原生保存框后取消，界面显示「已取消保存，没有写出 TXT。」；第二次保存到 `C:\Users\user\Downloads\wencai-股价大于500元-20261120.txt`（7 行、49 字节，内容与读取结果一致），界面显示实际保存路径。
- [x] 切换和停用时释放 guest、连接及监听；遇到宿主公共能力限制保留具体原型证据，按既定流程反馈，不能静默降低首轮范围。
      — Desktop 页签切走再切回，面板显示「第 1 次创建」→「第 2 次创建」，说明旧 guest 已释放并重新 acquire；页签切走后连接与监听随组件停用解除。停用插件后侧栏 DailyScreen 条目和 `/dailyscreen/api/status` 一起消失（404），guest 随 webview 卸载；重新启用并刷新后路由恢复（401），问财分区登录态仍在，直接打开结果页可读。Web 切走页签释放连接与监听，重新打开复用命名窗口并重新握手；未关闭用户正在看的问财标签页。未发现需要降低首轮范围的宿主能力限制。

**验证归属：** 共享交接契约只维护一套样例；Web 助手连接与跨页交接、Desktop guest/保存/释放各测自身差异。登录和完整结果分别实测，导入事务与候选规则直接复用 02，不从两端再次复制测试。

## Comments

### 2026-11-20 实现与两端验收

**实现**

- 共享契约：`src/contracts/wencai.ts`（消息协议、来源校验、代码规范化、完整性、TXT 文件名/正文、页面承载接口），纯规则在 `tests/wencai-contract.test.ts`。
- 页面助手：`resources/page-assistant/{manifest.json,extract.js,content.js,README.md}`。MV3 无后台、无权限、只匹配 `*.iwencai.com`；`extract.js` 只读 DOM、不访问网络/Cookie；页面助手只做 hello/ping/read 消息桥，进度/结果/错误按 requestId 回传。
- Host：`src/host/{zip.ts,assistant-package.ts}` 与 `routes.ts` 三个只读路由 `/dailyscreen/api/wencai/assistant`、`/assistant.zip`、`/assistant/extract.js`，都走现有会话认证；`createApiHandler(runtime, authenticate, assistant?)`。ZIP store-only、CRC 正确、固定时间、同样输入字节稳定。
- Client：`src/client/wencai-assistant.ts`（Web 窗口/消息/超时/停顿）、`wencai-desktop-guest.ts`（自有租约 guest/注入/轮询/释放）、`wencai-transfer.ts`（交接/TXT）、`wencai-workspace.tsx`（问财页签，排在「导入」前）、`index.tsx`（导航与 `fileActions` 服务等就绪后再取）。草稿回执增加 `codePreview`（Python `imports/drafts.py` 与两处测试断言），草稿卡显示预填代码。
- 上限：读取最多 5000 个代码、200 页、单页 20 秒、整次 6 分钟、90 秒无进度即失败；不完整时拒绝交接并说明原因。
- 自动探测：页面助手报到时结果页通常还在 loading；Web 用 ping 重查、Desktop 用 `probe()` 重查，最多约 60 秒，结果页/登录页出现即停止。

**验证**

- 包：`dailyscreen-plugin-0.4.0-wencai.1.tgz`，76 文件，SHA-256 `8fd8c7bc5d497c7a4c69955470c4b259ffe27334d129e54b591d41fb79fbc30f`。
- 静态/测试：`pnpm run typecheck`、84 项 Node 测试、265 项 Python 测试通过；`pnpm run host:verify` 与 `pnpm run desktop:verify` 在代码包 `b6a679c8…` 上通过（桌面 verify 使用新的空测试数据目录 `data-04-final`）；随后补充 README 合规条款，最终包仅文档不同，代码与测试未变；`pnpm run pack:plugin` 核对包内 4 个页面助手文件。
- Web：`pnpm run wencai:verify` 在隔离 Web 宿主（`.local/dev-rework`，DSH `0.2.2-rc.5`）上 73 项检查全部通过；真实问财读取 7/123 个代码（1/3 页）、传入导入草稿、TXT 下载与未连接状态；结果 `.local/acceptance/wencai-web-report.json`、日志 `.local/wencai-verify-final.log`。
- Desktop：当前官方 Electron 窗口（DSH `0.2.2-rc.5`）用 UI Automation 完成：受管页面登录后读取 7 与 124 个代码；传入导入草稿（已有内容保留、不发布候选）；TXT 取消与保存；切页签前后“第 1/2 次创建”；停用→侧栏/路由消失→重新启用→分区登录态仍在。最终包安装并刷新后，在窗口里再次读取 `股价大于500元`（7 个代码、声明 7）通过。证据 `.local/acceptance/desktop-wencai-guest-login.png`、`desktop-wencai-multi-read.png`、`desktop-wencai-final-read.png`、`desktop-wencai-disabled.png`、`desktop-wencai-txt.txt`。

**边界与说明**

- Desktop 这一轮窗口验收使用日用数据目录，不是独立 `dataDir`：交接把 7 个代码追加到草稿（修订 2，10 行）；验收后已用插件 UI 把草稿恢复为原 3 行（修订 3）。交接记录与回执仍留在日用库，候选与批次未变。独立 `dataDir` 的桌面窗口复验留给 08。
- Web 登录态来自 Lite 运行目录里已保存的问财 Cookie（只读、未打印/未提交）；不是重新输入账号密码。若会话失效，`wencai:verify` 会在“真实结果页”断言处失败并提示重新登录。
- Desktop 真实登录由用户在当前窗口的受管页面完成一次；guest 分区登录态只在应用进程存活期间保留，宿主重启后需重新登录。
- 问财页面结构不是稳定契约；提取器依赖当前结果表/分页 DOM，结构变化时会如实报不完整而不是伪造完整。自动化/嵌入可能受问财服务条款限制，个人使用之外的分发需先核对条款。
- 本轮没有覆盖：完整宿主重启后的问财交接读回、独立 `dataDir` 的桌面窗口复验、显示缩放/窄面板下的完整问财视图、Windows 保存对话框之外的异常路径。


**提交**

- `fc73bc5` 工单 04 问财两端代码交接（实现、测试、页面助手包与两端验收记录）
- `22061f0` 补充根 README 与页面助手 README 的合规与使用边界（非官方、遵守问财条款、最小读取、禁止转售/批量/对外服务、商业分发需许可、无担保、许可证状态）


**合规说明（2026-11-20）**

- 根 README.md 与 resources/page-assistant/README.md 增加合规与使用边界：非官方、遵守问财/同花顺条款与 robots、不绕过登录/验证码/付费/限流、只读当前结果页已显示的 6 位代码、不转售/不批量/不对外数据服务、商业分发需自行取得许可、按现状提供无担保、许可证未声明（UNLICENSED）。最终包 76 文件、SHA-256 8fd8c7bc5d497c7a4c69955470c4b259ffe27334d129e54b591d41fb79fbc30f，仅 README 文档相对已验证代码包 b6a679c8… 变化。

### 2026-11-20 复审修复

- 交付包 `0.4.0-wencai.2` 含 76 个文件，SHA-256 `eae549fabe2c6702a6bb73233da86ea95303c0b5b47ad2409e8e5edeba4537f5`。逐文件比对确认，相对实际验收包 `afc2455a07ebaf435849d7ba8f8856b999a7dadb2141380840e396402f80fea8`，仅改动工作台的一句草稿提示。页面助手 `1.1.0` 从当前工作台下载并绑定其来源，升级时停用旧版。
- 两端按股票代码表头读取，查询地址、声明总数和分页证据用于完整性核对。不完整时两个去向均禁用。空草稿在交接事务内直接预填，已有正文或未保存编辑时由用户决定。TXT 通过宿主公共保存服务输出。Web 切走会取消页内读取。Desktop 按本次读取身份收取结果。
- 类型检查、89 项 Node 测试、266 项 Python 测试与打包通过。本地夹具覆盖错误来源、切走取消后重新读取、缺值成交量误读、同总数换问句、空草稿回执重放及保存服务缺失。
- Web 在独立 `data-wencai04-fixed-20261120` 复验通过。真实查询分别读取 7 个代码（1 页）和 123 个代码（3 页）；浏览器下载新版 ZIP 与同集合 TXT，空草稿一键预填，已有草稿可保留。证据为 `.local/acceptance/04/2026-11-20T05-48-44-550Z/wencai-web-report.json`。
- 官方 Desktop 隔离宿主用同一验收包和新的 `data-wencai04-fixed-20261120` 完成 `desktop:verify`。在当前官方 Electron 窗口也确认运行 `0.4.0-wencai.2`，诊断显示 `.local/desktop-window-04-review/data` 后执行交接。真实单页读得 7 个代码，一键预填修订 1，候选数仍为 0。原生 TXT 保存和取消均通过，文件 49 字节，与测试库草稿和交接记录逐行一致。切换页签后观察到第 2 次创建 guest。问财随后显示当日免费次数已用完，桌面多页本轮未复验。证据为 `.local/acceptance/04/desktop-window-review/desktop-report.json`。
- 日用桌面在线安装时，pnpm 在重命名插件目录时返回 `ERR_PNPM_EPERM`。清单和锁文件已指向本轮验收包，从隔离宿主已核对的同一包恢复了 76 个文件，停用再启用后窗口显示新版。验收结束还原了临时 Profile 配置，独立测试 worker 已退出。类似错误见 [DSH Discussion #12254](https://github.com/deepseek-ai/deepseek-harness/discussions/12254)。

### 2026-11-20 Web 连接简化

- 页面助手 `1.2.0` 使用通用 ZIP，安装后在工作台点「连接」。首次连接和工作台地址变化时，在浏览器助手弹窗确认地址，之后同一来源直接复用。确认前只回报等待确认，结果消息仅发送给已确认来源的打开方。
- `0.4.0-wencai.3` 包含 78 个文件，SHA-256 `40abfdb849908833ddd30a23e33474047593c1b54801bc838ba7a7694178beec`。类型检查、89 项 Node 测试和 266 项 Python 测试通过。
- `wencai:verify` 用独立浏览器和本地问财夹具通过确认、重连、单页 7 个代码、三页 123 个代码、草稿和 TXT。重连复用当前结果页，本轮未发起真实问财查询。`desktop:verify` 使用同一包通过官方桌面宿主隔离核对。Web 证据为 `.local/acceptance/04/2026-11-20T07-53-26-960Z/wencai-web-report.json`。
- README、开发文档和测试文档记录问财每日 50 次免费选股及联测节制规则。日常回归使用夹具，确需真实联测时每轮只用一个代表性问句，遇到额度提示停止。
