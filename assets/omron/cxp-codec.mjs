/**
 * 欧姆龙 CX-Programmer 工程基础编解码：.cxp（PKWARE DCL 压缩流）→ .cxt 纯文本。
 *
 * .cxp 的容器是 PKWARE Data Compression Library 的 implode 流，解压后是
 * CX-Programmer 的文本工程（首行 CXProgVer:="1.x"）。本文件的 DCL 解压按公开的
 * blast（Mark Adler，zlib license）算法移植为纯 JS，不依赖外部程序。
 * 只解压、不写回；输出文本原样交给 cxt 解析器。
 */

export class CxpError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CxpError'
  }
}

const MAXBITS = 13
const MAX_OUTPUT = 256 * 1024 * 1024

// PKWARE DCL 固定 Huffman 码长表（与 blast 中的 litlen/lenlen/distlen 同源）
const LITLEN = new Uint8Array([
  11, 124, 8, 7, 28, 7, 188, 13, 76, 4, 10, 8, 12, 10, 12, 10, 8, 23, 8,
  9, 7, 6, 7, 8, 7, 6, 55, 8, 23, 24, 12, 11, 7, 9, 11, 12, 6, 7, 22, 5,
  7, 24, 6, 11, 9, 6, 7, 22, 7, 11, 38, 7, 9, 8, 25, 11, 8, 11, 9, 12,
  8, 12, 5, 38, 5, 38, 5, 11, 7, 5, 6, 21, 6, 10, 53, 8, 7, 24, 10, 27,
  44, 253, 253, 253, 252, 252, 252, 13, 12, 45, 12, 45, 12, 61, 12, 45,
  44, 173,
])
const LENLEN = new Uint8Array([2, 35, 36, 53, 38, 23])
const DISTLEN = new Uint8Array([2, 20, 53, 230, 247, 151, 248])
const BASE = [3, 2, 4, 5, 6, 7, 8, 9, 10, 12, 16, 24, 40, 72, 136, 264]
const EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]

function buildHuffman(rep) {
  const lengths = []
  for (const b of rep) {
    const count = (b >> 4) + 1
    const length = b & 0x0f
    for (let i = 0; i < count; i++) lengths.push(length)
  }
  const count = new Array(MAXBITS + 1).fill(0)
  for (const l of lengths) count[l]++
  const offs = new Array(MAXBITS + 1).fill(0)
  for (let i = 1; i < MAXBITS; i++) offs[i + 1] = offs[i] + count[i]
  const symbol = new Array(lengths.length).fill(0)
  for (let sym = 0; sym < lengths.length; sym++) {
    const l = lengths[sym]
    if (l !== 0) { symbol[offs[l]] = sym; offs[l]++ }
  }
  return { count, symbol }
}

const LITCODE = buildHuffman(LITLEN)
const LENCODE = buildHuffman(LENLEN)
const DISTCODE = buildHuffman(DISTLEN)

/** 头部是否符合 PKWARE DCL implode 流：字节 0 字面量标志 0/1，字节 1 字典位数码 4/5/6。 */
export function isDclStream(data) {
  return !!data && data.length >= 4 && (data[0] === 0 || data[0] === 1) && data[1] >= 4 && data[1] <= 6
}

/** 解压 PKWARE DCL（implode）流。data 可为 Buffer 或 Uint8Array。 */
export function explodeDcl(data, maxOutputBytes = MAX_OUTPUT) {
  if (!data || data.length < 2) throw new CxpError('DCL 流过短')
  const lit = data[0]
  if (lit > 1) throw new CxpError(`无效的 DCL 字面量标志: ${lit}`)
  const dictBits = data[1]
  if (dictBits < 4 || dictBits > 6) throw new CxpError(`无效的 DCL 字典大小码: ${dictBits}`)
  const n = data.length
  let pos = 2
  let bitbuf = 0
  let bitcnt = 0
  const bits = (need) => {
    let val = bitbuf
    while (bitcnt < need) {
      if (pos >= n) throw new CxpError('DCL 流意外结束')
      val |= data[pos] << bitcnt
      pos++
      bitcnt += 8
    }
    bitbuf = val >>> need
    bitcnt -= need
    return val & ((1 << need) - 1)
  }
  const decode = (h) => {
    let code = 0
    let first = 0
    let index = 0
    for (let length = 1; length <= MAXBITS; length++) {
      code |= bits(1) ^ 1
      const cnt = h.count[length]
      if (code - cnt < first) return h.symbol[index + (code - first)]
      index += cnt
      first = (first + cnt) << 1
      code <<= 1
    }
    throw new CxpError('DCL 流中有无效的 Huffman 码')
  }
  let cap = Math.min(Math.max(1024, data.length * 4), maxOutputBytes)
  let out = new Uint8Array(cap)
  let outLen = 0
  const ensure = (extra) => {
    if (outLen + extra <= cap) return
    let nc = cap
    while (nc < outLen + extra) nc *= 2
    if (nc > maxOutputBytes) nc = maxOutputBytes
    if (nc < outLen + extra) throw new CxpError('解压结果超过安全上限')
    const nb = new Uint8Array(nc)
    nb.set(out.subarray(0, outLen))
    out = nb
    cap = nc
  }
  for (;;) {
    if (bits(1)) {
      const sym = decode(LENCODE)
      const length = BASE[sym] + bits(EXTRA[sym])
      if (length === 519) break
      const dExtra = length === 2 ? 2 : dictBits
      const dist = (decode(DISTCODE) << dExtra) + bits(dExtra) + 1
      if (dist > outLen) throw new CxpError(`DCL 回溯距离 ${dist} 超过已解出字节数 ${outLen}`)
      ensure(length)
      for (let i = 0; i < length; i++) {
        out[outLen] = out[outLen - dist]
        outLen++
      }
    } else {
      const sym = lit ? decode(LITCODE) : bits(8)
      ensure(1)
      out[outLen++] = sym
    }
    if (outLen > maxOutputBytes) throw new CxpError('解压结果超过安全上限')
  }
  return out.slice(0, outLen)
}

/** 把解压出的字节解成文本：UTF-16 BOM → UTF-8（带/不带 BOM）→ GB18030 → Latin-1。 */
export function decodeProjectText(raw) {
  if (!raw || raw.length === 0) return ''
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) return new TextDecoder('utf-16le').decode(raw.subarray(2))
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) return new TextDecoder('utf-16be').decode(raw.subarray(2))
  for (const enc of ['utf-8', 'gb18030']) {
    try { return new TextDecoder(enc, { fatal: true }).decode(raw) } catch { /* 换下一种 */ }
  }
  return new TextDecoder('latin1').decode(raw)
}

/**
 * 尝试把一份 .cxp 字节解成 CX-Programmer 文本工程。
 * 成功返回 { text, compressed: true }；不是有效 DCL 或解出的不是 CX-Programmer 文本则返回 null。
 */
export function tryDecodeCxp(raw) {
  if (!isDclStream(raw)) return null
  let text
  try {
    text = decodeProjectText(explodeDcl(raw))
  } catch {
    return null
  }
  if (!/CXProgVer\s*:?=\s*"/i.test(text.slice(0, 512)) && !/\bBEGIN\b/.test(text.slice(0, 2048))) return null
  return { text, compressed: true }
}
