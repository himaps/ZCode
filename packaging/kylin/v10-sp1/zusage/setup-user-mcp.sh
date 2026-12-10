#!/bin/sh
# zusage 状态条：用户级启用「对话内 token 查询」（MCP server + /usage 命令）。
# 由使用 ZCode 的普通用户执行（非 root；root 执行时 ~ 会落到 root 家目录，属误用）。
# 用法: /opt/ZCode/zusage/setup-user-mcp.sh
# 作用: 注册 MCP server 到 ~/.zcode/cli/config.json + 安装 /usage 命令到 ~/.zcode/commands/usage.md。
# 幂等：重复执行只会覆盖同名注册与命令文件（注册前备份 config.json.zusage.bak）。
# 零目标机依赖：JSON 合并经安装包自带 Node 运行时（ELECTRON_RUN_AS_NODE=1 /opt/ZCode/zcode）
# 执行，不需要目标机有任何 python3 / node 安装。
Z="/opt/ZCode/zusage"
ZCODE="/opt/ZCode/zcode"

if [ "$(id -u)" = "0" ]; then
  echo "E: 请用使用 ZCode 的普通用户执行（root 会写到 /root 家目录，对普通用户不生效）"
  exit 1
fi

[ -x "$ZCODE" ] || { echo "E: 缺少 $ZCODE（deb 未安装到 /opt/ZCode？）"; exit 1; }
[ -f "$Z/usage-mcp.cjs" ] || { echo "E: 缺少 $Z/usage-mcp.cjs"; exit 1; }
[ -f "$Z/register-mcp.cjs" ] || { echo "E: 缺少 $Z/register-mcp.cjs"; exit 1; }

# /usage 命令
mkdir -p "$HOME/.zcode/commands"
cp -f "$Z/usage.command.md" "$HOME/.zcode/commands/usage.md"
echo "I: 已安装 /usage 命令 -> $HOME/.zcode/commands/usage.md"

# MCP 注册（经自带 Node 运行时合并写入，保留用户既有 server；原子替换 + 备份）
ELECTRON_RUN_AS_NODE=1 "$ZCODE" "$Z/register-mcp.cjs" || exit 1
echo "完成。重启 ZCode（或重载 MCP）后，对话内 /usage 与 token_usage 工具可用。"
