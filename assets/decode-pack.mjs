// decode-pack.mjs —— 解码产物落盘形态（合并版）
//
// 一份数据一处落，按读者分三路：
//   · 目录件：00-目录.md（块表＋怎么查＋文件清单）——AI 只先读这一份
//   · AI 件：程序.lad（原生 LAD 文字梯形图）、元素记录.tsv（原生单元派生的索引流）、
//            符号地址.tsv（用户变量/系统符号/子程序参数合并一张表）、分析.md（算出来的部分）
//   · 文字梯形图：程序.lad 直接落盘原生 LAD 文字图，也可按块／网络现出
//   · 机器件：记录.json、字符串全录.txt（兄弟工具按这两个名字认已解码目录）
//
// 合并：块级操作数流.tsv 与元素记录.tsv 信息重叠（后者有序号即可）；
// 符号.tsv 与子程序接口.tsv 都是「名字↔地址」，并成 符号地址.tsv；解码报告.md 降为指路页。
import fs from 'node:fs'
import path from 'node:path'
import { buildSmartNativeArtifacts, collectSmartCallArgs } from './smart-native-lad.mjs'
const B = (s) => Buffer.byteLength(s, 'utf8')
const off4 = (o) => String(o || '').replace(/^0x/, '').toUpperCase()
const num = (n) => Number(n || 0).toLocaleString('en-US')

/** 从原报告里切出「算出来的」分析节（记录类的 2 与 2.5 不要——那是记录的第二遍） */
export function sliceAnalysis(reportText) {
  const secs = {}
  let cur = '', buf = []
  for (const ln of reportText.split('\n')) {
    const m = /^## (\S.*)$/.exec(ln)
    if (m) { if (cur) secs[cur] = buf.join('\n'); cur = m[1]; buf = [] } else buf.push(ln)
  }
  if (cur) secs[cur] = buf.join('\n')
  let out = ''
  for (const [k, v] of Object.entries(secs)) {
    if (/^(2\.[6-9]|2\.7b|3\.5|3\.6|3\.7|5\.)/.test(k)) out += `## ${k}\n${v}\n`
  }
  return out
}

