// smart-lad.mjs —— 【旧平铺指令记录解析器，仅供索引/兼容参考】从 S7-200 SMART .smart 抽编译侧指令记录
//
// 2026-12-24 起：不再作为拓扑/出图依据。它按记录顺序抽出的 LD/A/O/ON/LPS/LRD/LPP 是平铺序列，遇到并联/
// 多分支会失真（不能表达真实连接、也不含完整盒实参与库调用引脚）。拓扑与文字梯形图请看同目录的
// smart-native-lad.mjs（读原生 LAD 单元的行列、类型、竖线、实参）；smart-lad 与 ladder-auto 已切到该路径。
//
// 原理（旧：结构按格式解析，并用导出的 .awl 做网络级核对）：
//   · 每个元件记录 = [u32 序号][u16 操作码][9B 头][9B 实例][载荷]；序号 = 该指令在网络里的位次
//   · 结构指令（LPS/LRD/LPP/EU/ED）单独成记录：[u32 序号][1B 操作码][02 01 01 00 00]
//   · 比较指令的第二个操作数（常数）紧跟其后：[01 02 <len> 01][u32 值]
//
// 用法: node smart-lad.mjs <工程.smart> [块名] [--net=N]
import fs from 'node:fs'
import zlib from 'node:zlib'

// 0x100 = HC（高速计数器当前值，只读双字，如 HC0）。
// 0x1000 = AC（累加器 AC0–AC3，库调用与双字指针会用到）。
const AREA = { 1: 'I', 2: 'Q', 0x10: 'V', 0x20: 'M', 0x40: 'T', 0x80: 'C', 0x100: 'HC', 0x200: 'SM', 0x1000: 'AC', 0x2000: 'L' }
const TY = { 1: 'bit', 2: 'byte', 4: 'word', 8: 'dword' }
// 操作码表：只放「元素类型」这一层（触点／线圈／盒）。比较指令不查表，按语法算（见 cmpName）。
const OPID = {
  510: 'LD', 511: 'A', 512: 'O', 513: 'ON', 514: 'AN',
  532: '=', 534: 'S', 536: 'R',
  700: 'CTU_PV', 730: '*I', 736: 'INCW', 781: 'MOVW', 855: 'TON',
}
// 盒内引脚名标记（与 index.js 的 BOX_PIN_NAMES 同口径，补上常见库引脚）。
// 只用于「实参 → 引脚」配对：数量对不上就不配，避免把 A 的实参挂到 B 的引脚上。
const BOX_PINS = new Set(['EN', 'ENO', 'IN', 'IN1', 'IN2', 'IN3', 'IN4', 'OUT', 'OUT1', 'OUT2', 'N', 'PT', 'ET', 'Q', 'CV', 'PV', 'RESET', 'PRE', 'ACC'])

/**
 * 比较指令的助记符按语法算，不查对照表：
 * 比较操作码是连续三块（字节 570 起 / 字 588 起 / 双字 606 起），每块 18 个 =
 * 6 个关系（= <> >= <= > <）× 3 个栈操作（LD / A / O）。
 * 例：570+9 = 579 → 字节块、第 4 个关系 <=、第 1 个栈操作 LD → LDB<=。
 * 语法是否成立由 tools 侧的 smart-opcal.mjs 拿 STL 导出逐条核对；核对不过时解码器不打名字，只给 ?opNNN。
 */
function cmpName(op) {
  if (op < 570 || op > 623) return null
  const i = op - 570
  const size = ['B', 'W', 'D'][Math.floor(i / 18)]
  const rel = ['=', '<>', '>=', '<=', '>', '<'][Math.floor((i % 18) / 3)]
  const stack = ['LD', 'A', 'O'][i % 3]
  return stack + size + rel
}
// 结构指令记录里那一个字节
const CTRL = { 0x0b: 'EU', 0x0d: 'ED', 0x11: 'LPS', 0x12: 'LRD', 0x13: 'LPP' }

const file = process.argv[2]
const wantBlock = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : null
const wantNet = (process.argv.find(a => a.startsWith('--net=')) || '').replace('--net=', '')
if (!file) { console.error('用法: node smart-lad.mjs <工程.smart> [块名] [--net=N]'); process.exit(1) }

