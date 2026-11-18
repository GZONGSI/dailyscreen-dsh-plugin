# 记录：DailyScreen 开发预设（dailyscreen-dev）

日期：2026-11-10。状态：**配置包已生成并安装到当前 Profile，预设行已激活；新会话行为尚未验证。**

## 1. 实际环境

| 事项 | 实际值 | 取得方式 |
| --- | --- | --- |
| 宿主版本 | `0.2.2-rc.1`（官方目标版本，一致） | `plugin_manager list_bundles` 中 base/web-app bundle 的 `version` |
| 宿主形态 | 官方 Desktop（Electron），非独立 Web 服务器 | 进程命令行 `DeepSeek Harness.exe --expose-internals …\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js` |
| Web GUI | `http://127.0.0.1:50981` | 运行上下文 |
| 工作区 | `D:\Program Files\Dailyscreen\dailyscreen-dsh-plugin`（Git `main`，基线 `b3a5952`） | `git status` |
| DSH Home / Profile | `C:\Users\user\.dsh` / `desktop` | 进程环境 `DSH_HOME`、`DSH_PROFILE` |
| Profile 既有 bundle | `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@linxin666/dsh-client-ui-git-graph` | `profiles\desktop\package.json` |
| Profile 所有权 | Electron 独占管理（CLI `dsh --profile desktop --dump-config` 被拒绝：`profile "desktop" is managed exclusively by the Electron application`） | 只读命令，exit 1 |
| 既有预设 | `standard`(1)、`ptc`(2)、`minimal`(3)、`cordis`(4) | `@deepseek-ai/dsh-web-app@0.2.2-rc.1/presets/*.patch.yml` |

因此本次**在当前 Profile 内新增一个独立预设**，不新建实例、不切 Profile、不改宿主源码。

## 2. 交付物

- 配置包目录：`.scratch/2026-11-10-dsh-dev-preset-validation/dailyscreen-dev-preset/`
  - `package.json`：`dailyscreen-dev-preset@0.1.2`（首版 0.1.0，经两次修复），`dsh.bundle.patch: ./cordis.patch.yml`
  - `cordis.patch.yml`：插入 `preset-dailyscreen-dev` 行
- 预设身份：`id: dailyscreen-dev`，Loader 行 id `preset-dailyscreen-dev`，显示名「DailyScreen 开发」，`order: 5`
- 安装形态：pnpm `link:` 依赖，指向上述工作区目录（`profiles\desktop\package.json` 中 `"dailyscreen-dev-preset": "link:D:/Program Files/Dailyscreen/dailyscreen-dsh-plugin/.scratch/2026-11-10-dsh-dev-preset-validation/dailyscreen-dev-preset"`）

## 3. 与 Creator（`cordis`）的差异

基础是 `@deepseek-ai/dsh-web-app@0.2.2-rc.1` 的 `presets/cordis.patch.yml`，逐条照抄工具、分组与 `isolate` 规则，只改三处：

1. **预设身份**：`id`/`name`/`description`/`order`。
2. **persona**：在 `You are a coding agent powered by the {{model}} model` 之后补充本项目说明——经 DSH 公共扩展点开发（工作区 bundle → 安装到目标 Profile → 新会话验证）、不动宿主源码与日用配置、按 AGENTS.md / `docs/architecture.md` / `docs/testing-and-recovery.md` 办事、按当前工单推进。未复制整篇文档进系统提示。
3. **skills 来源写法**：Creator 用 `createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')` 定位自带 `skills/`。本 bundle 的补丁文件在仓库工作区，`baseUrl` 是否指向 dsh 安装目录不确定，故改为依次尝试 `process.argv[1]`、`baseUrl`（`typeof` 保护），返回**单个字符串**；两者都失败时返回 `os.tmpdir()/dsh-skills-missing` 这样的字符串路径：
   - 技能来源与 Creator 相同；
   - 解析失败只少技能，不会让预设因 config 非法而无法启动。

保留：`agent-instructions`(65536)、`time-context`、`tool-bash`/`tool-pwsh` 平台开关、`tool-fs`(applyPatch false)、`tool-fs-search`、`tool-jobs`、`tool-schedule`、`command-goal`/`tool-goal`、`planning`(plan-mode)、`compaction` 组、`delegation` 组、`tool-ask-user`、`tool-todo`、`tool-web`、`tool-cordis`、`tool-skill`、`present`、`tool-plugin-manager`、`tool-plugin-market`。

执行器：不挂 `@deepseek-ai/dsh-tool-executor-ptc`，由宿主 `tool-executor-native` 承担，即 **Native** 执行。

## 4. 安装与激活证据

| 检查 | 结果 |
| --- | --- |
| `plugin_manager install_bundle` | `application: applied`，`bundle: dailyscreen-dev-preset`，最终 `version: 0.1.2`，pnpm 退出码 0 |
| 补丁内容更新后重新应用 | `set_bundle(false)` → `set_bundle(true)`，以及两次 `remove_bundle` + `install_bundle`，均 `applied` |
| `cordis_inspect_query` `Config.listConfigs`（`name: @deepseek-ai/dsh-agent-preset`） | 5 行，含 `include:preset-dailyscreen-dev`，`status: schema`（与四个内置预设同状态） |
| `plugin_manager list_plugins` | `include:preset-dailyscreen-dev`：`enabled: true`，`fiberPhase: active`（与内置预设同状态） |
| `profiles\desktop\cordis.patch.yml` | 安装前后一致，未写入本次预设（预设由 bundle 补丁提供） |
| 其他预设 | `standard`/`ptc`/`minimal`/`cordis` 全部 `active`，未改动 |
| 默认新任务预设 | 未改动（未触碰 `agent-preset-registry` 的 `default`/`selectedDefault`） |
| 模型/主题/权限/凭据 | 未改动 |

