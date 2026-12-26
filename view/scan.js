/**
 * 工作区扫描：找出会话工作区里的解码产物。
 *
 * 数据来源固定一处，在工作区里，只读：
 * - `解码归档\`：解码归档根（工作区 CLAUDE.md 规定的解码产物落点）。
 *
 * 「解码产物」的识别口径（只认解码产物自己的文件，不猜业务含义）：
 * - 一个**跑迹**（run）＝ 一个含 `程序.lad` 或 `pous\*.txt` 的目录；
 * - 同一工程目录下的多个跑迹里，程序文件最新的一份算当前版本。
 *
 * 面板要把用的是哪个目录、什么时候解的显示出来，判错了看得见。
 */
import { readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { LAD_NAME, POUS_DIR, readProgram, unitIndex } from './lad.js'

/** 解码归档根的目录名（工作区约定）。 */
export const DECODE_ROOT = '解码归档'

/** 扫描时不进入的目录名（解码产物不会把它们当程序目录，进了只是白花时间）。 */
const SKIP_DIRS = new Set(['extracted', '__pycache__', 'node_modules', 'pous'])

/** 向下找跑迹的最大层数（0 = 工程目录自身）。 */
const MAX_DEPTH = 2

/** 扫描结果缓存时长（毫秒）。轮询间隔比它长，缓存只为挡住同一刷新里的重复扫描。 */
const SCAN_TTL_MS = 2500

/** 解析结果缓存条数上限。 */
const PROGRAM_CACHE_MAX = 24

/** root → { at, value } */
const scanCache = new Map()

/**
 * 丢掉某个工作区的扫描缓存（解码完立刻要让新产物出现时用）。
 * @param {string} root - 工作区绝对路径。
 * @returns {void}
 */
export function invalidateScan(root) {
  for (const key of [...scanCache.keys()]) {
    if (key === root || key.startsWith(root + '|')) scanCache.delete(key)
  }
}

/** `${runPath}|${time}` → 解析结果 */
const programCache = new Map()

/**
 * 安全列目录；父目录不存在或没权限都当空目录。
 * @param {string} dir - 目录。
 * @returns {import('node:fs').Dirent[]} 目录项。
 */
function list(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch (_missing) {
    return []
  }
}

/**
 * 文件是否存在且是普通文件。
 * @param {string} path - 路径。
 * @returns {boolean} 是否普通文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch (_missing) {
    return false
  }
}

/**
 * 一个目录里程序文件的最大修改时间；不含程序文件返回 0。
 * @param {string} dir - 候选跑迹目录。
 * @returns {number} 毫秒时间戳，或 0。
 */
function programTime(dir) {
  let newest = 0
  const lad = join(dir, LAD_NAME)
  if (isFile(lad)) {
    try {
      newest = statSync(lad).mtimeMs
    } catch (_gone) {
      newest = 0
    }
  }
  const pousDir = join(dir, POUS_DIR)
  let entries = []
  try {
    entries = readdirSync(pousDir, { withFileTypes: true })
  } catch (_missing) {
    entries = []
  }
  let any = false
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.txt')) continue
    any = true
    try {
      const time = statSync(join(pousDir, entry.name)).mtimeMs
      if (time > newest) newest = time
    } catch (_gone) {
      /* 扫描期间被删，忽略这一条 */
    }
  }
  if (!any && newest === 0) return 0
  // 目录 mtime 也纳入：新增/删除 POU 文件但内容没变时，目录会动。
  try {
    const dirTime = statSync(pousDir).mtimeMs
    if (any && dirTime > newest) newest = dirTime
  } catch (_missing) {
    /* 没有 pous 目录 */
  }
  return newest
}

/**
 * 在工程目录及其下两层里找跑迹。
 * @param {string} dir - 工程目录。
 * @param {number} depth - 当前层数。
 * @param {object[]} out - 收集数组。
 * @returns {void}
 */
function collectRuns(dir, depth, out) {
  const time = programTime(dir)
  if (time > 0) out.push({ path: dir, time })
  if (depth >= MAX_DEPTH) return
  for (const entry of list(dir)) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue
    collectRuns(join(dir, name), depth + 1, out)
  }
}