const buf = fs.readFileSync(file)
if (buf.readUInt32LE(0) !== 0x00334853) throw new Error('不是 SH3 头的 .smart 工程')
const docLen = buf.readUInt32LE(0x6c)
const d = zlib.inflateSync(buf.subarray(0x70, 0x70 + docLen + 4096)).subarray(0, docLen)
const gbk = new TextDecoder('gb18030')

// 符号表：名字 → 地址（用于把符号名形式的记录解析回地址）
const sym = new Map()
for (let i = 0; i < d.length - 24; i++) {
  if (d[i] !== 2 || d[i + 1] !== 0) continue
  const ln = d.readUInt16LE(i + 2)
  if (ln > 0 && ln < 40 && i + 17 + ln < d.length && d[i + 4 + ln] === 0 && d[i + 5 + ln] === 1 && d[i + 6 + ln] === 2 && d[i + 7 + ln] === 0) {
    const t = d[i + 8 + ln]
    if (TY[t] && AREA[d.readUInt32LE(i + 9 + ln)]) {
      const n = gbk.decode(d.subarray(i + 4, i + 4 + ln)).replace(/\0+$/, '')
      if (n && !sym.has(n)) sym.set(n, addrOf(t, d.readUInt32LE(i + 9 + ln), d.readUInt32LE(i + 13 + ln)))
    }
    i += 17 + ln
    continue
  }
}

// 地址 → 符号名（反查）：程序行里的地址直接带出中文名，AI 读程序不必回查符号表。
// 同一地址有多个别名时取先出现的那个。
const nameOfAddr = new Map()
for (const [n, a] of sym) if (!nameOfAddr.has(a)) nameOfAddr.set(a, n)

function addrOf(t, area, v) {
  const a = AREA[area]
  if (a === 'HC') return 'HC' + v
  if (a === 'AC') return 'AC' + v
  if (t === 1) return (area === 0x40 || area === 0x80) ? a + v : a + (v >> 3) + '.' + (v & 7)
  return a + ({ 2: 'B', 4: 'W', 8: 'D' })[t] + v
}
function operand(p, q = p + 18) {           // p = 元素头（或盒尾起点）；q = 操作数记录起点
  if (d[q] === 2 && [0, 1, 2].includes(d[q + 1]) && TY[d[q + 2]] && AREA[d.readUInt32LE(q + 3)]) {
    const prefix = d[q + 1] === 1 ? '&' : d[q + 1] === 2 ? '*' : ''
    return prefix + addrOf(d[q + 2], d.readUInt32LE(q + 3), d.readUInt32LE(q + 7))
  }
  if (d[q] === 1 && d[q + 1] === 0 && d[q + 2] === 1 && d[q + 3] === 0) {
    const l = d[q + 4]
    return '"' + gbk.decode(d.subarray(q + 5, q + 5 + l)) + '"'
  }
  return null
}

/** 一条操作数/常数/符号记录解成可读文字；不是操作数记录返回 null。
 *  · 地址/指针：`02 00|01 <type> <area:4LE> <addr:4LE>`（11 字节）
 *  · 常数：`01 <tag 01|02|04> <type 01|02|04|08> 01 <u32LE>`（9 字节）
 *  · 符号操作数：`01 00 <01|02> 00 <len> <GBK/ASCII 名>`（5+len 字节）
 *  比较触点与双操作数元件的第二操作数固定在记录头 +43；盒尾从第 20 字节起按顺序罗列。
 *  旧实现用 constAfter 从 +29 起盲扫 0x40 字节，会把下一条线圈/触点的操作数误当成第二操作数；
 *  且只认 `01 02` 常数，漏掉 `01 01`/`01 04` 两种立即数与全部符号操作数。
 *  现按记录位置解，不再跨记录取数。 */
