/**
 * 欧姆龙助记符参考（离线、只读）。
 *
 * 数据来自 CX-Programmer 安装目录里两份自带数据，已预先提取到 ./ref/*.json：
 *   - cx-pdata-mnemonics.json ← CX-Pdata.dll：现役助记符记号块（2992 槽 / 939 个不同记号）
 *   - syswin-legacy-instructions.json ← SYSWIN.DAT：旧 SYSWIN 指令定义（182 条 / 179 个不同名）
 *
 * 用途：解码时给每个助记符做一次「是否属于 CX-Programmer 自带词汇」的核对；现役词表为主，
 * 旧 SYSWIN 表仅作兼容参考。词表不含「数值功能码 → 助记符」映射，也不含操作数/语义规则。
 *
 * 命令行（参考查询工具）：
 *   node instruction-ref.mjs stats
 *   node instruction-ref.mjs lookup MOV "AND>(320)" LDNOT
 *   node instruction-ref.mjs list [前缀]
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REF_DIR = join(HERE, 'ref')

let modernCache = null
let legacyCache = null

function loadModern() {
  if (!modernCache) {
    const info = JSON.parse(readFileSync(join(REF_DIR, 'cx-pdata-mnemonics.json'), 'utf8'))
    const counts = new Map()
    for (const token of info.entries) counts.set(token, (counts.get(token) ?? 0) + 1)
    modernCache = { info, counts }
  }
  return modernCache
}

function loadLegacy() {
  if (!legacyCache) {
    const info = JSON.parse(readFileSync(join(REF_DIR, 'syswin-legacy-instructions.json'), 'utf8'))
    const names = new Map()
    for (const rec of info.records) {
      const key = normalizeLegacyName(rec.mnemonic)
      if (!names.has(key)) names.set(key, [])
      names.get(key).push(rec.mnemonic)
    }
    legacyCache = { info, names }
  }
  return legacyCache
}

/** 把指令名归一成词表记号：去掉可选微分前缀 @/%、末尾功能码 (NNN) 与首尾空白。 */
export function normalizeMnemonic(rawName) {
  let s = String(rawName ?? '').trim()
  if (/^[@%]/.test(s)) s = s.slice(1)
  s = s.replace(/\(\d+\)$/, '').trim()
  return s
}

/** 旧 SYSWIN 表名去空格后大小写不敏感比较（如 `AND LD` → `ANDLD`）。 */
export function normalizeLegacyName(rawName) {
  return String(rawName ?? '').replace(/\s+/g, '').trim().toUpperCase()
}

/** 查一个助记符在两份参考表里的收录情况（输入可带 @/% 前缀或 (功能码)）。 */
export function lookupMnemonic(rawName) {
  const mnemonic = normalizeMnemonic(rawName)
  const variants = loadModern().counts.get(mnemonic) ?? 0
  const legacyNames = loadLegacy().names.get(normalizeLegacyName(mnemonic)) ?? []
  return {
    mnemonic,
    modern: { source: 'CX-Pdata.dll', known: variants > 0, variants },
    legacy: { source: 'SYSWIN.DAT', known: legacyNames.length > 0, names: legacyNames },
  }
}

/** 两份表的来源与规模（不含全量数据）。 */
export function referenceMeta() {
  const m = loadModern().info
  const l = loadLegacy().info
  return {
    modern: {
      id: m.id, title: m.title, source: m.source, sourceApp: m.sourceApp, kind: m.kind,
      slotCount: m.slotCount, uniqueCount: m.uniqueCount, description: m.description,
    },
    legacy: {
      id: l.id, title: l.title, source: l.source, kind: l.kind,
      recordCount: l.recordCount, uniqueMnemonicCount: l.uniqueMnemonicCount,
      payloadFieldCount: l.payloadFieldCount, description: l.description,
    },
  }
}

/** 列出参考词表里的不同记号（现役表）。prefix 为空返回全部。 */
export function listModernMnemonics(prefix = '') {
  const p = String(prefix ?? '')
  return loadModern().info.unique.filter((t) => t.startsWith(p))
}

