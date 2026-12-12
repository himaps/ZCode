#!/usr/bin/env node
/* ZCode app.asar 构建期注入工具（token 用量状态条，Node 移植版）。
 *
 * 用法（CI 构建期执行，目标机零安装动作）:
 *   node inject-asar.mjs install <app.asar> <运行时目录> [--syntax-check]
 *       幂等注入：剥离任何旧 zusage 注入行 → 入口尾部追加指向 <运行时目录>/inject-main.cjs
 *       的 dynamic import 行 → 重打包（流式拷贝未改动文件，unpacked 条目原样保留）
 *       → 结构自检 → 入口 ESM 语法自检（node --check）。
 *   node inject-asar.mjs check <app.asar>
 *       打印注入状态与入口语法检查结果。
 *   node inject-asar.mjs remove <app.asar>
 *       剥离注入行（不依赖备份，不影响其它工具的注入行）。
 *
 * asar 结构：pickle 头（<4I>：4, headerSize+4, align(header), len(header)）+ 文件数据区。
 * 逐文件 integrity（SHA256，4MB 块）随头保存——只改入口文件的行，其余文件的
 * integrity 原样保留（不重算），未改动文件流式拷贝，300MB 级重打包 ~10-20s。
 *
 * 前置条件（缺一注入无效，由 CI 门禁在调用本工具前实测）：
 *   - asar 主入口为 out/main/index.js（ESM，package.json type:module）；
 *   - fuses EmbeddedAsarIntegrityValidation = false（开启则被改写的 asar 拒绝加载）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ENTRY = "out/main/index.js";
const ALIGN = 4;
const BLOCK = 4194304;   // 4MB，与 Electron 的 asar 完整性块一致
// 固定 URL 注入行（deb 路径）：指向 <runtimeDir>/inject-main.cjs 的 file:// 绝对路径 URL。
const INJECT_LINE_FIXED = (url) =>
  `\n;import("${url}").then(() => null, (e) => console.error("[zusage] load failed", e));`;
// resources 相对注入行（Windows 路径）：安装目录是用户可选变量路径，不能写死；
// 运行期经 process.resourcesPath + pathToFileURL 解析 <resourcesPath>/<subdir>/inject-main.cjs
// （pathToFileURL 正确编码 Windows 空格/反斜杠）。ESM 安全的 async IIFE，单行（须匹配下方正则）。
const INJECT_LINE_RESREL = (subdir) =>
  `\n;(async()=>{try{const p=await import("node:path"),u=await import("node:url");await import(u.pathToFileURL(p.join(process.resourcesPath,"${subdir}","inject-main.cjs")).href)}catch(e){console.error("[zusage] load failed",e)}})();`;
// 统一识别/剥离 zusage 注入行（匹配任何「以 \n; 开头且含 inject-main.cjs」的整行）：
// 同时兼容旧固定 URL 行（deb 路径已注入的 asar）与新 resources 相对行，check/remove/幂等对两者都成立。
const ZUSAGE_LINE_RE = /\n;[^\n]*inject-main\.cjs[^\n]*/g;

/* ---------- asar 读写（与 patch_install.py 同款语义） ---------- */

function readHeader(f) {
  const buf = Buffer.alloc(16);
  fs.readSync(f, buf);
  // uint32 解析（pickle 四字段均 < 4GB）：不用 BigInt 版 readBigUInt32LE——
  // Node 22.16/24.x 均已移除 Buffer 的 BigInt 方法，CI 与本机保持同构
  const a = buf.readUInt32LE(0), b = buf.readUInt32LE(4), c = buf.readUInt32LE(8), d = buf.readUInt32LE(12);
  if (a !== 4) throw new Error(`unexpected pickle prefix ${a}`);
  const hbuf = Buffer.alloc(Number(d));
  fs.readSync(f, hbuf);
  const header = JSON.parse(hbuf.toString("utf8"));
  return { header, dataBase: 8 + Number(b) };
}

