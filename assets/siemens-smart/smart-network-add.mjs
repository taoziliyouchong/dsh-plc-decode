// 西门子 S7-200 SMART .smart：在指定 POU 末尾新增一个 LAD 网络（程序段），另存新文件（纯文件操作，无第三方依赖）。
// 两种来源：
//   1) fromNetwork：克隆同一 POU 内已有网络；
//   2) rung：按单行串联触点 + SET/RESET 线圈描述，从工程自身原生触点/线圈模板合成新网络（当前用于启保停等测试逻辑）。
// 参数只含输入输出、POU 名、源网络号或 rung 描述，不写死工程名址。只处理已观察的 R02.04 v8 LAD 格式，不生成编译 STL、不启动软件。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { findPou, listPous, encodeNetwork } from './smart-lad-codec.mjs'
import { encodeGbk } from './smart-network-edit.mjs'

const C_NO = 20, C_NC = 21, C_SET = 29, C_RESET = 32
const AREA_BIT = { SM: { argType: 0, unnamed16: 2 }, I: { argType: 1 }, Q: { argType: 2 }, V: { argType: 16 }, M: { argType: 32 } }

/** 地址引用形态：把直接位地址解析成原生 (argType, offset)；只收已证实的位区域。 */
function parseNativeBitAddress(text) {
  let m = /^(SM|I|Q|M|V)(\d+)\.([0-7])$/i.exec(text)
  if (m) {
    const area = AREA_BIT[m[1].toUpperCase()], byteNo = Number(m[2]), bit = Number(m[3])
    if (!Number.isSafeInteger(byteNo) || byteNo > 0x1fffff) throw new Error('位地址越界: ' + text)
    return { argType: area.argType, unnamed16: area.unnamed16 ?? 0, offset: byteNo * 8 + bit }
  }
  m = /^(T|C)(\d+)$/i.exec(text)
  if (m) { const n = Number(m[2]); if (!Number.isSafeInteger(n) || n > 0xffffffff) throw new Error('地址编号越界: ' + text); return { argType: m[1].toUpperCase() === 'T' ? 64 : 128, unnamed16: 0, offset: n } }
  throw new Error('该工程触点是地址引用编码，operand 须为直接位地址（如 I0.0、M10.0、V10.0、SM0.0、T32），收到: ' + text)
}

function cloneCellWithOperand(t, col, value) {
  const arg = t.arg.map((a, i) => i === 0 ? { index: a.index, value } : a.value !== undefined ? { index: a.index, value: { ...a.value } } : { index: a.index })
  return { row: 0, col, unnamed5: t.unnamed5, cellType: t.cellType, cellSubtype: t.cellSubtype, verticalLinesRightSide: t.verticalLinesRightSide, cellFlags: t.cellFlags, labelLineCount: t.labelLineCount, labelLR: t.labelLR.map(l => ({ ...l })), argCount: t.argCount, arg }
}

