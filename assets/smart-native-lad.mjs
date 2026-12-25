// smart-native-lad.mjs —— 西门子 S7-200 SMART .smart：以「原生 LAD 单元」为准的拓扑解析与文字梯形图
//
// 为什么单独有这一件：
//   · 旧 smart-lad.mjs 抽的是编译侧指令记录，遇到并联/多分支会把栈关系摊平，甚至带出残项；
//   · .smart 的每个 LAD 网络同时存有原生单元：行列位置、单元类型、常开/常闭/边沿、线圈、盒实参、
//     右侧竖线标记。这里直接读这一层，按行列重画；不推算、不猜栈。
//   · 只支持已由项目内 smart-lad-codec.mjs 证实的 LAD 容器（POU version=8、block_version=0x000d）。
//     不支持的块/版本不降级画图，由调用方明确标「未校验」。
//
// 对外的三种取用：
//   inspectSmartNative(file)       → { ok, pous, symByName, symByAddr, reason? }
//   renderSmartLadder(file, opts)  → { ok, text, blocks, networks, issues }
//   renderNetwork(net, ctx)        → { text, legend, issues }
// 另外导出 buildSmartNativeArtifacts(file)，一次给出解码归档用的文字梯形图程序与索引指令流。

import fs from 'node:fs'
import zlib from 'node:zlib'
import { listPous } from './siemens-smart/smart-lad-codec.mjs'

// ───────────────────────── 基础：宽度、地址、区码 ─────────────────────────

/** 终端显示宽度：CJK/全角按 2 列，其余按 1 列。 */
export function displayWidth(s) {
  let n = 0
  for (const ch of String(s ?? '')) {
    const c = ch.codePointAt(0)
    const wide = (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) || c >= 0x20000
    n += wide ? 2 : 1
  }
  return n
}

const textDecoder = new TextDecoder('gb18030')
/** codec 把符号原文按 latin1 交给上层；含高位字节时还原为 GBK 文本。 */
function decodeGbkish(s) {
  const t = String(s ?? '')
  return /[\x80-\xff]/.test(t) ? textDecoder.decode(Buffer.from(t, 'latin1')) : t
}
function cleanLabel(s) { return decodeGbkish(s).replace(/\0+$/, '').trim() }

const ADDR_NAME = /^(?:SM|I|Q|M|V|S)(?:[XBWDL])?\d+(?:\.\d+)?$|^[TC]\d+$|^H[CX]\d+$|^A[C]?\d+$|^L(?:[XBWDL])?\d+(?:\.\d+)?$/i

const BIT_AREAS = { 1: 'I', 2: 'Q', 16: 'V', 32: 'M' }
const WIDTH_SUFFIX = { 2: 'B', 4: 'W', 8: 'D' }

/** 原生地址引用 → 西门子写法（位区用 字节.位，其余用类型+宽度+编号）。 */
export function formatNativeAddress(argType, unnamed16, width, offset) {
  const off = Number(offset) >>> 0
  if (argType === 64) return `T${off}`
  if (argType === 128) return `C${off}`
  if (argType === 0) {
    if (unnamed16 === 2) return `SM${off >> 3}.${off & 7}`
    if (unnamed16 === 32) {
      if (width === 1) return `L${off >> 3}.${off & 7}`
      return `L${WIDTH_SUFFIX[width] || '?'}${off}`
    }
    if (unnamed16 === 1 && width === 8) return `HC${off}`
    return null
  }
  const area = BIT_AREAS[argType]
  if (!area) return null
  if (width === 1) return `${area}${off >> 3}.${off & 7}`
  return `${area}${WIDTH_SUFFIX[width] || '?'}${off}`
}

// ───────────────────────── 读原生文档与符号表 ─────────────────────────

const TY = { 1: 'bit', 2: 'byte', 4: 'word', 8: 'dword' }
const AREA = { 1: 'I', 2: 'Q', 0x10: 'V', 0x20: 'M', 0x40: 'T', 0x80: 'C', 0x100: 'HC', 0x200: 'SM', 0x1000: 'AC', 0x2000: 'L' }
function oldAddrOf(t, area, v) {
  const a = AREA[area]
  if (a === 'HC') return 'HC' + v
  if (a === 'AC') return 'AC' + v
  if (t === 1) return (area === 0x40 || area === 0x80) ? a + v : a + (v >> 3) + '.' + (v & 7)
  return a + ({ 2: 'B', 4: 'W', 8: 'D' })[t] + v
}

/** 从工程正文取符号表：名字 → 地址、地址 → 名字（与旧 smart-lad 同一取法，口径一致）。 */
function readSymbols(d) {
  const symByName = new Map()
  for (let i = 0; i < d.length - 24; i++) {
    if (d[i] !== 2 || d[i + 1] !== 0) continue
    const ln = d.readUInt16LE(i + 2)
    if (ln > 0 && ln < 40 && i + 17 + ln < d.length && d[i + 4 + ln] === 0 && d[i + 5 + ln] === 1 && d[i + 6 + ln] === 2 && d[i + 7 + ln] === 0) {
      const t = d[i + 8 + ln]
      if (TY[t] && AREA[d.readUInt32LE(i + 9 + ln)]) {
        const n = textDecoder.decode(d.subarray(i + 4, i + 4 + ln)).replace(/\0+$/, '')
        if (n && !symByName.has(n)) symByName.set(n, oldAddrOf(t, d.readUInt32LE(i + 9 + ln), d.readUInt32LE(i + 13 + ln)))
      }
      i += 17 + ln
    }
  }
  const symByAddr = new Map()
  for (const [n, a] of symByName) if (!symByAddr.has(a)) symByAddr.set(a, n)
  return { symByName, symByAddr }
}

