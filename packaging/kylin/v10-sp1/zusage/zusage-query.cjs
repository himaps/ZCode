/* ZCode token 用量查询核心（Node 移植版，只读访问 ~/.zcode/cli/db/db.sqlite）。
 *
 * 由 zusage.py @7e35a6f（himaps/zcode-token-usage-statusbar，MIT）移植：
 * 查询口径、聚合缓存、快照结构与文本报表逐行对齐；Python 运行依赖移除——
 * 运行环境 = ZCode 自带的 Electron Node（node:sqlite，Electron 44 实测可用）。
 * 两个入口：
 *   - inject-main.cjs（主进程）：snapshot(forceSidsCsv) → 悬浮条数据
 *   - usage-mcp.cjs（ELECTRON_RUN_AS_NODE）：toolUsageText(scope) → 对话内报表
 * 远程 SSH 数据源（python 版 v9）不移植：离线交付无远端场景，snapshot 的
 * remote_* 字段恒为 null/false，结构保留（渲染端按字段渲染不崩）。
 */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const HERE = __dirname;
const DB_PATH = path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite");
const CONFIG_PATH = path.join(HERE, "config.json");

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;   // 最近 30 分钟有请求视为活跃会话
const SUB_PREFIX_LEN = 13;                    // len("sess_subagent")

/* ---------- 配置与语言（同 python 版：config.json 的 lang，缺省 zh） ---------- */

function loadConfig() {
  const cfg = { context_window: 128000, poll_ms: 2000 };
  if (fs.existsSync(CONFIG_PATH)) {
    try { Object.assign(cfg, JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))); } catch (e) { /* 配置坏 = 用缺省 */ }
  }
  return cfg;
}

const CONFIG = loadConfig();
const LANG = CONFIG.lang === "en" ? "en" : "zh";

function L(zh, en) { return LANG === "en" ? en : zh; }

/* ---------- 数值/日期格式（与 python fmt / strftime 对齐） ---------- */