/** CoDeSys/DVP 侧的导航件：人看 ST 源码（pous/）或指令表报告，AI 先读本页与源码 */
export function writeSourcePack({ outd, kind, projName, projFile }) {
  const list = []
  const pousDir = path.join(outd, 'pous')
  if (fs.existsSync(pousDir)) {
    for (const f of fs.readdirSync(pousDir)) {
      const p = path.join(pousDir, f)
      if (!fs.statSync(p).isFile()) continue
      const t = fs.readFileSync(p, 'utf8')
      list.push({ name: f.replace(/\.txt$/, ''), file: `pous/${f}`, bytes: B(t), lines: t.split('\n').length })
    }
    list.sort((a, b) => b.bytes - a.bytes)
  }
  const sizeOf = (p) => { try { return B(fs.readFileSync(path.join(outd, p), 'utf8')) } catch { return 0 } }
  const has = (p) => fs.existsSync(path.join(outd, p))
  let nav = `# ${projName || path.basename(projFile || outd)} · 解码索引（${kind}）\n\n`
  nav += `- 源文件: ${path.basename(projFile || '')}\n- 输出目录: ${outd}\n`
  nav += `- 规模: ${list.length ? `POU/对象 ${list.length} 个` : '（见下方文件清单）'}\n\n## 文件\n\n| 文件 | 大小 | 读者 | 说明 |\n|---|---|---|---|\n`
  if (list.length) nav += `| pous/ | ${num(list.reduce((n, x) => n + x.bytes, 0))} B（${list.length} 个） | 人＋AI | **看程序用这个**：每个 POU 一份 ST 源码（含注释与变量声明），按需要的那份读 |\n`
  if (has('工程内容报告.md')) nav += `| 工程内容报告.md | ${num(sizeOf('工程内容报告.md'))} B | 证据 | 对象树逐对象的原始串（含 GUID/属性），人不必通读 |\n`
  if (has('解码报告.md')) nav += `| 解码报告.md | ${num(sizeOf('解码报告.md'))} B | AI | 结构/段落注释/设备注释/指令表反汇编 |\n`
  if (has('程序解读.md')) nav += `| 程序解读.md | ${num(sizeOf('程序解读.md'))} B | 人 | 网络级功能地图＋I/O 表＋机制链＋未确证清单（人工解读，重解码不覆盖） |\n`
  if (has('全部字符串.txt')) nav += `| 全部字符串.txt | ${num(sizeOf('全部字符串.txt'))} B | 检索 | 全工程可读串（按出现顺序编号），查关键词用 |\n`
  if (has('对象表.md')) nav += `| 对象表.md | ${num(sizeOf('对象表.md'))} B | AI | 对象清单 |\n`
  if (has('项目树.md')) nav += `| 项目树.md | ${num(sizeOf('项目树.md'))} B | AI | 项目树 |\n`
  if (kind === 'dvp') {
    nav += `\n## 怎么查（按问题挑一条，别整份读）\n\n`
    nav += `- 某段梯形图 → \`ladder-dvp\` from=<段号> to=<段号>（段号＝网络号，从 1 起；不是报告行号）\n`
    nav += `- 某地址在哪些网络出现 → grep 地址（如 \`grep -n "D2340" 解码报告.md\`），只读命中的那几行\n`
    nav += `- 找中文注释/设备名 → grep 解码报告.md（dvp 只出这一份文本，不生成 全部字符串.txt）\n\n`
    nav += `## 读法\n\n- **看程序**：台达 DVP 没有 pous/ST，程序就是 \`解码报告.md\` 的指令表（按 \`LD M1000\` 分网络，末尾 END）。\n- **AI**：目录里有 \`程序解读.md\` 就先读它（网络级功能地图＋I/O 表＋机制链＋未确证清单），再回指令表逐段核对。报告里 \`?名\`（如 \`?DRVI\`）与 \`?CMP(关系)\` 是**推断**指令名——报告末尾有「推断对照表」（码／推测名／依据／把握），拿它下结论前先核台达指令表；\`??xx\` 与 \`?CMP[六位]\` 是推断不出、保持未定的。\n- 读之前核对源工程文件修改时间是否与本次解码一致（工程一改，导出即过期）。\n`

    // 网络行号表：让 AI 能按行号取一段，而不是整份读报告
    const rep = path.join(outd, '解码报告.md')
    if (fs.existsSync(rep)) {
      const lines = fs.readFileSync(rep, 'utf8').split('\n')
      const starts = []
      for (let i = 0; i < lines.length; i++) {
        if (/\bLD\s+M1000\b/.test(lines[i]) && /^\s*(行\s*\d+\s*[:：])?\s*LD\s+M1000\b/.test(lines[i])) starts.push(i + 1)
      }
      if (starts.length) {
        const CAP = 50
        nav += `\n## 网络定位（共 ${starts.length} 个网络；要哪段用 ladder-dvp 按段号取（＝上表 #），别整份读）\n\n| # | 报告行 | 首条 |\n|---|---|---|\n`
        for (let k = 0; k < Math.min(starts.length, CAP); k++) {
          const from = starts[k]
          const head = (lines[from - 1] || '').trim().replace(/^行\s*\d+\s*[:：]\s*/, '').slice(0, 46).replace(/\|/g, '\\|')
          nav += `| ${k + 1} | ${from} | ${head} |\n`
        }
        if (starts.length > CAP) nav += `\n（其余 ${starts.length - CAP} 个网络按行号顺延，或直接 grep 地址定位）\n`
      }
    }
  } else {
    nav += `\n## 读法\n\n- **看程序**：读 pous/<名字>.txt（ST 本体，结构化、最小）。\n- **AI**：先读本页 → 按 POU 读源码（grep 变量名/地址即可跨 POU 定位）；要全量检索用 全部字符串.txt。\n- 读源码前先核对源工程文件的修改时间是否与本次解码一致（工程一改，导出即过期）。\n`
  }
  if (list.length) {
    nav += `\n## POU/对象清单\n\n| # | 名称 | 大小 | 行 | 文件 |\n|---|---|---|---|---|\n`
    list.forEach((x, i) => { nav += `| ${i + 1} | ${x.name} | ${num(x.bytes)} | ${x.lines} | ${x.file} |\n` })
  }
  fs.writeFileSync(path.join(outd, '00-索引.md'), nav, 'utf8')
  return { nav: B(nav), pous: list.length }
}

