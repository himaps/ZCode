# zusage Token 用量状态栏 — 随包载荷来源

本目录是「ZCode Token 用量状态栏」(zusage) 的 vendored 载荷，随麒麟离线 deb 分发
（postinst 自动注入 app.asar，见 `docs/kylin-zusage-statusbar.md`）。

- **来源仓库**：`himaps/zcode-token-usage-statusbar`（镜像自 xhwxt/zcode-token-usage-statusbar）
- **许可**：MIT（见本目录 `LICENSE`，Copyright (c) 2026 xhwx）
- **固定 commit**：`7e35a6f99b0ffe6fbabf00942f0f042921c16ea1`（vendor 于 2026-12-09）
- **vendor 方式**：浅克隆后逐文件复制 + sha256 核对；后续升级 = `git pull` 上游后按此文件清单
  覆盖本目录并更新本固定 commit，再重发 deb（postinst 注入幂等，升级自动重放）

## 文件清单

| 文件 | 角色 |
| --- | --- |
| `inject-main.cjs` | 主进程 loader（asar 注入行指向此文件） |
| `overlay.js` | 渲染端悬浮状态条本体 |
| `zusage.py` | 只读查询 `~/.zcode/cli/db/db.sqlite`（CLI + 常驻 serve + MCP 数据源） |
| `usage_mcp.py` | 零依赖 stdio MCP server（`token_usage` 工具） |
| `patch_install.py` | asar 注入/剥离工具（postinst 经 `zusage-deb-driver.py` 驱动） |
| `install.py` / `install_monitor.py` | 一键安装/监控（Windows 手动安装路径用，deb 路径不用） |
| `usage.command.md` | `/usage` 命令模板（`setup-user-mcp.sh` 装到 `~/.zcode/commands/`） |
| `LICENSE` / `README.zh-CN.md` / `docs/design-notes.md` | 许可与文档 |
| `config.json` | **deb 默认配置**（`python_path` 为占位 `python3`；postinst/repair 写入目标机实际路径） |
| `zusage-deb-driver.py` | **fork 新增**：deb 维护脚本驱动器（postinst/repair 调用，只动系统层） |
| `repair-asar.sh` | **fork 新增**：root 修复入口（重探测 python + 重注入） |
| `setup-user-mcp.sh` | **fork 新增**：用户级一键启用 MCP 与 /usage 命令 |
| `PROVENANCE.md` | 本文件 |

## 未随包文件（载荷卫生）

`README.md`（英文版）、`config.example.json`（被本目录 `config.json` 取代）、
`web/`（自托管网页版，离线 deb 场景不适用）、`docs/tour/`（截图，正文在
上游仓库可查）。
