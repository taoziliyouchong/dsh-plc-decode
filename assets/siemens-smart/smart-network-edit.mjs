// 西门子 S7-200 SMART .smart：对指定 LAD 网络做已实证的单元级修改，另存新文件（纯文件操作，无第三方依赖）。
// 参数：input/output、pou（POU 名）、network（界面序号，从 1 起）、insertNcContacts[{row,col,symbol}]、setLiterals[{row,col,argIndex,value}]。
// 写入模型：被修改网络以未编译 LAD 形态写回（compiled_stl_count=0，保留全部梯形图单元）；其它网络与工程其余字节原样保留。
// 只做两件事：空水平连线单元改为串联常闭触点（符号须已存在于工程）；指令盒整数常量实参改为 0..255。不生成编译 STL、不启动软件。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { findPou, encodeNetwork, CELL } from './smart-lad-codec.mjs'

let gbkMap = null
export function encodeGbk(text) {
  const dec = new TextDecoder('gbk')
  if (gbkMap === null) {
    gbkMap = new Map()
    for (let lead = 0x81; lead <= 0xfe; lead++) for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (trail === 0x7f) continue
      let ch; try { ch = dec.decode(Uint8Array.of(lead, trail)) } catch { continue }
      if (ch.length === 1 && ch !== '\ufffd' && !gbkMap.has(ch)) gbkMap.set(ch, [lead, trail])
    }
  }
  const out = []
  for (const ch of text) { const cp = ch.codePointAt(0); if (cp >= 0x20 && cp <= 0x7e) out.push(cp); else { const p = gbkMap.get(ch); if (!p) throw new Error('GBK 无法编码字符: ' + ch); out.push(...p) } }
  return Buffer.from(out)
}

