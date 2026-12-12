window.__ModuleLoader__.load({
	id: "dsh-plc-decode",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// view/entry.jsx
var entry_exports = {};
__export(entry_exports, {
  PACKAGE_NAME: () => PACKAGE_NAME,
  PlcDiffView: () => PlcDiffView,
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(entry_exports);
var import_react = require("react");
var import_jsx_runtime = require("react/jsx-runtime");
var PACKAGE_NAME = "dsh-plc-decode";
var TAB_ID = `${PACKAGE_NAME}/plc-program-view`;
var KIND = "dsh-plc-program-view";
var TAB_TITLE = "PLC 程序速览";
var PREVIEW_ID = `${PACKAGE_NAME}/plc-doc-preview`;
var SPEED_DOC_ID = `${PACKAGE_NAME}/speedview-doc`;
var API = "/dsh-plc-decode/api";
var POLL_MS = 5e3;
var inject = ["slots", "sidebarRightTabs", "sidebarRight", "layout"];
function apiPath(path, params) {
  const relative = String(path).replace(/^\/+/, "");
  const base = typeof document === "undefined" ? "http://localhost/" : document.baseURI;
  const url = new URL(`${API}/${relative}`, base);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === null || value === void 0 || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url.pathname + url.search;
}
async function getJson(path, params, signal) {
  const res = await fetch(apiPath(path, params), { headers: { accept: "application/json" }, signal });
  const data = await res.json().catch(() => null);
  if (!res.ok || data === null || data.ok === false) {
    if (res.status === 404 && data === null) {
      throw new Error("宿主半边还没挂上路由（HTTP 404）：重启 dsh 后再进这一页");
    }
    throw new Error(data && data.error || `HTTP ${res.status}`);
  }
  return data;
}
function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
var ANNO_CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]+/g;
var ANNO_WORD = /[A-Za-z0-9_\-./:%+*]/;
var ANNO_COLOR = "#e2592b";
function annotatedLine(line) {
  const spans = [];
  ANNO_CJK.lastIndex = 0;
  let matched = ANNO_CJK.exec(line);
  while (matched !== null) {
    let start = matched.index;
    let end = matched.index + matched[0].length;
    while (start > 0 && ANNO_WORD.test(line[start - 1])) start -= 1;
    while (end < line.length && ANNO_WORD.test(line[end])) end += 1;
    spans.push([start, end]);
    matched = ANNO_CJK.exec(line);
  }
  if (spans.length === 0) return escapeHtml(line);
  const merged = [];
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1];
    if (last !== void 0 && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let html = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start < cursor) continue;
    html += escapeHtml(line.slice(cursor, start));
    html += `<span style="color:${ANNO_COLOR}">${escapeHtml(line.slice(start, end))}</span>`;
    cursor = end;
  }
  html += escapeHtml(line.slice(cursor));
  return html;
}
function annotationsToHtml(text) {
  const lines = String(text).split("\n");
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(escapeHtml(line));
      continue;
    }
    out.push(inFence ? annotatedLine(line) : escapeHtml(line));
  }
  return out.join("\n");
}
function speedLines(text, tint = true) {
  const lines = String(text).split("\n");
  const out = [];
  let inFence = false;
  let section = "";
  for (const line of lines) {
    const isFence = /^\s*```/.test(line);
    const html = isFence || !inFence || !tint ? escapeHtml(line) : annotatedLine(line);
    const marked = /^\s*#{0,6}\s*段\s*(\d+)/.exec(line);
    if (marked !== null) section = `段 ${marked[1]}`;
    out.push({ text: line, html, section });
    if (isFence) inFence = !inFence;
  }
  return out;
}
var CSS = `
.pdv-root { position:relative; display:flex; flex-direction:column; height:100%; min-height:0; padding:8px 10px 10px;
  box-sizing:border-box; font-size:12px; line-height:1.55; color:var(--dsw-alias-label-primary); }
.pdv-speedtext { position:absolute; inset:0; z-index:5; display:flex; flex-direction:column; background:var(--dsw-alias-bg-layer-1); }
.pdv-speedtextbar { flex:0 0 auto; display:flex; align-items:center; gap:8px; padding:6px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); font-size:12px; }
.pdv-speedtextbar strong { flex:1 1 auto; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pdv-speedtext pre { flex:1 1 auto; margin:0; padding:10px 12px; overflow:auto; white-space:pre; tab-size:4;
  font-family:Consolas,"Cascadia Mono","Microsoft YaHei Mono",monospace; font-size:11px; line-height:1.25;
  background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); user-select:text; }
.pdv-speedsearch { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:4px 10px 6px; }
.pdv-sinput { flex:1 1 auto; min-width:0; height:24px; padding:0 6px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:6px; background:var(--dsw-alias-bg-base); color:inherit; font:inherit; font-size:11.5px; }
.pdv-sinput:focus { outline:none; border-color:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-scount { flex:0 0 auto; font-size:11px; font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-xref { flex:0 0 auto; max-height:32%; overflow:auto; margin:0 10px 4px;
  border:1px solid var(--dsw-alias-border-l1); border-radius:6px; }
.pdv-xrefhead { position:sticky; top:0; padding:3px 8px; font-size:11px;
  background:var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
  border-bottom:1px solid var(--dsw-alias-border-l1); }
.pdv-xrefitem { display:flex; gap:8px; width:100%; padding:2px 8px; border:0; background:none; color:inherit;
  font:inherit; font-size:11px; text-align:left; cursor:pointer; }
.pdv-xrefitem:hover { background:var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); }
.pdv-xrefitem[aria-current="true"] { background:var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); }
.pdv-xrefsec { flex:0 0 48px; color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-xrefline { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-family:Consolas,"Cascadia Mono","Microsoft YaHei Mono",monospace; }
.pdv-sline { white-space:pre; padding:0 2px; border-radius:3px; }
.pdv-sline-hit { background:color-mix(in srgb, var(--dsw-alias-state-business-primary, #9a6700) 18%, transparent); }
.pdv-sline-active { background:color-mix(in srgb, var(--dsw-alias-brand-primary, #247bbf) 26%, transparent); }
.pdv-top { display:flex; align-items:center; gap:6px; flex:0 0 auto; padding-bottom:8px; }
.pdv-grip { flex:0 0 14px; text-align:center; cursor:move; user-select:none; font-size:11px;
  color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-primary)); }
.pdv-select { flex:1 1 auto; min-width:0; height:26px; padding:0 6px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:inherit; font:inherit; font-size:12px; }
.pdv-select:focus { outline:none; border-color:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-btn { flex:0 0 auto; height:26px; padding:0 9px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px;
  background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; cursor:pointer; }
.pdv-btn:hover { border-color:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-error { flex:0 0 auto; margin:4px 0; padding:6px 8px; border-radius:6px; font-size:11px;
  border:1px solid var(--dsw-alias-state-error-primary, #d1242f);
  background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-state-error-primary, #d1242f); }
.pdv-empty { padding:14px 4px; font-size:12px; line-height:1.7;
  color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-panel { display:flex; flex-direction:column; min-height:0; overflow:hidden; }
.pdv-treepanel { flex:0 0 38%; min-height:96px; }
.pdv-panelhead { flex:0 0 auto; display:flex; align-items:center; gap:8px; height:28px; padding:0 2px 8px;
  border-bottom:1px solid var(--dsw-alias-border-l1); margin-bottom:4px; }
.pdv-filter { flex:1 1 auto; min-width:0; height:24px; padding:0 6px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:6px; background:var(--dsw-alias-bg-base); color:inherit; font:inherit; font-size:11.5px; }
.pdv-filter:focus { outline:none; border-color:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-tree { flex:1 1 auto; min-height:0; overflow:auto; padding-right:2px; }
.pdv-kinds { flex:0 0 auto; display:flex; flex-wrap:wrap; gap:4px; padding:2px 0 4px; }
.pdv-kind { height:22px; padding:0 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-layer-1); color:inherit; font:inherit; font-size:11px; cursor:pointer; }
.pdv-kind[aria-pressed="true"] { border-color:var(--dsw-alias-brand-primary, #247bbf);
  color:var(--dsw-alias-brand-primary, #247bbf); font-weight:600; }
.pdv-unit { display:flex; align-items:center; gap:7px; padding:3px 6px; border-radius:5px; cursor:pointer;
  border:0; background:none; color:inherit; font:inherit; font-size:11.5px; font-weight:400; text-align:left; width:100%; }
.pdv-unit:hover { background:var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); }
.pdv-unit:focus-visible { outline:2px solid var(--dsw-alias-brand-primary, #247bbf); outline-offset:-2px; }
.pdv-unit[aria-current="true"] { background:var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); }
/* 层级只用字号与字重分：相邻层差 1–1.5px，越往里越小越轻；同一层永远同一个样 */
.pdv-unit[data-depth="0"] { font-size:14px; font-weight:700; }
.pdv-unit[data-depth="1"] { font-size:12.5px; font-weight:600; }
.pdv-unit[data-depth="2"] { font-size:11.5px; font-weight:400; }
.pdv-unit[data-depth="3"], .pdv-unit[data-depth="4"] { font-size:11px; font-weight:400;
  color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-unitnet { padding-left:21px; font-size:11.5px; color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-unitname { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pdv-uniter { display:flex; align-items:center; gap:2px; }
.pdv-uniter .pdv-unit { flex:1 1 auto; width:auto; min-width:0; }
.pdv-twist { flex:0 0 16px; height:22px; padding:0; border:0; background:none; cursor:pointer;
  display:flex; align-items:center; justify-content:center;
  color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-twist::before { content:''; width:0; height:0; border-style:solid; border-width:5px 0 5px 7px;
  border-color:transparent transparent transparent currentColor; transition:transform .12s ease; }
.pdv-twist[aria-expanded="true"]::before { transform:rotate(90deg); }
.pdv-twist:hover { color:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-twist-empty { cursor:default; visibility:hidden; }
.pdv-grouper { display:flex; align-items:center; gap:2px; }
.pdv-grouper .pdv-unit { flex:1 1 auto; width:auto; min-width:0; }
/* 分组（有子节点）行给一层浅底，与可点的块行分开；最外层再加一条底线当分区标题 */
.pdv-unitgroup { color:inherit; cursor:default; background:var(--dsw-alias-bg-layer-1); }
.pdv-unitgroup:hover { background:var(--dsw-alias-bg-layer-1); }
.pdv-unit[data-depth="0"] { border-bottom:1px solid var(--dsw-alias-border-l1); border-radius:0; }
.pdv-kids { margin-left:10px; padding-left:12px;
  border-left:1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)); }
.pdv-split { flex:0 0 7px; cursor:row-resize; position:relative; user-select:none; touch-action:none; }
.pdv-split::after { content:''; position:absolute; left:0; right:0; top:3px; height:1px;
  background:var(--dsw-alias-border-l1); }
.pdv-split:hover::after { background:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-body { flex:1 1 auto; }
.pdv-bodyhead { flex:0 0 auto; display:flex; align-items:center; gap:6px; height:26px; padding:0 2px; }
.pdv-bodytitle { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; font-size:12.5px; }
.pdv-tag { flex:0 0 auto; padding:0 5px; border-radius:4px; background:var(--dsw-alias-bg-layer-1);
  border:1px solid var(--dsw-alias-border-l1); font-size:10px; white-space:nowrap; }
.pdv-codebox { flex:1 1 auto; min-height:0; overflow:auto; background:var(--dsw-alias-bg-base);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Cascadia Mono", monospace; font-size:11.5px; line-height:1.5; }
.pdv-row { display:flex; align-items:flex-start; width:max-content; min-width:100%; }
.pdv-gutter { flex:0 0 34px; display:flex; position:sticky; left:0; z-index:1;
  background:var(--dsw-alias-bg-base);
  color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-primary)); user-select:none; }
.pdv-ln { flex:0 0 30px; text-align:right; padding-right:4px; opacity:.75; font-size:10.5px; }
.pdv-code { flex:1 1 auto; min-width:0; padding-right:8px; white-space:pre; word-break:normal; }
/* 语法着色：ST / 指令表两类，只按语言成分分色，配色取自宿主主题 */
.pdv-tok-kw { color:var(--dsw-alias-label-primary); font-weight:700; }
.pdv-tok-op { color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pdv-tok-comment { color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-primary)); font-style:italic; }
.pdv-tok-literal { color:var(--dsw-alias-state-business-primary, #9a6700); }
.pdv-tok-direct { color:var(--dsw-alias-brand-primary, #247bbf); }
.pdv-tok-pragma { color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-primary)); font-weight:600; }
.pdv-sheet { position:absolute; inset:0; z-index:10; display:flex; flex-direction:column;
  border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-base);
  box-shadow:0 10px 36px color-mix(in srgb, #000 18%, transparent); }
.pdv-sheethead { flex:0 0 auto; display:flex; align-items:center; gap:6px; height:32px; padding:0 8px;
  background:var(--dsw-alias-bg-layer-1); border-bottom:1px solid var(--dsw-alias-border-l1);
  border-radius:10px 10px 0 0; }
.pdv-sheetbody { flex:1 1 auto; min-height:0; overflow:auto; padding:4px 6px; }
.pdv-candpath { margin-left:auto; min-width:0; max-width:55%; overflow:hidden; text-overflow:ellipsis;
  white-space:nowrap; direction:rtl; text-align:left; font-size:10px;
  color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-primary)); }
.pdv-floating { position:fixed; left:50%; top:50%; transform:translate(-50%, -50%); z-index:1000;
  width:88vw; height:88vh; padding:14px 16px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:12px; background:var(--dsw-alias-bg-base);
  box-shadow:0 18px 60px color-mix(in srgb, #000 30%, transparent); }
.pdv-resize { position:absolute; right:3px; bottom:3px; width:18px; height:18px;
  cursor:nwse-resize; touch-action:none; border-bottom-right-radius:10px; background:
  linear-gradient(135deg, transparent 44%, var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)) 44%,
  var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)) 56%, transparent 56%, transparent 70%,
  var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)) 70%,
  var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)) 82%, transparent 82%); }
`;
var PREF_PREFIX = "dsh-plc-view.";
function readPref(key, fallback) {
  try {
    const raw = window.localStorage.getItem(PREF_PREFIX + key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (_blocked) {
    return fallback;
  }
}
function writePref(key, value) {
  try {
    window.localStorage.setItem(PREF_PREFIX + key, JSON.stringify(value));
  } catch (_blocked) {
  }
}
var ST_KEYWORDS = /* @__PURE__ */ new Set([
  "IF",
  "THEN",
  "ELSIF",
  "ELSE",
  "END_IF",
  "CASE",
  "OF",
  "END_CASE",
  "FOR",
  "TO",
  "BY",
  "DO",
  "END_FOR",
  "WHILE",
  "END_WHILE",
  "REPEAT",
  "UNTIL",
  "END_REPEAT",
  "EXIT",
  "RETURN",
  "CONTINUE",
  "AND",
  "OR",
  "XOR",
  "NOT",
  "MOD",
  "VAR",
  "VAR_INPUT",
  "VAR_OUTPUT",
  "VAR_IN_OUT",
  "VAR_GLOBAL",
  "VAR_TEMP",
  "VAR_STAT",
  "END_VAR",
  "PROGRAM",
  "END_PROGRAM",
  "FUNCTION",
  "END_FUNCTION",
  "FUNCTION_BLOCK",
  "END_FUNCTION_BLOCK",
  "TYPE",
  "END_TYPE",
  "STRUCT",
  "END_STRUCT",
  "ARRAY",
  "AT",
  "CONSTANT",
  "RETAIN",
  "PERSISTENT",
  "INTERFACE",
  "METHOD",
  "END_METHOD",
  "PROPERTY",
  "END_PROPERTY",
  "THIS",
  "SUPER",
  "EXTENDS",
  "IMPLEMENTS",
  "BOOL",
  "BYTE",
  "WORD",
  "DWORD",
  "LWORD",
  "SINT",
  "INT",
  "DINT",
  "LINT",
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
  "REAL",
  "LREAL",
  "TIME",
  "LTIME",
  "DATE",
  "DATE_AND_TIME",
  "DT",
  "TOD",
  "STRING",
  "WSTRING",
  "R_EDGE",
  "F_EDGE"
]);
function stTokens(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);
    const slash = /^\/\/.*$/.exec(rest);
    if (slash !== null) {
      out.push(["comment", slash[0]]);
      break;
    }
    const block = /^\(\*[\s\S]*?\*\)/.exec(rest);
    if (block !== null) {
      out.push(["comment", block[0]]);
      i += block[0].length;
      continue;
    }
    const space = /^\s+/.exec(rest);
    if (space !== null) {
      out.push(["", space[0]]);
      i += space[0].length;
      continue;
    }
    const pragma = /^\{[\s\S]*?\}/.exec(rest);
    if (pragma !== null) {
      out.push(["pragma", pragma[0]]);
      i += pragma[0].length;
      continue;
    }
    const text = /^'(?:[^']|'')*'/.exec(rest);
    if (text !== null) {
      out.push(["literal", text[0]]);
      i += text[0].length;
      continue;
    }
    const time = /^(?:DATE_AND_TIME|LTIME|TIME|DATE|DT|TOD|T)#[0-9A-Za-z_.:+-]+/i.exec(rest);
    if (time !== null) {
      out.push(["literal", time[0]]);
      i += time[0].length;
      continue;
    }
    const number = /^(?:2#[01_]+|8#[0-7_]+|16#[0-9A-Fa-f_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest);
    if (number !== null) {
      out.push(["literal", number[0]]);
      i += number[0].length;
      continue;
    }
    const direct = /^%[IQM][XBWDL]?\d+(?:\.\d+)?/i.exec(rest);
    if (direct !== null) {
      out.push(["direct", direct[0]]);
      i += direct[0].length;
      continue;
    }
    const word = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(rest);
    if (word !== null) {
      const chunk = word[0];
      const upper = chunk.toUpperCase();
      if (upper === "TRUE" || upper === "FALSE") out.push(["literal", chunk]);
      else if (ST_KEYWORDS.has(upper)) out.push(["kw", chunk]);
      else out.push(["", chunk]);
      i += chunk.length;
      continue;
    }
    const operator = /^(?::=|=>|<=|>=|<>|[=<>+\-*/&|^;:,.()\[\]])/.exec(rest);
    if (operator !== null) {
      out.push(["op", operator[0]]);
      i += operator[0].length;
      continue;
    }
    out.push(["", rest[0]]);
    i += 1;
  }
  return out;
}
function ladTokens(line) {
  const out = [];
  let i = 0;
  let first = true;
  while (i < line.length) {
    const rest = line.slice(i);
    const slash = /^\/\/.*$/.exec(rest);
    if (slash !== null) {
      out.push(["comment", slash[0]]);
      break;
    }
    const block = /^\(\*[\s\S]*?\*\)/.exec(rest);
    if (block !== null) {
      out.push(["comment", block[0]]);
      i += block[0].length;
      continue;
    }
    const space = /^\s+/.exec(rest);
    if (space !== null) {
      out.push(["", space[0]]);
      i += space[0].length;
      continue;
    }
    if (first) {
      const mnemonic = /^[A-Za-z][A-Za-z0-9_]*/.exec(rest);
      if (mnemonic !== null) {
        first = false;
        out.push(["kw", mnemonic[0]]);
        i += mnemonic[0].length;
        continue;
      }
    }
    const percent = /^%[IQM][XBWDL]?\d+(?:\.\d+)?/i.exec(rest);
    if (percent !== null) {
      out.push(["direct", percent[0]]);
      i += percent[0].length;
      continue;
    }
    const address = /^(?:SM|AIW|AQW|AI|AQ|HC|AC|IW|QW|MW|VW|ID|QD|MD|VD|IB|QB|MB|VB|I|Q|M|V|S|T|C|L|D|X|Y)\d+(?:\.\d+)?/i.exec(rest);
    if (address !== null) {
      out.push(["direct", address[0]]);
      i += address[0].length;
      continue;
    }
    const number = /^[+-]?(?:\d+(?:\.\d+)?|16#[0-9A-Fa-f]+)/.exec(rest);
    if (number !== null) {
      out.push(["literal", number[0]]);
      i += number[0].length;
      continue;
    }
    const word = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(rest);
    if (word !== null) {
      out.push(["", word[0]]);
      i += word[0].length;
      continue;
    }
    const operator = /^[=<>+\-*/&|^;:,.()\[\]]/.exec(rest);
    if (operator !== null) {
      out.push(["op", operator[0]]);
      i += operator[0].length;
      continue;
    }
    out.push(["", rest[0]]);
    i += 1;
  }
  return out;
}
var TOKEN_CLASS = { kw: "pdv-tok-kw", op: "pdv-tok-op", comment: "pdv-tok-comment", literal: "pdv-tok-literal", direct: "pdv-tok-direct", pragma: "pdv-tok-pragma" };
function CodeLine({ text, source }) {
  const tokens = source === "pous" ? stTokens(text) : ladTokens(text);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_jsx_runtime.Fragment, { children: tokens.map(([kind, chunk], index) => kind === "" ? chunk : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: TOKEN_CLASS[kind], children: chunk }, index)) });
}
function CodeRow({ line, number, source }) {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-row", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-gutter", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-ln", children: number }) }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-code", children: line === "" ? " " : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(CodeLine, { text: line, source }) })
  ] });
}
function pathOfUnit(nodes, unit, prefix = "") {
  if (unit === null || unit === void 0) return null;
  for (let index = 0; index < nodes.length; index += 1) {
    const path = prefix === "" ? String(index) : `${prefix}/${index}`;
    const node = nodes[index];
    if (node.unit === unit) return path;
    const hit = pathOfUnit(node.children, unit, path);
    if (hit !== null) return hit;
  }
  return null;
}
function filterTree(nodes, needle) {
  const out = [];
  for (const node of nodes) {
    const self = node.name.toLowerCase().includes(needle) || node.unit !== null && node.unit.toLowerCase().includes(needle);
    const children = filterTree(node.children, needle);
    if (self || children.length > 0) out.push({ ...node, children: self ? node.children : children });
  }
  return out;
}
function filterByKind(nodes, kind) {
  if (kind === "") return nodes;
  const out = [];
  for (const node of nodes) {
    const self = node.kind === kind;
    const children = filterByKind(node.children, kind);
    if (self || children.length > 0) out.push({ ...node, children: self ? node.children : children });
  }
  return out;
}
function TreeRows({ nodes, prefix, view, depth }) {
  return nodes.map((node, index) => {
    const path = prefix === "" ? String(index) : `${prefix}/${index}`;
    const hasChildren = node.children.length > 0;
    const open = view.allOpen || view.openNodes.has(path);
    const isGroup = node.unit === null;
    const rowClass = isGroup ? "pdv-unit pdv-unitgroup" : "pdv-unit";
    return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-grouper", children: [
        hasChildren ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            className: "pdv-twist",
            "aria-expanded": open,
            "aria-label": open ? "收起" : "展开",
            onClick: () => view.toggle(path)
          }
        ) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-twist pdv-twist-empty", "aria-hidden": "true" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            className: rowClass,
            "data-depth": depth,
            "aria-current": !isGroup && node.unit === view.unitName && view.net === null,
            disabled: isGroup,
            title: isGroup ? "" : node.kind === "" ? "块正文" : `${node.kind} 正文`,
            onClick: () => {
              if (!isGroup) view.choose(node.unit, null);
            },
            children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-unitname", children: node.name })
          }
        )
      ] }),
      hasChildren && open ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-kids", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(TreeRows, { nodes: node.children, prefix: path, view, depth: depth + 1 }) }) : null
    ] }, path);
  });
}
var PROJECT_SUFFIX = /\.(project|dvp)$/i;
function projectRelOf(address) {
  const id = typeof address === "string" ? address : "";
  const matched = /^dsh-resource:\/\/file\/session\/[^/]+\/(.+)$/.exec(id);
  if (matched === null) return void 0;
  let rel = matched[1];
  try {
    rel = decodeURIComponent(rel);
  } catch (_badEncoded) {
  }
  return PROJECT_SUFFIX.test(rel) ? rel : void 0;
}
function projectRelOfTab(contentId) {
  const direct = projectRelOf(contentId);
  if (direct !== void 0) return direct;
  let raw = String(contentId ?? "");
  if (raw === "") return void 0;
  try {
    raw = decodeURIComponent(raw);
  } catch (_badEncoded) {
  }
  const matched = /([^\s]+?\.(?:dvp|project))$/i.exec(raw.replace(/\\/g, "/"));
  if (matched === null) return void 0;
  const rel = matched[1];
  return /^[A-Za-z]:\//.test(rel) ? void 0 : rel;
}
function projectRelFromNav(tab) {
  const params = tab !== void 0 && tab.navigation !== void 0 ? tab.navigation.params : void 0;
  const rel = params !== void 0 && typeof params.rel === "string" ? params.rel : void 0;
  return rel !== void 0 && PROJECT_SUFFIX.test(rel) ? rel : void 0;
}
function autoOpenFromNav(tab) {
  const params = tab !== void 0 && tab.navigation !== void 0 ? tab.navigation.params : void 0;
  return params !== void 0 && params.autoOpen === "1";
}
var rootContext;
function insertQuoteToSession(sessionId, body, summary) {
  if (!rootContext || typeof rootContext.get !== "function") return "没有会话服务";
  const sessions = rootContext.get("sessions");
  if (!sessions || typeof sessions.scope !== "function") return "没有会话服务";
  if (!sessionId) return "没有会话 id";
  try {
    const scope = sessions.scope(sessionId);
    if (!scope) return "找不到当前会话";
    const conversation = typeof scope.get === "function" ? scope.get("conversation") : void 0;
    const input = conversation && conversation.input && typeof conversation.input.for === "function" ? conversation.input.for(scope) : void 0;
    if (!input || typeof input.insertQuote !== "function") return "输入框暂不收引用";
    const quoted = summary !== null && typeof summary === "object" ? summary : { label: String(summary ?? "PLC 程序速览"), title: String(summary ?? ""), detail: "" };
    return input.insertQuote(body, { ...quoted, body }) ? "" : "输入框暂不收引用";
  } catch (error) {
    return String(error && error.message || error);
  }
}
var QUOTE_POP_STYLE = {
  position: "fixed",
  zIndex: 30,
  transform: "translate(-50%, -100%)",
  height: 26,
  padding: "0 10px",
  borderRadius: 6,
  cursor: "pointer",
  border: "1px solid var(--dsw-alias-brand-primary, #247bbf)",
  background: "var(--dsw-alias-brand-primary, #247bbf)",
  color: "#fff",
  font: "12px/1.5 system-ui, sans-serif",
  boxShadow: "0 2px 10px rgba(0, 0, 0, .18)"
};
var QUOTE_TIP_STYLE = {
  position: "fixed",
  zIndex: 30,
  transform: "translate(-50%, -100%)",
  padding: "3px 8px",
  borderRadius: 6,
  background: "var(--dsw-alias-bg-layer-3, #303030)",
  color: "var(--dsw-alias-label-primary, #fff)",
  font: "11px/1.5 system-ui, sans-serif",
  pointerEvents: "none",
  boxShadow: "0 2px 8px rgba(0, 0, 0, .2)"
};
function QuotePeek(props) {
  const { sessionId, summary } = props;
  const boxRef = (0, import_react.useRef)(null);
  const [pop, setPop] = (0, import_react.useState)(null);
  const [tip, setTip] = (0, import_react.useState)(null);
  const tipTimer = (0, import_react.useRef)(void 0);
  const say = (0, import_react.useCallback)((text, x, y) => {
    setTip({ text, x, y });
    if (tipTimer.current !== void 0) clearTimeout(tipTimer.current);
    tipTimer.current = setTimeout(() => setTip(null), 2400);
  }, []);
  (0, import_react.useEffect)(() => () => {
    if (tipTimer.current !== void 0) clearTimeout(tipTimer.current);
  }, []);
  (0, import_react.useEffect)(() => {
    const onUp = () => {
      const box = boxRef.current;
      const selection = typeof window === "undefined" ? null : window.getSelection();
      if (box === null || selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
        setPop(null);
        return;
      }
      const text = selection.toString().trim();
      if (text === "") {
        setPop(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!box.contains(range.commonAncestorContainer)) {
        setPop(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      setPop({
        text,
        x: Math.max(12, Math.min(window.innerWidth - 12, rect.left + rect.width / 2)),
        y: Math.max(34, rect.top - 8)
      });
    };
    document.addEventListener("mouseup", onUp);
    return () => document.removeEventListener("mouseup", onUp);
  }, []);
  const quote = (0, import_react.useCallback)(async () => {
    if (pop === null) return;
    const at = { x: pop.x, y: pop.y };
    const reason = insertQuoteToSession(sessionId, pop.text, summary);
    setPop(null);
    if (reason === "") {
      say("已引用", at.x, at.y);
      return;
    }
    try {
      await navigator.clipboard.writeText(pop.text);
      say(`${reason}，已复制到剪贴板`, at.x, at.y);
    } catch (_noClipboard) {
      say(reason, at.x, at.y);
    }
  }, [pop, say, sessionId, summary]);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { ref: boxRef, style: { display: "contents" }, children: [
    props.children,
    pop !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        style: { ...QUOTE_POP_STYLE, left: `${pop.x}px`, top: `${pop.y}px` },
        onMouseDown: (event) => event.preventDefault(),
        onClick: () => {
          void quote();
        },
        title: "把选中的这段放进输入框",
        children: "引用"
      }
    ) : null,
    tip !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { ...QUOTE_TIP_STYLE, left: `${tip.x}px`, top: `${tip.y}px` }, children: tip.text }) : null
  ] });
}
function PlcDiffView(props) {
  const info = typeof props.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const sessionId = typeof props.sessionId === "string" && props.sessionId !== "" ? props.sessionId : typeof props.mountedOf === "function" ? props.mountedOf() : void 0;
  const tabVisible = info === void 0 ? true : info.tab.visible;
  const signalRef = (0, import_react.useRef)(void 0);
  signalRef.current = info === void 0 ? void 0 : info.tab.signal;
  const [projects, setProjects] = (0, import_react.useState)([]);
  const [projectId, setProjectId] = (0, import_react.useState)(null);
  const [detail, setDetail] = (0, import_react.useState)(null);
  const [unitName, setUnitName] = (0, import_react.useState)(null);
  const [net, setNet] = (0, import_react.useState)(null);
  const [body, setBody] = (0, import_react.useState)(null);
  const [error, setError] = (0, import_react.useState)(null);
  const [filter, setFilter] = (0, import_react.useState)("");
  const [kindFilter, setKindFilter] = (0, import_react.useState)("");
  const [openUnits, setOpenUnits] = (0, import_react.useState)(() => /* @__PURE__ */ new Set());
  const [openNodes, setOpenNodes] = (0, import_react.useState)(() => /* @__PURE__ */ new Set());
  const [treeH, setTreeH] = (0, import_react.useState)(() => Number(readPref("tree", 0)) || 0);
  const [expanded, setExpanded] = (0, import_react.useState)(false);
  const [pickerOpen, setPickerOpen] = (0, import_react.useState)(false);
  const [candidates, setCandidates] = (0, import_react.useState)([]);
  const [candidateFilter, setCandidateFilter] = (0, import_react.useState)("");
  const [decoding, setDecoding] = (0, import_react.useState)(false);
  const [decodeError, setDecodeError] = (0, import_react.useState)(null);
  const [speedText, setSpeedText] = (0, import_react.useState)(null);
  const [speedName, setSpeedName] = (0, import_react.useState)("");
  const [speedQuery, setSpeedQuery] = (0, import_react.useState)("");
  const [speedActive, setSpeedActive] = (0, import_react.useState)(null);
  const [quoteSel, setQuoteSel] = (0, import_react.useState)("");
  const [quoteMsg, setQuoteMsg] = (0, import_react.useState)("");
  const speedSearchRef = (0, import_react.useRef)(null);
  const speedBodyRef = (0, import_react.useRef)(null);
  const [winSize, setWinSize] = (0, import_react.useState)(() => readPref("win", null));
  const [winPos, setWinPos] = (0, import_react.useState)(() => readPref("winPos", null));
  const rootRef = (0, import_react.useRef)(null);
  const treeRef = (0, import_react.useRef)(null);
  const codeRef = (0, import_react.useRef)(null);
  const startSplit = (event) => {
    event.preventDefault();
    const tree2 = treeRef.current;
    const box = rootRef.current;
    if (tree2 === null || box === null) return;
    const startY = event.clientY;
    const startH = tree2.getBoundingClientRect().height;
    const maxH = Math.max(120, box.clientHeight - 160);
    let latest = startH;
    const move = (ev) => {
      latest = Math.max(70, Math.min(maxH, startH + (ev.clientY - startY)));
      setTreeH(latest);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.style.userSelect = "";
      writePref("tree", Math.round(latest));
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };
  const startMove = (event) => {
    if (!expanded) return;
    const box = rootRef.current;
    if (box === null) return;
    event.preventDefault();
    const rect = box.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let latest = { x: rect.left, y: rect.top };
    const move = (ev) => {
      latest = {
        x: Math.max(0, Math.min(window.innerWidth - 120, rect.left + (ev.clientX - startX))),
        y: Math.max(0, Math.min(window.innerHeight - 60, rect.top + (ev.clientY - startY)))
      };
      setWinPos(latest);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.style.userSelect = "";
      writePref("winPos", latest);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };
  const startResize = (event) => {
    event.preventDefault();
    const box = rootRef.current;
    if (box === null) return;
    const rect = box.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const maxW = Math.max(420, window.innerWidth - 24);
    const maxH = Math.max(300, window.innerHeight - 24);
    let latest = { w: rect.width, h: rect.height };
    const move = (ev) => {
      latest = {
        w: Math.max(420, Math.min(maxW, rect.width + (ev.clientX - startX))),
        h: Math.max(300, Math.min(maxH, rect.height + (ev.clientY - startY)))
      };
      setWinSize(latest);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.style.userSelect = "";
      writePref("win", { w: Math.round(latest.w), h: Math.round(latest.h) });
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };
  const selRef = (0, import_react.useRef)({ projectId: null, unit: null, net: null });
  const sigRef = (0, import_react.useRef)("");
  const genRef = (0, import_react.useRef)(0);
  const loadUnit = (0, import_react.useCallback)(async (gen, id, unit, network) => {
    if (id === null || unit === null) {
      setBody(null);
      return;
    }
    const data = await getJson("/unit", { sessionId, id, unit, net: network === null ? "" : network }, signalRef.current);
    if (gen !== genRef.current) return;
    setBody(data);
  }, [sessionId]);
  const loadDetail = (0, import_react.useCallback)(async (gen, id) => {
    if (id === null) {
      setDetail(null);
      setUnitName(null);
      setNet(null);
      setBody(null);
      return null;
    }
    const data = await getJson("/project", { sessionId, id }, signalRef.current);
    if (gen !== genRef.current) return null;
    setDetail(data);
    const sel = selRef.current;
    const sameProject = sel.projectId === id;
    const kept = sameProject ? data.units.find((unit2) => unit2.name === sel.unit) : void 0;
    let unit = kept;
    let unitNet = null;
    if (unit === void 0) {
      unit = data.units.length === 0 ? void 0 : data.units[0];
    } else if (sel.net !== null && unit.nets.includes(sel.net)) {
      unitNet = sel.net;
    }
    selRef.current = { projectId: id, unit: unit === void 0 ? null : unit.name, net: unitNet };
    setUnitName(unit === void 0 ? null : unit.name);
    if (unit !== void 0) {
      setOpenUnits((prev) => {
        if (prev.has(unit.name)) return prev;
        const next = new Set(prev);
        next.add(unit.name);
        return next;
      });
    }
    setNet(unitNet);
    await loadUnit(gen, id, selRef.current.unit, unitNet);
    return data;
  }, [loadUnit, sessionId]);
  const refresh = (0, import_react.useCallback)(async (options = {}) => {
    const gen = ++genRef.current;
    try {
      const list = await getJson("/projects", { sessionId }, signalRef.current);
      if (gen !== genRef.current) return;
      setProjects(list.projects);
      setError(null);
      const sel = selRef.current;
      const exists = list.projects.some((project) => project.id === sel.projectId);
      const nextId = exists ? sel.projectId : null;
      if (nextId === null) {
        selRef.current = { projectId: null, unit: null, net: null };
        sigRef.current = "";
        setProjectId(null);
        setDetail(null);
        setUnitName(null);
        setNet(null);
        setBody(null);
        return;
      }
      const picked = list.projects.find((project) => project.id === nextId);
      const signature = `${nextId}|${picked.time}`;
      const changed = options.force === true || nextId !== sel.projectId || signature !== sigRef.current;
      sigRef.current = signature;
      setProjectId(nextId);
      if (changed) {
        selRef.current = { ...sel, projectId: nextId };
        await loadDetail(gen, nextId);
      }
    } catch (failure) {
      if (gen !== genRef.current) return;
      if (failure && failure.name === "AbortError") return;
      setError(String(failure && failure.message || failure));
    }
  }, [loadDetail, loadUnit, sessionId]);
  (0, import_react.useEffect)(() => {
    selRef.current = { projectId: null, unit: null, net: null };
    sigRef.current = "";
    void refresh({ force: true });
  }, [refresh]);
  (0, import_react.useEffect)(() => {
    if (!tabVisible) return void 0;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void refresh();
    };
    const timer = window.setInterval(tick, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh, tabVisible]);
  const chooseProject = (0, import_react.useCallback)((id) => {
    const gen = ++genRef.current;
    selRef.current = { projectId: id, unit: null, net: null };
    sigRef.current = "";
    setProjectId(id);
    setDetail(null);
    setUnitName(null);
    setNet(null);
    setBody(null);
    setFilter("");
    setError(null);
    loadDetail(gen, id).catch((failure) => setError(String(failure && failure.message || failure)));
  }, [loadDetail]);
  const openPicker = (0, import_react.useCallback)(async () => {
    setPickerOpen(true);
    setDecodeError(null);
    setCandidateFilter("");
    try {
      const data = await getJson("/candidates", { sessionId });
      setCandidates(Array.isArray(data.candidates) ? data.candidates : []);
    } catch (failure) {
      if (failure && failure.name === "AbortError") return;
      setDecodeError(String(failure && failure.message || failure));
    }
  }, [sessionId]);
  const pickProject = (0, import_react.useCallback)(async (rel, reuseOnly = false) => {
    if (decoding || sessionId === void 0) return;
    setDecoding(true);
    setDecodeError(null);
    try {
      const res = await fetch(apiPath("/decode", {
        sessionId,
        path: rel,
        reuse: reuseOnly ? "1" : void 0
      }), {
        method: "POST",
        headers: { accept: "application/json" }
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null || data.ok === false) {
        throw new Error(data && data.error || `HTTP ${res.status}`);
      }
      setPickerOpen(false);
      setDecoding(false);
      if (rel.toLowerCase().endsWith(".dvp") && typeof data.speedView === "string" && data.speedView !== "") {
        const textRes = await fetch(apiPath("/doc", { sessionId, path: data.speedView }));
        if (!textRes.ok) throw new Error(`速览读取失败：HTTP ${textRes.status}`);
        setSpeedText(await textRes.text());
        setSpeedName(data.id);
        setQuoteMsg("");
        return;
      }
      await refresh({ force: true });
      chooseProject(data.id);
    } catch (failure) {
      setDecoding(false);
      setDecodeError(String(failure && failure.message || failure));
    }
  }, [chooseProject, decoding, refresh, sessionId]);
  const quoteSelection = (0, import_react.useCallback)(async () => {
    const text = quoteSel.trim();
    if (text === "") {
      setQuoteMsg("先在速览里选一段文字");
      return;
    }
    const result = insertQuoteToSession(sessionId, text, `程序速览 · ${speedName}`);
    if (result === "") {
      setQuoteMsg("已引用");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setQuoteMsg(`${result}，已复制到剪贴板`);
    } catch (_noClipboard) {
      setQuoteMsg(result);
    }
  }, [quoteSel, sessionId, speedName]);
  const autoRel = info === void 0 ? void 0 : projectRelOf(info.tab === void 0 ? void 0 : info.tab.contentId) ?? projectRelFromNav(info.tab);
  const autoReuse = info === void 0 ? false : autoOpenFromNav(info.tab);
  const autoDone = (0, import_react.useRef)(void 0);
  (0, import_react.useEffect)(() => {
    if (sessionId === void 0 || autoRel === void 0 || autoDone.current === autoRel) return;
    autoDone.current = autoRel;
    void pickProject(autoRel, autoReuse);
  }, [autoRel, autoReuse, pickProject, sessionId]);
  const chooseUnit = (0, import_react.useCallback)((name, network) => {
    const gen = ++genRef.current;
    const id = selRef.current.projectId;
    selRef.current = { projectId: id, unit: name, net: network };
    setUnitName(name);
    setNet(network);
    setOpenUnits((prev) => {
      if (prev.has(name)) return prev;
      const next = new Set(prev);
      next.add(name);
      return next;
    });
    loadUnit(gen, id, name, network).catch((failure) => setError(String(failure && failure.message || failure)));
  }, [loadUnit]);
  const toggleUnit = (0, import_react.useCallback)((name) => {
    setOpenUnits((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);
  const toggleNode = (0, import_react.useCallback)((path) => {
    setOpenNodes((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  (0, import_react.useEffect)(() => {
    if (detail === null || !Array.isArray(detail.tree)) return;
    const path = pathOfUnit(detail.tree, unitName);
    setOpenNodes((prev) => {
      const next = new Set(prev);
      if (detail.tree.length > 0) next.add("0");
      if (path !== null) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i += 1) next.add(parts.slice(0, i).join("/"));
      }
      return next;
    });
  }, [detail, unitName]);
  const units = detail === null ? [] : detail.units;
  const shownCandidates = (0, import_react.useMemo)(() => {
    const needle2 = candidateFilter.trim().toLowerCase();
    if (needle2 === "") return candidates;
    return candidates.filter((candidate) => candidate.name.toLowerCase().includes(needle2) || candidate.rel.toLowerCase().includes(needle2));
  }, [candidateFilter, candidates]);
  const needle = filter.trim().toLowerCase();
  const tree = detail !== null && Array.isArray(detail.tree) ? detail.tree : null;
  const shownTree = (0, import_react.useMemo)(() => {
    if (tree === null) return [];
    let nodes = tree;
    if (kindFilter !== "") nodes = filterByKind(nodes, kindFilter);
    if (needle !== "") nodes = filterTree(nodes, needle);
    return nodes;
  }, [tree, needle, kindFilter]);
  const shownUnits = (0, import_react.useMemo)(() => {
    let list = units;
    if (needle !== "") list = list.filter((unit) => unit.name.toLowerCase().includes(needle));
    return list;
  }, [units, needle]);
  const speedView = (0, import_react.useMemo)(() => {
    if (speedText === null) return { html: "", hits: [], lines: [] };
    const lines2 = speedLines(speedText, /\.dvp\b/i.test(String(speedText).split("\n", 1)[0]));
    const seek = speedQuery.trim().toLowerCase();
    const hits = [];
    if (seek !== "") {
      for (let i = 0; i < lines2.length; i += 1) {
        if (lines2[i].text.toLowerCase().includes(seek)) hits.push(i);
      }
    }
    const hitSet = new Set(hits);
    const activeLine = speedActive === null || speedActive >= hits.length ? -1 : hits[speedActive];
    const html = lines2.map((line, index) => {
      const classes = ["pdv-sline"];
      if (hitSet.has(index)) classes.push("pdv-sline-hit");
      if (index === activeLine) classes.push("pdv-sline-active");
      return `<span data-l="${index}" class="${classes.join(" ")}">${line.html}</span>`;
    }).join("\n");
    return { html, hits, lines: lines2 };
  }, [speedText, speedQuery, speedActive]);
  (0, import_react.useEffect)(() => {
    setSpeedQuery("");
    setSpeedActive(null);
  }, [speedText]);
  (0, import_react.useEffect)(() => {
    if (speedActive === null) return;
    const box = speedBodyRef.current;
    const line = speedView.hits[speedActive];
    if (box === null || line === void 0) return;
    const target = box.querySelector(`[data-l="${line}"]`);
    if (target !== null && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "center" });
  }, [speedActive, speedView]);
  const stepSpeedHit = (0, import_react.useCallback)((delta) => {
    const total = speedView.hits.length;
    if (total === 0) return;
    setSpeedActive((current) => current === null ? delta > 0 ? 0 : total - 1 : (current + delta + total) % total);
  }, [speedView]);
  const speedCount = speedQuery.trim() === "" ? "" : speedView.hits.length === 0 ? "无命中" : speedActive === null ? `${speedView.hits.length} 处` : `${speedActive + 1}/${speedView.hits.length}`;
  const treeView = {
    unitName,
    net,
    openNodes,
    allOpen: needle !== "" || kindFilter !== "",
    toggle: toggleNode,
    choose: chooseUnit
  };
  const lines = body !== null && Array.isArray(body.lines) ? body.lines : [];
  (0, import_react.useEffect)(() => {
    if (!tabVisible) return void 0;
    const onKey = (event) => {
      if (event.key === "Escape") {
        if (pickerOpen) {
          setPickerOpen(false);
          return;
        }
        if (speedText !== null && speedQuery !== "") {
          setSpeedQuery("");
          setSpeedActive(null);
          return;
        }
        if (expanded) setExpanded(false);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === "f" || event.key === "F") && speedText !== null) {
        event.preventDefault();
        const input = speedSearchRef.current;
        if (input !== null) {
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, pickerOpen, speedQuery, speedText, tabVisible]);
  const projectName = projects.length === 0 ? "" : (projects.find((entry) => entry.id === projectId) || projects[0]).name;
  const floatingStyle = expanded ? {
    ...winSize === null ? {} : { width: `${Math.round(winSize.w)}px`, height: `${Math.round(winSize.h)}px` },
    ...winPos === null ? {} : { left: `${Math.round(winPos.x)}px`, top: `${Math.round(winPos.y)}px`, transform: "none" }
  } : void 0;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { ref: rootRef, className: expanded ? "pdv-root pdv-floating" : "pdv-root", style: floatingStyle, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: CSS }),
    speedText !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-speedtext", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-speedtextbar", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("strong", { children: [
          speedName,
          " · 程序速览"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "pdv-btn", onClick: () => {
          void quoteSelection();
        }, children: "引用选中" }),
        quoteMsg !== "" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: quoteMsg }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "pdv-btn", onClick: () => {
          setSpeedText(null);
          setQuoteMsg("");
          setQuoteSel("");
        }, children: "关闭" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-speedsearch", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            ref: speedSearchRef,
            className: "pdv-sinput",
            type: "search",
            value: speedQuery,
            placeholder: "交叉引用查找：地址或符号（Ctrl+F）",
            "aria-label": "搜索程序速览",
            onChange: (event) => {
              setSpeedQuery(event.target.value);
              setSpeedActive(null);
            },
            onKeyDown: (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                stepSpeedHit(event.shiftKey ? -1 : 1);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setSpeedQuery("");
                setSpeedActive(null);
              }
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-scount", "aria-live": "polite", children: speedCount }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            className: "pdv-btn",
            title: "上一处（Shift+Enter）",
            "aria-label": "上一处",
            disabled: speedView.hits.length === 0,
            onClick: () => stepSpeedHit(-1),
            children: "↑"
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            className: "pdv-btn",
            title: "下一处（Enter）",
            "aria-label": "下一处",
            disabled: speedView.hits.length === 0,
            onClick: () => stepSpeedHit(1),
            children: "↓"
          }
        )
      ] }),
      speedView.hits.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-xref", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-xrefhead", children: [
          "交叉引用 ",
          speedView.hits.length,
          " 处 · 点一条跳到那一行"
        ] }),
        speedView.hits.map((line, index) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "button",
          {
            type: "button",
            className: "pdv-xrefitem",
            "aria-current": speedActive === index,
            title: speedView.lines[line].text.trim(),
            onClick: () => setSpeedActive(index),
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-xrefsec", children: speedView.lines[line].section === "" ? "—" : speedView.lines[line].section }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-xrefline", children: speedView.lines[line].text.trim() === "" ? " " : speedView.lines[line].text.trim() })
            ]
          },
          line
        ))
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(QuotePeek, { sessionId, summary: `程序速览 · ${speedName}`, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "pre",
        {
          ref: speedBodyRef,
          onMouseUp: () => {
            const selected = typeof window === "undefined" ? "" : window.getSelection()?.toString() ?? "";
            setQuoteSel(selected);
          },
          dangerouslySetInnerHTML: { __html: speedView.html }
        }
      ) })
    ] }) : null,
    expanded ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-resize", title: "拖角调整浮窗大小", onPointerDown: startResize }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-top", children: [
      expanded ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-grip", title: "拖动移动浮窗", onPointerDown: startMove, children: "⠿" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
        "select",
        {
          className: "pdv-select",
          value: projectId === null ? "" : projectId,
          onChange: (event) => chooseProject(event.target.value),
          "aria-label": "选工程",
          title: projectName === "" ? "没有解码产物" : projectName,
          children: [
            projects.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "", children: "（没有解码产物）" }) : null,
            projects.length > 0 && projectId === null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "", children: "（选一个工程）" }) : null,
            projects.map((entry) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: entry.id, children: entry.name }, entry.id))
          ]
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: "pdv-btn",
          onClick: () => {
            void openPicker();
          },
          title: "从工作区里选一个工程文件，解码后直接打开",
          children: "打开"
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: "pdv-btn",
          onClick: () => setExpanded((value) => !value),
          title: expanded ? "还原到侧栏（Esc）" : "放大成浮窗",
          children: expanded ? "还原" : "放大"
        }
      )
    ] }),
    error !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-error", children: error }) : null,
    projects.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-empty", children: [
      "工作区里没有找到解码产物。",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("br", {}),
      "这一页读 ",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: "解码归档/<工程名>/" }),
      " 下的 ",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: "程序.lad" }),
      " 或 ",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: "pous/*.txt" }),
      "。"
    ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
        "section",
        {
          className: "pdv-panel pdv-treepanel",
          style: treeH > 0 ? { flex: `0 0 ${Math.round(treeH)}px` } : void 0,
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-panelhead", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                className: "pdv-filter",
                value: filter,
                placeholder: "筛块名",
                onChange: (event) => setFilter(event.target.value)
              }
            ) }),
            tree !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-kinds", role: "group", "aria-label": "按类别", children: [["", "全部"], ["PRG", "程序"], ["FB", "功能块"], ["FUN", "函数"], ["vars", "变量表"]].map((pair) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "button",
              {
                type: "button",
                className: "pdv-kind",
                "aria-pressed": kindFilter === pair[0],
                onClick: () => setKindFilter(pair[0]),
                children: pair[1]
              },
              pair[0] === "" ? "all" : pair[0]
            )) }) : null,
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-tree", role: "tree", ref: treeRef, children: tree !== null ? shownTree.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-empty", children: projectId === null ? "点工作区里的 .dvp / .project 文件，这里显示那个工程的速览。" : "没有匹配的块。" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(TreeRows, { nodes: shownTree, prefix: "", view: treeView, depth: 0 }) : shownUnits.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-empty", children: projectId === null ? "点工作区里的 .dvp / .project 文件，这里显示那个工程的速览。" : "没有匹配的块。" }) : shownUnits.map((unit) => {
              const open = openUnits.has(unit.name);
              return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-uniter", children: [
                  unit.nets.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    "button",
                    {
                      type: "button",
                      className: "pdv-twist",
                      "aria-expanded": open,
                      "aria-label": open ? "收起网络" : "展开网络",
                      onClick: () => toggleUnit(unit.name)
                    }
                  ) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-twist pdv-twist-empty", "aria-hidden": "true" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    "button",
                    {
                      type: "button",
                      className: "pdv-unit",
                      "data-depth": "2",
                      "aria-current": unitName === unit.name && net === null,
                      onClick: () => chooseUnit(unit.name, null),
                      title: unit.lad ? "程序.lad 的整块正文" : "pous 的整个 POU",
                      children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-unitname", children: unit.name })
                    }
                  )
                ] }),
                open ? unit.nets.map((number) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                  "button",
                  {
                    type: "button",
                    className: "pdv-unit pdv-unitnet",
                    "aria-current": unitName === unit.name && net === number,
                    onClick: () => chooseUnit(unit.name, number),
                    children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "pdv-unitname", children: [
                      "Network ",
                      number
                    ] })
                  },
                  number
                )) : null
              ] }, unit.name);
            }) })
          ]
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "div",
        {
          className: "pdv-split",
          role: "separator",
          "aria-orientation": "horizontal",
          title: "拖动调整块清单高度",
          onPointerDown: startSplit
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: "pdv-panel pdv-body", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-bodyhead", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-bodytitle", title: body === null ? "" : body.title, children: body === null ? "选一个块" : body.title }),
          body !== null && body.truncated ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-tag", children: "已截断" }) : null
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(QuotePeek, { sessionId, summary: `程序速览 · ${projectName}`, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-codebox", ref: codeRef, children: body === null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-empty", children: "上面选一个块或网络，这里出正文。" }) : lines.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-empty", children: "这一段没有正文。" }) : lines.map((line, index) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          CodeRow,
          {
            line,
            number: index + 1,
            source: body.source
          },
          index
        )) }) })
      ] })
    ] }),
    pickerOpen ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-sheet", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-sheethead", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-label", children: "打开工程" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            className: "pdv-filter",
            value: candidateFilter,
            placeholder: "筛工程名",
            onChange: (event) => setCandidateFilter(event.target.value)
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "pdv-btn", onClick: () => setPickerOpen(false), title: "关闭（Esc）", children: "关闭" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "pdv-sheetbody", children: [
        decodeError !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-error", children: decodeError }) : null,
        decoding ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-empty", children: "解码中，几秒就好…" }) : null,
        !decoding && decodeError === null && candidates.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "pdv-empty", children: "工作区里没找到 .project / .dvp" }) : null,
        !decoding ? shownCandidates.map((candidate) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "button",
          {
            type: "button",
            className: "pdv-unit",
            "data-depth": "2",
            title: candidate.rel,
            onClick: () => {
              void pickProject(candidate.rel);
            },
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-unitname", children: candidate.name }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "pdv-candpath", children: candidate.rel })
            ]
          },
          candidate.rel
        )) : null
      ] })
    ] }) : null
  ] });
}
function sessionIdFromAddress(address) {
  const matched = /^dsh-resource:\/\/file\/session\/([^/]+)\//.exec(typeof address === "string" ? address : "");
  if (matched === null) return "";
  try {
    return decodeURIComponent(matched[1]);
  } catch (_badEncoded) {
    return matched[1];
  }
}
function PlcDocPreview(props) {
  const meta = typeof props.useResource === "function" ? props.useResource(props.resourceAddress) : void 0;
  const absolutePath = meta !== void 0 && meta !== null && meta.value !== void 0 && meta.value !== null ? meta.value.absolutePath : void 0;
  const sessionId = typeof props.sessionId === "string" && props.sessionId !== "" ? props.sessionId : sessionIdFromAddress(props.resourceAddress);
  const [phase, setPhase] = (0, import_react.useState)("wait");
  const [text, setText] = (0, import_react.useState)("");
  const [outLabel, setOutLabel] = (0, import_react.useState)("");
  const [error, setError] = (0, import_react.useState)(null);
  const ranRef = (0, import_react.useRef)("");
  const run = (0, import_react.useCallback)(async (force) => {
    if (absolutePath === void 0 || sessionId === "") return;
    ranRef.current = absolutePath;
    setPhase("decoding");
    setError(null);
    try {
      const res = await fetch(apiPath("/decode", {
        sessionId,
        abs: absolutePath,
        force: force === true ? "1" : ""
      }), { method: "POST", headers: { accept: "application/json" } });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null || data.ok === false) throw new Error(data && data.error || `HTTP ${res.status}`);
      setOutLabel(typeof data.outLabel === "string" ? data.outLabel : "");
      if (typeof data.speedView !== "string" || data.speedView === "") {
        setText("");
        setPhase("ready");
        return;
      }
      const doc = await fetch(apiPath("/doc", { sessionId, path: data.speedView }));
      if (!doc.ok) throw new Error(`速览读取失败：HTTP ${doc.status}`);
      setText(await doc.text());
      setPhase("ready");
    } catch (failure) {
      setPhase("error");
      setError(String(failure && failure.message || failure));
    }
  }, [absolutePath, sessionId]);
  (0, import_react.useEffect)(() => {
    if (absolutePath === void 0) return;
    if (ranRef.current === absolutePath) return;
    void run(false);
  }, [absolutePath, run]);
  if (absolutePath === void 0) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { padding: 16, font: "13px/1.6 system-ui, sans-serif", opacity: 0.7 }, children: "正在读工程路径…" });
  }
  const fileName = absolutePath.split(/[\\/]/).pop();
  const isDvp = absolutePath.toLowerCase().endsWith(".dvp");
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: {
      flex: "0 0 auto",
      display: "flex",
      alignItems: "center",
      gap: 8,
      padding: "6px 10px",
      borderBottom: "1px solid var(--dsw-alias-border-l1)",
      font: "12px/1.5 system-ui, sans-serif"
    }, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { style: { flex: "1 1 auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, children: fileName }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: "0 0 auto", opacity: 0.65 }, children: phase === "decoding" ? "解码中，几秒就好…" : outLabel }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          onClick: () => {
            void run(true);
          },
          style: {
            flex: "0 0 auto",
            height: 24,
            padding: "0 9px",
            borderRadius: 6,
            cursor: "pointer",
            border: "1px solid var(--dsw-alias-border-l1)",
            background: "var(--dsw-alias-bg-layer-1)",
            color: "inherit",
            font: "inherit",
            fontSize: 11
          },
          children: "重新解码"
        }
      )
    ] }),
    error !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { margin: "8px 10px", color: "var(--dsw-alias-state-error-primary, #d1242f)", fontSize: 12 }, children: error }) : null,
    text !== "" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(QuotePeek, { sessionId, summary: `PLC 程序速览 · ${fileName}`, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "pre",
      {
        style: {
          flex: "1 1 auto",
          margin: 0,
          padding: "10px 12px",
          overflow: "auto",
          whiteSpace: "pre",
          tabSize: 4,
          fontFamily: 'Consolas,"Cascadia Mono","Microsoft YaHei Mono",monospace',
          fontSize: 11,
          lineHeight: 1.25,
          userSelect: "text"
        },
        dangerouslySetInnerHTML: { __html: isDvp ? annotationsToHtml(text) : escapeHtml(text) }
      }
    ) }) : null,
    text === "" && phase !== "decoding" && error === null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { padding: 14, fontSize: 12, opacity: 0.7 }, children: "这份工程还没有速览正文。" }) : null
  ] });
}
function PlcSpeedDoc(props) {
  const text = props.content !== void 0 && props.content !== null && props.content.kind === "text" ? props.content.text : "";
  const firstLine = text.split("\n", 1)[0];
  const isDvp = /\.dvp\b/i.test(firstLine);
  const sessionId = typeof props.sessionId === "string" && props.sessionId !== "" ? props.sessionId : sessionIdFromAddress(props.resourceAddress);
  const title = firstLine.replace(/^#+\s*/, "").trim();
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(QuotePeek, { sessionId, summary: title === "" ? "程序速览" : title, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "pre",
    {
      style: {
        margin: 0,
        padding: "10px 12px",
        height: "100%",
        boxSizing: "border-box",
        overflow: "auto",
        whiteSpace: "pre",
        tabSize: 4,
        fontFamily: 'Consolas,"Cascadia Mono","Microsoft YaHei Mono",monospace',
        fontSize: 11,
        lineHeight: 1.25,
        userSelect: "text"
      },
      dangerouslySetInnerHTML: { __html: isDvp ? annotationsToHtml(text) : escapeHtml(text) }
    }
  ) });
}
function apply(ctx) {
  rootContext = ctx;
  const right = ctx.sidebarRight;
  const tabs = ctx.sidebarRightTabs;
  const disposers = [];
  const closeOwnTabs = () => {
    let items;
    try {
      items = right.openTabs.getSnapshot();
    } catch (_unavailable) {
      return;
    }
    for (const entry of items) {
      if (entry.kind !== KIND) continue;
      try {
        if (typeof right.closeIn === "function") right.closeIn(entry.sessionId, entry.tabId);
        else right.close(entry.tabId);
      } catch (_ignored) {
      }
    }
  };
  ctx.effect(() => {
    const disposeType = tabs.register({
      id: TAB_ID,
      kind: KIND,
      priority: "extension",
      title: () => TAB_TITLE
    });
    if (typeof disposeType === "function") disposers.push(disposeType);
    const disposeBody = ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
      name: "sidebar.right.pane.tab",
      key: TAB_ID,
      // mountedOf 是 sessionId 的退路：槽位没给会话 id 时按「当前在屏会话」取工作区。
      inject: () => ({
        mountedOf: () => {
          try {
            return right.mounted.getSnapshot();
          } catch (_unavailable) {
            return void 0;
          }
        }
      })
    }, PlcDiffView));
    if (typeof disposeBody === "function") disposers.push(disposeBody);
    const previewsOf = (scope) => {
      const direct = scope === void 0 || scope === null ? void 0 : scope.documentPreviews;
      if (direct !== void 0 && direct !== null && typeof direct.register === "function") return direct;
      try {
        return typeof ctx.get === "function" ? ctx.get("documentPreviews") : void 0;
      } catch (_missing) {
        return void 0;
      }
    };
    const registerPreview = () => {
      try {
        const previews = previewsOf();
        if (!previews || typeof previews.register !== "function") return false;
        previews.register({
          id: PREVIEW_ID,
          extensions: ["dvp"],
          binaryExtensions: ["dvp"],
          priority: "extension",
          title: () => "PLC 程序速览",
          loading: "bytes-complete",
          wrap: false
        });
        return true;
      } catch (error) {
        return /duplicate/i.test(String(error && error.message || error));
      }
    };
    if (!registerPreview()) {
      let tries = 0;
      const timer = setInterval(() => {
        tries += 1;
        if (registerPreview() || tries > 600) clearInterval(timer);
      }, 500);
      disposers.push(() => clearInterval(timer));
    }
    const disposePreviewBody = ctx.slots.inject("sidebar.right.tab.document", () => ctx.slots.register(
      { name: "sidebar.right.tab.document", key: PREVIEW_ID },
      PlcDocPreview
    ));
    if (typeof disposePreviewBody === "function") disposers.push(disposePreviewBody);
    const registerSpeedDoc = () => {
      try {
        const previews = previewsOf();
        if (!previews || typeof previews.register !== "function") return false;
        previews.register({
          id: SPEED_DOC_ID,
          extensions: ["plc.md"],
          priority: "extension",
          title: () => "程序速览",
          loading: "text-pages",
          wrap: false
        });
        return true;
      } catch (error) {
        return /duplicate/i.test(String(error && error.message || error));
      }
    };
    if (!registerSpeedDoc()) {
      let speedTries = 0;
      const speedTimer = setInterval(() => {
        speedTries += 1;
        if (registerSpeedDoc() || speedTries > 600) clearInterval(speedTimer);
      }, 500);
      disposers.push(() => clearInterval(speedTimer));
    }
    const disposeSpeedBody = ctx.slots.inject("sidebar.right.tab.document", () => ctx.slots.register(
      { name: "sidebar.right.tab.document", key: SPEED_DOC_ID },
      PlcSpeedDoc
    ));
    if (typeof disposeSpeedBody === "function") disposers.push(disposeSpeedBody);
    try {
      ctx.inject(["documentPreviews"], (scoped) => {
        if (previewsOf(scoped) === void 0) return;
        registerPreview();
        registerSpeedDoc();
      });
    } catch (_noInject) {
    }
    const adopted = /* @__PURE__ */ new Set();
    const adoptProjects = () => {
      let items = [];
      try {
        const raw = right.openTabs.getSnapshot();
        items = Array.isArray(raw) ? raw : [];
      } catch (_unavailable) {
        return;
      }
      for (const entry of items) {
        if (entry.kind === KIND) continue;
        const rel = projectRelOfTab(entry.contentId);
        if (rel === void 0 || adopted.has(rel)) continue;
        adopted.add(rel);
        fetch(apiPath("/decode", { sessionId: entry.sessionId, path: rel }), { method: "POST" }).then((response) => response.json()).then((answer) => {
          if (answer === null || answer.ok !== true) {
            adopted.delete(rel);
            return;
          }
          try {
            right.openTab(KIND, { params: { rel } });
            if (typeof right.closeIn === "function") right.closeIn(entry.sessionId, entry.tabId);
            if (ctx.layout !== void 0 && ctx.layout !== null && typeof ctx.layout.openRightbar === "function") {
              ctx.layout.openRightbar(true, false);
            }
            if (typeof right.closeIn === "function") right.closeIn(entry.sessionId, entry.tabId);
            if (ctx.layout !== void 0 && ctx.layout !== null && typeof ctx.layout.openRightbar === "function") {
              ctx.layout.openRightbar(true, false);
            }
          } catch (_notReady) {
            adopted.delete(rel);
          }
        }).catch(() => {
          adopted.delete(rel);
        });
      }
    };
    adoptProjects();
    const adoptTimer = setInterval(adoptProjects, 1200);
    disposers.push(() => clearInterval(adoptTimer));
    try {
      if (typeof right.openTabs.subscribe === "function") {
        const stopAdopt = right.openTabs.subscribe(() => adoptProjects());
        if (typeof stopAdopt === "function") disposers.push(stopAdopt);
      }
    } catch (_noSubscribe) {
    }
    const noticeKey = (sessionId, suffix) => `dsh-plc-decode:${suffix}:${sessionId}`;
    const dismissedNow = /* @__PURE__ */ new Set();
    const openedNow = /* @__PURE__ */ new Set();
    const flagRead = (key) => {
      if (dismissedNow.has(key) || openedNow.has(key)) return true;
      try {
        return window.sessionStorage.getItem(key) === "1";
      } catch (_noStorage) {
        return false;
      }
    };
    const flagWrite = (key) => {
      if (key.includes(":speedview-dismissed:")) dismissedNow.add(key);
      if (key.includes(":speedview-opened:")) openedNow.add(key);
      try {
        window.sessionStorage.setItem(key, "1");
      } catch (_noStorage) {
      }
    };
    const previousOwnTabs = /* @__PURE__ */ new Map();
    const trackOwnTabs = () => {
      let items = [];
      try {
        const raw = right.openTabs.getSnapshot();
        items = Array.isArray(raw) ? raw : [];
      } catch (_unavailable) {
        return;
      }
      const now = /* @__PURE__ */ new Map();
      for (const entry of items) {
        if (entry === void 0 || entry.kind !== KIND || typeof entry.tabId !== "string") continue;
        if (typeof entry.sessionId === "string" && entry.sessionId !== "") now.set(entry.tabId, entry.sessionId);
      }
      for (const [tabId, sessionId] of previousOwnTabs) {
        if (now.has(tabId)) continue;
        flagWrite(noticeKey(sessionId, "speedview-dismissed"));
      }
      previousOwnTabs.clear();
      for (const [tabId, sessionId] of now) previousOwnTabs.set(tabId, sessionId);
    };
    let autoOpening = false;
    const openReady = async () => {
      if (autoOpening) return;
      let sessionId;
      try {
        sessionId = right.mounted.getSnapshot();
      } catch (_unavailable) {
        return;
      }
      if (typeof sessionId !== "string" || sessionId === "") return;
      if (flagRead(noticeKey(sessionId, "speedview-dismissed"))) return;
      if (flagRead(noticeKey(sessionId, "speedview-opened"))) return;
      autoOpening = true;
      try {
        const answer = await getJson("/auto-open", { sessionId });
        const item = answer === null || answer === void 0 ? null : answer.item;
        if (item === null || item === void 0 || typeof item.rel !== "string") return;
        if (flagRead(noticeKey(sessionId, "speedview-dismissed"))) return;
        if (flagRead(noticeKey(sessionId, "speedview-opened"))) return;
        let still = [];
        try {
          const raw = right.openTabs.getSnapshot();
          still = Array.isArray(raw) ? raw : [];
        } catch (_unavailable) {
          return;
        }
        const hasOwn = still.some((entry) => entry.kind === KIND && entry.sessionId === sessionId);
        if (hasOwn) {
          flagWrite(noticeKey(sessionId, "speedview-opened"));
        } else {
          right.openTab(KIND, { params: { rel: item.rel, autoOpen: "1" } });
          flagWrite(noticeKey(sessionId, "speedview-opened"));
        }
        if (ctx.layout !== void 0 && ctx.layout !== null && typeof ctx.layout.openRightbar === "function") {
          ctx.layout.openRightbar(true, false);
        }
      } catch (_notReady) {
      } finally {
        autoOpening = false;
      }
    };
    const noticeTimer = setInterval(() => {
      trackOwnTabs();
      void openReady();
    }, 1200);
    disposers.push(() => clearInterval(noticeTimer));
    trackOwnTabs();
    void openReady();
    return () => {
      while (disposers.length > 0) {
        const dispose = disposers.pop();
        try {
          dispose();
        } catch (_ignored) {
        }
      }
      closeOwnTabs();
    };
  }, "plc-diff-view: tab type and body");
}

		return module.exports;
	}
});
