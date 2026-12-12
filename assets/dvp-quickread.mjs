/**
 * 台达 DVP 自动速读层：从 `dvp_tools.py nets` 的网络明细与解码报告的设备注释，
 * 生成两份给模型先读的产物：
 *   速读.md      每个网络一行，条件/动作/写地址/读地址
 *   地址索引.csv  程序里出现的地址、名称、读写、涉及网络
 *
 * 只做压缩与索引，不解释语义、不猜业务名；名称全部取自工程自己的设备注释。
 * 原始 解码报告.md 与 程序速览.md 不动，作为逐条核对时的证据。
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const QUICKREAD_NAME = '速读.md'
export const ADDRESS_INDEX_NAME = '地址索引.csv'

/** 最后一个操作数是写入目标的指令。 */
const WRITE_LAST = new Set([
  'MOV', 'DMOV', 'MUL', 'DMUL', 'MUL16', 'MUL32', 'DIV', 'DIV32',
  'ADD', 'DADD', 'SUB', 'DSUB', 'RAND', 'OUT', 'SET', 'RST',
])

/** 写一段连续位区的指令：只保留区间，不逐位展开。 */
const RANGE_WRITE = new Set(['ZRST'])

/** 地址类型排序。 */
const TYPE_ORDER = { X: 0, Y: 1, M: 2, S: 3, T: 4, C: 5, D: 6 }

/**
 * 判断一个 token 是不是地址。
 * @param {string} token - 指令 token。
 * @returns {boolean} 是否地址。
 */
function isAddress(token) {
  return /^[XYMSTCD]\d+$/.test(String(token || ''))
}

/**
 * 地址自然排序：先按类型，再按号。
 * @param {string} a - 地址 A。
 * @param {string} b - 地址 B。
 * @returns {number} 排序值。
 */
function compareAddress(a, b) {
  const ma = /^([XYMSTCD])(\d+)$/.exec(a)
  const mb = /^([XYMSTCD])(\d+)$/.exec(b)
  if (ma === null || mb === null) return a.localeCompare(b, 'zh')
  return (TYPE_ORDER[ma[1]] - TYPE_ORDER[mb[1]]) || (Number(ma[2]) - Number(mb[2]))
}

/**
 * 取一条指令里出现的全部地址。
 * @param {string} instruction - 一条指令。
 * @returns {string[]} 地址。
 */
function addressesIn(instruction) {
  const out = []
  const seen = new Set()
  for (const match of String(instruction).matchAll(/\b([XYMSTCD])(\d+)\b/g)) {
    const addr = `${match[1]}${match[2]}`
    if (seen.has(addr)) continue
    seen.add(addr)
    out.push(addr)
  }
  return out
}

/**
 * 解析一条指令的写入目标与写区间。
 * @param {string} instruction - 一条指令。
 * @returns {{ writes: Set<string>, ranges: string[] }} 写入集合与区间。
 */
function writeTargets(instruction) {
  const parts = String(instruction).trim().split(/\s+/)
  const op = parts[0]
  const writes = new Set()
  const ranges = []
  if (RANGE_WRITE.has(op)) {
    if (isAddress(parts[1]) && isAddress(parts[2])) ranges.push(`${parts[1]}..${parts[2]}`)
    return { writes, ranges }
  }
  if (op === 'TMR' || op === 'DCNT' || op === 'INC' || op === 'DINC') {
    if (isAddress(parts[1])) writes.add(parts[1])
    return { writes, ranges }
  }
  if (op === 'DBON') {
    if (isAddress(parts[2])) writes.add(parts[2])
    return { writes, ranges }
  }
  if (WRITE_LAST.has(op)) {
    const last = parts[parts.length - 1]
    if (isAddress(last)) writes.add(last)
  }
  return { writes, ranges }
}

/**
 * 解析 `dvp_tools.py nets` 的网络明细。
 * @param {string} text - 网络明细 Markdown。
 * @returns {Array<{ net: number, instructions: string[] }>} 网络列表。
 */
