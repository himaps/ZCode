/* ZCode token 用量 MCP server（stdio，零依赖，Node 移植版）。
 *
 * 注册名 zcode-token-usage-statusbar。运行方式（离线机，无需系统 node/python）：
 *   ZCode 的 MCP 配置: { "command": "<安装目录>/zcode(.exe)", "args": ["<zusage目录>/usage-mcp.cjs"],
 *                        "env": { "ELECTRON_RUN_AS_NODE": "1" } }
 *   ——用 ZCode 自带的 Electron 二进制以 Node 模式跑本脚本（RunAsNode fuse 在
 *   离线 deb 的 verify 冒烟中已依赖）。
 *
 * 提供工具 token_usage(scope)：
 *   current(默认)/today/week/days:N/sessions[:N]/models[:days]/session:<id前缀>/workspace:<目录关键词>。
 * 协议仅实现 initialize / tools/list / tools/call；调试信息只走 stderr。
 */
"use strict";
const readline = require("node:readline");
const q = require("./zusage-query.cjs");

const PROTOCOL_VERSION = "2024-11-05";

const L = q.L;

function toolTokenUsage(scope = "current") {
  return q.toolUsageText(scope);
}

const TOOLS = [
  {
    name: "token_usage",
    description:
      L("查询 ZCode 的 token 用量（数据来自本地 db.sqlite，只读）。"
        + "scope 可选: current(当前会话+今日,默认), today, week, days:N(近N天每日), "
        + "sessions:N(最近N个会话), models:days(按模型), session:<id前缀>(指定会话,含按模型与子代理明细), "
        + "workspace:<目录关键词>(按工作区聚合主会话+子代理,含按会话与按模型明细)。",
        "Query ZCode token usage (from the local db.sqlite, read-only). "
        + "scope: current(current session+today, default), today, week, days:N (last N days per day), "
        + "sessions:N (last N sessions), models:days (by model), session:<id prefix> "
        + "(per-model and subagent details), workspace:<dir keyword> (workspace aggregate)."),
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description: L("查询范围，默认 current", "Query scope, default current"),
        },
      },
    },
  },
];

function reply(reqId, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, result }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (raw) => {
  raw = raw.trim();
  if (!raw) return;
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { return; }
  const method = msg.method || "";
  const reqId = msg.id;
  if (method === "initialize") {
    reply(reqId, {
      protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "zcode-token-usage", version: q.version },
    });
  } else if (method === "tools/list") {
    reply(reqId, { tools: TOOLS });
  } else if (method === "tools/call") {
    const params = msg.params || {};
    const args = params.arguments || {};
    try {
      const text = toolTokenUsage(args.scope);
      reply(reqId, { content: [{ type: "text", text }], isError: false });
    } catch (e) {
      reply(reqId, {
        content: [{ type: "text", text: L(`查询失败: ${e.message}`, `Query failed: ${e.message}`) }],
        isError: true,
      });
    }
  } else if (reqId != null) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: reqId, error: { code: -32601, message: `unknown method ${method}` },
    }) + "\n");
  }
});
rl.on("close", () => process.exit(0));
process.stderr.write(`[zusage-mcp] started (${q.version}), db=${q.DB_PATH}\n`);
