# 麒麟离线 deb 内置 zusage Token 用量状态条

`zusage`（「ZCode Token 用量状态栏」）是 ZCode 的 token 用量悬浮状态条工具
（MIT，来源与固定 commit 见 `packaging/kylin/v10-sp1/zusage/PROVENANCE.md`）。
本文件定义它随麒麟离线 deb 分发的构建规则、事件顺序与失败路径。

## 为什么是 asar 注入而不是插件

ZCode 插件清单（`plugin.json`）是封闭枚举：只能贡献 mcp / skill / command / hook，
没有客户端 UI 能力；状态条要画进主窗口，唯一路线是往安装包的 `resources/app.asar`
主入口（`out/main/index.js`）尾部追加一行 `import(loader)`，由 loader 向每个窗口注入
渲染端 overlay。两个前置条件（缺一则注入不可行）：

1. **asar 入口** `out/main/index.js` 存在（fork 的 `packages/desktop/package.json`
   `main` 字段，与上游同步演进）；
2. **fuses** `EnableEmbeddedAsarIntegrityValidation` 为关（`electron-fuses read --app`
   实测 4.2.0/Electron 44.7.0 官方二进制 = Disabled，RunAsNode = Enabled；若上游收紧
   则被改写的 asar 无法启动，注入路线整体失效）。

两者都在 **构建期门禁** 中实测（`Check zusage preconditions` 步），不满足即挡下发布，
不允许静默降级出包。

## Node 移植（零外部运行时）

上游固定 commit 的载荷依赖目标机 `python3`（≥3.8）：查询核心是 python 脚本、
MCP server 由 python 起进程。离线国产化机不保证装 python（安装它还要 root
权限与 apt 源，违反离线交付精神）。按「零外部运行时」目标整体移植为 Node：

- **查询核心** `zusage-query.cjs`：在主进程内用 `node:sqlite`（Electron 44 捆绑
  Node 24，自带 `node:sqlite`，与应用自身会话存储同源）只读查询应用自有 db
  `~/.zcode/cli/db/db.sqlite`（`model_usage`/`turn_usage`/`tool_usage` 三张表）。
  JSON 快照与六类文本报表逐字对齐上游 python 实现（同库背靠背一致性验证通过）。
- **MCP server** `usage-mcp.cjs`：零依赖 stdio JSON-RPC；注册为
  `command = /opt/ZCode/zcode, args = [usage-mcp.cjs], env = ELECTRON_RUN_AS_NODE=1`
  ——用 ZCode 自带 Electron 二进制的 RunAsNode fuse 当 Node 运行时，不引入
  任何外部解释器（该 fuse 在 verify 冒烟中已被依赖，RunAsNode 保留）。
- **注入时机**：`inject-asar.mjs`（构建期 asar 重打包工具）在 CI 上执行，
  deb 出厂即带注入行——目标机零安装动作、无需 root、升级不重放、无修复路径。
  注入行指向固定的 `/opt/ZCode/zusage/inject-main.cjs`（deb 载荷路径）。

## 载荷布局

deb 装到 `/opt/ZCode/`（应用本体）+ `/opt/ZCode/zusage/`（状态条载荷，
12 个文件 + `docs/design-notes.md`，全部文本、无新增 ELF——glibc 门禁自动覆盖、
零负担，且**零目标机外部运行时**）：