export function writeSmartPack({ out, projName, fingerprint, container, version, records, userSyms, sysSyms, blockStreams, blockIfaces, blockStats, reportText, smartPath }) {
  const blocks = []
  const byBlock = new Map()
  for (const r of records) { if (!byBlock.has(r.pou)) { byBlock.set(r.pou, []); blocks.push(r.pou) } byBlock.get(r.pou).push(r) }

  // ── AI 件：元素记录（块内序号；偏移不再进表——AI 按块+序号就能定位，偏移留给 记录.json）──
  const recLines = ['块\t序号\t指令\t操作数']
  const ranges = []
  let ln = 1
  for (const b of blocks) {
    const st = ln + 1
    let k = 0
    for (const r of byBlock.get(b)) { recLines.push(`${b}\t${++k}\t${r.instr}\t${(r.operands || []).join(';')}`); ln++ }
    ranges.push({ block: b, from: st, to: ln, n: byBlock.get(b).length })
  }
  let recTxt = recLines.join('\n') + '\n'
  fs.writeFileSync(path.join(out, '元素记录.tsv'), recTxt, 'utf8')

  // ── AI 件：地址出现（编译侧全量记录归并：地址｜块｜条数｜记录名）──
  // 只回答「这个地址在哪些块的操作数里出现过」，含原生 LAD 未校验的库块内部记录；
  // 不判读写、不表达拓扑。用于核对「某地址是否只出现在一个块里」这类覆盖性问题。
  const appear = new Map()
  const plainAddr = /^(SM|[IQMVTSC])([XBWDL])?\d+(?:\.\d+)?$/i
  for (const r of records) {
    const seen = new Set()
    for (const o of (r.operands || [])) {
      const a = String(o || '').trim().toUpperCase()
      if (!plainAddr.test(a) || seen.has(a)) continue
      seen.add(a)
      if (!appear.has(a)) appear.set(a, new Map())
      const byBlock = appear.get(a)
      if (!byBlock.has(r.pou)) byBlock.set(r.pou, new Map())
      const byInstr = byBlock.get(r.pou)
      const instr = String(r.instr || '?')
      byInstr.set(instr, (byInstr.get(instr) || 0) + 1)
    }
  }
  const areaRank = { I: 0, Q: 1, M: 2, V: 3, S: 4, T: 5, C: 6, SM: 7 }
  const addrKey = (a) => { const m = /^(SM|[IQMVTSC])(?:[XBWDL])?(\d+)/.exec(a); return m ? [areaRank[m[1]], Number(m[2]), a] : [99, 0, a] }
  const appearLines = ['地址\t块\t条数\t记录名']
  for (const a of [...appear.keys()].sort((x, y) => { const kx = addrKey(x), ky = addrKey(y); return kx[0] - ky[0] || kx[1] - ky[1] || kx[2].localeCompare(ky[2]) })) {
    for (const [b, byInstr] of appear.get(a)) {
      const n = [...byInstr.values()].reduce((s, v) => s + v, 0)
      const names = [...byInstr.entries()].map(([k, v]) => v > 1 ? `${k}×${v}` : k).join(' ')
      appearLines.push(`${a}\t${b}\t${n}\t${names}`)
    }
  }
  const appearTxt = appearLines.join('\n') + '\n'
  fs.writeFileSync(path.join(out, '地址出现.tsv'), appearTxt, 'utf8')

  // ── AI 件：符号地址（用户变量＋系统符号＋子程序参数，合并一张表）──
  const symLines = ['种类\t名字\t地址\t类型']
  for (const s of (userSyms || [])) symLines.push(`用户变量\t${s.name}\t${s.addr}\t`)
  for (const s of (sysSyms || [])) symLines.push(`系统符号\t${s.name}\t${s.addr}\t`)
  let ifaceCount = 0
  for (const b of (blockIfaces || [])) {
    for (const i of (b.ifs || [])) { symLines.push(`子程序参数\t${b.name}.${i.name}\t${i.addr || ''}\t${i.type || ''}`); ifaceCount++ }
  }
  const symTxt = symLines.join('\n') + '\n'
  fs.writeFileSync(path.join(out, '符号地址.tsv'), symTxt, 'utf8')

  // ── AI 件：分析（算出来的部分）──
  const anaTxt = sliceAnalysis(reportText)
  fs.writeFileSync(path.join(out, '分析.md'), anaTxt, 'utf8')

  // ── AI 件：程序.lad（拓扑保真）＋ 元素记录.tsv（地址索引用）──
  // 2026-12-24：程序.lad 只收原生 LAD 单元还原的文字梯形图（行列/类型/竖线/实参），不再用编译侧平铺指令折图。
  // 元素记录改为原生单元派生的「块 网络 指令 操作数」索引流：只供速读/地址索引统计读写角色，不表达并联拓扑。
  // 记录.json 仍是旧版原始索引（兄弟工具按字段用），与程序.lad、元素记录分开标明，互不冒充。
  let native = null
  try { native = buildSmartNativeArtifacts(smartPath) } catch (e) { native = { ok: false, reason: String(e?.message || e), ladText: '', indexRows: [], verified: [], issues: [] } }
  let ladTxt = ''
  let nativeNote = ''
  if (native.ok) {
    ladTxt = native.ladText
    fs.writeFileSync(path.join(out, '程序.lad'), ladTxt, 'utf8')
    const cleanRows = ['块\t网络\t指令\t操作数']
    for (const r of native.indexRows) cleanRows.push(`${r.block}\t${r.net}\t${r.op}\t${r.rest || ''}`)
    recTxt = cleanRows.join('\n') + '\n'
    fs.writeFileSync(path.join(out, '元素记录.tsv'), recTxt, 'utf8')
  } else {
    nativeNote = `原生 LAD 文字图未生成（${native.reason}），程序.lad 仅留未校验说明`
    fs.writeFileSync(path.join(out, '程序.lad'), `# ${nativeNote}\n`, 'utf8')
  }
  // ── AI 件：多行库调用盒的连接实参（含由引脚触点驱动的 BOOL 输入、输出引脚）──
  // 引脚名与方向取自原生引脚单元（左列标签=输入、右列标签=输出、引脚行左侧触点=引脚触点）；
  // 工程自带库块的接口表只补类型，缺失时类型留空；引脚与实参数目对不上时才按原顺序列并标未校验。
  let callTxt = '块\t网络\t调用\t引脚\t方向\t类型\t实参\t来源\n'
  try {
    const callInfo = collectSmartCallArgs(smartPath, { interfaces: blockIfaces || [] })
    if (callInfo.ok) {
      const lines = ['块\t网络\t调用\t引脚\t方向\t类型\t实参\t来源']
      for (const c of callInfo.calls) for (const row of c.rows) lines.push([c.block, c.net, c.name, row.pin, row.dir, row.type || '', row.value, row.source].join('\t'))
      callTxt = lines.join('\n') + '\n'
    }
  } catch { /* 失败留表头，不影响其它产物 */ }
  fs.writeFileSync(path.join(out, '库调用实参.tsv'), callTxt, 'utf8')
  const callCount = Math.max(0, callTxt.split('\n').filter(Boolean).length - 1)

  // ── 网络数：原生可读块用工程原生网络总数（含空网络编号）；未校验块不给数 ──
  const netOf = {}
  if (native.ok) for (const v of native.verified) netOf[v.name] = v.networks
  const statOf = new Map((blockStats || []).map((s) => [s.name, s]))
  const sizeOf = (p) => { try { return B(fs.readFileSync(path.join(out, p), 'utf8')) } catch { return 0 } }

  // ── 目录件（AI 先读这一份；目标 2K 以内）──
  let dir = `# ${projName || '(未命名)'} · 目录\n\n`
  dir += `- 源文件: ${fingerprint.file} ${num(fingerprint.size)} B ${fingerprint.mtime}（用前核指纹，不一致＝已过期）\n`
  dir += `- 规模: 块 ${blocks.length} / 元素 ${records.length} / 用户变量 ${(userSyms || []).length} / 系统符号 ${(sysSyms || []).length} / 子程序参数 ${ifaceCount}\n`
  if (version) dir += `- 文档版本: ${version}${container ? `；容器: ${container}` : ''}\n`
  const unverifiedBlocks = blocks.filter(b => netOf[b] === undefined)
  if (native.ok) {
    dir += `- 原生 LAD 文字图：已从原生单元还原 ${native.verified.length} 块；网络号＝工程编号（从 1 起，空网络保留编号、整块出图时省略空网络）\n`
    if (unverifiedBlocks.length) dir += `- 原生 LAD 未校验块：${unverifiedBlocks.join('、')}（库块或版本不支持；程序.lad 与元素记录不含这些块，只能查 地址出现.tsv）\n`
    if (native.issues?.length) dir += `- 原生 LAD 未出图网络（多行库调用盒，拓扑未校验，不出文字图；连接实参见 库调用实参.tsv，元素记录只收其中已识别的触点/线圈/其他单元）：${native.issues.map(x => String(x).replace(/:.*$/, '')).join('、')}\n`
  } else {
    dir += `- 原生 LAD 未校验：${native.reason}；程序.lad 只有未校验说明，不拿旧平铺序列画图\n`
  }
  dir += `\n## 块\n\n| 块 | 原生网络数 | 元素 | 子程序参数 | 被调用 |\n|---|---|---|---|---|\n`
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const st = statOf.get(b) || {}
    const ifs = ((blockIfaces || []).find((x) => x.name === b)?.ifs || []).length
    const nets = netOf[b] ?? '—'
    dir += `| ${b} | ${nets} | ${ranges[i].n} | ${ifs} | ${st.calls ?? '—'} |\n`
  }
  dir += `\n## 怎么查（按问题挑一条，别整份读文件）\n\n`
  dir += `- **AI 先读 速读.md**：地址读写定位导航（由 语义索引.json 派生）；只回答谁写谁读、在哪个网络，拓扑与触点极性以程序.lad为准\n`
  dir += `- 某地址谁写谁读 → \`smart-ladder-elements\` addr=VD20（一批用逗号）；按原生已校验块判定，未校验块不在判定范围\n`
  dir += `- 判某地址是否只在某个块出现、有没有被别的块碰过 → 查 地址出现.tsv（全块出现索引，含未校验库块；只证出现，不判读写；库调用连接实参另见 库调用实参.tsv）\n`
  dir += `- 查 MBUS_CTRL / MBUS_MSG / AXIS0_* 等库调用盒接了哪些实参（含 DataPtr 等） → 读 库调用实参.tsv（块\\t网络\\t调用\\t引脚\\t方向\\t类型\\t实参\\t来源）；按原生引脚标签映射，接口表只补类型，引脚与实参数目对不上才标未校验\n`
  dir += `- 看某块某网络的串并联、分支、边沿、盒实参 → \`ladder-auto\` 或 \`smart-lad\`，block=<块名> net=<原生网络号>；或直接读程序.lad 对应 Network\n`
  dir += `- 读拓扑只看程序.lad或上面两个工具；元素记录.tsv是原生单元派生的地址索引指令流，不用于讲并联结构\n`
  dir += `- 子程序内部结构（参数/盒链/调用点）→ \`smart-pou-structure\` pou=<块名>\n`
  dir += `- 地址规划与空闲段 → \`smart-free-space\`；地址冲突体检 → \`smart-conflict\`\n`
  dir += `- 字节级核对（排查用，出偏移）→ \`smart-net-trace\` / \`smart-box-pins\`\n`
  dir += `\n## 文件（要什么读什么）\n\n| 文件 | 大小 | 用途 | 读不读 |\n|---|---|---|---|\n`
  if (ladTxt) dir += `| 程序.lad | ${num(sizeOf('程序.lad'))} B | 原生 LAD 文字梯形图：逐块逐网络还原真实串并联/多分支/触点极性/盒实参 | 讲逻辑、讲拓扑读它，按 ## 块名与 Network 原生号定位 |\n`
  dir += `| 元素记录.tsv | ${num(B(recTxt))} B | 原生单元派生的索引流：块\\t网络\\t指令\\t操作数；只覆盖已校验出图的块，供速读/地址索引统计读写角色 | 查地址、查读写点用；不用于讲并联拓扑 |\n`
  dir += `| 地址出现.tsv | ${num(B(appearTxt))} B | 编译侧全量记录归并：地址\\t块\\t条数\\t记录名；覆盖全部块（含未校验库块内部记录），只证出现 | 判某地址是否只在某块出现、核对覆盖范围时读它；不判读写 |\n`
  dir += `| 库调用实参.tsv | ${num(B(callTxt))} B | 多行库调用盒的连接实参：块\\t网络\\t调用\\t引脚\\t方向\\t类型\\t实参\\t来源（${callCount} 行）；按原生引脚标签映射，引脚与实参数目对不上的标未校验 | 查 MBUS_MSG 的 DataPtr、Done/Error 等实际连接时读它 |\n`
  dir += `| 符号地址.tsv | ${num(B(symTxt))} B | 名字↔地址（含子程序参数） | grep 名字 |\n`
  dir += `| 分析.md | ${num(B(anaTxt))} B | 信号流/空闲段/静态体检等算出来的结论 | 要结论时读 |\n`
  dir += `| 记录.json | ${num(sizeOf('记录.json'))} B | 旧版原始记录索引（含模板头/引脚续段，供兄弟工具按字段取；不是指令清单） | AI 不读 |\n`
  dir += `| 字符串全录.txt | ${num(sizeOf('字符串全录.txt'))} B | 工程内全部可读串 | 查关键词时才 grep |\n`
  dir += `\n讲某一段时也可用 ladder-auto / smart-lad 现出对应网络；整份拓扑在程序.lad。\n`
  fs.writeFileSync(path.join(out, '00-目录.md'), dir, 'utf8')

  // ── 指路页：保留 解码报告.md 这个名字（兄弟工具按它认目录），内容只留指路 ──
  let nav = `# ${projName || '(未命名)'} · 解码产物\n\n`
  nav += `- 源文件指纹: ${fingerprint.file} ${num(fingerprint.size)} B / ${fingerprint.mtime}（用前先核对；不一致＝已过期）\n`
  nav += `- **先读 00-目录.md**（块表＋怎么查＋文件清单）；本页只是指路，已不再写全量报告。\n`
  nav += `- 文件：程序.lad（原生 LAD 文字梯形图：看串并联拓扑与触点极性）／元素记录.tsv（原生单元派生的索引指令流，只供读写定位、不表达拓扑；只覆盖已校验块）／地址出现.tsv（编译侧全块地址出现索引，只证出现、不判读写）／库调用实参.tsv（多行库调用盒连接实参，按原生引脚标签映射；接口表只补类型，对不上的标未校验）／符号地址.tsv（名字↔地址）／分析.md（结论）／记录.json（旧版原始索引，仅供兄弟工具）／字符串全录.txt（检索）\n`
  nav += `- 原生 LAD 未校验的块或网络在 00-目录.md 明示，不出文字图。\n`
  fs.writeFileSync(path.join(out, '解码报告.md'), nav, 'utf8')

  const sizes = {
    '00-目录.md': B(dir), '程序.lad': B(ladTxt), '元素记录.tsv': B(recTxt), '地址出现.tsv': B(appearTxt), '库调用实参.tsv': B(callTxt), '符号地址.tsv': B(symTxt), '分析.md': B(anaTxt),
  }
  const total = B(dir) + B(ladTxt) + B(recTxt) + B(appearTxt) + B(callTxt) + B(symTxt) + B(anaTxt)
  return { sizes, total }
}
