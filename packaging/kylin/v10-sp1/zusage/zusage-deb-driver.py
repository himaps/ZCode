#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""zusage 状态条 deb 维护脚本驱动器（postinst / repair-asar.sh 调用；仅 Python 3.8+ 标准库）。

只做系统层操作（asar 注入/剥离 + 载荷目录内 config.json 刷新），
不碰用户目录（~/.zcode）——用户级 MCP 注册与 /usage 命令走 setup-user-mcp.sh。

用法: zusage-deb-driver.py <install|remove|check> <zusage目录> <app.asar路径> [python路径]
  install  生成/刷新 config.json（写 python_path 等）+ 幂等 asar 注入（重打包+自检+原子替换）
  remove   从 asar 剥离注入行（尽力而为）
  check    打印当前注入状态
"""
import importlib.util
import json
import os
import pathlib
import sys

# 与 config.example.json 的缺省一致；已有 config.json 的字段只补不盖
DEFAULTS = {
    "activity_min_ms": 1500,
    "heartbeat_ms": 30000,
    "resident": True,
    "hot_reload": True,
    "context_window": 1000000,
    "lang": "zh",
}


def load_patch_install(zdir: "pathlib.Path"):
    spec = importlib.util.spec_from_file_location("zusage_patch_install", zdir / "patch_install.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write_config(zdir: "pathlib.Path", asar: "pathlib.Path", python_path: str) -> None:
    """刷新载荷目录内的 config.json：模板字段只补不盖，python_path/asar_path 覆盖。"""
    cfg = zdir / "config.json"
    data = {}
    try:
        data = json.loads(cfg.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    for key, val in DEFAULTS.items():
        data.setdefault(key, val)
    data["python_path"] = python_path
    data["asar_path"] = str(asar)
    tmp = cfg.with_name("config.json.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, cfg)


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    mode = sys.argv[1]
    zdir = pathlib.Path(sys.argv[2])
    asar = pathlib.Path(sys.argv[3])
    python_path = sys.argv[4] if len(sys.argv) > 4 else "python3"
    os.environ["ZUSAGE_NO_MONITOR"] = "1"   # dpkg/修复场景无交互终端，不弹监控窗口
    pi = load_patch_install(zdir)
    pi.set_target(asar)
    pi.set_runtime(zdir)
    if mode == "install":
        write_config(zdir, asar, python_path)
        return 0 if pi.install(finalize=True) else 1
    if mode == "remove":
        return 0 if pi.remove() else 1
    if mode == "check":
        pi.check()
        return 0
    print(f"unknown mode: {mode}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