/**
 * 读 .smart 的原生 LAD 结构（只读）。不支持的版本/损坏时 ok=false 并带原因，不抛假数据。
 * @returns {{ok:boolean, pous?:Array, symByName?:Map, symByAddr?:Map, reason?:string}}
 */
export function inspectSmartNative(file) {
  try {
    const buf = fs.readFileSync(file)
    if (buf.length < 0x74 || buf.readUInt32LE(0) !== 0x00334853) return { ok: false, reason: '不是 SH3 头的西门子 .smart 工程' }
    const docLen = buf.readUInt32LE(0x6c)
    const d = zlib.inflateSync(buf.subarray(0x70, 0x70 + docLen + 4096)).subarray(0, docLen)
    const pous = listPous(d).sort((a, b) => a.start - b.start)
    if (!pous.length) return { ok: false, reason: '工程正文里没有可识别的原生 LAD POU（可能版本不支持）' }
    const { symByName, symByAddr } = readSymbols(d)
    return { ok: true, pous, symByName, symByAddr }
  } catch (e) {
    return { ok: false, reason: `原生 LAD 读取失败：${e?.message || e}` }
  }
}

// ───────────────────────── 实参 → 文字 ─────────────────────────

function signedFromUnsigned(v, memWidth) {
  const n = Number(v) >>> 0
  if (memWidth === 2) return (n & 0x8000) ? n - 0x10000 : n
  return n | 0
}

/** 单元实参值 → { text, addr?, symbol? }。不认识的形态返回 null 由调用方标未校验。 */
function formatValue(v, ctx) {
  if (!v) return null
  if (v.tokenForm === 1 && v.valueStr !== undefined) {
    const name = cleanLabel(v.valueStr)
    if (!name) return null
    if (ctx.symByName.has(name)) {
      const addr = ctx.symByName.get(name)
      return { text: addr, addr, symbol: name }
    }
    if (ADDR_NAME.test(name)) return { text: name }
    // 局部形参名等：原样保留（不是地址，不冒充地址）
    return { text: name }
  }
  if (v.tokenForm === 1 && v.valueInt !== undefined) {
    let n = v.valueInt >>> 0
    if (v.tokenType === 2) n = signedFromUnsigned(n, v.memWidth)
    return { text: String(n) }
  }
  if (v.tokenForm === 1 && v.valueFloat !== undefined) {
    return { text: String(Number(v.valueFloat.toFixed(6))) }
  }
  if (v.tokenForm === 2 && v.offset !== undefined) {
    const addr = formatNativeAddress(v.argType, v.unnamed16, v.memWidth, v.offset)
    if (!addr) return null
    const symbol = ctx.symByAddr.get(addr)
    return { text: addr, addr, symbol: symbol || undefined }
  }
  return null
}

function readArgs(cell, ctx, notes) {
  const out = []
  for (const a of cell.arg || []) {
    if (a.index === 0xffff || !a.value) continue
    const f = formatValue(a.value, ctx)
    if (!f) { notes.push(`r${cell.row}c${cell.col} 实参#${a.index} 形态不认识`); continue }
    if (f.addr && f.symbol) notes.legend.set(f.addr, f.symbol)
    out.push(f)
  }
  return out
}

// ───────────────────────── 单元 → 词与极性 ─────────────────────────

const PIN_WORDS = new Set(['EN', 'ENO', 'IN', 'OUT', 'IN1', 'IN2', 'OUT1', 'OUT2', 'PT', 'N', 'CU', 'R', 'PV', 'CV', 'ET', 'Q', 'START', 'DONE', 'ERROR'])
const BOX_NAME = {
  150: 'READ_RTC', 270: 'B_I', 271: 'I_B', 272: 'I_DI', 275: 'BCD_I', 310: 'CTU', 313: 'HDEF', 314: 'HSC',
  346: 'ADD_DI', 348: 'SUB_DI', 350: 'MUL_I', 351: 'MUL_DI', 354: 'DIV_DI', 356: 'INC_W', 357: 'INC_DW', 365: 'ENI',
  385: 'WAND_DW', 415: 'MOV_B', 416: 'MOV_W', 417: 'MOV_DW', 472: 'SHL_DW', 500: 'TON',
}

function labelPairs(cell) {
  return (cell.labelLR || []).map(l => ({ l: cleanLabel(l.labelL), r: cleanLabel(l.labelR) }))
}

function boxMnemonic(cell) {
  if (cell.cellType === 1001) {
    const first = labelPairs(cell).flatMap(x => [x.l, x.r]).find(Boolean)
    return { mnemonic: first ? `CALL ${first}` : 'CALL', call: true, name: first || '' }
  }
  if (BOX_NAME[cell.cellType]) return { mnemonic: BOX_NAME[cell.cellType], call: false }
  const pairs = labelPairs(cell)
  for (const x of pairs) {
    for (const s of [x.l, x.r]) if (s && !PIN_WORDS.has(s.toUpperCase()) && /^[A-Z][A-Z0-9_]*$/i.test(s)) return { mnemonic: s, call: false }
  }
  return { mnemonic: `?指令类型${cell.cellType}`, call: false }
}