export function editSmartNetwork({ input, output, pou: pouName, network: networkNo, insertNcContacts = [], setLiterals = [] }) {
  if (!input || !output) throw new Error('需要输入与输出 .smart 路径')
  if (!pouName) throw new Error('必须给 pou：POU 名')
  networkNo = Number(networkNo)
  if (!Number.isInteger(networkNo) || networkNo < 1) throw new Error('network 必须是从 1 起的整数')
  if (!Array.isArray(insertNcContacts) || !Array.isArray(setLiterals) || (!insertNcContacts.length && !setLiterals.length)) throw new Error('至少给一个 insertNcContacts 或 setLiterals 操作')
  if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) throw new Error('输出不能等于输入，原件保留')

  const raw = fs.readFileSync(input)
  if (raw.length < 0x70 || raw.subarray(0, 4).toString('latin1') !== 'SH3\0') throw new Error('不是 SH3 头的 .smart 工程')
  const want = raw.readUInt32LE(0x6c); let body
  try { body = zlib.inflateSync(raw.subarray(0x70)) } catch (e) { throw new Error('zlib 解压失败: ' + e.message) }
  if (body.length !== want) throw new Error('解压长度与头部不符')
  const p = findPou(body, pouName)
  if (networkNo > p.networks.length) throw new Error(`POU「${pouName}」只有 ${p.networks.length} 个网络`)
  const net = p.networks[networkNo - 1]
  const before = { compiledStlCount: net.compiledStlCount, cells: net.ladCell.length }
  const changes = []
  let operandStyle = null, ncTemplate = null
  const contactVals = []
  for (const n of p.networks) for (const c of n.ladCell) {
    if (c.cellType === CELL.NC && !ncTemplate && c.cellSubtype === 3) ncTemplate = c
    if ((c.cellType === CELL.NO || c.cellType === CELL.NC) && c.argCount > 0 && c.arg[0].value) contactVals.push(c.arg[0].value)
  }
  if (insertNcContacts.length) {
    if (!contactVals.length) throw new Error('工程内找不到可对照的已有触点，拒写')
    if (contactVals.every(v => v.tokenForm === 1 && v.valueStr !== undefined)) operandStyle = 'symbol-text'
    else if (contactVals.every(v => v.tokenForm === 2 && v.valueStr === undefined && v.valueInt === undefined && v.offset !== undefined)) operandStyle = 'address-reference'
    else throw new Error('工程内触点操作数混有多种编码形态，未证实如何新建触点，拒写；未生成输出文件')
  }
  const AREA_BIT = { SM: { argType: 0, unnamed16: 2 }, I: { argType: 1 }, Q: { argType: 2 }, V: { argType: 16 }, M: { argType: 32 } }
  const parseNativeBitAddress = text => {
    let m = /^(SM|I|Q|M|V)(\d+)\.([0-7])$/i.exec(text)
    if (m) {
      const area = AREA_BIT[m[1].toUpperCase()]
      const byteNo = Number(m[2]), bit = Number(m[3]); if (!Number.isSafeInteger(byteNo) || byteNo > 0x1fffff) throw new Error('位地址越界: ' + text)
      return { argType: area.argType, unnamed16: area.unnamed16 ?? 0, offset: byteNo * 8 + bit }
    }
    m = /^(T|C)(\d+)$/i.exec(text)
    if (m) { const n = Number(m[2]); if (!Number.isSafeInteger(n) || n > 0xffffffff) throw new Error('地址编号越界: ' + text); return { argType: m[1].toUpperCase() === 'T' ? 64 : 128, unnamed16: 0, offset: n } }
    throw new Error('该工程触点采用地址引用编码，symbol 参数请给直接位地址（如 I0.0、M10.0、V10.0、SM0.0、T0），收到: ' + text)
  }
  const cellAt = (row, col) => {
    if (!Number.isInteger(row) || row < 0 || row > 31 || !Number.isInteger(col) || col < 0 || col > 31) throw new Error(`单元坐标非法 (${row},${col})`)
    const hits = net.ladCell.map((c, i) => ({ c, i })).filter(x => x.c.row === row && x.c.col === col)
    if (hits.length !== 1) throw new Error(`网络 ${networkNo} 中 (${row},${col}) 应恰好有 1 个单元，实得 ${hits.length}`)
    return hits[0]
  }
  for (const op of insertNcContacts) {
    const row = Number(op?.row), col = Number(op?.col), symbol = String(op?.symbol ?? '')
    if (!symbol) throw new Error('insertNcContacts 的 symbol 不能为空')
    let value
    if (operandStyle === 'symbol-text') {
      let gbk; try { gbk = encodeGbk(symbol) } catch (e) { throw new Error(e.message) }
      if (!gbk.length || gbk.length > 80) throw new Error('符号名长度不合法: ' + symbol)
      if (!body.includes(gbk)) throw new Error('工程里找不到符号「' + symbol + '」，串联触点拒写（避免写入未定义符号）')
      value = { valueType: 2, version: 3, unnamed2: 1, unnamed3: 0, fixed1: 1, unnamed5: 0, tokenForm: 1, tokenType: 0, memWidth: 1, argType: 0, valueStr: gbk.toString('latin1') }
    } else {
      const a = parseNativeBitAddress(symbol)
      const tpl = contactVals.find(v => v.argType === a.argType && v.tokenForm === 2)
      if (!tpl) throw new Error(`工程内没有 argType=${a.argType} 的原生地址引用触点可作编码对照，拒写: ${symbol}`)
      value = { ...tpl, argType: a.argType, offset: a.offset, unnamed16: a.unnamed16, unnamed17: undefined }
    }
    const { c, i } = cellAt(row, col)
    if (!(c.cellType === CELL.HORIZONTAL && c.cellSubtype === 5 && c.cellFlags === 0 && c.argCount === 0)) throw new Error(`(${row},${col}) 不是可替换的空水平连线单元，拒写`)
    const lbl = labelL => ({ flag0: 0, labelL, typeL: 1, labelR: '', typeR: 1 })
    // 标注盾牌与右列类型沿用工程自身的常闭触点版式；工程没有现成 NC 时才用已证实的符号文本记录版式。
    const labels = ncTemplate ? ncTemplate.labelLR.map(l => ({ ...l })) : [lbl(''), lbl('/'), lbl('')]
    const contact = { row, col, unnamed5: ncTemplate ? ncTemplate.unnamed5 : 0, cellType: CELL.NC, cellSubtype: 3, verticalLinesRightSide: 0, cellFlags: 0, labelLineCount: labels.length, labelLR: labels, argCount: 1, arg: [{ index: 0, value }] }
    net.ladCell[i] = contact
    changes.push({ op: 'insert-nc-contact', row, col, symbol, replacedCellType: c.cellType })
  }
  const literalLimit = (tokenType, memWidth) => {
    if (memWidth === 1) return 1
    if (tokenType === 1 || tokenType === 4) return ({ 2: 255, 4: 65535, 8: 0xffffffff })[memWidth] ?? -1
    if (tokenType === 2) return ({ 2: 127, 4: 32767, 8: 0x7fffffff })[memWidth] ?? -1
    return -1
  }
  for (const op of setLiterals) {
    const row = Number(op?.row), col = Number(op?.col), ai = Number(op?.argIndex), value = Number(op?.value)
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('setLiterals 目前只放行 0..4294967295 的非负整数常量')
    const { c } = cellAt(row, col)
    if (!Number.isInteger(ai) || ai < 0 || ai >= c.argCount || c.arg[ai].index === 0xffff || !c.arg[ai].value) throw new Error(`(${row},${col}) 实参 ${ai} 没有值，拒写`)
    const v = c.arg[ai].value
    if (v.tokenForm !== 1 || v.valueInt === undefined || ![1, 2, 4].includes(v.tokenType) || literalLimit(v.tokenType, v.memWidth) < 0) throw new Error(`(${row},${col}) 实参 ${ai} 不是已放行的整数常量形态，拒写`)
    const old = v.valueInt, oldEncoding = { tokenType: v.tokenType, memWidth: v.memWidth }
    if (value === 0) { v.tokenType = 2; v.memWidth = 1 }
    else if (value <= literalLimit(v.tokenType, v.memWidth)) { /* 保留原生类型与宽度：有符号/无符号、十进制/十六进制写法不动 */ }
    else if (value <= 1) { v.tokenType = 1; v.memWidth = 1 }
    else if (value <= 255) { v.tokenType = 1; v.memWidth = 2 }
    else if (value <= 65535) { v.tokenType = 1; v.memWidth = 4 }
    else if (value <= 0x7fffffff) { v.tokenType = 2; v.memWidth = 8 }
    else { v.tokenType = 1; v.memWidth = 8 }
    v.valueInt = value
    changes.push({ op: 'set-literal', row, col, argIndex: ai, from: old, to: value, encodingBefore: oldEncoding, encodingAfter: { tokenType: v.tokenType, memWidth: v.memWidth } })
  }
  net.index = networkNo - 1
  net.compiledStlCount = 0
  let encoded; try { encoded = encodeNetwork(net) } catch (e) { throw new Error('编码失败: ' + e.message) }
  const newBody = Buffer.concat([body.subarray(0, net.start), encoded, body.subarray(net.end)])
  const header = Buffer.from(raw.subarray(0, 0x70)); header.writeUInt32LE(newBody.length, 0x6c)
  const newRaw = Buffer.concat([header, zlib.deflateSync(newBody)])
  const back = zlib.inflateSync(newRaw.subarray(0x70))
  if (back.length !== newBody.length || newRaw.readUInt32LE(0x6c) !== back.length) throw new Error('回读解压长度不符')
  if (!back.subarray(0, net.start).equals(body.subarray(0, net.start))) throw new Error('未改动前缀不一致')
  if (!back.subarray(net.start + encoded.length).equals(body.subarray(net.end))) throw new Error('未改动后缀不一致')
  const p2 = findPou(back, pouName)
  if (p2.networks.length !== p.networks.length) throw new Error('回读网络数变化')
  const n2 = p2.networks[networkNo - 1]
  if (!back.subarray(n2.start, n2.end).equals(encoded)) throw new Error('目标网络回读不一致')
  if (n2.compiledStlCount !== 0 || n2.ladCellCount !== net.ladCell.length) throw new Error('回读目标形态不符')
  fs.writeFileSync(output, newRaw)
  return { output, bytes: newRaw.length, inflatedBefore: body.length, inflatedAfter: newBody.length, pou: p.name, network: networkNo, networkBytesBefore: net.end - net.start, networkBytesAfter: encoded.length, before, after: { compiledStlCount: n2.compiledStlCount, cells: n2.ladCell.length }, changes }
}