function fmt(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

function group(n) {   // python 的 {n:,}：千分位（整数）
  n = Number(n) || 0;
  const sign = n < 0 ? "-" : "";
  const s = String(Math.abs(Math.trunc(n)));
  return sign + s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];   // python C locale %a

function pad2(x) { return String(x).padStart(2, "0"); }
function tsHMS(ms) { return ms ? new Date(ms).toTimeString().slice(0, 8) : ""; }
function tsMDHMSWeekday(ms) {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${WEEKDAYS[d.getDay()]}`;
}
function tsYMDDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${WEEKDAYS[d.getDay()]}`;
}
function tsMonthDayHMS(ms) {   // "%m-%d %H:%M"
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${d.toTimeString().slice(0, 5)}`;
}
function dayStartMs(base) {
  const d = new Date(base == null ? Date.now() : base);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/* ---------- 连接（只读优先，WAL shm 不可用时退回普通连接；全程只 SELECT） ----------
 * python 版先确认文件存在（sqlite3.connect 对不存在路径会新建空库），node:sqlite 打开
 * 不存在路径直接抛错——语义更简单，同样保持"库没初始化就不碰"。 */

function connect() {
  if (!fs.existsSync(DB_PATH)) throw new Error(`db not found: ${DB_PATH}`);
  let db;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true });
  } catch (e) {
    db = new DatabaseSync(DB_PATH);   // 退回普通连接（只发 SELECT）
  }
  try { db.exec("PRAGMA busy_timeout=3000"); } catch (e) { /* busy_timeout 不可用不挡查询 */ }
  db.prepare("select 1 from model_usage limit 1").get();   // 表可用性探测（schema 异常大声报）
  return db;
}

const all1 = (db, sql, ...args) => db.prepare(sql).all(...args);
const get1 = (db, sql, ...args) => db.prepare(sql).get(...args);

/* ---------- 聚合短缓存（今日合计/会话池是慢变量，2s 陈旧无感） ---------- */

const AGG_TTL_MS = 2000;
const AGG_CACHE = new Map();

function cachedAgg(key, fn) {
  const now = Date.now();
  const hit = AGG_CACHE.get(key);
  if (hit && now - hit.t < AGG_TTL_MS) return hit.v;
  const v = fn();
  if (AGG_CACHE.size > 8) AGG_CACHE.clear();
  AGG_CACHE.set(key, { t: now, v });
  return v;
}

function scanSessionIds(db) {
  /* 全库 session_id → max(completed_at) 一次分组扫描。最新会话与 recent 池共用。 */
  return cachedAgg("scan", () =>
    all1(db, "select session_id, max(completed_at) as m from model_usage group by session_id"));
}

/* ---------- 基础聚合 ---------- */

function sessionUsage(db, sid) {
  // last_request_input 取最近一次 completed 请求的 input_tokens（= 当前上下文容量）。
  // 不能用 max(input_tokens)：会话压缩后 input 骤降，峰值永远不回落（v28 修复）。
  const r = get1(
    db,
    `select count(*) as n, coalesce(sum(input_tokens),0) as inp,
            coalesce(sum(output_tokens),0) as outp, coalesce(sum(reasoning_tokens),0) as reas,
            coalesce(sum(cache_read_input_tokens),0) as crd,
            coalesce(sum(cache_creation_input_tokens),0) as cw,
            coalesce(sum(computed_total_tokens),0) as tot,
            coalesce(sum(tool_call_count),0) as tc,
            (select m2.input_tokens from model_usage m2
              where m2.session_id = m.session_id and m2.status = 'completed'
              order by m2.completed_at desc, m2.id desc limit 1) as last_input,
            count(distinct turn_id) as turns, coalesce(sum(retry_count),0) as retries
     from model_usage m where m.session_id=? and status='completed'`,
    sid,
  );
  return {
    requests: Number(r.n), input: Number(r.inp), output: Number(r.outp), reasoning: Number(r.reas),
    cache_read: Number(r.crd), cache_write: Number(r.cw), total: Number(r.tot), tool_calls: Number(r.tc),
    last_request_input: r.last_input ? Number(r.last_input) : 0, turns: Number(r.turns), retries: Number(r.retries),
  };
}

function rangeUsage(db, startMs, endMs) {
  // 末尾三列（reasoning/retry/cache_write）是 v30/v31 追加，列序保持与 python 版一致
  return get1(
    db,
    `select count(*) as n, coalesce(sum(input_tokens),0) as inp, coalesce(sum(output_tokens),0) as outp,
            coalesce(sum(cache_read_input_tokens),0) as crd, coalesce(sum(computed_total_tokens),0) as tot,
            coalesce(sum(duration_ms),0) as dur, coalesce(sum(reasoning_tokens),0) as reas,
            coalesce(sum(retry_count),0) as retries, coalesce(sum(cache_creation_input_tokens),0) as cw
     from model_usage where status='completed' and completed_at between ? and ?`,
    startMs, endMs,
  );
}

function dailyUsage(db, days) {
  const out = [];
  const now = Date.now();
  for (let i = days - 1; i >= 0; i--) {
    const d0 = dayStartMs(now - i * 86400000);
    out.push([d0, rangeUsage(db, d0, d0 + 86400000)]);
  }
  return out;
}

function recentSessions(db, limit = 10) {
  return all1(
    db,
    `select s.id, coalesce(s.title,'(无标题)') as title, coalesce(s.directory,'') as directory,
            count(m.id) as n, coalesce(sum(m.input_tokens),0) as inp,
            coalesce(sum(m.output_tokens),0) as outp, coalesce(sum(m.computed_total_tokens),0) as tot,
            max(m.completed_at) as last
     from model_usage m left join session s on s.id = m.session_id
     where m.status='completed'
     group by m.session_id order by max(m.completed_at) desc limit ?`,
    limit,
  );
}

function modelUsage(db, days = 7) {
  const since = Date.now() - days * 86400000;
  return all1(
    db,
    `select provider_id as prov, model_id as model, count(*) as n,
            coalesce(sum(input_tokens),0) as inp, coalesce(sum(output_tokens),0) as outp,
            coalesce(sum(computed_total_tokens),0) as tot
     from model_usage where status='completed' and completed_at >= ?
     group by provider_id, model_id order by sum(computed_total_tokens) desc`,
    since,
  );
}

/* ---------- 模型目录查表（context window；文件不存在 = 查不到，走 config 兜底） ---------- */

const CTX_WINDOW_CACHE = new Map();
/* 候选目录：config.catalog_path 优先；其次载荷同级 ../resources/model-providers（deb 布局
 * /opt/ZCode/resources/...）与常见 Windows 安装位置（上游工具原路径）。取最新日期的 catalog。 */
function catalogCandidates() {
  const cands = [];
  if (CONFIG.catalog_path) cands.push(CONFIG.catalog_path);
  for (const dir of [
    path.join(HERE, "..", "resources", "model-providers"),
    "D:/ZCode/resources/model-providers",
    "C:/Program Files/ZCode/resources/model-providers",
  ]) {
    try {
      if (fs.existsSync(dir)) cands.push(dir);
    } catch (e) { /* ignore */ }
  }
  return cands;
}

function lookupContextWindow(modelId) {
  const want = (modelId || "").trim().toLowerCase();
  if (!want) return null;
  if (CTX_WINDOW_CACHE.has(want)) return CTX_WINDOW_CACHE.get(want);
  let result = null;
  let cat = null;
  for (const c of catalogCandidates()) {
    let list = [];
    try {
      list = fs.statSync(c).isDirectory()
        ? fs.readdirSync(c).filter((f) => f.startsWith("models_catalog") && f.endsWith(".json"))
        : [path.basename(c)];
    } catch (e) { continue; }
    if (!list.length) continue;
    list.sort().reverse();   // 最新日期优先（python 版固定文件名，这里按日期序取最新）
    for (const f of list) {
      const p = fs.statSync(c).isDirectory() ? path.join(c, f) : c;
      try { cat = JSON.parse(fs.readFileSync(p, "utf8")); break; } catch (e) { cat = null; }
    }
    if (cat) break;
  }
  if (cat) {
    for (const p of cat.providers || []) {
      for (const m of p.models || []) {
        if (String(m.id || "").toLowerCase() === want) {
          const cw = m.contextWindow;
          result = cw ? Number(cw) : null;
          break;
        }
      }
      if (result !== null || CTX_WINDOW_CACHE.has(want)) break;
    }
  }
  CTX_WINDOW_CACHE.set(want, result);
  return result;
}

/* ---------- 子代理任务名（与渲染端"子智能体目录"面板同源） ---------- */

function promptMatches(title, prompt) {
  const t = (title || "").trim();
  if (!t || !prompt) return false;
  if (t.endsWith("...")) {
    const base = t.slice(0, -3);
    return base.length >= 15 && prompt.startsWith(base);
  }
  return prompt.startsWith(t);
}

const TASK_CACHE = new Map();

function subAgentTasks(db, sid) {
  const stamp = get1(db, "select count(*) as n, coalesce(max(time_updated),0) as u from part where session_id=?", sid);
  const key = `${stamp.n}:${stamp.u}`;
  const hit = TASK_CACHE.get(sid);
  if (hit && hit[0] === key) return hit[1];
  const subRows = new Map(all1(db, "select id, title from session where parent_id=?", sid).map((r) => [r.id, r.title]));
  const agentParts = [];
  for (const prow of all1(db, `select data, time_created from part
      where session_id=? and data like '%"tool":"Agent"%' order by time_created`, sid)) {
    let o;
    try { o = JSON.parse(prow.data); } catch (e) { continue; }
    const st = o.state || {};
    const inp = st.input || {};
    const desc = String(inp.description || "").trim();
    if (desc) agentParts.push({ desc, prompt: String(inp.prompt || "").trim(), out: String(st.output || "") });
  }
  const tasks = {};
  const agentIdRe = /(?:^|\n)agentId:\s*([^\s(]+)/;
  for (const { desc, out } of agentParts) {
    const m = out.match(agentIdRe);
    if (m) tasks["sess_subagent_" + m[1]] = desc;   // 官方回执：完成后 output 尾部 agentId 行（客户端硬关联，无歧义）
  }
  const used = new Set(Object.keys(tasks));
  for (const { desc, prompt, out } of agentParts) {
    if (agentIdRe.test(out)) continue;   // 已走回执关联；兜底只给运行中尚未出现回执的条目
    const cands = [...subRows.entries()].filter(([s, t]) => !used.has(s) && promptMatches(t, prompt));
    if (cands.length === 1) {            // prompt 前缀匹配且候选唯一才绑（同前缀多候选宁可无名）
      tasks[cands[0][0]] = desc;
      used.add(cands[0][0]);
    }
  }
  if (TASK_CACHE.size > 32) TASK_CACHE.clear();
  TASK_CACHE.set(sid, [key, tasks]);
  return tasks;
}

/* ---------- 工作区报表 ----------
 * 口径：主会话 = directory 命中且无父且非 sess_subagent 前缀；子代理按 parent_id 归并去重。
 * 子代理会话（sess_subagent_*）的 directory 字段也等于工作区目录，直接按 directory 聚合会把
 * 主/子重复计数，必须走 parent_id 归并。报表单连接一次算齐——库实时写入，分次查询之间对不上账。 */

function usageRows(db, sids) {
  if (!sids.length) return {};
  const qm = Array(sids.length).fill("?").join(",");
  const per = {};
  for (const r of all1(db, `select session_id, count(*) n,
        coalesce(sum(input_tokens),0) inp, coalesce(sum(output_tokens),0) outp,
        coalesce(sum(reasoning_tokens),0) reas,
        coalesce(sum(cache_read_input_tokens),0) crd,
        coalesce(sum(computed_total_tokens),0) tot,
        min(completed_at) first_at, max(completed_at) last_at
     from model_usage where status='completed' and session_id in (${qm})
     group by session_id`, ...sids)) {
    per[r.session_id] = r;
  }
  return per;
}

function matchWorkspaces(db, pattern) {
  /* 工作区目录匹配：子串（python 版 SQLite LIKE 对 ASCII 大小写不敏感）或单词首字母缩写
   * （abc → **A**pple **B**anana **C**herry）。返回 [[directory, 会话数], ...] 按会话数降序。 */
  const pat = pattern.toLowerCase();
  const out = [];
  for (const r of all1(db, "select directory, count(*) n from session group by directory order by n desc")) {
    const d = r.directory || "";
    if (d.toLowerCase().includes(pat)) { out.push([d, Number(r.n)]); continue; }
    const initials = d.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0]).join("").toLowerCase();
    if (pat.length >= 2 && initials.includes(pat)) out.push([d, Number(r.n)]);
  }
  return out;
}

function reprLite(s) {   // python repr 的够用版：'x'，含单引号时 "x"
  s = String(s);
  return s.includes("'") ? JSON.stringify(s) : "'" + s + "'";
}

function renderWorkspace(db, pattern, top = 15) {
  pattern = (pattern || "").trim();
  const dirs = pattern ? matchWorkspaces(db, pattern) : [];
  if (!dirs.length) {
    const lines = [L(`未找到目录含 ${reprLite(pattern)} 的工作区。现有工作区（按会话数前 10）：`,
                     `No workspace with directory matching ${reprLite(pattern)}. Existing workspaces (top 10 by sessions):`)];
    for (const r of all1(db, "select directory, count(*) n from session group by directory order by n desc limit 10")) {
      lines.push(`  ${String(Number(r.n)).padStart(4)}  ${r.directory}`);
    }
    return lines.join("\n");
  }
  const dirNames = dirs.map((d) => d[0]);
  const qd = Array(dirNames.length).fill("?").join(",");
  const mains = all1(db,
    `select id, title, time_created from session
     where directory in (${qd}) and parent_id is null and substr(id,1,${SUB_PREFIX_LEN})!='sess_subagent'
     order by time_created`, ...dirNames);
  const mainIds = mains.map((r) => r.id);
  let subs = [];
  if (mainIds.length) {
    const qm = Array(mainIds.length).fill("?").join(",");
    subs = all1(db, `select id, title, parent_id from session where parent_id in (${qm})`, ...mainIds);
  }
  const allIds = [...new Set([...mainIds, ...subs.map((r) => r.id)])];
  const per = allIds.length ? usageRows(db, allIds) : {};
  const models = allIds.length
    ? all1(db,
      `select model_id, count(*) n,
             coalesce(sum(input_tokens),0) inp, coalesce(sum(output_tokens),0) outp,
             coalesce(sum(computed_total_tokens),0) tot
       from model_usage where status='completed' and session_id in (${Array(allIds.length).fill("?").join(",")})
       group by model_id order by tot desc`, ...allIds)
    : [];

  const agg = (ids) => {
    const rows = ids.map((i) => per[i]).filter(Boolean);
    const sum = (k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
    return { n: sum("n"), inp: sum("inp"), outp: sum("outp"), reas: sum("reas"), crd: sum("crd"), tot: sum("tot") };
  };
  const subOf = new Map();
  for (const s of subs) {
    if (!subOf.has(s.parent_id)) subOf.set(s.parent_id, []);
    subOf.get(s.parent_id).push(s.id);
  }
  const subIds = [...subOf.values()].flat();
  const tm = agg(mainIds);
  const ts = agg(subIds);
  const ta = agg(allIds);

  const lines = [];
  if (dirs.length === 1) {
    lines.push(L(`■ 工作区 ${dirs[0][0]}`, `■ Workspace ${dirs[0][0]}`));
  } else {
    lines.push(L(`■ 工作区（匹配 ${reprLite(pattern)}，命中 ${dirs.length} 个）`,
                 `■ Workspaces matching ${reprLite(pattern)} (${dirs.length} dirs)`));
    for (const [d, n] of dirs.slice(0, 5)) lines.push(`  ${String(n).padStart(4)}  ${d}`);
  }
  if (!Object.keys(per).length) {
    lines.push(L("该工作区暂无 completed 请求。", "No completed requests in this workspace yet."));
    return lines.join("\n");
  }
  const firsts = Object.values(per).map((r) => Number(r.first_at)).filter(Boolean);
  const lasts = Object.values(per).map((r) => Number(r.last_at)).filter(Boolean);
  const withoutReq = mainIds.length - mainIds.filter((i) => per[i]).length;
  lines.push(L(
    `主会话 ${mainIds.length} 个（其中无请求 ${withoutReq} 个） + 子代理 ${subs.length} 个 ｜ ` +
    `${tsMonthDayHMS(Math.min(...firsts))} ~ ${tsMonthDayHMS(Math.max(...lasts))}`,
    `${mainIds.length} main sessions (${withoutReq} without requests)` +
    ` + ${subs.length} subagents ｜ ${tsMonthDayHMS(Math.min(...firsts))} ~ ${tsMonthDayHMS(Math.max(...lasts))}`));
  lines.push(L(
    `请求 ${group(ta.n)}（主 ${group(tm.n)} / 子 ${group(ts.n)}）  input ${group(ta.inp)}（缓存读 ${group(ta.crd)}）  ` +
    `output ${group(ta.outp)}（含 reasoning ${group(ta.reas)}）`,
    `${group(ta.n)} requests (main ${group(tm.n)} / sub ${group(ts.n)})  input ${group(ta.inp)} (cache-read ${group(ta.crd)})  ` +
    `output ${group(ta.outp)} (incl. reasoning ${group(ta.reas)})`));
  lines.push(L(`合计（=input+output，缓存读已含在 input 内） ${group(ta.tot)}`,
               `Total (=input+output; cache-read already inside input) ${group(ta.tot)}`));

  const ranked = [];
  for (const m of mains) {
    if (per[m.id]) {
      const su = agg(subOf.get(m.id) || []);
      ranked.push([m, per[m.id], su]);
    }
  }
  ranked.sort((a, b) => (Number(b[1].tot) + Number(b[2].tot)) - (Number(a[1].tot) + Number(a[2].tot)));
  lines.push(L(`■ 按会话（含其子代理，按含子合计降序，前 ${top}）`,
               `■ By session (incl. subagents, top ${top} by combined total)`));
  for (const [m, u, su] of ranked.slice(0, top)) {
    const nsub = (subOf.get(m.id) || []).length;
    const subtxt = nsub ? L(` +子${nsub}个 ${group(su.tot)}`, ` +${nsub} sub ${group(su.tot)}`) : "";
    const t = (m.title || L("(无标题)", "(untitled)")).replace(/\n/g, " ");
    lines.push(`  ${tsMonthDayHMS(Number(u.last_at))}  ${group(u.n)}req  in ${group(u.inp)}  out ${group(u.outp)}  ` +
      `${L("合计", "total")} ${group(u.tot)}${subtxt}  ${t.slice(0, 26)}`);
  }
  if (ranked.length > top) {
    const rest = agg(ranked.slice(top).map((x) => x[0].id));
    lines.push(L(`  （另有 ${ranked.length - top} 个会话 合计 ${group(rest.tot)}）`,
                 `  (…plus ${ranked.length - top} sessions totalling ${group(rest.tot)})`));
  }
  lines.push(L("■ 按模型", "■ By model"));
  for (const r of models) {
    lines.push(`  ${String(r.model_id).padEnd(24)} ${group(r.n)}req  in ${group(r.inp)}  out ${group(r.outp)}  ` +
      `${L("合计", "total")} ${group(r.tot)}`);
  }
  return lines.join("\n");
}

/* ---------- 机器可读快照（悬浮条数据源） ---------- */

const EMPTY_TURN = { requests: 0, retries: 0, tool_calls: 0, tool_errors: 0, input: 0,
  output: 0, reasoning: 0, cache_read: 0, cache_write: 0, total: 0, duration_ms: 0, ttft_ms: 0 };

function sessionSnapshot(db, sid, cfg) {
  const srow = get1(db, "select * from session where id=?", sid);
  const u = sessionUsage(db, sid);
  const last = get1(
    db,
    `select duration_ms, coalesce(time_to_first_token_ms,0) ttft, completed_at, turn_id, model_id,
            output_tokens, first_token_at
     from model_usage where session_id=? and status='completed'
     order by completed_at desc limit 1`, sid,
  );
  // 本轮数据源 = turn_usage 表的每轮完整聚合（v30 起）；轮进行中没落 completed 行时
  // 回退 model_usage 现场聚合，保持实时显示。
  let lt = { ...EMPTY_TURN };
  if (last && last.turn_id) {
    const t = get1(
      db,
      `select coalesce(model_request_count,0) req, coalesce(model_retry_count,0) ret,
              coalesce(tool_call_count,0) tc, coalesce(tool_error_count,0) te,
              coalesce(input_tokens,0) inp, coalesce(output_tokens,0) outp, coalesce(reasoning_tokens,0) reas,
              coalesce(cache_read_input_tokens,0) crd, coalesce(cache_creation_input_tokens,0) cw,
              coalesce(computed_total_tokens,0) tot,
              coalesce(duration_ms,0) dur, coalesce(time_to_first_token_ms,0) ttft_ms
       from turn_usage where session_id=? and turn_id=? and status='completed'`,
      sid, last.turn_id,
    );
    if (t) {
      lt = { requests: Number(t.req), retries: Number(t.ret), tool_calls: Number(t.tc), tool_errors: Number(t.te),
        input: Number(t.inp), output: Number(t.outp), reasoning: Number(t.reas), cache_read: Number(t.crd),
        cache_write: Number(t.cw), total: Number(t.tot), duration_ms: Number(t.dur), ttft_ms: Number(t.ttft_ms) };
    } else {
      const r = get1(
        db,
        `select count(*) n, coalesce(sum(input_tokens),0) inp, coalesce(sum(output_tokens),0) outp,
              coalesce(sum(computed_total_tokens),0) tot, coalesce(sum(duration_ms),0) dur,
              coalesce(sum(cache_read_input_tokens),0) crd, coalesce(sum(reasoning_tokens),0) reas,
              coalesce(sum(cache_creation_input_tokens),0) cw
       from model_usage where session_id=? and turn_id=? and status='completed'`,
        sid, last.turn_id,
      );
      lt = { requests: Number(r.n), retries: 0, tool_calls: 0, tool_errors: 0, input: Number(r.inp),
        output: Number(r.outp), reasoning: Number(r.reas), cache_read: Number(r.crd), cache_write: Number(r.cw),
        total: Number(r.tot), duration_ms: Number(r.dur), ttft_ms: 0 };
    }
  }
  const lr = get1(db, "select max(completed_at) m from model_usage where session_id=?", sid);
  const lastAt = lr && Number(lr.m) ? Number(lr.m) : 0;
  const active = Boolean(lastAt && Date.now() - lastAt < SESSION_TIMEOUT_MS);
  const ctxAuto = last ? lookupContextWindow(last.model_id) : null;
  // 生成速度：输出 token ÷ 生成耗时（首 token 之后到完成；无 first_token_at 时退化为总耗时）
  let tps = 0;
  if (last && Number(last.output_tokens)) {
    let genMs = null;
    if (Number(last.first_token_at) && Number(last.completed_at) > Number(last.first_token_at)) {
      genMs = Number(last.completed_at) - Number(last.first_token_at);
    } else if (Number(last.duration_ms)) {
      genMs = Number(last.duration_ms);
    }
    if (genMs) tps = Math.round((Number(last.output_tokens) / (genMs / 1000)) * 10) / 10;
  }
  const subRows = all1(
    db,
    `select m.session_id, coalesce(m.agent,'') agent, coalesce(s2.title,'') title, count(*) n,
            coalesce(sum(m.computed_total_tokens),0) tot,
            coalesce(sum(m.input_tokens),0) inp, coalesce(sum(m.output_tokens),0) outp,
            coalesce(sum(m.cache_read_input_tokens),0) crd, coalesce(sum(m.reasoning_tokens),0) reas,
            coalesce(sum(m.cache_creation_input_tokens),0) cw, max(m.completed_at) last, s2.time_created created
     from model_usage m join session s2 on m.session_id = s2.id
     where m.query_source='subagent' and s2.parent_id=? and m.status='completed'
     group by m.session_id order by max(m.completed_at) desc`, sid,
  );
  const subTasks = subRows.length ? subAgentTasks(db, sid) : {};
  const nowMs = Date.now();
  const sumSub = (i) => subRows.reduce((a, r) => a + Number(r[i]), 0);
  const sub = {
    requests: sumSub("n"), total: sumSub("tot"), input: sumSub("inp"), output: sumSub("outp"),
    cache_read: sumSub("crd"), reasoning: sumSub("reas"), cache_write: sumSub("cw"),
    active: subRows.some((r) => Number(r.last) && nowMs - Number(r.last) < 30000),
    list: subRows.map((r) => ({
      sid: r.session_id, agent: r.agent, title: r.title, task: subTasks[r.session_id] || "",
      requests: Number(r.n), total: Number(r.tot), input: Number(r.inp), output: Number(r.outp),
      cache_read: Number(r.crd), reasoning: Number(r.reas), cache_write: Number(r.cw),
      last: Number(r.last) || 0, active: Boolean(Number(r.last) && nowMs - Number(r.last) < 30000),
    })),
  };
  // 工具调用明细（tool_usage 表，本会话按工具分组；status=running 的行不计入）
  const toolRows = all1(
    db,
    `select tool_name, count(*) n, coalesce(sum(duration_ms),0) dur,
            sum(case when status='error' then 1 else 0 end) errs
     from tool_usage where session_id=? and status in ('completed','error')
     group by tool_name order by count(*) desc, tool_name`, sid,
  );
  const tools = {
    total: toolRows.reduce((a, r) => a + Number(r.n), 0),
    errors: toolRows.reduce((a, r) => a + (Number(r.errs) || 0), 0),
    list: toolRows.map((r) => ({ name: r.tool_name, count: Number(r.n), duration_ms: Number(r.dur), errors: Number(r.errs) || 0 })),
  };
  return {
    sid,
    title: srow ? srow.title || "" : "",
    active,
    turns: Number(u.turns), requests: Number(u.requests), input: Number(u.input), output: Number(u.output),
    reasoning: Number(u.reasoning), cache_read: Number(u.cache_read), cache_write: Number(u.cache_write),
    total: Number(u.total), tool_calls: Number(u.tool_calls), retries: Number(u.retries),
    ctx: u.last_request_input,
    updated: lastAt ? tsHMS(lastAt) : "",
    sub, tools,
    last_turn: lt,
    last: {
      duration_ms: last ? Number(last.duration_ms) : 0,
      ttft_ms: last ? Number(last.ttft) : 0,
      model: last ? last.model_id : "",
      tps,
    },
    // 代码变更统计（session 表 summary_* 列，ZCode 目前未填充、全库为 NULL，有值才会显示）
    code: { add: srow ? srow.summary_additions : null, del: srow ? srow.summary_deletions : null, files: srow ? srow.summary_files : null },
    // 最近一次"上下文超限被拒"的时刻（该请求 status=error，不会进 completed 统计）；
    // 晚于最近成功请求 = 仍处于超限状态，进度条亮红告警
    ctx_exc: Number(get1(db, `select coalesce(max(coalesce(completed_at, started_at)),0) m
        from model_usage where session_id=? and context_exceeded=1`, sid).m) || 0,
    context_window: ctxAuto || Number(cfg.context_window) || 128000,
    context_auto: ctxAuto != null,
    last_at: lastAt,
    is_sub: sid.startsWith("sess_subagent"),
    parent: srow ? srow.parent_id || null : null,
  };
}

function lightSnapshot(db, sid, cfg) {
  /* recent 池轻量行（v8 瘦身）：两条聚合 SQL 出齐顶层计数，明细字段给空结构。
   * sub.list 聚合数字置 0 而非缺失：overlay 的子代理面板/汇总按字段渲染，结构必须完整。 */
  const u = sessionUsage(db, sid);
  const srow = get1(db, "select title, summary_additions, summary_deletions, summary_files, parent_id from session where id=?", sid);
  const lr = get1(db, "select max(completed_at) m from model_usage where session_id=?", sid);
  const lastAt = lr && Number(lr.m) ? Number(lr.m) : 0;
  return {
    sid,
    title: (srow && srow.title) || "",
    active: Boolean(lastAt && Date.now() - lastAt < SESSION_TIMEOUT_MS),
    turns: Number(u.turns), requests: Number(u.requests), input: Number(u.input), output: Number(u.output),
    reasoning: Number(u.reasoning), cache_read: Number(u.cache_read), cache_write: Number(u.cache_write),
    total: Number(u.total), tool_calls: Number(u.tool_calls), retries: Number(u.retries),
    ctx: u.last_request_input,
    updated: lastAt ? tsHMS(lastAt) : "",
    sub: { requests: 0, total: 0, input: 0, output: 0, cache_read: 0, reasoning: 0, cache_write: 0, active: false, list: [] },
    tools: { total: Number(u.tool_calls), errors: 0, list: [] },
    last_turn: { ...EMPTY_TURN },
    last: { duration_ms: 0, ttft_ms: 0, model: "", tps: 0 },
    code: { add: srow ? srow.summary_additions : null, del: srow ? srow.summary_deletions : null, files: srow ? srow.summary_files : null },
    ctx_exc: 0,
    context_window: Number(cfg.context_window) || 128000, context_auto: false,
    last_at: lastAt,
    is_sub: sid.startsWith("sess_subagent"),
    parent: srow ? srow.parent_id || null : null,
  };
}

function snapshot(forceSidsCsv = "") {
  /* 单次快照：最新会话 + 最近 6+6 会话池 + 今日。forceSidsCsv：各窗口当前会话 id
   * （逗号分隔），全部强制纳入快照。每请求新开连接：不持长读事务，WAL checkpoint 不受阻碍。 */
  const forceSids = [];
  for (const raw of String(forceSidsCsv).split(",")) {
    const s = raw.trim();
    if (s && /^[A-Za-z0-9_-]+$/.test(s) && !forceSids.includes(s)) forceSids.push(s);
  }
  let db;
  try {
    db = connect();
    const today = cachedAgg("today", () => {
      const d0 = dayStartMs();
      return rangeUsage(db, d0, d0 + 86400000);
    });
    const rows = scanSessionIds(db);
    let haveLocal = null;
    let knownSids = [];
    if (forceSids.length) {
      const qm = Array(forceSids.length).fill("?").join(",");
      haveLocal = new Set(all1(db, `select id from session where id in (${qm})`, ...forceSids).map((r) => r.id));
      for (const r of all1(db, `select distinct session_id from model_usage where session_id in (${qm})`, ...forceSids)) haveLocal.add(r.session_id);
      knownSids = forceSids.filter((s) => haveLocal.has(s));
    }
    // 本地库里没有的 force 会话（远端/他机会话，或数据还没落库）。渲染端据此给提示：
    // 零值不再只能靠用户猜"插件坏了"（issue #14）。
    const notLocal = forceSids.filter((s) => !haveLocal || !haveLocal.has(s));
    const latest = rows.length ? rows.reduce((a, b) => (Number(b.m) > Number(a.m) ? b : a)).session_id : null;
    let base;
    if (latest) {
      base = sessionSnapshot(db, latest, CONFIG);
    } else {
      // 空库（无任何 completed 请求）fallback：字段必须与 sessionSnapshot 对齐（v32 审查修复）
      base = {
        sid: "", title: "", active: false, turns: 0, requests: 0, input: 0, output: 0, reasoning: 0,
        cache_read: 0, cache_write: 0, total: 0, tool_calls: 0, retries: 0, ctx: 0, updated: "",
        last_turn: { ...EMPTY_TURN },
        last: { duration_ms: 0, ttft_ms: 0, model: "", tps: 0 },
        code: { add: null, del: null, files: null }, ctx_exc: 0,
        tools: { total: 0, errors: 0, list: [] },
        sub: { requests: 0, total: 0, input: 0, output: 0, cache_read: 0, reasoning: 0, cache_write: 0, active: false, list: [] },
        context_window: Number(CONFIG.context_window) || 128000, context_auto: false,
      };
    }
    const normal = rows.filter((r) => !String(r.session_id).startsWith("sess_subagent"))
      .sort((a, b) => Number(b.m) - Number(a.m)).slice(0, 6);
    const suba = rows.filter((r) => String(r.session_id).startsWith("sess_subagent"))
      .sort((a, b) => Number(b.m) - Number(a.m)).slice(0, 6);
    let ids = [...normal.map((r) => r.session_id), ...suba.map((r) => r.session_id)];
    ids = [...new Set(ids)];
    if (latest && !ids.includes(latest)) ids.unshift(latest);
    for (const fs of [...forceSids].reverse()) if (!ids.includes(fs)) ids.unshift(fs);
    // recent 池瘦身（v8）：完整快照只给兜底候选（force + latest + 最近活跃前 2），其余走轻量查询
    const fullN = forceSids.length + 3;
    const rec = [];
    ids.forEach((sid, i) => {
      if (sid === latest) rec.push(base);
      else if (i < fullN) rec.push(sessionSnapshot(db, sid, CONFIG));
      else rec.push(lightSnapshot(db, sid, CONFIG));
    });
    return {
      session: base,
      last_turn: base.last_turn,
      last: base.last,
      today: {
        requests: Number(today.n), input: Number(today.inp), output: Number(today.outp),
        cache_read: Number(today.crd), total: Number(today.tot),
        reasoning: Number(today.reas), retries: Number(today.retries), cache_write: Number(today.cw),
      },
      // 远程数据源字段保留（python 版 v9 的 SSH 场景）：离线交付恒为未启用
      remote_today: null,
      remote_error: null,
      not_local: notLocal,
      remote_enabled: false,
      known_sids: knownSids,
      context_window: base.context_window,
      context_auto: base.context_auto,
      code: base.code,
      ctx_exc: base.ctx_exc,
      tools: base.tools,
      recent: rec,
    };
  } finally {
    db.close();
  }
}

/* ---------- 文本报表（MCP token_usage 工具；与 python 版逐字对齐） ---------- */

function renderCurrent(db) {
  const rows = scanSessionIds(db);
  let sess = null;
  let lastAt = 0;
  if (rows.length) {
    const top = rows.reduce((a, b) => (Number(b.m) > Number(a.m) ? b : a));
    lastAt = Number(top.m) || 0;
    sess = get1(db, "select * from session where id=?", top.session_id);
  }
  const lines = [];
  if (sess) {
    const u = sessionUsage(db, sess.id);
    const active = lastAt && Date.now() - lastAt < SESSION_TIMEOUT_MS;
    const mark = active ? L("🟢 活跃", "🟢 active") : L("⚪ 闲置", "⚪ idle");
    lines.push(L(`■ 当前会话 [${mark}]  `, `■ Current session [${mark}]  `) + (sess.title || ""));
    if (sess.directory) lines.push(L(`  目录: ${sess.directory}`, `  dir: ${sess.directory}`));
    lines.push(L(`  ${u.turns} 轮 / ${u.requests} 次请求 / ${u.tool_calls} 次工具调用`,
                 `  ${u.turns} turns / ${u.requests} requests / ${u.tool_calls} tool calls`));
    lines.push(
      L(`  input ${fmt(u.input)} (其中 cache read ${fmt(u.cache_read)})  output ${fmt(u.output)}  合计 ${fmt(u.total)}`,
        `  input ${fmt(u.input)} (incl. cache read ${fmt(u.cache_read)})  output ${fmt(u.output)}  total ${fmt(u.total)}`));
    lines.push(L(`  上下文容量 ≈ ${fmt(u.last_request_input)} tokens (最近一次请求输入)`,
                 `  context capacity ≈ ${fmt(u.last_request_input)} tokens (latest request input)`));
    if (lastAt) lines.push(L(`  最后活动: ${tsHMS(lastAt)}`, `  last activity: ${tsHMS(lastAt)}`));
    lines.push("");
  }
  const d0 = dayStartMs();
  const today = rangeUsage(db, d0, d0 + 86400000);
  lines.push(L(`■ 今日 (${tsYMDDay(Date.now())})`, `■ Today (${tsYMDDay(Date.now())})`));
  lines.push(
    L(`  ${today.n} 次请求  input ${fmt(today.inp)} (cache read ${fmt(today.crd)})  output ${fmt(today.outp)}  合计 ${fmt(today.tot)}`,
      `  ${today.n} requests  input ${fmt(today.inp)} (cache read ${fmt(today.crd)})  output ${fmt(today.outp)}  total ${fmt(today.tot)}`));
  return lines.join("\n");
}

function renderToday(db) {
  const d0 = dayStartMs();
  const today = rangeUsage(db, d0, d0 + 86400000);
  const head = L(`■ 今日 (${tsYMDDay(Date.now())})`, `■ Today (${tsYMDDay(Date.now())})`);
  const row = L(`  ${today.n} 次请求  input ${fmt(today.inp)} (cache read ${fmt(today.crd)})  output ${fmt(today.outp)}  合计 ${fmt(today.tot)}`,
                `  ${today.n} requests  input ${fmt(today.inp)} (cache read ${fmt(today.crd)})  output ${fmt(today.outp)}  total ${fmt(today.tot)}`);
  return head + "\n" + row;
}

function renderDays(db, days) {
  const lines = [L(`■ 近 ${days} 天每日用量 (合计=input+output)`, `■ Last ${days} days (total=input+output)`)];
  for (const [d0, r] of dailyUsage(db, days)) {
    const bar = "█".repeat(Math.max(0, Math.min(30, Math.trunc(Number(r.tot) / 200000))));
    lines.push(
      L(`  ${tsMDHMSWeekday(d0)}  ${String(r.n).padStart(4)} 次  in ${fmt(r.inp).padStart(8)}  out ${fmt(r.outp).padStart(7)}  合计 ${fmt(r.tot).padStart(8)}  ${bar}`,
        `  ${tsMDHMSWeekday(d0)}  ${String(r.n).padStart(4)} req  in ${fmt(r.inp).padStart(8)}  out ${fmt(r.outp).padStart(7)}  total ${fmt(r.tot).padStart(8)}  ${bar}`));
  }
  return lines.join("\n");
}

function renderSessions(db, limit = 10) {
  const lines = [L(`■ 最近 ${limit} 个会话`, `■ Last ${limit} sessions`)];
  for (const r of recentSessions(db, limit)) {
    let title = r.title;
    if (LANG === "en" && title === "(无标题)") title = "(untitled)";
    const dname = r.directory ? String(r.directory).replace(/\\/g, "/").split("/").pop() : "?";
    lines.push(
      L(`  ${tsMonthDayHMS(Number(r.last))}  ${fmt(r.tot).padStart(8)}  (${fmt(r.inp)} in / ${fmt(r.outp)} out, ${r.n} 请求)  `,
        `  ${tsMonthDayHMS(Number(r.last))}  ${fmt(r.tot).padStart(8)}  (${fmt(r.inp)} in / ${fmt(r.outp)} out, ${r.n} requests)  `) +
      `[${dname}]  ${String(title).slice(0, 32)}  [${String(r.id).slice(0, 13)}]`);
  }
  return lines.join("\n");
}

function renderModels(db, days = 7) {
  const lines = [L(`■ 近 ${days} 天按模型`, `■ Last ${days} days by model`)];
  for (const r of modelUsage(db, days)) {
    lines.push(
      L(`  ${String(r.model).padEnd(22)} ${String(r.n).padStart(5)} 次  in ${fmt(r.inp).padStart(8)}  out ${fmt(r.outp).padStart(7)}  合计 ${fmt(r.tot).padStart(8)}  (${r.prov})`,
        `  ${String(r.model).padEnd(22)} ${String(r.n).padStart(5)} req  in ${fmt(r.inp).padStart(8)}  out ${fmt(r.outp).padStart(7)}  total ${fmt(r.tot).padStart(8)}  (${r.prov})`));
  }
  return lines.join("\n");
}

function renderSessionDetail(db, prefix) {
  let rows = all1(db, "select id from session where id like ?", prefix + "%");
  if (!rows.length) rows = all1(db, "select distinct session_id from model_usage where session_id like ?", prefix + "%");
  if (!rows.length) {
    return L(`未找到 id 前缀为 ${reprLite(prefix)} 的会话`, `No session found with id prefix ${reprLite(prefix)}`);
  }
  const sid = rows[0].id ?? rows[0].session_id;
  const sess = get1(db, "select * from session where id=?", sid);
  const u = sessionUsage(db, sid);
  let head = L(`■ 会话 ${sid}`, `■ Session ${sid}`);
  if (sess) {
    head += `  ${sess.title || ""}`;
    if (sess.directory) head += L(`\n  目录: ${sess.directory}`, `\n  dir: ${sess.directory}`);
  }
  const body = L(
    `  ${u.turns} 轮 / ${u.requests} 次请求\n` +
    `  input ${fmt(u.input)} (其中 cache read ${fmt(u.cache_read)})  output ${fmt(u.output)}  合计 ${fmt(u.total)}（合计=input+output，缓存读已含在 input 内）\n` +
    `  上下文容量 ≈ ${fmt(u.last_request_input)} tokens`,
    `  ${u.turns} turns / ${u.requests} requests\n` +
    `  input ${fmt(u.input)} (incl. cache read ${fmt(u.cache_read)})  output ${fmt(u.output)}  total ${fmt(u.total)} (total=input+output; cache-read already inside input)\n` +
    `  context capacity ≈ ${fmt(u.last_request_input)} tokens`);
  const lines = [head, body];
  const last = Number(get1(db, "select max(completed_at) m from model_usage where session_id=?", sid).m);
  if (last) lines.push(L(`  最后活动: ${tsMonthDayHMS(last)}`, `  last activity: ${tsMonthDayHMS(last)}`));
  const mrows = all1(
    db,
    `select model_id, count(*) n, coalesce(sum(input_tokens),0) inp,
            coalesce(sum(output_tokens),0) outp, coalesce(sum(computed_total_tokens),0) tot
     from model_usage where session_id=? and status='completed'
     group by model_id order by sum(computed_total_tokens) desc limit 6`, sid,
  );
  if (mrows.length) {
    lines.push(L("  按模型:", "  By model:"));
    for (const r of mrows) {
      lines.push(`    ${String(r.model_id).padEnd(24)} ${group(r.n)}req  in ${fmt(r.inp)}  out ${fmt(r.outp)}  ${L("合计", "total")} ${fmt(r.tot)}`);
    }
  }
  const subRows = all1(
    db,
    `select m.session_id, coalesce(s2.title,'') title, count(*) n,
            coalesce(sum(m.computed_total_tokens),0) tot, max(m.completed_at) last
     from model_usage m join session s2 on m.session_id = s2.id
     where m.query_source='subagent' and s2.parent_id=? and m.status='completed'
     group by m.session_id order by max(m.completed_at) desc`, sid,
  );
  if (subRows.length) {
    const tasks = subAgentTasks(db, sid);
    lines.push(
      L(`  子代理: ${subRows.length} 个 / ${group(subRows.reduce((a, r) => a + Number(r.n), 0))}req / 合计 ${group(subRows.reduce((a, r) => a + Number(r.tot), 0))}`,
        `  Subagents: ${subRows.length} / ${group(subRows.reduce((a, r) => a + Number(r.n), 0))}req / total ${group(subRows.reduce((a, r) => a + Number(r.tot), 0))}`));
    for (const r of subRows.slice(0, 8)) {
      const name = tasks[r.session_id] || r.title || r.session_id;
      lines.push(`    ${fmt(r.tot).padStart(8)}  ${String(r.n).padStart(3)}req  ${String(name).replace(/\n/g, " ").slice(0, 30)}  [${String(r.session_id).slice(-6)}]`);
    }
    if (subRows.length > 8) lines.push(L(`    （另有 ${subRows.length - 8} 个）`, `    (…plus ${subRows.length - 8} more)`));
  }
  return lines.join("\n");
}

/* ---------- MCP scope 分发（usage_mcp.py 的 token_usage(scope) 同款语义） ---------- */

function toolUsageText(scope = "current") {
  let db = null;
  try {
    db = connect();
    if (scope === "current" || scope === "now") return renderCurrent(db);
    if (scope === "today") return renderToday(db);
    if (scope.startsWith("days:")) return renderDays(db, Number(scope.slice(5)) || 7);
    if (scope === "week") return renderDays(db, 7);
    if (scope.startsWith("sessions")) {
      const m = scope.match(/^sessions(?::(\d+))?$/);
      if (m) return renderSessions(db, m[1] ? Number(m[1]) : 10);
    }
    if (scope.startsWith("models")) {
      const m = scope.match(/^models(?::(\d+))?$/);
      if (m) return renderModels(db, m[1] ? Number(m[1]) : 7);
    }
    if (scope.startsWith("session:")) return renderSessionDetail(db, scope.slice(8).trim());
    if (scope.startsWith("workspace:")) return renderWorkspace(db, scope.slice(10).trim());
    return L(`未知 scope: ${JSON.stringify(scope)}。可用: current | today | week | days:N | sessions[:N] | models[:days] | session:<id前缀> | workspace:<目录关键词>`,
              `Unknown scope: ${JSON.stringify(scope)}. Available: current | today | week | days:N | sessions[:N] | models[:days] | session:<id prefix> | workspace:<dir keyword>`);
  } finally {
    if (db) db.close();
  }
}

module.exports = {
  version: "2.0.0-node",
  DB_PATH,
  CONFIG,
  L,
  fmt,
  connect,
  snapshot,
  toolUsageText,
};
