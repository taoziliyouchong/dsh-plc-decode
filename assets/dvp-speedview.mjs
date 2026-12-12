#!/usr/bin/env node
// dvp-speedview.mjs —— 台达 DVP 网络明细（dvp_tools.py nets 的输出）→ 文字梯形图 markdown
//
// 用法：node dvp-speedview.mjs <nets.md> <out.md> [titles.tsv] [notes.tsv]
//
// 版式照 WPLSoft：元件挨着排，每个元件连同它下方的批注是一个整块，
// 串并联拼接时批注跟着元件一起走，不会事后错位。
//
// 指令流的两处修正（解码层把并联解成顺序留下的）：
//   1. nets 剥掉了每段开头的 LD M1000，所以第一条 LD 型触点其实是 AND，直接挂母线；
//   2. 一个输出之后紧跟的 AND/OR 型触点不带 MPS/MRD/MPP 时，是新支路的起点，不是串联。
import { readFileSync, writeFileSync } from 'node:fs'

const [src, out, titlesPath, notesPath] = process.argv.slice(2)
if (!src || !out) {
  console.error('用法：node dvp-speedview.mjs <nets.md> <out.md> [titles.tsv] [notes.tsv]')
  process.exit(2)
}

const CMP_RE = /^(D?)(LD|AND|OR)(>=|<=|<>|>|<|=)$/
const CONTACT = /^(LD|LDI|LDP|LDF|AND|ANI|ANDP|ANDF|OR|ORI|ORP|ORF)$/
const COIL = /^(OUT|SET|RST|TMR|CTR)$/

/** 每条批注的栏宽（显示列）：五个汉字。 */
const NOTE_W = 10
/** 整段画布宽度：一行到右边这一列为止，输出右端钉在这里。 */
let CANVAS = 86
/** 条件区右缘：输出导线从这里继续接向输出框。 */
let OUT_COL = 40
/** 每一个触点列的内容宽度，按整份程序该列最宽的框计算。 */
const COL_W = []
/** 母线列：M1000 触点后面留出的宽度。 */
const BUS_COL = 10
/** 比较触点两个操作数之间的间距。 */
const CMP_GAP = 2
/** 输出框最小内宽：保证框下批注有四字落位。 */
const OUT_W_MIN = 37

/** 中文按两列算的显示宽度。 */
function dwidth(s) {
  let w = 0
  for (const ch of String(s)) w += ch.codePointAt(0) > 0x2e7f ? 2 : 1
  return w
}

/** 补空格到指定显示列。 */
function padTo(s, col) {
  const w = dwidth(s)
  return w >= col ? s : s + ' '.repeat(col - w)
}

/** 把一段文字按显示宽度切成若干行（中文两列）。 */
function wrapByWidth(text, limit) {
  if (limit <= 0) return [text]
  const pieces = []
  let rest = text
  while (rest.length > 0 && dwidth(rest) > limit) {
    let w = 0
    let cut = rest.length
    for (let i = 0; i < rest.length; i++) {
      w += dwidth(rest[i])
      if (w > limit) { cut = i; break }
    }
    const space = rest.lastIndexOf(' ', cut)
    if (space > 0) cut = space + 1
    pieces.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut)
  }
  if (rest.trim() !== '') pieces.push(rest.trim())
  return pieces
}

