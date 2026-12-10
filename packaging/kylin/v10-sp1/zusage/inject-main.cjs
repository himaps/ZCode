/* ZCode token 用量注入 loader v2-node（主进程，构建期注入版）。
 * 由构建期 inject-asar.mjs 在 app.asar 入口尾部追加一行 import 引入（目标机零安装动作）。
 * 职责：
 *   1) 向每个窗口注入 overlay.js（mtime 变化热更新，免重启；查询核心 zusage-query.cjs
 *      变化则清 require 缓存热替换，无需重启任何进程）；
 *   2) 触发式拉取：fs.watch 监听 db 目录，db.sqlite/-wal 一有写入（去抖 300ms）就
 *      在主进程内查询并推送。限频 config.activity_min_ms（默认 1500ms），限频到点
 *      自动补拉，最后一笔写入不漏；完全空闲时零查询（仅兜底心跳
 *      config.heartbeat_ms，默认 30s，防文件事件丢失）。
 *   3) 每窗口当前会话（v6）：渲染端 workspace shell 把焦点会话 id 经 IPC
 *      "zcode:sync-active-task-session" 推给主进程（客户端自带通道），
 *      这里追加监听记录 webContents.id → 会话 id：查询时把全部窗口的会话强制纳入快照，
 *      推送时给每个窗口注入 mine 字段——多窗口各自显示自己的会话。
 *   4) 查询核心 = 主进程内 node:sqlite 只读查 ZCode 自有 db（无外部进程、无解释器依赖；
 *      node:sqlite 可用性由构建期门禁 + verify 冒烟双重实测）。任何失败只打日志，
 *      不影响客户端。 */
"use strict";
const path = require("path");
const fs = require("fs");
const { app, webContents } = require("electron");

const HERE = __dirname;   // 载荷目录（deb: /opt/ZCode/zusage）
const CONFIG = path.join(HERE, "config.json");
const OVERLAY = path.join(HERE, "overlay.js");
const QUERY_MOD = path.join(HERE, "zusage-query.cjs");
const LOG = (...a) => console.error("[zusage]", ...a);

/* ---------- 配置（mtime 判变化后读文件；缺省与 python 版一致） ---------- */

function readCfg() {
  const c = {
    activity_min_ms: 1500,
    heartbeat_ms: 30000,
    hot_reload: true,
    context_window: 1000000,
    lang: "zh",
  };
  try { Object.assign(c, JSON.parse(fs.readFileSync(CONFIG, "utf8"))); } catch (e) { }
  return c;
}

let cfgMtime = 0;
let cfgCache = null;
function readCfgCached() {
  let m = 0;
  try { m = fs.statSync(CONFIG).mtimeMs; } catch (e) { }
  if (!cfgCache || m !== cfgMtime) {
    cfgMtime = m;
    cfgCache = readCfg();
  }
  return cfgCache;
}

/* ---------- 查询核心（主进程内 require；mtime 变化清缓存热替换） ---------- */

let queryMod = null;
let queryMtime = 0;
function getQueryMod() {
  let m = 0;
  try { m = fs.statSync(QUERY_MOD).mtimeMs; } catch (e) { }
  if (m !== queryMtime) {
    try {
      delete require.cache[QUERY_MOD];
      queryMod = require(QUERY_MOD);
      queryMtime = m;
      LOG("zusage-query.cjs reloaded (mtime changed)");
    } catch (e) {
      LOG("zusage-query.cjs load failed, keeping old:", e.message);
      queryMtime = m;   // 不重复重试同一坏文件，等下次 mtime 变化
    }
  }
  return queryMod;
}

/* ---------- overlay 注入 + 热更新 ---------- */

let overlaySrc = "";
let overlayMtime = 0;
try {
  overlaySrc = fs.readFileSync(OVERLAY, "utf8");
  overlayMtime = fs.statSync(OVERLAY).mtimeMs;
} catch (e) { LOG("overlay.js missing:", e.message); }

function hotReloadIfChanged() {
  let m = 0, src = "";
  try {
    m = fs.statSync(OVERLAY).mtimeMs;
    src = fs.readFileSync(OVERLAY, "utf8");
  } catch (e) { return; }
  if (m === overlayMtime) return;
  try { new Function(src); } catch (e) { LOG("overlay.js syntax not ready, skip:", e.message); return; }
  overlayMtime = m;
  overlaySrc = src;
  LOG("overlay.js changed, hot-reloading");
  for (const wc of webContents.getAllWebContents()) {
    if (!isMainWindowState(wc) || wc.isDestroyed()) continue;
    wc.executeJavaScript(
      '(function(){var b=document.getElementById("zusage-bar");if(b)b.remove();var t=document.getElementById("zusage-tip");if(t)t.remove();window.__zusageOverlay=false;})()', true
    ).catch(() => { });
    injectOverlay(wc);
  }
}