/**
 * 把单个单元译成「字」（只给内容，不含列宽/导线）。
 * 返回 { kind, op, token, legend, notes } 或 null（导线/占位）。
 */
function describeCell(cell, ctx, notes) {
  const t = cell.cellType, sub = cell.cellSubtype
  if (t === 0) {
    if (sub === 0 || sub === 7) return null
    notes.issues.push(`r${cell.row}c${cell.col} 未识别的 0/${sub} 单元`)
    return null
  }
  if (t === 1 && sub === 5) return null

  // 常开/常闭/边沿触点
  if (sub === 3) {
    const args = readArgs(cell, ctx, notes)
    if (t === 20 || t === 21) {
      if (!args.length) { notes.issues.push(`r${cell.row}c${cell.col} 触点缺操作数`); return null }
      const op = args[0].text
      const nc = t === 21
      return { kind: 'contact', op: nc ? `/${op}` : op, token: `─┤${nc ? '/' : ''}${op} ├─` }
    }
    if (t === 25) return { kind: 'edge', op: 'P', token: '─┤P├─' }
    if (t === 26) return { kind: 'edge', op: 'N', token: '─┤N├─' }
    // 比较触点：标注形如 >=I / ==D，操作数内联
    const pairs = labelPairs(cell)
    const mnem = pairs.map(x => x.l).find(x => /^(==|<>|>=|<=|>|<)/.test(x)) || pairs.map(x => x.l).find(Boolean) || `?比较${t}`
    if (!args.length) { notes.issues.push(`r${cell.row}c${cell.col} 比较触点缺操作数`); return null }
    const body = args.length > 1 ? `${args[0].text}, ${args[1].text}` : args[0].text
    return { kind: 'compare', op: mnem, token: `─┤${mnem} ${body}├─` }
  }

  // 无实参的独立指令（如 ENI，原生里也记在 sub=4，但不是线圈）
  if (t === 365) return { kind: 'box', op: 'ENI', token: '─[ENI]─' }

  // 线圈：= / S / R
  if (sub === 4) {
    const args = readArgs(cell, ctx, notes)
    if (!args.length) { notes.issues.push(`r${cell.row}c${cell.col} 线圈缺地址`); return null }
    const addr = args[0].text
    if (t === 27) return { kind: 'coil', op: '=', token: `─( ${addr} )─` }
    if (t === 29 || t === 32) {
      const op = t === 29 ? 'S' : 'R'
      return { kind: 'coil', op, token: `─( ${op} ${addr} )─` }
    }
    notes.issues.push(`r${cell.row}c${cell.col} 未识别的线圈类型 ${t}`)
    return null
  }

  // 指令盒：只画 top 单元（sub=1）；bottom（sub=2）是同一盒的占位尾行
  if (sub === 1) {
    const { mnemonic, call } = boxMnemonic(cell)
    if (/^\?/.test(mnemonic)) { notes.issues.push(`r${cell.row}c${cell.col} 未识别的指令盒类型 ${t}`); return null }
    const args = readArgs(cell, ctx, notes)
    if (call) {
      // 调用盒：参数表若只是 EN/形参占位，用标注里的形参名也可读；这里保留实际带值的实参
      const vals = args.filter(a => !PIN_WORDS.has(a.text.toUpperCase())).map(a => a.text)
      const uniq = vals.filter((x, i) => i === 0 || x !== vals[i - 1])
      const tokenArgs = uniq.length ? ` ${uniq.join(', ')}` : ''
      return { kind: 'box', op: mnemonic, token: `─[${mnemonic}${tokenArgs}]─`, call: true }
    }
    const texts = args.map(a => a.text)
    // INC/DEC 等 IN 与 OUT 同址，原生实参表里会重复同一地址；显示去重，只省重复不丢实参
    const shown = texts.filter((x, i) => i === 0 || x !== texts[i - 1])
    const body = shown.length ? ` ${shown.join(', ')}` : ''
    return { kind: 'box', op: mnemonic, token: `─[${mnemonic}${body}]─` }
  }
  if (sub === 2) return null // 盒尾
  notes.issues.push(`r${cell.row}c${cell.col} 未识别的单元 ${t}/${sub}`)
  return null
}

// ───────────────────────── 画布：按显示列放置，宽字符不破坏对齐 ─────────────────────────

function createCanvas(rows, cols) {
  const grid = Array.from({ length: rows }, () => Array(cols).fill(' '))
  return {
    grid,
    put(r, c, str) {
      let x = c
      for (const ch of String(str)) {
        if (x >= cols) break
        grid[r][x] = ch
        const w = displayWidth(ch)
        if (w === 2 && x + 1 < cols) grid[r][x + 1] = '' // 宽字符占位：join 后正好占 2 列
        x += w
      }
    },
    putChar(r, c, ch) { if (c >= 0 && c < cols) grid[r][c] = ch },
    line(r) { return grid[r].join('').replace(/\s+$/, '') },
  }
}