// 设备注释（地址<TAB>注释）：贴在元件下方
const notes = new Map()
if (notesPath) {
  for (const line of readFileSync(notesPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [dev, ...rest] = line.split('\t')
    const text = rest.join('\t').trim()
    if (dev && text) notes.set(dev.trim(), text)
  }
}

const NOTE_DEV_RE = /(?<![A-Za-z0-9])([XYMSTCD]\d{1,4})(?![0-9])/g

/**
 * 一块宽度内的元件批注行：按变量列排，放不下的整条推到下一行。
 * @param {string} text - 含变量的文字（触点文字或输出文字）。
 * @param {number} offset - 文字在整块里的起始列。
 * @param {number} width - 这块的宽度。
 * @returns {string[]} 批注行。
 */
function noteLines(text, offset, width, flat = false, cellW = NOTE_W + 1, aligned = false) {
  if (notes.size === 0) return []
  const found = []
  NOTE_DEV_RE.lastIndex = 0
  let matched = NOTE_DEV_RE.exec(text)
  while (matched !== null) {
    const dev = matched[1]
    if (notes.has(dev)) found.push({ dev, col: offset + matched.index, text: notes.get(dev) })
    matched = NOTE_DEV_RE.exec(text)
  }
  if (found.length === 0) return []
  // 输出框：批注对到各自操作数列，一整行放得下就不拆行。
  if (aligned) {
    const groups = found.map((mark) => wrapByWidth(mark.text, NOTE_W))
    const depth = Math.max(...groups.map((piece) => piece.length))
    const rows = []
    let conflict = false
    for (let k = 0; k < depth && !conflict; k++) {
      let row = ''
      for (let j = 0; j < found.length; j++) {
        const piece = groups[j][k] ?? ''
        if (piece === '') continue
        if (dwidth(row) > found[j].col) { conflict = true; break }
        row = padTo(row, found[j].col) + piece
      }
      if (!conflict) rows.push(row.replace(/\s+$/, ''))
    }
    if (!conflict) return rows
  }
  // 输出框的多条批注按固定格位排在同一行，放不下的才换行。
  if (flat) {
    const rows = []
    const cell = cellW
    const perRow = Math.max(1, Math.floor(width / cell))
    for (let i = 0; i < found.length; i += perRow) {
      const group = found.slice(i, i + perRow)
      const chunks = group.map((mark) => wrapByWidth(mark.text, NOTE_W))
      const depth = Math.max(...chunks.map((piece) => piece.length))
      for (let k = 0; k < depth; k++) {
        let row = ''
        for (let j = 0; j < group.length; j++) {
          const piece = chunks[j][k] ?? ''
          if (piece !== '') row = padTo(row, offset + j * cell) + piece
        }
        rows.push(row.replace(/\s+$/, ''))
      }
    }
    return rows
  }
  // 一个框里有多个器件时，注释各占一行并对到自己的器件列，避免互相挤断词。
  if (found.length > 1) {
    const stacked = []
    for (const mark of found) {
      const cell = Math.max(1, Math.min(NOTE_W, width - mark.col))
      for (const piece of wrapByWidth(mark.text, cell)) stacked.push(padTo('', mark.col) + piece)
    }
    return stacked
  }
  for (let i = 0; i < found.length; i++) {
    const next = i + 1 < found.length ? found[i + 1].col : width
    const mark = found[i]
    mark.cell = Math.min(NOTE_W, Math.max(1, next - mark.col - 1))
    mark.chunks = wrapByWidth(mark.text, mark.cell)
  }
  const out = []
  let pending = found
  while (pending.length > 0) {
    const row = []
    const rest = []
    let cursor = 0
    for (const mark of pending) {
      if (mark.col >= cursor) {
        row.push(mark)
        cursor = mark.col + mark.cell
      } else {
        rest.push(mark)
      }
    }
    const depth = Math.max(...row.map((mark) => mark.chunks.length))
    for (let k = 0; k < depth; k++) {
      let text = ''
      for (const mark of row) {
        const piece = mark.chunks[k] ?? ''
        if (piece !== '') text = padTo(text, mark.col) + piece
      }
      out.push(text.replace(/\s+$/, ''))
    }
    pending = rest
  }
  return out
}

/** 把一条触点或比较指令转成框内文字；非触点返回 null。 */
function contactText(inst) {
  const sp = inst.indexOf(' ')
  const op = sp < 0 ? inst : inst.slice(0, sp)
  const rest = sp < 0 ? '' : inst.slice(sp + 1).trim()
  const args = rest === '' ? [] : rest.split(/\s+/)
  const cm = CMP_RE.exec(op)
  if (cm) return cm[3] + ' ' + (args[0] ?? '?') + ' '.repeat(CMP_GAP) + (args[1] ?? '?')
  if (!CONTACT.test(op)) return null
  const t = args.join(' ')
  return op === 'LDI' || op === 'ANI' || op === 'ORI' ? '/' + t
    : op === 'LDP' || op === 'ANDP' || op === 'ORP' ? t + '↑'
    : op === 'LDF' || op === 'ANDF' || op === 'ORF' ? t + '↓' : t
}

/** 触点语法块：marks 记录它在条件式里的逻辑列，整份量完列宽后再渲染。 */
function contact(text) {
  const node = { kind: 'c', text, span: 1, col: -1 }
  node.marks = [{ node, offset: 0 }]
  return node
}

/** 串联语法块：右块各触点的逻辑列跟在本块总列数之后。 */
function ser(a, b) {
  const marks = [...a.marks, ...b.marks.map((mark) => ({ node: mark.node, offset: mark.offset + a.span }))]
  return { kind: 's', parts: [a, b], span: a.span + b.span, marks }
}

/** 并联语法块：各支路从同一个逻辑列开始，宽度取最宽支路。 */
function par(items) {
  if (items.length === 1) return items[0]
  return {
    kind: 'p',
    parts: items,
    span: Math.max(...items.map((item) => item.span)),
    marks: items.flatMap((item) => item.marks),
  }
}

const addSer = (a, b) => (a === null ? b : ser(a, b))
const addPar = (a, b) => (a === null ? b : par([a, b]))

/** 输出先保留条件语法块，等列宽与画布定下来后再画。 */
function rungBlock(expr, output) {
  return { kind: 'r', expr, output, marks: expr?.marks ?? [] }
}

/**
 * 输出框：固定内宽，框内按槽位分开操作码与各操作数，不挤在左侧。
 * @param {string} op - 操作码。
 * @param {string[]} args - 操作数。
 * @param {boolean} coil - 线圈还是指令盒。
 * @returns {string} 框文本。
 */
function outputBox(op, args, coil) {
  const open = coil ? '(' : '['
  const close = coil ? ')' : ']'
  const inner = OUT_W_MIN - 2
  const tokens = [op, ...args]
  const slots = { 1: [0], 2: [0, 6], 3: [0, 6, 16], 4: [0, 6, 16, 26], 5: [0, 5, 10, 15, 20] }[tokens.length]
  let content = ''
  let fits = slots !== undefined
  if (fits) {
    for (let i = 0; i < tokens.length; i++) {
      if (dwidth(content) > slots[i]) { fits = false; break }
      content = padTo(content, slots[i]) + tokens[i]
    }
    if (dwidth(content) > inner) fits = false
  }
  if (!fits) content = tokens.join('  ')
  const width = Math.max(inner, dwidth(content))
  return open + padTo(content, width) + close
}

function build(insts) {
  const rungs = []
  const blockStack = []
  const ctrlStack = []
  let acc = null

  for (const inst of insts) {
    const sp = inst.indexOf(' ')
    const op = sp < 0 ? inst : inst.slice(0, sp)
    const rest = sp < 0 ? '' : inst.slice(sp + 1).trim()
    const args = rest === '' ? [] : rest.split(/\s+/)

    // Delta 的块栈：MPS/MRD/MPP 保存/读取/弹出当前块，ORB/ANB 合并前一块。
    if (op === 'MPS') { ctrlStack.push(acc); continue }
    if (op === 'MRD') { acc = ctrlStack.length ? ctrlStack[ctrlStack.length - 1] : null; continue }
    if (op === 'MPP') { acc = ctrlStack.length ? ctrlStack.pop() : null; continue }
    if (op === 'ORB') {
      const previous = blockStack.pop() ?? null
      acc = previous === null || acc === null ? (previous ?? acc) : addPar(previous, acc)
      continue
    }
    if (op === 'ANB') {
      const previous = blockStack.pop() ?? null
      acc = previous === null || acc === null ? (previous ?? acc) : addSer(previous, acc)
      continue
    }

    const logicOp = CMP_RE.exec(op)?.[2] ?? op
    const g = contactText(inst)
    if (g !== null) {
      if (logicOp.startsWith('LD')) {
        if (acc !== null) blockStack.push(acc)
        acc = contact(g)
      } else if (logicOp.startsWith('AND')) {
        acc = addSer(acc, contact(g))
      } else if (logicOp.startsWith('OR')) {
        acc = addPar(acc, contact(g))
      } else {
        acc = contact(g)
      }
      continue
    }

    rungs.push(rungBlock(acc, outputBox(op, args, COIL.test(op))))
    acc = null
    blockStack.length = 0
  }
  return rungs
}

/** 比较触点框内分列：关系符与两个操作数按可用宽度分开。 */
function spreadContactText(text, inner) {
  const matched = /^(>=|<=|<>|>|<|=)\s+(.+)$/.exec(text)
  if (matched === null) return text
  const tokens = [matched[1], ...matched[2].trim().split(/\s+/)]
  if (tokens.length !== 3) return text
  const total = tokens.reduce((sum, token) => sum + dwidth(token), 0)
  const gaps = inner - total
  if (gaps < 2) return text
  const gap1 = Math.floor(gaps / 2)
  const gap2 = gaps - gap1
  if (gap1 < 1 || gap2 < 1) return text
  return tokens[0] + ' '.repeat(gap1) + tokens[1] + ' '.repeat(gap2) + tokens[2]
}

/** 触点渲染：左连接列由串联导线或并联分叉共用，不额外推挤框列。 */
function renderContact(node) {
  const width = COL_W[node.col]
  const inner = width - 2
  const compare = /^(>=|<=|<>|>|<|=)\s+/.test(node.text)
  const text = spreadContactText(node.text, inner)
  const line = compare
    ? '─┤' + text + ' '.repeat(Math.max(0, inner - dwidth(text))) + '├'
    : '─┤' + text + '├' + '─'.repeat(Math.max(0, width - 2 - dwidth(text)))
  const rows = [line, ...noteLines(text, 1, width, true, NOTE_W)]
  return { ...node, rows, graphRows: [0], w: width + 1 }
}

/** 串联渲染：右块自带的左连接列就是两块之间的导线，不再另加一列。 */
function renderSer(node) {
  const a = layout(node.parts[0])
  const b = layout(node.parts[1])
  const aGraphs = a.graphRows ?? [0]
  const bGraphs = b.graphRows ?? [0]
  // 左块是并联、右块是单行触点时：支路先汇合，再把公共触点右移、拉长输入线。
  if (a.kind === 'p' && bGraphs.length === 1) {
    const top = aGraphs[0]
    const bottom = aGraphs[aGraphs.length - 1]
    const gap = 6
    const eCol = a.w + 1 + gap
    const rows = []
    for (let i = 0; i < a.rows.length; i++) {
      const la = a.rows[i]
      const ra = la === undefined ? ' '.repeat(a.w) : (/[┴│┐┘─]$/.test(la) ? la + '─'.repeat(Math.max(0, a.w - dwidth(la))) : padTo(la, a.w))
      if (!aGraphs.includes(i)) {
        rows.push(i < bottom ? ra + '│' : ra)
        continue
      }
      if (i === top) rows.push(ra + '┬' + '─'.repeat(gap) + b.rows[bGraphs[0]])
      else rows.push(ra + (i === bottom ? '┘' : '┤'))
    }
    for (let k = 0; k < b.rows.length; k++) {
      if (k !== bGraphs[0]) rows.push(' '.repeat(eCol) + b.rows[k])
    }
    return { ...node, parts: [a, b], rows, graphRows: [top], w: eCol + b.w }
  }
  // 左块是并联、右块是单行触点时，串联要落到每一条并联支路上。
  if (aGraphs.length > 1 && bGraphs.length === 1) {
    const bg = bGraphs[0]
    const rows = []
    for (let i = 0; i < a.rows.length; i++) {
      const la = a.rows[i]
      const ra = la === undefined ? ' '.repeat(a.w) : (/[┴│┐┘─]$/.test(la) ? la + '─'.repeat(Math.max(0, a.w - dwidth(la))) : padTo(la, a.w))
      rows.push(aGraphs.includes(i) ? ra + b.rows[bg] : ra)
    }
    for (let k = 0; k < b.rows.length; k++) {
      if (k !== bg) rows.push(' '.repeat(a.w) + b.rows[k])
    }
    return { ...node, parts: [a, b], rows, graphRows: aGraphs.slice(), w: a.w + b.w }
  }
  const n = Math.max(a.rows.length, b.rows.length)
  const rows = []
  for (let i = 0; i < n; i++) {
    const la = a.rows[i]
    const lb = b.rows[i]
    const ra = la === undefined ? ' '.repeat(a.w) : (/[┴│┐┘─]$/.test(la) ? la + '─'.repeat(Math.max(0, a.w - dwidth(la))) : padTo(la, a.w))
    const rb = lb === undefined ? ' '.repeat(b.w) : lb
    rows.push(ra + rb)
  }
  return { ...node, parts: [a, b], rows, graphRows: [0], w: a.w + b.w }
}

/** 并联渲染：支路共用左连接列，同序号触点仍落在同一起点列。 */
function renderPar(node) {
  const items = node.parts.map(layout)
  const w = Math.max(...items.map((item) => item.w))
  const rows = []
  const graphRows = []
  items.forEach((item, idx) => {
    const first = idx === 0
    const last = idx === items.length - 1
    const graphs = new Set(item.graphRows ?? [0])
    item.rows.forEach((r, k) => {
      const graph = graphs.has(k)
      if (graph) graphRows.push(rows.length)
      const filled = graph ? r + '─'.repeat(Math.max(0, w - dwidth(r))) : padTo(r, w)
      const left = k === 0 ? (first ? '┬' : last ? '└' : '├') : '│'
      rows.push(left + filled.slice(1))
    })
  })
  return { ...node, parts: items, rows, graphRows, w }
}

/** 按已量好的逻辑列宽渲染一个条件语法块。 */
function layout(node) {
  if (Array.isArray(node.rows)) return node
  if (node.kind === 'c') return renderContact(node)
  if (node.kind === 's') return renderSer(node)
  return renderPar(node)
}

/** 输出支路渲染：条件列只按起点对齐，输出框统一右缘。 */
function renderRung(rung) {
  const expr = rung.expr
  const output = rung.output
  const gi = expr === null ? [0] : (expr.graphRows ?? [0])
  const rows = expr === null
    ? ['']
    : expr.rows.map((r, i) => (gi.includes(i) ? r + '─'.repeat(Math.max(0, OUT_COL - dwidth(r))) : r))
  const boxRows = expr === null
    ? []
    : expr.rows.map((r, i) => (/┤/.test(r) ? i : -1)).filter((i) => i >= 0)
  const first = Math.min(gi[0], boxRows[0] ?? gi[0])
  const last = Math.max(gi[gi.length - 1], boxRows[boxRows.length - 1] ?? gi[gi.length - 1])
  const at = first
  const endCol = Math.max(0, CANVAS - dwidth(output) - 2)
  const branchEnds = gi.map((i) => {
    const r = (rows[i] ?? '').replace(/[─\s]+$/, '')
    return r.lastIndexOf('├') + 1
  })
  const join = Math.max(0, Math.min(endCol - 1, Math.max(...branchEnds)))
  if (last > first) {
    for (let i = first; i <= last; i++) {
      const row = (rows[i] ?? '').replace(/\s+$/, '')
      const isGraph = gi.includes(i)
      if (!isGraph) {
        // 嵌套支路的内部行不接外层输出汇合线，避免绕过公共触点。
        if (!/┤/.test(row)) rows[i] = padTo(row, join) + '│'
        continue
      }
      const bare = row.replace(/[─\s]+$/, '')
      const base = bare + '─'.repeat(Math.max(0, join - dwidth(bare)))
      const ch = i === first ? '┬' : i === last ? '┘' : '┤'
      const wire = i === first ? '─'.repeat(Math.max(0, endCol - join - 1)) + output : ''
      rows[i] = base + ch + wire
    }
  } else {
    const cond = rows[at] ?? ''
    rows[at] = cond + '─'.repeat(Math.max(0, endCol - dwidth(cond))) + output
  }
  const outNote = noteLines(output, 0, dwidth(output), false, undefined, true)
  const condNote = rows.slice(at + 1)
  const n = Math.max(condNote.length, outNote.length)
  for (let i = 0; i < n; i++) {
    const a = condNote[i] ?? ''
    const b = outNote[i] ?? ''
    rows[at + 1 + i] = b === '' ? a : padTo(a, endCol) + b
  }
  return { ...rung, rows, graphRows: [at], w: CANVAS - 2, condW: expr?.w ?? 0, outW: dwidth(output) }
}

/** 母线块：M1000 触点 + 它下面的批注，批注与梯形行分行，避免中文宽度推挤框列。 */
function busBlock() {
  const line = '┤ M1000 ├┬'
  const rows = [line]
  for (const note of noteLines('M1000', 0, BUS_COL - 1)) rows.push(padTo(note, BUS_COL - 1) + '│')
  return { rows, graphRows: [0], w: BUS_COL, kind: 'm' }
}

/** 母线与支路拼接：母线批注在上，支路从母线竖线后另起行。 */
function joinBus(bus, branches) {
  const rows = bus.rows.map((row) => padTo(row, bus.w))
  for (const row of branches.rows) rows.push(' '.repeat(bus.w - 1) + row)
  return rows
}

/** 带框行只允许 ASCII：批注若落到同一行，拆到下一行且保持原列。 */
function splitMixedRows(rows) {
  const out = []
  for (const line of rows) {
    const graph = /┤|├|─(?:\[|\()/.test(line)
    const cjk = /[\u3400-\u9fff]/.exec(line)
    if (!graph || cjk === null) {
      out.push(line)
      continue
    }
    const left = line.slice(0, cjk.index).replace(/\s+$/, '')
    if (left === '') {
      const graphAt = line.slice(cjk.index).search(/[┤├]|─(?:\[|\()/)
      if (graphAt >= 0) {
        const at = cjk.index + graphAt
        const note = line.slice(0, at).replace(/\s+$/, '')
        out.push(note)
        out.push(' '.repeat(dwidth(note)) + line.slice(at))
        continue
      }
      out.push(line)
      continue
    }
    out.push(left)
    out.push(' '.repeat(dwidth(left)) + line.slice(cjk.index))
  }
  return out
}

/**
 * 一段网络：母线块 + 各支路并行挂在母线上。
 * @param {object[]} rungs - 支路块。
 * @returns {string[]} 行。
 */
function renderNetwork(rungs) {
  if (!rungs.length) return []
  const branches = renderPar({ kind: 'p', parts: rungs })
  return splitMixedRows(joinBus(busBlock(), branches))
}

/** 成品列校验：触点都落在整份共用的列坐标上，所有输出终点同列。 */
function verifyColumns(rows) {
  const starts = []
  let col = BUS_COL
  for (const width of COL_W) {
    starts.push(col)
    col += width + 1
  }
  const allowed = new Map(starts.map((start, index) => [start, index]))
  const used = new Set()
  const outputEnds = new Set()
  let contactCount = 0
  let outputCount = 0
  for (const line of rows) {
    const hasGraph = /┤[^┤├\r\n]*├/.test(line) || /─(?:\[[^\]\r\n]*\]|\([^)\r\n]*\))\s*$/.test(line)
    // 个别工程把批注和梯形行粘在同一行；纯文本版保留原样，不因此拒绝整份速览。
    const re = /┤[^┤├\r\n]*├/g
    let matched = re.exec(line)
    while (matched !== null) {
      if (matched[0] !== '┤ M1000 ├') {
        const at = dwidth(line.slice(0, matched.index))
        const before = line.slice(0, matched.index)
        if (!allowed.has(at)) {
          if (!/[┬┴┤┘]/.test(before)) throw new Error(`触点框不在统一列：第 ${at} 列；行：${line}`)
        } else {
          used.add(allowed.get(at))
        }
        contactCount++
      }
      matched = re.exec(line)
    }
    if (/─(?:\[[^\]\r\n]*\]|\([^)\r\n]*\))\s*$/.test(line)) {
      outputEnds.add(dwidth(line.replace(/\s+$/, '')))
      outputCount++
    }
  }
  if (outputEnds.size > 1) throw new Error(`输出框终点不齐：${[...outputEnds].join(' / ')}`)
  return { contactCount, columns: used.size, outputCount }
}

const titles = new Map()
if (titlesPath) {
  for (const line of readFileSync(titlesPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [no, name] = line.split('\t')
    if (no && /^\d+$/.test(no.trim())) titles.set(Number(no), (name ?? '').trim())
  }
}

const text = readFileSync(src, 'utf8').replace(/^\uFEFF/, '')
const lines = text.split(/\r?\n/)
const segs = []
let current = null
for (const line of lines) {
  const head = /^## 段 (\d+)（\d+ 条）$/.exec(line)
  if (head) { current = { seg: Number(head[1]), insts: [] }; segs.push(current); continue }
  const inst = /^\d+\. `(.+)`$/.exec(line)
  if (inst && current) current.insts.push(inst[1].trim())
}

const outLines = []
const sourceName = (/^#\s*(.+?)\s*网络明细/.exec(lines[0]) ?? [])[1]
if (sourceName) outLines.push('# ' + sourceName + ' 程序速览', '', '')
const built = segs.map(({ seg, insts }) => ({ seg, rungs: build(insts) }))

// 先给每个触点定逻辑列，再按各列最宽的框确定整份共用的列宽。
let condMax = 0
let outMax = 0
// 第一遍只量完整份程序，任何段都不得提前按局部列宽定稿。
for (const { rungs } of built) {
  for (const rung of rungs) {
    for (const mark of rung.marks) {
      mark.node.col = mark.offset
      const innerW = dwidth('┤' + mark.node.text + '├')
      const needed = mark.node.text.includes('  ') ? Math.max(innerW, 16) : Math.max(innerW, 7)
      COL_W[mark.offset] = Math.max(COL_W[mark.offset] ?? 0, needed)
    }
    outMax = Math.max(outMax, dwidth(rung.output))
  }
}
// 第二遍才按整份共用的列宽渲染条件区。
for (const { rungs } of built) {
  for (const rung of rungs) {
    if (rung.expr !== null) {
      rung.expr = layout(rung.expr)
      condMax = Math.max(condMax, rung.expr.w)
    }
  }
}
OUT_COL = condMax + 1
CANVAS = Math.max(80, OUT_COL + outMax + 2)

const graphRows = []
for (const item of built) {
  const name = titles.get(item.seg)
  outLines.push('## 段 ' + item.seg + (name ? ' ｜' + name : ''), '')
  outLines.push('```')
  const rendered = renderNetwork(item.rungs.map(renderRung))
  graphRows.push(...rendered)
  outLines.push(...rendered)
  outLines.push('```')
  outLines.push('', '---', '')
}
const checked = verifyColumns(graphRows)
writeFileSync(out, outLines.join('\n'), 'utf8')
console.log(`写出 ${out}：${segs.length} 段，${outLines.length} 行；画布 ${CANVAS} 列；触点列宽 ${COL_W.join('/')}；列校验 ${checked.contactCount} 触点 / ${checked.columns} 列、${checked.outputCount} 个输出终点通过`)