/**
 * 从一组跑迹里挑当前那一份（程序文件最新的）。
 * @param {object[]} runs - `解码归档` 下的跑迹。
 * @returns {object | undefined} 当前跑迹。
 */
function currentOf(runs) {
  let current
  for (const run of runs) {
    if (current === undefined || run.time > current.time) current = run
  }
  return current
}

/**
 * 扫一遍工作区，列出所有「有当前解码产物」的工程。
 * @param {string} root - 会话工作区绝对路径。
 * @returns {{ root: string, stamp: number, projects: object[] }} 扫描结果；stamp 用于「文件变了没有」。
 */
export function scanWorkspace(root, archiveRootArg) {
  const decodeRoot = archiveRootArg || join(root, DECODE_ROOT)
  const cacheKey = `${root}|${decodeRoot}`
  const cached = scanCache.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.at < SCAN_TTL_MS) return cached.value

  /** 工程名 → { dir: string, runs: object[] } */
  const byName = new Map()

  for (const entry of list(decodeRoot)) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = join(decodeRoot, entry.name)
    const runs = []
    collectRuns(dir, 0, runs)
    for (const run of runs) {
      // 工程名取跑迹目录自己的名字：旧结构是「解码归档\工程\」，新结构是
      // 「解码归档\平台\工程\」，两种都成立——平台层本身没有程序文件，不会被当成工程。
      const key = basename(run.path)
      let bucket = byName.get(key)
      if (bucket === undefined) {
        bucket = { dir, runs: [] }
        byName.set(key, bucket)
      }
      bucket.runs.push(run)
    }
  }

  let stamp = 0
  const projects = []
  for (const [id, bucket] of byName) {
    const current = currentOf(bucket.runs)
    if (current === undefined) continue
    if (current.time > stamp) stamp = current.time
    projects.push({
      id,
      name: id,
      dir: bucket.dir,
      time: current.time,
      run: current.path,
    })
  }
  projects.sort((x, y) => (y.time - x.time) || x.id.localeCompare(y.id, 'zh'))

  const value = { root, stamp, projects }
  scanCache.set(cacheKey, { at: Date.now(), value })
  return value
}

/**
 * 读一个跑迹的解析结果（按路径＋时间缓存，文件一变就重读）。
 * @param {string} runPath - 跑迹目录。
 * @param {number} time - 该跑迹的程序文件时间。
 * @returns {object | undefined} `readProgram` 的结果。
 */
function programOf(runPath, time) {
  const key = `${runPath}|${time}`
  const hit = programCache.get(key)
  if (hit !== undefined) return hit
  const value = readProgram(runPath)
  if (programCache.size >= PROGRAM_CACHE_MAX) {
    const oldest = programCache.keys().next()
    if (!oldest.done) programCache.delete(oldest.value)
  }
  programCache.set(key, value)
  return value
}

/**
 * 找一个工程，找不到返回 undefined。
 * @param {object} scan - `scanWorkspace` 的结果。
 * @param {string} id - 工程名（必须来自扫描结果）。
 * @returns {object | undefined} 工程条目。
 */
export function findProject(scan, id) {
  if (typeof id !== 'string' || id === '') return undefined
  return scan.projects.find(project => project.id === id)
}

/**
 * 一个工程的单元骨架：块名与网络号都取自这一份解码产物。
 * @param {object} project - 工程条目。
 * @returns {{ units: object[], program: object | undefined }} 骨架与解析结果。
 */
export function projectUnits(project) {
  const program = programOf(project.run, project.time)
  const units = [...unitIndex(program).values()]
    .map(unit => ({ name: unit.name, lad: unit.lad, file: unit.file, nets: [...unit.nets] }))
    .sort((x, y) => x.name.localeCompare(y.name, 'zh', { numeric: true }))
  return { units, program }
}

/**
 * 供调试/测试用的相对化显示名。
 * @param {string} root - 工作区根。
 * @param {string} path - 绝对路径。
 * @returns {string} 相对路径（不在工作区内就原样返回）。
 */
export function relativeTo(root, path) {
  const normalized = path.replace(/\\/g, '/')
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.startsWith(`${base}/`) ? normalized.slice(base.length + 1) : normalized
}