function parseNets(text) {
  const blocks = []
  const parts = String(text).split(/^## 段 /m)
  for (const part of parts.slice(1)) {
    const head = /^(\d+)（(\d+) 条）/.exec(part)
    if (head === null) continue
    const instructions = [...part.matchAll(/^\d+\. `([^`]*)`$/gm)].map(match => match[1].trim())
    blocks.push({ net: Number(head[1]), instructions })
  }
  return blocks
}

/**
 * 解析设备注释 TSV（或 `ADDR = 名称` 形式）。
 * @param {string} text - 注释文本。
 * @returns {Map<string, string>} 地址 → 名称。
 */
function parseNotes(text) {
  const notes = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trim() === '') continue
    const tab = line.indexOf('\t')
    if (tab > 0) {
      const addr = line.slice(0, tab).trim()
      const name = line.slice(tab + 1).trim()
      if (isAddress(addr) && name !== '') notes.set(addr, name)
      continue
    }
    const match = /^\s*([XYMSTCD]\d+)\s*=\s*(.+)$/.exec(line)
    if (match !== null) notes.set(match[1], match[2].trim())
  }
  return notes
}

/**
 * 把注释压成表头可用的短名：取第一个逗号/分号前的短语，超长截断。
 * @param {string} name - 设备注释。
 * @returns {string} 短名。
 */
function shortName(name) {
  const one = String(name).split(/[，,；;]/)[0].trim()
  return one.length > 18 ? `${one.slice(0, 18)}…` : one
}

/**
 * 把一条网络压缩成给模型读的一行。
 * @param {{ net: number, instructions: string[] }} block - 网络。
 * @param {Map<string, string>} notes - 地址名称。
 * @returns {{ net: number, title: string, code: string, writes: string, reads: string, writeList: string[], readList: string[], ranges: string[] }} 行数据。
 */
function readBlock(block, notes) {
  const writes = new Set()
  const reads = new Set()
  const ranges = []
  for (const instruction of block.instructions) {
    const target = writeTargets(instruction)
    for (const addr of target.writes) writes.add(addr)
    for (const range of target.ranges) ranges.push(range)
    for (const addr of addressesIn(instruction)) {
      if (target.writes.has(addr)) continue
      if (target.ranges.some(range => {
        const [start, end] = range.split('..')
        return addr === start || addr === end
      })) continue
      reads.add(addr)
    }
  }
  const code = block.instructions
    .filter(instruction => !/^(MPS|MRD|MPP)$/.test(instruction))
    .filter((instruction, index) => !(index === 0 && instruction === 'LD M1000'))
    .join('; ')
  const label = (addr) => {
    const name = notes.get(addr)
    return name === undefined ? addr : `${addr}(${name})`
  }
  const firstNamed = [...writes]
    .filter(addr => notes.has(addr))
    .map(addr => ({ addr, name: notes.get(addr) }))
    .sort((a, b) => shortName(a.name).length - shortName(b.name).length)[0]
  const title = firstNamed === undefined
    ? `段 ${block.net}`
    : `${shortName(firstNamed.name)}${writes.size > 4 ? ` 等${writes.size}路` : ''}`
  const writeList = [...writes].sort(compareAddress)
  const readList = [...reads].sort(compareAddress)
  const limit = 8
  const textOf = (list) => {
    const values = list.slice(0, limit).map(label)
    if (list.length > limit) values.push(`…共 ${list.length}`)
    return values.join('、') || '-'
  }
  return {
    net: block.net,
    title,
    code,
    writes: textOf(writeList),
    reads: textOf(readList),
    writeList,
    readList,
    ranges,
  }
}

/**
 * CSV 单元格转义。
 * @param {unknown} value - 值。
 * @returns {string} 单元格文本。
 */
function csvCell(value) {
  const text = String(value === undefined || value === null ? '' : value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/**
 * Markdown 表格单元格转义。
 * @param {unknown} value - 值。
 * @returns {string} 单元格文本。
 */
function mdCell(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * 由网络明细与设备注释生成速读层。
 * @param {string} netsText - `dvp_tools.py nets` 的输出。
 * @param {string} notesText - `ADDR\t名称` 的注释表。
 * @param {string} outDir - 解码产物目录。
 * @param {string} projectPath - 工程文件路径（标题用）。
 * @returns {{ ok: boolean, text: string }} 结果。
 */
export function buildQuickRead(netsText, notesText, outDir, projectPath) {
  const blocks = parseNets(netsText)
  if (blocks.length === 0) return { ok: false, text: '网络明细为空，速读层没生成' }
  const notes = parseNotes(notesText)
  const rows = blocks.map(block => readBlock(block, notes))
  const total = blocks.reduce((sum, block) => sum + block.instructions.length, 0)
  const lines = [
    `# ${basename(projectPath)} 速读（自动生成）`,
    '',
    `- 规模: ${blocks.length} 个网络 / ${total} 条指令`,
    '- 省略: 每个网络起首的 `LD M1000`；`MPS/MRD/MPP` 栈操作。',
    '- 用法: 先读本表定位网络；按地址查 `地址索引.csv`；需要原文时再查 `解码报告.md` 或 `程序速览.md`。',
    '',
    '| N | 标题 | 指令 | 写 | 读 |',
    '|---:|---|---|---|---|',
  ]
  for (const row of rows) {
    lines.push(`| ${row.net} | ${mdCell(row.title)} | ${mdCell(row.code)} | ${mdCell(row.writes)} | ${mdCell(row.reads)} |`)
  }
  lines.push('', '## 未决', '', '- 指令表里未识别的记录、故障码注释与实现不一致处，仍以 `解码报告.md` 末尾和 `程序解读.md` 的未确证清单为准；本表不补猜。', '')

  const byAddress = new Map()
  for (const block of blocks) {
    block.instructions.forEach((instruction, index) => {
      // 写于/读于的定位＝段号#该段第几条指令（按指令表原顺序，从 1 起）。
      const ref = `段${block.net}#${index + 1}`
      const target = writeTargets(instruction)
      const touch = (addr, write) => {
        let item = byAddress.get(addr)
        if (item === undefined) {
          item = { networks: new Set(), w: new Set(), r: new Set() }
          byAddress.set(addr, item)
        }
        item.networks.add(block.net)
        if (write) item.w.add(ref)
        else item.r.add(ref)
      }
      for (const addr of addressesIn(instruction)) {
        touch(addr, target.writes.has(addr))
      }
      for (const range of target.ranges) {
        const [start, end] = range.split('..')
        touch(start, true)
        touch(end, true)
      }
    })
  }
  /** 引用列表：段号小的在前，同段按条号；超过 10 条只列前 10 条并计余数。 */
  const refsCell = (set) => {
    const list = [...set].sort((a, b) => {
      const [sa, ia] = a.slice(1).split('#').map(Number)
      const [sb, ib] = b.slice(1).split('#').map(Number)
      return sa - sb || ia - ib
    })
    const shown = list.slice(0, 10).join(' ')
    return list.length > 10 ? `${shown} 等${list.length}处` : shown
  }
  const csv = ['地址,名称,类型,读写,写于,读于,涉及单元,备注']
  for (const addr of [...byAddress.keys()].sort(compareAddress)) {
    const item = byAddress.get(addr)
    const role = item.w.size > 0 && item.r.size > 0 ? 'RW' : item.w.size > 0 ? 'W' : item.r.size > 0 ? 'R' : '?'
    const type = /^([XYMSTCD])/.exec(addr)[1]
    csv.push([addr, notes.get(addr) || '-', type, role, refsCell(item.w), refsCell(item.r), [...item.networks].sort((a, b) => a - b).join(' '), '写于/读于＝段号#该段第几条指令'].map(csvCell).join(','))
  }
  writeFileSync(join(outDir, QUICKREAD_NAME), `${lines.join('\n')}\n`, 'utf8')
  writeFileSync(join(outDir, ADDRESS_INDEX_NAME), `\ufeff${csv.join('\r\n')}\r\n`, 'utf8')
  return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
}

/**
 * 读文本；读不到返回空串。
 * @param {string} path - 文件。
 * @returns {string} 文本。
 */
function readText(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch (_missing) {
    return ''
  }
}

/**
 * 解析符号地址.tsv（SMART 的 `种类<TAB>名字<TAB>地址<TAB>类型`）。
 * @param {string} text - 表文本。
 * @returns {Map<string, { name: string, type: string }>} 地址 → 名称/类型。
 */
function parseSymbolTsv(text) {
  const out = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || /^种类\t/.test(line)) continue
    const cols = line.split('\t')
    if (cols.length < 3) continue
    const name = (cols[1] || '').trim()
    const addr = (cols[2] || '').trim()
    if (addr === '' || name === '') continue
    out.set(addr, { name, type: (cols[3] || '').trim() })
  }
  return out
}