/** 供电连通点用的制图字符：L/R/U/D 四个方向哪些有导线。 */
function junction(L, R, U, D) {
  const key = `${L ? 1 : 0}${R ? 1 : 0}${U ? 1 : 0}${D ? 1 : 0}`
  return ({
    '1101': '┬', '1110': '┴', '1111': '┼', '0111': '├', '0110': '└', '0101': '┌',
    '1011': '┤', '1010': '┘', '1001': '┐', '0011': '│', '1100': '─',
  })[key] || '│'
}

// ───────────────────────── 单个网络 → 文字梯形图 ─────────────────────────

/**
 * 画一个原生 LAD 网络。
 * @param {object} net - codec 读出的网络对象（含 index、ladCell）
 * @param {object} ctx - { symByName, symByAddr, blockName }
 * @returns {{ number:number, text:string, legend:Array<[string,string]>, issues:string[] }}
 */
export function renderNativeNetwork(net, ctx) {
  const number = net.index + 1
  const issues = []
  const legend = new Map()
  const notes = { issues, legend }
  const cells = net.ladCell || []

  // 1) 描述每个单元：有字的落 token；wire 只记占位；竖线记录在「该列右边界」
  const tokens = []
  const wireColsByRow = new Map()
  const vlines = new Map() // col → Set(row)
  // 库/功能块调用在原生网格里可能占多行：头单元 flag=2（带实参），后面还有 flag=0 的引脚续行（type=1001/sub=1）。
  // 普通 CALL 的单元 flag=2306；有些功能盒调用每个调用各有一个 flag=2 头＋若干 sub=2 引脚尾行。两类可直接内联成
  // 「[CALL 名称 实参…]」；只有出现 flag=0 的引脚续行（多行库调用盒）才标未校验，
  // 因为续行上的条件触点属于该盒的引脚输入，摊成独立 CALL 会失真。
  const pinRow = cells.find(c => c.cellType === 1001 && c.cellSubtype === 1 && c.cellFlags === 0)
  if (pinRow) issues.push(`r${pinRow.row}c${pinRow.col} 的多行库调用盒（含引脚续行）文字图暂未支持`)
  if (issues.length) return { number, text: `Network ${number}\n【未校验】${issues.join('；')}。该网络不出文字图。\n`, legend: [], issues }
  for (const c of cells) {
    if (c.verticalLinesRightSide > 0) {
      if (!vlines.has(c.col)) vlines.set(c.col, new Set())
      vlines.get(c.col).add(c.row)
    }
    if (c.cellType === 1 && c.cellSubtype === 5) {
      if (!wireColsByRow.has(c.row)) wireColsByRow.set(c.row, new Set())
      wireColsByRow.get(c.row).add(c.col)
      continue
    }
    const d = describeCell(c, ctx, notes)
    if (d) tokens.push({ r: c.row, c: c.col, ...d })
  }
  if (issues.length) {
    return { number, text: `Network ${number}\n【未校验】原生 LAD 单元含未识别项：${issues.join('；')}\n`, legend: [], issues }
  }
  if (!tokens.length && wireColsByRow.size === 0) {
    return { number, text: `Network ${number}\n（空网络）\n`, legend: [], issues: [] }
  }

  // 2) 列宽：每个原生列取该列最长词；仅竖线经过的空列留 1 列
  const maxCol = Math.max(...tokens.map(t => t.c), ...wireColsByRow.values().flatMap(s => [...s]), ...vlines.keys())
  const maxRow = Math.max(...cells.map(c => c.row))
  const colW = Array.from({ length: maxCol + 1 }, () => 1)
  for (const t of tokens) colW[t.c] = Math.max(colW[t.c], displayWidth(t.token))
  const colX = []
  let cursor = 0
  for (let c = 0; c <= maxCol; c++) { colX.push(cursor); cursor += colW[c] + 1 }
  const boundary = c => colX[c] + colW[c]
  const totalCols = cursor + 1
  const canvas = createCanvas(maxRow + 1, totalCols)

  // 3) 每行横向导线：原生只把真正相连的单元排成连续列（触点/线圈/盒 + 实有的 1/5 横线单元），
  //    列与列之间空着的格不是线。按连续列切段分别铺横线，绝不跨空格把两条支路接起来。
  const runs = Array.from({ length: maxRow + 1 }, () => [])
  for (let r = 0; r <= maxRow; r++) {
    const cols = [...new Set(tokens.filter(t => t.r === r).map(t => t.c).concat([...wireColsByRow.get(r) || []]))].sort((a, b) => a - b)
    if (!cols.length) continue
    let s = cols[0], prev = cols[0]
    const flush = e => {
      runs[r].push([s, e])
      for (let x = colX[s]; x <= boundary(e); x++) canvas.putChar(r, x, '─')
    }
    for (let i = 1; i < cols.length; i++) {
      if (cols[i] === prev + 1) { prev = cols[i]; continue }
      flush(prev); s = cols[i]; prev = cols[i]
    }
    flush(prev)
  }
  for (const t of tokens) canvas.put(t.r, colX[t.c], t.token)

  // 4) 竖线：同一列右边界上连续的若干行成一段；每个经过点的字符按四向连通决定。
  //    L/R 只认该行实有的连续线段：段 [s,e] 让右边界 c∈[s,e] 向左连通、c∈[s-1,e-1] 向右连通。
  for (const [c, rowsSet] of vlines) {
    for (const r of rowsSet) {
      const up = rowsSet.has(r - 1), down = rowsSet.has(r + 1)
      const L = runs[r].some(([s, e]) => c >= s && c <= e)
      const R = runs[r].some(([s, e]) => c >= s - 1 && c < e)
      canvas.putChar(r, boundary(c), junction(L, R, up, down))
    }
  }

  // 5) 成文：网络头、图形、符号说明（中文只出现在图外说明行）
  const lines = [`Network ${number}`]
  for (let r = 0; r <= maxRow; r++) { const ln = canvas.line(r); if (ln.trim() !== '') lines.push(ln) }
  // readArgs 已把用到的符号写进 notes.legend；按地址排序输出，便于核对
  const legendArr = [...notes.legend.entries()].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }))
  if (legendArr.length) lines.push(`  符号：${legendArr.map(([a, s]) => `${a}=${s}`).join('  ')}`)
  return { number, text: lines.join('\n'), legend: legendArr, issues: [] }
}

