// 西门子 S7-200 SMART .smart 正文段落批注写入（纯文件操作，无第三方依赖）。
// 格式：解压正文中，目标批注槽前一帧为 `02 01 04 00 00 00 00`，槽本身是 u16LE 长度 0；写入时以 u16LE(GBK字节数)+GBK文本替换这两个字节，重压缩并回读未改区。
// 参数：input/output 路径、slot 解压正文偏移（调用方定位，工具不写死任何工程偏移）、text 或 gbkHex。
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
  for (const ch of text) { const cp = ch.codePointAt(0); if (cp >= 0x20 && cp <= 0x7e) out.push(cp); else { const pair = gbkMap.get(ch); if (!pair) throw new Error('文本含 GBK 无法编码的字符: ' + ch); out.push(...pair) } }
  return Buffer.from(out)
}

export function patchSmartComment({ input, output, slot, text, gbkHex }) {
  if (!input || !output) throw new Error('需要输入与输出 .smart 路径')
  slot = Number(slot)
  if (!Number.isInteger(slot) || slot < 9) throw new Error('槽偏移不合法')
  if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) throw new Error('输出不能等于输入，原件保留')
  const raw = fs.readFileSync(input)
  if (raw.length < 0x70 || raw.subarray(0, 4).toString('latin1') !== 'SH3\0') throw new Error('不是 SH3 头的 .smart 工程')
  const want = raw.readUInt32LE(0x6c)
  const body = zlib.inflateSync(raw.subarray(0x70))
  if (body.length !== want) throw new Error('解压长度与头部不符')
  const frame = Buffer.from([0x02, 0x01, 0x04, 0x00, 0x00, 0x00, 0x00])
  if (!body.subarray(slot - 7, slot).equals(frame) || body[slot] !== 0 || body[slot + 1] !== 0) throw new Error('目标位置不是「记录头 + 两字节空长度」的段落批注槽，拒写')
  let gbk
  if (gbkHex !== undefined && gbkHex !== null && gbkHex !== '') {
    if (!/^[0-9a-fA-F]+$/.test(gbkHex) || gbkHex.length % 2) throw new Error('gbkHex 需为偶数长度十六进制')
    gbk = Buffer.from(gbkHex, 'hex')
  } else {
    text = String(text ?? '')
    if (!text) throw new Error('批注不能为空')
    gbk = encodeGbk(text)
    if (new TextDecoder('gbk').decode(gbk) !== text) throw new Error('文本含 GBK 无法往返的字符')
  }
  if (!gbk.length) throw new Error('批注不能为空')
  if (gbk.length > 0xffff) throw new Error('批注过长')
  const len = Buffer.alloc(2); len.writeUInt16LE(gbk.length)
  const newBody = Buffer.concat([body.subarray(0, slot), len, gbk, body.subarray(slot + 2)])
  const header = Buffer.from(raw.subarray(0, 0x70)); header.writeUInt32LE(newBody.length, 0x6c)
  const newRaw = Buffer.concat([header, zlib.deflateSync(newBody)])
  const back = zlib.inflateSync(newRaw.subarray(0x70))
  if (back.length !== newBody.length || newRaw.readUInt32LE(0x6c) !== back.length) throw new Error('回读校验失败')
  if (!back.subarray(0, slot).equals(body.subarray(0, slot)) || !back.subarray(slot + 2 + gbk.length).equals(body.subarray(slot + 2))) throw new Error('未改动区域不一致')
  fs.writeFileSync(output, newRaw)
  return { output, bytes: newRaw.length, inflatedBefore: body.length, inflatedAfter: newBody.length, slot, commentBytes: gbk.length, ...(gbkHex ? {} : { text }) }
}

function main(argv) {
  try {
    if (argv.length < 6) throw new Error('用法: node smart-comment-patch.mjs <输入.smart> <输出.smart> --slot <偏移> (--text <批注> | --gbkHex <GBK十六进制>)')
    const input = argv[0], output = argv[1], opt = {}
    for (let i = 2; i + 1 < argv.length; i += 2) opt[argv[i]] = argv[i + 1]
    const result = patchSmartComment({ input, output, slot: Number(opt['--slot']), text: opt['--text'], gbkHex: opt['--gbkHex'] })
    console.log(JSON.stringify(result, null, 2))
  } catch (e) { console.error(e.message); process.exitCode = 1 }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
