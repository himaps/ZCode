# 麒麟离线 deb 内置 zusage Token 用量状态条

`zusage`（「ZCode Token 用量状态栏」）是 ZCode 官方的 token 用量悬浮状态条工具
（MIT，来源与固定 commit 见 `packaging/kylin/v10-sp1/zusage/PROVENANCE.md`）。
本文件定义它随麒麟离线 deb 分发的构建规则、事件顺序与失败路径。

## 为什么是 asar 注入而不是插件

ZCode 插件清单（`plugin.json`）是封闭枚举：只能贡献 mcp / skill / command / hook，
没有客户端 UI 能力；状态条要画进主窗口，唯一路线是往安装包的 `resources/app.asar`
主入口（`out/main/index.js`）尾部追加一行 `import(loader)`，由 loader 向每个窗口注入
渲染端 overlay。两个前置条件（缺一则注入不可行）：

1. **asar 入口** `out/main/index.js` 存在（fork 的 `packages/desktop/package.json`
   `main` 字段，与上游同步演进）；
2. **fuses** `EmbeddedAsarIntegrityValidation = false`（官方构建实测为关；若上游收紧
   则被改写的 asar 无法启动，注入路线整体失效）。

两者都在 **构建期门禁** 中实测（`Check zusage preconditions` 步），不满足即挡下发布，
不允许静默降级出包。

## 载荷布局

deb 装到 `/opt/ZCode/`（应用本体）+ `/opt/ZCode/zusage/`（状态条载荷，15 个文件 +
`docs/design-notes.md`，全部文本、无新增 ELF——glibc 门禁自动覆盖、零负担）：

| 文件 | 角色 |
| --- | --- |
| `inject-main.cjs` | 主进程 loader（asar 注入行指向它；窗口注入 overlay、fs.watch db、常驻 python 泵；所有失败只打日志） |
| `overlay.js` | 渲染端悬浮条本体 |
| `zusage.py` | 只读查询 `~/.zcode/cli/db/db.sqlite`（应用自有库）；CLI + `serve` 常驻 + MCP 数据源；零第三方依赖，Python 3.8+ 仅标准库 |
| `usage_mcp.py` | 零依赖 stdio MCP server（`token_usage` 工具） |
| `patch_install.py` / `install.py` / `install_monitor.py` | asar 注入/剥离与一键安装（deb 路径用前者，Windows 手动路径用后两者） |
| `usage.command.md` | `/usage` 命令模板 |
| `config.json` | deb 默认配置（`python_path` 占位 `python3`，postinst 刷新为实际路径） |
| `zusage-deb-driver.py` | fork 新增：postinst/修复调用的驱动器（只动系统层，不碰 `~/.zcode`） |
| `repair-asar.sh` | fork 新增：root 修复入口（重探测 python + 重注入，幂等） |
| `setup-user-mcp.sh` | fork 新增：普通用户一键启用 MCP 注册 + `/usage` 命令（用户级配置，root 不代劳） |
| `LICENSE` / `README.zh-CN.md` / `PROVENANCE.md` / `docs/design-notes.md` | 许可与文档 |

## 事件顺序与所有者

```
CI build（x64）  ──门禁──>  ① asar 入口 out/main/index.js 存在（@electron/asar list）
                             ② fuses EmbeddedAsarIntegrityValidation = false（@electron/fuses）
build-offline-deb.sh ──载荷──>  /opt/ZCode/zusage/ 15 文件 staged + dpkg-deb -c 断言
目标机 dpkg -i ──configure──>  postinst（root）：
     探测 python3 (>=3.8) → 刷新 config.json → zusage-deb-driver.py install
     → patch_install.py：重打包 + 结构自检 + 语法自检 + 原子替换（幂等；已注入直接返回）
目标机首次启动 ──主进程──>  loader import → 各窗口注入 overlay
     fs.watch db 目录（写入→去抖 300ms→查询推送；空闲零轮询，30s 兜底心跳）
     常驻 python（zusage.py serve；意外退出自动重启，30s 内 3 次判不稳定回退一次性 spawn）
目标机普通用户（可选）──>  setup-user-mcp.sh：
     ~/.zcode/cli/config.json 注册 MCP server + ~/.zcode/commands/usage.md 安装 /usage 命令
verify job（focal arm64 容器）──>  postinst 已跑 → 断言 asar 注入行存在
     + zusage.py 可导入（python/标准库完整性）
```