/**
 * SMART 地址：I/Q/M/V/T/C/SM，可带 B/W/D/L 宽度与位号。
 * @param {string} text - 指令/正文。
 * @returns {string[]} 唯一地址。
 */
function smartAddresses(text) {
  const out = []
  const seen = new Set()
  for (const match of String(text).matchAll(/(?<![A-Za-z0-9_])(SM|[IQMVTSC])([XBWDL])?(\d+(?:\.\d+)?)(?![A-Za-z0-9_])/g)) {
    const addr = `${match[1]}${match[2] || ''}${match[3]}`
    if (seen.has(addr)) continue
    seen.add(addr)
    out.push(addr)
  }
  return out
}

/**
 * 解析 SMART 的 `程序.lad`：`## 块名` 与 `Network N`。
 * @param {string} text - 程序.lad。
 * @returns {Array<{ name: string, lines: string[], nets: Array<{ n: number, lines: string[] }> }>} 块。
 */
function parseLadBlocks(text) {
  const blocks = []
  let block
  let net
  for (const line of text.split(/\r?\n/)) {
    const head = /^##\s+(.+)$/.exec(line)
    if (head !== null) {
      block = { name: head[1].trim(), lines: [], nets: [] }
      blocks.push(block)
      net = undefined
      continue
    }
    if (block === undefined) continue
    const netHead = /^Network\s+(\d+)\s*$/.exec(line)
    if (netHead !== null) {
      net = { n: Number(netHead[1]), lines: [] }
      block.nets.push(net)
      continue
    }
    block.lines.push(line)
    if (net !== undefined) net.lines.push(line)
  }
  if (blocks.length === 0 && text.trim() !== '') blocks.push({ name: '程序', lines: text.split(/\r?\n/), nets: [] })
  return blocks
}

