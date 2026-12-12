# ZCode 离线 fork 分歧清单（合并上游后核对用）

himaps/ZCode 是 zai-org/ZCode 的 fork（不向上游 PR），为国产化离线环境维护以下分歧。
**每次合并 upstream/main 后按本清单逐项核对**；上游改动碰撞到这些区域时，以本清单意图为准重放。

## 1. 离线 UI 收敛

| 分歧 | 位置 | 手段 |
| --- | --- | --- |
| 移动端远程控制入口关闭 | `packages/desktop/src/renderer/src/main.tsx` `<Root>` | `webRemoteControlFeatureEnabled={false}`（现成 feature flag，Root.tsx 同时 gate 轮询） |
| 个人信息弹窗【升级】菜单项移除 | `WorkspaceSidebarFooterUsageSummary.tsx`（UsageSummaryContent） | 删 upgrade `DropdownMenuItem`；`onUpgradeClick` prop 链路一并移除（footer / SettingsPage / project-sidebar）；composer 内其他升级入口未动 |
| 个人信息弹窗【邀请好友】移除 | `WorkspaceSidebarFooter.tsx` | 删 rewards 菜单项 + `Gift`/`Badge` import + `useOpenRewards`；RewardsProvider/MarketingTouch 本体保留 |
| 界面语言仅中文/英文 | `packages/shared/src/protocol.ts` `UI_ENABLED_LOCALES` | 两处下拉（`settingsPageHelpers.tsx`、`WorkspaceSidebarFooter.tsx`）消费白名单而非 `SUPPORTED_LOCALES`；上游新增语言资源继续随包、类型不变。4.2.0 起 `SUPPORTED_LOCALES` 扩为 10 种（新增 es-ES/pt-BR/id-ID/hi-IN/tr-TR），白名单不受影响；`i18n/LocaleSwitcher.tsx` 按 `SUPPORTED_LOCALES` 循环切换，目前仅导出未挂载。合并后核对：语言下拉不得出现中英文以外选项；上游若挂载 `LocaleSwitcher` 或新增语言选择入口，须改为消费 `UI_ENABLED_LOCALES` |
| 语音输入组件移除 | `packages/ui/src/components/ai-elements/speech-input.tsx` | 文件删除（上游本就无挂载点，属孤儿组件；若上游将来挂载需重新评估） |
| provider 登录引导关闭 | `packages/ui/src/lib/rootStartupGate.ts` `shouldEnableProviderAvailabilityLoginEntryGuard` | 固定返回 false：内网/离线使用不配置云端账号，跳过【输入 API Key / 暂时跳过】引导直达主界面；激活门禁（ActivationGate）独立负责激活拦截 |
| 左下角【连接使用】入口移除 | `packages/ui/src/WorkspaceSidebarFooter.tsx` | ①删弹窗菜单末项【连接使用】（`app.login` 菜单项，点击会拉起云端账号登录，内网不可用）；②未登录时触发区仅保留头像，不显示"连接使用"文案（`getSidebarProfileBadge` 未登录 fallback 返回空串，span 条件渲染，aria-label 兜底 "ZCode"）；`onLogin` prop 类型保留但组件不再解构消费，传参无害（内网无账号登录入口）。合并后核对：菜单内不得再现 `app.login` 项，未登录 footer 不得出现 `sidebar.profile.notLoggedIn` 文案 |
| 复制/导出默认不含思考过程（新增开关） | `packages/shared/src/protocol.ts`（`AppSettings.includeThinkingInCopy`）、`validationAppSettings.ts`、`v4/ConversationTurnRow.tsx` `resolveAssistantCopyText(unit, includeThinking)`、`v4/ConversationTurnGroup.tsx`、`v4/conversationRowContext.ts`、`v4/SessionPane.tsx`、`settingsPageHelpers.tsx` + `SettingsPage.tsx` + i18n `settings.includeThinkingInCopy` | 复制/导出（Copy 与「导出为 markdown」共用同一 `text`）默认只取 `latestAssistantTextRow`（最终答案），不含前面的工作日志/思考文本与「已工作/提示」汇总；设置「复制/导出时包含思考过程」默认关闭，开启后还原为合并整轮助手文本 + 计划正文（上游原行为）。合并后核对：`resolveAssistantCopyText` 双参 + `includeThinkingInCopy` 开关须保留 |
| 右上角帮助菜单移除云端二级项 | `packages/ui/src/WorkspaceHelpMenuButton.tsx` | 删 用户社群 / 问题上报 / 提交漏洞 / 给产品提需求 / 检查更新 五项（4.0.0 起 提交漏洞改由 `useVulnerabilityReportUrl` 动态加载、检查更新改由 `useDesktopUpdateMenu`），保留 产品文档 / 导出日志 / 复制设备MID / 资源管理器 / **预装工具** / 关于；清理失效 icon（Users/MessageSquare/ShieldAlert/Lightbulb/RefreshCw）与 `useDesktopUpdateMenu`、`useVulnerabilityReportUrl`、`openFeatureRequest`、`handleOpenCommunity`。合并后核对：该菜单不得再现上述 5 项 |
| 预装工具（preinstalled-tools）功能 + 帮助菜单入口均保留 | `packages/desktop/src/main/index.ts`（`spawnPreinstalledToolsProcess` 正常启动，**不 gate**）、`packages/ui/src/WorkspaceHelpMenuButton.tsx`（保留 4.0.0 新增「预装工具」菜单项 + `PreinstalledToolsDialog`） | 4.0.0 新增 LibreOffice/QPDF/Pandoc/Poppler/Python 预装工具（coordinator 进程 + IPC + 自动安装 + 帮助菜单入口 + `package.json` `imports` 6 组 + `scripts/preinstalled-tools`）。**用户明确要求功能与菜单入口都保留**（离线可用：可整目录复制 `~/.zcode/preinstalled-tools` 到离线机分发）。合并后核对：帮助菜单须保留「预装工具」项（test id `workspace-help-menu-preinstalled-tools`）；main 内 `spawnPreinstalledToolsProcess` 不得被 fork flag gate |
| 托盘右键移除【检查更新】 | `packages/desktop/src/main/desktopTray.ts` | 删 production 分支的 检查更新 菜单项 + `ZCODE_PRODUCT_FLAVOR` import；保留 关于/导出日志/退出 及既有分隔。合并后核对：托盘菜单不得再现 `helpCheckForUpdates` 项 |
| 原生菜单 Help→【问题上报】移除 | `packages/desktop/src/main/desktopApplicationMenu.ts` | 删 `helpFeedback` 菜单项（`DesktopCommandIds.OpenFeedback`）；保留 资源管理器/导出日志/清除数据 |
| 任务右键/更多菜单【反馈问题】移除 | `TaskActionMenuContent.tsx`、`project-sidebar/grouped/task-context-menu-content.tsx` + 调用处 `TaskListItem`、`TaskListItemContextMenu`、`WorkspaceHeaderSections`、`grouped/task-row` | 删 `onOpenTaskFeedback` 菜单项及整条 prop/handler 链（含各 `handleOpenTaskFeedback`、`useFeedbackStore.openSubmit`、`buildTaskFeedbackDescription` 引用）。合并后核对：任务菜单不得再现 `taskList.feedback` 项 |
| 错误/连接态【反馈】按钮移除 | `ChatErrorBanner.tsx`、`v4/SessionSubscriptionErrorPanel.tsx`、`remote-connection/RemoteConnectionConnectingStep.tsx` | 删各「反馈/反馈问题」按钮 + `handleOpenFeedback` + `openFeedbackSubmit` + 反馈描述构造器（`buildErrorFeedbackDescription`/`buildRemoteConnectionFeedbackDescription`）与相关 import；仅该按钮消费的 `ChatErrorBanner` `remoteKind` prop 及 `ConversationComposer` 对应 `useOptionalTabStore` 选择器一并移除；保留 复制日志/重连/重试 等本地动作。4.2.0 起上游给反馈提交附带会话 ID（`ChatErrorBanner` 新增 `feedbackSessionId` prop + `ConversationComposer` 透传、各 `handleOpenTaskFeedback` 加 `sessionId`），随反馈入口一并移除。合并后核对：错误横幅/远端连接页不得再现 `chat.error.feedback`/`remoteConnection.feedback` 按钮 |
| quickpick【问题上报】指令移除 | `packages/ui/src/quickpick/quickPickCommands.ts` | 删 `id:"feedback"` 指令（`quickPick.command.feedback`）。合并后核对：quickpick 不得再现该指令 |
| 激活屏配色：机器码品牌红 / 激活码绿 | `packages/ui/src/activation/ActivationGate.tsx` | 机器码（注册码）4 词 span 由 `text-foreground` 改 `text-[#cf3d4f]`（定制图标品牌红，同启动屏 Z 徽章）；激活码 `<Input>` 由 `text-[#cf3d4f]` 改 `text-success`（成功绿，随主题）。二者颜色区分：红=发给维护者的机器码，绿=回填的激活码。合并后核对：机器码须保留 `text-[#cf3d4f]`、激活码须保留 `text-success` |
| Windows 启动左上/顶部黑闪修复 | `packages/desktop/src/main/desktopWindowChrome.ts` `buildDesktopWindowVisualOptions()` win32 分支 | win32 `backgroundColor` 由 `#00000000`（透明黑）改为不透明 `#1c1c1c` 并去掉 `backgroundMaterial:"acrylic"`，消除首帧前标题栏黑闪（代价：Windows 失去玻璃透明，改纯深色窗体，离线可接受）。仅改 win32，macOS/Linux 不动。合并后核对：win32 分支须保留不透明深色底 |
| 模型设置仅保留自定义供应商 | `settings/ModelProviderSection.tsx`（`FORK_OFFLINE_HIDE_PRESET_PROVIDERS` 置空 `presetProviders`）、`model-provider-section/useModelProviderNavigation.ts`（`FORK_OFFLINE_HIDE_PRESET_NAV_GROUP` 过滤 preset 组）、`model-provider-section/ProviderTemplatePicker.tsx`（`FORK_OFFLINE_HIDE_PRESET_TEMPLATES` 隐藏厂商模板，只留「创建自定义供应商」卡片） | 内网无法连接厂商模型服务，隐藏预置厂商（Z.ai/BigModel + 套餐）；聊天模型选择走 service catalog，不受本设置 UI 影响。合并后核对：模型设置须只呈现自定义供应商 |
| 分享功能整体移除 | `settings/settingsPageConfig.ts`（删 `shares` 段）、`lib/settingsNavigation.ts`（`SettingsSectionId` 去 `"shares"`）、`SettingsPage.tsx`（删 `SettingsShareManagement` 分支与值导入；**保留** `onOpenTask` prop 及其类型导入 `SettingsShareTaskTarget`）、`WorkspaceHeaderSections/WorkspaceHeaderActionSection.tsx`（删右上角 `ConversationShareMenu` 触发）、`v4/SessionPane.tsx`（`FORK_OFFLINE_DISABLE_CONVERSATION_SHARE` gate 会话内 `ConversationSharePopover`+选择面板） | 分享依赖云端分享服务器，内网不可用。`conversation-share-interaction/` 模块文件与 `ConversationShareMenu.tsx` 暂留为死代码（未删模块清单/architecture-policy，降低合并面）。**`onOpenTask`/`handleOpenTaskFromSettings` 传参链保留**（`root/types.ts`、`RootWorkspaceContent.tsx`、`WorkspaceSettingsLayer.tsx`、`useRootWorkspaceActions.ts` 与上游一致）：它是「从设置页跳到指定会话」的纯本地导航，4.2.0 起上游「受管 worktree」设置页复用它从列表打开任务（3.18.2–4.0.0 期间曾因唯一使用者是分享管理而随分享一并删除，4.2.0 合并时恢复）。合并后核对：设置无「分享管理」段、右上角无【分享会话】、会话内无分享气泡；上述 4 个 root 文件须与上游一致 |
| 设置移除「自动下载并安装更新」 | `settingsPageHelpers.tsx`（删 SettingsRow+props）、`SettingsPage.tsx`（state/水合/handler/传参）、`UpdateStatusDialog.tsx`（删勾选框+`Checkbox` import）、`UpdateStatusDialogController.tsx`（state/水效/handler/传参）、`settingsSearchIndex.ts`（删条目） | 内网无更新服务器，自动下载更新无意义。shared 的 `autoDownloadAndInstallUpdates` 字段与 `autoUpdater.ts` 读取保留（恒 false，无害）。合并后核对：设置/更新弹窗不得再现该开关 |
| 设置移除「手机推送通知」 | `settingsPageHelpers.tsx`（删 SettingsRow+props）、`SettingsPage.tsx`（handler/传参）、`settingsSearchIndex.ts`（删条目） | 手机推送走云端 web-remote-relay，内网无 relay、且移动端远控入口已关（`webRemoteControlFeatureEnabled=false`），开关无意义。shared 的 `mobilePushEnabled` 字段保留（恒默认值，无害）。合并后核对：设置不得再现 `settings.mobilePush` 行 |