// ───────────────────────── 对外：指定块/网络出图 ─────────────────────────

/**
 * 生成原生文字梯形图。block 不填＝全部已识别块；net 不填＝该块全部有单元的网络。
 * 任何不支持的版本/块/网络明确报错，不退回旧平铺序列。
 */
export function renderSmartLadder(file, opts = {}) {
  const abs = String(file || '').trim()
  if (!abs) return { ok: false, text: '参数 file 不能为空', issues: ['缺 file'] }
  const native = inspectSmartNative(abs)
  if (!native.ok) return { ok: false, text: `原生 LAD 拓扑未校验：${native.reason}`, issues: [native.reason] }
  const { pous, symByName, symByAddr } = native
  const wantBlock = opts.block ? String(opts.block).trim() : ''
  const wantNet = opts.net !== undefined && opts.net !== null && String(opts.net).trim() !== '' ? Number(String(opts.net).trim()) : null
  if (wantNet !== null && (!Number.isInteger(wantNet) || wantNet < 1)) return { ok: false, text: `网络号无效：${opts.net}（从 1 起）`, issues: ['无效网络号'] }
  const picked = wantBlock ? pous.filter(p => p.name === wantBlock) : pous
  if (wantBlock && !picked.length) {
    return { ok: false, text: `原生 LAD 未能读取块「${wantBlock}」（该块可能是库块或版本不支持，拓扑未校验，不出图）。当前原生可读：${pous.map(p => p.name).join('、')}`, issues: ['不支持的块'] }
  }
  if (!picked.length) return { ok: false, text: '工程正文里没有可识别的原生 LAD POU', issues: ['无 POU'] }

  const out = []
  const blocks = []
  let count = 0
  let matched = 0
  for (const p of picked) {
    const rendered = []
    for (const n of p.networks) {
      const no = n.index + 1
      if (wantNet !== null && no !== wantNet) continue
      matched++
      const r = renderNativeNetwork(n, { symByName, symByAddr, blockName: p.name })
      const empty = /^Network \d+\n（空网络）\n?$/.test(r.text)
      if (!wantNet && empty) continue // 整块出图时省去空网络；指名要看空网络仍如实标出
      rendered.push(r.text.trimEnd())
      if (!r.issues.length && !empty) count++
    }
    if (rendered.length) {
      blocks.push(p.name)
      out.push(`## ${p.name}`, '', rendered.join('\n\n'), '')
    }
  }
  if (wantNet !== null && !matched) {
    const max = Math.max(...pous.flatMap(p => p.networks.map(n => n.index + 1)))
    return { ok: false, text: `网络号 ${wantNet} 不在原生网络范围内${wantBlock ? `（块「${wantBlock}」）` : ''}；原生网络号从 1 起，最大 ${max}`, issues: ['网络号越界'] }
  }
  if (!out.length) return { ok: false, text: '没有可显示的原生 LAD 网络', issues: ['没有非空网络'] }
  const header = [
    opts.title ? String(opts.title).trim() : '西门子 .smart · 原生 LAD 文字梯形图',
    '读法：─┤addr├─ 常开 ｜ ─┤/addr├─ 常闭 ｜ ─┤P├─ 上升沿 ｜ ─┤N├─ 下降沿 ｜ ─┤助记符 操作数├─ 比较触点',
    '      ─( addr )─ 线圈 ｜ ─( S addr )─ 置位 ｜ ─( R addr )─ 复位 ｜ ─[指令 实参]─ 指令盒',
    '说明：按工程原生 LAD 单元的行列位置、触点类型、竖线标记与指令盒实参直接还原；网络号＝工程编号（从 1 起，空网络保留编号）。',
    '',
  ].join('\n')
  return { ok: true, text: header + out.join('\n') + '\n', blocks, count, matched }
}

// ───────────────────────── 解码归档：文字程序 + 索引指令流 ─────────────────────────

