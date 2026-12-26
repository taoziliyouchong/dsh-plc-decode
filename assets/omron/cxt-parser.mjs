/**
 * 欧姆龙 CX-Programmer 原生文本工程（.cxt，或 .cxp 解压后的文本）解析。
 *
 * 原生文本的几种写法：
 *   KEY:="字符串";                       普通键值
 *   KEY:=BEGIN ... END;                  块（Resource[0]、PLC、Program[0]、Sections、Sec[i]、ProgramData、R[i]、AtchCmts …）
 *   BEGIN_LIST_$#[id] ... END_LIST_$#[id];  列表（VariableList 等；变量一项一行）
 *   $?St$Bk?_#[id] ... $?St$Bk?_#[id]    哨兵块（梯级的 SL 助记符、PLC.Settings.Data 十六进制块）
 *
 * 只读解析文本本身，不执行工程内容、不写回。遇到不认识的写法记 warnings，不中断。
 */

export class CxtParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CxtParseError'
  }
}

/** 判断是否 CX-Programmer 原生文本工程（.cxt 原文或 .cxp 解压结果）。 */
export function isNativeCxtText(text) {
  const head = String(text ?? '').slice(0, 1024)
  return /CXProgVer\s*:?=\s*"/.test(head) && /ResourceCount\s*:=\s*\d+/.test(String(text ?? '').slice(0, 4096))
}