/**
 * 对一份助记符频次（键可带 (功能码)，如 "MOV(021)"）做参考核对。
 * @param {Record<string, number>|Map<string, number>} histogram
 * @returns {{generatedFrom: object, summary: object, rows: Array<object>}}
 */
export function auditMnemonicReference(histogram) {
  const baseCounts = new Map()
  let uses = 0
  const entries = histogram instanceof Map ? histogram.entries() : Object.entries(histogram || {})
  for (const [rawName, n] of entries) {
    const base = normalizeMnemonic(rawName)
    const num = Number(n) || 0
    if (!base || num <= 0) continue
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + num)
    uses += num
  }
  const rows = []
  for (const [mnemonic, count] of baseCounts) {
    const hit = lookupMnemonic(mnemonic)
    rows.push({
      mnemonic, count,
      modern: hit.modern.known, modernVariants: hit.modern.variants,
      legacy: hit.legacy.known,
    })
  }
  rows.sort((a, b) => b.count - a.count || a.mnemonic.localeCompare(b.mnemonic))
  const modernRows = rows.filter((r) => r.modern)
  const legacyRows = rows.filter((r) => r.legacy)
  const summary = {
    distinct: rows.length,
    uses,
    modernMatchedDistinct: modernRows.length,
    modernMatchedUses: modernRows.reduce((s, r) => s + r.count, 0),
    modernMissing: rows.filter((r) => !r.modern).map((r) => r.mnemonic),
    legacyMatchedDistinct: legacyRows.length,
    legacyMatchedUses: legacyRows.reduce((s, r) => s + r.count, 0),
    legacyMissing: rows.filter((r) => !r.legacy).map((r) => r.mnemonic),
  }
  return {
    generatedFrom: { modern: 'CX-Pdata.dll', legacy: 'SYSWIN.DAT', fields: 'mnemonic-only' },
    summary,
    rows,
  }
}

function printStats() {
  const meta = referenceMeta()
  console.log(`现役助记符词表：${meta.modern.source}（${meta.modern.sourceApp}）— ${meta.modern.slotCount} 个槽 / ${meta.modern.uniqueCount} 个不同记号`)
  console.log(`  用途：核对解析出的助记符是否属于 CX-Programmer 自带现役词汇；不含数值功能码映射、操作数规则或语义。`)
  console.log(`旧 SYSWIN 指令表：${meta.legacy.source} — ${meta.legacy.recordCount} 条记录 / ${meta.legacy.uniqueMnemonicCount} 个不同名`)
  console.log(`  用途：旧机型指令的兼容参考；字段为原始 32 位值，仅作辅助。`)
}

function runCli() {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'stats') { printStats(); return }
  if (cmd === 'lookup') {
    if (!rest.length) { console.log('用法: node instruction-ref.mjs lookup <助记符> [...]'); process.exitCode = 2; return }
    for (const raw of rest) {
      const hit = lookupMnemonic(raw)
      const m = hit.modern.known ? `命中（该记号在现役词表出现 ${hit.modern.variants} 次）` : '未收录'
      const l = hit.legacy.known ? `命中（${hit.legacy.names.join(' / ')}）` : '未收录'
      console.log(`${hit.mnemonic}  →  CX-P现役词表: ${m}  |  旧SYSWIN表: ${l}`)
    }
    return
  }
  if (cmd === 'list') {
    const list = listModernMnemonics(rest[0] ?? '')
    console.log(list.join('\n'))
    return
  }
  console.log('欧姆龙助记符参考工具（CX-Programmer 安装自带词表的离线提取）')
  console.log('  node instruction-ref.mjs stats')
  console.log('  node instruction-ref.mjs lookup [助记符...]   （如 MOV "AND>(320)" LDNOT）')
  console.log('  node instruction-ref.mjs list [前缀]          （列现役词表的不同记号）')
}

const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isMain) runCli()