function valueOperandAt(q) {
  if (q < 0 || q + 11 > d.length) return null
  if (d[q] === 2 && [0, 1, 2].includes(d[q + 1]) && TY[d[q + 2]]) {
    const area = d.readUInt32LE(q + 3)
    if (AREA[area] !== undefined) {
      const prefix = d[q + 1] === 1 ? '&' : d[q + 1] === 2 ? '*' : ''
      return { text: prefix + addrOf(d[q + 2], area, d.readUInt32LE(q + 7)), len: 11, kind: d[q + 1] === 1 ? 'ptr' : d[q + 1] === 2 ? 'deref' : 'addr' }
    }
  }
  if (d[q] === 1 && [1, 2, 4].includes(d[q + 1]) && [1, 2, 4, 8].includes(d[q + 2]) && d[q + 3] === 1) {
    const v = d.readUInt32LE(q + 4)
    return { text: String(v), len: 9, kind: 'const' }
  }
  if (d[q] === 1 && d[q + 1] === 0 && [1, 2].includes(d[q + 2]) && d[q + 3] === 0) {
    const len = d[q + 4]
    if (len > 0 && len < 60 && q + 5 + len <= d.length) {
      const raw = d.subarray(q + 5, q + 5 + len)
      if ([...raw].every(b => b === 0 || (b >= 0x20 && b < 0x7f) || b >= 0x81)) {
        const name = gbk.decode(raw).replace(/\0+$/, '')
        if (name && !/[\x00-\x1f\x7f]/.test(name)) return { text: '"' + name + '"', len: 5 + len, kind: 'sym' }
      }
    }
  }
  return null
}

/**
 * 指令盒记录（2026-11-21 解出，此前的版本只给它留 [盒] 占位）：
 *   01 01 00 00 00 <位次 1B> 02 03 01 <模板ID> 01 <模板ID> 01 00 02 00 03 00 <盒名 ASCII\0>
 *   盒名固定从 p+18 起；模板 ID 段（p+9..p+17，两个 ID 相同）用来把真盒与「引脚名续段」(EN/IN1/PT…)
 *   区分开——续段没有这一段，只有引脚名。
 * 实参：模板头之后（本格式固定 p+176）是实例尾，前 20 字节为实例头，随后按顺序罗列实参：
 *   地址/指针 02 00|01 <type> <area> <addr>、常数 01 01|02|04 <type> 01 <u32>、
 *   符号操作数 01 00 01|02 00 <len> <名>（符号名或形参名）。
 *   旧实现从模板头一路盲扫，漏了 01 04 立即数、类型 08 与符号操作数，导致部分盒实参残缺。
 *   现按实例尾顺序解，不再把引脚表/模板串当实参。
 */
function boxAt(p) {
  if (!(d[p] === 1 && d[p + 1] === 1 && d[p + 2] === 0 && d[p + 3] === 0 && d[p + 4] === 0 && d[p + 7] === 3 && d[p + 8] === 1)) return null
  if (!(d[p + 9] === d[p + 11] && d[p + 10] === 1 && d[p + 12] === 1 && d[p + 13] === 0 && d[p + 14] === 2 && d[p + 15] === 0 && d[p + 16] === 3 && d[p + 17] === 0)) return null
  let q = p + 18, name = ''
  while (q < Math.min(p + 40, d.length) && /[A-Za-z0-9_]/.test(String.fromCharCode(d[q]))) { name += String.fromCharCode(d[q]); q++ }
  if (name.length < 2 || name.length > 16 || d[q] !== 0) return null
  let end = p + 9
  for (let r = p + 9; r < Math.min(p + 0x180, d.length); r++) {
    const isRec = d[r] === 1 && d[r + 1] === 1 && d[r + 2] <= 2 && d[r + 3] === 0 && d[r + 4] === 0 && d[r + 7] === 3 && d[r + 8] === 1
    if (isRec || (d[r] === 0xe9 && d[r + 1] === 3 && d[r + 3] === 1 && d[r + 5] === 2)) { end = r; break }
    end = r
  }
  let base = -1
  for (let r = p + 160; r < Math.min(p + 200, end - 6); r++) {
    if (d[r] === 1 && d[r + 1] === 1 && d[r + 2] >= 1 && d[r + 2] <= 8 && d[r + 3] === 0 && d[r + 4] === 0xff && d[r + 5] === 0xff) { base = r; break }
  }
  const args = []
  if (base > 0) {
    for (let i = base + 20; i + 9 <= end;) {
      const t = valueOperandAt(i)
      if (t) { args.push(t.text); i += t.len } else i++
    }
  }
  // 盒内引脚名：ASCII 标记 token；只收 BOX_PINS 里的名字（盒名本身不在表内）
  const pins = []
  for (let i = p + 9; i + 1 < end; i++) {
    if (d[i] >= 0x20 && d[i] < 0x7f) {
      let j = i
      while (j < end && d[j] >= 0x20 && d[j] < 0x7f) j++
      const s = d.subarray(i, j).toString('ascii')
      if (BOX_PINS.has(s)) pins.push(s)
      i = j
    }
  }
  // 调用盒：窗口尾（或窗口内）是 E9 03 记录时带出被调块名
  let callee = null
  for (let r = p + 9; r + 9 < end; r++) {
    if (d[r] === 0xe9 && d[r + 1] === 3 && d[r + 3] === 1 && d[r + 5] === 2 && d[r + 6] === 9 && d[r + 7] === 3 && d[r + 8] === 0) {
      let q2 = r + 9
      while (q2 < Math.min(r + 49, d.length) && d[q2] !== 0) q2++
      if (d[q2] === 0) { callee = gbk.decode(d.subarray(r + 9, q2)); break }
    }
  }
  const ins = callee ? 'CALL' : name
  const arg = callee ? [callee, ...args].join(', ') : args.join(', ')
  return { p, idx: -1, ins, arg, slot: true, box: true, end, args, pins }
}