/** 把原生单元压成「地址读写索引用」的平铺指令行（不表达并联拓扑，只供索引统计）。 */
function flattenNetwork(net, ctx) {
  const notes = { issues: [], legend: new Map() }
  const lines = []
  for (const c of net.ladCell || []) {
    if (c.cellType === 0 || c.cellType === 1) continue
    if (c.cellSubtype === 2) continue
    const sub = c.cellSubtype
    if (sub === 3) {
      const args = readArgs(c, ctx, notes)
      if (c.cellType === 20 || c.cellType === 21) { if (args.length) lines.push(`LD ${args[0].text}`); continue }
      if (c.cellType === 25) { lines.push('EU'); continue }
      if (c.cellType === 26) { lines.push('ED'); continue }
      if (args.length) lines.push(`LD ${args.map(a => a.text).join(', ')}`)
      continue
    }
    if (sub === 4) {
      if (c.cellType === 365) { lines.push('ENI'); continue }
      const args = readArgs(c, ctx, notes)
      if (!args.length) continue
      const op = c.cellType === 27 ? '=' : c.cellType === 29 ? 'S' : c.cellType === 32 ? 'R' : null
      if (op) lines.push(`${op} ${args[0].text}`)
      continue
    }
    if (sub === 1) {
      // 多行库调用盒的引脚续行（flag=0）不是独立 CALL；索引流只保留盒头，不把引脚名当被调块
      if (c.cellType === 1001 && c.cellFlags === 0) continue
      const { mnemonic, call } = boxMnemonic(c)
      if (/^\?/.test(mnemonic)) continue
      if (call) { lines.push(mnemonic); continue }
      const args = readArgs(c, ctx, notes).map(a => a.text)
      const shown = args.filter((x, i) => i === 0 || x !== args[i - 1])
      lines.push(shown.length ? `${mnemonic} ${shown.join(', ')}` : mnemonic)
    }
  }
  return lines
}

/**
 * 解码归档一次取两件（都从原生单元派生）：
 *   ladText   —— 真正的文字梯形图程序（供 程序.lad / 程序速览 / 对话讲解）
 *   indexRows —— 块/网络/指令/操作数行（供 元素记录.tsv 与地址索引派生；不用于讲拓扑）
 *   verified / unsupported —— 已校验与未校验块名，供目录如实标注
 */
export function buildSmartNativeArtifacts(file) {
  const native = inspectSmartNative(file)
  if (!native.ok) return { ok: false, reason: native.reason, ladText: '', indexRows: [], verified: [], unsupported: [] }
  const { pous, symByName, symByAddr } = native
  const ctx = { symByName, symByAddr }
  const lad = [
    '# 西门子 .smart 原生 LAD 文字梯形图（只读自梯形图单元的行列、类型、竖线与盒实参；网络号＝工程编号）',
    '# 符号：─┤addr├─ 常开 ｜ ─┤/addr├─ 常闭 ｜ ─┤P├─ 上升沿 ｜ ─┤N├─ 下降沿 ｜ ─┤助记符 操作数├─ 比较触点 ｜ ─(S/R addr)─ 线圈/置位/复位 ｜ ─[指令 实参]─ 指令盒',
    '',
  ]
  const rows = []
  const verified = []
  const allIssues = []
  for (const p of pous) {
    const parts = []
    let netRows = 0
    for (const n of p.networks) {
      const no = n.index + 1
      const r = renderNativeNetwork(n, { ...ctx, blockName: p.name })
      // 地址索引只取单元的读写事实：即使该网络因多行库盒不出图，索引仍保留它的触点/线圈/其他盒
      for (const ln of flattenNetwork(n, { ...ctx, blockName: p.name })) {
        const m = /^(\S+)\s*(.*)$/.exec(ln)
        if (m) rows.push({ block: p.name, net: no, op: m[1], rest: m[2] || '' })
      }
      if (r.issues.length) { allIssues.push(`${p.name} Network ${no}: ${r.issues.join('；')}`); continue }
      const empty = /^Network \d+\n（空网络）\n?$/.test(r.text)
      if (empty) continue
      parts.push(r.text.trimEnd())
      netRows += 1
    }
    if (!netRows) continue
    verified.push({ name: p.name, networks: p.networks.length, nonEmpty: netRows })
    lad.push(`## ${p.name}`, '', parts.join('\n\n'), '')
  }
  return { ok: true, ladText: lad.join('\n') + '\n', indexRows: rows, verified, unsupported: [], issues: allIssues }
}

// ───────────────────────── 原生单元读/写判定（供 smart-ladder-elements 使用） ─────────────────────────

// 写出结果在最后一位实参的指令（MOV / 算术 / 转换 / 移位）。读 = 其余带地址的实参。
const NATIVE_RW_LAST = /^(MOV|ADD|SUB|MUL|DIV|INC|DEC|SHL|SHR|ROL|ROR|WAND|WOR|WXOR|B_I|I_B|BCD_I|I_BCD|I_DI|D_I|I_R|R_I|DI_R|R_D|ROUND|TRUNC|CEIL|FLOOR|NEG|ABS|SQRT|EXP|LN|LOG|SIN|COS|TAN|ATAN|SWAP|FILL)/i
// 定时器把第一个操作数（Txx）当写；时基/预置值是读。计数器引脚多，归入未判。

/** 多行库调用盒：按同列下方的引脚单元读出有序引脚表（左列标签=输入，右列标签=输出）。
 *  顺序：逐行、行内按列；调用实参的次序是「未接扳式触点的输入（按此顺序），再全部输出（按此顺序）」。 */
