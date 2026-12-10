#!/usr/bin/env node
/* zusage MCP server 用户级注册（幂等合并 ~/.zcode/cli/config.json）。
 *
 * 零目标机依赖：用安装包自带的 Node 运行时执行（deb 里 zcode 主程序支持
 * ELECTRON_RUN_AS_NODE，与 verify-offline-deb.sh 的冒烟同一机制）：
 *   ELECTRON_RUN_AS_NODE=1 /opt/ZCode/zcode /opt/ZCode/zusage/register-mcp.cjs
 * 有本机 node（>=18）时也可直接 node 执行。
 *
 * 语义（与 python 版 setup-user-mcp.sh 的合并块一致）：
 *   - mcp.servers["zcode-token-usage-statusbar"] 指向自带运行时的 usage-mcp.cjs；
 *   - 历史注册名（token-usage / zusage）仅在其指向本工具时删除，不动其它注册；
 *   - 既有 config.json 先备份为 .zusage.bak，tmp 写入 + 原子替换；
 *   - config.json 不是有效 JSON 时报错退出（不破坏用户文件）。
 */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CFG = path.join(os.homedir(), ".zcode", "cli", "config.json");
const ZCODE = "/opt/ZCode/zcode";
const MCP = "/opt/ZCode/zusage/usage-mcp.cjs";
const NAME = "zcode-token-usage-statusbar";
const OURS = [MCP];   // 迁移判定：旧注册指向这些路径才算本工具的

const server = { command: ZCODE, args: [MCP], env: { ELECTRON_RUN_AS_NODE: "1" } };

let data = {};
if (fs.existsSync(CFG)) {
  try {
    data = JSON.parse(fs.readFileSync(CFG, "utf8"));
  } catch (e) {
    console.error(`E: ${CFG} 不是有效 JSON（${e.message}），请手动在 mcp.servers 增加 ${NAME}`);
    process.exit(1);
  }
}
if (typeof data !== "object" || data === null || Array.isArray(data)) {
  console.error(`E: ${CFG} 顶层不是 JSON 对象，请手动在 mcp.servers 增加 ${NAME}`);
  process.exit(1);
}
const servers = data.mcp && typeof data.mcp === "object" && data.mcp.servers && typeof data.mcp.servers === "object"
  ? data.mcp.servers
  : (data.mcp = data.mcp && typeof data.mcp === "object" ? data.mcp : {}, data.mcp.servers = {}, data.mcp.servers);

// 历史注册名迁移（仅当指向本工具时删除，不动其它注册）
for (const old of ["token-usage", "zusage"]) {
  const v = servers[old];
  if (v && (typeof v === "object" || typeof v === "string") && OURS.some((p) => JSON.stringify(v).includes(p))) {
    delete servers[old];
    console.log(`I: 移除旧注册 ${old}`);
  }
}
servers[NAME] = server;

if (fs.existsSync(CFG)) {
  fs.writeFileSync(`${CFG}.zusage.bak`, fs.readFileSync(CFG));
}
const tmp = `${CFG}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
fs.renameSync(tmp, CFG);
console.log(`I: 已注册 MCP server ${NAME} -> ${CFG}（${ZCODE} ${MCP}，ELECTRON_RUN_AS_NODE=1）`);
