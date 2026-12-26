// 西门子 S7-200 SMART 第一版只读分析（输出点条件追溯 / 简化读写审计 / 语义化对比摘要）。
// 复用解码产物：语义索引.json（blocks/nets/instructions 的 reads/writes/calls 与 symbols）、程序.lad（原生 LAD 文本）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function parseLadNetworks(text) {
  const map = new Map()
  let block = ''
  let net = ''
  let buf = []
  const flush = () => {
    if (block && net !== '') map.set(block + '\u0000' + net, buf.slice())
    buf = []
  }
  for (const raw of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    const mb = /^##\s+(.+?)\s*$/.exec(line)
    if (mb) {
      flush()
      block = mb[1].trim()
      net = ''
      continue
    }
    const mn = /^Network\s+(\d+)\s*$/.exec(line.trim())
    if (mn) {
      flush()
      net = mn[1]
      continue
    }
    if (block && net !== '') buf.push(line)
  }
  flush()
  return map
}

export function loadSmartAnalysis(dir) {
  const idxPath = join(dir, '语义索引.json')
  if (!existsSync(idxPath)) throw new Error('找不到 语义索引.json，请先解码该工程: ' + idxPath)
  const idx = JSON.parse(readFileSync(idxPath, 'utf8'))
  const ladPath = join(dir, '程序.lad')
  const lad = existsSync(ladPath) ? readFileSync(ladPath, 'utf8') : ''
  return {
    index: idx,
    lad,
    nets: parseLadNetworks(lad),
    symbols: idx.symbols || [],
    blocks: idx.blocks || [],
    netByKey: (() => {
      const m = new Map()
      for (const b of idx.blocks || []) for (const n of b.nets || []) m.set(b.name + '\u0000' + n.net, { block: b.name, net: n })
      return m
    })(),
  }
}

function symMaps(symbols) {
  const byAddr = new Map(); const byName = new Map()
  for (const s of symbols || []) {
    const a = String(s.address || '').trim().toLowerCase()
    const n = String(s.name || '').trim().toLowerCase()
    if (a) byAddr.set(a, s)
    if (n) byName.set(n, s)
  }
  return { byAddr, byName }
}

function addrToken(text) {
  return String(text || '').replace(/^"|"$/g, '').trim()
}

function matchAddr(addr, queries) {
  const a = String(addr || '').trim().toLowerCase()
  for (const q of queries) {
    const qq = String(q || '').trim().toLowerCase()
    if (!qq) continue
    if (a === qq) return true
    if (!qq.includes('.') && (a === qq || a.startsWith(qq + '.'))) return true
  }
  return false
}

function buildWriteIndex(model) {
  const list = []
  for (const b of model.blocks) {
    for (const n of b.nets || []) {
      for (const ins of n.instructions || []) {
        for (const w of ins.writes || []) {
          list.push({ addr: addrToken(w), block: b.name, net: n.net, netObj: n, ins })
        }
      }
    }
  }
  return list
}

function symFor(model, sm, addr) {
  const a = String(addr || '').trim().toLowerCase()
  return sm.byAddr.get(a) || null
}

function symText(s) {
  if (!s) return ''
  const bits = [s.address || '', s.type || '', s.comment || ''].filter(Boolean)
  return bits.join('，')
}