function callPinLayout(cells, head) {
  const inputs = [], outputs = []
  for (let r = head.row + 1; ; r++) {
    const c = cells.find(x => x.row === r && x.col === head.col && x.cellType === 1001 && (x.cellSubtype === 1 || x.cellSubtype === 2))
    if (!c) break
    for (const l of (c.labelLR || [])) {
      const L = cleanLabel(l.labelL), R = cleanLabel(l.labelR)
      if (L && !inputs.includes(L)) inputs.push(L)
      if (R && !outputs.includes(R)) outputs.push(R)
    }
  }
  return { inputs, outputs }
}

/** 多行库调用盒：哪些 BOOL 引脚由左侧触点在引脚行上直接驱动（如 MBUS_MSG.First、MBUS_CTRL.Mode）。 */
function callPinDrivenInputs(cells, head, ctx) {
  const out = new Map()
  for (const c of cells) {
    if (!(c.row > head.row && c.col === head.col && c.cellType === 1001 && c.cellSubtype === 1 && c.cellFlags === 0)) continue
    const name = cleanLabel((c.labelLR || []).map(l => l.labelL).find(Boolean))
    if (!name) continue
    const left = cells.filter(x => x.row === c.row && x.col < head.col && x.cellType !== 0 && x.cellType !== 1 && x.cellType !== 1001 && x.cellSubtype === 3).sort((a, b) => a.col - b.col)
    if (!left.length) continue
    const parts = []
    const notes = { issues: [], legend: new Map() }
    for (const x of left) {
      const d = describeCell(x, ctx, notes)
      if (!d) continue
      if (d.kind === 'edge') parts.push(d.op || '')
      else if (d.kind === 'compare') parts.push(String(d.token || d.op).replace(/^─┤|├─$/g, ''))
      else parts.push(d.op || '')
    }
    if (parts.length) out.set(name, parts.join(' → '))
  }
  return out
}

/**
 * 取一个多行库调用盒的全部连接实参：以原生引脚单元的标签与次序为准（不依赖工程里是否带库块定义）。
 * 实参顺序 = 未被引脚行左侧触点驱动的输入（按引脚表行序） + 全部输出（按引脚表行序）；
 * 接口表（工程自带库块时）只用来补参数类型，缺失时类型留空。引脚与实参数目对不上时不硬套名字。
 */
function callBoxInfo(cells, head, ctx, interfaces) {
  const mn = boxMnemonic(head)
  const name = String(mn.mnemonic || '').replace(/^CALL\s*/i, '').trim()
  const raw = readArgs(head, ctx, { issues: [], legend: new Map() })
  const { inputs, outputs } = callPinLayout(cells, head)
  const driven = callPinDrivenInputs(cells, head, ctx)
  const ib = (interfaces || []).find(b => b.name === name)
  const typeByName = new Map(((ib?.ifs) || []).filter(p => !/^(EN|ENO)$/i.test(p.name)).map(p => [p.name, p.type || '']))
  const rows = []
  let mapped = false
  if (inputs.length && inputs.length + outputs.length === raw.length + driven.size) {
    mapped = true
    let ai = 0
    for (const pin of inputs) {
      if (driven.has(pin)) rows.push({ pin, dir: '输入', type: typeByName.get(pin) || '', value: driven.get(pin), addr: '', source: '引脚触点' })
      else { const a = raw[ai++] || { text: '' }; rows.push({ pin, dir: '输入', type: typeByName.get(pin) || '', value: a.text, addr: a.addr || '', source: '引脚标签' }) }
    }
    if (ai === raw.length - outputs.length) {
      for (const pin of outputs) { const a = raw[ai++] || { text: '' }; rows.push({ pin, dir: '输出', type: typeByName.get(pin) || '', value: a.text, addr: a.addr || '', source: '引脚标签' }) }
    } else mapped = false
  }
  if (!mapped) {
    rows.length = 0
    for (const [pin, expr] of driven) rows.push({ pin, dir: '输入', type: '', value: expr, addr: '', source: '引脚触点' })
    raw.forEach((a, i) => rows.push({ pin: `实参#${i + 1}`, dir: '未定', type: '', value: a.text, addr: a.addr || '', source: inputs.length ? '未校验：引脚与实参数目不一致' : '未校验：没有引脚标签' }))
  }
  return { name, mapped, rows }
}

/**
 * 扫全工程多行库调用盒，返回每个调用的连接实参行（供 库调用实参.tsv 与读写判定用）。
 * @param {string} file - .smart 路径
 * @param {{interfaces?: Array}} opts - blockIfaces（名称 + ifs[{name,type}]）
 */
export function collectSmartCallArgs(file, opts = {}) {
  const nat = inspectSmartNative(file)
  if (!nat.ok) return { ok: false, reason: nat.reason, calls: [] }
  const ctx = { symByName: nat.symByName, symByAddr: nat.symByAddr }
  const calls = []
  for (const p of nat.pous) {
    for (const n of p.networks) {
      const cells = n.ladCell || []
      for (const c of cells) {
        if (!(c.cellType === 1001 && c.cellFlags !== 0)) continue
        const hasPin = cells.some(x => x.cellType === 1001 && x.cellSubtype === 1 && x.cellFlags === 0 && x.col === c.col && x.row > c.row)
        if (!hasPin) continue
        const info = callBoxInfo(cells, c, ctx, opts.interfaces || [])
        if (info.rows.length) calls.push({ block: p.name, net: n.index + 1, ...info })
      }
    }
  }
  return { ok: true, calls }
}