相关 e2e（本流水线不跑，本地跑会红）：`marketing-touch-rewards.test.ts`（rewards 菜单与升级按钮断言）、coding-plan-upgrade 相关 e2e。

## 2. 离线激活门禁

见 `docs/kylin-offline-activation.md`。核心新增：`packages/shared/src/activation.ts`、
`packages/desktop/src/main/desktopActivationIpc.ts`、`packages/ui/src/activation/ActivationGate.tsx`、
preload `window.zcodeActivation`、`packaging/offline-kit/zcode-activation-tool.html`。
合并时注意上游对 `packages/desktop/src/main/index.ts` IPC 注册区、preload zcode bridge、
renderer main.tsx `<Root>` 的改动需保留我们的插入点。

## 3. 麒麟 V10 SP1 aarch64 离线交付

见 `docs/kylin-v10-sp1-offline-deb.md` 与 `.github/workflows/kylin-v10-sp1-arm64.yml`（上游没有的纯新增文件，无合并冲突面）。定制图标在 `packages/desktop/build/`（上游若回改图标，以我们的覆盖）。

## 4. 版本策略

- **fork 构建版本 = `<上游基线>-fork.<n>`**（当前 `4.2.0-fork.1`）：deb/exe 版本随根
  `package.json`，tag `kylin-v10sp1-aarch64-<ver>` 触发构建。`-fork.n` 后缀使 fork 版本
  与上游纯 `x.y.z` 版本**永不撞号**——见到的任何 `x.y.z-fork.n` 都明确是本仓库的自行
  升级构建（含 fork 功能：离线收敛、激活门禁、定制品牌等），不是上游发行版。