/**
 * 由读写标记得出索引角色。
 * @param {{ reads?: boolean, writes?: boolean }} item - 地址项。
 * @returns {'RW' | 'R' | 'W' | '?'} 角色。
 */
function roleOf(item) {
  if (item.reads && item.writes) return 'RW'
  if (item.reads) return 'R'
  if (item.writes) return 'W'
  return '?'
}

/**
 * 写地址索引 CSV。
 * @param {string} outDir - 输出目录。
 * @param {Array<{ addr: string, name: string, type: string, role?: string, where: string, note: string }>} rows - 行。
 * @returns {void}
 */
/** 引用列表：保持加入顺序；超过 10 条只列前 10 条并计余数。 */
function refsText(set) {
  const list = [...(set || [])]
  const shown = list.slice(0, 10).join(' ')
  return list.length > 10 ? `${shown} 等${list.length}处` : shown
}

function writeAddressCsv(outDir, rows) {
  const csv = ['地址,名称,类型,读写,写于,读于,涉及单元,备注']
  for (const row of rows) {
    csv.push([row.addr, row.name, row.type, row.role || '?', row.writes || '', row.reads || '', row.where, row.note].map(csvCell).join(','))
  }
  writeFileSync(join(outDir, ADDRESS_INDEX_NAME), `\ufeff${csv.join('\r\n')}\r\n`, 'utf8')
}

/** 触点/比较类指令：操作数全是读。 */
const SMART_READ_OPS = /^(LD|A|O|AN|ON|LDB|LDW|AB|AW|OB|OW|NOT)/i

/**
 * 从一条 LAD 指令判读写：触点读、线圈/置位/复位写、指令盒最后一个操作数写。
 * @param {string} line - `程序.lad` 的一行。
 * @param {(addr: string, role: 'R' | 'W' | '?') => void} touch - 记一个地址的角色。
 * @returns {void}
 */