function* iterFiles(node, p = "") {
  for (const [name, ch] of Object.entries(node.files || {})) {
    const p2 = `${p}/${name}`;
    if (ch.files) yield* iterFiles(ch, p2);
    else yield [p2, ch];
  }
}

function computeIntegrity(data) {
  const blocks = [];
  for (let i = 0; i < data.length; i += BLOCK) blocks.push(crypto.createHash("sha256").update(data.subarray(i, i + BLOCK)).digest("hex"));
  return { algorithm: "SHA256", hash: crypto.createHash("sha256").update(data).digest("hex"), blockSize: BLOCK, blocks };
}

function entryBytesOf(asarPath) {
  const f = fs.openSync(asarPath, "r");
  try {
    const { header, dataBase } = readHeader(f);
    for (const [p, node] of iterFiles(header)) {
      if (p === `/${ENTRY}`) {
        const out = Buffer.alloc(Number(node.size));
        fs.readSync(f, out, 0, out.length, dataBase + Number(node.offset));
        return out;
      }
    }
    throw new Error(`asar entry ${ENTRY} not found`);
  } finally {
    fs.closeSync(f);
  }
}

function repack(asarPath, modify, dstPath) {
  const f = fs.openSync(asarPath, "r");
  const out = fs.openSync(dstPath, "w");
  try {
    const { header, dataBase } = readHeader(f);
    const nodes = [...iterFiles(header)];   // leaf 是 header 树内的活引用：改 size/offset/integrity 才会落到序列化出的 header 上
    const missing = Object.keys(modify).filter((k) => !nodes.some(([p]) => p === k));
    if (missing.length) throw new Error(`paths not in asar: ${missing.join(", ")}`);
    const dataParts = [];
    let offset = 0;
    for (const [p, node] of nodes) {
      if (node.unpacked) { node.offset = "0"; continue; }   // unpacked 条目原样保留（数据在 .unpacked 目录）
      let data;
      if (p in modify) {
        data = modify[p];
        node.size = data.length;
        node.integrity = computeIntegrity(data);
      } else {
        data = Buffer.alloc(Number(node.size));
        fs.readSync(f, data, 0, data.length, dataBase + Number(node.offset));
      }
      node.offset = String(offset);
      dataParts.push(data);
      offset += data.length;
    }
    const payload = Buffer.concat(dataParts);
    const headerBytes = Buffer.from(JSON.stringify(header, null, 0), "utf8");
    const d = headerBytes.length;
    const c = Math.ceil((d + 4 + ALIGN - 1) / ALIGN) * ALIGN;
    const b = c + 4;
    const head = Buffer.alloc(16);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(b, 4);
    head.writeUInt32LE(c, 8);
    head.writeUInt32LE(d, 12);
    fs.writeSync(out, head);
    fs.writeSync(out, headerBytes);
    fs.writeSync(out, Buffer.alloc(c - d - 4));   // pickle 对齐：数据区从 8+b = 12+c 处开始
    fs.writeSync(out, payload);
  } finally {
    fs.closeSync(f);
    fs.closeSync(out);
  }
}

function selfCheck(asarPath, expect) {
  // 结构自检：header 可解析 + 入口存在 + 注入行符合预期
  const f = fs.openSync(asarPath, "r");
  let ok = false;
  try {
    const { header } = readHeader(f);
    let found = false;
    for (const [p] of iterFiles(header)) if (p === `/${ENTRY}`) found = true;
    const reTest = new RegExp(ZUSAGE_LINE_RE.source);   // 非全局副本：test 不受 lastIndex 影响
    ok = found && reTest.test(entryBytesOf(asarPath).toString("utf8")) === Boolean(expect);
  } catch (e) {
    ok = false;
    console.error(`[inject-asar] self-check: ${e.message}`);
  } finally {
    fs.closeSync(f);
  }
  console.log(`[inject-asar] check: entry ${ENTRY} ok, injection line ${ok ? "as expected" : "UNEXPECTED"} (expect ${expect ? "present" : "absent"})`);
  return ok;
}