技能目录解析逻辑用独立 Node 进程验证过：以宿主入口脚本为锚点时，`createRequire(anchor).resolve('@deepseek-ai/dsh-agent-preset/package.json')` 命中 dsh 安装内的包并返回其 `skills/`；锚点无效时返回空列表，不抛错。

安装过程唯一告警与本次无关且为既有问题：`ui-git-graph (@linxin666/dsh-client-ui-git-graph): failed to import … Cannot find package '@deepseek-ai/schemastery'`（该 bundle 在本次操作前即 `fiberPhase: null`）。

## 5. 尚未验证

- **新会话实际行为**：预设行已激活，但没有以 `dailyscreen-dev` 身份新建会话，因此 persona 文本、技能目录、工具清单尚未在真实会话里核对。验证方法见下。
- **PTC 变体**（`dailyscreen-dev-ptc`）：未创建，按交接文档为可选项。

新会话验证消息（C 段探针，可直接发给新会话）：

> 请读取 `docs/dsh-development-handoff.md`，只执行 C 的最小检查：核对当前预设身份、读取项目文档、搜索、在验证目录写入并读回小文件、执行环境命令、检查 Cordis 工具与所需 Skills。复用 A 的探针，不开始业务工单；逐项报告实际通过和未通过内容。

其中「Skills」一项要看目录里是否有 `cordis-plugin-development`、`editing-cordis-compositions`、`cordis-composition-reference`；缺这三项说明技能目录表达式回退成了空列表，需要改锚点。

## 6. 撤销

1. 先把该 Profile 里使用本预设的会话切回 `standard` 或 `cordis`；
2. `plugin_manager` → `action: remove_bundle`，`target: dailyscreen-dev-preset`（会自动移除 `profiles\desktop\package.json` 里的 link 依赖与 bundle 条目）；
3. 确认 `Config.listConfigs` 不再有 `include:preset-dailyscreen-dev` 后，再删除 `.scratch/2026-11-10-dsh-dev-preset-validation/dailyscreen-dev-preset/`（该目录是 link 目标，先删目录会让已安装 bundle 失效）。

不要整份清空 Profile 的 `package.json` / `cordis.patch.yml`；也不要手改这两份文件来代替管理入口。

## 7. 取舍说明

- 只在工作区生成一个 bundle、只插入一个预设行：符合「只新增本次独立预设」，也不与 Creator 的完整能力清单分叉。
- 没有把 `cordis` 的能力列表再复制一份成第二个长期维护的预设（PTC 变体留到确有必要时再做）。
- persona 只加项目定位与文档指路，项目规则继续由 `AGENTS.md` 与 `docs/` 承载，避免系统提示与文档双份漂移。

## 8. 故障排查与修复（11-10 11:20–11:55）

用户报告该预设加载失败，界面诊断原文：

```
skill-filesystem (@deepseek-ai/dsh-skill-filesystem): invalid config:
- $customSkillDirs[0] expected string but got C:\...\dsh-agent-preset\skills (at customSkillDirs:0)
```

**根因**：`customSkillDirs` 是 `string[]`，我写的 `!!js` 表达式返回的是 `[path]`（数组），元素因此不是字符串。路径本身从头到尾都是对的（就是 Creator 用的 `@deepseek-ai/dsh-agent-preset\skills`），错的只是返回值形状。

用 Desktop 自身的 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`，可读 `app.asar`）在安装前直接验证：

| 验证 | 结果 |
| --- | --- |
| 解析锚点：bundle 补丁文件路径 | `MODULE_NOT_FOUND`（首版照抄 `baseUrl` 时因此解析不到） |
| 解析锚点：宿主入口脚本 `…\dsh-desktop-host\lib\index.js`（进程 `argv[1]`） | 解析到 `…\app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset` ✓ |
| 解析锚点：dsh 安装根目录（进程 `argv[2]`） | `MODULE_NOT_FOUND`，已从锚点列表移除 |
| 修正后表达式取值 | `typeof === 'string'`，指向的目录存在，含 `agent-experience`、`cordis-composition-reference`、`cordis-plugin-development`、`editing-cordis-compositions` |
| `skill-filesystem` 真实 Config schema 校验 | `customSkillDirs: [<字符串>]` 通过 |
| 反证：旧的数组写法 | 抛出与用户诊断**逐字一致**的 `$.customSkillDirs[0] expected string but got …` |
| 其余 10 处字面配置逐条对包 schema 校验 | 全部通过；`plan-mode` 走 `resolveConfig` 校验通过（2358 字符 section） |

修复内容：表达式改为返回单个字符串；`baseUrl` 用 `typeof` 保护（避免宿主不提供该变量时抛 ReferenceError）；两个锚点都失败时返回 `os.tmpdir()/dsh-skills-missing` 这样的字符串路径（技能缺失但不让预设启动失败）。bundle 版本 `0.1.1 → 0.1.2`，`remove_bundle` + `install_bundle` 重建组合后行状态为 `status: schema` / `fiberPhase: active`。

**仍未验证**：以 `dailyscreen-dev` 身份新建会话后的实际行为（persona 文本、工具清单、技能目录），即交接文档 C 段。