function isMainWindowState(wc) {
  try { return wc.getType() === "window"; } catch (e) { return false; }
}

function pushOnce(wc, payload) {
  if (!isMainWindowState(wc) || wc.isDestroyed() || !payload || typeof payload !== "object") return;
  /* 按窗口注入 mine（本窗口焦点会话 id，可为空串 = 该窗口当前无会话）：
   * overlay 收到 mine 字段就优先显示它。对象合并后序列化，禁止对 JSON 字符串做括号手术。 */
  const obj = activeSid.has(wc.id) ? Object.assign({}, payload, { mine: activeSid.get(wc.id) || "" }) : payload;
  /* U+2028/2029 转义：JSON.stringify 会输出裸字符，放进 executeJavaScript 字符串字面量有语法风险 */
  const js = `window.__zusageUpdate && window.__zusageUpdate(${JSON.stringify(obj).replace(/[\u2028\u2029]/g, (c) => c === "\u2028" ? "\\u2028" : "\\u2029")})`;
  wc.executeJavaScript(js, true).catch(() => { });
}

/* ---------- 每窗口焦点会话（客户端自带 IPC 通道，只追加监听） ---------- */

const IPC_ACTIVE_SID = "zcode:sync-active-task-session";
const activeSid = new Map();   // webContents.id → 会话 id 或 ""
try {
  const { ipcMain } = require("electron");
  ipcMain.on(IPC_ACTIVE_SID, (e, sid) => {
    if (!e || !e.sender || e.sender.isDestroyed()) return;
    const s = typeof sid === "string" ? sid.trim() : "";
    const val = s && s.length <= 255 && /^[A-Za-z0-9_-]+$/.test(s) ? s : "";
    const prev = activeSid.get(e.sender.id);
    activeSid.set(e.sender.id, val);
    if (prev !== val) scheduleRetry(800);   // 会话切换/窗口就绪：尽快按新会话拉一次（限频器仍生效）
  });
} catch (e) { LOG("ipc hook failed:", e.message); }

/* ---------- db 活动戳：db.sqlite / -wal / -shm 的最新 mtime（WAL 写入主要落在 -wal） ---------- */

let DB_DIR = null;
function dbDir() {
  if (!DB_DIR) DB_DIR = path.join(app.getPath("home"), ".zcode", "cli", "db");
  return DB_DIR;
}
function dbStamp() {
  let m = 0;
  const dir = dbDir();
  for (const f of ["db.sqlite", "db.sqlite-wal", "db.sqlite-shm"]) {
    try { m = Math.max(m, fs.statSync(path.join(dir, f)).mtimeMs); } catch (e) { }
  }
  return m;
}

/* ---------- 拉取：主进程内查询（毫秒级，无子进程） ---------- */

let lastWants = "";   // 上次查询的会话 id 集合（变化即拉，防"会话切了但 db 没写入"滞留旧数据）
let lastStamp = 0;    // 上次拉取时的 db mtime（去重：无新写入不拉）

function handlePayload(payload) {
  if (!payload || typeof payload !== "object") return;
  for (const wc of webContents.getAllWebContents()) pushOnce(wc, payload);
  // 定位诊断：每 ~15 次拉取收集每个窗口各自的 __zusageDiag（写 HERE；/opt 只读时静默失败）
  if (++pushCount % 15 === 1) {
    let idx = 0;
    for (const wc of webContents.getAllWebContents()) {
      if (!isMainWindowState(wc) || wc.isDestroyed()) continue;
      const file = path.join(HERE, "diag-" + idx + ".json");
      idx++;
      wc.executeJavaScript("JSON.stringify(window.__zusageDiag||null)", true)
        .then((s) => {
          if (s && s !== "null") {
            try {
              const obj = JSON.parse(s);
              obj.pump = { version: 11, node: true, activeMap: Array.from(activeSid.entries()).slice(0, 12), wants: lastWants };
              fs.writeFileSync(file, JSON.stringify(obj));
            } catch (e2) {
              try { fs.writeFileSync(file, s); } catch (e) { }
            }
          }
        })
        .catch(() => { });
    }
  }
}
let pushCount = 0;

/* 触发式拉取：db 有新写入（mtime 变化）或会话集合变化才查；限频不满足时安排补拉，
 * 保证限频窗口结束后最后一笔写入的数据一定被取到。 */
