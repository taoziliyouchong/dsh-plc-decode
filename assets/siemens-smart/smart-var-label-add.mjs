// 西门子 S7-200 SMART .smart：往符号表的空占位记录新增一个 VW 变量标签（纯文件操作，无第三方依赖）。
// 参数：input/output 路径、address（VW 编号）、label（GBK 4 或 8 字节）。定位、重名查重、属性尾对照都从输入工程自身读取。
// 边界：只新增单条 VW 字变量；不改已有符号、不碰程序段、不支持其它数据类型、批量或更长名称。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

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
  for (const ch of text) { const cp = ch.codePointAt(0); if (cp >= 0x20 && cp <= 0x7e) out.push(cp); else { const pair = gbkMap.get(ch); if (!pair) throw new Error('标签含 GBK 无法编码的字符: ' + ch); out.push(...pair) } }
  return Buffer.from(out)
}

export function addVarLabel({ input, output, address, label }) {
  if (!input || !output) throw new Error('需要输入与输出 .smart 路径')
  if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) throw new Error('输出不能等于输入，原件保留')
  const m = /^VW(\d+)$/i.exec(String(address ?? '').trim())
  if (!m) throw new Error('只支持 VW 字变量地址，例如 VW100')
  const addr = Number(m[1])
  if (!Number.isSafeInteger(addr) || addr > 0xffffffff) throw new Error('VW 地址越界')
  const name = String(label ?? '')
  if (!name) throw new Error('标签不能为空')
  const nameBuf = encodeGbk(name)
  if (nameBuf.length !== 4 && nameBuf.length !== 8) throw new Error('目前只放行 GBK 4 字节或 8 字节标签，本次 ' + nameBuf.length + ' 字节，拒写')
  if (new TextDecoder('gbk').decode(nameBuf) !== name) throw new Error('GBK 往返不一致')

  const raw = fs.readFileSync(input)
  if (raw.length < 0x70 || raw.subarray(0, 4).toString('latin1') !== 'SH3\0') throw new Error('不是 SH3 头的 .smart 工程')
  const want = raw.readUInt32LE(0x6c)
  const body = zlib.inflateSync(raw.subarray(0x70))
  if (body.length !== want) throw new Error('解压长度与头部不符')

  const PLACEHOLDER_AFTER_ID = Buffer.from('0200000000030000000000000000000000020000002a00', 'hex')
  const PLACEHOLDER_LEN = 25
  const isPlaceholderAt = (buf, pos) => pos >= 0 && pos + PLACEHOLDER_LEN <= buf.length && buf.subarray(pos + 2, pos + PLACEHOLDER_LEN).equals(PLACEHOLDER_AFTER_ID)
  const runs = []
  for (let i = 0; i + PLACEHOLDER_LEN <= body.length; i++) {
    if (!isPlaceholderAt(body, i)) continue
    const ids = [body.readUInt16LE(i)]
    let p = i + PLACEHOLDER_LEN
    while (isPlaceholderAt(body, p) && body.readUInt16LE(p) === (ids[ids.length - 1] + 1) % 0x10000) { ids.push(body.readUInt16LE(p)); p += PLACEHOLDER_LEN }
    if (ids.length >= 2) runs.push({ start: i, end: p, ids })
    i = p - 1
  }
  if (runs.length !== 1) throw new Error(`符号表空占位段应恰好 1 处，实得 ${runs.length} 处；格式未证实，拒写`)
  const run = runs[0]

  const named = []
  for (let i = 0; i + 29 <= run.start; i++) {
    if (body[i + 2] !== 2 || body[i + 3] !== 0) continue
    const len = body.readUInt16LE(i + 4)
    if (len < 1 || len > 255) continue
    const end = i + 6 + len
    if (end + 29 > body.length || body[end] !== 0) continue
    if (body[end + 1] !== 1 || body[end + 2] !== 2 || body[end + 3] !== 0) continue
    const type = body[end + 4], area = body.readUInt32LE(end + 5), val = body.readUInt32LE(end + 9)
    if (![1, 2, 4, 8].includes(type) || ![0x1, 0x2, 0x10, 0x20, 0x40, 0x80, 0x100, 0x200, 0x1000, 0x2000].includes(area)) continue
    const nameBufExisting = body.subarray(i + 6, end)
    let nameExisting
    try { nameExisting = new TextDecoder('gbk', { fatal: true }).decode(nameBufExisting) } catch { continue }
    if (!nameExisting || /[\x00-\x1f\x7f]/.test(nameExisting)) continue
    named.push({ pos: i, id: body.readUInt16LE(i), name: nameExisting, type, area, addr: val, post: body.subarray(end + 13, end + 30) })
  }
  const VW_TAIL = Buffer.from('0000000048000000000000020000000000', 'hex')
  const vwTemplate = named.find(r => r.type === 4 && r.area === 0x10 && r.pos < run.start)
  // 属性尾由已证实格式给出；工程里若有原生命名 VW 记录则再用它交叉核对，防止遇到不同保存形态。
  if (vwTemplate && !vwTemplate.post.equals(VW_TAIL)) throw new Error('输入的 VW 字变量属性尾与已证实格式不同（' + vwTemplate.post.toString('hex') + '），拒写')
  const clash = named.find(r => r.type === 4 && r.area === 0x10 && r.addr === addr)
  if (clash) throw new Error(`VW${addr} 在符号表里已有命名记录（${clash.name}），新增工具不改已有符号，拒写`)
  if (named.some(r => r.name === name)) throw new Error('符号名已存在: ' + name)

  const pos = run.start
  const id = run.ids[0]
  const head = Buffer.alloc(6)
  head.writeUInt16LE(id, 0); head.writeUInt16LE(2, 2); head.writeUInt16LE(nameBuf.length, 4)
  const middle = Buffer.from('00010200', 'hex')
  const geo = Buffer.alloc(9)
  geo[0] = 4; geo.writeUInt32LE(0x10, 1); geo.writeUInt32LE(addr, 5)
  const rec = Buffer.concat([head, nameBuf, middle, geo, VW_TAIL])
  if (rec.length !== 36 + nameBuf.length || !rec.subarray(rec.length - 17).equals(VW_TAIL)) throw new Error('内部记录拼装校验失败')
  const newBody = Buffer.concat([body.subarray(0, pos), rec, body.subarray(pos + PLACEHOLDER_LEN)])
  const header = Buffer.from(raw.subarray(0, 0x70)); header.writeUInt32LE(newBody.length, 0x6c)
  const newRaw = Buffer.concat([header, zlib.deflateSync(newBody)])
  const back = zlib.inflateSync(newRaw.subarray(0x70))
  if (back.length !== newBody.length || newRaw.readUInt32LE(0x6c) !== back.length) throw new Error('回读校验失败')
  if (!back.subarray(0, pos).equals(body.subarray(0, pos))) throw new Error('未改动前缀不一致')
  if (!back.subarray(pos, pos + rec.length).equals(rec)) throw new Error('插入记录回读不一致')
  if (!back.subarray(pos + rec.length).equals(body.subarray(pos + PLACEHOLDER_LEN))) throw new Error('未改动尾部不一致')
  fs.writeFileSync(output, newRaw)
  return { output, bytes: newRaw.length, inflatedBefore: body.length, inflatedAfter: newBody.length, placeholderRun: { start: run.start, count: run.ids.length }, added: { id: '0x' + id.toString(16), recordOffset: pos, recordBytes: rec.length, name, nameBytes: nameBuf.length, address: 'VW' + addr } }
}

function main(argv) {
  try {
    const input = argv[0], output = argv[1]
    if (!input || !output) throw new Error('用法: node smart-var-label-add.mjs <输入.smart> <输出.smart> --label VW地址=标签（一次一条）')
    const labels = []
    for (let i = 2; i < argv.length; i++) { if (argv[i] === '--label' && i + 1 < argv.length) labels.push(argv[++i]); else throw new Error('不认识的参数: ' + argv[i]) }
    if (labels.length !== 1) throw new Error('目前只放行单条新增，请恰好给一个 --label VW地址=标签')
    const at = labels[0].indexOf('='); if (at <= 0) throw new Error('标签参数须为 VW地址=标签')
    const result = addVarLabel({ input, output, address: labels[0].slice(0, at), label: labels[0].slice(at + 1) })
    console.log(JSON.stringify(result, null, 2))
  } catch (e) { console.error(e.message); process.exitCode = 1 }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
