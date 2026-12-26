#!/usr/bin/env node
/**
 * hmismart-db.mjs —— 西门子 WinCC flexible SMART 工程（.hmismart）数据库直读解码
 *
 * 为什么有这条路径：.hmismart 本身就是 SQL Server 数据库文件（页 8192，头 01 0F 00 00）。
 * 画面 → 元件 → 文本的父子链在 HmiBasicTable.ParentId 上，直接查表就能拿到「哪句文字在哪个画面」；
 * 在二进制里扫字符串永远只能得到一堆无归属的文本。
 *
 * 用法：
 *   node hmismart-db.mjs <工程.hmismart> [输出目录]
 *
 * 输出（缺省写到 当前目录\解码归档\<工程名>\HMI解码\）：
 *   00-格式说明.md    容器格式与表结构说明
 *   10-画面.tsv       画面 / 文件夹 / 屏号 / 屏类型 / 元件数
 *   11-元件.tsv       画面 / 元件 / 子类型 / 位置 / 大小
 *   12-文本.tsv       画面 / 文件夹 / 元件 / 中文 / 英文 / 隐藏 / 系统消息 / 位置
 *   13-变量.tsv       变量名 / 地址 / PLC型号 / 数据类型
 *   14-对象类型.tsv   对象类型码分布
 *   15-屏上文本.tsv   去重后的屏上文本（同一句多屏用「、」合并画面）
 *   16-地址对照.tsv   变量 / 地址 / 数据类型 / 采集周期 / 站名 / 驱动
 *   08-统计.json
 *   HMI解码报告.md
 *
 * 依赖：本机装有 SQL Server LocalDB（WinCC flexible SMART 自带 WINCCFLEX2022 实例）。
 * 只读源工程：工程被 WinCC 打开时直读它已附加的库（S_&lt;工程名&gt;_&lt;哈希&gt;，文件被独占也读得到）；
 * 工程没打开时复制一份再附加。源文件不动。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const args = process.argv.slice(2)
if (!args[0]) {
  console.error('用法: node hmismart-db.mjs <工程.hmismart> [输出目录]')
  process.exit(2)
}
const src = path.resolve(args[0])
if (!fs.existsSync(src)) { console.error('文件不存在: ' + src); process.exit(2) }
const projectName = path.basename(src, path.extname(src))
const outDir = path.resolve(args[1] || path.join(process.cwd(), '解码归档', '西门子HMI', projectName, 'HMI解码'))
fs.mkdirSync(outDir, { recursive: true })

/* ---------- 1. 调 PowerShell 附加数据库并导出 TSV ---------- */
const ps1 = path.join(HERE, 'hmismart-db.ps1')
if (!fs.existsSync(ps1)) { console.error('插件资源缺失: ' + ps1); process.exit(2) }

function findShell() {
  const cands = ['powershell.exe', 'pwsh.exe']
  for (const c of cands) {
    const r = spawnSync(c, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8', timeout: 30000, windowsHide: true })
    if (r.status === 0) return c
  }
  return null
}
const shell = findShell()
if (!shell) { console.error('找不到 PowerShell（powershell.exe / pwsh.exe 都不可用），无法附加 LocalDB'); process.exit(3) }

const r = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Source', src, '-Out', outDir],
  { encoding: 'utf8', timeout: 1800000, maxBuffer: 64 * 1024 * 1024, windowsHide: true })
if (r.status !== 0) {
  console.error((r.stdout || '') + (r.stderr || ''))
  console.error('附加 LocalDB 失败：本机可能没装 SQL Server LocalDB，或数据库版本高于本机引擎。')
  process.exit(4)
}