/** 由工程内原生单元合成单行串联 rung。只复制已存在的原生形态并替换目标操作数，不发明布局。 */
function buildRungCells(p, rung, body) {
  if (!rung || typeof rung !== 'object' || Array.isArray(rung)) throw new Error('rung 必须是 {contacts,coil} 对象')
  const contacts = rung.contacts, coil = rung.coil
  if (!Array.isArray(contacts) || contacts.length < 1 || contacts.length > 8) throw new Error('rung.contacts 需为 1..8 个串联触点')
  if (!coil || typeof coil !== 'object') throw new Error('rung.coil 必须是 {kind:"SET"|"RESET",operand}')
  for (const c of contacts) {
    if (!c || !['NO', 'NC'].includes(String(c.kind).toUpperCase())) throw new Error('每个触点 kind 只能是 NO 或 NC')
    if (!c.operand || typeof c.operand !== 'string') throw new Error('每个触点须给 operand')
  }
  const coilKind = String(coil.kind).toUpperCase()
  if (!['SET', 'RESET'].includes(coilKind)) throw new Error('rung.coil.kind 目前只放行 SET 或 RESET')
  if (!coil.operand || typeof coil.operand !== 'string') throw new Error('rung.coil 须给 operand')
  // 模板取自整个可解析工程（所有原生 POU）：某个 POU 未必同时含目标区域的原生常开、常闭和置位/复位线圈。
  const cells = listPous(body).flatMap(q => q.networks.flatMap(n => n.ladCell))
  // 同一工程的触点可能是符号文本与直接位地址两种原生写法混合；按每个操作数的写法选匹配模板，不强行统一风格。
  const styles = new Set()
  const operandInfo = (operand, what) => {
    if (/^(SM|I|Q|M|V)\d+\.[0-7]$/i.test(operand) || /^(T|C)\d+$/i.test(operand)) return { style: 'address-reference', address: parseNativeBitAddress(operand) }
    const gbk = encodeGbk(operand); if (!gbk.length || gbk.length > 80) throw new Error(`${what} 操作数长度不合法: ` + operand)
    if (!body.includes(gbk)) throw new Error(`工程里找不到符号「${operand}」，${what} 拒写`)
    return { style: 'symbol-text', gbk }
  }
  const derive = (tplVal, info, what) => {
    if (info.style === 'symbol-text') {
      if (tplVal.tokenForm !== 1 || tplVal.valueStr === undefined) throw new Error(`原生 ${what} 模板不是符号文本形态，拒写`)
      return { ...tplVal, valueStr: info.gbk.toString('latin1') }
    }
    if (tplVal.tokenForm !== 2 || tplVal.valueStr !== undefined || tplVal.valueInt !== undefined || tplVal.offset === undefined) throw new Error(`原生 ${what} 模板不是地址引用形态，拒写`)
    return { ...tplVal, offset: info.address.offset, unnamed16: info.address.unnamed16 }
  }
  const pickContact = (type, operand) => {
    const info = operandInfo(operand, type === C_NO ? '常开触点' : '常闭触点')
    const t = cells.find(c => c.cellType === type && c.cellSubtype === 3 && c.verticalLinesRightSide === 0 && c.cellFlags === 0 && c.argCount > 0 && c.arg[0].value && c.arg[0].value.tokenForm === (info.style === 'symbol-text' ? 1 : 2) && (info.style === 'symbol-text' ? c.arg[0].value.valueStr !== undefined : c.arg[0].value.argType === info.address.argType && c.arg[0].value.offset !== undefined))
    if (!t) throw new Error(`工程内没有可用的原生 ${type === C_NO ? 'NO' : 'NC'} 触点模板（${info.style}），拒写`)
    styles.add(info.style)
    return cloneCellWithOperand(t, 0, derive(t.arg[0].value, info, type === C_NO ? '常开触点' : '常闭触点'))
  }
  const out = []
  for (let i = 0; i < contacts.length; i++) {
    const kind = String(contacts[i].kind).toUpperCase(), cell = pickContact(kind === 'NO' ? C_NO : C_NC, contacts[i].operand)
    cell.col = i; out.push(cell)
  }
  const type = coilKind === 'SET' ? C_SET : C_RESET
  const info = operandInfo(coil.operand, coilKind + ' 线圈')
  const t = cells.find(c => c.cellType === type && c.cellSubtype === 4 && c.verticalLinesRightSide === 0 && c.cellFlags === 0 && c.argCount === 2 && c.arg[0].value && c.arg[1].value && c.arg[1].value.valueInt === 1 && c.arg[0].value.tokenForm === (info.style === 'symbol-text' ? 1 : 2) && (info.style === 'symbol-text' ? c.arg[0].value.valueStr !== undefined : c.arg[0].value.argType === info.address.argType && c.arg[0].value.offset !== undefined))
  if (!t) throw new Error(`工程内没有原生 ${coilKind} 线圈（置位/复位个数为1，${info.style}）模板，拒写`)
  const coilCell = cloneCellWithOperand(t, contacts.length, derive(t.arg[0].value, info, coilKind + ' 线圈'))
  out.push(coilCell)
  styles.add(info.style)
  return { cells: out, style: [...styles].join('+'), contacts: contacts.map(c => ({ kind: String(c.kind).toUpperCase(), operand: c.operand })), coil: { kind: coilKind, operand: coil.operand } }
}

