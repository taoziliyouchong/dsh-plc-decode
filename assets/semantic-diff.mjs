// 语义化工程对比摘要（第一版，只读）：复用已解码目录的 pous/*.txt。
// 声明按名称对齐；逻辑按去空白/去注释后的语句做多重集与顺序对比；默认一屏摘要，--full 仍走原行级报告。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

function readLines(path) {
  try { return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').split('\n') } catch { return [] }
}

function stripComment(line) {
  let out = ''
  let q = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q) {
      out += ch
      if (ch === q) q = null
    } else if (ch === "'" || ch === '"') {
      q = ch; out += ch
    } else if (ch === '/' && line[i + 1] === '/') {
      break
    } else out += ch
  }
  return out
}

function getComment(line) {
  let q = null
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i]
    if (q) { if (ch === q) q = null; continue }
    if (ch === "'" || ch === '"') { q = ch; continue }
    if (ch === '/' && line[i + 1] === '/') return line.slice(i + 2).trim()
  }
  return ''
}

function collapse(s) { return String(s).replace(/\s+/g, ' ').trim() }
function normLogic(s) {
  return collapse(stripComment(s))
    .replace(/\s*:=\s*/g, ' := ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
}

function splitInit(text) {
  let q = null
  let depth = 0
  for (let i = 0; i < text.length - 1; i++) {
    const ch = text[i]
    if (q) { if (ch === q) q = null; continue }
    if (ch === "'" || ch === '"') { q = ch; continue }
    if (ch === '[' || ch === '(') depth++
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && ch === ':' && text[i + 1] === '=') return [text.slice(0, i), text.slice(i + 2)]
  }
  return [text, '']
}