function runQuery(wants) {
  try {
    const mod = getQueryMod();
    if (!mod) return;
    const payload = mod.snapshot(wants || "");
    lastWants = wants || "";
    handlePayload(payload);
  } catch (e) {
    LOG("query failed:", e.message);   // 失败不原地重试：下一笔 db 写入/心跳会再拉
  }
}

let retryTimer = 0;
function scheduleRetry(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(maybeQuery, ms);
}
function maybeQuery() {
  const st = dbStamp();
  const cfg = readCfgCached();
  const wait = Math.max(300, cfg.activity_min_ms | 0 || 1500);
  /* 先取各窗口的"当前会话 id"：主进程 IPC 映射优先，overlay 从 localStorage 键读出的
   * __zusageWantSids（分屏多 pane）兜底；无窗口直接短路。executeJavaScript 挂 1s 超时。 */
  const wcs = webContents.getAllWebContents().filter((wc) => isMainWindowState(wc) && !wc.isDestroyed());
  if (!wcs.length) return;
  const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(""), ms))]);
  const readWantsJs = "(function(){var a=window.__zusageWantSids;if(!a||!a.length){a=window.__zusageWantSid?[window.__zusageWantSid]:[]}return JSON.stringify(a)})()";
  Promise.all(wcs.map((wc) => withTimeout(wc.executeJavaScript(readWantsJs, true).catch(() => "[]"), 1000)))
    .then((vals) => {
      const wants = [];
      const push = (sid) => { if (sid && /^[A-Za-z0-9_-]{1,80}$/.test(sid) && !wants.includes(sid)) wants.push(sid); };
      wcs.forEach((wc, i) => {
        if (activeSid.has(wc.id)) push(activeSid.get(wc.id) || "");
        let arr = [];
        try { arr = JSON.parse(vals[i] || "[]"); } catch (e) { }
        if (Array.isArray(arr)) arr.forEach(push);
      });
      const key = wants.join(",");
      if (key === lastWants && st && st === lastStamp) return;   // 会话与数据都没变：零查询
      const now = Date.now();
      if (now - lastSpawn < wait) { scheduleRetry(wait - (now - lastSpawn) + 50); return; }
      lastStamp = st || lastStamp;
      lastSpawn = now;
      runQuery(key);
    })
    .catch(() => { });
}
let lastSpawn = 0;   // 上次发起查询时刻（activity_min_ms 限频用）

/* 监听 db 目录：WAL/主库一有写入立刻（去抖 300ms）触发拉取；完全空闲时零查询 */
let debounceTimer = 0;
let dbWatcher = null;
function watchDb() {
  if (dbWatcher) return;
  try {
    dbWatcher = fs.watch(dbDir(), (ev, f) => {
      if (f && !/db\.sqlite/.test(f)) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(maybeQuery, 300);
    });
    dbWatcher.on("error", () => {
      LOG("db watcher error, re-arm in 5s");
      try { dbWatcher.close(); } catch (e) { }
      dbWatcher = null;
      setTimeout(watchDb, 5000);
    });
    LOG("watching", dbDir());
  } catch (e) {
    LOG("fs.watch failed, retry in 5s:", e.message);
    setTimeout(watchDb, 5000);
  }
}

/* overlay / 查询核心热更新检查（stat mtime，开销可忽略）；config.hot_reload=false 可关闭
 * （发布/稳定形态：改文件需重启 ZCode 才生效），开关改动随下次心跳生效。 */
setInterval(() => {
  const cfg = readCfgCached();
  if (cfg.hot_reload === false) return;
  hotReloadIfChanged();
  try {
    const m = fs.statSync(QUERY_MOD).mtimeMs;
    if (m !== queryMtime && queryMod) getQueryMod();   // 查询核心更新热替换
  } catch (e) { }
}, 2000);

setInterval(maybeQuery, Math.max(10000, readCfg().heartbeat_ms | 0 || 30000));   // 兜底心跳
watchDb();
maybeQuery();   // 启动先拉一次

function injectOverlay(wc) {
  if (!overlaySrc || !isMainWindowState(wc)) return;
  wc.executeJavaScript(overlaySrc, true).catch(() => { });
}

const hook = (wc) => {
  if (!isMainWindowState(wc)) return;
  wc.on("did-finish-load", () => injectOverlay(wc));
  if (wc.isLoading()) return;
  injectOverlay(wc);
};
app.on("web-contents-created", (e, wc) => hook(wc));
for (const wc of webContents.getAllWebContents()) hook(wc);

LOG("injected v2-node (in-process node:sqlite query, per-window active session via IPC, fs.watch db dir, activity_min_ms/heartbeat_ms, overlay + query hot reload)");
