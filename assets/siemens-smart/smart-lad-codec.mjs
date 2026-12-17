// smart-lad-codec.mjs —— 西门子 S7-200 SMART .smart 解压正文里 LAD 梯形图网络的原生读写件（无第三方依赖）。
// 只处理已由格式真值验证的 R02.04（POU version=8、block_version=0x000d、network_version=1）LAD 网络。
// 读：定位命名 POU，解析每个网络的头部、编译 STL 的跨度与 LAD 单元（行/列/类型/标注/实参值）。
// 写：把单个 LAD 网络按原格式重新编码为未编译形态（compiled_stl_count=0）；其它网络、POU 头和后续区段按原字节保留。
// 这是编辑资产，不是完整编译器：不生成编译 STL，不解析非 LAD 网络，不碰符号表。
export const NET_TYPE_LAD = 0x0102
export const CELL = { HORIZONTAL: 1, NO: 20, NC: 21, OUTPUT: 27, SET: 29, RESET: 32, NOP: 35 }
export const CELL_SUB = { BOX_TOP: 1, BOX_BOTTOM: 2, CONTACT: 3, COIL: 4, HORIZONTAL: 5, DANGLING: 6, FINAL: 7 }

class Reader {
  constructor(buf, pos = 0) { this.buf = buf; this.pos = pos }
  need(n) { if (this.pos + n > this.buf.length) throw new Error(`读越界 @0x${this.pos.toString(16)} +${n}`); }
  u8() { this.need(1); return this.buf[this.pos++] }
  u16() { this.need(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v }
  u32() { this.need(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v }
  f32() { this.need(4); const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v }
  bytes(n) { this.need(n); const b = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return b }
  skip(n) { this.need(n); this.pos += n }
  strl() { const n = this.u16(); return n ? this.bytes(n).toString('latin1') : '' }
  strl1() { const n = this.u8(); return n ? this.bytes(n).toString('latin1') : '' }
}
const w8 = n => Buffer.from([n & 0xff])
const w16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n & 0xffff); return b }
const w32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b }
const encStrl = s => { const b = Buffer.from(s || '', 'latin1'); return Buffer.concat([w16(b.length), b]) }
const encStrl1 = s => { const b = Buffer.from(s || '', 'latin1'); if (b.length > 255) throw new Error('单字节长度字段放不下 ' + b.length + ' 字节'); return Buffer.concat([w8(b.length), b]) }

// ── 读：值与单元 ──
function readValue(r) {
  const v = {}
  v.valueType = r.u8(); v.version = r.u8()
  if (v.version !== 3 && v.version !== 4) throw new Error('未知实值版本 ' + v.version)
  v.unnamed2 = r.u8(); v.unnamed3 = r.u32(); v.fixed1 = r.u8()
  if (v.fixed1 !== 1) throw new Error('实值固定位不是 1')
  v.unnamed5 = r.u32(); v.tokenForm = r.u8(); v.tokenType = r.u8(); v.memWidth = r.u8(); v.argType = r.u8()
  const T = v.tokenType, F = v.tokenForm, A = v.argType, W = v.memWidth
  if (T === 8) v.beforeString = r.u32()
  const hasStr = F === 1 && ((A !== 1 && (T === 0 || T === 8 || (A === 0 && T === 2 && (W === 1 || W === 2)) || (T === 1 && W === 1))) || (A === 1 && T === 8 && W === 16))
  if (hasStr) v.valueStr = r.strl1()
  const hasInt = F === 1 && (T === 1 || T === 2 || T === 4 || T === 5) && !(A === 0 && (T === 1 || T === 2) && (W === 1 || W === 2))
  if (hasInt) { v.valueInt = r.u32(); v.unnamed13 = r.u8() }
  if (T === 7) { v.valueFloat = r.f32(); v.unnamed15 = r.u8() }
  if (F === 2) { v.unnamed16 = r.u8(); r.skip(2); v.offset = r.u32(); if (v.version === 4) v.fixed1N2 = r.u16() }
  return v
}
function readLabel(r) {
  const flag0 = r.u8(); if (flag0 !== 0 && flag0 !== 1) throw new Error('标注标志异常')
  const cut = b => { const z = b.indexOf(0); return (z < 0 ? b : b.subarray(0, z)).toString('latin1') }
  const labelL = cut(r.bytes(24)), typeL = r.u16(), labelR = cut(r.bytes(24)), typeR = r.u16()
  return { flag0, labelL, typeL, labelR, typeR }
}
function readCell(r) {
  const z = r.u8(); if (z !== 0) throw new Error('单元起始字节不是 0')
  const c = {}; c.row = r.u8(); c.col = r.u8(); c.tag = r.u16(); if (c.tag !== 0x0103) throw new Error('单元标记不是 03 01')
  c.cellType = r.u16(); c.unnamed5 = r.u8(); c.cellSubtype = r.u8(); c.verticalLinesRightSide = r.u8(); c.cellFlags = r.u16()
  c.labelLineCount = r.u8(); c.labelLR = []
  for (let i = 0; i < c.labelLineCount; i++) c.labelLR.push(readLabel(r))
  c.tag11 = r.u16(); if (c.tag11 !== 0x0101) throw new Error('单元实参表标记不是 01 01')
  c.argCount = r.u16(); c.arg = []
  for (let i = 0; i < c.argCount; i++) {
    const index = r.u16()
    if (index === 0xffff) { c.arg.push({ index }); continue }
    c.arg.push({ index, value: readValue(r) })
  }
  return c
}