/** 子程序调用：E9 03 <xx> 01 00 02 09 03 00 <块名 GBK\0> */
function callAt(p) {
  if (!(d[p] === 0xe9 && d[p + 1] === 3 && d[p + 3] === 1 && d[p + 5] === 2 && d[p + 6] === 9 && d[p + 7] === 3 && d[p + 8] === 0)) return null
  let q = p + 9
  while (q < Math.min(p + 9 + 40, d.length) && d[q] !== 0) q++
  if (d[q] !== 0) return null
  const name = gbk.decode(d.subarray(p + 9, q)).replace(/\0+$/, '')
  if (!name || name.length > 40) return null
  return { p, idx: -1, ins: 'CALL', arg: name, slot: true, call: true, end: q + 1 }
}

/** 槽式网络的标记块：单字节 P/N/S/R，后面跟 ≥16 个 0 */
function markBefore(p) {
  const hits = []
  for (let q = p - 0x40; q >= Math.max(0, p - 0x160); q--) {
    const c = d[q]
    if ((c === 0x50 || c === 0x4e || c === 0x53 || c === 0x52) && d[q + 1] === 0 && d[q + 2] === 0) {
      let z = 0; for (let t = q + 1; t < q + 40 && d[t] === 0; t++) z++
      if (z >= 16) hits.push({ q, ch: String.fromCharCode(c) })
      if (hits.length >= 2) break
    }
  }
  // 线圈标记距元件头约 0x69，边沿标记约 0x119
  const coil = hits.find(h => p - h.q >= 0x40 && p - h.q <= 0x90 && (h.ch === 'S' || h.ch === 'R'))
  const edge = hits.find(h => p - h.q > 0x90 && p - h.q <= 0x160 && (h.ch === 'P' || h.ch === 'N'))
  return [coil, edge]
}

/** 符号名记录里的名字（Y=2 形式） */
function symbolOf(p) {
  const q = p + 18
  if (d[q] === 1 && d[q + 1] === 0 && d[q + 2] === 1 && d[q + 3] === 0) {
    const l = d[q + 4]
    if (l > 0 && l < 60) {
      const name = gbk.decode(d.subarray(q + 5, q + 5 + l))
      return '"' + name + '"'
    }
  }
  return null
}