function main(argv) {
  try {
    const input = argv[0], output = argv[1]
    if (!input || !output) throw new Error('用法: node smart-network-edit.mjs <输入.smart> <输出.smart> --pou <名> --network <从1起> [--insert-nc-contact r,c,符号 | --set-literal r,c,argIndex,值]...')
    const opts = { insertNcContacts: [], setLiterals: [] }
    for (let i = 2; i < argv.length; i++) {
      const a = argv[i], v = argv[i + 1]
      if (typeof v === 'undefined') throw new Error('参数缺少值: ' + a)
      if (a === '--pou') { opts.pou = v; i++ } else if (a === '--network') { opts.network = v; i++ } else if (a === '--insert-nc-contact') {
        const m = /^(\d+),(\d+),(.+)$/.exec(v); if (!m) throw new Error('--insert-nc-contact 格式应为 行,列,符号名: ' + v)
        opts.insertNcContacts.push({ row: Number(m[1]), col: Number(m[2]), symbol: m[3] }); i++
      } else if (a === '--set-literal') {
        const m = /^(\d+),(\d+),(\d+),(-?\d+|0x[0-9a-fA-F]+)$/.exec(v); if (!m) throw new Error('--set-literal 格式应为 行,列,实参序号,整数: ' + v)
        opts.setLiterals.push({ row: Number(m[1]), col: Number(m[2]), argIndex: Number(m[3]), value: Number(m[4]) }); i++
      } else throw new Error('不认识的参数: ' + a)
    }
    console.log(JSON.stringify(editSmartNetwork({ input, output, ...opts }), null, 2))
  } catch (e) { console.error(e.message); process.exitCode = 1 }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