/* ---------- 2. 表头改成中文 ---------- */
const HEAD = {
  '10-screen.tsv': ['画面', '文件夹', '屏号', '屏类型', '元件数'],
  '11-item.tsv': ['画面', '元件', '子类型', 'X', 'Y', '宽', '高'],
  '12-text.tsv': ['画面', '文件夹', '元件', '中文', '英文', '隐藏', '系统消息', '类型', 'X', 'Y'],
  '13-tag.tsv': ['变量', '地址', 'PLC型号', '数据类型'],
  '14-type.tsv': ['类型码', '条数'],
  '16-tagaddr.tsv': ['变量', '地址', '数据类型', '采集ms', '站名', '驱动'],
}
const FINAL = {
  '10-screen.tsv': '10-画面.tsv',
  '11-item.tsv': '11-元件.tsv',
  '12-text.tsv': '12-文本.tsv',
  '13-tag.tsv': '13-变量.tsv',
  '14-type.tsv': '14-对象类型.tsv',
  '16-tagaddr.tsv': '16-地址对照.tsv',
}
const readTsv = (f) => {
  const p = path.join(outDir, f)
  if (!fs.existsSync(p)) return { header: [], rows: [] }
  const raw = fs.readFileSync(p, 'utf8').split('\n').filter(l => l.length)
  const rows = raw.slice(1).map(l => l.split('\t'))
  return { header: raw[0] ? raw[0].split('\t') : [], rows }
}
const writeTsv = (name, header, rows) => {
  const body = [header.join('\t'), ...rows.map(r => r.join('\t'))].join('\n') + '\n'
  fs.writeFileSync(path.join(outDir, name), body, 'utf8')
}

const DATA = {}
for (const [en, zh] of Object.entries(FINAL)) {
  DATA[en] = readTsv(en)
  writeTsv(zh, HEAD[en], DATA[en].rows)
  try { fs.unlinkSync(path.join(outDir, en)) } catch {}
}

/* ---------- 2b. 元件 → 变量绑定（从动态属性 blob 内嵌的变量 GUID 反查） ----------
 * 一个 IO 域的 PropertyTag 属性在 HmiDynamicTable 里有自己的 Id（= HmiBasicTable 的属性对象），
 * ByteBlob 里按 .NET Guid 的字节序存放它绑定的变量对象 Id。这里把 blob 转成十六进制串直接找变量 GUID，
 * 再沿 属性 → 元件 → 画面 的父子链还原归属；不解析整份序列化格式，避免依赖版本细节。 */