function syntaxCheck(asarPath) {
  const src = entryBytesOf(asarPath);
  const tmp = path.join(fs.realpathSync(process.cwd()), `.zusage-entry-check-${Date.now()}.mjs`);
  try {
    fs.writeFileSync(tmp, src);
    const r = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
    if (r.status !== 0) {
      console.error(`[inject-asar] entry syntax check failed:\n${(r.stderr || "").slice(0, 400)}`);
      return false;
    }
    console.log("[inject-asar] entry syntax check ok");
    return true;
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { }
  }
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "check";
  const asar = args[1];
  if (!asar || !fs.existsSync(asar)) {
    console.error("usage: node inject-asar.mjs <install|install-resources|check|remove> <app.asar> [runtimeDir|subdir] [--syntax-check]");
    process.exit(2);
  }
  const runtimeDir = args[2] && !args[2].startsWith("--") ? path.resolve(args[2]) : null;   // install：运行时绝对目录
  const subdir = args[2] && !args[2].startsWith("--") ? args[2] : null;                     // install-resources：resources 下子目录名（不 resolve）
  const wantSyntax = args.includes("--syntax-check");
  const tmp = `${asar}.zusage.tmp`;

  if (cmd === "check") {
    const reTest = new RegExp(ZUSAGE_LINE_RE.source);
    const injected = reTest.test(entryBytesOf(asar).toString("utf8"));
    console.log(`asar: ${asar} (${fs.statSync(asar).size} bytes)`);
    console.log(`injection: ${injected ? "injected" : "not injected"}`);
    if (injected && wantSyntax) process.exit(syntaxCheck(asar) ? 0 : 1);
    return;
  }

  if (cmd === "install" && !runtimeDir) {
    console.error("install needs the runtime dir (where inject-main.cjs lives)");
    process.exit(2);
  }
  if (cmd === "install-resources" && !subdir) {
    console.error("install-resources needs the resources subdir (e.g. 'zusage')");
    process.exit(2);
  }

  const entry = entryBytesOf(asar).toString("utf8");
  const stripped = entry.replace(ZUSAGE_LINE_RE, "");
  let newEntry;
  if (cmd === "install" || cmd === "install-resources") {
    const line = cmd === "install"
      ? INJECT_LINE_FIXED(pathToFileURL(path.join(runtimeDir, "inject-main.cjs")).href)
      : INJECT_LINE_RESREL(subdir);
    if (stripped + line === entry) {
      console.log(`[inject-asar] already injected (${cmd === "install" ? "fixed" : "resources-relative"}) (no-op)`);
      return;
    }
    newEntry = stripped + line;
    if (stripped !== entry) console.log("[inject-asar] replaced a stale zusage injection line");
  } else if (cmd === "remove") {
    if (stripped === entry) { console.log("[inject-asar] not injected (no-op)"); return; }
    newEntry = stripped;
  } else {
    console.error(`unknown command: ${cmd}`);
    process.exit(2);
  }

  console.log(`[inject-asar] repacking ${path.basename(asar)} (${(fs.statSync(asar).size / 1e6).toFixed(0)}MB)...`);
  repack(asar, { [`/${ENTRY}`]: Buffer.from(newEntry, "utf8") }, tmp);
  const expect = cmd === "install" || cmd === "install-resources";
  if (!selfCheck(tmp, expect)) {
    console.error(`[inject-asar] self-check failed; ${tmp} kept for inspection`);
    process.exit(1);
  }
  if (wantSyntax && !syntaxCheck(tmp)) {
    console.error("[inject-asar] entry syntax check failed; not replaced");
    process.exit(1);
  }
  fs.renameSync(tmp, asar);   // 原子替换（同文件系统）
  console.log(`[inject-asar] done: asar ${cmd === "install" ? "injected" : "de-injected"}`);
}

main();