function netLad(model, block, net, maxLines = 16) {
  const lines = model.nets.get(block + '\u0000' + String(net)) || []
  if (!lines.length) return []
  const out = []
  for (const ln of lines) {
    if (out.length >= maxLines) { out.push('  …（网络文本过长，截断）'); break }
    if (ln.trim() === '') { if (out.length && out[out.length - 1] !== '') out.push('') ; continue }
    out.push('  ' + ln)
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  return out
}

export function smartTrace(model, target, depth = 3, format = 'text') {
  const { symbols } = model
  const sm = symMaps(symbols)
  const input = String(target || '').trim()
  const sym = sm.byName.get(input.toLowerCase()) || sm.byAddr.get(input.toLowerCase()) || null
  const queries = [input]
  if (sym) {
    if (sym.address) queries.push(sym.address)
    if (sym.name) queries.push(sym.name)
  }
  const writeIndex = buildWriteIndex(model)
  const targetWrites = writeIndex.filter((w) => matchAddr(w.addr, queries))
  const unresolved = []
  const refsSeen = new Map()
  let nodes = 0
  const maxNodes = 80

  function noteUnresolved(token, where, reason) {
    if (!unresolved.some((u) => u.token === token && u.at === where)) unresolved.push({ token, at: where, reason })
  }

  function buildWrite(w, level, path) {
    if (nodes >= maxNodes) return { truncated: true }
    nodes++
    const ins = w.ins
    const reads = [...new Set([...(ins.reads || []), ...(w.netObj.reads || [])].map(addrToken))]
    const refs = []
    for (const t of reads) {
      if (refs.length >= 24) break
      const s = symFor(model, sm, t)
      const ref = { token: t, symbol: s ? { name: s.name, address: s.address, type: s.type, comment: s.comment } : null, info: symText(s), writes: [], children: [], uses: s ? (s.reads || []).slice(0, 4).map((x) => `${x.block} N${x.net}#${x.index}`) : [] }
      if (!s) noteUnresolved(t, `${w.block} N${w.net}#${ins.index}`, '未在符号表/语义索引中找到')
      const wl = writeIndex.filter((x) => matchAddr(x.addr, [t]))
      ref.writes = wl.slice(0, 4).map((x) => ({ block: x.block, net: x.net, index: x.ins.index }))
      if (level < depth && wl.length && nodes < maxNodes) {
        const key = String(t).toLowerCase()
        if (path.has(key)) ref.cycle = true
        else {
          const next = new Set(path); next.add(key)
          for (const cw of wl.slice(0, 4)) {
            const k2 = cw.block + '\u0000' + cw.net + '\u0000' + cw.ins.index
            if (next.has(k2)) { ref.cycle = true; continue }
            const nx = new Set(next); nx.add(k2)
            ref.children.push(buildWrite(cw, level + 1, nx))
          }
        }
      }
      refs.push(ref)
    }
    return {
      block: w.block, net: w.net, index: ins.index, op: ins.op, text: ins.text,
      lad: netLad(model, w.block, w.net), refs,
      unknown: ins.unknown || [],
    }
  }

  const writes = targetWrites.slice(0, 8).map((w) => buildWrite(w, 0, new Set([w.block + '\u0000' + w.net + '\u0000' + w.ins.index])))
  const timing = []
  const hmi = []
  for (const b of model.blocks) for (const n of b.nets || []) for (const ins of n.instructions || []) {
    const op = String(ins.op || '').toUpperCase()
    if (/^(TON|TOF|TONR|CTU|CTD|CTUD|R_TRIG|F_TRIG|RS|SR)/.test(op)) {
      timing.push({ block: b.name, net: n.net, index: ins.index, op, text: ins.text, reads: ins.reads || [], writes: ins.writes || [] })
    }
  }
  for (const s of symbols) {
    const c = String(s.comment || '')
    if (/屏|触摸|HMI|通信|上位|设定|参数/.test(c)) hmi.push({ address: s.address, name: s.name, type: s.type, comment: c, writes: s.writes || [], reads: s.reads || [] })
  }
  const result = {
    target: input, symbol: sym ? { name: sym.name, address: sym.address, type: sym.type, comment: sym.comment, writes: sym.writes || [], reads: sym.reads || [] } : null,
    writeCount: targetWrites.length, writes, timing, hmi, unresolved,
    unknownInstructions: (model.index.blocks || []).flatMap((b) => (b.nets || []).flatMap((n) => (n.instructions || []).filter((i) => (i.unknown || []).length || /^\?|unknown/.test(String(i.op || ''))).map((i) => ({ block: b.name, net: n.net, index: i.index, op: i.op, text: i.text, unknown: i.unknown || [] })))),
    truncated: nodes >= maxNodes,
  }
  if (format === 'json') return result
  const L = []
  L.push('== 西门子 S7-200 SMART 输出点条件追溯（第一版，只读）==')
  L.push('目标: ' + input)
  if (result.symbol) {
    const s = result.symbol
    L.push(`符号: ${s.name}；地址=${s.address || '-'}；类型=${s.type || '-'}；注释=${s.comment || '-'}；写入 ${s.writes.length} 处，读取 ${s.reads.length} 处`)
  } else {
    L.push('符号: 未在符号表中找到精确符号（按地址/名称匹配写入点）')
  }
  L.push(`写入点: ${result.writeCount} 处（显示前 ${writes.length} 处；递归深度 ${depth}，节点上限 80）`)
  if (!targetWrites.length) L.push('未找到写入点：目标可能由未校验库块、间接寻址或 HMI 直接按地址写入。')
  function renderWrite(w, indent = '') {
    if (w.truncated) { L.push(indent + '（后续节点超过上限，省略）'); return }
    L.push(indent + `写入点 ${w.block} N${w.net} 指令#${w.index}: ${w.text}`)
    if (w.lad && w.lad.length) {
      L.push(indent + '  LAD 网络:')
      for (const ln of w.lad) L.push(indent + '    ' + ln)
    }
    if (w.unknown && w.unknown.length) L.push(indent + '  未解析指令/操作数: ' + w.unknown.join('；'))
    if (w.refs.length) {
      L.push(indent + '  引用符号:')
      for (const r of w.refs) {
        let s = `${indent}    - ${r.token}`
        if (r.symbol) s += `（${r.info || (r.symbol.name + ' ' + r.symbol.address)}）`
        if (r.writes.length) s += ' → 写入点 ' + r.writes.map((x) => `${x.block} N${x.net}#${x.index}`).join('、')
        if (r.uses && r.uses.length) s += '（使用点 ' + r.uses.join('、') + '）'
        if (r.cycle) s += '（循环/已展开）'
        L.push(s)
        for (const ch of r.children || []) renderWrite(ch, indent + '      ')
      }
    } else {
      L.push(indent + '  引用符号: 无')
    }
  }
  writes.forEach((w, i) => { L.push(''); L.push(`── 写入点 ${i + 1}/${writes.length} ──`); renderWrite(w, '') })
  if (hmi.length) {
    L.push(''); L.push('HMI／外部参数符号（按符号表注释筛出；默认值/屏写入需按工程确认）:')
    for (const h of hmi.slice(0, 20)) L.push(`  - ${h.name || '-'}（${h.address}，${h.type || '-'}）：${h.comment}`)
    if (hmi.length > 20) L.push(`  ... 其余 ${hmi.length - 20} 条见 --format json`)
  }
  if (timing.length) {
    L.push(''); L.push('状态／时序依赖指令（TON/TOF/CTU/R_TRIG 等；内部计时/计数逻辑未展开）:')
    for (const t of timing.slice(0, 20)) L.push(`  - ${t.block} N${t.net}#${t.index}: ${t.text}${t.reads.length ? '（读 ' + t.reads.join('、') + '）' : ''}${t.writes.length ? '（写 ' + t.writes.join('、') + '）' : ''}`)
    if (timing.length > 20) L.push(`  ... 其余 ${timing.length - 20} 条见 --format json`)
  }
  if (unresolved.length) {
    L.push(''); L.push('未解析项:')
    for (const u of unresolved.slice(0, 25)) L.push(`  - ${u.token} @ ${u.at}：${u.reason}`)
  }
  if (result.unknownInstructions.length) {
    L.push(''); L.push('工程内未解析指令/操作数（语义索引标记）:')
    for (const x of result.unknownInstructions.slice(0, 12)) L.push(`  - ${x.block} N${x.net}#${x.index}: ${x.text}${x.unknown.length ? '（' + x.unknown.join('；') + '）' : ''}`)
    if (result.unknownInstructions.length > 12) L.push(`  ... 其余 ${result.unknownInstructions.length - 12} 条见 --format json`)
  }
  L.push(''); L.push('边界：静态展开基于语义索引与原生 LAD 文本；LAD 条件树按网络原样展示，并联/分支语义以 LAD 为准；库块内部、间接寻址与未校验块不展开，见未解析项；不替代编译、软件实开与现场确认。')
  return L.join('\n')
}

export function smartScanCheck(model, format = 'text') {
  const { blocks, symbols } = model
  const sm = symMaps(symbols)
  const blockNames = blocks.map((b) => b.name)
  const callsOf = (b) => [...new Set((b.nets || []).flatMap((n) => n.calls || []))]
  const order = []
  const seen = new Set()
  const visit = (name, depth = 0) => {
    if (!name || seen.has(name) || depth > 12) return
    seen.add(name)
    order.push(name)
    const b = blocks.find((x) => x.name === name)
    if (b) for (const c of callsOf(b)) visit(c, depth + 1)
  }
  const main = blockNames.includes('主程序') ? '主程序' : blockNames[0]
  visit(main)
  for (const n of blockNames) if (!seen.has(n)) visit(n)
  const orderIdx = new Map(order.map((n, i) => [n, i]))
  const interrupt = new Set(order.filter((n) => /中断|HSC|INT/i.test(n) && n !== main))
  const wmap = new Map(); const rmap = new Map()
  const addLoc = (map, addr, loc) => {
    const k = String(addr || '').trim(); if (!k) return
    if (!map.has(k)) map.set(k, [])
    if (!map.get(k).some((x) => x.block === loc.block && x.net === loc.net && x.index === loc.index)) map.get(k).push(loc)
  }
  for (const b of blocks) for (const n of b.nets || []) for (const ins of n.instructions || []) {
    const loc = { block: b.name, net: n.net, index: ins.index, text: ins.text }
    for (const w of ins.writes || []) addLoc(wmap, addrToken(w), loc)
    for (const r of ins.reads || []) addLoc(rmap, addrToken(r), loc)
  }
  const keyOf = (loc) => [orderIdx.get(loc.block) ?? 9999, loc.net || 0, loc.index || 0]
  const cmp = (a, b) => { const ka = keyOf(a), kb = keyOf(b); return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2] }
  const label = (addr) => { const s = sm.byAddr.get(String(addr).toLowerCase()); return s && s.name ? `${addr}（${s.name}${s.comment && s.comment !== s.name ? '：' + s.comment : ''}）` : addr }
  const findings = { high: [], mid: [], info: [] }
  for (const [addr, writes0] of wmap) {
    const writes = writes0.slice().sort(cmp)
    const s = sm.byAddr.get(addr.toLowerCase())
    const namec = String((s && (s.name || s.comment)) || '')
    const isTC = /^[TC]\d+$/i.test(addr)
    const isState = /Step|状态|步骤|步序/i.test(namec) || isTC
    if (isState && writes.length > 1) {
      findings.high.push({ cat: 'C-4 边沿/状态多处改写', symbol: addr, detail: `${label(addr)} 有 ${writes.length} 个写入点`, writes: writes.slice(0, 8), reads: (rmap.get(addr) || []).slice(0, 6) })
      continue
    }
    if (writes.length > 1) findings.high.push({ cat: 'C-1 同周期多写', symbol: addr, detail: `${label(addr)} 有 ${writes.length} 个写入点`, writes: writes.slice(0, 8), reads: (rmap.get(addr) || []).slice(0, 6) })
  }
  for (const [addr, reads0] of rmap) {
    const writes = (wmap.get(addr) || []).slice().sort(cmp)
    if (!writes.length) continue
    const reads = reads0.slice().sort(cmp)
    const firstW = keyOf(writes[0])
    const early = reads.filter((r) => { const k = keyOf(r); return k[0] < firstW[0] || (k[0] === firstW[0] && (k[1] < firstW[1] || (k[1] === firstW[1] && k[2] < firstW[2]))) })
    if (early.length) findings.mid.push({ cat: 'C-2 读先于写', symbol: addr, detail: `${label(addr)} 首个写入前有 ${early.length} 个读点（按主程序-子程序顺序近似；可能读到上一周期值或初值）`, reads: early.slice(0, 6), writes: writes.slice(0, 4) })
  }
  const ext = []
  for (const s of symbols) {
    const c = String(s.comment || '')
    if (/屏|触摸|HMI|通信|上位/.test(c)) {
      const a = String(s.address || '')
      const w = (wmap.get(a) || []).slice().sort(cmp)
      const r = (rmap.get(a) || []).slice().sort(cmp)
      ext.push({ address: a, name: s.name, type: s.type, comment: c, writes: w, reads: r, programWrite: w.length > 0 })
      if (w.length > 0) findings.mid.push({ cat: 'C-5 外部写与程序写同地址', symbol: a, detail: `${label(a)} 注释含屏/外部，且程序有 ${w.length} 个写入点`, writes: w.slice(0, 6), reads: r.slice(0, 6) })
    }
  }
  const onlyWrite = []; const onlyRead = []
  const allAddrs = new Set([...wmap.keys(), ...rmap.keys()])
  for (const a of allAddrs) {
    const w = wmap.get(a) || []; const r = rmap.get(a) || []
    if (w.length && !r.length) onlyWrite.push(a)
    else if (r.length && !w.length) onlyRead.push(a)
  }
  const summary = {
    blocks: blockNames.length, symbols: symbols.length, nets: blocks.reduce((n, b) => n + (b.nets || []).length, 0),
    order, interruptBlocks: [...interrupt], high: findings.high.length, mid: findings.mid.length, external: ext.length,
    onlyWritten: onlyWrite.length, onlyRead: onlyRead.length, hasTaskConfig: false,
  }
  const res = { summary, findings, external: ext, onlyWritten: onlyWrite.slice(0, 20).map(label), onlyRead: onlyRead.slice(0, 20).map(label) }
  if (format === 'json') return res
  const L = []
  L.push('== 西门子 S7-200 SMART 简化版读写审计（第一版，只读）==')
  L.push(`对象：${summary.blocks} 个块、${summary.nets} 个网络、${summary.symbols} 个符号；无 Task Configuration 多任务模型`)
  L.push(`近似执行顺序（主程序→CALL→子程序；中断块 ${summary.interruptBlocks.join('、') || '无'} 单列）：${order.join(' → ') || '未识别'}`)
  L.push(`概览：高 ${summary.high} 项；中 ${summary.mid} 项；HMI/外部符号 ${summary.external} 个；只写不读 ${summary.onlyWritten} 个；只读不写 ${summary.onlyRead} 个`)
  const fmt = (xs) => (xs || []).map((x) => `${x.block} N${x.net}#${x.index}`).join('、') || '无'
  for (const [k, title] of [['high', '高'], ['mid', '中']]) {
    L.push(''); L.push(`## ${title}（${findings[k].length}）`)
    if (!findings[k].length) L.push('- 无')
    for (const f of findings[k].slice(0, 25)) {
      L.push(`- ${f.cat}：${f.symbol} — ${f.detail}`)
      L.push(`  写入：${fmt(f.writes)}；读取：${fmt(f.reads)}`)
    }
    if (findings[k].length > 25) L.push(`- ... 其余 ${findings[k].length - 25} 项见 --format json`)
  }
  L.push(''); L.push('## 提示（只写不读 / 只读不写 样例）')
  L.push('- 只写不读：' + (res.onlyWritten.join('、') || '无'))
  L.push('- 只读不写：' + (res.onlyRead.join('、') || '无'))
  L.push(''); L.push(`## HMI／外部符号（按符号表注释含 屏/触摸/HMI/通信/上位，共 ${ext.length} 个；程序同址写入 ${ext.filter((x) => x.programWrite).length} 个）`)
  for (const x of ext.slice(0, 12)) L.push(`- ${x.name || '-'}（${x.address}，${x.type || '-'}）：${x.comment}；程序写 ${x.writes.length}，读 ${x.reads.length}`)
  if (ext.length > 12) L.push(`- ... 其余 ${ext.length - 12} 个见 --format json`)
  L.push(''); L.push('边界：SMART 无 Task Configuration；执行顺序按主程序→CALL→子程序/中断静态近似，不等于 PLC 实际扫描时序；库块内部、间接寻址、未校验块未展开；不替代编译、软件实开与现场确认。')
  return L.join('\n')
}

