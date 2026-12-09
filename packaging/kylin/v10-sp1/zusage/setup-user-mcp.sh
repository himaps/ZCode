#!/bin/sh
# zusage 状态条：用户级启用「对话内 token 查询」（MCP server + /usage 命令）。
# 由使用 ZCode 的普通用户执行（非 root；root 执行时 ~ 会落到 root 家目录，属误用）。
# 用法: /opt/ZCode/zusage/setup-user-mcp.sh
# 作用: 注册 MCP server 到 ~/.zcode/cli/config.json + 安装 /usage 命令到 ~/.zcode/commands/usage.md。
# 幂等：重复执行只会覆盖同名注册与命令文件。
Z="/opt/ZCode/zusage"

if [ "$(id -u)" = "0" ]; then
  echo "E: 请用使用 ZCode 的普通用户执行（root 会写到 /root 家目录，对普通用户不生效）"
  exit 1
fi

[ -f "$Z/usage_mcp.py" ] || { echo "E: 缺少 $Z/usage_mcp.py"; exit 1; }

# python3 >= 3.8 探测（与 repair-asar.sh 同一策略）
ZP=""
for c in /usr/bin/python3 /usr/local/bin/python3; do
  [ -x "$c" ] || continue
  if "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
    ZP="$c"
    break
  fi
done
[ -n "$ZP" ] || ZP=$(command -v python3 || true)
if [ -z "$ZP" ]; then
  echo "E: 未找到 python3（需要 >= 3.8），无法注册 MCP server"
  exit 1
fi

# /usage 命令
mkdir -p "$HOME/.zcode/commands"
cp -f "$Z/usage.command.md" "$HOME/.zcode/commands/usage.md"
echo "I: 已安装 /usage 命令 -> $HOME/.zcode/commands/usage.md"

# MCP 注册（合并写入，保留用户既有 server；原子替换 + 备份）
"$ZP" - "$Z/usage_mcp.py" "$ZP" <<'PYEOF'
import json, os, pathlib, sys

mcp_py, py_exe = sys.argv[1], sys.argv[2]
cfg = pathlib.Path(os.path.expanduser("~/.zcode/cli/config.json"))
data = {}
if cfg.is_file():
    try:
        data = json.loads(cfg.read_text(encoding="utf-8"))
    except ValueError as e:
        print(f"E: {cfg} 不是有效 JSON（{e}），请手动在 mcp.servers 增加 zcode-token-usage-statusbar")
        sys.exit(1)
servers = data.setdefault("mcp", {}).setdefault("servers", {})
servers["zcode-token-usage-statusbar"] = {"command": py_exe, "args": [mcp_py]}
# 历史注册名迁移（仅当指向本工具时删除，不动其它注册）
ours = (mcp_py,)
for old in ("token-usage", "zusage"):
    v = servers.get(old)
    if isinstance(v, dict) and any(p in json.dumps(v) for p in ours):
        del servers[old]
        print(f"I: 移除旧注册 {old}")
if cfg.is_file():
    cfg.with_suffix(".json.zusage.bak").write_bytes(cfg.read_bytes())
tmp = cfg.with_name(cfg.name + ".tmp")
tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
tmp.replace(cfg)
print(f"I: 已注册 MCP server -> {cfg}")
PYEOF
rc=$?
[ "$rc" -eq 0 ] || exit "$rc"
echo "完成。重启 ZCode（或重载 MCP）后，对话内 /usage 与 token_usage 工具可用。"