/** 抽一个字节区间里的指令记录 */
function extract(A, B) {
  const isHeadP = (p) => d[p] === 1 && d[p + 1] === 1 && [1, 2].includes(d[p + 2]) && d[p + 3] === 0 && d[p + 4] === 0 && d[p + 7] === 3 && d[p + 8] === 1
  // 预扫：槽式线圈的位置（符号名形式的触点只在槽式网络里才算指令）
  const coilAt = []
  for (let p = A; p < B; p++) if (isHeadP(p)) { const mk = markBefore(p); if (mk[0]) coilAt.push(p) }
  const recs = []
  for (let p = A; p < B; p++) {
    // 指令盒（2026-11-21：不再跳过，盒名＋实参一起解出）
    const bx = boxAt(p)
    if (bx) { recs.push(bx); p = bx.end - 1; continue }
    // 子程序调用（盒头之外的独立 E9 记录）
    const cl = callAt(p)
    if (cl) { recs.push(cl); p = cl.end - 1; continue }
    // 结构指令
    if (d[p + 5] === 0x02 && d[p + 6] === 0x01 && d[p + 7] === 0x01 && d[p + 8] === 0x00 && d[p + 9] === 0x00 && CTRL[d[p + 4]]) {
      recs.push({ p, idx: d.readUInt32LE(p), ins: CTRL[d[p + 4]], arg: '' })
      continue
    }
    // 槽式网络的分支标记（b6=2 记录 = 新支路，等价 LRD）
    if (d[p] === 1 && d[p + 1] === 1 && d[p + 2] === 0 && d[p + 3] === 0 && d[p + 4] === 0 && d[p + 6] === 2 && d[p + 7] === 3 && d[p + 8] === 1) {
      recs.push({ p, idx: -1, ins: 'LRD', arg: '', slot: true, marker: true })
      continue
    }
    // 元件
    if (d[p] === 1 && d[p + 1] === 1 && [1, 2].includes(d[p + 2]) && d[p + 3] === 0 && d[p + 4] === 0 && d[p + 7] === 3 && d[p + 8] === 1) {
      const y = d[p + 6]
      const arg0 = operand(p)
      if (y === 1 && arg0) {
        const opid = d.readUInt16LE(p - 2), idx = d.readUInt32LE(p - 6)
        let ins = cmpName(opid) || OPID[opid]
        // 比较段里算不出名字的（越界/语法不符）：按 opcode 原样输出，绝不静默丢弃
        if (!ins && opid >= 570 && opid <= 623) ins = '?op' + opid
        if (ins) {
          // 比较触点（570–623）与部分双操作数指令（730、781、855）的第二操作数固定在本记录头 +43：
          // 地址（VW/VD/LD/C/…）、常数（01 01|02|04 型，含 DWORD 大常数）或符号操作数。
          // 只在本记录内取，绝不跨到下一条线圈/触点的操作数。
          let arg = arg0
          if ((opid >= 570 && opid <= 623) || opid === 730 || opid === 781 || opid === 855) {
            const second = valueOperandAt(p + 43)
            if (second) arg += ', ' + second.text
          }
          // 比较触点行尾保留原始 opcode：关系符按语法算，用 smart-opcal 拿导出 STL 核对时按这个号定位。
          if (/^\/?\?op/.test(ins) || (/[<>=]/.test(ins) && !/^(S|R|=)$/.test(ins))) arg += ` [op ${opid}]`
          recs.push({ p, idx, ins, arg })
          continue
        }
      }
      // 槽式 / 符号名形式：线圈看 P/N/S/R 标记块
      const mk = markBefore(p)
      const coil = mk[0] && mk[0].ch === 'S' ? 'S' : mk[0] && mk[0].ch === 'R' ? 'R' : null
      if (coil) {
        const edge = mk[1] && mk[1].ch === 'P' ? 'EU' : mk[1] && mk[1].ch === 'N' ? 'ED' : null
        const name = arg0 || (y === 2 ? symbolOf(p) : null)
        if (name) {
          if (edge) recs.push({ p, idx: -1, ins: edge, arg: '', slot: true })
          recs.push({ p, idx: -1, ins: coil, arg: name, slot: true, fromMark: true })
          continue
        }
      }
      if (y === 2) {
        // 符号名形式（触点）：只在槽式网络里（附近有槽式线圈）才算指令，否则是副本
        if (!coilAt.some(c => Math.abs(c - p) < 0x400)) continue
        const arg = arg0 || symbolOf(p)
        if (!arg) continue
        const tail = d.subarray(p + 18, p + 96)
        let code = null
        for (let i = 0; i < tail.length - 4; i++) {
          if (tail[i + 1] === 0x03 && tail[i + 2] === 0x01 && tail[i] >= 1 && tail[i] <= 3) { code = tail[i]; break }
        }
        const ins = code === 0x01 ? 'LD' : code === 0x02 ? 'A' : code === 0x03 ? 'O' : null
        if (ins) recs.push({ p, idx: -1, ins, arg, slot: true, sym: true })
      }
      continue
    }
  }
  return recs
}