export function addSmartNetwork({ input, output, pou: pouName, fromNetwork, from, rung }) {
  if (!input || !output) throw new Error('需要输入与输出 .smart 路径')
  if (!pouName) throw new Error('必须给 pou：POU 名')
  const useRung = rung !== undefined && rung !== null
  const srcNo = Number(fromNetwork ?? from)
  if (!useRung && (!Number.isInteger(srcNo) || srcNo < 1)) throw new Error('add-network 需要 fromNetwork（从1起的源网络序号）或 rung 描述')
  if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) throw new Error('输出不能等于输入，原件保留')
  const raw = fs.readFileSync(input)
  if (raw.length < 0x70 || raw.subarray(0, 4).toString('latin1') !== 'SH3\0') throw new Error('不是 SH3 头的 .smart 工程')
  const want = raw.readUInt32LE(0x6c); let body
  try { body = zlib.inflateSync(raw.subarray(0x70)) } catch (e) { throw new Error('zlib 解压失败: ' + e.message) }
  if (body.length !== want) throw new Error('解压长度与头部不符')
  const p = findPou(body, pouName)
  const oldCount = p.networks.length
  if (p.networks.some((n, i) => n.index !== i)) throw new Error('现有网络序号不是 0..N-1 连续排列，格式与已证实模型不同，拒写')
  if (!useRung && srcNo > oldCount) throw new Error(`POU「${pouName}」只有 ${oldCount} 个网络`)
  let clone, built = null
  if (useRung) {
    built = buildRungCells(p, rung, body)
    const base = p.networks.find(n => n.compiledStlCount === 0 && n.ladCellCount === 1) || p.networks[oldCount - 1]
    clone = { ...base, index: oldCount, title: '', comment: '', compiledStlCount: 0, ladCellCount: built.cells.length, ladCell: built.cells }
  } else {
    const source = p.networks[srcNo - 1]
    clone = { ...source, index: oldCount, compiledStlCount: 0 }
  }
  let encoded; try { encoded = encodeNetwork(clone) } catch (e) { throw new Error('编码失败: ' + e.message) }
  const insertAt = p.networksEnd
  if (insertAt !== p.networks[oldCount - 1].end) throw new Error('网络结束位置与 POU 尾部模型不符，拒写')
  const h = Buffer.from(body)
  h.writeUInt16LE(oldCount + 1, p.networkCountOffset)
  const newBody = Buffer.concat([h.subarray(0, insertAt), encoded, h.subarray(insertAt)])
  const header = Buffer.from(raw.subarray(0, 0x70)); header.writeUInt32LE(newBody.length, 0x6c)
  const newRaw = Buffer.concat([header, zlib.deflateSync(newBody)])
  const back = zlib.inflateSync(newRaw.subarray(0x70))
  if (back.length !== newBody.length || newRaw.readUInt32LE(0x6c) !== back.length) throw new Error('回读解压长度不符')
  if (!back.subarray(0, p.networkCountOffset).equals(body.subarray(0, p.networkCountOffset))) throw new Error('POU 头之前不一致')
  if (back.readUInt16LE(p.networkCountOffset) !== oldCount + 1) throw new Error('网络计数回读不符')
  if (!back.subarray(p.networkCountOffset + 2, insertAt).equals(body.subarray(p.networkCountOffset + 2, insertAt))) throw new Error('已有网络字节被改动')
  if (!back.subarray(insertAt + encoded.length).equals(body.subarray(insertAt))) throw new Error('POU 尾部或后续字节被改动')
  const p2 = findPou(back, pouName)
  if (p2.networks.length !== oldCount + 1) throw new Error('回读网络数不符')
  const after = p2.networks[oldCount]
  if (!back.subarray(after.start, after.end).equals(encoded)) throw new Error('新增网络回读不一致')
  if (after.index !== oldCount || after.compiledStlCount !== 0) throw new Error('新增网络头回读不符')
  if (built && after.ladCellCount !== built.cells.length) throw new Error('自定义网络回读单元数不符')
  fs.writeFileSync(output, newRaw)
  return { output, bytes: newRaw.length, inflatedBefore: body.length, inflatedAfter: newBody.length, pou: p.name, ...(built ? { mode: 'custom-rung', operandEncoding: built.style, rung: { contacts: built.contacts, coil: built.coil } } : { mode: 'clone', clonedFromNetwork: srcNo }), newNetwork: oldCount + 1, newNetworkIndex: oldCount, cells: after.ladCellCount, networkBytes: encoded.length, compiledStlCountOfNewNetwork: after.compiledStlCount, note: '新网络为未编译形态，实际打开或编译结果需用户在软件内确认' }
}

function main(argv) {
  try {
    const input = argv[0], output = argv[1]
    if (!input || !output) throw new Error('用法: node smart-network-add.mjs <输入.smart> <输出.smart> --pou <名> (--from <从1起的源网络序号> | --rung-json <描述>)')
    const opts = {}
    for (let i = 2; i < argv.length; i++) { if ((argv[i] === '--pou' || argv[i] === '--from' || argv[i] === '--rung-json') && i + 1 < argv.length) opts[argv[i]] = argv[++i]; else throw new Error('不认识的参数: ' + argv[i]) }
    if (!opts['--pou'] || (!opts['--rung-json'] && !/^[1-9]\d*$/.test(opts['--from'] || ''))) throw new Error('必须给 --pou <名>，以及 --from <源网络序号> 或 --rung-json <JSON>')
    let rung
    if (opts['--rung-json']) { try { rung = JSON.parse(opts['--rung-json']) } catch (e) { throw new Error('--rung-json 不是合法 JSON: ' + e.message) } }
    console.log(JSON.stringify(addSmartNetwork({ input, output, pou: opts['--pou'], fromNetwork: opts['--from'] ? Number(opts['--from']) : undefined, rung }), null, 2))
  } catch (e) { console.error(e.message); process.exitCode = 1 }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
