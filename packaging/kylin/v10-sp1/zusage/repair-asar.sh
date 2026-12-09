#!/bin/sh
# zusage 状态条修复入口（root）：重探测 python3 (>=3.8) → 刷新 config.json → 重做 asar 注入。
# 用法: sudo /opt/ZCode/zusage/repair-asar.sh
# 已注入状态下重复运行安全（patch_install 幂等：注入行已指向本目录则直接返回）。
# 失败不影响 ZCode 本体——注入只是追加一行 import，剥离/缺失都只影响状态条。
Z="/opt/ZCode/zusage"
ASAR="/opt/ZCode/resources/app.asar"

[ -f "$Z/patch_install.py" ] || { echo "E: 缺少 $Z/patch_install.py（ZCode 未安装或载荷不完整）"; exit 1; }
[ -f "$ASAR" ] || { echo "E: 缺少 $ASAR"; exit 1; }

# python3 >= 3.8 探测：先常见绝对路径，再 PATH 兜底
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
  echo "E: 未找到 python3（需要 >= 3.8）。先安装 python3 再重跑本脚本。"
  exit 1
fi

if "$ZP" "$Z/zusage-deb-driver.py" install "$Z" "$ASAR" "$ZP"; then
  echo "修复完成（python: $ZP）。重启 ZCode 后窗口底部出现悬浮状态条。"
  echo "可选：对话内查询（MCP + /usage 命令），由使用 ZCode 的普通用户执行: $Z/setup-user-mcp.sh"
else
  echo "W: 注入未完成，详见上方输出（ZCode 本体不受影响）。"
  exit 1
fi