// ── 写：字段与单元 ──
export function encodeValue(v) {
  const p = [w8(v.valueType), w8(v.version), w8(v.unnamed2), w32(v.unnamed3), w8(v.fixed1), w32(v.unnamed5), w8(v.tokenForm), w8(v.tokenType), w8(v.memWidth), w8(v.argType)]
  if (v.tokenType === 8) p.push(w32(v.beforeString || 0))
  if (v.valueStr !== undefined) p.push(encStrl1(v.valueStr))
  if (v.valueInt !== undefined) p.push(w32(v.valueInt), w8(v.unnamed13 || 0))
  if (v.tokenType === 7) { const f = Buffer.alloc(4); f.writeFloatLE(v.valueFloat); p.push(f, w8(v.unnamed15 || 0)) }
  if (v.tokenForm === 2) { p.push(w8(v.unnamed16 || 0), Buffer.alloc(2), w32(v.offset || 0)); if (v.version === 4) p.push(w16(v.fixed1N2)) }
  return Buffer.concat(p)
}
const encodeArg = a => a.index === 0xffff ? w16(0xffff) : Buffer.concat([w16(a.index), encodeValue(a.value)])
const pad24 = s => { const b = Buffer.from(s || '', 'latin1'); if (b.length > 23) throw new Error('标注超过 23 字节'); const out = Buffer.alloc(24); b.copy(out); return out }
const encodeLabel = l => Buffer.concat([w8(l.flag0), pad24(l.labelL), w16(l.typeL), pad24(l.labelR), w16(l.typeR)])
export function encodeCell(c) {
  const p = [Buffer.alloc(1), w8(c.row), w8(c.col), w16(0x0103), w16(c.cellType), w8(c.unnamed5), w8(c.cellSubtype), w8(c.verticalLinesRightSide), w16(c.cellFlags), w8(c.labelLineCount)]
  for (const l of c.labelLR) p.push(encodeLabel(l))
  p.push(w16(0x0101), w16(c.argCount))
  for (const a of c.arg) p.push(encodeArg(a))
  return Buffer.concat(p)
}
export function encodeNetwork(n) {
  if (n.networkType !== NET_TYPE_LAD) throw new Error('只支持 LAD 网络')
  if (n.compiledStlCount !== 0) throw new Error('编码器只输出未编译网络（compiled_stl_count=0）')
  const p = [w16(n.index), w16(n.networkType), w16(n.version), encStrl(n.title), w8(0), encStrl(n.comment), w8(n.networkVersion)]
  if (n.networkVersion !== 1) throw new Error('只支持 network_version=1')
  p.push(w16(n.lineStatusCount))
  for (const ls of n.lineStatus) { p.push(w16(ls.index)); if (ls.index !== 0xffff) p.push(w8(ls.unnamed1), encStrl(ls.lineContent)) }
  p.push(w8(n.unnamed9), w16(n.lineCommentCount))
  for (const lc of n.lineCommentData) {
    p.push(w16(lc.index))
    if (lc.index !== 0xffff) p.push(w8(lc.unnamed1), w8(lc.unnamed2), w8(lc.unnamed3), w32(lc.unnamed4), encStrl(lc.unnamed5))
  }
  p.push(w8(n.usually2), w32(n.bookmark), w16(0), w16(0), w8(1), w16(n.ladCellCount))
  for (const c of n.ladCell) p.push(encodeCell(c))
  return Buffer.concat(p)
}