- **合并策略（重要）**：fork 版本号**不代表上游进度**。上游（zai-org/ZCode）发布任何
  新版本后——无论与 fork 版本数字是否相同、谁高谁低、是否跳号——都必须 fetch + merge
  上游代码，再以合并后的新基线重新计版本（`<新上游基线>-fork.1` 起重新计数）。禁止以
  "版本号已达到/超过上游某版本"为由跳过合并。
  - **2026-11-24：上游跳过 3.19.x 直接发 4.0.0，已合并进 fork，基线由 3.18.2 换为
    4.0.0，fork 序号重计为 `4.0.0-fork.1`。** 4.0.0 新增 preinstalled-tools（**保留**，
    见 §1）、`package.json` `imports`（`#libreoffice/*` 等 6 组）、
    `OFFICIAL_PROVIDER_TEMPLATE_IDS`、响应语言 `REPLY_LANGUAGE_MAX_LENGTH`、
    漏洞报告动态 URL（`useVulnerabilityReportUrl`）、更新菜单 `useDesktopUpdateMenu`、
    SessionPane 状态面板重定位（`statusCapsules`）——均按 §1 清单意图重放。
  - **2026-12-08：上游跳过 4.1.x 直接发 4.2.0，已合并进 fork，基线由 4.0.0 换为
    4.2.0，fork 序号重计为 `4.2.0-fork.1`。** 11 处冲突按 §1 清单意图重放：6 处是上游
    给反馈提交加 `sessionId` 落在 fork 已删的反馈处理代码里（fork 侧保持删除）、
    `package.json`（版本 + 新增 chokidar 补丁）、`SettingsPage`/`settingsPageConfig`
    （去 `shares` 分支 + 保留上游新增「受管 worktree」分区）、`useRootWorkspaceActions`
    （恢复 `onOpenTask` 链，见 §1 分享行）、`ConversationComposer`（`ChatErrorBanner`
    透传）。4.2.0 其余离线相关变化：`SUPPORTED_LOCALES` 扩为 10 种（见 §1 语言行）、
    新增本地能力「受管 worktree」「默认浏览器」「Chrome 扩展桥」「用 ZCode 打开」
    「安装包验签」——均为本地功能，离线无碍，按上游原样保留。