function normInstr(r) {
  const ops = (r.operands || []).map((x) => String(x).trim()).filter(Boolean)
  return `${String(r.instr || '?').trim()} ${ops.join(',')}`.trim()
}

function countMap(arr) {
  const m = new Map()
  for (const x of arr) m.set(x, (m.get(x) || 0) + 1)
  return m
}

function msAdded(a, b) {
  const ca = countMap(a), cb = countMap(b); const out = []
  for (const [x, n] of cb) { const d = n - (ca.get(x) || 0); for (let i = 0; i < d; i++) out.push(x) }
  return out
}

export function smartSemanticSummary(o, n, labels = {}) {
  const L = []
  const oldBlocks = [...new Set((o.records || []).map((r) => r.pou))]
  const newBlocks = [...new Set((n.records || []).map((r) => r.pou))]
  const blockByName = (p) => {
    const m = new Map()
    for (const r of p.records || []) { if (!m.has(r.pou)) m.set(r.pou, []); m.get(r.pou).push(normInstr(r)) }
    return m
  }
  const om = blockByName(o), nm = blockByName(n)
  const addedBlocks = newBlocks.filter((b) => !oldBlocks.includes(b))
  const removedBlocks = oldBlocks.filter((b) => !newBlocks.includes(b))
  const changed = []
  const noise = []
  for (const b of newBlocks) {
    if (!oldBlocks.includes(b)) continue
    const a = om.get(b) || [], c = nm.get(b) || []
    const added = msAdded(a, c), removed = msAdded(c, a)
    const sameOrder = a.length === c.length && a.every((x, i) => x === c[i])
    const onlyOrder = added.length === 0 && removed.length === 0 && !sameOrder
    if (added.length || removed.length) changed.push({ block: b, added, removed })
    else if (onlyOrder) noise.push({ block: b, kind: '指令顺序变化' })
    else {
      // 检查仅偏移/记录顺序差异：记录文本序列相同，只是 off 不同，算噪音
      const oSeq = (o.records || []).filter((r) => r.pou === b).map((r) => normInstr(r)).join('\n')
      const nSeq = (n.records || []).filter((r) => r.pou === b).map((r) => normInstr(r)).join('\n')
      if (oSeq === nSeq) noise.push({ block: b, kind: '记录偏移/索引变化（指令无变化）' })
    }
  }
  const symMap = (p) => {
    const m = new Map()
    for (const s of p.userSyms || []) { const a = String(s.addr || s.address || '').trim(); if (a) m.set(a, String(s.name || '').trim()) }
    return m
  }
  const os = symMap(o), ns = symMap(n)
  const symAdded = [...ns.keys()].filter((a) => !os.has(a)).map((a) => `${a}=${ns.get(a)}`)
  const symRemoved = [...os.keys()].filter((a) => !ns.has(a)).map((a) => `${a}=${os.get(a)}`)
  const symChanged = [...ns.keys()].filter((a) => os.has(a) && os.get(a) !== ns.get(a)).map((a) => `${a}: ${os.get(a)} → ${ns.get(a)}`)
  const semanticCount = changed.length + addedBlocks.length + removedBlocks.length + symAdded.length + symRemoved.length + symChanged.length
  L.push('# SMART 工程语义对比摘要（第一版）')
  L.push('')
  L.push(`- 旧：${labels.labelOld || '旧工程'}`)
  L.push(`- 新：${labels.labelNew || '新工程'}`)
  L.push(`- 生成：${new Date().toLocaleString('zh-CN')}`)
  L.push('')
  L.push('## 结论')
  L.push('')
  if (!semanticCount) L.push(`**无内容语义变化。**${noise.length ? ` ${noise.length} 个块仅有偏移/顺序噪音。` : ''}`)
  else L.push(`**语义变化：${changed.length} 个块有指令增删、${addedBlocks.length} 个新增块、${removedBlocks.length} 个删除块、符号表 +${symAdded.length}/-${symRemoved.length}/改名 ${symChanged.length}；噪音块 ${noise.length} 个。**`)
  L.push('')
  if (addedBlocks.length) L.push('- 新增块：' + addedBlocks.join('、'))
  if (removedBlocks.length) L.push('- 删除块：' + removedBlocks.join('、'))
  if (symAdded.length) L.push('- 符号表新增：' + symAdded.slice(0, 20).join('、') + (symAdded.length > 20 ? ' 等' : ''))
  if (symRemoved.length) L.push('- 符号表移除：' + symRemoved.slice(0, 20).join('、') + (symRemoved.length > 20 ? ' 等' : ''))
  if (symChanged.length) L.push('- 符号表改名：' + symChanged.slice(0, 20).join('、') + (symChanged.length > 20 ? ' 等' : ''))
  if (addedBlocks.length || removedBlocks.length || symAdded.length || symRemoved.length || symChanged.length) L.push('')
  if (changed.length) {
    L.push('## 块内指令变化')
    L.push('')
    for (const it of changed) {
      L.push(`### ${it.block}`)
      for (const s of it.added.slice(0, 8)) L.push('- + ' + s)
      if (it.added.length > 8) L.push(`- + ... 其余 ${it.added.length - 8} 条（用 --full 看完整报告）`)
      for (const s of it.removed.slice(0, 8)) L.push('- - ' + s)
      if (it.removed.length > 8) L.push(`- - ... 其余 ${it.removed.length - 8} 条（用 --full 看完整报告）`)
      L.push('')
    }
  }
  if (noise.length) {
    L.push('## 噪音')
    L.push('')
    for (const x of noise) L.push(`- ${x.block}：${x.kind}`)
    L.push('')
  }
  L.push('说明：块内指令按去偏移后的指令与操作数序列做多重集对比；符号表按地址对比名称；SMART 无 ST 声明区，未做“受影响输出点”反向展开（可配合 smart-trace）。需要原块清单/调用链/I-O/符号表完整报告用 full=true。')
  return L.join('\n')
}