| 文件 | 角色 |
| --- | --- |
| `inject-main.cjs` | 主进程 loader（asar 注入行指向它）：窗口注入 overlay、fs.watch 监控 db 目录、主进程内 `node:sqlite` 查询并推送（限频 `activity_min_ms`，心跳 `heartbeat_ms`），IPC 汇总各窗口当前会话；overlay 与查询核心支持热重载；所有失败只打日志 |
| `overlay.js` | 渲染端悬浮条本体（上游原文件） |
| `zusage-query.cjs` | 查询核心：`node:sqlite` 只读查询（AGG 缓存 2s），`snapshot`（JSON）与 `toolUsageText`（文本报表） |
| `usage-mcp.cjs` | 零依赖 stdio MCP server（`token_usage` 工具），经 `ELECTRON_RUN_AS_NODE=1 /opt/ZCode/zcode` 或本机 node 运行 |
| `inject-asar.mjs` | 构建期 asar 注入/重打包工具（CI 专用；随包保留仅作手工重注入/排障，目标机流程不调用） |
| `register-mcp.cjs` | fork 新增：MCP 注册幂等合并（`setup-user-mcp.sh` 经自带 Node 运行时执行，零目标机解释器） |
| `usage.command.md` | `/usage` 命令模板 |
| `config.json` | deb 默认配置（`activity_min_ms`/`heartbeat_ms`/`hot_reload`/`context_window`/`lang`；可选 `catalog_path`） |
| `setup-user-mcp.sh` | fork 新增：普通用户一键启用 MCP 注册 + `/usage` 命令（用户级配置，root 不代劳） |
| `LICENSE` / `README.zh-CN.md` / `PROVENANCE.md` / `docs/design-notes.md` | 许可与文档 |

## 事件顺序与所有者

```
CI build（x64）  ──门禁──>  ① asar 入口 out/main/index.js 存在（@electron/asar list）
                             ② fuses EnableEmbeddedAsarIntegrityValidation = Disabled
                               （npx -p @electron/fuses electron-fuses read --app zcode）
CI build ──注入──>  inject-asar.mjs install /opt/ZCode/zusage --syntax-check
                             （幂等：strip 旧注入行 → 追加 → 重打包 → 结构自检
                              + 389MB 入口 ESM 语法自检；check 断言出厂状态）
build-offline-deb.sh ──载荷──>  /opt/ZCode/zusage/ staged + dpkg-deb -c 断言
目标机 dpkg -i ──configure──>  postinst（root）：不做注入；grep 出厂 asar 注入行
     （缺失只告警不阻塞 dpkg，反馈构建侧）
目标机首次启动 ──主进程──>  loader import → 各窗口注入 overlay
     fs.watch db 目录（写入→去抖 300ms→主进程内查询推送；空闲零轮询，30s 兜底心跳）
目标机普通用户（可选）──>  setup-user-mcp.sh（经 ELECTRON_RUN_AS_NODE 自带运行时）：
     register-mcp.cjs 注册 MCP server（/opt/ZCode/zcode + usage-mcp.cjs）
     + ~/.zcode/commands/usage.md 安装 /usage 命令
verify job（focal arm64 容器）──>  §8：载荷清单（硬）+ 自带 RunAsNode 运行时门禁
     （node:sqlite / 出厂注入状态 / 查询核心导入 / MCP stdio 握手；真机硬、QEMU 告警）
```

状态所有者：注入行是 `/opt/ZCode/resources/app.asar` 的内容（随包升级重建，
目标机不重放）；`config.json` 随包出厂（无解释器路径需刷新）；MCP 注册与
`/usage` 命令归用户（`~/.zcode`，卸载不清理，与既有契约一致）。

## 失败路径与降级语义（功能层绝不阻塞应用安装）

| 故障 | 行为 |
| --- | --- |
| 出厂 asar 缺注入行（构建注入步失败/缺失） | CI 注入步 + verify §8 双挡；若漏到目标机，postinst 大声告警（dpkg 照常成功），应用本体不受影响 |
| fuse 被上游开启 / 入口结构变化 / 入口语法坏 | 构建期门禁与 `--syntax-check` 挡下发布（loud failure），**不**静默出不可用的包 |
| Electron 升级后 `node:sqlite` 不可用 | verify §8a 运行时门禁挡下（真机硬）；须与维护者对齐处置，不允许静默出功能不可用的包 |
| `diag-<n>.json` 写入失败 | `/opt/ZCode/zusage` 为 root 只读（对用户），loader 静默跳过（诊断产物缺失，功能正常） |
| IPC 通道 `zcode:sync-active-task-session` 上游改名/移除 | loader 的钩子失败只打日志；overlay 退化为本地会话键启发式（仍显示，跨窗口归属变粗） |
| 上下文窗口原生读数（ZCode UI 文本）漂移 | 回退模型目录查表 → `config.json` 的 `context_window`（1M 兜底），设置面板可手动覆盖 |
| db 表结构变化（model_usage/turn_usage/tool_usage） | 查询失败进日志，状态条显示零值，应用正常 |

