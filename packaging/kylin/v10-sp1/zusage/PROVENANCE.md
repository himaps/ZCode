# zusage Token 用量状态栏 — 随包载荷来源

本目录是「ZCode Token 用量状态栏」(zusage) 的 vendored 载荷，随麒麟离线 deb 分发。
状态条本体（asar 注入行 → 主进程 loader → 渲染端悬浮条）在 **CI 构建期** 完成注入
（`node inject-asar.mjs install`，deb 出厂即已注入），目标机零安装动作；对话内
token 查询（MCP server + /usage 命令）由用户执行 `setup-user-mcp.sh` 启用。
设计见 `docs/kylin-zusage-statusbar.md`。

- **来源仓库**：`himaps/zcode-token-usage-statusbar`（镜像自 xhwxt/zcode-token-usage-statusbar）
- **许可**：MIT（见本目录 `LICENSE`，Copyright (c) 2026 xhwx）
- **固定 commit**：`7e35a6f99b0ffe6fbabf00942f0f042921c16ea1`（vendor 于 2026-12-09；
  该 commit 的原始载荷依赖目标机 python3≥3.8）
- **Node 移植（fork 自研，2026-12-10/11）**：离线环境无 python 保证，按「零外部运行时」
  目标将查询核心、MCP server、asar 注入工具全部移植为 Node——主进程内 `node:sqlite`
  只读查询（Electron 44 自带 Node 24，`node:sqlite` 与 app 自身会话存储同源），
  对话查询走 `ELECTRON_RUN_AS_NODE=1 /opt/ZCode/zcode usage-mcp.cjs`（自带运行时，
  不引入任何外部解释器），注入改为构建期 asar 重打包（目标机不做 root 注入，
  升级无需重放）。移植以固定 commit 的 python 实现为语义基准：JSON 快照逐字段
  一致（0 diff）、六类文本报表逐行一致（含时间格式 `%m-%d %H:%M`），并经真实
  asar 注入/幂等/剥离冒烟验证。
- **vendor 方式**：浅克隆后逐文件复制 + sha256 核对；后续升级 = `git pull` 上游后
  按本文件清单重核并重新移植/验证，再重发 deb（构建期注入幂等，升级 = 重打包时重跑）

## 文件清单

| 文件 | 角色 |
| --- | --- |
| `inject-main.cjs` | 主进程 loader（asar 注入行指向此文件）：按窗口注入 `overlay.js`、fs.watch 监控 db 目录、主进程内 `node:sqlite` 查询并推送（限频 `activity_min_ms`，心跳 `heartbeat_ms`），IPC 汇总各窗口当前会话，overlay 与查询核心支持热重载 |
| `overlay.js` | 渲染端悬浮状态条本体（上游原文件，未改动） |
| `zusage-query.cjs` | 查询核心：`node:sqlite` 只读查 `~/.zcode/cli/db/db.sqlite`（AGG 缓存 2s），输出 JSON 快照（`snapshot`）与文本报表（`toolUsageText`），与上游 python 实现逐字对齐 |
| `usage-mcp.cjs` | 零依赖 stdio JSON-RPC MCP server（`token_usage` 工具），经 `ELECTRON_RUN_AS_NODE=1 /opt/ZCode/zcode` 或本机 node 运行 |
| `inject-asar.mjs` | 构建期 asar 注入/重打包工具（CI 专用；随包保留仅作手工重注入/排障，目标机流程不调用） |
| `register-mcp.cjs` | **fork 新增**：MCP 注册幂等合并脚本（`setup-user-mcp.sh` 经自带 Node 运行时执行，替代原 python 合并块） |
| `usage.command.md` | `/usage` 命令模板（`setup-user-mcp.sh` 装到 `~/.zcode/commands/`） |
| `setup-user-mcp.sh` | **fork 新增**：用户级一键启用 MCP 与 /usage 命令（零目标机解释器依赖） |
| `LICENSE` / `README.zh-CN.md` / `docs/design-notes.md` | 上游许可与文档（原样保留） |
| `config.json` | **deb 默认配置**（`activity_min_ms`/`heartbeat_ms`/`hot_reload`/`context_window`/`lang`；可选 `catalog_path` 指向 context window 目录） |
| `PROVENANCE.md` | 本文件 |

## 相对上游固定 commit 的移除项（python 载荷，Node 化后不再需要）

`zusage.py`、`usage_mcp.py`、`patch_install.py`、`install.py`、`install_monitor.py`、
`zusage-deb-driver.py`、`repair-asar.sh`（后两者为 fork 的 python 时代维护脚本）。

## 未随包文件（载荷卫生）

`README.md`（英文版）、`config.example.json`（被本目录 `config.json` 取代）、
`web/`（自托管网页版，离线 deb 场景不适用）、`docs/tour/`（截图，正文在
上游仓库可查）。
