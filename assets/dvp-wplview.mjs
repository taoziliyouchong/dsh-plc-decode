#!/usr/bin/env node
// dvp-wplview.mjs —— 台达 DVP 网络明细 → 仿 WPLSoft 界面的 SVG 页面
// 用法：node dvp-wplview.mjs <nets.md> <out.html> [titles.tsv] [notes.tsv]
//
// 不是字符排版：触点画两条竖线、指令盒画方框、线圈画括号，批注排在元件下方，
// 连接用真实线段；整段按块布局算坐标，线跟着元件走。
import { readFileSync, writeFileSync } from 'node:fs'

const [src, out, titlesPath, notesPath] = process.argv.slice(2)
if (!src || !out) {
  console.error('用法：node dvp-wplview.mjs <nets.md> <out.html> [titles.tsv] [notes.tsv]')
  process.exit(2)
}

const CMP_RE = /^(D?)(LD|AND|OR)(>=|<=|<>|>|<|=)$/
const CONTACT = /^(LD|LDI|LDP|LDF|AND|ANI|ANDP|ANDF|OR|ORI|ORP|ORF)$/
const COIL = /^(OUT|SET|RST|TMR|CTR)$/

const ELEM_W = 112
const ROW_H = 34
const NOTE_LH = 15
const NOTE_FONT = 11