## 升级 / 重装 / 卸载语义

- **应用升级（新 deb）**：dpkg 解包直接覆盖 `resources/app.asar`（新 deb 出厂
  即已注入），目标机无任何重注入动作；注入行指向固定的 `/opt/ZCode/zusage`，
  内容跨版本稳定。
- **卸载**：`dpkg -r zcode` 连载荷带 asar 一起删除，注入行随之消失；用户目录
  （MCP 注册、/usage 命令、数据目录）保留，与既有卸载契约一致。
- **插件升级**：`git pull` 上游插件仓库 → 按 `PROVENANCE.md` 文件清单覆盖
  `packaging/kylin/v10-sp1/zusage/`（Node 载荷为 fork 自研，上游原文件仅
  `overlay.js`；查询语义基准是固定 commit 的 python 实现，须重做 python↔node
  一致性验证）→ 更新固定 commit → 重发 deb（构建期注入幂等；overlay 变化走热更新，
  无需重启）。

## Windows 侧

随包：kylin 离线流水线的 Windows 步（`ZCODE_ENABLE_ZUSAGE_INJECTION=1`）经
`electron-builder.config.js` 门控块在 `afterPack` 把 zusage 载荷阶段化到
`<安装目录>\resources\zusage\`，并往 `resources/app.asar` 入口注入 **resources 相对**
dynamic import 行（运行期经 `process.resourcesPath` 解析 `zusage/inject-main.cjs`；
安装目录用户可选，不能写死绝对路径，故与 deb 的固定 `/opt/ZCode/zusage` 行不同）。
注入工具复用同一 `inject-asar.mjs` 的 `install-resources` 模式（`install` 模式=deb 固定行，
`install-resources`=Windows 资源相对行；两者剥离/识别用同一条向后兼容正则）。
前置门禁：`Check zusage injection + fuses (win)` 步实测 app 二进制
`EnableEmbeddedAsarIntegrityValidation=Disabled` + asar 已注入（deb 前置门禁的镜像）。
载荷 `zusage-query.cjs` 的 db 路径经 `os.homedir()` 平台无关（Windows 落
`%USERPROFILE%\.zcode\cli\db`），状态条本体无需 MCP。

对话内 `/usage`（MCP）在 Windows 侧仍为**后续工作项**：需 `setup-user-mcp.ps1` +
Windows 版 `register-mcp.cjs`（现写死 `/opt/ZCode/zcode`、`/opt/ZCode/zusage/usage-mcp.cjs`）
+ 指向 Windows `ZCode.exe` 的 `ELECTRON_RUN_AS_NODE` 注册。状态条本身不依赖 MCP。

## 合并上游时的核对清单（并入 docs/kylin-offline-divergences.md 例行核对）

1. `packages/desktop/package.json` 的 `main` 是否仍为 `out/main/index.js`（注入目标）；
2. fuses 构建行为（本仓库无显式 fuses 配置，与官方同管线；构建期门禁实测）；
3. 上游对 `zcode:sync-active-task-session` 通道与 db 表结构的改动（影响面见上表）；
4. Electron 大版本升级：捆绑 Node 与 `node:sqlite` 可用性（verify §8a 重跑）；
5. 上游若收紧 asar 完整性校验 → 门禁挡下，与维护者对齐处置。
