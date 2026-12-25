/**
 * 台达 DVP 自动速读层：从 `dvp_tools.py nets` 的网络明细与解码报告的设备注释，
 * 生成两份给模型先读的产物：
 *   速读.md      每个网络一行，条件/动作/写地址/读地址
 *   地址索引.csv  程序里出现的地址、名称、读写、涉及网络
 *
 * 只做压缩与索引，不解释语义、不猜业务名；名称全部取自工程自己的设备注释。
 * 原始 解码报告.md 与 程序速览.md 不动，作为逐条核对时的证据。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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
function legacyBuildQuickRead(netsText, notesText, outDir, projectPath) {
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
 * 台达 DVP 语义导航：从同一份网络明细/注释生成 语义索引.json，再派生 速读.md 与 地址索引.csv。
 * 每个网络仍是一行定位；不再把整段指令表塞进速读单元格，原文按需用 dvp_context.py 或报告查。
 */
export function buildQuickRead(netsText, notesText, outDir, projectPath) {
  const blocks = parseNets(netsText)
  if (blocks.length === 0) return { ok: false, text: '网络明细为空，速读层没生成' }
  const notes = parseNotes(notesText)
  const rows = blocks.map(block => readBlock(block, notes))
  const titleMap = new Map()
  try {
    for (const ln of readFileSync(join(outDir, '段名.tsv'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s*\t\s*(.+?)\s*$/.exec(ln)
      if (m) titleMap.set(Number(m[1]), m[2])
    }
  } catch (_noTitles) { /* 段名表可选 */ }
  // 原始指令表里的基础触点/栈操作不进“主要动作”，其余指令名按出现次数进摘要
  const BASIC = new Set(['LD', 'LDI', 'AND', 'ANI', 'OR', 'ORI', 'ANB', 'ORB', 'OUT', 'MPS', 'MRD', 'MPP', 'NOP', 'END'])
  const networks = []
  const symbols = new Map()
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const block = blocks[bi]
    const row = rows[bi]
    const ops = new Map()
    const insts = []
    for (let ii = 0; ii < block.instructions.length; ii += 1) {
      const text = block.instructions[ii]
      const op = text.trim().split(/\s+/)[0]
      if (!BASIC.has(op)) ops.set(op, (ops.get(op) || 0) + 1)
      const target = writeTargets(text)
      const rangeAddrs = new Set(target.ranges.flatMap(r => r.split('..')))
      const writes = [...new Set([...target.writes, ...rangeAddrs])].sort(compareAddress)
      const reads = addressesIn(text).filter(a => !target.writes.has(a) && !rangeAddrs.has(a))
      const ref = { net: block.net, index: ii + 1 }
      for (const a of writes) {
        if (!symbols.has(a)) symbols.set(a, { name: a, address: a, type: a[0], comment: notes.get(a) || '', writes: [], reads: [] })
        symbols.get(a).writes.push(ref)
      }
      for (const a of rangeAddrs) {
        if (!symbols.has(a)) symbols.set(a, { name: a, address: a, type: a[0], comment: notes.get(a) || '', writes: [], reads: [] })
        symbols.get(a).writes.push(ref)
      }
      for (const a of addressesIn(text)) {
        if (target.writes.has(a) || rangeAddrs.has(a)) continue
        if (!symbols.has(a)) symbols.set(a, { name: a, address: a, type: a[0], comment: notes.get(a) || '', writes: [], reads: [] })
        symbols.get(a).reads.push(ref)
      }
      insts.push({ index: ii + 1, text, op, writes, reads, ranges: target.ranges })
    }
    const mnemonics = [...ops.entries()].map(([op, n]) => n > 1 ? `${op}×${n}` : op).join(' ')
    // 动作摘要保留真正改变数据/状态的指令家族；纯触点为空的写“触点逻辑/输出”
    const action = mnemonics || ([...new Set(block.instructions.map(t => t.trim().split(/\s+/)[0]).filter(o => ['OUT', 'SET', 'RST'].includes(o)))].join(' ') || '触点逻辑')
    const title = titleMap.get(block.net) || row.title
    networks.push({ net: block.net, title, actions: action, instructions: insts, writes: row.writeList, reads: row.readList, ranges: row.ranges })
  }
  // 同一符号同一指令去重（区间写的起止地址可能同时出现在写集合）
  const syms = [...symbols.values()].sort((a, b) => compareAddress(a.address, b.address))
  for (const s of syms) {
    for (const role of ['writes', 'reads']) {
      const seen = new Set()
      s[role] = s[role].filter(r => { const k = `${r.net}#${r.index}`; if (seen.has(k)) return false; seen.add(k); return true }).sort((a, b) => a.net - b.net || a.index - b.index)
    }
  }
  let rawUnknown = ''
  try {
    const rep = readFileSync(join(outDir, '解码报告.md'), 'utf8')
    const m = /未识别记录[\s\S]*?共\s*(\d+)\s*条/.exec(rep)
    if (m) rawUnknown = m[1]
  } catch (_noReport) { /* 报告可缺席 */ }
  const idx = { schema: 1, plc: 'delta-dvp', project: basename(projectPath), networks, symbols: syms, notesCount: notes.size, unrecognizedRecords: rawUnknown === '' ? null : Number(rawUnknown) }
  writeFileSync(join(outDir, '语义索引.json'), `${JSON.stringify(idx, null, 2)}\n`, 'utf8')
  const total = blocks.reduce((n, b) => n + b.instructions.length, 0)
  const labelOf = (addr) => { const s = symbols.get(addr); return s && s.comment ? `${addr}(${shortName(s.comment)})` : addr }
  const listCell = (list) => { const shown = list.slice(0, 8).map(labelOf).join('、'); return (shown || '-') + (list.length > 8 ? ` …共${list.length}` : '') }
  const md = [
    `# ${basename(projectPath)} 速读（台达DVP语义导航）`, '',
    `- 范围：${blocks.length} 个网络 / ${total} 条指令；设备注释 ${notes.size} 条。${rawUnknown === '' ? '' : `解码报告另记未识别记录 ${rawUnknown} 条。`}`,
    '- **AI 先读 速读.md**：每网络一行给段名、主要动作、写/读地址；写有设备注释的地址会带短名。',
    '- 要看某段原文：`dvp_context.py <解码目录> --network N`；查谁读写某地址：`--address D670`；设备注释/未决推断回 `解码报告.md`。',
    '- `语义索引.json` 是同一份结构化索引（逐条指令、读写、引用），`地址索引.csv` 由它派生；`程序速览.md` 是右侧栏文字梯形图，不作AI入口。', '',
    '| 网络 | 段名/短题 | 主要动作 | 写 | 读 |', '|---:|---|---|---|---|',
  ]
  for (const n of networks) md.push(`| ${n.net} | ${mdCell(n.title)} | ${mdCell(n.actions)} | ${mdCell(listCell(n.writes))} | ${mdCell(listCell(n.reads))} |`)
  md.push('', '## 读法边界', '', '- 读写按指令操作数判定：写目标在写列，其余地址出现为读；区间传送只列起止地址。`?名`、`?CMP(关系)`及未识别记录是推断/未决，不能当已确认指令。原文与段号以 `解码报告.md` 和 `dvp_context.py` 返回的指令为准。', '')
  writeFileSync(join(outDir, QUICKREAD_NAME), `${md.join('\n')}\n`, 'utf8')
  const refsCell = (arr) => { const v = arr.map(r => `段${r.net}#${r.index}`); return v.length > 10 ? `${v.slice(0, 10).join(' ')} 等${v.length}处` : v.join(' ') }
  const csv = ['地址,名称,类型,读写,写于,读于,涉及单元,备注']
  for (const s of syms) {
    const role = s.writes.length && s.reads.length ? 'RW' : s.writes.length ? 'W' : s.reads.length ? 'R' : '?'
    const nets = [...new Set([...s.writes, ...s.reads].map(r => r.net))].sort((a, b) => a - b).join(' ')
    csv.push([s.address, s.comment || '-', s.type, role, refsCell(s.writes), refsCell(s.reads), nets, '写于/读于＝段号#该段第几条指令'].map(csvCell).join(','))
  }
  writeFileSync(join(outDir, ADDRESS_INDEX_NAME), `\ufeff${csv.join('\r\n')}\r\n`, 'utf8')
  const idxPath = join(outDir, '00-索引.md')
  if (existsSync(idxPath)) {
    let txt = readFileSync(idxPath, 'utf8')
    const block = ['## 文件', '',
      '| 文件 | 读者 | 说明 |', '|---|---|---|',
      '| 速读.md | AI | 语义导航：每网络一行给段名、主要动作、写/读地址 |',
      '| 语义索引.json | AI／查询工具 | 单一结构化索引：逐条指令、写读、符号注释与引用 |',
      '| 地址索引.csv | AI／人 | 地址→类型、注释名、读写点（段号#该段第几条指令） |',
      '| 解码报告.md | 核对 | 原始反汇编、设备注释、推断对照与未识别记录 |',
      '| 程序速览.md | 人（右侧栏） | 文字梯形图阅读件，不重复作为AI入口 |', '',
      '## 怎么查（按问题挑一条，别整份读文件）', '',
      '- 某地址谁写谁读 → `python dvp_context.py <解码目录> --address D670`（或 --symbol D670）；先读速读.md定位网络。',
      '- 某网络逐条原文 → `dvp_context.py <解码目录> --network N`，或 `ladder-dvp` from/to 取梯形图。',
      '- 设备注释/未识别记录/推断可信度 → 只查 `解码报告.md` 对应小节；`?名`是推断，未识别记录不等同已支持指令。', '',
      '## 读法', '',
      '- **AI 先读 速读.md**：按网络定位段名、主要动作与写读地址；再按需用 `dvp_context.py` 取一段或一个地址的上下文。',
      '- `程序速览.md`、原始报告不作默认通读；地址索引与速读由同一份 `语义索引.json` 派生。工程改动后重新解码，旧索引即过期。', '', ''].join('\n')
    if (/## 文件[\s\S]*?(?=## 网络定位)/.test(txt)) txt = txt.replace(/## 文件[\s\S]*?(?=## 网络定位)/, block)
    writeFileSync(idxPath, txt, 'utf8')
  }
  return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n语义索引: ${join(outDir, '语义索引.json')}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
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
function legacyBuildSmartQuickRead(outDir, projectPath) {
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
 * 西门子 S7-200 SMART 地址读写导航：读 元素记录.tsv（原生单元派生的索引流）与 符号地址.tsv 生成 语义索引.json，
 * 再派生 速读.md 与 地址索引.csv（只供地址读写定位，不表达拓扑；00-目录.md 由 decode-pack.mjs 一次写全）。
 */
export function buildSmartQuickRead(outDir, projectPath) {
  const symText = readText(join(outDir, '符号地址.tsv'))
  const symbolsByAddr = parseSymbolTsv(symText)
  const nameToAddr = new Map()
  for (const line of symText.split(/\r?\n/)) {
    if (line.trim() === '' || /^种类\t/.test(line)) continue
    const cols = line.split('\t')
    const name = (cols[1] || '').trim()
    const addr = (cols[2] || '').trim()
    if (name && addr) nameToAddr.set(name, addr)
  }
  const lad = readText(join(outDir, '程序.lad'))
  const elements = readText(join(outDir, '元素记录.tsv'))
  const elemLines = elements.split(/\r?\n/)
  let blocks = []
  let source = ''
  // 2026-12-24 起：程序.lad 是原生 LAD 文字梯形图（给人/AI 看拓扑），不再拿来切指令；
  // 语义索引/地址索引只吃「元素记录.tsv」里由原生单元派生的平铺索引流（块 网络 指令 操作数）。
  if (elemLines[0] === '块\t网络\t指令\t操作数') {
    source = '元素记录.tsv（原生 LAD 单元派生索引）'
    const bm = new Map()
    for (const line of elemLines.slice(1)) {
      if (line.trim() === '') continue
      const cols = line.split('\t')
      if (cols.length < 3) continue
      const block = (cols[0] || '').trim()
      const net = Number((cols[1] || '').trim()) || null
      const code = `${(cols[2] || '').trim()} ${(cols[3] || '').trim()}`.trim()
      if (block === '' || code === '') continue
      let b = bm.get(block)
      if (!b) { b = { name: block, lines: [], nets: [] }; bm.set(block, b); blocks.push(b) }
      let n = b.nets.find(x => x.n === net)
      if (!n) { n = { n: net, lines: [] }; b.nets.push(n) }
      n.lines.push(code)
    }
  } else {
    // 兼容旧归档（本次改版前解出的产物）：旧 程序.lad 是平铺指令流。新解码不会再走这一支。
    source = lad !== '' && lad.trim().startsWith('# LAD 指令序列') ? '旧版程序.lad（平铺，仅兼容）' : '元素记录.tsv（旧版索引）'
    if (lad !== '' && !lad.includes('原生 LAD 文字梯形图')) {
      blocks = parseLadBlocks(lad)
      for (const b of blocks) {
        if (b.nets.length === 0 && b.lines.some(x => x.trim() !== '')) b.nets.push({ n: null, lines: b.lines.filter(x => x.trim() !== '') })
      }
    } else {
      const raw = []
      for (const line of elemLines) {
        if (line.trim() === '' || /^块\t/.test(line)) continue
        const cols = line.split('\t')
        if (cols.length < 3) continue
        const block = (cols[0] || '').trim()
        const net = Number((cols[1] || '').trim()) || null
        const code = `${(cols[2] || '').trim()} ${(cols[3] || '').trim()}`.trim()
        if (block !== '' && code !== '') raw.push({ block, net, code })
      }
      const bm = new Map()
      for (const e of raw) {
        let b = bm.get(e.block)
        if (!b) { b = { name: e.block, lines: [], nets: [] }; bm.set(e.block, b); blocks.push(b) }
        let n = b.nets.find(x => x.n === e.net)
        if (!n) { n = { n: e.net, lines: [] }; b.nets.push(n) }
        n.lines.push(e.code)
      }
    }
  }
  if (blocks.length === 0) return { ok: false, text: '没有 元素记录.tsv 的索引指令流或旧版 程序.lad，SMART 速读层没生成' }
  const readOp = (op) => /^(LD|LDI?|A|AN|O|ON|OR|ORI|NOT)$/i.test(op) || /^(LDB|LDW|LDD|AB|AW|AD|OB|OW|OD|AI|AO|AC)(<=|>=|<>|=|<|>)$/i.test(op)
  const contactNoise = (op) => /^(LPS|LRD|LPP|EU|ED|NOP)$/i.test(op)
  const mathBox = /^(MOV|MUL|DIV|ADD|SUB|INC|DEC|SHL|SHR|ROL|ROR|WAND|WOR|WXOR|TOD|BCD|I_B|B_I|I_DI|D_I|I_R|R_I|DI_R|R_D|ROUND|TRUNC|CEIL|FLOOR)/i
  const timerBox = /^(TON|TOF|TONR|TU|TD|CTU|CTD|CTUD|CTU_PV|CTD_PV)/i
  const blocksOut = []
  const symbols = new Map()
  // 先纳入符号表所有具名地址，未引用也会保留在索引里
  for (const [addr, info] of symbolsByAddr.entries()) symbols.set(addr, { name: info.name, address: addr, type: info.type || addr.replace(/[0-9.].*$/, ''), comment: info.name, writes: [], reads: [], places: [] })
  const resolveOperand = (tok) => {
    const t = String(tok || '').replace(/〔[^〕]*〕/g, '').trim()
    const q = /^"([^"]+)"$/.exec(t)
    if (q) return nameToAddr.get(q[1]) || null
    const m = /^(SM|[IQMVTSC])([XBWDL])?(\d+(?:\.\d+)?)$/.exec(t)
    return m ? t : null
  }
  const splitOperands = (rest) => {
    const out = []
    let cur = '', quote = false
    for (const ch of String(rest)) {
      if (ch === '"') quote = !quote
      if (ch === ',' && !quote) { out.push(cur.trim()); cur = '' } else cur += ch
    }
    if (cur.trim() !== '') out.push(cur.trim())
    return out
  }
  let totalInstr = 0
  const note = (addr, role, ref) => {
    if (!addr) return
    let s = symbols.get(addr)
    if (!s) { s = { name: addr, address: addr, type: addr.replace(/[0-9.].*$/, ''), comment: '', writes: [], reads: [], places: [] }; symbols.set(addr, s) }
    s[role].push(ref)
  }
  for (const block of blocks) {
    const netsOut = []
    for (const net of block.nets) {
      const netKey = net.n === null ? block.name : `${block.name} N${net.n}`
      const insts = []
      const ops = new Map()
      const calls = []
      let idx = 0
      for (const rawLine of net.lines) {
        const text = String(rawLine).trim()
        if (text === '') continue
        idx += 1
        const m = /^(\S+)\s*(.*)$/.exec(text)
        if (!m) continue
        const op = m[1]
        const rest = m[2] || ''
        const operands = splitOperands(rest)
        const addrOps = operands.map(x => ({ raw: x, addr: resolveOperand(x) }))
        const withAddr = addrOps.filter(x => x.addr)
        const writes = [], reads = [], unknown = []
        if (/^CALL$/i.test(op)) {
          if (rest.trim()) calls.push(rest.trim())
        } else if (contactNoise(op)) {
          // 栈/边沿不涉及地址
        } else if (readOp(op)) {
          for (const x of withAddr) reads.push(x.addr)
        } else if (/^(=|S|R)$/.test(op)) {
          if (withAddr.length > 0) writes.push(withAddr[0].addr)
        } else if (timerBox.test(op)) {
          if (withAddr.length > 0) writes.push(withAddr[0].addr)
          for (const x of withAddr.slice(1)) reads.push(x.addr)
        } else if (mathBox.test(op)) {
          if (withAddr.length > 0) writes.push(withAddr[withAddr.length - 1].addr)
          for (const x of withAddr.slice(0, -1)) reads.push(x.addr)
        } else {
          for (const x of withAddr) unknown.push(x.addr)
        }
        const ref = { block: block.name, net: net.n, index: idx }
        const place = net.n === null ? block.name : `${block.name} N${net.n}` + `#${idx}`
        for (const a of writes) note(a, 'writes', ref)
        for (const a of reads) note(a, 'reads', ref)
        for (const a of unknown) note(a, 'writes', ref) // 未识别指令只占位：不参与读写角色；在 places 里记未知
        for (const a of [...writes, ...reads, ...unknown]) { const s = symbols.get(a); if (s && !s.places.includes(place)) s.places.push(place) }
        if (!contactNoise(op) && !readOp(op)) ops.set(op, (ops.get(op) || 0) + 1)
        insts.push({ index: idx, op, text, writes: [...new Set(writes)], reads: [...new Set(reads)], unknown: [...new Set(unknown)] })
        totalInstr += 1
      }
      const act = [...ops.entries()].map(([o, n]) => n > 1 ? `${o}×${n}` : o)
      if (calls.length > 0) act.push('CALL:' + calls.join('、'))
      netsOut.push({ net: net.n, title: net.n === null ? block.name : `${block.name} N${net.n}`, actions: act.join(' ') || '触点逻辑', instructions: insts, writes: [...new Set(insts.flatMap(x => x.writes))], reads: [...new Set(insts.flatMap(x => x.reads))], calls })
    }
    blocksOut.push({ name: block.name, nets: netsOut })
  }
  const syms = [...symbols.values()].sort((a, b) => compareAddressSmart(a.address, b.address))
  // 未识别指令的地址：仅出现在 unknown，不冒充写，不计入 writes/reads；撤掉上面的占位记账
  for (const s of syms) {
    for (const role of ['writes', 'reads']) {
      const seen = new Set()
      s[role] = s[role].filter(r => { const k = `${r.block}#${r.net ?? ''}#${r.index}`; if (seen.has(k)) return false; seen.add(k); return true })
    }
    s.places = [...new Set(s.places)]
  }
  // 若上面把 unknown 记入 writes，这里按指令实际角色重建符号读写，避免未识别地址被误报为写
  for (const s of syms) { s.writes = []; s.reads = [] }
  for (const b of blocksOut) for (const n of b.nets) for (const x of n.instructions) {
    for (const a of x.writes) { const s = symbols.get(a); if (s) s.writes.push({ block: b.name, net: n.net, index: x.index }) }
    for (const a of x.reads) { const s = symbols.get(a); if (s) s.reads.push({ block: b.name, net: n.net, index: x.index }) }
  }
  const idx = { schema: 1, plc: 'siemens-smart', project: basename(projectPath), source, blocks: blocksOut, symbols: syms }
  writeFileSync(join(outDir, '语义索引.json'), `${JSON.stringify(idx, null, 2)}\n`, 'utf8')
  const labelOf = (addr) => { const s = symbolsByAddr.get(addr); return s && s.name ? `${addr}(${shortName(s.name)})` : addr }
  const listCell = (arr) => { const shown = arr.slice(0, 8).map(labelOf).join('、'); return (shown || '-') + (arr.length > 8 ? ` …共${arr.length}` : '') }
  const md = [
    `# ${basename(projectPath)} 速读（西门子S7-200 SMART语义导航）`, '',
    `- 范围（地址读写索引）：${blocksOut.length} 块 / ${blocksOut.reduce((n, b) => n + b.nets.length, 0)} 个有指令的网络 / ${totalInstr} 条索引项；来源 ${source}。`,
    '- **用途边界**：本表只做地址读写定位；它由原生单元派生的平铺索引流统计，**不表达串并联、多分支、触点极性**。讲逻辑、讲拓扑读 `程序.lad`（原生 LAD 文字梯形图），或按网络取 `ladder-auto` / `smart-lad`。',
    '- 要某网络的索引项：`smart_context.py <解码目录> --network <块名> --net <原生网络号>` 或 `--block <块名>`；查地址谁写谁读：`--address <地址>`；查符号：`--symbol <符号名>`。',
    '- `语义索引.json` 收索引指令、写读点与符号表；`地址索引.csv` 由它派生；两者都只服务读写定位。`元素记录.tsv`是这份索引的来源表，不是梯形图。', '',
    '- **覆盖范围**：本页、语义索引与地址索引只依据 `元素记录.tsv` 的原生可读块；原生未校验块（库块等）的内部代码不在其中。多行库调用盒的连接实参见 `库调用实参.tsv`（按原生引脚单元的标签与方向映射，接口表只补类型；引脚与实参数目对不上才按原顺序列实参并标未校验）。要判某地址是否只在某个块出现，查 `地址出现.tsv`（编译侧全块出现索引，只证出现、不判读写）。', '',
    '| 块/网络 | 主要动作 | 写 | 读 |', '|---|---|---|---|',
  ]
  for (const b of blocksOut) for (const n of b.nets) md.push(`| ${mdCell(n.title)} | ${mdCell(n.actions)} | ${mdCell(listCell(n.writes))} | ${mdCell(listCell(n.reads))} |`)
  md.push('', '## 边界', '', '- 本表是地址读写索引，不是梯形图：平铺索引流不保留串并联与多分支。讲拓扑以 `程序.lad` 或 `ladder-auto`/`smart-lad` 的原生 LAD 文字图为准，且其中标「未校验」的网络不出图。', '- 触点/比较只读；线圈、置位/复位、定时器/计数器与算术指令盒按 IN 读、OUT 写判定；识别不了的指令只标在指令的 unknown 与地址索引的 `?`，不冒充已定读写。符号以 `符号地址.tsv` 为准，未命名地址只给地址。', '')
  writeFileSync(join(outDir, QUICKREAD_NAME), `${md.join('\n')}\n`, 'utf8')
  const csv = ['地址,名称,类型,读写,写于,读于,涉及单元,备注']
  const refs = (arr) => { const v = arr.map(r => `${r.block} N${r.net ?? '-'}#${r.index}`); return v.length > 10 ? `${v.slice(0, 10).join(' ')} 等${v.length}处` : v.join(' ') }
  for (const s of syms) {
    // 地址索引只列程序里出现过的地址；符号表里从未引用的声明仍保留在语义索引，角色为空引用
    if (s.writes.length === 0 && s.reads.length === 0) continue
    const role = s.writes.length && s.reads.length ? 'RW' : s.writes.length ? 'W' : 'R'
    const where = [...new Set([...s.writes, ...s.reads].map(r => r.net === null ? r.block : `${r.block} N${r.net}`))].join(' ')
    csv.push([s.address, s.comment || '-', s.type, role, refs(s.writes), refs(s.reads), where, '写于/读于＝块 网络#该网络第几条指令；未识别指令不判角色'].map(csvCell).join(','))
  }
  writeFileSync(join(outDir, ADDRESS_INDEX_NAME), `\ufeff${csv.join('\r\n')}\r\n`, 'utf8')
  // 00-目录.md 的读法/文件表由解码打包处（decode-pack.mjs）按原生出图口径一次写全，这里不再二次改写。
  return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n语义索引: ${join(outDir, '语义索引.json')}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
}

function compareAddressSmart(a, b) {
  const ma = /^(SM|[IQMVTSC])/.exec(a), mb = /^(SM|[IQMVTSC])/.exec(b)
  const order = { I: 0, Q: 1, M: 2, V: 3, S: 4, T: 5, C: 6, SM: 7 }
  const ta = ma ? order[ma[1]] : 99, tb = mb ? order[mb[1]] : 99
  if (ta !== tb) return ta - tb
  const na = parseFloat(a.replace(/^[A-Z]+[XBWDL]?/, '')) || 0, nb = parseFloat(b.replace(/^[A-Z]+[XBWDL]?/, '')) || 0
  return na - nb || a.localeCompare(b)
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
  const idxFile = join(outDir, '语义索引.json')
  if (!existsSync(idxFile)) return { ok: false, text: '缺少 语义索引.json（read_project.py 未生成语义索引）' }
  let idx
  try { idx = JSON.parse(readFileSync(idxFile, 'utf8')) } catch (e) { return { ok: false, text: `语义索引.json 读取失败: ${e.message}` } }
  const objects = Array.isArray(idx.objects) ? idx.objects : []
  const symbols = Array.isArray(idx.symbols) ? idx.symbols : []
  const readable = objects.filter(o => o.mode !== 'raw-evidence')
  if (readable.length === 0) return { ok: false, text: '语义索引里没有可读源码对象' }
  const raw = objects.filter(o => o.mode === 'raw-evidence')
  const order = { TASK: 0, PROGRAM: 1, ACTION: 2, FUNCTION_BLOCK: 3, METHOD: 4, FUNCTION: 5, VAR_GLOBAL: 6, TYPE: 7 }
  readable.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || String(a.name).localeCompare(String(b.name), 'zh', { numeric: true }))
  const brief = s => String(s || '').replace(/\s+/g, ' ').replace(/\|/g, '／').slice(0, 150)
  const md = [
    `# ${basename(projectPath)} 速读（CoDeSys 语义导航）`,
    '',
    `- 范围: ${readable.length} 个可读代码对象（pous/）；${raw.length} 个原始串证据已分流 raw/，非可信ST，不参与调用和符号索引。`,
    '- **AI 先读 速读.md**：本页按任务、程序、动作给角色与调用关系；要正文或条件细节，只打开对应 `pous/<对象>.txt`，行号即文件实际行号。',
    '- 查变量/地址：`地址索引.csv`（同一份语义索引派生）或 `语义索引.json`；按对象/符号取上下文用 codesys_context.py。',
    '- `程序速览.md` 是右侧栏全文阅读件，不是AI入口；`工程内容报告.md`、`全部字符串.txt`、`raw/` 是取证件。',
    '',
    '## 任务入口',
    '',
    '| 任务 | 挂载程序 |',
    '|---|---|',
  ]
  for (const o of readable.filter(x => x.kind === 'TASK')) md.push(`| ${mdCell(o.name)} | ${mdCell((o.task_programs || []).join('、') || '（无）')} |`)
  md.push('', '## 程序、动作与功能块', '', '| 对象 | 类型 | 归属 | 调用 / 被调用 | 说明 |', '|---|---|---|---|---|')
  for (const o of readable.filter(x => ['PROGRAM', 'ACTION', 'FUNCTION_BLOCK', 'METHOD', 'FUNCTION'].includes(x.kind))) {
    const calls = (o.calls || []).filter(c => c.scope === 'project').map(c => c.target_name || c.name)
    const uniqCalls = [...new Set(calls)]
    const ext = (o.calls || []).filter(c => c.scope === 'external').length
    const rel = []
    if (uniqCalls.length > 0) rel.push('调用 ' + uniqCalls.join('、'))
    if (ext > 0) rel.push(`库/外部调用${ext}处`)
    if ((o.called_by || []).length > 0) rel.push('被 ' + o.called_by.join('、') + ' 调用')
    md.push(`| ${mdCell(o.name)} | ${mdCell(o.kind)} | ${mdCell(o.parent || '')} | ${mdCell(rel.join('；'))} | ${mdCell(brief(o.summary))} |`)
  }
  md.push('', '## 全局声明与类型', '')
  for (const o of readable.filter(x => ['VAR_GLOBAL', 'TYPE'].includes(x.kind))) {
    md.push(`- **${o.name}**（${o.kind}，${o.declarations ? o.declarations.length : 0} 项）：${brief(o.summary) || o.file}`)
  }
  if (raw.length > 0) md.push('', '## 原始串证据（不是程序）', '', `- ${raw.length} 个对象：${raw.map(o => o.name).join('、')}。文件在 raw/，仅供核对设备属性或无法还原的原始串。`)
  const namedAddr = symbols.filter(s => s.address && s.name !== '-').length
  md.push('', '## 符号与地址', '', `- 语义索引共 ${symbols.length} 个声明符号，其中具名带地址 ${namedAddr} 个；读写位置见地址索引.csv。`)
  md.push('', '## 边界', '', '- 调用关系来自可读ST里的显式 `名称(...)`；外部库/函数只计数不展开。变量读写按赋值左值判写、其他出现判读；结构体成员与间接指针只记到被识别到的符号。源码与行号以 `pous/` 为准。', '')
  writeFileSync(join(outDir, QUICKREAD_NAME), `${md.join('\n')}\n`, 'utf8')
  // 同步修 00-索引.md 的文件清单与读法，避免旧文案把速读说成网络表或把速览当AI入口
  const idxPath = join(outDir, '00-索引.md')
  if (existsSync(idxPath)) {
    let txt = readFileSync(idxPath, 'utf8')
    const filesBlock = ['## 文件', '', '| 文件 | 读者 | 说明 |', '|---|---|---|',
      `| pous/ | 人＋AI | 可读源码 ${readable.length} 个：PROGRAM、ACTION、METHOD、FUNCTION_BLOCK、TYPE、全局变量等，ST 正文与所在行号以此为准 |`,
      `| raw/ | 仅核对 | 原始串证据 ${raw.length} 个，含设备属性或未能还原的元数据；不是可信ST，不参与调用/变量索引 |`,
      '| 速读.md | AI | 语义导航：先看任务入口、程序/动作职责与调用，再按需读 pous |',
      '| 语义索引.json | AI／查询工具 | 单一结构化索引：对象、调用、called_by、声明符号、读写点；地址索引由它派生 |',
      '| 地址索引.csv | AI／人 | 带地址变量的读写点（对象#pous行号） |',
      '| 程序速览.md | 人（右侧栏） | 全文阅读件，不重复作为AI入口 |',
      '| 对象表.md / 项目树.md | 核对 | 对象归属、模式、父子树 |',
      '| 工程内容报告.md / 全部字符串.txt | 证据 | 原始导出，查不到时再定向检索 |', '', ''].join('\n')
    if (/## 文件[\s\S]*?(?=## 读法)/.test(txt)) txt = txt.replace(/## 文件[\s\S]*?(?=## 读法)/, filesBlock)
    const readBlock = ['## 读法', '',
      '- **AI 先读 速读.md**：按任务→程序→动作定位职责与调用；然后仅打开相关的 `pous/<对象>.txt`，或用 `codesys_context.py --object/--symbol/--address` 取上下文。',
      '- 变量/地址用 `地址索引.csv`；全文 `程序速览.md`、原始 `raw/` 与 `工程内容报告.md` 不先读。',
      '- 源码行号＝pous文件实际行号；工程改动后重新解码，旧索引即过期。', '', ''].join('\n')
    if (/## 读法[\s\S]*?(?=## POU\/对象清单)/.test(txt)) txt = txt.replace(/## 读法[\s\S]*?(?=## POU\/对象清单)/, readBlock)
    writeFileSync(idxPath, txt, 'utf8')
  }
  return { ok: true, text: `速读: ${join(outDir, QUICKREAD_NAME)}\n语义索引: ${idxFile}\n地址索引: ${join(outDir, ADDRESS_INDEX_NAME)}` }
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
