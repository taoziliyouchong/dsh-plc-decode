/**
 * 欧姆龙 CX-Programmer 工程（.cxp / .cxt）解码：解压 → 解析 → 归档产物。
 *
 * 只读源文件；全部产物写入指定的归档目录。CX-Programmer 的 .cxp 是 PKWARE DCL
 * 压缩流，解压得到 CXProgVer 文本工程；本模块把工程、PLC 配置、变量表、程序段、
 * 梯级与逐条助记符读出来，并按既有解码归档约定落盘。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { decodeProjectText, isDclStream, tryDecodeCxp } from './cxp-codec.mjs'
import { parseCxt, isNativeCxtText, CxtParseError } from './cxt-parser.mjs'
import { auditMnemonicReference, referenceMeta } from './instruction-ref.mjs'

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/**
 * 判断字节串是否欧姆龙 CX-Programmer 工程：
 *   - .cxp：PKWARE DCL 头（字节 0 ∈ {0,1}，字节 1 ∈ {4,5,6}），试解压且得到原生文本工程
 *   - .cxt：CXProgVer + ResourceCount 的纯文本工程
 * @returns {{kind: 'omron-cxp'|'omron-cxt', container: 'cxp-dcl'|'cxt-text'}|null}
 */
export function detectOmronProject(raw) {
  if (!raw || typeof raw.length !== 'number' || raw.length < 8) return null
  if (isDclStream(raw)) {
    try {
      const got = tryDecodeCxp(raw)
      if (got && isNativeCxtText(got.text)) return { kind: 'omron-cxp', container: 'cxp-dcl' }
    } catch { /* 不是有效工程 */ }
    return null
  }
  // 文本工程：先只看头部，避免把大二进制整份解码成乱码
  const headLen = Math.min(raw.length, 2048)
  const headBuf = raw.subarray(0, headLen)
  if (headBuf.includes(0) && !(headBuf[0] === 0xff && headBuf[1] === 0xfe) && !(headBuf[0] === 0xfe && headBuf[1] === 0xff)) return null
  let head = ''
  try {
    if (headBuf[0] === 0xff && headBuf[1] === 0xfe) head = new TextDecoder('utf-16le').decode(headBuf.subarray(2))
    else if (headBuf[0] === 0xfe && headBuf[1] === 0xff) head = new TextDecoder('utf-16be').decode(headBuf.subarray(2))
    else head = decodeProjectText(headBuf)
  } catch { return null }
  if (!/CXProgVer\s*:?=\s*"/.test(head)) return null
  let full = ''
  try { full = decodeProjectText(raw) } catch { return null }
  if (!isNativeCxtText(full)) return null
  return { kind: 'omron-cxt', container: 'cxt-text' }
}

/** 读入并解出一个欧姆龙工程：返回原字节、CX-Programmer 文本与容器类型。 */
export function loadOmronSource(file) {
  const raw = readFileSync(file)
  const det = detectOmronProject(raw)
  if (!det) {
    throw new CxtParseError(
      `不是可识别的欧姆龙 CX-Programmer 工程（.cxp DCL 压缩流，或带 CXProgVer 的原生 .cxt 文本）: ${file}`,
    )
  }
  let text
  if (det.kind === 'omron-cxp') {
    const got = tryDecodeCxp(raw)
    if (!got) throw new CxtParseError(`.cxp 解压失败: ${file}`)
    text = got.text
  } else {
    text = decodeProjectText(raw)
  }
  return { raw, text, ...det }
}

/** 把原生文本里的系统密码值遮住（原文留档不携带口令；报告与记录也不输出）。 */
export function maskCxtSecrets(text) {
  return String(text).replace(
    /(SystemPassword:=\s*\r?\n\s*BEGIN\s*\r?\n\s*Value:=")([^"]*)(";)/,
    (_m, a, value, tail) => a + (value ? '********' : '') + tail,
  )
}

/** 汇总工程规模（跨资源/程序/段/梯级）：全部从已解析结构数出来。 */
export function summarizeOmron(model) {
  const s = {
    resources: model.resources.length, programs: 0, sections: 0, rungs: 0,
    nonEmptyRungs: 0, emptyRungs: 0, instructions: 0, stSections: 0, markers: 0,
    rungComments: 0, globalVariables: 0, localVariables: 0,
    prefix: { none: 0, '@': 0, '%': 0 }, distinctInstructions: 0,
    mnemonicHistogram: {}, globalTypes: {}, localTypes: {},
  }
  const hist = {}
  const bump = (bucket, key) => { bucket[key] = (bucket[key] || 0) + 1 }
  for (const res of model.resources) {
    for (const v of res.globalVariables) { s.globalVariables++; bump(s.globalTypes, v.type) }
    for (const prog of res.programs) {
      s.programs++
      for (const v of prog.localVariables) { s.localVariables++; bump(s.localTypes, v.type) }
      for (const sec of prog.sections) {
        s.sections++
        if (sec.secType === 2) s.stSections++
        for (const rung of sec.programData?.rungs ?? []) {
          s.rungs++
          if (rung.comment) s.rungComments++
          s.markers += rung.markers.length
          if (rung.instructions.length > 0) s.nonEmptyRungs++
          else s.emptyRungs++
          s.instructions += rung.instructions.length
          for (const inst of rung.instructions) {
            s.prefix[inst.prefix || 'none']++
            bump(hist, inst.name + (inst.code ? `(${inst.code})` : ''))
          }
        }
      }
    }
  }
  s.mnemonicHistogram = Object.fromEntries(Object.entries(hist).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
  s.distinctInstructions = s.mnemonicHistogram ? Object.keys(hist).length : 0
  return s
}

/** 从全局/局部变量表建注释查询索引；只返回有注释的条目。 */
function buildSymbolIndex(model) {
  const byAddress = new Map()
  const byName = new Map()
  const addTo = (map, key, v, comment) => {
    let hit = map.get(key)
    if (!hit) {
      hit = { comments: [], type: v.type, address: v.address, name: v.name }
      map.set(key, hit)
    }
    if (!hit.comments.includes(comment)) hit.comments.push(comment)
  }
  const add = (v) => {
    const comment = String(v.comment ?? '').trim()
    if (!comment) return
    if (v.address) addTo(byAddress, v.address.toUpperCase(), v, comment)
    if (v.name) addTo(byName, v.name.toUpperCase(), v, comment)
  }
  for (const res of model.resources) {
    res.globalVariables.forEach(add)
    for (const prog of res.programs) prog.localVariables.forEach(add)
  }
  return { byAddress, byName }
}

/** 操作数查注释：先按地址，再按符号名；位地址查不到时退回所在通道。 */
export function symbolCommentFor(operand, index) {
  if (!operand) return ''
  const text = String(operand).trim()
  if (/^[#&$]/.test(text)) return ''
  const base = text.replace(/\[[^\]]*\]$/, '')
  if (!base) return ''
  const key = base.toUpperCase()
  let hit = index.byAddress.get(key) || index.byName.get(key)
  if (!hit && /^[A-Z0-9]+\.\d+$/.test(key)) hit = index.byAddress.get(key.replace(/\.\d+$/, ''))
  return hit ? hit.comments.join('／') : ''
}

function annotateInstruction(inst, index) {
  const notes = []
  for (const op of inst.operands) {
    const c = symbolCommentFor(op, index)
    if (c && !notes.includes(c)) notes.push(c)
  }
  return notes.join('｜')
}

const cell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim()
const mdCell = (v) => cell(v).replace(/\|/g, '\\|')
const fmtBytes = (n) => Number(n).toLocaleString('en-US')

function buildVariableTsv(model) {
  const rows = [['范围', '名称', '地址', '类型', '标志', '注释'].join('\t')]
  for (const res of model.resources) {
    for (const v of res.globalVariables) {
      rows.push(['全局', v.name, v.address, v.type, v.flags, v.comment].map(cell).join('\t'))
    }
    for (const prog of res.programs) {
      for (const v of prog.localVariables) {
        rows.push([`局部（${prog.name || '未命名程序'}）`, v.name, v.address, v.type, v.flags, v.comment].map(cell).join('\t'))
      }
    }
  }
  return rows.join('\n') + '\n'
}

function buildInstructionTsv(model) {
  const rows = [['程序', '段号', '段名', '梯级', '行', '助记符', '前缀', '指令', '功能码', '操作数', '注释'].join('\t')]
  const index = buildSymbolIndex(model)
  for (const res of model.resources) {
    for (const prog of res.programs) {
      prog.sections.forEach((sec, si) => {
        for (const rung of sec.programData?.rungs ?? []) {
          rung.instructions.forEach((inst, k) => {
            rows.push([
              prog.name, String(si), sec.name, `R${rung.index}`, String(k + 1), inst.raw, inst.prefix, inst.name,
              inst.code, inst.operands.join(' '), annotateInstruction(inst, index),
            ].map(cell).join('\t'))
          })
        }
      })
    }
  }
  return rows.join('\n') + '\n'
}

function buildRecord(model, meta, stats, refAudit) {
  return {
    generator: 'dsh-plc-decode',
    format: meta.kind,
    fingerprint: meta.fingerprint,
    container: {
      type: meta.container, sourceBytes: meta.fingerprint.size,
      textChars: meta.text.length, textLines: model.lineCount, decodedTextSha256: meta.textSha256,
    },
    header: model.header,
    stats,
    reference: refAudit,
    warnings: model.warnings,
    resources: model.resources.map((res) => ({
      name: res.name,
      plc: res.plc ? {
        name: res.plc.name, config: res.plc.config, systemPasswordSet: res.plc.systemPasswordSet,
        settingsHexLines: res.plc.settingsHexLines ?? 0,
      } : null,
      globalVariableCount: res.globalVariableCount,
      globalVariables: res.globalVariables,
      programs: res.programs.map((prog) => ({
        name: prog.name, fileType: prog.fileType, created: prog.created, modified: prog.modified,
        taskId: prog.taskId, opStart: prog.opStart,
        localVariableCount: prog.localVariableCount, localVariables: prog.localVariables,
        sectionCountDeclared: prog.sectionCountDeclared,
        sections: prog.sections.map((sec) => ({
          name: sec.name, secType: sec.secType, iec1131Type: sec.iec1131Type,
          rungCountDeclared: sec.programData?.rungCountDeclared ?? null,
          rungs: (sec.programData?.rungs ?? []).map((r) => ({
            index: r.index, comment: r.comment, flags: r.flags, fbVersion: r.fbVersion, markers: r.markers,
            attachedComments: r.attachedComments, instructions: r.instructions,
            ...(sec.secType === 2 ? { stCode: r.stCode ?? '' } : {}),
          })),
        })),
      })),
    })),
  }
}

function declaredMismatches(model) {
  const out = []
  for (const res of model.resources) {
    if (res.globalVariableCount !== null && res.globalVariableCount !== res.globalVariables.length) {
      out.push(`全局变量声明 ${res.globalVariableCount}，实读 ${res.globalVariables.length}`)
    }
    for (const prog of res.programs) {
      if (prog.localVariableCount !== null && prog.localVariableCount !== prog.localVariables.length) {
        out.push(`程序「${prog.name}」局部变量声明 ${prog.localVariableCount}，实读 ${prog.localVariables.length}`)
      }
      if (prog.sectionCountDeclared !== null && prog.sectionCountDeclared !== prog.sections.length) {
        out.push(`程序「${prog.name}」段数声明 ${prog.sectionCountDeclared}，实读 ${prog.sections.length}`)
      }
      for (const sec of prog.sections) {
        const rc = sec.programData?.rungCountDeclared
        const n = sec.programData?.rungs.length ?? 0
        if (rc !== null && rc !== undefined && rc !== n) {
          out.push(`程序「${prog.name}」段「${sec.name}」RC 声明 ${rc}，实读 ${n}`)
        }
      }
    }
  }
  return out
}

/** 源工程全局变量表里同一地址出现多条记录的情况（CX-Programmer 原文允许，可能注释不同）。 */
function duplicateAddressNotes(model) {
  const out = []
  for (const res of model.resources) {
    const seen = new Map()
    for (const v of res.globalVariables) {
      if (!v.address) continue
      const key = v.address.toUpperCase()
      let hit = seen.get(key)
      if (!hit) { hit = { address: v.address, rows: 0, comments: [] }; seen.set(key, hit) }
      hit.rows++
      const comment = String(v.comment ?? '').trim()
      if (comment && !hit.comments.includes(comment)) hit.comments.push(comment)
    }
    for (const hit of seen.values()) if (hit.rows > 1) out.push(hit)
  }
  return out
}

function buildDecodeReport(model, meta, stats, refAudit) {
  const L = []
  const h = model.header
  const push = (s = '') => L.push(s)
  push(`# ${meta.fingerprint.file} · 欧姆龙 CX-Programmer 工程解码报告`)
  push('')
  push(`- 源文件: ${meta.fingerprint.file}（${fmtBytes(meta.fingerprint.size)} B；修改时间 ${meta.fingerprint.mtime}）`)
  push(`- 容器: ${meta.kind === 'omron-cxp' ? 'PKWARE DCL 压缩流 → CX-Programmer 文本工程' : 'CX-Programmer 文本工程（未压缩）'}；解出 ${fmtBytes(meta.text.length)} 字符 / ${model.lineCount.toLocaleString('en-US')} 行`)
  push(`- 工程: ${h.Name ?? '（原文未命名）'}｜保存软件 WrittenByCXPVersion ${h.WrittenByCXPVersion ?? '?'}（文本格式 CXProgVer ${h.CXProgVer ?? '?'}）｜FileType ${h.FileType ?? '?'}｜Created ${h.Created ?? '?'}｜Modified ${h.Modified ?? '?'}`)
  push(`- 规模: ${stats.resources} 个资源 / ${stats.programs} 个程序 / ${stats.sections} 个段 / ${stats.rungs} 个梯级（非空 ${stats.nonEmptyRungs}） / ${stats.instructions} 条指令；全局变量 ${stats.globalVariables}、局部变量 ${stats.localVariables}`)
  push('')
  push('## 一、资源与 PLC', '')
  model.resources.forEach((res, ri) => {
    push(`### 资源 ${ri + 1}：${res.name || '（未命名）'}`, '')
    const plc = res.plc
    if (!plc) { push('- 原文没有 PLC 块。', ''); return }
    const c = plc.config || {}
    push(`- PLC 名称: ${plc.name || '（未命名）'}`)
    push(`- 机型: ${c.device || '?'}；CPU: ${c.cpu || '?'}；CLOCK: ${c.clock || '?'}；GATE: ${c.gate || '?'}；REMOTE: ${c.remote || '?'}`)
    push(`- 程序容量(UM): ${c.um || '?'}`)
    push(`- 通信/端口: PORT ${c.port || '?'}；NET ${c.network || '?'}；FRAME ${c.frame || '?'}；TMO ${c.timeout || '?'}`)
    push(`- 系统密码: ${plc.systemPasswordSet ? '已设置（值不输出）' : '未设置'}`)
    push(`- 原始 Config: \`${String(plc.configRaw || '').replace(/`/g, "'")}\``)
    if (plc.settingsHexLines) push(`- PLC.Settings.Data: 原文十六进制设置块 ${plc.settingsHexLines} 行，原样保留在「工程文本.cxt」，未展开`)
    push('')
  })
  push('## 二、程序结构', '')
  push('| 资源 | 程序 | TaskID | OpStart | 段号 | 段名 | 梯级(R) | 非空 | 指令数 |')
  push('|---|---|---|---|---|---|---|---|---|')
  for (const res of model.resources) {
    for (const prog of res.programs) {
      prog.sections.forEach((sec, si) => {
        const rungs = sec.programData?.rungs ?? []
        const nonEmpty = rungs.filter((r) => r.instructions.length > 0).length
        const inst = rungs.reduce((a, r) => a + r.instructions.length, 0)
        push(`| ${mdCell(res.name)} | ${mdCell(prog.name)} | ${prog.taskId ?? ''} | ${prog.opStart ?? ''} | ${si} | ${mdCell(sec.name)} | ${rungs.length} | ${nonEmpty} | ${inst} |`)
      })
    }
  }
  push('')
  push('## 三、变量', '')
  push(`- 全局变量: ${stats.globalVariables} 项（${Object.entries(stats.globalTypes).map(([k, v]) => `${k} ${v}`).join('、') || '无'}）`)
  push(`- 局部变量: ${stats.localVariables} 项（${Object.entries(stats.localTypes).map(([k, v]) => `${k} ${v}`).join('、') || '无'}）`)
  for (const res of model.resources) {
    for (const prog of res.programs) {
      if (prog.localVariables.length) {
        push(`  - 程序「${prog.name}」: ${prog.localVariables.map((v) => `${v.name || v.address}${v.comment ? `（${v.comment}）` : ''}`).join('、')}`)
      }
    }
  }
  const dupAddrs = duplicateAddressNotes(model)
  if (dupAddrs.length) {
    const differing = dupAddrs.filter((d) => d.comments.length > 1).length
    push(`- 源变量表重复地址: ${dupAddrs.length} 个地址出现多条记录${differing ? `（其中 ${differing} 个地址注释不同）` : ''} — ${dupAddrs.map((d) => `${d.address}（${d.comments.join('／') || '无注释'}；${d.rows} 条）`).join('；')}`)
    push('  - 这是源工程自带的多条注释记录；变量表逐行照录，下文的操作数注释按原文顺序全部保留（不同注释用「／」分隔）。')
  }
  push('- 全量变量行（地址、类型、标志、注释）见同目录 `变量表.tsv`；下文的操作数注释即按该表查得。')
  push('')
  push('## 四、程序指令（原文助记符）', '')
  push('> 助记符逐行照录原文的梯级 SL 块；行尾 `;` 后是用变量表查得的操作数注释（查不到则不附），不改写指令本身。微分前缀 `@`＝上升、`%`＝下降，原样保留。', '')
  const index = buildSymbolIndex(model)
  for (const res of model.resources) {
    for (const prog of res.programs) {
      push(`### 程序「${prog.name || '（未命名）'}」（TaskID ${prog.taskId ?? '?'}，OpStart ${prog.opStart ?? '?'}）`, '')
      prog.sections.forEach((sec, si) => {
        const rungs = sec.programData?.rungs ?? []
        const nonEmpty = rungs.filter((r) => r.instructions.length > 0)
        const inst = rungs.reduce((a, r) => a + r.instructions.length, 0)
        push(`#### 段 ${si}「${sec.name}」（${rungs.length} 个梯级：列 ${nonEmpty.length} 个非空，共 ${inst} 条指令）`, '')
        if (sec.secType === 2) push('> SecType=2：结构化文本段，原文如下，未按助记符解析。', '')
        const emptyIdx = rungs.filter((r) => r.instructions.length === 0 && !(sec.secType === 2 && r.stCode)).map((r) => `R${r.index}`)
        if (emptyIdx.length) push(`> 空梯级（SL 无指令，${emptyIdx.length} 个）未列出: ${emptyIdx.join('、')}`, '')
        for (const rung of rungs) {
          if (sec.secType === 2) {
            if (!rung.stCode) continue
            push(`##### R${rung.index}${rung.comment ? ` · ${rung.comment}` : ''}`, '')
            push('```text', rung.stCode, '```', '')
            continue
          }
          if (rung.instructions.length === 0) continue
          push(`##### R${rung.index}${rung.comment ? ` · ${rung.comment}` : ''}`, '')
          push('```text')
          for (const instObj of rung.instructions) {
            const note = annotateInstruction(instObj, index)
            push(note ? `${instObj.raw}  ; ${note}` : instObj.raw)
          }
          push('```', '')
        }
      })
    }
  }
  push('## 五、统计与核对', '')
  push(`- 梯级: 合计 ${stats.rungs}，非空 ${stats.nonEmptyRungs}，空 ${stats.emptyRungs}；指令 ${stats.instructions} 条；不同助记符 ${stats.distinctInstructions} 种`)
  push(`- 微分前缀: @ ${stats.prefix['@']} 条、% ${stats.prefix['%']} 条、无前缀 ${stats.prefix.none} 条`)
  push(`- 带注释梯级: ${stats.rungComments} 个；原文单引号标记行: ${stats.markers} 条（原文内部标记如 '  R0，不属助记符，不计指令）`)
  if (stats.stSections) push(`- ST 段: ${stats.stSections} 个（原文保留，未做助记符解析）`)
  const mism = declaredMismatches(model)
  push(mism.length ? `- 声明核对: 不一致 ${mism.length} 处 — ${mism.join('；')}` : `- 声明核对: 全部一致（全局变量 ${stats.globalVariables}、局部变量 ${stats.localVariables}、段数 ${stats.sections}、各段 RC 与 R 数）`)
  push(`- 闭合核对: 解码报告逐梯级列出的助记符 = 指令表.tsv 数据行 = ${stats.instructions} 条`)
  push(`- 解析告警: ${model.warnings.length} 条${model.warnings.length ? `（${model.warnings.slice(0, 3).map((w) => `第 ${w.line} 行 ${w.message}`).join('；')}）` : ''}`)
  push('')
  push(`- 助记符频次: ${Object.entries(stats.mnemonicHistogram).map(([k, v]) => `${k}×${v}`).join('、')}`)
  push('')
  push('## 六、参考核对（CX-Programmer 自带词表）', '')
  const rmeta = referenceMeta()
  const rs = refAudit.summary
  push(`- 现役助记符词表（${rmeta.modern.source}，${rmeta.modern.slotCount} 个槽 / ${rmeta.modern.uniqueCount} 个不同记号）: 本工程 ${rs.distinct} 种 / ${rs.uses} 条指令，命中 ${rs.modernMatchedDistinct}/${rs.distinct} 种（${rs.modernMatchedUses}/${rs.uses} 条）`)
  if (rs.modernMissing.length) push(`  - 未收录: ${rs.modernMissing.join('、')}（可能是未收录的新写法或解析问题，需回原文复核）`)
  push(`- 旧 SYSWIN 指令表（${rmeta.legacy.source}，${rmeta.legacy.recordCount} 条 / ${rmeta.legacy.uniqueMnemonicCount} 个不同名，旧机型指令集）: 去空格归一后命中 ${rs.legacyMatchedDistinct}/${rs.distinct} 种（${rs.legacyMatchedUses}/${rs.uses} 条），仅作旧表参考`)
  push('- 逐助记符命中情况见 `助记符参考.tsv`。词表只核对助记符是否属于 CX-Programmer 自带词汇，不含数值功能码到助记符的映射，也不替代原文解析。')
  push('')
  return L.join('\n')
}

function buildReferenceTsv(refAudit) {
  const rows = [['助记符', '出现次数', 'CX-P现役词表', '现役词表项数', '旧SYSWIN表', '说明'].join('\t')]
  for (const r of refAudit.rows) {
    const note = r.modern
      ? (r.legacy ? '两表均收录' : '仅现役词表收录')
      : (r.legacy ? '仅旧表收录，现役词表未收录，需复核' : '两表均未收录，需复核')
    rows.push([
      r.mnemonic, String(r.count), r.modern ? '命中' : '未收录', String(r.modernVariants),
      r.legacy ? '命中' : '未收录', note,
    ].map(cell).join('\t'))
  }
  return rows.join('\n') + '\n'
}

// 会改写输出的指令（用于速读的「动作」摘要；只是导航，不是语义推断）
const ACTION_MNEMONICS = new Set([
  'OUT', 'SET', 'RSET', 'TIM', 'TIMX', 'CNT', 'CNTX', 'MOV', 'MOVL', 'MVN', 'MOVD', '++', '++L', '--', '--L',
  '++B', '--B', '+', '+L', '+B', '-', '-L', '-B', '*', '*L', '*B', '/', '/L', '/B', 'SFT', 'NSLL', 'INI', 'PRV',
  'UP', 'DOWN', 'ZCP', 'FAL', 'FALS', 'DIST', 'COLL', 'PUSH', 'PULL', 'ROTB', 'ASR', 'ASL', 'ROL', 'ROR',
])

function rungActions(rung, max = 10) {
  const items = []
  for (const inst of rung.instructions) {
    if (!ACTION_MNEMONICS.has(inst.name)) continue
    if (inst.name === 'OUT' && /^TR\d+$/i.test(inst.operands[0] ?? '')) continue
    items.push(inst.raw)
  }
  if (!items.length) {
    const raws = rung.instructions.map((x) => x.raw)
    return raws.slice(0, 4).join('; ') + (raws.length > 4 ? ` …（共 ${raws.length} 条）` : '')
  }
  return items.slice(0, max).join('; ') + (items.length > max ? ` …（共 ${items.length} 项动作）` : '')
}

function buildSpeedRead(model, meta, stats) {
  const L = []
  const plc = model.resources[0]?.plc
  const c = plc?.config || {}
  L.push(`# ${meta.fingerprint.file} 速读（欧姆龙 CX-Programmer）`, '')
  L.push(`- 规模: ${stats.programs} 个程序 / ${stats.sections} 个段 / ${stats.rungs} 个梯级（非空 ${stats.nonEmptyRungs}）/ ${stats.instructions} 条指令；全局变量 ${stats.globalVariables}、局部变量 ${stats.localVariables}；PLC 机型 ${c.device || '?'}（CPU ${c.cpu || '?'}）`)
  L.push('- 用法: 先按「程序 · 段名 · 梯级」定位；条件、分支与完整原文回 `解码报告.md` 的同名梯级，或按段/地址筛 `指令表.tsv`；变量注释查 `变量表.tsv`。')
  L.push('- 动作列: 该梯级里会改写输出的指令摘录（OUT/SET/RSET/MOV/TIM 等，去前缀照录，跳过 TR 临时位）；只是导航，不表示执行顺序或完整条件。')
  L.push('')
  L.push('| 程序 | 段 | 段名 | 梯级 | 条数 | 注释 | 动作摘录 |')
  L.push('|---|---|---|---|---|---|---|')
  for (const res of model.resources) {
    for (const prog of res.programs) {
      prog.sections.forEach((sec, si) => {
        for (const rung of sec.programData?.rungs ?? []) {
          if (rung.instructions.length === 0) continue
          L.push(`| ${mdCell(prog.name)} | ${si} | ${mdCell(sec.name)} | R${rung.index} | ${rung.instructions.length} | ${mdCell(rung.comment)} | ${mdCell(rungActions(rung))} |`)
        }
      })
    }
  }
  L.push('')
  return L.join('\n')
}

function buildIndex(model, meta, stats, files, refAudit) {
  const plc = model.resources[0]?.plc
  const c = plc?.config || {}
  const L = []
  L.push(`# ${meta.fingerprint.file} · 解码索引（${meta.kind}）`, '')
  L.push(`结论：已解码 —— 欧姆龙 CX-Programmer 工程（PLC ${c.device || '?'}，CPU ${c.cpu || '?'}）；${stats.programs} 个程序 / ${stats.sections} 个段 / ${stats.nonEmptyRungs} 个非空梯级 / ${stats.instructions} 条指令；全局变量 ${stats.globalVariables}、局部变量 ${stats.localVariables}。`, '')
  L.push(`- 源文件: ${meta.fingerprint.file}（${fmtBytes(meta.fingerprint.size)} B；修改时间 ${meta.fingerprint.mtime}；SHA-256 ${meta.fingerprint.sha256}）`)
  L.push(`- 输出目录: ${meta.outDir}`)
  L.push(`- 容器: ${meta.kind === 'omron-cxp' ? 'PKWARE DCL 压缩流，解压后为 CX-Programmer 文本工程' : 'CX-Programmer 文本工程（未压缩）'}；解出 ${fmtBytes(meta.text.length)} 字符 / ${model.lineCount.toLocaleString('en-US')} 行`)
  L.push('')
  L.push('## 文件', '')
  L.push('| 文件 | 大小 | 说明 |')
  L.push('|---|---|---|')
  for (const [name, note] of files) {
    let size = ''
    try { size = `${fmtBytes(statSync(join(meta.outDir, name)).size)} B` } catch { size = '?' }
    L.push(`| ${name} | ${size} | ${note} |`)
  }
  L.push('')
  L.push('## 怎么查', '')
  L.push('- 先读 `速读.md` 定位段与梯级（一行一个非空梯级），再回 `解码报告.md` 搜 `##### R<梯级号>` 读完整助记符。')
  L.push('- 查变量与中文注释 → `变量表.tsv`；查某地址/指令出现在哪些梯级 → `指令表.tsv` 的「操作数」「指令」列。')
  L.push('- 查某个助记符是否属于 CX-Programmer 自带词汇 → `助记符参考.tsv`（现役词表为主；旧 SYSWIN 表仅作兼容参考）。')
  L.push('- 要机读或二次加工 → `记录.json`（程序、梯级、指令、变量、统计、源指纹）。')
  L.push('- 复核解压 → `工程文本.cxt` 是解压后的 CX-Programmer 文本工程（系统密码值已遮蔽）；也可在 CX-Programmer 里打开原件对账。')
  L.push('')
  L.push('## 读法与边界', '')
  L.push('- 程序内容来自解压后的原生文本：逐段、逐梯级照录助记符；`;` 后的注释只是按变量表补的阅读提示，不是原文一部分。')
  L.push('- 本分支只做「解压 + 原生文本解析 + 归档」，不还原梯形图图形/串并联画法，不做指令语义推断，不修改工程原件。')
  L.push('- 助记符参考是 CX-Programmer 自带词表的离线提取，只用于核对词汇归属，不代表数值功能码或操作数语义。')
  L.push('- 报告与 `记录.json` 是本次源文件指纹对应的快照；源文件大小、修改时间或 SHA-256 变了就重新解码。')
  L.push('')
  const mism = declaredMismatches(model)
  L.push(`## 校验结果`, '')
  L.push(`- 声明核对: ${mism.length ? `不一致 ${mism.length} 处（见解码报告）` : '全局/局部变量数、段数、各段 RC 全部与原文声明一致'}`)
  L.push(`- 指令闭合: ${stats.instructions} 条（非空梯级 ${stats.nonEmptyRungs} / 总梯级 ${stats.rungs}）`)
  L.push(`- 解析告警: ${model.warnings.length} 条`)
  const dupAddrs = duplicateAddressNotes(model)
  if (dupAddrs.length) L.push(`- 源变量表: ${dupAddrs.length} 个地址有多条记录（${dupAddrs.filter((d) => d.comments.length > 1).length} 个注释不同）；操作数注释按原文顺序全部保留，详见解码报告第三节`)
  if (refAudit) {
    const rs = refAudit.summary
    L.push(`- 参考核对: 现役助记符词表命中 ${rs.modernMatchedDistinct}/${rs.distinct} 种${rs.modernMissing.length ? `（未收录: ${rs.modernMissing.join('、')}）` : ''}；旧 SYSWIN 表命中 ${rs.legacyMatchedDistinct}/${rs.distinct} 种（仅作旧表参考）`)
  }
  L.push('')
  return L.join('\n')
}

/**
 * 解码一个欧姆龙 CX-Programmer 工程并写出归档产物。
 * @param {string} file - .cxp 或 .cxt 路径。
 * @param {string} outDir - 归档目录（由调用方按统一规则给出）。
 * @returns {object} { kind, outDir, stats, fingerprint, staleWarn, textSha256 }
 */
/** 由已解析的 CX-Programmer 模型派生 语义索引.json：符号（地址/类型/注释）、梯级指令序列与按助记符推断的读写点。 */
function buildSemanticIndex(model, meta, stats) {
  const devRe = /^(?:CIO)?\d+\.\d+$|^(?:D|T|C|W|H|A|AR|TR|DM|EM|E|S)\d+(?:\.\d+)?$/i
  const normDev = (raw, op) => {
    let t = String(raw || '').trim().replace(/^"|"$/g, '')
    if (!t || t.startsWith('#') || t.startsWith('&') || t.startsWith('%')) return null
    if (/^\d+$/.test(t)) {
      if (/^TIM(H|X)?$/i.test(op)) return 'T' + t.padStart(3, '0')
      if (/^CNT(R|X)?$/i.test(op)) return 'C' + t.padStart(3, '0')
      return null
    }
    if (/^P_[A-Za-z0-9_]+$/.test(t)) return t
    if (/^\d+\.\d+$/.test(t)) return t
    if (/^(?:CIO)?\d+\.\d+$/i.test(t)) return t.replace(/^CIO/i, '')
    if (devRe.test(t)) return t.toUpperCase()
    return null
  }
  const READ_ONLY = /^(LD|LDN|LDNOT|LDI|AND|ANDN|ANDNOT|ANDI|OR|ORN|ORNOT|ORI|NOT|UP|DOWN|CMP|CMPL|ZCP|ZCPL|CP1|CP1L|CP1H|IL|ILC|NOP|END|=|<>|<=|>=|<|>)/i
  const WRITE_FIRST = /^(OUT|OUTNOT|SET|RSET|KEEP|DIFU|DIFD|PLS|PLF|TIM|TIMH|TIMX|CNT|CNTR|CNTX)$/i
  const symbols = []
  const byAddr = new Map(); const byName = new Map()
  const addSym = (v, scope) => {
    const addr = String(v.address || '').trim().toUpperCase()
    const nm = String(v.name || '').trim()
    const keyA = addr
    if (addr && byAddr.has(keyA)) return byAddr.get(keyA)
    if (!addr && nm && byName.has(nm.toUpperCase())) return byName.get(nm.toUpperCase())
    const s = {
      name: nm, address: addr, type: String(v.type || ''), scope: scope || String(v.scope || ''),
      flags: String(v.flags || ''), comment: String(v.comment || ''), writes: [], reads: [], declared: true,
    }
    symbols.push(s)
    if (addr) byAddr.set(keyA, s)
    if (nm) byName.set(nm.toUpperCase(), s)
    return s
  }
  const resolveDev = (dev) => {
    const d = String(dev).toUpperCase()
    return byAddr.get(d) || byName.get(d) || null
  }
  const resources = []
  for (const res of model.resources || []) {
    const globals = (res.globalVariables || []).map((v) => addSym(v, 'Global')).map((s) => ({ name: s.name, address: s.address, type: s.type, scope: s.scope, comment: s.comment }))
    const programs = []
    for (const prog of res.programs || []) {
      for (const v of prog.localVariables || []) addSym(v, 'Local:' + prog.name)
      const sections = []
      for (const sec of prog.sections || []) {
        const rungs = []
        for (const rung of sec.programData?.rungs ?? []) {
          const insOut = []
          for (let k = 0; k < (rung.instructions || []).length; k++) {
            const inst = rung.instructions[k]
            const op = String(inst.name || '').trim().toUpperCase()
            const ops = []
            for (const o of inst.operands || []) for (const part of String(o).split(/\s+/)) if (part) ops.push(part)
            const devs = ops.map((x) => normDev(x, op)).filter(Boolean)
            const writes = []; const reads = []
            let assumed = false
            if (READ_ONLY.test(op)) reads.push(...devs)
            else if (WRITE_FIRST.test(op)) { if (devs.length) writes.push(devs[0]); reads.push(...devs.slice(1)) }
            else { assumed = true; if (devs.length) { writes.push(devs[devs.length - 1]); reads.push(...devs.slice(0, -1)) } }
            const loc = { program: prog.name, section: sec.name, rung: rung.index, line: k + 1 }
            for (const w of [...new Set(writes)]) {
              let s = resolveDev(w)
              if (!s) {
                const addr = String(w).toUpperCase()
                s = { name: '', address: addr, type: '', scope: '', flags: '', comment: '', writes: [], reads: [], declared: false }
                symbols.push(s); byAddr.set(addr, s)
              }
              if (!s.writes.some((x) => x.program === loc.program && x.section === loc.section && x.rung === loc.rung && x.line === loc.line)) s.writes.push(loc)
            }
            for (const r of [...new Set(reads)]) {
              let s = resolveDev(r)
              if (!s) {
                const addr = String(r).toUpperCase()
                s = { name: '', address: addr, type: '', scope: '', flags: '', comment: '', writes: [], reads: [], declared: false }
                symbols.push(s); byAddr.set(addr, s)
              }
              if (!s.reads.some((x) => x.program === loc.program && x.section === loc.section && x.rung === loc.rung && x.line === loc.line)) s.reads.push(loc)
            }
            insOut.push({
              line: k + 1, op, raw: String(inst.raw || ''), prefix: String(inst.prefix || ''), code: String(inst.code || ''),
              operands: ops, reads: [...new Set(reads)], writes: [...new Set(writes)], assumed,
            })
          }
          rungs.push({
            index: rung.index, comment: rung.comment || '', flags: rung.flags || '',
            markers: rung.markers ?? null, instructions: insOut,
          })
        }
        sections.push({ name: sec.name, rungCount: rungs.length, rungs })
      }
      programs.push({ name: prog.name, taskId: prog.taskId, localVariables: (prog.localVariables || []).map((v) => ({ name: v.name, address: v.address, type: v.type, comment: v.comment })), sections })
    }
    resources.push({ name: res.name, globalVariables: globals, programs })
  }
  return {
    schema: 1,
    plc: 'omron-cx-programmer',
    project: model.header?.projectName || model.resources?.[0]?.name || '',
    source: '解码模型派生（变量表/指令表同源；助记符级）',
    inference: '读写点按助记符类别与操作数位置推断：LD/AND/OR/比较为读；OUT/SET/RSET/TIM/CNT 等首操作数为写；其余功能取末操作数为写、其余为读（标 assumed=true）。未做指令功能语义、间接寻址与完整梯形图拓扑还原。',
    topology: '梯级为（程序/段/梯级）指令序列，保留 LD/AND/OR/MPS/MRD/MPP/IL/ILC 等助记符、前缀、注释与标记；并联图形结构以解码报告/原工程为准。',
    stats: { programs: stats.programs, sections: stats.sections, rungs: stats.nonEmptyRungs, instructions: stats.instructions, symbols: symbols.length },
    symbols,
    resources,
  }
}

export function decodeOmronProject(file, outDir) {
  if (!outDir) throw new Error('缺少输出目录')
  const st = statSync(file)
  const raw = readFileSync(file)
  const { text, kind, container } = loadOmronSource(file)
  const fingerprint = {
    file: basename(file), size: st.size, mtime: st.mtime.toISOString(), sha256: sha256(raw),
  }
  const textSha256 = sha256(Buffer.from(text, 'utf8'))
  let staleWarn = ''
  try {
    const prev = JSON.parse(readFileSync(join(outDir, '记录.json'), 'utf8'))
    const pf = prev.fingerprint
    if (pf && (pf.size !== fingerprint.size || pf.mtime !== fingerprint.mtime || (pf.sha256 && pf.sha256 !== fingerprint.sha256))) {
      staleWarn = `⚠️ 源文件已变更：旧 ${pf.size} B / ${pf.mtime} → 新 ${fingerprint.size} B / ${fingerprint.mtime}；本目录原报告对应旧版本，已覆盖。`
    }
  } catch { /* 没有旧记录或读不了，不影响本次解码 */ }
  const model = parseCxt(text)
  const stats = summarizeOmron(model)
  const refAudit = auditMnemonicReference(stats.mnemonicHistogram)
  const meta = { kind, container, fingerprint, text, textSha256, outDir }
  mkdirSync(outDir, { recursive: true })
  const record = buildRecord(model, meta, stats, refAudit)
  const varTsv = buildVariableTsv(model)
  const instTsv = buildInstructionTsv(model)
  const refTsv = buildReferenceTsv(refAudit)
  const report = buildDecodeReport(model, meta, stats, refAudit)
  const speed = buildSpeedRead(model, meta, stats)
  writeFileSync(join(outDir, '工程文本.cxt'), maskCxtSecrets(text), 'utf8')
  writeFileSync(join(outDir, '记录.json'), JSON.stringify(record, null, 2), 'utf8')
  writeFileSync(join(outDir, '变量表.tsv'), varTsv, 'utf8')
  writeFileSync(join(outDir, '指令表.tsv'), instTsv, 'utf8')
  writeFileSync(join(outDir, '助记符参考.tsv'), refTsv, 'utf8')
  writeFileSync(join(outDir, '解码报告.md'), report, 'utf8')
  writeFileSync(join(outDir, '速读.md'), speed, 'utf8')
  const semantic = buildSemanticIndex(model, meta, stats)
  writeFileSync(join(outDir, '语义索引.json'), JSON.stringify(semantic, null, 2), 'utf8')
  const index = buildIndex(model, meta, stats, [
    ['速读.md', '导航：每段每个非空梯级一行（条数、注释、动作摘录）'],
    ['解码报告.md', '全量：工程与 PLC 配置、程序结构、逐梯级助记符全文、统计核对'],
    ['指令表.tsv', '每条助记符一行（程序/段/梯级/行/助记符/指令/功能码/操作数/注释）'],
    ['助记符参考.tsv', '参考核对：每个助记符在 CX-P 现役词表与旧 SYSWIN 表的收录情况'],
    ['变量表.tsv', '全局与局部变量（范围/名称/地址/类型/标志/注释）'],
    ['语义索引.json', '机读语义底座：符号（地址/类型/注释/声明范围）、读写点（按助记符推断）、梯级指令序列与读写标注'],
    ['记录.json', '机读全量解析结果 + 源文件指纹 + 统计 + 告警'],
    ['工程文本.cxt', '从 .cxp 解压出的 CX-Programmer 文本工程（系统密码值已遮蔽）'],
  ], refAudit)
  writeFileSync(join(outDir, '00-索引.md'), index, 'utf8')
  return { kind, outDir, stats, fingerprint, staleWarn, model, textSha256, reference: refAudit.summary }
}