- **版本号须对齐两处文件**：bump 版本时除根 `package.json` 外，还须把根 `package-lock.json`
  的 `version` 与 `packages[""].version` 一并改为 fork 版本。上游工程测试
  `packages/desktop/test/desktopProductIdentity.test.ts`（「根锁文件的发布版本与构建版本一致」）
  校验二者相等，其注释约定「合并上游发布提交只对齐当前版本，不恢复上游旧版本，也不重算
  依赖锁」。该文件不被构建引用（构建走 pnpm），只改这两个字符串、不重算依赖。
  3.18.2–4.0.0 各 fork 版本漏了这一步（当时推送时该测试未被选中执行而未暴露），
  自 `4.2.0-fork.1` 起补齐。
- **工程测试口径**：合并上游会选中全部工程规格，pre-push 按合同报告跳过（跳过≠通过）。
  发布前显式运行 `pnpm test:engineering` 并按本机环境甄别失败；本机没有 mise/Node 24 时，
  直接加载 `.ts` 的用例需加 `NODE_OPTIONS=--experimental-strip-types` 复核。
- 比较语义：semver/deb 中 `3.18.2-fork.1 < 3.18.3`，未来合并 `3.18.3` 基线后的构建
  版本号自然大于现有 fork 构建，安装升级路径正常。