function parseDecl(text, comment) {
  const t = collapse(text)
  const [head0, init0] = splitInit(t)
  const head = head0.trim()
  let name = '', at = '', type = ''
  const m = head.match(/^([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s*(?:AT\s+([%A-Za-z0-9_.]+))?\s*:\s*(.*)$/)
  if (m) {
    name = m[1]; at = m[2] || ''; type = collapse(m[3] || '')
  } else {
    const parts = head.split(/\s+/)
    name = parts[0] || ''
    type = collapse(parts.slice(1).join(' '))
  }
  return { name, at, type, init: collapse(init0), comment: comment || '' }
}

function parseFile(lines) {
  const decls = new Map()
  const declOrder = []
  const logic = []
  let inVar = false
  let pending = ''
  let pendingComment = ''
  for (const raw of lines) {
    const noC = stripComment(raw).trim()
    const c = getComment(raw)
    if (pending) {
      pending += ' ' + noC
      if (c && !pendingComment) pendingComment = c
      if (pending.includes(';')) {
        const parts = pending.split(';').map((x) => x.trim()).filter(Boolean)
        for (const p of parts) {
          const d = parseDecl(p, pendingComment)
          if (d.name) { decls.set(d.name.toLowerCase(), d); declOrder.push(d.name.toLowerCase()) }
        }
        pending = ''; pendingComment = ''
      }
      continue
    }
    if (/^VAR(?:_GLOBAL|_INPUT|_OUTPUT|_IN_OUT|_TEMP|_STAT|_EXTERNAL)?\b/i.test(noC)) { inVar = true; continue }
    if (/^END_VAR\b/i.test(noC)) { inVar = false; continue }
    if (inVar) {
      if (!noC) continue
      const combined = noC.endsWith(';') ? noC : noC
      if (combined.endsWith(';')) {
        const parts = combined.split(';').map((x) => x.trim()).filter(Boolean)
        for (const p of parts) {
          const d = parseDecl(p, c)
          if (d.name) { decls.set(d.name.toLowerCase(), d); declOrder.push(d.name.toLowerCase()) }
        }
      } else {
        pending = combined; pendingComment = c
      }
    } else {
      if (!noC) continue
      if (noC.startsWith('#') || noC.startsWith('//')) continue
      if (/^(END_(IF|CASE|FOR|WHILE|REPEAT))\b/i.test(noC)) continue
      logic.push(normLogic(raw))
    }
  }
  return { decls, declOrder, logic }
}

function countMap(arr) {
  const m = new Map()
  for (const x of arr) m.set(x, (m.get(x) || 0) + 1)
  return m
}

function multisetAdded(oldArr, newArr) {
  const om = countMap(oldArr); const nm = countMap(newArr); const out = []
  for (const [x, n] of nm) {
    const d = n - (om.get(x) || 0)
    for (let i = 0; i < d; i++) out.push(x)
  }
  return out
}

function sameOrder(a, b) { return a.length === b.length && a.every((x, i) => x === b[i]) }

function declDiff(oldMap, newMap) {
  const added = [], removed = [], changed = []
  for (const [k, v] of newMap) {
    const o = oldMap.get(k)
    if (!o) { added.push(v); continue }
    const diffs = []
    if (o.at !== v.at) diffs.push('地址 ' + (o.at || '无') + ' → ' + (v.at || '无'))
    if (o.type !== v.type) diffs.push('类型 ' + (o.type || '无') + ' → ' + (v.type || '无'))
    if (o.init !== v.init) diffs.push('初值 ' + (o.init || '无') + ' → ' + (v.init || '无'))
    if (o.comment !== v.comment) diffs.push('注释变化')
    if (diffs.length) changed.push({ name: v.name, at: v.at, type: v.type, diffs })
  }
  for (const [k, v] of oldMap) if (!newMap.has(k)) removed.push(v)
  return { added, removed, changed }
}

function commonOrderChanged(oldOrder, newOrder) {
  const oldSet = new Set(oldOrder)
  const a = oldOrder.filter((x) => newOrder.includes(x))
  const b = newOrder.filter((x) => oldSet.has(x))
  return !sameOrder(a, b)
}

function listFiles(dir) {
  const p = join(dir, 'pous')
  if (!existsSync(p)) return []
  return readdirSync(p).filter((f) => f.endsWith('.txt')).sort()
}

export function semanticDiff(oldDir, newDir, opts = {}) {
  const { labelOld = oldDir, labelNew = newDir } = opts
  const L = []
  const push = (s = '') => L.push(s)
  const oldFiles = listFiles(oldDir)
  const newFiles = listFiles(newDir)
  const oldSet = new Set(oldFiles); const newSet = new Set(newFiles)
  const addedFiles = newFiles.filter((f) => !oldSet.has(f))
  const removedFiles = oldFiles.filter((f) => !newSet.has(f))
  const common = oldFiles.filter((f) => newSet.has(f))
  const semantic = []
  const noise = []
  for (const f of common) {
    const op = join(oldDir, 'pous', f); const np = join(newDir, 'pous', f)
    const oldRaw = readLines(op); const newRaw = readLines(np)
    if (oldRaw.join('\n') === newRaw.join('\n')) continue
    const po = parseFile(oldRaw); const pn = parseFile(newRaw)
    const dd = declDiff(po.decls, pn.decls)
    const logicAdded = multisetAdded(po.logic, pn.logic)
    const logicRemoved = multisetAdded(pn.logic, po.logic)
    let onlyOrder = false
    if (logicAdded.length === 0 && logicRemoved.length === 0) {
      onlyOrder = !sameOrder(po.logic, pn.logic) || commonOrderChanged(po.declOrder, pn.declOrder)
    }
    const declOnlyOrder = dd.added.length === 0 && dd.removed.length === 0 && dd.changed.length === 0 && commonOrderChanged(po.declOrder, pn.declOrder)
    const hasSem = dd.added.length > 0 || dd.removed.length > 0 || dd.changed.length > 0 || logicAdded.length > 0 || logicRemoved.length > 0
    const item = { file: f, dd, logicAdded, logicRemoved, onlyOrder, declOnlyOrder, oldLines: oldRaw.length, newLines: newRaw.length }
    if (hasSem) semantic.push(item)
    else noise.push(item)
  }
  const totalChanged = semantic.length + noise.length + addedFiles.length + removedFiles.length
  push('# 工程语义对比摘要（第一版）')
  push()
  push(`- 旧：${labelOld}`)
  push(`- 新：${labelNew}`)
  push(`- 生成：${new Date().toLocaleString('zh-CN')}`)
  push()
  push('## 结论')
  push()
  if (semantic.length === 0 && addedFiles.length === 0 && removedFiles.length === 0) {
    push(`**无内容语义变化。** 内容变化对象 ${totalChanged} 个${noise.length ? `，${noise.length} 个仅空白/注释/顺序噪音` : ''}。`)
  } else {
    push(`**语义变化：${semantic.length} 个对象${addedFiles.length ? `、新增 ${addedFiles.length} 个对象` : ''}${removedFiles.length ? `、删除 ${removedFiles.length} 个对象` : ''}；噪音 ${noise.length} 个对象。**`)
  }
  push()
  if (addedFiles.length) push(`- 新增对象：${addedFiles.join('、')}`)
  if (removedFiles.length) push(`- 删除对象：${removedFiles.join('、')}`)
  if (addedFiles.length || removedFiles.length) push()
  if (semantic.length) {
    push('## 对象与声明变化')
    push()
    for (const it of semantic) {
      push(`### ${it.file}`)
      const dd = it.dd
      if (dd.added.length) {
        for (const d of dd.added.slice(0, 12)) push(`- 声明新增：${d.name}${d.at ? ' AT ' + d.at : ''} : ${d.type}${d.init ? ' := ' + d.init : ''}${d.comment ? ' // ' + d.comment : ''}`)
        if (dd.added.length > 12) push(`- ... 其余 ${dd.added.length - 12} 条声明新增，见完整报告`)
      }
      for (const c of dd.changed.slice(0, 12)) push(`- 声明修改：${c.name}（${c.diffs.join('；')}）`)
      if (dd.removed.length) push(`- 声明删除：${dd.removed.slice(0, 12).map((d) => d.name).join('、')}${dd.removed.length > 12 ? ' 等' : ''}`)
      if (!dd.added.length && !dd.changed.length && !dd.removed.length) {
        if (it.onlyOrder || it.declOnlyOrder) push('- 声明无增删改，仅顺序变化')
        else push('- 声明无变化')
      }
      push()
    }
    push('## 逻辑变化')
    push()
    for (const it of semantic) {
      if (it.logicAdded.length === 0 && it.logicRemoved.length === 0) {
        if (it.onlyOrder) push(`### ${it.file}\n- 仅顺序变化（语句/声明重排，无增删改）\n`)
        continue
      }
      push(`### ${it.file}`)
      for (const s of it.logicAdded.slice(0, 8)) push(`- + ${s}`)
      if (it.logicAdded.length > 8) push(`- + ... 其余 ${it.logicAdded.length - 8} 条新增语句（用 --full 看完整行级差异）`)
      for (const s of it.logicRemoved.slice(0, 8)) push(`- - ${s}`)
      if (it.logicRemoved.length > 8) push(`- - ... 其余 ${it.logicRemoved.length - 8} 条移除语句（用 --full 看完整行级差异）`)
      if (it.onlyOrder) push('- 另有顺序变化')
      push()
    }
  }
  if (noise.length) {
    push('## 噪音（仅空白/注释/顺序，无语义变化）')
    push()
    for (const it of noise) {
      const flags = []
      if (it.onlyOrder || it.declOnlyOrder) flags.push('顺序')
      if (!flags.length) flags.push('空白/注释/行位移')
      push(`- ${it.file}：${flags.join('、')}`)
    }
    push()
  }
  push('说明：声明按名称对齐；逻辑按去注释、折叠空白后的语句做多重集对比，顺序变化单列；未做“受影响输出点”的反向展开（可配合 plc-trace）。需要原行级上下文用 --full 或 full=true。')
  return L.join('\n')
}