function classifySmartLine(line, touch) {
  const clean = String(line).replace(/〔[^〕]*〕/g, '').trim()
  if (clean === '' || /^(Network|LPS|LRD|LPP|EU|ED|CALL)\b/i.test(clean)) return
  const match = /^(\S+)\s*(.*)$/.exec(clean)
  if (match === null) return
  const op = match[1]
  const rest = match[2] || ''
  const tokens = rest.split(',').map(part => part.trim()).filter(Boolean)
  const addresses = []
  for (const token of tokens) {
    for (const found of token.matchAll(/(?<![A-Za-z0-9_])(SM|[IQMVTSC])([XBWDL])?(\d+(?:\.\d+)?)(?![A-Za-z0-9_])/g)) {
      addresses.push(`${found[1]}${found[2] || ''}${found[3]}`)
    }
  }
  if (addresses.length === 0) return
  if (SMART_READ_OPS.test(op)) {
    for (const addr of addresses) touch(addr, 'R')
    return
  }
  if (/^(=|S|R)$/.test(op)) {
    touch(addresses[0], 'W')
    return
  }
  if (/^(TON|TOF|CTU|CTD|CTUD)$/i.test(op)) {
    touch(addresses[0], 'W')
    return
  }
  // 盒族判据：末位＝OUT（写），前位＝IN（读）。
  // 2026-12-11 补转换族（I_DI／D_I／I_R／R_I／DI_R／R_D 等）：这些盒同样是「IN, OUT」，
  // 旧表只收 MOV 与 I_B／B_I，I_DI 行整行落空，VD618 这类 OUT 地址在索引里成了问号。
  if (/^(MOV|MUL|DIV|ADD|SUB|INC|DEC|SHL|SHR|ROL|ROR|WAND|WOR|WXOR|TOD|BCD|I_B|B_I|I_DI|D_I|I_R|R_I|DI_R|R_D|ROUND|TRUNC|CEIL|FLOOR)/i.test(op)) {
    for (let i = 0; i < addresses.length; i += 1) touch(addresses[i], i === addresses.length - 1 ? 'W' : 'R')
    return
  }
  // 看不懂的单操作数指令（如 *I VW194）：只记出现，不猜读写。
  for (const addr of addresses) touch(addr, '?')
}

/**
 * 西门子 S7-200 SMART：把 `程序.lad` 按块/网络压成表，并生成地址索引。
 * @param {string} outDir - 解码产物目录。
 * @param {string} projectPath - 工程文件路径（标题用）。
 * @returns {{ ok: boolean, text: string }} 结果。
 */