/** 拆变量表的一行（CSV，逗号分隔，双引号包裹可含逗号；行尾分号去掉）。 */
export function splitOmronFields(line) {
  let s = String(line ?? '').trim()
  if (s.endsWith(';')) s = s.slice(0, -1)
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++ } else quoted = false
      } else cur += c
    } else if (c === '"') {
      quoted = true
    } else if (c === ',') {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

/**
 * 变量表一项：Name,Address,DataType,Flags,Comment;
 * .cxt 1.5 的全局表用地址定位（Name 为空），局部表用符号名定位（Address 可空）。
 */
export function parseVariableLine(line, scope) {
  const f = splitOmronFields(line)
  if (f.length < 3) return null
  const name = (f[0] ?? '').trim()
  const address = (f[1] ?? '').trim()
  const type = ((f[2] ?? '').trim() || 'BOOL').toUpperCase()
  const flags = (f[3] ?? '').trim()
  const comment = f.slice(4).join(',').trim()
  if (!name && !address) return null
  return { name, address, type, flags, comment, scope, isAddressComment: !name && !!address }
}

/**
 * 单条助记符：可选微分前缀 @（上升）/ %（下降）+ 指令名[+(功能码)] + 空格分隔的操作数。
 * 比较类指令名本身含符号，如 AND>(320)、LD=(300)、AND<=(315)；无操作数的指令如 END(001)、ANDLD。
 */
export function parseMnemonicLine(rawLine) {
  const raw = String(rawLine ?? '').trim()
  if (!raw) return null
  const m = /^([@%]?)(\S+)(?:\s+(.*))?$/.exec(raw)
  if (!m) return null
  const prefix = m[1] || ''
  let name = m[2]
  let code = ''
  const cm = /^(.*?)\((\d+)\)$/.exec(name)
  if (cm) { name = cm[1]; code = cm[2] }
  const operands = m[3] ? m[3].trim().split(/\s+/) : []
  return { prefix, name, code, operands, raw }
}

/** 解析 PLC.Config 串：[段]KEY:VALUE;… → 字段与原始串。 */
export function parsePlcConfig(configRaw) {
  const raw = String(configRaw ?? '')
  const pairs = {}
  const sections = {}
  const re = /\[([A-Za-z0-9_]+)\]([^\[]*)/g
  let m
  while ((m = re.exec(raw)) !== null) {
    const sec = m[1].toUpperCase()
    sections[sec] = {}
    for (const part of m[2].split(';')) {
      const p = part.trim()
      if (!p || !p.includes(':')) continue
      const k = p.slice(0, p.indexOf(':')).trim().toUpperCase()
      const v = p.slice(p.indexOf(':') + 1).trim()
      if (!(k in sections[sec])) sections[sec][k] = v
      if (!(k in pairs)) pairs[k] = v
    }
  }
  return {
    raw,
    sections,
    device: pairs.DEV ?? '',
    cpu: pairs.CPU ?? '',
    clock: pairs.CLOCK ?? '',
    gate: pairs.GATE ?? '',
    remote: pairs.REMOTE ?? '',
    um: pairs.UM ?? '',
    port: pairs.PORT ?? '',
    network: pairs.NET ?? '',
    frame: pairs.FRAME ?? '',
    timeout: pairs.TMO ?? '',
  }
}

function newBlockFrame(key, ref) {
  const name = key.replace(/\[\d+\]$/, '')
  return { key, name, ref }
}

/**
 * 解析原生 .cxt 文本为结构化对象。
 * @param {string} text - CX-Programmer 文本工程全文。
 * @returns {object} 工程模型（header/resources/programs/globalVariables/warnings…）。
 */
export function parseCxt(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  if (!source.trim()) throw new CxtParseError('空的 CX-Programmer 文本')
  if (!/CXProgVer\s*:?=\s*"/.test(source.slice(0, 1024))) {
    throw new CxtParseError('不是 CX-Programmer 原生文本（开头没有 CXProgVer:="…"）')
  }
  const lines = source.split(/\r?\n/)
  const lineCount = source.endsWith('\n') ? lines.length - 1 : lines.length
  const model = { format: 'omron-cxt', header: {}, resources: [], warnings: [], lineCount }
  const stack = []
  let pendingBlock = null
  let res = null
  let plc = null
  let prog = null
  let sec = null
  let rung = null

  const ctx = (name) => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].name === name) return stack[i]
    return null
  }
  const inList = (listName) => stack.some((f) => f.name === listName)
  const warn = (lineNo, message) => { model.warnings.push({ line: lineNo, message }) }
  const putGeneric = (key, value) => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const ref = stack[i].ref
      if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
        ref.props = ref.props ?? {}
        ref.props[key] = value
        return
      }
    }
  }

  let i = 0
  while (i < lines.length) {
    const rawLine = lines[i]
    const line = rawLine.trim()
    const lineNo = i + 1
    i++
    if (!line) continue

    // 哨兵块：KEY:= 后紧跟 $?St$Bk?_#[id]，以同一行结束
    const marker = /^\$\?St\$Bk\?_#\[(\d+)\]$/.exec(line)
    if (marker) {
      const sentinel = line
      const buf = []
      let closed = false
      while (i < lines.length) {
        const cand = lines[i]
        if (cand.trim() === sentinel) { i++; closed = true; break }
        const at = cand.indexOf(sentinel)
        if (at >= 0) {
          const before = cand.slice(0, at).replace(/\r$/, '')
          if (before.trim()) buf.push(before)
          i++
          closed = true
          break
        }
        buf.push(cand.replace(/\r$/, ''))
        i++
      }
      if (!closed) warn(lineNo, `哨兵块 ${sentinel} 没有结束标记`)
      const key = pendingBlock || ''
      pendingBlock = null
      const blockText = buf.join('\n')
      if (key === 'SL' && rung) rung.slRaw = blockText
      else if (key === 'Data' && plc) plc.settingsHexLines = buf.length
      else if (!stack.length && key) model.header[key] = blockText
      else putGeneric(key || 'block', blockText)
      continue
    }

    // 列表块：BEGIN_LIST_$#[id] … END_LIST_$#[id];
    const listStart = /^BEGIN_LIST_\$#\[(\d+)\]$/.exec(line)
    if (listStart) {
      const id = listStart[1]
      const key = pendingBlock || ''
      pendingBlock = null
      const isVarList = key === 'VariableList'
      const isGlobal = inList('GlobalVariables')
      const isLocal = inList('LocalVariables')
      let count = 0
      while (i < lines.length) {
        const ln = lines[i].trim()
        i++
        if (ln.startsWith(`END_LIST_$#[${id}]`)) break
        if (!ln) continue
        count++
        if (isVarList && (isGlobal || isLocal)) {
          const scope = isLocal ? 'Local' : 'Global'
          const v = parseVariableLine(ln, scope)
          if (!v) { warn(i, `变量行读不懂: ${ln.slice(0, 80)}`); continue }
          if (isLocal && prog) prog.localVariables.push(v)
          else if (isGlobal && res) res.globalVariables.push(v)
          else warn(i, `变量不在可识别的范围内: ${ln.slice(0, 80)}`)
        }
      }
      if (!isVarList) putGeneric(`${key || 'list'}[${id}].count`, count)
      continue
    }

    // 块打开：KEY:= 后跟 BEGIN（列表、哨兵已在上面分流）
    if (line.endsWith(':=') && !line.includes(':="')) {
      pendingBlock = line.slice(0, -2).trim()
      continue
    }
    if (line === 'BEGIN') {
      const key = pendingBlock || ''
      pendingBlock = null
      const base = key.replace(/\[\d+\]$/, '')
      const frame = newBlockFrame(key, null)
      if (base === 'Resource') {
        res = {
          key, name: '', props: {}, globalVariables: [], globalVariableCount: null,
          plc: null, programs: [], functionBlocksEmpty: true,
        }
        model.resources.push(res)
        frame.ref = res
      } else if (base === 'PLC') {
        plc = { name: '', configRaw: '', config: null, props: {}, systemPasswordSet: false }
        if (res) res.plc = plc
        frame.ref = plc
      } else if (base === 'GlobalVariables' || base === 'LocalVariables') {
        frame.ref = { props: {} }
      } else if (base === 'Programs' || base === 'Sections') {
        frame.ref = null
      } else if (base === 'Program') {
        prog = {
          key, name: '', fileType: null, created: '', modified: '', taskId: null, opStart: null,
          props: {}, localVariables: [], localVariableCount: null, sections: [], sectionCountDeclared: null,
        }
        if (res) res.programs.push(prog)
        frame.ref = prog
      } else if (base === 'Sec') {
        sec = {
          key, name: '', secType: 0, iec1131Type: null, props: {}, programData: null,
        }
        if (prog) prog.sections.push(sec)
        frame.ref = sec
      } else if (base === 'ProgramData') {
        if (sec) sec.programData = { rungCountDeclared: null, rungs: [], props: {} }
        frame.ref = sec?.programData ?? null
      } else if (base === 'R') {
        rung = {
          index: Number((/\[(\d+)\]$/.exec(key) || [])[1] ?? NaN), comment: '', flags: '', fbVersion: '',
          slRaw: '', instructions: [], markers: [], attachedComments: {}, props: {},
        }
        if (sec) {
          if (!sec.programData) sec.programData = { rungCountDeclared: null, rungs: [], props: {} }
          sec.programData.rungs.push(rung)
        }
        frame.ref = rung
      } else if (base === 'AtchCmts') {
        frame.ref = rung ? rung.attachedComments : {}
      } else {
        frame.ref = { props: {} }
      }
      stack.push(frame)
      continue
    }

    if (line === 'END;' || line === 'END') {
      pendingBlock = null
      const closed = stack.pop()
      if (!closed) { warn(lineNo, '多余的 END;'); continue }
      if (closed.name === 'R' && rung) {
        if (sec && sec.secType === 2) {
          rung.stCode = rung.slRaw
        } else {
          for (const raw of rung.slRaw.split(/\r?\n/)) {
            if (!raw.trim()) continue
            // 原文夹带的单引号标记行（如 '  R0）：不是助记符，单独留档、不计入指令
            if (raw.trim().startsWith("'")) { rung.markers.push(raw.trim()); continue }
            const inst = parseMnemonicLine(raw)
            if (inst) rung.instructions.push(inst)
            else warn(lineNo, `助记符行读不懂: ${raw.trim().slice(0, 80)}`)
          }
        }
        rung = null
      } else if (closed.name === 'Sec') {
        sec = null
      } else if (closed.name === 'Program') {
        prog = null
      } else if (closed.name === 'PLC') {
        plc = null
      } else if (closed.name === 'Resource') {
        res = null
      }
      continue
    }

    // 带引号赋值 KEY:="…";
    const q = /^([A-Za-z0-9_\[\]]+):="(.*)";\s*$/.exec(line)
    if (q) {
      pendingBlock = null
      const key = q[1]
      const val = q[2].replace(/""/g, '"')
      if (ctx('R') && rung) {
        if (key === 'Com') rung.comment = val
        else if (key === 'Flags') rung.flags = val
        else if (key === 'FBversion') rung.fbVersion = val
        else if (key === 'SL') rung.slRaw = val
        else rung.props[key] = val
      } else if (ctx('AtchCmts')) {
        putGeneric(key, val)
      } else if (ctx('Sec') && sec) {
        if (key === 'SecName') sec.name = val
        else sec.props[key] = val
      } else if (ctx('Programs') && prog) {
        if (key === 'Name') prog.name = val
        else if (key === 'Created') prog.created = val
        else if (key === 'Modified') prog.modified = val
        else prog.props[key] = val
      } else if (ctx('SystemPassword')) {
        // 系统密码值不落任何产物，只记「已设置」
        if (key === 'Value' && plc) plc.systemPasswordSet = val.length > 0
      } else if (ctx('PLC') && plc) {
        if (key === 'Name') plc.name = val
        else if (key === 'Config') { plc.configRaw = val; plc.config = parsePlcConfig(val) }
        else plc.props[key] = val
      } else if (ctx('Resource') && res) {
        if (key === 'Name') res.name = val
        else res.props[key] = val
      } else if (!stack.length) {
        if (key === 'Comment') model.header.comment = val
        model.header[key] = val
      } else putGeneric(key, val)
      continue
    }

    // 不带引号的赋值 KEY:=值;
    const u = /^([A-Za-z0-9_\[\]]+):=(.*);\s*$/.exec(line)
    if (u) {
      pendingBlock = null
      const key = u[1]
      const rawVal = u[2].trim()
      const num = /^-?\d+$/.test(rawVal) ? Number(rawVal) : null
      if (ctx('R') && rung) {
        rung.props[key] = num ?? rawVal
      } else if (ctx('AtchCmts')) {
        putGeneric(key, rawVal)
      } else if (ctx('ProgramData') && sec?.programData) {
        if (key === 'RC') sec.programData.rungCountDeclared = num ?? rawVal
        else sec.programData.props[key] = rawVal
      } else if (ctx('Sec') && sec) {
        if (key === 'SecType') sec.secType = num ?? 0
        else if (key === 'IEC1131Type') sec.iec1131Type = num ?? rawVal
        else sec.props[key] = rawVal
      } else if (ctx('Sections') && prog) {
        if (key === 'SC') prog.sectionCountDeclared = num ?? rawVal
        else putGeneric(key, rawVal)
      } else if (ctx('Program') && prog) {
        if (key === 'FileType') prog.fileType = num ?? rawVal
        else if (key === 'TaskID') prog.taskId = num ?? rawVal
        else if (key === 'OpStart') prog.opStart = num ?? rawVal
        else if (key === 'VariableCount') prog.localVariableCount = num ?? rawVal
        else prog.props[key] = rawVal
      } else if (ctx('SystemPassword')) {
        if (key === 'Value' && plc) plc.systemPasswordSet = rawVal.length > 0
      } else if (ctx('PLC') && plc) {
        plc.props[key] = rawVal
      } else if (ctx('GlobalVariables') && res) {
        if (key === 'VariableCount') res.globalVariableCount = num ?? rawVal
        else putGeneric(key, rawVal)
      } else if (!stack.length) {
        model.header[key] = num ?? rawVal
      } else putGeneric(key, rawVal)
      continue
    }

    warn(lineNo, `未识别的行: ${line.slice(0, 100)}`)
  }
  if (stack.length) warn(lines.length, `文件结束时还有 ${stack.length} 个块未关闭: ${stack.map((f) => f.name).join(' > ')}`)
  return model
}
