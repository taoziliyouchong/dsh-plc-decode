/**
 * PLC 程序速览 —— 浏览器半边（右侧栏一页）。
 *
 * 干什么：把会话工作区里某个工程的解码产物按块摊开看。
 * 版式按工作顺序排：上面是分级块清单（工程对象树 → 块），下面是选中块的正文；
 * 清单与正文之间的分隔条可拖。
 *
 * 边界：
 * - 只读。这一页没有任何写操作，数据全部走宿主的 GET 路由（宿主也只读文件）。
 * - 不自己解析工程原件：正文来自工作区的解码产物。
 * - 关掉插件要能把这一页和标签一并收走（见 apply 里的清理）。
 *
 * 快捷键：Esc 还原浮窗（焦点在输入框里时不响应）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/** 客户端模块的标识：必须等于包名，模块表按它登记。 */
export const PACKAGE_NAME = 'dsh-plc-decode'

/** 标签类型 id（在标签系统里的唯一身份，也是 body 槽位的 key）。 */
const TAB_ID = `${PACKAGE_NAME}/plc-program-view`

/** 页面 kind（openTab 时用的名字）。 */
const KIND = 'dsh-plc-program-view'

/** 页面标题（标签胶囊上的字，开标签时定下）。 */
const TAB_TITLE = 'PLC 程序速览'

/** 文件页（文档预览）里接手工程文件的实现 id。 */
const PREVIEW_ID = `${PACKAGE_NAME}/plc-doc-preview`

/** 程序速览.plc.md 的文档实现 id：按 .plc.md 后缀选中，不抢普通 Markdown。 */
const SPEED_DOC_ID = `${PACKAGE_NAME}/speedview-doc`

/** 宿主路由前缀（与宿主 index.js 一致）。 */
const API = '/dsh-plc-decode/api'

/** 停留可见时的刷新间隔（毫秒）。 */
const POLL_MS = 5000

/** 需要宿主先备好的服务：槽位注册表、标签类型注册表、右栏导航控制器。 */
export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'layout']

/**
 * 拼一条宿主路由（锚在页面挂载点上，带查询串）。
 * @param {string} path - 路由名。
 * @param {Record<string, string | number | null | undefined>} [params] - 查询参数。
 * @returns {string} 可直接 fetch 的路径。
 */
function apiPath(path, params) {
  const relative = String(path).replace(/^\/+/, '')
  const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
  const url = new URL(`${API}/${relative}`, base)
  for (const [key, value] of Object.entries(params || {})) {
    if (value === null || value === undefined || value === '') continue
    url.searchParams.set(key, String(value))
  }
  return url.pathname + url.search
}

/**
 * 取 JSON；非 2xx 或 `ok:false` 抛错。宿主路由还没挂上时给一句人话。
 * @param {string} path - 路由名。
 * @param {Record<string, string | number | null | undefined>} params - 查询参数。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @returns {Promise<any>} 响应体。
 */
async function getJson(path, params, signal) {
  const res = await fetch(apiPath(path, params), { headers: { accept: 'application/json' }, signal })
  const data = await res.json().catch(() => null)
  if (!res.ok || data === null || data.ok === false) {
    if (res.status === 404 && data === null) {
      throw new Error('宿主半边还没挂上路由（HTTP 404）：重启 dsh 后再进这一页')
    }
    throw new Error((data && data.error) || `HTTP ${res.status}`)
  }
  return data
}

/** HTML 转义：速览正文里可能有 & < >。 */
function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 批注字符：汉字与全角符号。 */
const ANNO_CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]+/g

/** 与批注紧挨着的西文／数字，跟着同色走。 */
const ANNO_WORD = /[A-Za-z0-9_\-./:%+*]/

/** 批注颜色（橙红）。 */
const ANNO_COLOR = '#e2592b'

/**
 * 围栏块里的一行：批注（汉字与全角符号）与紧挨着的西文染橙红。
 * @param {string} line - 一行原文。
 * @returns {string} 可直接塞进 pre 的 HTML。
 */
function annotatedLine(line) {
  /** @type {Array<[number, number]>} */
  const spans = []
  ANNO_CJK.lastIndex = 0
  let matched = ANNO_CJK.exec(line)
  while (matched !== null) {
    let start = matched.index
    let end = matched.index + matched[0].length
    while (start > 0 && ANNO_WORD.test(line[start - 1])) start -= 1
    while (end < line.length && ANNO_WORD.test(line[end])) end += 1
    spans.push([start, end])
    matched = ANNO_CJK.exec(line)
  }
  if (spans.length === 0) return escapeHtml(line)
  // 相邻或重叠的段并成一段：紧挨的「（a」与「a接点」不能拆开染。
  const merged = []
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  let html = ''
  let cursor = 0
  for (const [start, end] of merged) {
    if (start < cursor) continue
    html += escapeHtml(line.slice(cursor, start))
    html += `<span style="color:${ANNO_COLOR}">${escapeHtml(line.slice(start, end))}</span>`
    cursor = end
  }
  html += escapeHtml(line.slice(cursor))
  return html
}

/**
 * 台达速览正文转 HTML：围栏块里的批注染橙红，其余保持默认色。
 * 只做显示层，程序速览.md 原件仍是纯文本。
 * @param {string} text - 程序速览.md 正文。
 * @returns {string} 可直接塞进 pre 的 HTML。
 */
function annotationsToHtml(text) {
  const lines = String(text).split('\n')
  const out = []
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      out.push(escapeHtml(line))
      continue
    }
    out.push(inFence ? annotatedLine(line) : escapeHtml(line))
  }
  return out.join('\n')
}

/**
 * 速览正文按行拆开：每行给原文、渲染 HTML 与所属段名，供搜索高亮和跳转定位。
 * @param {string} text - 程序速览.md 正文。
 * @returns {Array<{ text: string, html: string, section: string }>} 逐行结果。
 */