export function buildSmartQuickRead(outDir, projectPath) {
  const symbols = parseSymbolTsv(readText(join(outDir, '符号地址.tsv')))
  const lad = readText(join(outDir, '程序.lad'))

  // 有网络级程序.lad：按块/网络压成表。
  if (lad !== '') {
    const blocks = parseLadBlocks(lad)
    if (blocks.length === 0) return { ok: false, text: '程序.lad 里没有块，速读层没生成' }
    const rows = []
    for (const block of blocks) {
      if (block.nets.length === 0) {
        const code = block.lines.join('; ').trim()
        if (code !== '') rows.push({ where: block.name, code, lines: block.lines })
        continue
      }
      for (const net of block.nets) {
        const code = net.lines.join('; ').trim()
        if (code !== '') rows.push({ where: `${block.name} N${net.n}`, code, lines: net.lines })
      }
    }
    const byAddress = new Map()
    const touch = (addr, role, where) => {
      let item = byAddress.get(addr)
      if (item === undefined) {
        item = { where: new Set(), name: (symbols.get(addr) || {}).name || '-', type: (symbols.get(addr) || {}).type || addr.replace(/[0-9.].*$/, ''), w: new Set(), r: new Set() }
        byAddress.set(addr, item)
      }
      item.where.add(where)
      if (role === 'W') item.w.add(where)
      if (role === 'R') item.r.add(where)
    }
    for (const row of rows) {
      for (const line of row.lines) classifySmartLine(line, (addr, role) => touch(addr, role, row.where))
      for (const addr of smartAddresses(row.code)) touch(addr, '?', row.where)
    }
    const md = [
      `# ${basename(projectPath)} 速读（SMART 自动生成）`,
      '',
      `- 规模: ${blocks.length} 块 / ${rows.length} 个网络（或整块）`,
      '- 用法: 先按块/网络读本表；要确认某条指令再查 `程序.lad`；地址按 `地址索引.csv` 查。',
      '- 读写角色: 触点读、线圈/置位/复位写、指令盒末位写；认不出的行只记位置，索引里的 `?` 就是这一类。',
      '',
      '| 块/网络 | LAD 指令 |',
      '|---|---|',
    ]
    for (const row of rows) md.push(`| ${mdCell(row.where)} | ${mdCell(row.code)} |`)
    md.push('', '## 未决', '', '- 读写归属、库块内部逻辑与未识别指令，仍以 `记录.json`、`元素记录.tsv` 和 `分析.md` 为准。', '')
    writeFileSync(join(outDir, QUICKREAD_NAME), `${md.join('\n')}\n`, 'utf8')
    writeAddressCsv(outDir, [...byAddress.entries()]
      .sort((a, b) => compareAddress(a[0], b[0]))
      .map(([addr, item]) => ({
        addr,
        name: item.name,
        type: item.type,
        role: roleOf({ reads: item.r.size > 0, writes: item.w.size > 0 }),
        writes: refsText(item.w),
        reads: refsText(item.r),
        where: [...item.where].join(' '),
        note: '写于/读于＝块#网络号；读写按触点/线圈/指令盒',
      })))
    return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
  }

  // 没有程序.lad（部分 .smart 解不出 LAD）：用元素记录做块级索引。
  const elements = []
  for (const line of readText(join(outDir, '元素记录.tsv')).split(/\r?\n/)) {
    if (line.trim() === '' || /^块\t序号\t指令\t操作数$/.test(line)) continue
    const cols = line.split('\t')
    if (cols.length < 3) continue
    elements.push({ block: (cols[0] || '').trim(), code: `${(cols[2] || '').trim()} ${(cols[3] || '').trim()}`.trim() })
  }
  if (elements.length === 0) return { ok: false, text: '没有 程序.lad，元素记录也为空，SMART 速读层没生成' }
  const byBlock = new Map()
  const byAddress = new Map()
  for (const element of elements) {
    if (element.block === '') continue
    let block = byBlock.get(element.block)
    if (block === undefined) {
      block = { count: 0, codes: [], addresses: new Set() }
      byBlock.set(element.block, block)
    }
    block.count += 1
    if (block.codes.length < 4) block.codes.push(element.code)
    for (const addr of smartAddresses(element.code)) {
      block.addresses.add(addr)
      let item = byAddress.get(addr)
      if (item === undefined) {
        item = { where: new Set(), name: (symbols.get(addr) || {}).name || '-', type: (symbols.get(addr) || {}).type || addr.replace(/[0-9.].*$/, '') }
        byAddress.set(addr, item)
      }
      item.where.add(element.block)
    }
  }
  const md = [
    `# ${basename(projectPath)} 速读（SMART 自动生成）`,
    '',
    `- 规模: ${byBlock.size} 块 / ${elements.length} 个元素`,
    '- 说明: 本工程没有 `程序.lad`，这里只做块级索引；完整指令看 `元素记录.tsv`。',
    '- 用法: 先按块定位，再按需读 `元素记录.tsv`；地址按 `地址索引.csv` 查。',
    '',
    '| 块 | 元素 | 地址数 | 前几条 |',
    '|---|---:|---:|---|',
  ]
  for (const [name, block] of byBlock) {
    md.push(`| ${mdCell(name)} | ${block.count} | ${block.addresses.size} | ${mdCell(block.codes.join('; '))} |`)
  }
  md.push('', '## 未决', '', '- 读写归属、库块内部逻辑与未识别指令，仍以 `记录.json`、`元素记录.tsv` 和 `分析.md` 为准。', '')
  writeFileSync(join(outDir, QUICKREAD_NAME), `${md.join('\n')}\n`, 'utf8')
  writeAddressCsv(outDir, [...byAddress.entries()]
    .sort((a, b) => compareAddress(a[0], b[0]))
    .map(([addr, item]) => ({ addr, name: item.name, type: item.type, where: [...item.where].join(' '), note: '元素记录出现位置；读写未拆' })))
  return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
}

/**
 * 去掉 ST 注释（// 与 (* ... *)），保留行结构。
 * @param {string} text - ST 文本。
 * @returns {string} 去注释文本。
 */
