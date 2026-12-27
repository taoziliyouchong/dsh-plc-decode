/**
 * 工程文件后缀 → 归档里的平台层目录名。
 *
 * 工作区约定：解码产物统一收在「解码归档」根下，根下按平台分一层，
 * 平台层里再放工程——解码工具与右侧栏面板都从这里取层名，两处不各算各的。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

/** 后缀（不带点、小写）→ 平台层目录名。 */
export const PLATFORM_DIRS = {
  dvp: '台达DVP',
  project: '雷赛CoDeSys',
  smart: '西门子SMART',
  smartlib: '西门子SMART',
  cxp: '欧姆龙PLC',
  cxt: '欧姆龙PLC',
  hmismart: '西门子HMI',
  fsprj: '繁易HMI',
  emtp: '威纶通HMI',
  exob: '威纶通HMI',
  nbp: '欧姆龙HMI',
  mcp: '昆仑通态HMI',
  mcgs: '昆仑通态HMI',
  dpa: '台达HMI',
}

/**
 * 取工程文件所属的平台层目录名。
 * @param {string} file - 工程文件路径或文件名。
 * @returns {string} 平台层目录名；未知后缀归「其他」。
 */
export function platformOf(file) {
  const text = String(file ?? '')
  const dot = text.lastIndexOf('.')
  const ext = dot >= 0 ? text.slice(dot + 1).toLowerCase() : ''
  return PLATFORM_DIRS[ext] ?? '其他'
}

/** 统一归档目录纯函数：工具解码与侧栏解码共用同一套命名、防撞分流与超长缩短规则。 */
export function archiveDirFor(file, archiveRootAbsPath) {
  const dir = dirname(file)
  const stem = basename(file, extname(file))
  const folder = basename(dir)
  let name = folder || stem
  if (/^(plc|plcs|程序|工程|project|projects|src|source|code)$/i.test(folder)) {
    const parent = basename(dirname(dir))
    if (parent && parent !== folder) name = parent
  }
  const baseName = name
  try {
    const siblings = readdirSync(dir).filter((n) => /\.(smart|smartlib|dvp|project|cxp|cxt)$/i.test(n))
    if (siblings.length > 1) name = `${baseName}_${stem}`
  } catch { /* 读不到目录就退回文件名 */ }
  const hashTag = createHash('sha256').update(resolve(file).toLowerCase()).digest('hex').slice(0, 6)
  if (name.length > 60) name = `${name.slice(0, 44)}-${hashTag}`
  const root = join(archiveRootAbsPath, platformOf(file))
  let candidate = join(root, name)
  for (let attempt = 0; attempt < 2; attempt++) {
    let owner = ''
    try {
      const rec = JSON.parse(readFileSync(join(candidate, '解码来源.json'), 'utf8'))
      if (rec && typeof rec.source === 'string') owner = resolve(rec.source).toLowerCase()
    } catch { owner = '' }
    if (!owner || owner === resolve(file).toLowerCase()) break
    const baseShort = name.length > 40 ? name.slice(0, 40) : name
    name = `${baseShort}-${hashTag}`
    candidate = join(root, name)
  }
  return candidate
}

/** 解码完成后记录来源快照（解码前 stat 值），供 reuse、上下文工具与侧栏复用共同判断新鲜度。 */
export function writeSourceRecord(outd, sourceAbs, st) {
  try {
    mkdirSync(outd, { recursive: true })
    writeFileSync(join(outd, '解码来源.json'), JSON.stringify({ source: resolve(sourceAbs), size: st.size, mtimeMs: st.mtimeMs }, null, 2), 'utf8')
  } catch { /* 来源记录写失败只影响下次复用，不影响本次解码 */ }
}

/** 归档目录属于这份源文件且大小、修改时间未变、语义索引齐全时才算新鲜；无记录的旧归档返回 false。 */
export function isArchiveFreshForSource(abs, outd) {
  try {
    if (!existsSync(join(outd, '语义索引.json'))) return false
    const rec = JSON.parse(readFileSync(join(outd, '解码来源.json'), 'utf8'))
    if (!rec || typeof rec.source !== 'string') return false
    if (resolve(rec.source).toLowerCase() !== resolve(abs).toLowerCase()) return false
    const st = statSync(abs)
    return rec.size === st.size && typeof rec.mtimeMs === 'number' && Math.abs(rec.mtimeMs - st.mtimeMs) < 1
  } catch { return false }
}