/**
 * 按原生 LAD 单元逐网络判定触点的读、线圈/指令盒 OUT 的写。
 * 与旧「元素描述串」扫描的区别：线圈、带 OUT 的指令盒不都在元素流里，必须从原生单元取；
 * 多行库调用盒的连接实参、未知指令只记「未判」，不冒充写。
 * @returns {{ok:boolean, blocks?:string[], occurrences?:Array, reason?:string}}
 */
export function analyzeSmartNativeRw(file, opts = {}) {
  const native = inspectSmartNative(file)
  if (!native.ok) return { ok: false, reason: native.reason }
  const ctx = { symByName: native.symByName, symByAddr: native.symByAddr }
  const occ = []
  for (const p of native.pous) {
    for (const n of p.networks) {
      const netNo = n.index + 1
      const cells = n.ladCell || []
      const hasPinRow = cells.some(c => c.cellType === 1001 && c.cellSubtype === 1 && c.cellFlags === 0)
      for (const c of cells) {
        if (c.cellType === 0 || c.cellType === 1) continue
        if (c.cellType === 25 || c.cellType === 26) continue // 边沿触点无操作数
        const sub = c.cellSubtype
        const notes = { issues: [], legend: new Map() }
        if (sub === 3) {
          const args = readArgs(c, ctx, notes)
          const addrs = args.filter(a => a.addr).map(a => a.addr)
          if (!addrs.length) continue
          const d = describeCell(c, ctx, notes)
          if (!d) continue
          occ.push({ block: p.name, net: netNo, kind: '触点', op: d.op || '', token: d.token, reads: [...new Set(addrs)], writes: [], unknown: [] })
        } else if (sub === 4) {
          if (c.cellType === 365) continue
          const args = readArgs(c, ctx, notes)
          const addrs = args.filter(a => a.addr).map(a => a.addr)
          const d = describeCell(c, ctx, notes)
          if (!d || !addrs.length) continue
          occ.push({ block: p.name, net: netNo, kind: '线圈', op: d.op || '', token: d.token, reads: [], writes: [addrs[0]], unknown: [] })
        } else if (sub === 1) {
          if (c.cellType === 365) continue // ENI 无地址
          if (c.cellType === 1001 && c.cellFlags === 0) continue // 多行库调用盒的引脚续行，取头单元统一记未判即可
          const args = readArgs(c, ctx, notes)
          const addrs = args.filter(a => a.addr).map(a => a.addr)
          if (!addrs.length) continue
          const d = describeCell(c, ctx, notes)
          if (!d || d.kind !== 'box') continue
          const op = d.op || ''
          const rec = { block: p.name, net: netNo, kind: '指令盒', op, token: d.token, reads: [], writes: [], unknown: [] }
          if (hasPinRow && c.cellType === 1001) {
            // 多行库调用盒：已能按接口表映射的引脚按方向计读/写；指针型输入（如 DataPtr）只记未判。
            const info = callBoxInfo(cells, c, ctx, opts.interfaces || [])
            const rds = [], wrs = [], unk = []
            for (const pin of info.rows) {
              if (pin.source === '引脚触点' || !pin.addr) continue
              if (pin.dir === '输出') wrs.push(pin.addr)
              else if (pin.dir === '输入') {
                if (/ptr/i.test(pin.pin) || /DWORD/i.test(pin.type)) unk.push(pin.addr)
                else rds.push(pin.addr)
              } else unk.push(pin.addr)
            }
            rec.reads = [...new Set(rds)]
            rec.writes = [...new Set(wrs)]
            rec.unknown = [...new Set(unk)]
            rec.token = `─[CALL ${info.name} ${info.rows.filter(x => x.source !== '引脚触点').map(x => `${x.pin}=${x.value}`).join(', ')}]─`
          } else if (hasPinRow || /^CALL\b/i.test(op)) {
            rec.unknown = [...new Set(addrs)]
          } else if (/^(TON|TOF|TONR)$/i.test(op)) {
            rec.writes = [addrs[0]]
            rec.reads = [...new Set(addrs.slice(1))]
          } else if (/^READ_RTC$/i.test(op)) {
            rec.writes = [addrs[0]]
          } else if (NATIVE_RW_LAST.test(op)) {
            rec.writes = [addrs[addrs.length - 1]]
            rec.reads = [...new Set(addrs.slice(0, -1))]
          } else {
            rec.unknown = [...new Set(addrs)]
          }
          occ.push(rec)
        }
      }
    }
  }
  return { ok: true, blocks: native.pous.map(p => p.name), occurrences: occ }
}

// CLI：node smart-native-lad.mjs <工程.smart> [块名] [网络号|--net=网络号]
if (process.argv[1] && process.argv[1].endsWith('smart-native-lad.mjs')) {
  const argv = process.argv.slice(2)
  const netOpt = argv.find(a => a.startsWith('--net='))
  const pos = argv.filter(a => !a.startsWith('--'))
  const file = pos[0]
  const block = pos[1] && pos[1] !== netOpt ? pos[1] : undefined
  const net = netOpt ? netOpt.slice(6) : pos[2]
  const r = renderSmartLadder(file, { block, net })
  if (!r.ok) { console.error(r.text); process.exit(1) }
  process.stdout.write(r.text + '\n')
}