function stripStComments(text) {
  let inBlock = false
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    let clean = ''
    let i = 0
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf('*)', i)
        if (end < 0) { i = line.length; break }
        i = end + 2
        inBlock = false
        continue
      }
      if (line.startsWith('(*', i)) { inBlock = true; i += 2; continue }
      if (line.startsWith('//', i)) break
      clean += line[i]
      i += 1
    }
    out.push(clean)
  }
  return out.join('\n')
}

/**
 * 一条 ST 语句里的直址。
 * @param {string} text - 文本。
 * @returns {string[]} `%I/%Q/%M` 地址。
 */
function stAddresses(text) {
  return [...new Set([...String(text).matchAll(/%[IQM][XBWDL]?\d+(?:\.\d+)?/gi)].map(m => m[0]))]
}

/**
 * 一条 ST 语句里的地址：直址 + 符号名解析到地址。
 * @param {string} text - 文本。
 * @param {(name: string) => string | undefined} resolve - 符号名 → 地址。
 * @returns {string[]} 地址。
 */
function stAddressesWithSymbols(text, resolve) {
  const out = stAddresses(text)
  if (typeof resolve === 'function') {
    for (const match of String(text).matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)) {
      const addr = resolve(match[0])
      if (addr !== undefined) out.push(addr)
    }
  }
  return [...new Set(out)]
}

/**
 * 按 ST 语句分读写：`:=` 左侧写、右侧与条件读；`AT %` 声明不判。
 * @param {string} line - 去注释的一行。
 * @param {(addr: string, role: 'R' | 'W' | '?') => void} touch - 记角色。
 * @param {(name: string) => string | undefined} resolve - 符号名 → 地址。
 * @returns {void}
 */
function classifyStLine(line, touch, resolve) {
  const text = String(line).trim()
  if (text === '' || text.startsWith('#')) return
  if (/\bAT\s*%[IQM]/i.test(text)) {
    for (const addr of stAddresses(text)) touch(addr, '?')
    return
  }
  for (const statement of text.split(';')) {
    const body = statement.trim()
    if (body === '') continue
    if (!body.includes(':=')) {
      for (const addr of stAddressesWithSymbols(body, resolve)) touch(addr, 'R')
      continue
    }
    const segments = body.split(':=')
    for (let i = 0; i < segments.length; i += 1) {
      const role = i === segments.length - 1 ? 'R' : 'W'
      for (const addr of stAddressesWithSymbols(segments[i], resolve)) touch(addr, role)
    }
  }
}

/**
 * CoDeSys / LeadSys：ST 没有可靠网络边界，按 POU 生成索引；正文仍读 pous/<块>.txt。
 * @param {string} outDir - 解码产物目录。
 * @param {string} projectPath - 工程文件路径（标题用）。
 * @returns {{ ok: boolean, text: string }} 结果。
 */