状态所有者：注入行是 `/opt/ZCode/resources/app.asar` 的内容（随包升级重建）；
`config.json` 的 python 路径由 postinst/repair 所有；MCP 注册与 /usage 命令归用户
（`~/.zcode`，卸载不清理，与既有契约一致）。

## 失败路径与降级语义（功能层绝不阻塞应用安装）

| 故障 | 行为 |
| --- | --- |
| 目标机无 python3 / < 3.8 | postinst 大声告警，状态条不启用，**dpkg 安装照常成功**；装好 python 后 `sudo /opt/ZCode/zusage/repair-asar.sh` |
| 注入/替换失败 | postinst 告警 + 提示 repair；应用本体不受影响（loader 缺失只少一条状态条） |
| fuse 被上游开启 / 入口结构变化 | 构建期门禁挡下发布（loud failure），**不**静默出不可用的包 |
| `diag-<n>.json` 写入失败 | `/opt/ZCode/zusage` 为 root 只读（对用户），loader 静默跳过（诊断产物缺失，功能正常） |
| IPC 通道 `zcode:sync-active-task-session` 上游改名/移除 | loader 的钩子失败只打日志；overlay 退化为本地会话键启发式（仍显示，跨窗口归属变粗） |
| 上下文窗口原生读数（ZCode UI 文本）漂移 | 回退模型目录查表 → `config.json` 的 `context_window`（1M 兜底），设置面板可手动覆盖 |
| db 表结构变化（model_usage/turn_usage/tool_usage） | 查询失败进日志，状态条显示零值，应用正常 |

## 升级 / 重装 / 卸载语义

- **应用升级（新 deb）**：dpkg 解包覆盖 `resources/app.asar`（注入行丢失）→
  postinst 重跑 → 幂等重注入（注入行指向固定的 `/opt/ZCode/zusage`，内容跨版本稳定）。
- **卸载**：`dpkg -r zcode` 连载荷带 asar 一起删除，注入行随之消失；用户目录
  （MCP 注册、/usage 命令、数据目录）保留，与既有卸载契约一致。
- **插件升级**：`git pull` 上游插件仓库 → 按 `PROVENANCE.md` 文件清单覆盖
  `packaging/kylin/v10-sp1/zusage/` → 更新固定 commit → 重发 deb（postinst 幂等重注入；
  overlay 变化走热更新，无需重启）。

## Windows 侧

离线 Windows 机器不走 deb：Release 附 `zusage-win-setup.zip`（插件全套 + 安装器），
解压后 `python install.py` 一键安装（探测安装位置 → 注入 asar → 注册 MCP → /usage）。
需要 Python 3.8+；ZCode 升级后重跑一次 `install.py` 即恢复注入。NSIS 侧不做自动化
（改动落在与上游共享的 electron-builder 配置上，产生合并面，不值得）。

## 合并上游时的核对清单（并入 docs/kylin-offline-divergences.md 例行核对）

1. `packages/desktop/package.json` 的 `main` 是否仍为 `out/main/index.js`（注入目标）；
2. fuses 构建行为（本仓库无显式 fuses 配置，与官方同管线；构建期门禁实测）；
3. 上游对 `zcode:sync-active-task-session` 通道与 db 表结构的改动（影响面见上表）；
4. 上游若收紧 asar 完整性校验 → 门禁挡下，与维护者对齐（降级选项：捆绑 CPython +
   原生移植 UI，属另一工作项）。