const notes = new Map()
if (notesPath) {
  for (const line of readFileSync(notesPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [dev, ...rest] = line.split('\t')
    const text = rest.join('\t').trim()
    if (dev && text) notes.set(dev.trim(), text)
  }
}

const NOTE_DEV_RE = /(?<![A-Za-z0-9])([XYMSTCD]\d{1,4})(?![0-9])/g

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 把注释按宽度切行（中文按两列估算，SVG 字体按字数切）。 */
function wrapNote(text, cols) {
  const out = []
  let rest = text
  while (rest.length > cols) {
    out.push(rest.slice(0, cols))
    rest = rest.slice(cols)
  }
  if (rest !== '') out.push(rest)
  return out
}

/** 一个元件块：符号 + 下方批注。 */
function contactBlock(text, kind) {
  const lines = []
  NOTE_DEV_RE.lastIndex = 0
  let m
  while ((m = NOTE_DEV_RE.exec(text)) !== null) {
    const n = notes.get(m[1])
    if (n !== undefined) lines.push(n)
  }
  const wrapped = lines.flatMap((t) => wrapNote(t, 6))
  const h = ROW_H + wrapped.length * NOTE_LH
  return {
    w: ELEM_W,
    h,
    draw(x, y) {
      const cy = y + ROW_H / 2
      let s = `<line x1="${x}" y1="${cy}" x2="${x + 24}" y2="${cy}" class="w"/>`
      if (kind === 'cmp') {
        s += `<rect x="${x + 24}" y="${cy - 10}" width="${ELEM_W - 48}" height="20" class="cmpbox"/>`
        s += `<text x="${x + ELEM_W / 2}" y="${cy + 4}" class="cmp">${esc(text)}</text>`
      } else {
        s += `<line x1="${x + 34}" y1="${cy - 11}" x2="${x + 34}" y2="${cy + 11}" class="c"/>`
        s += `<line x1="${x + 52}" y1="${cy - 11}" x2="${x + 52}" y2="${cy + 11}" class="c"/>`
        if (kind === 'nc') s += `<line x1="${x + 34}" y1="${cy + 11}" x2="${x + 52}" y2="${cy - 11}" class="c"/>`
        s += `<text x="${x + 43}" y="${cy - 15}" class="addr">${esc(text)}</text>`
      }
      s += `<line x1="${x + ELEM_W - 24}" y1="${cy}" x2="${x + ELEM_W}" y2="${cy}" class="w"/>`
      wrapped.forEach((line, i) => {
        s += `<text x="${x + 6}" y="${y + ROW_H + 10 + i * NOTE_LH}" class="note">${esc(line)}</text>`
      })
      return s
    },
  }
}

/** 指令盒：方框 + 指令名 + 参数。 */
function boxBlock(op, args) {
  const text = op + (args.length ? ' ' + args.join(' ') : '')
  const w = Math.max(ELEM_W, 18 + text.length * 7)
  const body = args.length ? args.join(' ') : ''
  const noteSrc = args.join(' ')
  const lines = []
  NOTE_DEV_RE.lastIndex = 0
  let m
  while ((m = NOTE_DEV_RE.exec(noteSrc)) !== null) {
    const n = notes.get(m[1])
    if (n !== undefined && !lines.includes(n)) lines.push(n)
  }
  const wrapped = lines.flatMap((t) => wrapNote(t, 9))
  const h = ROW_H + wrapped.length * NOTE_LH
  return {
    w,
    h,
    draw(x, y) {
      const cy = y + ROW_H / 2
      let s = `<line x1="${x}" y1="${cy}" x2="${x + 8}" y2="${cy}" class="w"/>`
      s += `<rect x="${x + 8}" y="${y + 2}" width="${w - 16}" height="${ROW_H - 4}" class="box"/>`
      s += `<text x="${x + w / 2}" y="${y + 15}" class="op">${esc(op)}</text>`
      s += `<text x="${x + w / 2}" y="${y + 27}" class="arg">${esc(body)}</text>`
      s += `<line x1="${x + w - 8}" y1="${cy}" x2="${x + w}" y2="${cy}" class="w"/>`
      wrapped.forEach((line, i) => {
        s += `<text x="${x + 8}" y="${y + ROW_H + 10 + i * NOTE_LH}" class="note">${esc(line)}</text>`
      })
      return s
    },
  }
}

/** 线圈：括号 + 置位位号。 */
function coilBlock(op, target) {
  const lines = []
  const n = notes.get(target)
  const wrapped = n ? wrapNote(n, 7) : []
  const h = ROW_H + wrapped.length * NOTE_LH
  return {
    w: ELEM_W,
    h,
    draw(x, y) {
      const cy = y + ROW_H / 2
      let s = `<line x1="${x}" y1="${cy}" x2="${x + 20}" y2="${cy}" class="w"/>`
      s += `<text x="${x + 24}" y="${cy + 5}" class="coil">( ${esc(op)} ${esc(target)} )</text>`
      s += `<line x1="${x + ELEM_W - 20}" y1="${cy}" x2="${x + ELEM_W}" y2="${cy}" class="w"/>`
      wrapped.forEach((line, i) => {
        s += `<text x="${x + 6}" y="${y + ROW_H + 10 + i * NOTE_LH}" class="note">${esc(line)}</text>`
      })
      return s
    },
  }
}

/** 串联：左右拼，中间画导线。 */
function ser(a, b) {
  return {
    w: a.w + b.w + 12,
    h: Math.max(a.h, b.h),
    draw(x, y) {
      return a.draw(x, y) + b.draw(x + a.w + 12, y) +
        `<line x1="${x + a.w}" y1="${y + ROW_H / 2}" x2="${x + a.w + 12}" y2="${y + ROW_H / 2}" class="w"/>`
    },
  }
}

/** 并联：上下排，左侧竖线分叉、右侧竖线汇合。 */
function par(items) {
  if (items.length === 1) return items[0]
  const w = Math.max(...items.map((i) => i.w))
  const h = items.reduce((s, i) => s + i.h + 8, 0) - 8
  return {
    w,
    h,
    draw(x, y) {
      let s = ''
      let cy = y
      const mids = []
      for (const item of items) {
        s += item.draw(x + 10, cy)
        mids.push(cy + ROW_H / 2)
        cy += item.h + 8
      }
      // 左侧分叉竖线
      s += `<line x1="${x + 10}" y1="${mids[0]}" x2="${x + 10}" y2="${mids[mids.length - 1]}" class="w"/>`
      // 右侧汇合竖线
      s += `<line x1="${x + w - 10}" y1="${mids[0]}" x2="${x + w - 10}" y2="${mids[mids.length - 1]}" class="w"/>`
      return s
    },
  }
}

const addSer = (a, b) => (a === null ? b : ser(a, b))
const addPar = (a, b) => (a === null ? b : par([a, b]))

function build(insts) {
  const rungs = []
  const blocks = []
  const mps = []
  let acc = null
  let prevWasOutput = false

  for (const inst of insts) {
    const sp = inst.indexOf(' ')
    const op = sp < 0 ? inst : inst.slice(0, sp)
    const rest = sp < 0 ? '' : inst.slice(sp + 1).trim()
    const args = rest === '' ? [] : rest.split(/\s+/)

    if (op === 'MPS') { mps.push(acc); prevWasOutput = false; continue }
    if (op === 'MRD') { acc = mps.length ? mps[mps.length - 1] : null; prevWasOutput = false; continue }
    if (op === 'MPP') { acc = mps.length ? mps.pop() : null; prevWasOutput = false; continue }
    if (op === 'ORB') { const b = blocks.pop() ?? null; acc = addPar(b, acc); prevWasOutput = false; continue }
    if (op === 'ANB') { const b = blocks.pop() ?? null; acc = b === null || acc === null ? (b ?? acc) : ser(b, acc); prevWasOutput = false; continue }

    const branchStart = prevWasOutput && acc !== null
    const cm = CMP_RE.exec(op)
    if (cm) {
      const g = cm[3] + ' ' + (args[0] ?? '?') + ' ' + (args[1] ?? '?')
      const blk = contactBlock(g, 'cmp')
      if (cm[2] === 'OR' && !branchStart) acc = addPar(acc, blk)
      else if (cm[2] === 'AND' && !branchStart) acc = addSer(acc, blk)
      else { if (acc !== null && !branchStart) blocks.push(acc); acc = blk; if (branchStart) blocks.length = 0 }
      prevWasOutput = false
      continue
    }
    if (CONTACT.test(op)) {
      const t = args.join(' ')
      const nc = op === 'LDI' || op === 'ANI' || op === 'ORI'
      const blk = contactBlock(t, nc ? 'nc' : 'no')
      if (op.startsWith('OR') && !branchStart) acc = addPar(acc, blk)
      else if (op.startsWith('AN') && !branchStart) acc = addSer(acc, blk)
      else { if (acc !== null && !branchStart) blocks.push(acc); acc = blk; if (branchStart) blocks.length = 0 }
      prevWasOutput = false
      continue
    }

    const outBlock = COIL.test(op)
      ? coilBlock(op, args[0] ?? '')
      : boxBlock(op, args)
    rungs.push({ cond: acc, out: outBlock })
    prevWasOutput = true
    acc = null
    blocks.length = 0
  }
  return rungs
}

/** 一段网络：母线 + 支路，输出整段 SVG 的行。 */
function renderSegment(rungs, width) {
  const busW = 78
  const x0 = busW + 14
  let y = 12
  const parts = []
  const cys = []
  let maxW = width
  rungs.forEach(({ cond, out }, idx) => {
    const cy = y + ROW_H / 2
    cys.push(cy)
    if (idx === 0) {
      parts.push(`<line x1="14" y1="${cy}" x2="30" y2="${cy}" class="w"/>`)
      parts.push(`<line x1="30" y1="${cy - 11}" x2="30" y2="${cy + 11}" class="c"/>`)
      parts.push(`<line x1="44" y1="${cy - 11}" x2="44" y2="${cy + 11}" class="c"/>`)
      parts.push(`<text x="30" y="${cy - 15}" class="addr">M1000</text>`)
      parts.push(`<line x1="44" y1="${cy}" x2="${busW}" y2="${cy}" class="w"/>`)
    }
    parts.push(`<line x1="${busW}" y1="${cy}" x2="${x0}" y2="${cy}" class="w"/>`)
    const cw = cond === null ? 0 : cond.w + 12
    if (cond !== null) parts.push(cond.draw(x0, y))
    parts.push(out.draw(x0 + cw, y))
    maxW = Math.max(maxW, x0 + cw + out.w + 16)
    y += Math.max(cond === null ? 0 : cond.h, out.h) + 12
  })
  if (cys.length > 1) {
    parts.push(`<line x1="${busW}" y1="${cys[0]}" x2="${busW}" y2="${cys[cys.length - 1]}" class="w"/>`)
  }
  return { svg: parts.join(''), w: maxW, h: y }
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

const blocks = segs.map(({ seg, insts }) => {
  const rungs = build(insts)
  const rendered = renderSegment(rungs, 300)
  return { seg, title: titles.get(seg) ?? '', ...rendered }
})

const body = blocks.map((b) => `
<section class="seg">
  <h2>段 ${b.seg}${b.title ? ' ｜ ' + esc(b.title) : ''}</h2>
  <div class="canvas" style="width:${Math.ceil(b.w)}px;height:${Math.ceil(b.h)}px">
    <svg width="${Math.ceil(b.w)}" height="${Math.ceil(b.h)}" viewBox="0 0 ${Math.ceil(b.w)} ${Math.ceil(b.h)}">
      ${b.svg}
    </svg>
  </div>
</section>`).join('\n')

const sourceName = (/^#\s*(.+?)\s*网络明细/.exec(lines[0] ?? '') ?? [])[1] ?? '程序'
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(sourceName)} 梯形图</title>
<style>
  :root { --ink:#1f2328; --line:#2f3237; --note:#6b7078; }
  body { margin:0; padding:20px 24px 60px; background:#eef0f3; color:var(--ink);
         font-family:"Microsoft YaHei","Segoe UI",sans-serif; }
  h1 { font-size:17px; margin:0 0 16px; }
  .seg { margin:0 0 18px; }
  h2 { font-size:14px; margin:0 0 6px; color:#2f6f4f; font-weight:600; }
  .canvas { background:#fff; border:1px solid #d7dbe0; border-radius:4px; overflow:auto; }
  svg { display:block; }
  .w { stroke:var(--line); stroke-width:1.6; fill:none; }
  .c { stroke:var(--line); stroke-width:2.2; fill:none; }
  .box { fill:#fff; stroke:var(--line); stroke-width:1.6; }
  .cmpbox { fill:#fff; stroke:var(--line); stroke-width:1.6; }
  .addr { font-size:11px; fill:var(--ink); font-family:Consolas,"Microsoft YaHei",monospace; }
  .cmp { font-size:11px; fill:var(--ink); text-anchor:middle; font-family:Consolas,monospace; }
  .op { font-size:11px; fill:var(--ink); text-anchor:middle; font-family:Consolas,monospace; }
  .arg { font-size:10px; fill:#333; text-anchor:middle; font-family:Consolas,monospace; }
  .coil { font-size:11px; fill:var(--ink); font-family:Consolas,monospace; }
  .note { font-size:${NOTE_FONT}px; fill:var(--note); font-family:"Microsoft YaHei",sans-serif; }
</style></head><body>
<h1>${esc(sourceName)} · 梯形图</h1>
${body}
</body></html>`

writeFileSync(out, html, 'utf8')
console.log(`写出 ${out}：${blocks.length} 段`)