// ── 跳过旧编译缓存（修改/复制时丢弃，LAD 单元仍完整读回） ──
function skipStlArg(r) {
  r.u16(); r.u8(); const kind = r.u16(); if (kind !== 0x0103 && kind !== 0x0104) throw new Error('STL 实参类型异常'); r.u32(); r.u8(); r.u32()
  const form = r.u8()
  if (form === 2) { r.u8(); r.u8(); r.u8(); r.u8(); r.u16(); r.u32() }
  else if (form === 1) {
    const type = r.u8(), width = r.u8(), argType = r.u8()
    if ([1, 2, 4, 5, 8].includes(type) && argType !== 0) r.u32()
    else if (type === 7) r.f32()
    else if (type === 8 || type === 0 || argType === 0) r.strl1()
    if (argType === 1 && type !== 8) r.u8()
  } else throw new Error('STL 实参形态异常 ' + form)
}
function skipStlCombi(r) {
  const idx = r.u16(); if (idx === 0xffff) return
  r.u16(); r.u16(); r.u16(); const n = r.u16()
  for (let i = 0; i < n; i++) skipStlArg(r)
}
function readNetwork(r) {
  const n = {}; n.start = r.pos
  n.index = r.u16(); n.networkType = r.u16(); n.version = r.u16()
  if (n.networkType !== NET_TYPE_LAD) throw new Error('非 LAD 网络不支持')
  n.titleOffset = r.pos; n.title = r.strl(); if (r.u8() !== 0) throw new Error('标题结束字节不是 0'); n.commentOffset = r.pos; n.comment = r.strl(); n.networkVersion = r.u8()
  if (n.networkVersion !== 1) throw new Error('不支持的 network_version ' + n.networkVersion)
  n.lineStatusCount = r.u16(); n.lineStatus = []
  for (let i = 0; i < n.lineStatusCount; i++) {
    const o = { index: r.u16() }; if (o.index !== 0xffff) { o.unnamed1 = r.u8(); o.lineContent = r.strl() } n.lineStatus.push(o)
  }
  n.unnamed9 = r.u8(); n.lineCommentCount = r.u16(); n.lineCommentData = []
  for (let i = 0; i < n.lineCommentCount; i++) {
    const o = { index: r.u16() }
    if (o.index !== 0xffff) { o.unnamed1 = r.u8(); o.unnamed2 = r.u8(); o.unnamed3 = r.u8(); o.unnamed4 = r.u32(); o.unnamed5 = r.strl() }
    n.lineCommentData.push(o)
  }
  n.usually2 = r.u8(); n.bookmark = r.u32(); const z = r.u16(); if (z !== 0) throw new Error('网络头保留字非 0')
  n.compiledStlCount = r.u16(); const comp = n.compiledStlCount
  for (let i = 0; i < comp; i++) skipStlCombi(r)
  if (r.u8() !== 1) throw new Error('网络固定字节不是 1')
  n.ladCellCount = r.u16(); n.ladCell = []
  for (let i = 0; i < n.ladCellCount; i++) n.ladCell.push(readCell(r))
  n.end = r.pos
  return n
}

// ── 定位 POU：`0d 00 <GBK名长> <名> 零尾` 标记前 31 字节是 R2.04 v8 的 POU 头 ──
export function listPous(buf) {
  const out = []
  for (let mark = 0; mark + 8 < buf.length; mark++) {
    if (buf[mark] !== 0x0d || buf[mark + 1] !== 0) continue
    const ln = buf.readUInt16LE(mark + 2); if (!ln || ln > 100 || mark + 4 + ln + 6 > buf.length) continue
    let zeros = 0; for (let k = mark + 4 + ln; k < mark + 4 + ln + 6; k++) if (buf[k] === 0) zeros++
    if (zeros < 6) continue
    const start = mark - 31; if (start < 0 || buf[start] !== 8) continue
    try {
      const p = parsePou(buf, start)
      if (p.nameOffset !== mark + 2) continue
      out.push(p)
    } catch { /* 不是真 POU */ }
  }
  return out
}
export function parsePou(buf, start) {
  const r = new Reader(buf, start); const p = { start }
  p.version = r.u8(); if (p.version !== 8) throw new Error('只支持 POU version=8')
  p.pouType = r.u16(); if (![1000, 1001, 1002, 1003].includes(p.pouType)) throw new Error('POU 类型异常')
  if (r.u16() !== 0) throw new Error('POU not_index 非 0')
  p.index = r.u16(); p.originAndProtection = r.u16(); p.protection = r.u8(); p.origin = r.u8(); r.skip(16); p.editorOpen = r.u32()
  p.blockVersion = r.u16(); if (p.blockVersion !== 0x000d) throw new Error('只支持 block_version=0x000d，实得 0x' + p.blockVersion.toString(16))
  p.nameOffset = r.pos; p.nameRaw = r.strl(); if (!p.nameRaw) throw new Error('POU 名为空')
  p.name = new TextDecoder('gbk').decode(Buffer.from(p.nameRaw, 'latin1'))
  // 从名字之后严格向前：u8 0、strl comment、u8 0、strl author、89 字节保护、32 字节时间、u8 0、u16 网络数。
  const q = r
  if (q.u8() !== 0) throw new Error('POU 内容起始字节非 0')
  p.comment = q.strl(); if (q.u8() !== 0) throw new Error('作者前分隔字节非 0'); p.author = q.strl(); q.skip(89); p.timestampCreated = q.bytes(16).toString('hex'); p.timestampModified = q.bytes(16).toString('hex')
  if (q.u8() !== 0) throw new Error('网络数前保留字节非 0')
  p.networkCountOffset = q.pos; p.networkCount = q.u16(); p.networks = []
  for (let i = 0; i < p.networkCount; i++) p.networks.push(readNetwork(q))
  p.networksEnd = q.pos
  return p
}
export function findPou(buf, name) {
  const hits = listPous(buf).filter(p => p.name === name)
  if (hits.length !== 1) throw new Error(`按名找 POU「${name}」应恰好 1 个，实得 ${hits.length} 个`)
  return hits[0]
}
export function encodeBuf(parts) { return Buffer.concat(parts.filter(Boolean)) }