## 5. 麒麟离线 deb + Windows exe 内置 zusage 状态条（deb：`4.2.0-fork.2` 起；Windows：`4.2.0-fork.3` 起）

zusage（「ZCode Token 用量状态栏」，MIT）随离线 deb **与** Windows exe 分发：载荷在
`packaging/kylin/v10-sp1/zusage/`（vendored 固定 commit，见该目录 `PROVENANCE.md`），
**Node 移植版（零外部运行时）**：`resources/app.asar` 在 **CI 构建期** 经
`inject-asar.mjs` 完成注入（出厂即带注入行，目标机零安装动作，升级无需重放注入）；
查询核心 `zusage-query.cjs` 在主进程内用 Electron 自带 Node 运行时的 `node:sqlite`
只读查询应用自身 db，目标机**不需要**安装 python3/node；MCP 注册与
`/usage` 命令为用户级可选件（`setup-user-mcp.sh` 一键启用，注册经自带
`ELECTRON_RUN_AS_NODE` 运行时完成）；**Windows 侧现随包**（`electron-builder.config.js`
门控块在 `afterPack` 阶段化载荷到 `<安装目录>\resources\zusage\` + 注入 **resources 相对**
import 行，运行期经 `process.resourcesPath` 解析，安装目录用户可选故不写死；deb 侧仍用固定
`/opt/ZCode/zusage` 行，同一 `inject-asar.mjs` 的 `install` / `install-resources` 两种模式，
剥离/识别用同一条向后兼容正则）；**对话内 `/usage`（MCP）在 Windows 仍为后续项**
（需 `setup-user-mcp.ps1` + Windows 版 `register-mcp.cjs`，现写死 `/opt/ZCode` 路径）。
应用源码零改动；落点在 `packaging/kylin/`、`docs/kylin-*`、`.github/workflows/kylin-*`
（fork-only）与 **`packages/desktop/electron-builder.config.js` 的一个 env 门控块**
（`ZCODE_ENABLE_ZUSAGE_INJECTION=1` 才生效，上游/其它构建不设 → 惰性，合并面 = 该门控块本身，
合并时若上游改动 afterPack/extraResources 需保留此块）。
设计全文与失败路径见 `docs/kylin-zusage-statusbar.md`，规范更新见
`docs/kylin-v10-sp1-offline-deb.md`。

- **构建期门禁（自动）**：
  - deb：`Check zusage preconditions` 步实测 asar 入口 `out/main/index.js` 存在
    （Node 归一化判定，分隔符方言无关）+ fuses `EnableEmbeddedAsarIntegrityValidation`
    为 Disabled（`electron-fuses read --app`；4.2.0/Electron 44.7.0 官方二进制实测关、
    RunAsNode 开），任一不满足即挡下发布。
  - deb：`Inject zusage status bar into app.asar (build time)` 步执行
    `inject-asar.mjs install --syntax-check`（幂等：strip 旧行 → 追加 → 重打包 →
    结构自检 + 入口 ESM 语法自检）并 `check` 断言出厂状态。
  - Windows：`afterPack`（`ZCODE_ENABLE_ZUSAGE_INJECTION=1`）阶段化 `resources/zusage/` +
    `inject-asar.mjs install-resources --syntax-check`（非 0 即构建失败）；
    `Check zusage injection + fuses (win)` 步实测 `win-unpacked/ZCode.exe`
    `EnableEmbeddedAsarIntegrityValidation=Disabled` + `resources/app.asar` 已注入
    （deb 前置门禁的镜像）。
  - `verify-offline-deb.sh` §8：载荷文件清单完整（硬门禁）；node:sqlite 运行时门禁、
    出厂 asar 注入状态、查询核心导入、MCP stdio 握手均经应用自带 `ELECTRON_RUN_AS_NODE`
    运行时执行（真机硬门禁，QEMU 仅告警）。
- **合并上游后例行核对（手工）**：① `packages/desktop/package.json` 的 `main`
  是否仍为 `out/main/index.js`；② 上游是否新增/收紧 fuses 配置（本仓库无显式
  fuses 配置，与官方同管线）；③ 上游对 IPC 通道 `zcode:sync-active-task-session`
  与 db 表（model_usage/turn_usage/tool_usage）的改动——影响面与设计文档的
  失败路径表一致，属降级项，不挡合并；④ Electron 大版本升级会换捆绑 Node，
  需重跑 verify §8a 确认 `node:sqlite` 仍可用。
- **zusage 升级**：`git pull` 上游插件仓库（xhwxt/zcode-token-usage-statusbar）→
  按 `PROVENANCE.md` 文件清单覆盖 `packaging/kylin/v10-sp1/zusage/`（Node 载荷为
  fork 自研；上游原文件仅 `overlay.js`，查询语义基准是固定 commit 的 python 实现，
  升级须重新做 python↔node 一致性验证）→ 更新固定 commit → 重发 deb
  （构建期注入幂等；载荷为纯文本，不新增 ELF、不受 glibc 门禁、零目标机外部运行时）。