export function buildCodesysQuickRead(outDir, projectPath) {
  let files = []
  try {
    files = readdirSync(join(outDir, 'pous'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.txt'))
      .map(entry => entry.name)
  } catch (_missing) {
    return { ok: false, text: '没有 pous 目录，CoDeSys 速读层没生成' }
  }
  if (files.length === 0) return { ok: false, text: 'pous 里没有 .txt，速读层没生成' }
  files.sort((a, b) => a.localeCompare(b, 'zh', { numeric: true }))
  const rows = []
  const byAddress = new Map()
  const symbolAddress = new Map()
  const addrNames = new Map()
  for (const file of files) {
    const lines = stripStComments(readText(join(outDir, 'pous', file))).split(/\r?\n/)
    for (const line of lines) {
      const at = /^\s*(\S+)\s+AT\s*(%[A-Za-z0-9_.]+)/.exec(line)
      if (at !== null) {
        symbolAddress.set(at[1], at[2])
        addrNames.set(at[2], at[1])
      }
    }
  }
  for (const file of files) {
    const body = readText(join(outDir, 'pous', file))
    if (body === '') continue
    const lines = stripStComments(body).split(/\r?\n/)
    const kindLine = lines.find(line => /^\s*(PROGRAM|FUNCTION_BLOCK|FUNCTION|INTERFACE|TYPE|VAR_GLOBAL)\b/i.test(line)) || ''
    const kind = kindLine === '' ? 'POU' : kindLine.trim().split(/\s+/)[0].toUpperCase()
    const decls = lines.filter(line => /^\s*\S+\s*:/.test(line)).length
    const rowsAddresses = []
    for (const line of lines) {
      for (const match of line.matchAll(/%[IQM][XBWDL]?\d+(?:\.\d+)?/gi)) rowsAddresses.push(match[0])
    }
    const unique = [...new Set(rowsAddresses)]
    const blockName = file.replace(/\.txt$/i, '')
    const touch = (addr, role, ref) => {
      let item = byAddress.get(addr)
      if (item === undefined) {
        item = { where: new Set(), name: addrNames.get(addr) || '-', type: addr.slice(0, 3), w: new Set(), r: new Set() }
        byAddress.set(addr, item)
      }
      item.where.add(blockName)
      if (role === 'W') item.w.add(ref)
      if (role === 'R') item.r.add(ref)
    }
    for (let li = 0; li < lines.length; li += 1) {
      classifyStLine(lines[li], (addr, role) => touch(addr, role, `${blockName}#L${li + 1}`), name => symbolAddress.get(name))
    }
    for (const addr of unique) touch(addr, '?', '')
    rows.push({ name: file.replace(/\.txt$/i, ''), kind, lines: lines.length, decls, addresses: unique, file: `pous/${file}` })
  }
  if (rows.length === 0) return { ok: false, text: 'pous 正文全读不到，速读层没生成' }
  const md = [
    `# ${basename(projectPath)} 速读（CoDeSys 自动生成）`,
    '',
    `- 规模: ${rows.length} 个 POU；ST 无可靠网络边界，按 POU 索引`,
    '- 用法: 先按 POU 名读本表，再打开对应 `pous/<块>.txt`；不要整份读全部 POU。',
    '- 地址数: ST 里直接写 `%I/%Q/%M` 的地址；符号变量未列地址时为空。',
    '- 地址索引: 写于/读于＝POU#行号；未用＝只在声明里或没按地址直接读写。',
    '',
    '| POU | 类型 | 行 | 声明行 | 地址数 | 文件 |',
    '|---|---|---:|---:|---:|---|',
  ]
  for (const row of rows) md.push(`| ${mdCell(row.name)} | ${mdCell(row.kind)} | ${row.lines} | ${row.decls} | ${row.addresses.length} | ${mdCell(row.file)} |`)
  md.push('', '## 未决', '', '- POU 内部调用关系、变量读写与未识别 ST 语法，仍以 `pous` 正文和 `工程内容报告.md` 为准。', '')
  writeFileSync(join(outDir, QUICKREAD_NAME), `${md.join('\n')}\n`, 'utf8')
  writeAddressCsv(outDir, [...byAddress.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh', { numeric: true }))
    .map(([addr, item]) => {
      const role = roleOf({ reads: item.r.size > 0, writes: item.w.size > 0 })
      const shown = role === '?' ? '未用' : role
      return {
        addr,
        name: item.name,
        type: item.type,
        role: shown,
        writes: refsText(item.w),
        reads: refsText(item.r),
        where: [...item.where].join(' '),
        note: shown === '未用' ? '仅声明或未在 ST 直接读写；可能由屏/外部写入' : '写于/读于＝POU#行号；ST 赋值左侧写、右侧与条件读',
      }
    }))
  return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
}

/**
 * 命令行入口：node dvp-quickread.mjs <网络明细.md> <注释.tsv> <输出目录> <工程路径>
 * @returns {void}
 */
function main() {
  const [netsFile, notesFile, outDir, projectPath] = process.argv.slice(2)
  if (!netsFile || !notesFile || !outDir || !projectPath) {
    console.error('用法: node dvp-quickread.mjs <网络明细.md> <注释.tsv> <输出目录> <工程路径>')
    process.exit(2)
  }
  const result = buildQuickRead(
    readFileSync(netsFile, 'utf8'),
    readFileSync(notesFile, 'utf8'),
    resolve(outDir),
    resolve(projectPath),
  )
  console.log(result.text)
  if (!result.ok) process.exit(1)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
