/**
 * 解码产物的程序正文解析：`程序.lad`（网络级指令序列）与 `pous\*.txt`（CoDeSys 系的 ST 源码）。
 *
 * 两种文件的「块」定义不一样（见 dsh-plc-decode 的《解码产物格式》）：
 * - S7-200 SMART：块名＋网络号，所以 `程序.lad` 里的 `## 块名` 与 `Network N` 都是可选层级，
 *   面板同时提供「整块」与「单网络」两个粒度；
 * - CoDeSys 系：ST 里没有可靠的网络边界，块就是 POU，所以 `pous` 只到 POU 一层。
 *
 * 这里只读、只解析，不改任何文件。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** `程序.lad` 的文件名（解码工具固定产出这个名字）。 */
export const LAD_NAME = '程序.lad'

/** POU 源码目录名（CoDeSys 解码固定产出这个名字）。 */
export const POUS_DIR = 'pous'

/**
 * 按 UTF-8 读文本，去掉 BOM；读不到返回 undefined。
 * @param {string} path - 文件路径。
 * @returns {string | undefined} 文本，或 undefined。
 */
export function readText(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch (_missing) {
    return undefined
  }
}

/**
 * 按行切分，并把末尾的空行去掉（两种解码产物都在结尾留空行，留着只会多出空行号）。
 * @param {string} text - 文本。
 * @returns {string[]} 行数组。
 */
export function splitLines(text) {
  const lines = text.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  return lines
}

/** `## 块名` —— 程序.lad 里的块边界。 */
const POU_HEAD = /^##\s+(\S.*?)\s*$/

/** `Network 3` —— 程序.lad 里的网络边界。 */
const NET_HEAD = /^Network\s+(\d+)\s*$/

/**
 * 解析 `程序.lad`：标题注释行丢弃，`## 块名` 起一个块，`Network N` 起一个网络。
 *
 * 网络的正文不含 `Network N` 这行本身，块正文也不含网络头——这样网络重编号不会让正文多出标题行。
 * @param {string} text - 文件全文。
 * @returns {Array<{ name: string, lines: string[], nets: Array<{ n: number, lines: string[] }> }>} 按文件顺序的块。
 */
export function parseLad(text) {
  const out = []
  let pou
  let net
  for (const line of splitLines(text)) {
    const head = POU_HEAD.exec(line)
    if (head !== null) {
      pou = { name: head[1], lines: [], nets: [] }
      out.push(pou)
      net = undefined
      continue
    }
    // 第一个 `## ` 之前是文件头注释（说明指令集覆盖范围），不属于任何块。
    if (pou === undefined) continue
    const netHead = NET_HEAD.exec(line)
    if (netHead !== null) {
      net = { n: Number(netHead[1]), lines: [] }
      pou.nets.push(net)
      continue
    }
    pou.lines.push(line)
    if (net !== undefined) net.lines.push(line)
  }
  for (const entry of out) trimTrailing(entry.lines)
  return out
}

/**
 * 去掉数组末尾的空行。
 * @param {string[]} lines - 就地修改的行数组。
 * @returns {void}
 */
function trimTrailing(lines) {
  while (lines.length > 0 && String(lines[lines.length - 1]).trim() === '') lines.pop()
}

/**
 * 读一个解码产物目录里的 POU 源码：`pous\*.txt`，一个文件一个 POU。
 * @param {string} dir - 解码产物目录。
 * @returns {Map<string, { lines: string[], path: string, mtimeMs: number }> | undefined} 名字 → 源码；没有该目录返回 undefined。
 */
export function readPous(dir) {
  const pousDir = join(dir, POUS_DIR)
  let entries
  try {
    entries = readdirSync(pousDir, { withFileTypes: true })
  } catch (_missing) {
    return undefined
  }
  const out = new Map()
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!entry.name.toLowerCase().endsWith('.txt')) continue
    const path = join(pousDir, entry.name)
    const text = readText(path)
    if (text === undefined) continue
    let mtimeMs = 0
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch (_gone) {
      continue
    }
    out.set(entry.name.slice(0, -4), { lines: splitLines(text), path, mtimeMs })
  }
  return out.size > 0 ? out : undefined
}

/**
 * 读一个解码产物目录的程序正文，两种产物都认。
 * @param {string} dir - 解码产物目录。
 * @returns {object | undefined} `{ lad, ladPath, ladMtimeMs, pous }`；两样都没有返回 undefined。
 */
export function readProgram(dir) {
  const ladPath = join(dir, LAD_NAME)
  let lad
  let ladMtimeMs = 0
  const text = readText(ladPath)
  if (text !== undefined) {
    try {
      ladMtimeMs = statSync(ladPath).mtimeMs
    } catch (_gone) {
      ladMtimeMs = 0
    }
    lad = parseLad(text)
    if (lad.length === 0) lad = undefined
  }
  const pous = readPous(dir)
  if (lad === undefined && pous === undefined) return undefined
  return { lad, ladPath: lad === undefined ? undefined : ladPath, ladMtimeMs, pous }
}

/**
 * 取某块某网络（或整块、或 POU 文件）的行。
 * @param {object | undefined} program - `readProgram` 的结果。
 * @param {string} unit - 块名 / POU 名。
 * @param {number | null} net - 网络号；null 表示整块或 POU 文件。
 * @returns {{ lines: string[], found: boolean }} 行与「该侧是否存在这个单元」。
 */
export function programLines(program, unit, net) {
  if (program === undefined) return { lines: [], found: false }
  if (Array.isArray(program.lad)) {
    const pou = program.lad.find(entry => entry.name === unit)
    if (pou !== undefined) {
      if (net === null) return { lines: pou.lines, found: true }
      const node = pou.nets.find(entry => entry.n === net)
      return node === undefined ? { lines: [], found: false } : { lines: node.lines, found: true }
    }
  }
  const file = program.pous === undefined ? undefined : program.pous.get(unit)
  if (file !== undefined) {
    // POU 文件没有网络层级：选了网络说明两侧产物格式不一致，只给整份正文。
    return { lines: file.lines, found: net === null }
  }
  return { lines: [], found: false }
}

/**
 * 列出一个解码产物的单元骨架：块名 → 网络号集合，两种产物合并。
 * @param {object | undefined} program - `readProgram` 的结果。
 * @returns {Map<string, { name: string, lad: boolean, file: boolean, nets: number[] }>} 单元表。
 */
export function unitIndex(program) {
  const units = new Map()
  const ensure = (name) => {
    let unit = units.get(name)
    if (unit === undefined) {
      unit = { name, lad: false, file: false, nets: [] }
      units.set(name, unit)
    }
    return unit
  }
  if (program !== undefined && Array.isArray(program.lad)) {
    for (const pou of program.lad) {
      const unit = ensure(pou.name)
      unit.lad = true
      for (const net of pou.nets) {
        if (!unit.nets.includes(net.n)) unit.nets.push(net.n)
      }
    }
  }
  if (program !== undefined && program.pous !== undefined) {
    for (const name of program.pous.keys()) ensure(name).file = true
  }
  for (const unit of units.values()) unit.nets.sort((x, y) => x - y)
  return units
}