// 块标记：`0D 00 <len u16> <GBK 名>`，名字是标识符，且名字后紧跟 ≥6 个 0
// （块清单记录尾部全 0；同 tag 的普通字符串记录尾部非 0）。不依赖任何工程的块名清单。
const BLOCKMARK = /^[\u4e00-\u9fa5A-Za-z_][\u4e00-\u9fa5A-Za-z0-9_]{0,39}$/
function findBlocks() {
  const marks = []
  for (let i = 0; i < d.length - 12;) {
    if (d[i] === 0x0d && d[i + 1] === 0x00) {
      const ln = d[i + 2] | (d[i + 3] << 8)
      if (ln > 0 && ln < 40 && i + 4 + ln + 6 <= d.length) {
        const nm = gbk.decode(d.subarray(i + 4, i + 4 + ln)).trim()
        let zeros = 0
        for (let q = i + 4 + ln; q < i + 4 + ln + 6; q++) if (d[q] === 0) zeros++
        if (nm && BLOCKMARK.test(nm) && zeros >= 6) { marks.push({ off: i, name: nm }); i += 4 + ln; continue }
      }
    }
    i += 1
  }
  return marks
}

const blocks = findBlocks()
if (!blocks.length) { console.log('（未识别到块标记）'); process.exit(0) }
/** 程序行格式：地址后带〔符号名〕；盒按引脚配对；实参数量与引脚数不符时只列引脚名，不错配。 */
const fmtArg = (s) => String(s || '').replace(/\b(HC\d+|[IQVMTCSML]{1,2}\d+(?:\.\d+)?)\b/g, (m) => (nameOfAddr.has(m) ? `${m}〔${nameOfAddr.get(m)}〕` : m))
const fmtRec = (r) => {
  const a = fmtArg(r.arg)
  return `${r.ins.padEnd(6)} ${a}`.trimEnd()
}
let out = []
for (let k = 0; k < blocks.length; k++) {
  const b = blocks[k]
  if (wantBlock && b.name !== wantBlock) continue
  const end = k + 1 < blocks.length ? blocks[k + 1].off : d.length
  const recs = extract(b.off, end)
  if (!recs.length) { out.push(`## 块：${b.name}`, '（本块内没有可识别的指令记录）'); continue }
  // 槽式/符号副本去重：与附近（±0x1000）"地址形式指令"完全相同的，视为存档副本
  const realRecs = recs.filter(r => !r.slot)
  const dropSet = new Set()
  recs.forEach((r, i) => {
    if (!r.slot || r.marker || r.box) return
    const raw = r.arg.startsWith('"') ? (sym.get(r.arg.slice(1, -1)) || r.arg) : r.arg.split(',')[0].trim()
    const win = /^(S|R|=)$/.test(r.ins) ? 0x3000 : 0x500
    if (realRecs.some(o => o.ins === r.ins && o.arg.split(',')[0].trim() === raw && Math.abs(o.p - r.p) < win)) dropSet.add(i)
  })
  // 线圈被当副本丢掉时，它前面那条边沿也要一起丢
  recs.forEach((r, i) => { if ((r.ins === 'EU' || r.ins === 'ED') && dropSet.has(i + 1)) dropSet.add(i) })
  const recs2 = recs.filter((r, i) => !dropSet.has(i))
  // 按 idx 回退切网络（槽式条目 idx=-1 不参与边界判定，只按文件顺序落在当前位置）
  const nets = []; let cn = [], last = -1
  const keep = []
  for (const r of recs2) {
    // 紧跟的"同操作数 + 同指令"副本（存档第二份）不算指令
    const prev = keep[keep.length - 1]
    if (r.slot && !r.box && !r.call && prev && prev.arg === r.arg && prev.ins === r.ins) continue
    keep.push(r)
  }
  for (let i = 0; i < keep.length; i++) {
    const r = keep[i], p = keep[i - 1]
    // 指令盒 / 子程序调用：纯按文件顺序落在当前网络，不参与网络边界判定
    // （2026-11-21：盒此前被当成「槽式条目」对待，导致每个盒后都切出一个新网络）
    if (r.box || r.call) { cn.push(r); continue }
    if (!r.slot) {
      // 打包网络：序号回退，或刚从槽式段出来 → 新网络
      if (r.idx <= last || (p && p.slot && !p.box && !p.call)) { nets.push(cn); cn = []; last = -1 }
      last = r.idx
    } else if (p && !p.slot && keep[i + 1] && keep[i + 1].slot && !keep[i + 1].box && !keep[i + 1].call && keep[i + 2] && keep[i + 2].slot && !keep[i + 2].box && keep[i + 3] && keep[i + 3].slot && !keep[i + 3].box) {
      // 打包 → 槽式（连续三条以上才算一个槽式网络）：槽式网络自成一格
      nets.push(cn); cn = []; last = -1
    }
    cn.push(r)
  }
  if (cn.length) nets.push(cn)
  // 组内二次去重：打包网络里残留的槽式副本（同组内已有同指令同地址的真身）
  for (const n of nets) {
    const real = n.filter(r => !r.slot)
    if (!real.length) continue
    for (let i = n.length - 1; i >= 0; i--) {
      const r = n[i]
      if (!r.slot || r.marker || r.box) continue
      const raw = r.arg.startsWith('"') ? (sym.get(r.arg.slice(1, -1)) || r.arg) : r.arg.split(',')[0].trim()
      if (real.some(o => o.ins === r.ins && o.arg.split(',')[0].trim() === raw)) n.splice(i, 1)
    }
  }
  // 分支标记（LRD）只在"槽式网络"里成图：该网络含标记块定类型的线圈
  for (const n of nets) {
    const isSlot = n.some(r => r.fromMark)
    if (!isSlot) {
      for (let i = n.length - 1; i >= 0; i--) if (n[i].marker) n.splice(i, 1)
      continue
    }
    const firstCoil = n.findIndex(r => r.fromMark)
    // 第一条支路之前的 LRD 无意义，丢掉；再补 LPS / LPP
    for (let i = firstCoil - 1; i >= 0; i--) if (n[i].marker) n.splice(i, 1)
    for (const r of n) if (r.marker) r.ins = 'LRD'
    const idx = n.findIndex(r => r.fromMark)
    const at = idx > 0 && (n[idx - 1].ins === 'EU' || n[idx - 1].ins === 'ED') ? idx - 1 : idx
    n.splice(at, 0, { ins: 'LPS', arg: '', slot: true })
    // LPP 落在最后一条支路之前（末支路不属于并联块）
    const k = n.length
    if (k >= 2 && (n[k - 2].ins === 'EU' || n[k - 2].ins === 'ED') && /^(S|R|=)$/.test(n[k - 1].ins)) {
      if (n[k - 3] && n[k - 3].marker) n.splice(k - 3, 1)      // 末支路的标记不是 LRD（它属于 LPP 之后那条）
      const kk = n.length
      n.splice(kk - 2, 0, { ins: 'LPP', arg: '', slot: true })
    } else n.push({ ins: 'LPP', arg: '', slot: true })
  }
  out.push(`## 块：${b.name}`)
  nets.forEach((n, i) => {
    if (wantNet && String(i + 1) !== wantNet) return
    out.push(`Network ${i + 1}`)
    // 2026-11-21：指令盒与子程序调用已带实参解出，按文件偏移顺序与触点/线圈混排输出，
    // 不再补「[盒] ← 位次 N」占位（盒自己就是一条记录，实参就在记录内）。
    out.push(...n.map(fmtRec))
  })
}
console.log([
  '# 说明：本表是 LAD 指令序列（= 串/并联结构）：LD/A/O/AN/ON 触点、EU/ED 边沿、LPS/LRD/LPP 并联支路、=/S/R 线圈、LDW>/OW< 等比较（带第二操作数）。',
  '# 地址后的〔…〕是该地址的符号名，读程序先看名字再看地址。',
  '# 比较触点行尾的 [op N] 是原始 opcode：关系符按语法算，用 smart-opcal <工程.smart> <导出.awl> 逐条核对；与软件不一致时以软件为准，拿这个号定位。',
  '# 指令盒与子程序调用已带实参输出（盒名 + 操作数，常数按出现顺序排在地址之后），与触点/线圈按文件顺序混排。',
  '',
  ...out,
].join('\n'))