function speedLines(text, tint = true) {
  const lines = String(text).split('\n')
  const out = []
  let inFence = false
  let section = ''
  for (const line of lines) {
    const isFence = /^\s*```/.test(line)
    const html = (isFence || !inFence || !tint) ? escapeHtml(line) : annotatedLine(line)
    const marked = /^\s*#{0,6}\s*段\s*(\d+)/.exec(line)
    if (marked !== null) section = `段 ${marked[1]}`
    out.push({ text: line, html, section })
    if (isFence) inFence = !inFence
  }
  return out
}

/**
 * 样式：只用宿主主题变量，取不到时给中性回退色。
 * 层次靠字号、字重与留白撑着，边框只留分隔线，不堆标签与色块。
 */
const CSS = `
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
`

/** 本机界面偏好。 */
const PREF_PREFIX = 'dsh-plc-view.'

/**
 * 读一条本机界面偏好。
 * @param {string} key - 键名。
 * @param {any} fallback - 没有或解析失败时的值。
 * @returns {any} 偏好值。
 */
function readPref(key, fallback) {
  try {
    const raw = window.localStorage.getItem(PREF_PREFIX + key)
    return raw === null ? fallback : JSON.parse(raw)
  } catch (_blocked) {
    return fallback
  }
}

/**
 * 写一条本机界面偏好；存不了不拦使用。
 * @param {string} key - 键名。
 * @param {any} value - 值。
 * @returns {void}
 */
function writePref(key, value) {
  try {
    window.localStorage.setItem(PREF_PREFIX + key, JSON.stringify(value))
  } catch (_blocked) {
    /* 隐私模式或配额满：这次调完就完了 */
  }
}

/**
 * IEC 61131-3 的 ST 关键字；CoDeSys 系方言词一并列上，换一家工程也能着上色。
 */
const ST_KEYWORDS = new Set([
  'IF', 'THEN', 'ELSIF', 'ELSE', 'END_IF', 'CASE', 'OF', 'END_CASE', 'FOR', 'TO', 'BY', 'DO', 'END_FOR',
  'WHILE', 'END_WHILE', 'REPEAT', 'UNTIL', 'END_REPEAT', 'EXIT', 'RETURN', 'CONTINUE',
  'AND', 'OR', 'XOR', 'NOT', 'MOD',
  'VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR_GLOBAL', 'VAR_TEMP', 'VAR_STAT', 'END_VAR',
  'PROGRAM', 'END_PROGRAM', 'FUNCTION', 'END_FUNCTION', 'FUNCTION_BLOCK', 'END_FUNCTION_BLOCK',
  'TYPE', 'END_TYPE', 'STRUCT', 'END_STRUCT', 'ARRAY', 'AT', 'CONSTANT', 'RETAIN', 'PERSISTENT',
  'INTERFACE', 'METHOD', 'END_METHOD', 'PROPERTY', 'END_PROPERTY', 'THIS', 'SUPER', 'EXTENDS', 'IMPLEMENTS',
  'BOOL', 'BYTE', 'WORD', 'DWORD', 'LWORD', 'SINT', 'INT', 'DINT', 'LINT', 'USINT', 'UINT', 'UDINT', 'ULINT',
  'REAL', 'LREAL', 'TIME', 'LTIME', 'DATE', 'DATE_AND_TIME', 'DT', 'TOD', 'STRING', 'WSTRING',
  'R_EDGE', 'F_EDGE',
])

/**
 * 切一行 ST 源码。
 * @param {string} line - 源码行。
 * @returns {Array<[string, string]>} [类别, 片段] 列表。
 */
function stTokens(line) {
  const out = []
  let i = 0
  while (i < line.length) {
    const rest = line.slice(i)
    const slash = /^\/\/.*$/.exec(rest)
    if (slash !== null) { out.push(['comment', slash[0]]); break }
    const block = /^\(\*[\s\S]*?\*\)/.exec(rest)
    if (block !== null) { out.push(['comment', block[0]]); i += block[0].length; continue }
    const space = /^\s+/.exec(rest)
    if (space !== null) { out.push(['', space[0]]); i += space[0].length; continue }
    const pragma = /^\{[\s\S]*?\}/.exec(rest)
    if (pragma !== null) { out.push(['pragma', pragma[0]]); i += pragma[0].length; continue }
    const text = /^'(?:[^']|'')*'/.exec(rest)
    if (text !== null) { out.push(['literal', text[0]]); i += text[0].length; continue }
    const time = /^(?:DATE_AND_TIME|LTIME|TIME|DATE|DT|TOD|T)#[0-9A-Za-z_.:+-]+/i.exec(rest)
    if (time !== null) { out.push(['literal', time[0]]); i += time[0].length; continue }
    const number = /^(?:2#[01_]+|8#[0-7_]+|16#[0-9A-Fa-f_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest)
    if (number !== null) { out.push(['literal', number[0]]); i += number[0].length; continue }
    const direct = /^%[IQM][XBWDL]?\d+(?:\.\d+)?/i.exec(rest)
    if (direct !== null) { out.push(['direct', direct[0]]); i += direct[0].length; continue }
    const word = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(rest)
    if (word !== null) {
      const chunk = word[0]
      const upper = chunk.toUpperCase()
      if (upper === 'TRUE' || upper === 'FALSE') out.push(['literal', chunk])
      else if (ST_KEYWORDS.has(upper)) out.push(['kw', chunk])
      else out.push(['', chunk])
      i += chunk.length
      continue
    }
    const operator = /^(?::=|=>|<=|>=|<>|[=<>+\-*/&|^;:,.()\[\]])/.exec(rest)
    if (operator !== null) { out.push(['op', operator[0]]); i += operator[0].length; continue }
    out.push(['', rest[0]])
    i += 1
  }
  return out
}

/**
 * 切一行指令表（程序.lad）：行首词是指令，后面按地址 / 数值 / 符号分开。
 * 地址前缀按常见品牌并在一起认，换一家指令表也能着色。
 * @param {string} line - 指令行。
 * @returns {Array<[string, string]>} [类别, 片段] 列表。
 */
function ladTokens(line) {
  const out = []
  let i = 0
  let first = true
  while (i < line.length) {
    const rest = line.slice(i)
    const slash = /^\/\/.*$/.exec(rest)
    if (slash !== null) { out.push(['comment', slash[0]]); break }
    const block = /^\(\*[\s\S]*?\*\)/.exec(rest)
    if (block !== null) { out.push(['comment', block[0]]); i += block[0].length; continue }
    const space = /^\s+/.exec(rest)
    if (space !== null) { out.push(['', space[0]]); i += space[0].length; continue }
    if (first) {
      const mnemonic = /^[A-Za-z][A-Za-z0-9_]*/.exec(rest)
      if (mnemonic !== null) {
        first = false
        out.push(['kw', mnemonic[0]])
        i += mnemonic[0].length
        continue
      }
    }
    const percent = /^%[IQM][XBWDL]?\d+(?:\.\d+)?/i.exec(rest)
    if (percent !== null) { out.push(['direct', percent[0]]); i += percent[0].length; continue }
    const address = /^(?:SM|AIW|AQW|AI|AQ|HC|AC|IW|QW|MW|VW|ID|QD|MD|VD|IB|QB|MB|VB|I|Q|M|V|S|T|C|L|D|X|Y)\d+(?:\.\d+)?/i.exec(rest)
    if (address !== null) { out.push(['direct', address[0]]); i += address[0].length; continue }
    const number = /^[+-]?(?:\d+(?:\.\d+)?|16#[0-9A-Fa-f]+)/.exec(rest)
    if (number !== null) { out.push(['literal', number[0]]); i += number[0].length; continue }
    const word = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(rest)
    if (word !== null) { out.push(['', word[0]]); i += word[0].length; continue }
    const operator = /^[=<>+\-*/&|^;:,.()\[\]]/.exec(rest)
    if (operator !== null) { out.push(['op', operator[0]]); i += operator[0].length; continue }
    out.push(['', rest[0]])
    i += 1
  }
  return out
}

/** 着色类别 → 类名。 */
const TOKEN_CLASS = { kw: 'pdv-tok-kw', op: 'pdv-tok-op', comment: 'pdv-tok-comment', literal: 'pdv-tok-literal', direct: 'pdv-tok-direct', pragma: 'pdv-tok-pragma' }

/**
 * 画一段带语法颜色的代码。
 * @param {{ text: string, source?: string }} props - 原文与来源。
 * @returns {object} React 片段。
 */
function CodeLine({ text, source }) {
  const tokens = source === 'pous' ? stTokens(text) : ladTokens(text)
  return (
    <>
      {tokens.map(([kind, chunk], index) => (kind === ''
        ? chunk
        : <span key={index} className={TOKEN_CLASS[kind]}>{chunk}</span>))}
    </>
  )
}

/**
 * 画一行正文：行号加代码。
 * @param {{ line: string, number: number, source?: string }} props - 原文、行号与来源。
 * @returns {object} React 元素。
 */
function CodeRow({ line, number, source }) {
  return (
    <div className="pdv-row">
      <span className="pdv-gutter">
        <span className="pdv-ln">{number}</span>
      </span>
      <span className="pdv-code">
        {line === '' ? ' ' : <CodeLine text={line} source={source} />}
      </span>
    </div>
  )
}

/**
 * 找某个块在树里的路径（`0/2/1` 这种下标串）。
 * @param {object[]} nodes - 树节点数组。
 * @param {string | null} unit - 单元名。
 * @param {string} [prefix] - 上级路径。
 * @returns {string | null} 路径；找不到返回 null。
 */
function pathOfUnit(nodes, unit, prefix = '') {
  if (unit === null || unit === undefined) return null
  for (let index = 0; index < nodes.length; index += 1) {
    const path = prefix === '' ? String(index) : `${prefix}/${index}`
    const node = nodes[index]
    if (node.unit === unit) return path
    const hit = pathOfUnit(node.children, unit, path)
    if (hit !== null) return hit
  }
  return null
}

/**
 * 按关键词筛树：命中的节点保留整支，祖先只留命中分支。
 * @param {object[]} nodes - 树节点数组。
 * @param {string} needle - 小写关键词。
 * @returns {object[]} 筛后的树。
 */
function filterTree(nodes, needle) {
  const out = []
  for (const node of nodes) {
    const self = node.name.toLowerCase().includes(needle)
      || (node.unit !== null && node.unit.toLowerCase().includes(needle))
    const children = filterTree(node.children, needle)
    if (self || children.length > 0) out.push({ ...node, children: self ? node.children : children })
  }
  return out
}

/**
 * 按类别筛树：命中类别的节点保留整支，祖先只留命中分支。
 * @param {object[]} nodes - 树节点数组。
 * @param {string} kind - '' 表示全部；其余为 PRG / FB / FUN / vars。
 * @returns {object[]} 筛后的树。
 */
function filterByKind(nodes, kind) {
  if (kind === '') return nodes
  const out = []
  for (const node of nodes) {
    const self = node.kind === kind
    const children = filterByKind(node.children, kind)
    if (self || children.length > 0) out.push({ ...node, children: self ? node.children : children })
  }
  return out
}

/**
 * 递归画块树：分组只负责收展，块点开正文。
 * @param {{ nodes: object[], depth: number, prefix: string, view: object }} props - 节点、层级、路径前缀与页面状态。
 * @returns {object} React 片段。
 */
function TreeRows({ nodes, prefix, view, depth }) {
  return nodes.map((node, index) => {
    const path = prefix === '' ? String(index) : `${prefix}/${index}`
    const hasChildren = node.children.length > 0
    const open = view.allOpen || view.openNodes.has(path)
    const isGroup = node.unit === null
    const rowClass = isGroup ? 'pdv-unit pdv-unitgroup' : 'pdv-unit'
    return (
      <div key={path}>
        <div className="pdv-grouper">
          {hasChildren
            ? (
              <button
                type="button"
                className="pdv-twist"
                aria-expanded={open}
                aria-label={open ? '收起' : '展开'}
                onClick={() => view.toggle(path)}
              />
            )
            : <span className="pdv-twist pdv-twist-empty" aria-hidden="true" />}
          <button
            type="button"
            className={rowClass}
            data-depth={depth}
            aria-current={!isGroup && node.unit === view.unitName && view.net === null}
            disabled={isGroup}
            title={isGroup ? '' : (node.kind === '' ? '块正文' : `${node.kind} 正文`)}
            onClick={() => { if (!isGroup) view.choose(node.unit, null) }}
          >
            <span className="pdv-unitname">{node.name}</span>
          </button>
        </div>
        {hasChildren && open
          ? <div className="pdv-kids"><TreeRows nodes={node.children} prefix={path} view={view} depth={depth + 1} /></div>
          : null}
      </div>
    )
  })
}

/** 这两个后缀是工程文件：点开就进本页（台达 .dvp、雷赛 .project）。 */
const PROJECT_SUFFIX = /\.(project|dvp)$/i

/**
 * 从资源地址取工作区相对路径：文件窗口里点开的工程文件走这条路进本页。
 * @param {string | undefined} address - 资源地址（`dsh-resource://file/...`）。
 * @returns {string | undefined} 相对路径；不是工程文件资源时 undefined。
 */
function projectRelOf(address) {
  const id = typeof address === 'string' ? address : ''
  const matched = /^dsh-resource:\/\/file\/session\/[^/]+\/(.+)$/.exec(id)
  if (matched === null) return undefined
  let rel = matched[1]
  try {
    rel = decodeURIComponent(rel)
  } catch (_badEncoded) {
    /* 地址里本来没有转义时就原样用 */
  }
  return PROJECT_SUFFIX.test(rel) ? rel : undefined
}

/**
 * 从一个页签的内容地址取工程相对路径：先按 dsh-resource 地址解，取不到再按裸路径解。
 * 带盘符的绝对路径不要（本页只认工作区里的相对路径）。
 * @param {string | undefined} contentId - 页签的 contentId。
 * @returns {string | undefined} 工作区相对路径；不是工程文件时 undefined。
 */
function projectRelOfTab(contentId) {
  const direct = projectRelOf(contentId)
  if (direct !== undefined) return direct
  let raw = String(contentId ?? '')
  if (raw === '') return undefined
  try {
    raw = decodeURIComponent(raw)
  } catch (_badEncoded) {
    /* 没有转义就原样用 */
  }
  const matched = /([^\s]+?\.(?:dvp|project))$/i.exec(raw.replace(/\\/g, '/'))
  if (matched === null) return undefined
  const rel = matched[1]
  return /^[A-Za-z]:\//.test(rel) ? undefined : rel
}

/**
 * 从页签参数取工程：文件窗口的工程文件被转到这里打开时，路径随参数带进来。
 * @param {object | undefined} tab - `useTabInfo().tab`。
 * @returns {string | undefined} 相对路径；参数里没有工程时 undefined。
 */
function projectRelFromNav(tab) {
  const params = tab !== undefined && tab.navigation !== undefined ? tab.navigation.params : undefined
  const rel = params !== undefined && typeof params.rel === 'string' ? params.rel : undefined
  return rel !== undefined && PROJECT_SUFFIX.test(rel) ? rel : undefined
}

/**
 * 这个页签是不是由「首次用到程序」自动打开的。
 * 自动打开只复用现成速览，不允许借解码路由补生成。
 * @param {object | undefined} tab - `useTabInfo().tab`。
 * @returns {boolean} 自动打开页签时为 true。
 */
function autoOpenFromNav(tab) {
  const params = tab !== undefined && tab.navigation !== undefined ? tab.navigation.params : undefined
  return params !== undefined && params.autoOpen === '1'
}

/** 宿主上下文：只用于把选中的速览文字插进当前会话输入框。 */
let rootContext

/**
 * 把一段选中文字插进对应会话的输入框（原生 quote）。
 * 输入框要的摘要是一个对象：`label` 是显示在引用块上的那行字，`title` 是悬停标题。
 * 传字符串时在这里规范成对象——输入框只认对象，传字符串会显示成没有出处的空条。
 * @param {string} sessionId - 会话 id。
 * @param {string} body - 引用正文。
 * @param {string | object} summary - 出处：字符串按「出处名」处理，或直接给 { label, title, detail }。
 * @returns {string} 空串=成功，否则是人话原因。
 */
function insertQuoteToSession(sessionId, body, summary) {
  if (!rootContext || typeof rootContext.get !== 'function') return '没有会话服务'
  const sessions = rootContext.get('sessions')
  if (!sessions || typeof sessions.scope !== 'function') return '没有会话服务'
  if (!sessionId) return '没有会话 id'
  try {
    const scope = sessions.scope(sessionId)
    if (!scope) return '找不到当前会话'
    const conversation = typeof scope.get === 'function' ? scope.get('conversation') : undefined
    const input = conversation && conversation.input && typeof conversation.input.for === 'function'
      ? conversation.input.for(scope)
      : undefined
    if (!input || typeof input.insertQuote !== 'function') return '输入框暂不收引用'
    const quoted = summary !== null && typeof summary === 'object'
      ? summary
      : { label: String(summary ?? 'PLC 程序速览'), title: String(summary ?? ''), detail: '' }
    return input.insertQuote(body, { ...quoted, body }) ? '' : '输入框暂不收引用'
  } catch (error) {
    return String((error && error.message) || error)
  }
}

/** 选区上方浮出的「引用」按钮（跟着选区走，不遮住选中的字）。 */
const QUOTE_POP_STYLE = {
  position: 'fixed',
  zIndex: 30,
  transform: 'translate(-50%, -100%)',
  height: 26,
  padding: '0 10px',
  borderRadius: 6,
  cursor: 'pointer',
  border: '1px solid var(--dsw-alias-brand-primary, #247bbf)',
  background: 'var(--dsw-alias-brand-primary, #247bbf)',
  color: '#fff',
  font: '12px/1.5 system-ui, sans-serif',
  boxShadow: '0 2px 10px rgba(0, 0, 0, .18)',
}

/** 引用结果提示（已引用／退回剪贴板的原因）。 */
const QUOTE_TIP_STYLE = {
  position: 'fixed',
  zIndex: 30,
  transform: 'translate(-50%, -100%)',
  padding: '3px 8px',
  borderRadius: 6,
  background: 'var(--dsw-alias-bg-layer-3, #303030)',
  color: 'var(--dsw-alias-label-primary, #fff)',
  font: '11px/1.5 system-ui, sans-serif',
  pointerEvents: 'none',
  boxShadow: '0 2px 8px rgba(0, 0, 0, .2)',
}

/**
 * 选中即引用：在包住的正文里拖选一段，选区上方浮出「引用」，
 * 点一下把这段连同出处放进当前会话输入框；输入框不收就退回剪贴板并说原因。
 * 容器用 display:contents，不改变外面原有的 flex 布局。
 *
 * @param {object} props - `sessionId` 会话 id，`summary` 出处摘要，`children` 正文。
 * @returns {object} 包住正文的容器。
 */
function QuotePeek(props) {
  const { sessionId, summary } = props
  const boxRef = useRef(null)
  /** 当前选区：{ text, x, y }；没选中时为 null。 */
  const [pop, setPop] = useState(null)
  /** 结果提示：{ text, x, y }。 */
  const [tip, setTip] = useState(null)
  const tipTimer = useRef(undefined)

  /** 在位置 (x, y) 上冒一句提示，两秒多后自己收。 */
  const say = useCallback((text, x, y) => {
    setTip({ text, x, y })
    if (tipTimer.current !== undefined) clearTimeout(tipTimer.current)
    tipTimer.current = setTimeout(() => setTip(null), 2400)
  }, [])

  useEffect(() => () => {
    if (tipTimer.current !== undefined) clearTimeout(tipTimer.current)
  }, [])

  // 拖选结束就判：选区得落在本容器里，取选区顶端当浮层位置。
  useEffect(() => {
    const onUp = () => {
      const box = boxRef.current
      const selection = typeof window === 'undefined' ? null : window.getSelection()
      if (box === null || selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
        setPop(null)
        return
      }
      const text = selection.toString().trim()
      if (text === '') {
        setPop(null)
        return
      }
      const range = selection.getRangeAt(0)
      if (!box.contains(range.commonAncestorContainer)) {
        setPop(null)
        return
      }
      const rect = range.getBoundingClientRect()
      setPop({
        text,
        x: Math.max(12, Math.min(window.innerWidth - 12, rect.left + rect.width / 2)),
        y: Math.max(34, rect.top - 8),
      })
    }
    document.addEventListener('mouseup', onUp)
    return () => document.removeEventListener('mouseup', onUp)
  }, [])

  /** 引用这段：先走会话输入框，走不通退回剪贴板。 */
  const quote = useCallback(async () => {
    if (pop === null) return
    const at = { x: pop.x, y: pop.y }
    const reason = insertQuoteToSession(sessionId, pop.text, summary)
    setPop(null)
    if (reason === '') {
      say('已引用', at.x, at.y)
      return
    }
    try {
      await navigator.clipboard.writeText(pop.text)
      say(`${reason}，已复制到剪贴板`, at.x, at.y)
    } catch (_noClipboard) {
      say(reason, at.x, at.y)
    }
  }, [pop, say, sessionId, summary])

  return (
    <div ref={boxRef} style={{ display: 'contents' }}>
      {props.children}
      {pop !== null
        ? <button
          type="button"
          style={{ ...QUOTE_POP_STYLE, left: `${pop.x}px`, top: `${pop.y}px` }}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { void quote() }}
          title="把选中的这段放进输入框"
        >引用</button>
        : null}
      {tip !== null
        ? <span style={{ ...QUOTE_TIP_STYLE, left: `${tip.x}px`, top: `${tip.y}px` }}>{tip.text}</span>
        : null}
    </div>
  )
}


export function PlcDiffView(props) {
  const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
  const sessionId = (typeof props.sessionId === 'string' && props.sessionId !== '')
    ? props.sessionId
    : (typeof props.mountedOf === 'function' ? props.mountedOf() : undefined)
  const tabVisible = info === undefined ? true : info.tab.visible
  // tab.signal 的实例本来稳定，读进 ref 里用、别写进 useCallback 的依赖。
  const signalRef = useRef(undefined)
  signalRef.current = info === undefined ? undefined : info.tab.signal

  const [projects, setProjects] = useState([])
  const [projectId, setProjectId] = useState(null)
  const [detail, setDetail] = useState(null)
  const [unitName, setUnitName] = useState(null)
  const [net, setNet] = useState(null)
  const [body, setBody] = useState(null)
  const [error, setError] = useState(null)
  const [filter, setFilter] = useState('')
  /** 块树按类别收：'' 全部，其余 PRG / FB / FUN / vars。 */
  const [kindFilter, setKindFilter] = useState('')
  /** 块树里展开的块（选中块自动展开）。 */
  const [openUnits, setOpenUnits] = useState(() => new Set())
  /** 工程树里展开的分组路径。 */
  const [openNodes, setOpenNodes] = useState(() => new Set())

  // 块清单高度与放大浮窗（位置、大小都记本机）。
  const [treeH, setTreeH] = useState(() => Number(readPref('tree', 0)) || 0)
  const [expanded, setExpanded] = useState(false)

  // 打开工程：从工作区里挑一个 .project 现场解码。
  const [pickerOpen, setPickerOpen] = useState(false)
  const [candidates, setCandidates] = useState([])
  const [candidateFilter, setCandidateFilter] = useState('')
  const [decoding, setDecoding] = useState(false)
  const [decodeError, setDecodeError] = useState(null)
  const [speedText, setSpeedText] = useState(null)
  const [speedName, setSpeedName] = useState('')
  /** 速览页的页内搜索：查询词与当前停在第几处命中。 */
  const [speedQuery, setSpeedQuery] = useState('')
  const [speedActive, setSpeedActive] = useState(null)
  const [quoteSel, setQuoteSel] = useState('')
  const [quoteMsg, setQuoteMsg] = useState('')
  const speedSearchRef = useRef(null)
  const speedBodyRef = useRef(null)
  const [winSize, setWinSize] = useState(() => readPref('win', null))
  const [winPos, setWinPos] = useState(() => readPref('winPos', null))
  const rootRef = useRef(null)
  const treeRef = useRef(null)
  const codeRef = useRef(null)

  /** 拖分隔条改块清单高度。 */
  const startSplit = (event) => {
    event.preventDefault()
    const tree = treeRef.current
    const box = rootRef.current
    if (tree === null || box === null) return
    const startY = event.clientY
    const startH = tree.getBoundingClientRect().height
    const maxH = Math.max(120, box.clientHeight - 160)
    let latest = startH
    const move = (ev) => {
      latest = Math.max(70, Math.min(maxH, startH + (ev.clientY - startY)))
      setTreeH(latest)
    }
    const stop = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      document.body.style.userSelect = ''
      writePref('tree', Math.round(latest))
    }
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  /** 拖栏头移动浮窗。 */
  const startMove = (event) => {
    if (!expanded) return
    const box = rootRef.current
    if (box === null) return
    event.preventDefault()
    const rect = box.getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    let latest = { x: rect.left, y: rect.top }
    const move = (ev) => {
      latest = {
        x: Math.max(0, Math.min(window.innerWidth - 120, rect.left + (ev.clientX - startX))),
        y: Math.max(0, Math.min(window.innerHeight - 60, rect.top + (ev.clientY - startY))),
      }
      setWinPos(latest)
    }
    const stop = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      document.body.style.userSelect = ''
      writePref('winPos', latest)
    }
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  /** 拖右下角改浮窗大小。 */
  const startResize = (event) => {
    event.preventDefault()
    const box = rootRef.current
    if (box === null) return
    const rect = box.getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    const maxW = Math.max(420, window.innerWidth - 24)
    const maxH = Math.max(300, window.innerHeight - 24)
    let latest = { w: rect.width, h: rect.height }
    const move = (ev) => {
      latest = {
        w: Math.max(420, Math.min(maxW, rect.width + (ev.clientX - startX))),
        h: Math.max(300, Math.min(maxH, rect.height + (ev.clientY - startY))),
      }
      setWinSize(latest)
    }
    const stop = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      document.body.style.userSelect = ''
      writePref('win', { w: Math.round(latest.w), h: Math.round(latest.h) })
    }
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  /** 当前选择（effect 里要读最新值）。 */
  const selRef = useRef({ projectId: null, unit: null, net: null })
  /** 所选工程的版本指纹，变了才重取正文。 */
  const sigRef = useRef('')
  /** 请求代号：晚到的响应丢掉。 */
  const genRef = useRef(0)

  /** 拉单元正文。 */
  const loadUnit = useCallback(async (gen, id, unit, network) => {
    if (id === null || unit === null) {
      setBody(null)
      return
    }
    const data = await getJson('/unit', { sessionId, id, unit, net: network === null ? '' : network }, signalRef.current)
    if (gen !== genRef.current) return
    setBody(data)
  }, [sessionId])

  /** 拉某工程的骨架；同工程刷新时保留已选块与网络。 */
  const loadDetail = useCallback(async (gen, id) => {
    if (id === null) {
      setDetail(null)
      setUnitName(null)
      setNet(null)
      setBody(null)
      return null
    }
    const data = await getJson('/project', { sessionId, id }, signalRef.current)
    if (gen !== genRef.current) return null
    setDetail(data)
    const sel = selRef.current
    const sameProject = sel.projectId === id
    const kept = sameProject ? data.units.find(unit => unit.name === sel.unit) : undefined
    let unit = kept
    let unitNet = null
    if (unit === undefined) {
      unit = data.units.length === 0 ? undefined : data.units[0]
    } else if (sel.net !== null && unit.nets.includes(sel.net)) {
      unitNet = sel.net
    }
    selRef.current = { projectId: id, unit: unit === undefined ? null : unit.name, net: unitNet }
    setUnitName(unit === undefined ? null : unit.name)
    if (unit !== undefined) {
      setOpenUnits(prev => {
        if (prev.has(unit.name)) return prev
        const next = new Set(prev)
        next.add(unit.name)
        return next
      })
    }
    setNet(unitNet)
    await loadUnit(gen, id, selRef.current.unit, unitNet)
    return data
  }, [loadUnit, sessionId])

  /** 一次完整刷新：先取工程清单，所选工程指纹变了才重取骨架与正文。 */
  const refresh = useCallback(async (options = {}) => {
    const gen = ++genRef.current
    try {
      const list = await getJson('/projects', { sessionId }, signalRef.current)
      if (gen !== genRef.current) return
      setProjects(list.projects)
      setError(null)
      const sel = selRef.current
      const exists = list.projects.some(project => project.id === sel.projectId)
      // 不自动选工程：这一页可能被宿主按上次的页签恢复，恢复后只显示「选一个工程」，
      // 不替用户挑第一个（那会把最近解过的工程直接推上来）。
      const nextId = exists ? sel.projectId : null
      if (nextId === null) {
        selRef.current = { projectId: null, unit: null, net: null }
        sigRef.current = ''
        setProjectId(null)
        setDetail(null)
        setUnitName(null)
        setNet(null)
        setBody(null)
        return
      }
      const picked = list.projects.find(project => project.id === nextId)
      // 只盯所选工程的版本指纹：拿全局最大时间会被别的工程带偏。
      const signature = `${nextId}|${picked.time}`
      const changed = options.force === true || nextId !== sel.projectId || signature !== sigRef.current
      sigRef.current = signature
      setProjectId(nextId)
      if (changed) {
        selRef.current = { ...sel, projectId: nextId }
        await loadDetail(gen, nextId)
      }
    } catch (failure) {
      if (gen !== genRef.current) return
      if (failure && failure.name === 'AbortError') return
      setError(String((failure && failure.message) || failure))
    }
  }, [loadDetail, loadUnit, sessionId])

  // 会话切换 / 挂载：整页重新拉一遍。
  useEffect(() => {
    selRef.current = { projectId: null, unit: null, net: null }
    sigRef.current = ''
    void refresh({ force: true })
  }, [refresh])

  // 停留可见时轮询；页签不可见或窗口隐藏时不发请求。
  useEffect(() => {
    if (!tabVisible) return undefined
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refresh()
    }
    const timer = window.setInterval(tick, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh, tabVisible])

  /** 选工程。 */
  const chooseProject = useCallback((id) => {
    const gen = ++genRef.current
    selRef.current = { projectId: id, unit: null, net: null }
    sigRef.current = ''
    setProjectId(id)
    setDetail(null)
    setUnitName(null)
    setNet(null)
    setBody(null)
    setFilter('')
    setError(null)
    loadDetail(gen, id).catch(failure => setError(String((failure && failure.message) || failure)))
  }, [loadDetail])

  /** 打开「选工程」覆盖层：先拉工作区里可解码的工程文件清单。 */
  const openPicker = useCallback(async () => {
    setPickerOpen(true)
    setDecodeError(null)
    setCandidateFilter('')
    try {
      const data = await getJson('/candidates', { sessionId })
      setCandidates(Array.isArray(data.candidates) ? data.candidates : [])
    } catch (failure) {
      if (failure && failure.name === 'AbortError') return
      setDecodeError(String((failure && failure.message) || failure))
    }
  }, [sessionId])

  /** 解码选中的工程文件，完成后刷新清单并打开它。 */
  const pickProject = useCallback(async (rel, reuseOnly = false) => {
    if (decoding || sessionId === undefined) return
    setDecoding(true)
    setDecodeError(null)
    try {
      const res = await fetch(apiPath('/decode', {
        sessionId,
        path: rel,
        reuse: reuseOnly ? '1' : undefined,
      }), {
        method: 'POST',
        headers: { accept: 'application/json' },
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || data === null || data.ok === false) {
        throw new Error((data && data.error) || `HTTP ${res.status}`)
      }
      setPickerOpen(false)
      setDecoding(false)
      // 台达 .dvp：进文本速览页；雷赛 .project：进工程树 + 程序正文页——
      // 那一页也是雷赛的速览形态（用户口径），引用功能在那一页上给。
      if (rel.toLowerCase().endsWith('.dvp') && typeof data.speedView === 'string' && data.speedView !== '') {
        const textRes = await fetch(apiPath('/doc', { sessionId, path: data.speedView }))
        if (!textRes.ok) throw new Error(`速览读取失败：HTTP ${textRes.status}`)
        setSpeedText(await textRes.text())
        setSpeedName(data.id)
        setQuoteMsg('')
        return
      }
      await refresh({ force: true })
      chooseProject(data.id)
    } catch (failure) {
      setDecoding(false)
      setDecodeError(String((failure && failure.message) || failure))
    }
  }, [chooseProject, decoding, refresh, sessionId])

  /** 把速览里选中的文字插进当前会话输入框；输入框不收时退回剪贴板。 */
  const quoteSelection = useCallback(async () => {
    const text = quoteSel.trim()
    if (text === '') {
      setQuoteMsg('先在速览里选一段文字')
      return
    }
    const result = insertQuoteToSession(sessionId, text, `程序速览 · ${speedName}`)
    if (result === '') {
      setQuoteMsg('已引用')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setQuoteMsg(`${result}，已复制到剪贴板`)
    } catch (_noClipboard) {
      setQuoteMsg(result)
    }
  }, [quoteSel, sessionId, speedName])

  /**
   * 从文件窗口点开的工程：进页就解码并选中它；同一个地址只跑一次。
   * 恢复出来的页签若带着旧参数也照它加载——不加载的前提是页面自己不替用户挑工程。
   */
  const autoRel = info === undefined
    ? undefined
    : (projectRelOf(info.tab === undefined ? undefined : info.tab.contentId) ?? projectRelFromNav(info.tab))
  const autoReuse = info === undefined ? false : autoOpenFromNav(info.tab)
  const autoDone = useRef(undefined)
  useEffect(() => {
    if (sessionId === undefined || autoRel === undefined || autoDone.current === autoRel) return
    autoDone.current = autoRel
    void pickProject(autoRel, autoReuse)
  }, [autoRel, autoReuse, pickProject, sessionId])

  /** 选块（网络号 null 表示整块 / 整个 POU）。 */
  const chooseUnit = useCallback((name, network) => {
    const gen = ++genRef.current
    const id = selRef.current.projectId
    selRef.current = { projectId: id, unit: name, net: network }
    setUnitName(name)
    setNet(network)
    setOpenUnits(prev => {
      if (prev.has(name)) return prev
      const next = new Set(prev)
      next.add(name)
      return next
    })
    loadUnit(gen, id, name, network).catch(failure => setError(String((failure && failure.message) || failure)))
  }, [loadUnit])

  /** 展开 / 收起块下的网络列表。 */
  const toggleUnit = useCallback((name) => {
    setOpenUnits(prev => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }, [])

  /** 展开 / 收起树里的分组。 */
  const toggleNode = useCallback((path) => {
    setOpenNodes(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  // 树换了或选中块换了：展开根分组与选中块所在链。
  useEffect(() => {
    if (detail === null || !Array.isArray(detail.tree)) return
    const path = pathOfUnit(detail.tree, unitName)
    setOpenNodes(prev => {
      const next = new Set(prev)
      // 默认只展开第一棵（程序那棵）；设备配置那棵收起，要用再点开，一屏只放当前要看的东西。
      if (detail.tree.length > 0) next.add('0')
      if (path !== null) {
        const parts = path.split('/')
        for (let i = 1; i < parts.length; i += 1) next.add(parts.slice(0, i).join('/'))
      }
      return next
    })
  }, [detail, unitName])

  const units = detail === null ? [] : detail.units
  const shownCandidates = useMemo(() => {
    const needle = candidateFilter.trim().toLowerCase()
    if (needle === '') return candidates
    return candidates.filter(candidate => candidate.name.toLowerCase().includes(needle)
      || candidate.rel.toLowerCase().includes(needle))
  }, [candidateFilter, candidates])
  const needle = filter.trim().toLowerCase()
  const tree = detail !== null && Array.isArray(detail.tree) ? detail.tree : null

  const shownTree = useMemo(() => {
    if (tree === null) return []
    let nodes = tree
    if (kindFilter !== '') nodes = filterByKind(nodes, kindFilter)
    if (needle !== '') nodes = filterTree(nodes, needle)
    return nodes
  }, [tree, needle, kindFilter])

  const shownUnits = useMemo(() => {
    let list = units
    if (needle !== '') list = list.filter(unit => unit.name.toLowerCase().includes(needle))
    return list
  }, [units, needle])

  /** 速览正文：逐行包一层 span（命中行、当前行带底色），外加交叉引用表。 */
  const speedView = useMemo(() => {
    if (speedText === null) return { html: '', hits: [], lines: [] }
    const lines = speedLines(speedText, /\.dvp\b/i.test(String(speedText).split('\n', 1)[0]))
    const seek = speedQuery.trim().toLowerCase()
    const hits = []
    if (seek !== '') {
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].text.toLowerCase().includes(seek)) hits.push(i)
      }
    }
    const hitSet = new Set(hits)
    const activeLine = speedActive === null || speedActive >= hits.length ? -1 : hits[speedActive]
    const html = lines.map((line, index) => {
      const classes = ['pdv-sline']
      if (hitSet.has(index)) classes.push('pdv-sline-hit')
      if (index === activeLine) classes.push('pdv-sline-active')
      return `<span data-l="${index}" class="${classes.join(' ')}">${line.html}</span>`
    }).join('\n')
    return { html, hits, lines }
  }, [speedText, speedQuery, speedActive])

  // 换工程或重开速览时，搜索状态归零。
  useEffect(() => {
    setSpeedQuery('')
    setSpeedActive(null)
  }, [speedText])

  // 停在哪一处命中，就把那一行滚到可视中间。
  useEffect(() => {
    if (speedActive === null) return
    const box = speedBodyRef.current
    const line = speedView.hits[speedActive]
    if (box === null || line === undefined) return
    const target = box.querySelector(`[data-l="${line}"]`)
    if (target !== null && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' })
  }, [speedActive, speedView])

  /** 上一处 / 下一处命中；到头绕回。 */
  const stepSpeedHit = useCallback((delta) => {
    const total = speedView.hits.length
    if (total === 0) return
    setSpeedActive(current => (current === null
      ? (delta > 0 ? 0 : total - 1)
      : (current + delta + total) % total))
  }, [speedView])

  const speedCount = speedQuery.trim() === ''
    ? ''
    : speedView.hits.length === 0
      ? '无命中'
      : speedActive === null
        ? `${speedView.hits.length} 处`
        : `${speedActive + 1}/${speedView.hits.length}`

  const treeView = {
    unitName,
    net,
    openNodes,
    allOpen: needle !== '' || kindFilter !== '',
    toggle: toggleNode,
    choose: chooseUnit,
  }

  const lines = (body !== null && Array.isArray(body.lines)) ? body.lines : []

  // 快捷键：速览页里 Ctrl+F 落搜索框、Esc 清查询；其它时候 Esc 还原浮窗。
  useEffect(() => {
    if (!tabVisible) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') {
        if (pickerOpen) {
          setPickerOpen(false)
          return
        }
        if (speedText !== null && speedQuery !== '') {
          setSpeedQuery('')
          setSpeedActive(null)
          return
        }
        if (expanded) setExpanded(false)
        return
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === 'f' || event.key === 'F') && speedText !== null) {
        event.preventDefault()
        const input = speedSearchRef.current
        if (input !== null) {
          input.focus()
          input.select()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded, pickerOpen, speedQuery, speedText, tabVisible])

  const projectName = projects.length === 0
    ? ''
    : (projects.find(entry => entry.id === projectId) || projects[0]).name

  // 浮窗：拖过位置就按坐标摆，没拖过仍居中；大小沿用本机偏好。
  const floatingStyle = expanded
    ? {
      ...(winSize === null ? {} : { width: `${Math.round(winSize.w)}px`, height: `${Math.round(winSize.h)}px` }),
      ...(winPos === null ? {} : { left: `${Math.round(winPos.x)}px`, top: `${Math.round(winPos.y)}px`, transform: 'none' }),
    }
    : undefined

  return (
    <div ref={rootRef} className={expanded ? 'pdv-root pdv-floating' : 'pdv-root'} style={floatingStyle}>
      <style>{CSS}</style>
      {speedText !== null
        ? (
          <div className="pdv-speedtext">
            <div className="pdv-speedtextbar">
              <strong>{speedName} · 程序速览</strong>
              <button type="button" className="pdv-btn" onClick={() => { void quoteSelection() }}>引用选中</button>
              {quoteMsg !== '' ? <span>{quoteMsg}</span> : null}
              <button type="button" className="pdv-btn" onClick={() => { setSpeedText(null); setQuoteMsg(''); setQuoteSel('') }}>关闭</button>
            </div>
            <div className="pdv-speedsearch">
              <input
                ref={speedSearchRef}
                className="pdv-sinput"
                type="search"
                value={speedQuery}
                placeholder="交叉引用查找：地址或符号（Ctrl+F）"
                aria-label="搜索程序速览"
                onChange={(event) => {
                  setSpeedQuery(event.target.value)
                  setSpeedActive(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    stepSpeedHit(event.shiftKey ? -1 : 1)
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setSpeedQuery('')
                    setSpeedActive(null)
                  }
                }}
              />
              <span className="pdv-scount" aria-live="polite">{speedCount}</span>
              <button
                type="button"
                className="pdv-btn"
                title="上一处（Shift+Enter）"
                aria-label="上一处"
                disabled={speedView.hits.length === 0}
                onClick={() => stepSpeedHit(-1)}
              >↑</button>
              <button
                type="button"
                className="pdv-btn"
                title="下一处（Enter）"
                aria-label="下一处"
                disabled={speedView.hits.length === 0}
                onClick={() => stepSpeedHit(1)}
              >↓</button>
            </div>
            {speedView.hits.length > 0
              ? (
                <div className="pdv-xref">
                  <div className="pdv-xrefhead">交叉引用 {speedView.hits.length} 处 · 点一条跳到那一行</div>
                  {speedView.hits.map((line, index) => (
                    <button
                      key={line}
                      type="button"
                      className="pdv-xrefitem"
                      aria-current={speedActive === index}
                      title={speedView.lines[line].text.trim()}
                      onClick={() => setSpeedActive(index)}
                    >
                      <span className="pdv-xrefsec">{speedView.lines[line].section === '' ? '—' : speedView.lines[line].section}</span>
                      <span className="pdv-xrefline">{speedView.lines[line].text.trim() === '' ? ' ' : speedView.lines[line].text.trim()}</span>
                    </button>
                  ))}
                </div>
              )
              : null}
            <QuotePeek sessionId={sessionId} summary={`程序速览 · ${speedName}`}>
              <pre
                ref={speedBodyRef}
                onMouseUp={() => {
                  const selected = typeof window === 'undefined' ? '' : (window.getSelection()?.toString() ?? '')
                  setQuoteSel(selected)
                }}
                dangerouslySetInnerHTML={{ __html: speedView.html }}
              />
            </QuotePeek>
          </div>
        )
        : null}
      {expanded
        ? <div className="pdv-resize" title="拖角调整浮窗大小" onPointerDown={startResize} />
        : null}

      <div className="pdv-top">
        {expanded
          ? <span className="pdv-grip" title="拖动移动浮窗" onPointerDown={startMove}>⠿</span>
          : null}
        <select
          className="pdv-select"
          value={projectId === null ? '' : projectId}
          onChange={(event) => chooseProject(event.target.value)}
          aria-label="选工程"
          title={projectName === '' ? '没有解码产物' : projectName}
        >
          {projects.length === 0 ? <option value="">（没有解码产物）</option> : null}
          {projects.length > 0 && projectId === null ? <option value="">（选一个工程）</option> : null}
          {projects.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
        <button
          type="button"
          className="pdv-btn"
          onClick={() => { void openPicker() }}
          title="从工作区里选一个工程文件，解码后直接打开"
        >
          打开
        </button>
        <button
          type="button"
          className="pdv-btn"
          onClick={() => setExpanded(value => !value)}
          title={expanded ? '还原到侧栏（Esc）' : '放大成浮窗'}
        >
          {expanded ? '还原' : '放大'}
        </button>
      </div>

      {error !== null ? <div className="pdv-error">{error}</div> : null}

      {projects.length === 0
        ? (
          <div className="pdv-empty">
            工作区里没有找到解码产物。<br />
            这一页读 <code>解码归档/&lt;工程名&gt;/</code> 下的 <code>程序.lad</code> 或 <code>pous/*.txt</code>。
          </div>
        )
        : (
          <>
            <section
              className="pdv-panel pdv-treepanel"
              style={treeH > 0 ? { flex: `0 0 ${Math.round(treeH)}px` } : undefined}
            >
              <div className="pdv-panelhead">
                <input
                  className="pdv-filter"
                  value={filter}
                  placeholder="筛块名"
                  onChange={(event) => setFilter(event.target.value)}
                />
              </div>
              {tree !== null
                ? (
                  <div className="pdv-kinds" role="group" aria-label="按类别">
                    {[['', '全部'], ['PRG', '程序'], ['FB', '功能块'], ['FUN', '函数'], ['vars', '变量表']].map(pair => (
                      <button
                        key={pair[0] === '' ? 'all' : pair[0]}
                        type="button"
                        className="pdv-kind"
                        aria-pressed={kindFilter === pair[0]}
                        onClick={() => setKindFilter(pair[0])}
                      >
                        {pair[1]}
                      </button>
                    ))}
                  </div>
                )
                : null}
              <div className="pdv-tree" role="tree" ref={treeRef}>
                {tree !== null
                  ? (shownTree.length === 0
                    ? <div className="pdv-empty">{projectId === null ? '点工作区里的 .dvp / .project 文件，这里显示那个工程的速览。' : '没有匹配的块。'}</div>
                    : <TreeRows nodes={shownTree} prefix="" view={treeView} depth={0} />)
                  : (shownUnits.length === 0
                    ? <div className="pdv-empty">{projectId === null ? '点工作区里的 .dvp / .project 文件，这里显示那个工程的速览。' : '没有匹配的块。'}</div>
                    : shownUnits.map(unit => {
                      const open = openUnits.has(unit.name)
                      return (
                        <div key={unit.name}>
                          <div className="pdv-uniter">
                            {unit.nets.length > 0
                              ? (
                                <button
                                  type="button"
                                  className="pdv-twist"
                                  aria-expanded={open}
                                  aria-label={open ? '收起网络' : '展开网络'}
                                  onClick={() => toggleUnit(unit.name)}
                                />
                              )
                              : <span className="pdv-twist pdv-twist-empty" aria-hidden="true" />}
                            <button
                              type="button"
                              className="pdv-unit"
                              data-depth="2"
                              aria-current={unitName === unit.name && net === null}
                              onClick={() => chooseUnit(unit.name, null)}
                              title={unit.lad ? '程序.lad 的整块正文' : 'pous 的整个 POU'}
                            >
                              <span className="pdv-unitname">{unit.name}</span>
                            </button>
                          </div>
                          {open
                            ? unit.nets.map(number => (
                              <button
                                type="button"
                                key={number}
                                className="pdv-unit pdv-unitnet"
                                aria-current={unitName === unit.name && net === number}
                                onClick={() => chooseUnit(unit.name, number)}
                              >
                                <span className="pdv-unitname">Network {number}</span>
                              </button>
                            ))
                            : null}
                        </div>
                      )
                    }))}
              </div>
            </section>

            <div
              className="pdv-split"
              role="separator"
              aria-orientation="horizontal"
              title="拖动调整块清单高度"
              onPointerDown={startSplit}
            />

            <section className="pdv-panel pdv-body">
              <div className="pdv-bodyhead">
                <span className="pdv-bodytitle" title={body === null ? '' : body.title}>
                  {body === null ? '选一个块' : body.title}
                </span>
                {body !== null && body.truncated ? <span className="pdv-tag">已截断</span> : null}
              </div>
              <QuotePeek sessionId={sessionId} summary={`程序速览 · ${projectName}`}>
                <div className="pdv-codebox" ref={codeRef}>
                  {body === null
                    ? <div className="pdv-empty">上面选一个块或网络，这里出正文。</div>
                    : (lines.length === 0
                      ? <div className="pdv-empty">这一段没有正文。</div>
                      : lines.map((line, index) => (
                        <CodeRow
                          key={index}
                          line={line}
                          number={index + 1}
                          source={body.source}
                        />
                      )))}
                </div>
              </QuotePeek>
            </section>
          </>
        )}

      {pickerOpen
        ? (
          <div className="pdv-sheet">
            <div className="pdv-sheethead">
              <span className="pdv-label">打开工程</span>
              <input
                className="pdv-filter"
                value={candidateFilter}
                placeholder="筛工程名"
                onChange={(event) => setCandidateFilter(event.target.value)}
              />
              <button type="button" className="pdv-btn" onClick={() => setPickerOpen(false)} title="关闭（Esc）">
                关闭
              </button>
            </div>
            <div className="pdv-sheetbody">
              {decodeError !== null ? <div className="pdv-error">{decodeError}</div> : null}
              {decoding ? <div className="pdv-empty">解码中，几秒就好…</div> : null}
              {!decoding && decodeError === null && candidates.length === 0
                ? <div className="pdv-empty">工作区里没找到 .project / .dvp</div>
                : null}
              {!decoding
                ? shownCandidates.map(candidate => (
                  <button
                    type="button"
                    key={candidate.rel}
                    className="pdv-unit"
                    data-depth="2"
                    title={candidate.rel}
                    onClick={() => { void pickProject(candidate.rel) }}
                  >
                    <span className="pdv-unitname">{candidate.name}</span>
                    <span className="pdv-candpath">{candidate.rel}</span>
                  </button>
                ))
                : null}
            </div>
          </div>
        )
        : null}
    </div>
  )
}

/**
 * 从文件资源地址里取会话 id：`dsh-resource://file/session/<sessionId>/<path>`。
 * @param {string | undefined} address - 资源地址。
 * @returns {string} 会话 id；取不到给空串。
 */
function sessionIdFromAddress(address) {
  const matched = /^dsh-resource:\/\/file\/session\/([^/]+)\//.exec(typeof address === 'string' ? address : '')
  if (matched === null) return ''
  try {
    return decodeURIComponent(matched[1])
  } catch (_badEncoded) {
    return matched[1]
  }
}

/**
 * 文件页里的工程文件：就地解码并显示速览，顶掉「此文件类型不支持预览」。
 * @param {object} props - 文档正文座位注入的 props（resourceAddress / useResource / sessionId）。
 * @returns {object} 页面。
 */
function PlcDocPreview(props) {
  const meta = typeof props.useResource === 'function' ? props.useResource(props.resourceAddress) : undefined
  const absolutePath = meta !== undefined && meta !== null && meta.value !== undefined && meta.value !== null
    ? meta.value.absolutePath
    : undefined
  const sessionId = typeof props.sessionId === 'string' && props.sessionId !== ''
    ? props.sessionId
    : sessionIdFromAddress(props.resourceAddress)
  const [phase, setPhase] = useState('wait')
  const [text, setText] = useState('')
  const [outLabel, setOutLabel] = useState('')
  const [error, setError] = useState(null)
  const ranRef = useRef('')

  const run = useCallback(async (force) => {
    if (absolutePath === undefined || sessionId === '') return
    ranRef.current = absolutePath
    setPhase('decoding')
    setError(null)
    try {
      const res = await fetch(apiPath('/decode', {
        sessionId,
        abs: absolutePath,
        force: force === true ? '1' : '',
      }), { method: 'POST', headers: { accept: 'application/json' } })
      const data = await res.json().catch(() => null)
      if (!res.ok || data === null || data.ok === false) throw new Error((data && data.error) || `HTTP ${res.status}`)
      setOutLabel(typeof data.outLabel === 'string' ? data.outLabel : '')
      if (typeof data.speedView !== 'string' || data.speedView === '') {
        setText('')
        setPhase('ready')
        return
      }
      const doc = await fetch(apiPath('/doc', { sessionId, path: data.speedView }))
      if (!doc.ok) throw new Error(`速览读取失败：HTTP ${doc.status}`)
      setText(await doc.text())
      setPhase('ready')
    } catch (failure) {
      setPhase('error')
      setError(String((failure && failure.message) || failure))
    }
  }, [absolutePath, sessionId])

  useEffect(() => {
    if (absolutePath === undefined) return
    if (ranRef.current === absolutePath) return
    void run(false)
  }, [absolutePath, run])

  if (absolutePath === undefined) {
    return <div style={{ padding: 16, font: '13px/1.6 system-ui, sans-serif', opacity: 0.7 }}>正在读工程路径…</div>
  }
  const fileName = absolutePath.split(/[\\/]/).pop()
  const isDvp = absolutePath.toLowerCase().endsWith('.dvp')
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div style={{
        flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)', font: '12px/1.5 system-ui, sans-serif',
      }}>
        <strong style={{ flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fileName}</strong>
        <span style={{ flex: '0 0 auto', opacity: 0.65 }}>{phase === 'decoding' ? '解码中，几秒就好…' : outLabel}</span>
        <button
          type="button"
          onClick={() => { void run(true) }}
          style={{
            flex: '0 0 auto', height: 24, padding: '0 9px', borderRadius: 6, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
            color: 'inherit', font: 'inherit', fontSize: 11,
          }}
        >重新解码</button>
      </div>
      {error !== null
        ? <div style={{ margin: '8px 10px', color: 'var(--dsw-alias-state-error-primary, #d1242f)', fontSize: 12 }}>{error}</div>
        : null}
      {text !== ''
        ? <QuotePeek sessionId={sessionId} summary={`PLC 程序速览 · ${fileName}`}>
          <pre
            style={{
              flex: '1 1 auto', margin: 0, padding: '10px 12px', overflow: 'auto', whiteSpace: 'pre', tabSize: 4,
              fontFamily: 'Consolas,"Cascadia Mono","Microsoft YaHei Mono",monospace',
              fontSize: 11, lineHeight: 1.25, userSelect: 'text',
            }}
            dangerouslySetInnerHTML={{ __html: isDvp ? annotationsToHtml(text) : escapeHtml(text) }}
          />
        </QuotePeek>
        : null}
      {text === '' && phase !== 'decoding' && error === null
        ? <div style={{ padding: 14, fontSize: 12, opacity: 0.7 }}>这份工程还没有速览正文。</div>
        : null}
    </div>
  )
}

/**
 * 程序速览.plc.md 的文档正文：等宽整段显示，台达那份的批注染橙红。
 * @param {object} props - 文档正文座位注入的 props（content 是文档所有者读到的文本）。
 * @returns {object} 页面。
 */
function PlcSpeedDoc(props) {
  const text = props.content !== undefined && props.content !== null && props.content.kind === 'text'
    ? props.content.text
    : ''
  const firstLine = text.split('\n', 1)[0]
  const isDvp = /\.dvp\b/i.test(firstLine)
  const sessionId = typeof props.sessionId === 'string' && props.sessionId !== ''
    ? props.sessionId
    : sessionIdFromAddress(props.resourceAddress)
  const title = firstLine.replace(/^#+\s*/, '').trim()
  return (
    <QuotePeek sessionId={sessionId} summary={title === '' ? '程序速览' : title}>
      <pre
        style={{
          margin: 0, padding: '10px 12px', height: '100%', boxSizing: 'border-box', overflow: 'auto',
          whiteSpace: 'pre', tabSize: 4,
          fontFamily: 'Consolas,"Cascadia Mono","Microsoft YaHei Mono",monospace',
          fontSize: 11, lineHeight: 1.25, userSelect: 'text',
        }}
        dangerouslySetInnerHTML={{ __html: isDvp ? annotationsToHtml(text) : escapeHtml(text) }}
      />
    </QuotePeek>
  )
}

/**
 * 客户端插件体：登记标签类型、正文槽位与文件预览。标签类型不登记新建面板入口，
 * 这一页由自动打开带出来（工具用过工程后自动开页，或点开 .dvp 时接管）。
 * @param {object} ctx - 客户端上下文（含 slots、sidebarRightTabs、sidebarRight）。
 * @returns {void}
 */
export function apply(ctx) {
  rootContext = ctx
  const right = ctx.sidebarRight
  const tabs = ctx.sidebarRightTabs

  /** 所有注销动作：卸载时按此顺序收。 */
  const disposers = []

  /**
   * 关掉本插件开出来的页（只认自己的 kind），别人的不动。
   * @returns {void}
   */
  const closeOwnTabs = () => {
    let items
    try {
      items = right.openTabs.getSnapshot()
    } catch (_unavailable) {
      return
    }
    for (const entry of items) {
      if (entry.kind !== KIND) continue
      try {
        if (typeof right.closeIn === 'function') right.closeIn(entry.sessionId, entry.tabId)
        else right.close(entry.tabId)
      } catch (_ignored) {
        /* 这个会话的表已经被收走，本来就没有可关的 */
      }
    }
  }

  ctx.effect(() => {
    // 一：标签类型。不登记 guide 入口，右栏新建面板里不出这一页的卡片；
    //     不认领任何文件后缀——点开工程文件不会直接触发本页。
    const disposeType = tabs.register({
      id: TAB_ID,
      kind: KIND,
      priority: 'extension',
      title: () => TAB_TITLE,
    })
    if (typeof disposeType === 'function') disposers.push(disposeType)

    // 二：正文。槽位自带 useTabInfo 注入，body 里能读到 tab.visible / navigation。
    const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: TAB_ID,
      // mountedOf 是 sessionId 的退路：槽位没给会话 id 时按「当前在屏会话」取工作区。
      inject: () => ({
        mountedOf: () => {
          try {
            return right.mounted.getSnapshot()
          } catch (_unavailable) {
            return undefined
          }
        },
      }),
    }, PlcDiffView))
    if (typeof disposeBody === 'function') disposers.push(disposeBody)

    // 三：文件页里点开的 .dvp / .project 直接当速览页用，顶掉「此文件类型不支持预览」。
    /**
     * 取文档渲染注册表：注入的服务优先，取不到再问一次服务表。
     * @param {object} [scope] - 带该服务的上下文。
     * @returns {object | undefined} 注册表。
     */
    const previewsOf = (scope) => {
      const direct = scope === undefined || scope === null ? undefined : scope.documentPreviews
      if (direct !== undefined && direct !== null && typeof direct.register === 'function') return direct
      try {
        return typeof ctx.get === 'function' ? ctx.get('documentPreviews') : undefined
      } catch (_missing) {
        return undefined
      }
    }
    const registerPreview = () => {
      try {
        const previews = previewsOf()
        if (!previews || typeof previews.register !== 'function') return false
        previews.register({
          id: PREVIEW_ID,
          extensions: ['dvp'],
          binaryExtensions: ['dvp'],
          priority: 'extension',
          title: () => 'PLC 程序速览',
          loading: 'bytes-complete',
          wrap: false,
        })
        return true
      } catch (error) {
        // 已经注册过（热重载）也算成功，不再重试。
        return /duplicate/i.test(String((error && error.message) || error))
      }
    }
    // 三：文件页里点开 .dvp 时，由这一页当场解码并显示最新速览（2026-12-10 恢复）。
    //     预览只渲染在那个文件页签的内容区，不新开页签、不碰右栏。
    if (!registerPreview()) {
      // 服务比插件晚到时就等一等，注册上就停。
      let tries = 0
      const timer = setInterval(() => {
        tries += 1
        if (registerPreview() || tries > 600) clearInterval(timer)
      }, 500)
      disposers.push(() => clearInterval(timer))
    }
    const disposePreviewBody = ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
      { name: 'sidebar.right.tab.document', key: PREVIEW_ID },
      PlcDocPreview,
    ))
    if (typeof disposePreviewBody === 'function') disposers.push(disposePreviewBody)

    // 三点五：程序速览.plc.md 用等宽速览查看器打开（批注染橙红），普通 Markdown 仍归宿主。
    const registerSpeedDoc = () => {
      try {
        const previews = previewsOf()
        if (!previews || typeof previews.register !== 'function') return false
        previews.register({
          id: SPEED_DOC_ID,
          extensions: ['plc.md'],
          priority: 'extension',
          title: () => '程序速览',
          loading: 'text-pages',
          wrap: false,
        })
        return true
      } catch (error) {
        // 已经注册过（热重载）也算成功，不再重试。
        return /duplicate/i.test(String((error && error.message) || error))
      }
    }
    if (!registerSpeedDoc()) {
      let speedTries = 0
      const speedTimer = setInterval(() => {
        speedTries += 1
        if (registerSpeedDoc() || speedTries > 600) clearInterval(speedTimer)
      }, 500)
      disposers.push(() => clearInterval(speedTimer))
    }
    const disposeSpeedBody = ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
      { name: 'sidebar.right.tab.document', key: SPEED_DOC_ID },
      PlcSpeedDoc,
    ))
    if (typeof disposeSpeedBody === 'function') disposers.push(disposeSpeedBody)

    // 文档渲染服务晚于本插件挂上时，inject 一到就补注册，不等定时器。
    try {
      ctx.inject(['documentPreviews'], (scoped) => {
        if (previewsOf(scoped) === undefined) return
        registerPreview()
        registerSpeedDoc()
      })
    } catch (_noInject) {
      /* 没有 inject 支撑就靠上面的定时器 */
    }

    // 四：文件窗口里点开 .dvp 时接手——先让宿主把工程解了、速览生成出来，
    //     再把本页开到同一会话、右栏展开，最后把那个预览页收掉。
    //     顺序照搬被合并掉的「程序速览」插件：解码成功才开页，失败就留着原页签。
    const adopted = new Set()
    const adoptProjects = () => {
      let items = []
      try {
        const raw = right.openTabs.getSnapshot()
        items = Array.isArray(raw) ? raw : []
      } catch (_unavailable) {
        return
      }
      for (const entry of items) {
        if (entry.kind === KIND) continue
        const rel = projectRelOfTab(entry.contentId)
        if (rel === undefined || adopted.has(rel)) continue
        adopted.add(rel)
        fetch(apiPath('/decode', { sessionId: entry.sessionId, path: rel }), { method: 'POST' })
          .then(response => response.json())
          .then((answer) => {
            if (answer === null || answer.ok !== true) {
              adopted.delete(rel)
              return
            }
            try {
              right.openTab(KIND, { params: { rel } })
              if (typeof right.closeIn === 'function') right.closeIn(entry.sessionId, entry.tabId)
              if (ctx.layout !== undefined && ctx.layout !== null && typeof ctx.layout.openRightbar === 'function') {
                ctx.layout.openRightbar(true, false)
              }
              if (typeof right.closeIn === 'function') right.closeIn(entry.sessionId, entry.tabId)
              if (ctx.layout !== undefined && ctx.layout !== null && typeof ctx.layout.openRightbar === 'function') {
                ctx.layout.openRightbar(true, false)
              }
            } catch (_notReady) {
              adopted.delete(rel)
            }
          })
          .catch(() => { adopted.delete(rel) })
      }
    }
    adoptProjects()
    const adoptTimer = setInterval(adoptProjects, 1200)
    disposers.push(() => clearInterval(adoptTimer))
    try {
      if (typeof right.openTabs.subscribe === 'function') {
        const stopAdopt = right.openTabs.subscribe(() => adoptProjects())
        if (typeof stopAdopt === 'function') disposers.push(stopAdopt)
      }
    } catch (_noSubscribe) {
      /* 没有订阅就只靠定时器 */
    }

    // 五：本会话第一次真正用到程序时，宿主会留一条「速览已就绪」通知。
    //     只在自己这一页上开一次；用户关掉后按会话记住，本会话不再自动弹。
    //     通知只代表现成速览存在，不触发解码。
    const noticeKey = (sessionId, suffix) => `dsh-plc-decode:${suffix}:${sessionId}`
    const dismissedNow = new Set()
    const openedNow = new Set()
    const flagRead = (key) => {
      if (dismissedNow.has(key) || openedNow.has(key)) return true
      try {
        return window.sessionStorage.getItem(key) === '1'
      } catch (_noStorage) {
        return false
      }
    }
    const flagWrite = (key) => {
      if (key.includes(':speedview-dismissed:')) dismissedNow.add(key)
      if (key.includes(':speedview-opened:')) openedNow.add(key)
      try {
        window.sessionStorage.setItem(key, '1')
      } catch (_noStorage) {
        /* 没存储就只在本次页面生命周期里记住 */
      }
    }
    const previousOwnTabs = new Map()
    const trackOwnTabs = () => {
      let items = []
      try {
        const raw = right.openTabs.getSnapshot()
        items = Array.isArray(raw) ? raw : []
      } catch (_unavailable) {
        return
      }
      const now = new Map()
      for (const entry of items) {
        if (entry === undefined || entry.kind !== KIND || typeof entry.tabId !== 'string') continue
        if (typeof entry.sessionId === 'string' && entry.sessionId !== '') now.set(entry.tabId, entry.sessionId)
      }
      for (const [tabId, sessionId] of previousOwnTabs) {
        if (now.has(tabId)) continue
        flagWrite(noticeKey(sessionId, 'speedview-dismissed'))
      }
      previousOwnTabs.clear()
      for (const [tabId, sessionId] of now) previousOwnTabs.set(tabId, sessionId)
    }
    let autoOpening = false
    const openReady = async () => {
      if (autoOpening) return
      let sessionId
      try {
        sessionId = right.mounted.getSnapshot()
      } catch (_unavailable) {
        return
      }
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (flagRead(noticeKey(sessionId, 'speedview-dismissed'))) return
      if (flagRead(noticeKey(sessionId, 'speedview-opened'))) return
      autoOpening = true
      try {
        const answer = await getJson('/auto-open', { sessionId })
        const item = answer === null || answer === undefined ? null : answer.item
        if (item === null || item === undefined || typeof item.rel !== 'string') return
        if (flagRead(noticeKey(sessionId, 'speedview-dismissed'))) return
        if (flagRead(noticeKey(sessionId, 'speedview-opened'))) return
        let still = []
        try {
          const raw = right.openTabs.getSnapshot()
          still = Array.isArray(raw) ? raw : []
        } catch (_unavailable) {
          return
        }
        const hasOwn = still.some(entry => entry.kind === KIND && entry.sessionId === sessionId)
        if (hasOwn) {
          flagWrite(noticeKey(sessionId, 'speedview-opened'))
        } else {
          right.openTab(KIND, { params: { rel: item.rel, autoOpen: '1' } })
          flagWrite(noticeKey(sessionId, 'speedview-opened'))
        }
        if (ctx.layout !== undefined && ctx.layout !== null && typeof ctx.layout.openRightbar === 'function') {
          ctx.layout.openRightbar(true, false)
        }
      } catch (_notReady) {
        /* 路由没挂上 / 页签系统未就绪：下一轮再看，不打扰 */
      } finally {
        autoOpening = false
      }
    }
    const noticeTimer = setInterval(() => {
      trackOwnTabs()
      void openReady()
    }, 1200)
    disposers.push(() => clearInterval(noticeTimer))
    trackOwnTabs()
    void openReady()

    return () => {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try {
          dispose()
        } catch (_ignored) {
          /* 槽位 / 类型已经随宿主一起收了 */
        }
      }
      closeOwnTabs()
    }
  }, 'plc-diff-view: tab type and body')
}