function readRaw(name) {
  const p = path.join(outDir, name)
  if (!fs.existsSync(p)) return []
  return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(l => l.length).slice(1).map(l => l.split('\t'))
}
function guidNetHex(guid) {
  const h = String(guid || '').replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(h)) return ''
  return h.slice(6, 8) + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2)
    + h.slice(10, 12) + h.slice(8, 10) + h.slice(14, 16) + h.slice(12, 14) + h.slice(16)
}
const rawBasic = readRaw('18-basic.tsv')
const rawDyn = readRaw('17-dyn.tsv')
const objById = new Map()
for (const r of rawBasic) objById.set(r[0], { id: r[0], name: r[1] || '', parent: r[2] || '', type: r[3] || '' })
const childrenOf = new Map()
for (const o of objById.values()) {
  if (!o.parent) continue
  if (!childrenOf.has(o.parent)) childrenOf.set(o.parent, [])
  childrenOf.get(o.parent).push(o)
}
const addrOfTag = new Map()
for (const r of (DATA['16-tagaddr.tsv']?.rows || [])) if (r[0]) addrOfTag.set(r[0], { addr: r[1] || '', dtype: r[2] || '' })
const tagByHex = new Map()
for (const o of objById.values()) {
  if (o.type !== '1179361025' || !o.name) continue
  const key = guidNetHex(o.id)
  if (key) tagByHex.set(key, { name: o.name, ...(addrOfTag.get(o.name) || {}) })
}
/* 画面元件的显示文字（给脚本宿主补个可读标签；只取屏上实际文本） */
const itemText = new Map()
for (const r of (DATA['12-text.tsv']?.rows || [])) {
  const zh = String(r[3] || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  if (r[0] && r[2] && zh && !itemText.has(`${r[0]}|${r[2]}`)) itemText.set(`${r[0]}|${r[2]}`, zh)
}

/* 17-元件变量：PropertyTag 属性 blob 内按 .NET Guid 字节序内嵌的变量 Id → 变量名/地址 */
const bindingSet = new Set()
const bindings = []
for (const r of rawDyn) {
  const [propId, subtype, , , hexRaw] = r
  const hex = String(hexRaw || '').toLowerCase()
  if (!hex || String(subtype || '').includes('EventScript')) continue
  const prop = objById.get(propId)
  if (!prop) continue
  let item = null, screen = null
  let cur = objById.get(prop.parent)
  for (let depth = 0; cur && depth < 6; depth++) {
    if (cur.type === '-1426153460' && !item) item = cur
    if (cur.type === '1687591545') { screen = cur; break }
    cur = objById.get(cur.parent)
  }
  for (const [key, tag] of tagByHex) {
    if (!hex.includes(key)) continue
    const row = { screen: screen?.name || '', item: item?.name || prop.parent || '', prop: prop.name || '', tag: tag.name, addr: tag.addr || '', dtype: tag.dtype || '' }
    const k = [row.screen, row.item, row.prop, row.tag, row.addr].join('\t')
    if (bindingSet.has(k)) continue
    bindingSet.add(k)
    bindings.push(row)
  }
}
bindings.sort((a, b) => a.screen.localeCompare(b.screen, 'zh') || a.item.localeCompare(b.item, 'zh', { numeric: true }) || a.prop.localeCompare(b.prop) || a.tag.localeCompare(b.tag, 'zh'))
writeTsv('17-元件变量.tsv', ['画面', '元件', '属性', '变量名', '地址', '数据类型'], bindings.map(b => [b.screen, b.item, b.prop, b.tag, b.addr, b.dtype]))

/* ---------- 2c. 事件脚本引用（EventScript → HmiFunctionList → 函数条目 → 参数实例） ---------- */
function asciiRuns(hex) {
  const bytes = Buffer.from(String(hex || ''), 'hex')
  const runs = []
  let cur = ''
  for (const b of bytes) {
    if (b >= 32 && b < 127) cur += String.fromCharCode(b)
    else { if (cur.length >= 3) runs.push(cur); cur = '' }
  }
  if (cur.length >= 3) runs.push(cur)
  return runs
}
function eventNameOf(hex) {
  const runs = asciiRuns(hex)
  const i = runs.indexOf('ParentProperties')
  if (i >= 0) {
    const n = runs.slice(i + 1).find(x => !/^(DynamicState|Enabled|HmiSubType|DynamicType)/.test(x))
    if (n) return n
  }
  return runs.find(x => /^(On[A-Z]|ChangeValue|SwitchOn|SwitchOff|GenerateScreen)/.test(x)) || ''
}
function ownerOfScript(prop) {
  const cur = objById.get(prop.parent)
  if (!cur) return { kind: '', host: '', hostText: '', screen: '' }
  let screen = ''
  let p = cur
  for (let d = 0; p && d < 8; d++) { if (p.type === '1687591545') { screen = p.name; break } p = objById.get(p.parent) }
  const kind = cur.type === '-1426153460' ? '元件' : cur.type === '1179361025' ? '变量' : cur.type === '1687591545' ? '画面' : `对象(${cur.type})`
  const hostText = kind === '元件' ? (itemText.get(`${screen}|${cur.name}`) || '') : ''
  return { kind, host: cur.name || '', hostText, screen }
}
const funcMap = new Map(readRaw('19-func.tsv').map(r => [r[0], { id: r[0], functionId: r[1] || '', position: r[2] || '', functionType: r[3] || '' }]))
const paramMap = new Map(readRaw('20-param.tsv').map(r => [r[0], { id: r[0], type: r[1] || '', valueId: r[2] || '', position: r[3] || '' }]))
const paramsByOwner = new Map()
for (const p of paramMap.values()) {
  const ob = objById.get(p.id)
  if (!ob) continue
  if (!paramsByOwner.has(ob.parent)) paramsByOwner.set(ob.parent, [])
  paramsByOwner.get(ob.parent).push(p)
}
const scriptIds = new Set()
let scriptFuncCount = 0
const scriptRefs = []
for (const r of rawDyn) {
  const [propId, subtype, , scriptObj, hexRaw] = r
  if (!String(subtype || '').includes('EventScript') || !scriptObj) continue
  const prop = objById.get(propId)
  if (!prop || !objById.has(scriptObj)) continue
  const entries = (childrenOf.get(scriptObj) || []).filter(o => o.type === '511234746')
  if (!entries.length) continue
  scriptIds.add(scriptObj)
  const owner = ownerOfScript(prop)
  const eventName = eventNameOf(hexRaw)
  for (const e of entries) {
    const f = funcMap.get(e.id)
    if (!f || !f.functionId) continue
    const sysObj = objById.get(f.functionId)
    let fnName = sysObj?.name || ''
    if (!fnName || fnName === 'HmiSystemFunction') fnName = `系统函数(${f.functionId.slice(0, 8)})`
    scriptFuncCount++
    const ps = (paramsByOwner.get(e.id) || []).slice().sort((a, b) => (Number(a.position) || 9999) - (Number(b.position) || 9999))
    for (const p of ps) {
      let refType = '', refName = '', addr = ''
      if (p.type === '1179361025') {
        const b = objById.get(p.valueId)
        if (!b) continue
        refType = '变量'; refName = b.name; addr = addrOfTag.get(b.name)?.addr || ''
      } else if (p.type === '1687591545') {
        const b = objById.get(p.valueId)
        if (!b) continue
        refType = '画面'; refName = b.name
      } else continue
      scriptRefs.push({ hostKind: owner.kind, host: owner.host, hostText: owner.hostText, screen: owner.screen, event: eventName, fn: fnName, fnPos: f.position, paramPos: p.position, refType, refName, addr })
    }
  }
}
scriptRefs.sort((a, b) => a.screen.localeCompare(b.screen, 'zh') || a.host.localeCompare(b.host, 'zh', { numeric: true }) || a.event.localeCompare(b.event) || (Number(a.fnPos) || 9999) - (Number(b.fnPos) || 9999) || (Number(a.paramPos) || 9999) - (Number(b.paramPos) || 9999) || a.refName.localeCompare(b.refName, 'zh'))
writeTsv('18-事件脚本引用.tsv', ['宿主类型', '宿主', '宿主文字', '所属画面', '事件', '函数', '函数序号', '参数序号', '引用类型', '引用对象', '地址'], scriptRefs.map(x => [x.hostKind, x.host, x.hostText, x.screen, x.event, x.fn, x.fnPos, x.paramPos, x.refType, x.refName, x.addr]))

/* ---------- 2d. 报警引用（位报警 / 模拟量报警） ---------- */
function cleanMsg(s) { return String(s || '').replace(/<[^>]+>/g, '').trim() }
function tagInfoById(id) { const b = objById.get(id); return b ? { name: b.name || '', addr: addrOfTag.get(b.name)?.addr || '' } : { name: '', addr: '' } }
function bitVal(v) { const n = Number(v); return v === '' || !Number.isFinite(n) || n >= 2147483647 ? '' : String(v) }
const alarmRows = []
const rawBitMsg = readRaw('21-bitmsg.tsv')
for (const r of rawBitMsg) {
  // Id, TriggerBitNumber, TriggerTagId, MessageClassId, MessageGroupId, MessageNumber, DefaultTextId, DefaultText, AckReadBitNumber, AckReadTagId, AckWriteBitNumber, AckWriteTagId
  const [id, trigBit, trigTag, , , msgNo, , textRaw, arBit, arTag, awBit, awTag] = r
  if (!trigTag && !(Number(msgNo) > 0) && !textRaw) continue
  const tr = tagInfoById(trigTag), ar = tagInfoById(arTag), aw = tagInfoById(awTag)
  alarmRows.push(['位报警', msgNo || '', tr.name, tr.addr, bitVal(trigBit), cleanMsg(textRaw), ar.name, ar.addr, bitVal(arBit), aw.name, aw.addr, bitVal(awBit), ''])
}
for (const r of readRaw('22-analogmsg.tsv')) {
  // Id, TriggerTagId, LimitType, LimitId, Delay, MessageClassId, MessageNumber, DefaultTextId, DefaultText
  const [id, trigTag, limType, limId, delay, , msgNo, , textRaw] = r
  if (!trigTag && !(Number(msgNo) > 0) && !textRaw) continue
  const tr = tagInfoById(trigTag)
  const note = [limType ? `限值类型=${limType}` : '', limId ? `限值标识=${limId}` : '', delay ? `延迟=${delay}` : ''].filter(Boolean).join('；')
  alarmRows.push(['模拟量报警', msgNo || '', tr.name, tr.addr, '', cleanMsg(textRaw), '', '', '', '', '', '', note])
}
writeTsv('19-报警引用.tsv', ['报警类型', '消息号', '触发变量', '触发地址', '触发位', '消息文本', '确认读变量', '确认读地址', '确认读位', '确认写变量', '确认写地址', '确认写位', '备注'], alarmRows)

/* ---------- 2e. 作业/调度（HmiJobTable；变量关联只认可核实的 TimerId 或 HmiTagTable.JobNumber） ---------- */
const rawTagJobs = readRaw('24-tagjobs.tsv')
const jobRows = []
for (const r of readRaw('23-jobs.tsv')) {
  // JobId, Comment, CycleType, CycleId, Mode, Weekday, ScheduleTime, TimerType, TimerId
  const [jobId, comment, cycleType, cycleId, mode, weekday, sched, timerType, timerId] = r
  const jobName = objById.get(jobId)?.name || comment || ''
  let linkedVar = '', linkedAddr = ''
  if (timerId) { const t = tagInfoById(timerId); if (t.name) { linkedVar = t.name; linkedAddr = t.addr } }
  const note = []
  if (weekday) note.push(`星期=${weekday}`)
  if (rawTagJobs.length) note.push(`另有${rawTagJobs.length}个变量带采集作业号（HmiTagTable.JobNumber），本表作业不带作业号`)
  jobRows.push([jobId, jobName, sched || '', mode || '', cycleType || '', cycleId || '', timerType || '', timerId || '', linkedVar, linkedAddr, note.join('；')])
}
writeTsv('20-调度引用.tsv', ['作业标识', '作业名', '调度时间', '触发模式', '周期类型', '周期标识', '定时器类型', '定时器标识', '关联变量', '关联地址', '说明'], jobRows)

for (const n of ['17-dyn.tsv', '18-basic.tsv', '19-func.tsv', '20-param.tsv', '21-bitmsg.tsv', '22-analogmsg.tsv', '23-jobs.tsv', '24-tagjobs.tsv']) { try { fs.unlinkSync(path.join(outDir, n)) } catch {} }

/* ---------- 3. 屏上文本：去重 + 多屏合并 ---------- */
const text = DATA['12-text.tsv'].rows.map(r => ({
  screen: r[0] || '', folder: r[1] || '', item: r[2] || '',
  zh: (r[3] || '').replace(/^\s*<text>/i, '').replace(/<\/text>\s*$/i, '').replace(/<text>/gi, '').replace(/<\/text>/gi, ''),
  en: r[4] || '', hidden: r[5] === 'True', sysmsg: r[6] === 'True', type: r[7] || '',
}))

const keyOf = s => s.replace(/\s+/g, '').trim()
const merged = new Map() // key -> { text, screens:Set, folders:Set }
for (const t of text) {
  const zh = t.zh.trim()
  if (!zh) continue
  const k = keyOf(zh)
  if (!merged.has(k)) merged.set(k, { text: zh.replace(/\s+$/, ''), screens: new Set(), folders: new Set() })
  const m = merged.get(k)
  if (t.screen) m.screens.add(t.screen)
  if (t.folder && t.folder !== 'HmiScreenFolder') m.folders.add(t.folder)
}

const screenOrder = DATA['10-screen.tsv'].rows
  .map(r => ({ name: r[0], num: parseInt(r[2], 10) }))
  .filter(s => s.name)
const orderOf = (() => {
  const m = new Map()
  screenOrder.forEach((s, i) => m.set(s.name, isNaN(s.num) ? 9000 + i : s.num))
  return n => m.has(n) ? m.get(n) : 8000
})()

const dumpRows = [...merged.values()].map(v => {
  const screens = [...v.screens].sort((a, b) => orderOf(a) - orderOf(b) || a.localeCompare(b))
  const folders = [...v.folders].sort()
  return [folders.length ? folders.join('、') : '', screens.join('、'), v.text]
}).sort((a, b) => (a[0] || '').localeCompare(b[0] || '') || (a[1] || '').localeCompare(b[1] || '') || a[2].localeCompare(b[2]))

writeTsv('15-屏上文本.tsv', ['文件夹', '画面', '文本'], dumpRows)

/* ---------- 4. 统计与报告 ---------- */
const screens = DATA['10-screen.tsv'].rows
const items = DATA['11-item.tsv'].rows
const tags = DATA['13-tag.tsv'].rows
const zhOnly = [...merged.values()].filter(v => /[\u4e00-\u9fff]/.test(v.text))

const byScreen = new Map()
for (const t of text) {
  if (!t.screen || !/[\u4e00-\u9fff]/.test(t.zh)) continue
  byScreen.set(t.screen, (byScreen.get(t.screen) || 0) + 1)
}
const screenRank = [...byScreen.entries()].sort((a, b) => b[1] - a[1])

const alarmTagNames = new Set(alarmRows.flatMap(r => [r[2], r[6], r[9]]).filter(Boolean))
const stat = {
  file: src, size: fs.statSync(src).size,
  pageSize: 8192,
  screens: screens.length,
  items: items.length,
  textRows: text.length,
  uniqueTexts: merged.size,
  uniqueChinese: zhOnly.length,
  tags: tags.length,
  elementTagBindings: bindings.length,
  boundTags: new Set(bindings.map(b => b.tag + '|' + b.addr)).size,
  eventScripts: scriptIds.size,
  eventScriptFunctions: scriptFuncCount,
  eventScriptRefs: scriptRefs.length,
  alarms: alarmRows.length,
  alarmTags: alarmTagNames.size,
  jobs: jobRows.length,
  jobTagLinks: rawTagJobs.length,
  screensWithChinese: byScreen.size,
  generatedAt: new Date().toISOString(),
}
fs.writeFileSync(path.join(outDir, '08-统计.json'), JSON.stringify(stat, null, 2), 'utf8')

fs.writeFileSync(path.join(outDir, '00-格式说明.md'), `# .hmismart 格式说明

## 容器

\`.hmismart\` **就是 SQL Server 数据库文件（MDF）**。

- 文件头：\`01 0F 00 00 08 02 00 00\`，与 \`model.mdf\` 同构
- 页大小 **8192** 字节（不是 4096）；文件长度可被 8192 整除
- 打开方式：整份复制 → 附加到 SQL Server LocalDB 实例 \`WINCCFLEX2022\`（\`FOR ATTACH_REBUILD_LOG\`）→ 直查表

## 关键表

| 表 | 作用 | 关键字段 |
|---|---|---|
| \`HmiBasicTable\` | 对象树，所有对象的统一登记 | \`ObjId\` / \`ObjName\` / \`ParentId\` / \`ObjTypeCode\` / \`Deleted\` |
| \`HmiScreenTable\` | 画面属性 | \`Id\` / \`Number\` / \`ScreenDeviceType\` / \`ByteBlob\` |
| \`HmiScreenItemTable\` | 元件几何 | \`Id\` / \`Layer\` / \`LocationX/Y\` / \`SizeX/Y\` |
| \`HmiTextTable\` | 文本（每对象一条，多语言分槽） | \`Id\` / \`Language0..31\` / \`IsHiddenText\` / \`IsSystemMessageText\` |

## 对象类型码（\`ObjTypeCode\`）

| 类型码 | 含义 |
|---|---|
| \`1687591545\` | 画面 |
| \`-2139304638\` | 画面文件夹 |
| \`-1426153460\` | 画面元件 |
| \`-1504425023\` | 文本对象 |
| \`-805315726\` | 非显示属性（Appearance / PropertyTag） |
| \`1179361025\` | HMI 变量 |

## 归属链

\`\`\`
HmiTextTable.Id  = HmiBasicTable(文本对象).ObjId
HmiBasicTable(文本对象).ParentId   = HmiBasicTable(元件).ObjId
HmiBasicTable(元件).ParentId       = HmiBasicTable(画面).ObjId
\`\`\`

## 容易踩的坑

- 页大小是 **8192**，按 4096 切会全错位。
- 文件里的 gzip 段只是 .NET DataSet 的增量块，**不是**对象数据；靠扫 gzip 只能得到无归属文本。
- 属性 blob 是 Utah 序列化（magic \`DBTM\` / \`Utah\`），不是加密；但属性里不含「元件→文本」的边，别在那条路上耗。
- 源工程被 WinCC 打开时会被独占；复制要带 \`FileShare::ReadWrite|Delete\`。
- 残留的 LocalDB 库会锁住源文件（\`RECOVERY_PENDING\`），先 \`sqllocaldb stop WINCCFLEX2022 -k\` 再复制。
`, 'utf8')

const md = []
md.push(`# HMI 解码报告（${projectName}）`)
md.push('')
md.push(`- 源文件：\`${src}\``)
md.push(`- 大小：${(stat.size / 1048576).toFixed(1)} MB（8192 字节/页）`)
md.push('')
md.push('## 一、规模')
md.push('')
md.push(`- 画面：**${stat.screens}** 个（其中 ${stat.screensWithChinese} 个含中文文本）`)
md.push(`- 元件：**${stat.items}** 条`)
md.push(`- 文本对象：**${stat.textRows}** 条；去重后 **${stat.uniqueTexts}** 句，含中文 **${stat.uniqueChinese}** 句`)
md.push(`- 变量：**${stat.tags}** 个`)
md.push(`- 元件变量绑定：**${stat.elementTagBindings}** 条（涉及 **${stat.boundTags}** 个变量；只统计画面元件属性里实际引用到的）`)
md.push(`- 事件脚本：**${stat.eventScripts}** 个脚本，函数调用 **${stat.eventScriptFunctions}** 次，变量/画面引用 **${stat.eventScriptRefs}** 条（只列变量/画面实参，常量与无引用的系统函数不列）`)
md.push(`- 报警：**${stat.alarms}** 条有效配置，涉及 **${stat.alarmTags}** 个变量（位报警 + 模拟量报警）`)
md.push(`- 作业/调度：**${stat.jobs}** 条（触发配置表里能核实的变量关联 **${stat.jobTagLinks}** 个）`)
md.push('')
md.push('## 二、文本最多的画面')
md.push('')
for (const [name, n] of screenRank.slice(0, 15)) md.push(`- ${name}：${n} 条`)
md.push('')
md.push('## 三、怎么用')
md.push('')
md.push('- 要逐条看屏上文字：读 `12-文本.tsv`（画面｜元件｜中文｜英文｜位置）')
md.push('- 要拿去翻译的清单：读 `15-屏上文本.tsv`（已去重，同一句多屏用「、」合并）')
md.push('- 要核对画面结构：读 `10-画面.tsv` / `11-元件.tsv`')
md.push('- 要按地址反查屏变量（地址｜数据类型｜采集周期｜站名）：读 `16-地址对照.tsv`')
md.push('- 要查哪个画面元件绑了哪个变量（画面｜元件｜属性｜变量名｜地址｜数据类型）：读 `17-元件变量.tsv`；脚本、报警、调度的引用分别在 18、19、20 表')
md.push('- 要查事件脚本引用了哪些变量/画面（宿主类型｜宿主｜宿主文字｜所属画面｜事件｜函数｜函数序号｜参数序号｜引用类型｜引用对象｜地址）：读 `18-事件脚本引用.tsv`')
md.push('- 要查报警引用（位报警/模拟量报警｜消息号｜触发变量/地址/位｜消息文本｜确认读变量｜确认写变量）：读 `19-报警引用.tsv`')
md.push('- 要查作业/调度配置（调度时间｜触发模式｜周期｜定时器｜关联变量/地址｜说明）：读 `20-调度引用.tsv`；没有变量关联的作业如实留空')
md.push('- 坐标可判元件是否落在屏内；但屏尺寸要自己确认（`HmiScreenTable.ScreenDeviceType` 只给型号，不给分辨率）')
fs.writeFileSync(path.join(outDir, 'HMI解码报告.md'), md.join('\n') + '\n', 'utf8')

console.log(`画面 ${stat.screens} / 元件 ${stat.items} / 文本 ${stat.textRows}（去重 ${stat.uniqueTexts}，含中文 ${stat.uniqueChinese}）/ 变量 ${stat.tags}`)
console.log('产物目录: ' + outDir)
