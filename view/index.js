/**
 * PLC 程序速览 —— 宿主半边。
 *
 * 做两件事：
 * - 把会话工作区里某个工程的解码产物读成 JSON，交给右侧栏那一页画出来；
 * - 给面板一个入口：扫工作区里的工程文件、选中一个就现场解码到「解码归档」。工程原件只读，不写。
 *
 * 路由前缀 `/dsh-plc-decode/api/`：
 * - `projects`   工程清单（带全局 stamp，客户端拿它判断「文件变了没有」）；
 * - `project`    某工程的块/网络骨架；
 * - `unit`       某单元的正文；
 * - `candidates` 工作区里可解码的工程文件（GET，只读）；
 * - `decode`     解码一个工程文件（POST，写「解码归档」下的产物目录）。
 *
 * 客户端只送 sessionId 与「扫描结果里出现过的」工程名/块名/网络号，绝不送任意路径；
 * decode 也只接受工作区内、扫描得到的 .project。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DECODE_ROOT, findProject, invalidateScan, projectUnits, relativeTo, scanWorkspace } from './scan.js'
import { platformOf } from '../assets/platform.mjs'
import { programLines } from './lad.js'
import { projectTree } from './tree.js'
import { ADDRESS_INDEX_NAME, QUICKREAD_NAME, buildCodesysQuickRead, buildQuickRead } from '../assets/dvp-quickread.mjs'

/** 本插件客户端与宿主共用的路由前缀。 */
const API_PREFIX = '/dsh-plc-decode/api'

/** 解码归档根：默认 解码归档，随插件配置 archiveDir 变（相对工作区或绝对路径）。 */
let ARCHIVE_ROOT = DECODE_ROOT
function archiveRootOf(root) {
  return isAbsolute(ARCHIVE_ROOT) ? ARCHIVE_ROOT : join(root, ARCHIVE_ROOT)
}

/** Python 解释器发现器：由主入口注入（与 PLC 侧共用配置／环境变量／DSH 内置运行时发现）。 */
let pythonResolver = null
async function pythonInvocation(ctx) {
  if (typeof pythonResolver !== 'function') return { ok: true, inv: 'python' }
  try {
    const py = await pythonResolver(ctx, undefined)
    return { ok: true, inv: (py && py.inv) || 'python' }
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) }
  }
}

/** 解码脚本（插件自带）。 */
const DECODE_SCRIPT = fileURLToPath(new URL('../assets/codesys-tools/read_project.py', import.meta.url))

/** 台达解码脚本（插件自带）。 */
const DVP_DECODE = fileURLToPath(new URL('../assets/codesys-tools/dvp_decode.py', import.meta.url))

/** 台达网络明细脚本：出 `段 N` 加逐条指令，喂给排版器。 */
const DVP_TOOLS = fileURLToPath(new URL('../assets/codesys-tools/dvp_tools.py', import.meta.url))

/** 台达文字梯形图排版器（本插件自带，CLI 形态）。 */
const DVP_SPEEDVIEW = fileURLToPath(new URL('../assets/dvp-speedview.mjs', import.meta.url))

/** 台达 SVG 看图页（按窗宽缩放，不折行）。 */
const DVP_WPLVIEW = fileURLToPath(new URL('../assets/dvp-wplview.mjs', import.meta.url))

/** 速览文件名：台达／雷赛解码后都写这一份，右侧栏读它。 */
const SPEEDVIEW_NAME = '程序速览.md'

/** 早前试过的带 .plc 后缀的旧名：解一次顺手清掉，免留两份。 */
const LEGACY_SPEEDVIEW_NAME = '程序速览.plc.md'

/** 可缩放看图页文件名。 */
const SPEEDVIEW_HTML = '程序速览.html'

/** 扫工程文件时不进入的目录。 */
const SKIP_SCAN = new Set(['node_modules', '.git', DECODE_ROOT, '_中间文件', '_过程产物', 'AA资料库', '__pycache__', 'extracted', 'pous'])

/** 候选工程文件上限与扫描深度。 */
const MAX_CANDIDATES = 300
const MAX_SCAN_DEPTH = 3

/** 候选清单缓存时长（毫秒）。 */
const CANDIDATE_TTL_MS = 30_000

/** root → { at, list } */
const candidateCache = new Map()

/** 会话 → 最近一次「真正用到程序」时已就绪的速览。只通知客户端，不触发解码。 */
const speedViewNotices = new Map()

/**
 * 记一条速览就绪通知：工具刚用过某个工程，且它的速览已经存在、不比工程旧。
 * 只读；速览不存在或已过期就什么都不做，绝不为了通知去解码。
 * @param {object | undefined} agent - 当前执行的 Agent。
 * @param {string} projectPath - 工程文件绝对路径。
 * @returns {void}
 */
export function notifySpeedView(agent, projectPath) {
  const sessionId = agent?.session?.id ?? agent?.id
  const root = agent?.session?.header?.cwd
  if (typeof projectPath !== 'string' || projectPath === '') return
  if (typeof sessionId !== 'string' || sessionId === '') return
  if (typeof root !== 'string' || root === '') return
  const abs = resolve(projectPath)
  const rel = relativeTo(root, abs)
  if (rel === abs || rel.startsWith('..') || isAbsolute(rel)) return
  const speedFile = join(archiveDirOf(abs, root).out, SPEEDVIEW_NAME)
  try {
    if (!statSync(speedFile).isFile()) return
    const stamp = statSync(speedFile).mtimeMs
    if (stamp < statSync(abs).mtimeMs) return
    speedViewNotices.set(sessionId, {
      root,
      rel,
      speedView: relativeTo(root, speedFile),
      stamp: Math.round(stamp),
    })
  } catch (_missing) {
    /* 速览不在了或读不到时间：不通知 */
  }
}

/** 单次响应最多带多少行正文（再多的程序正文也没人一眼看完）。 */
const MAX_ROWS = 6000

/**
 * 只接受本机请求：路由挂在 127.0.0.1 上也只回本机。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {boolean} 是否本机来源。
 */
function isLocal(req) {
  const addr = (req.socket && req.socket.remoteAddress) || ''
  return addr === '' || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/**
 * 回一份 JSON。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} code - 状态码。
 * @param {unknown} value - 内容。
 * @returns {void}
 */
function sendJson(res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 从根上下文里按需取服务（不到用的时候不去碰，免得加载顺序把插件卡住）。
 * @param {object} ctx - 插件上下文。
 * @param {string} name - 服务名。
 * @returns {any} 服务或 undefined。
 */
function service(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  } catch (_missing) {
    return undefined
  }
}

/**
 * 解析这个会话的工作区目录：会话记录里的目录优先，其次部署默认目录。
 * @param {object} ctx - 插件上下文。
 * @param {string} sessionId - 会话 id（客户端从槽位注入里拿到的那个）。
 * @returns {string | undefined} 绝对路径。
 */
function workspaceOf(ctx, sessionId) {
  const wd = service(ctx, 'workingDirectory')
  const sessions = service(ctx, 'sessions')
  if (wd !== undefined && sessions !== undefined && typeof sessions.get === 'function' && typeof sessionId === 'string' && sessionId !== '') {
    try {
      const session = sessions.get(sessionId)
      if (session !== undefined && session !== null) {
        const dir = wd.get(session)
        if (typeof dir === 'string' && dir !== '') return dir
      }
    } catch (_unavailable) {
      /* 掉到默认目录 */
    }
  }
  if (wd !== undefined && typeof wd.defaultDirectory === 'string' && wd.defaultDirectory !== '') return wd.defaultDirectory
  return undefined
}

/**
 * 把绝对路径收成工作区内的相对路径（写入响应里给人看）。
 * @param {string} root - 工作区根。
 * @param {string | undefined} path - 绝对路径。
 * @returns {string | null} 相对路径或 null。
 */
function label(root, path) {
  if (typeof path !== 'string' || path === '') return null
  return relativeTo(root, path)
}

/**
 * 工程清单。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleProjects(ctx, url, res) {
  const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
  if (root === undefined) {
    sendJson(res, 200, { ok: true, root: null, rootLabel: null, stamp: 0, projects: [], reason: '没有可用的工作区目录' })
    return
  }
  const scan = scanWorkspace(root, archiveRootOf(root))
  sendJson(res, 200, {
    ok: true,
    root,
    rootLabel: root,
    stamp: scan.stamp,
    projects: scan.projects.map(project => ({
      id: project.id,
      name: project.name,
      time: Math.round(project.time),
      decodeRoot: label(root, project.dir),
    })),
  })
}

/**
 * 某工程的单元骨架。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleProject(ctx, url, res) {
  const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
  if (root === undefined) {
    sendJson(res, 404, { ok: false, error: '没有可用的工作区目录' })
    return
  }
  const scan = scanWorkspace(root, archiveRootOf(root))
  const project = findProject(scan, url.searchParams.get('id') || '')
  if (project === undefined) {
    sendJson(res, 404, { ok: false, error: '工作区里没有这个工程的解码产物' })
    return
  }
  const { units, program } = projectUnits(project)
  sendJson(res, 200, {
    ok: true,
    id: project.id,
    name: project.name,
    time: Math.round(project.time),
    decodeLabel: label(root, project.run),
    units: units.map(unit => ({
      name: unit.name,
      lad: unit.lad,
      file: unit.file,
      nets: unit.nets,
    })),
    tree: projectTree(project.run, units, program),
  })
}

/**
 * 某单元的正文。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleUnit(ctx, url, res) {
  const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
  if (root === undefined) {
    sendJson(res, 404, { ok: false, error: '没有可用的工作区目录' })
    return
  }
  const scan = scanWorkspace(root, archiveRootOf(root))
  const project = findProject(scan, url.searchParams.get('id') || '')
  if (project === undefined) {
    sendJson(res, 404, { ok: false, error: '工作区里没有这个工程的解码产物' })
    return
  }
  const { units, program } = projectUnits(project)
  const unitName = url.searchParams.get('unit') || ''
  const unit = units.find(entry => entry.name === unitName)
  if (unit === undefined) {
    sendJson(res, 404, { ok: false, error: '这个工程里没有该块' })
    return
  }
  // 不传 net（或传空）＝整块 / 整个 POU；传了就必须是这个块里真的存在的网络号。
  const netRaw = url.searchParams.get('net')
  let net = null
  if (netRaw !== null && netRaw !== '') {
    const parsed = Number(netRaw)
    if (!Number.isInteger(parsed) || !unit.nets.includes(parsed)) {
      sendJson(res, 404, { ok: false, error: '这个块里没有该网络' })
      return
    }
    net = parsed
  }

  const now = programLines(program, unit.name, net)

  let lines = now.lines
  let truncated = false
  if (lines.length > MAX_ROWS) {
    lines = lines.slice(0, MAX_ROWS)
    truncated = true
  }

  const title = net === null ? unit.name : `${unit.name} · Network ${net}`
  const source = unit.file && !unit.lad ? 'pous' : '程序.lad'

  sendJson(res, 200, {
    ok: true,
    id: project.id,
    unit: unit.name,
    net,
    title,
    source,
    decodeLabel: label(root, project.run),
    decodeTime: Math.round(project.time),
    lines,
    truncated,
  })
}

/** PowerShell 单引号引用（路径带空格、中文、单引号都安全）。 */
function psq(text) {
  return `'${String(text).replace(/'/g, "''")}'`
}

/**
 * 扫工作区里的工程文件（限深度与数量，按修改时间倒序）。
 * @param {string} root - 工作区绝对路径。
 * @returns {Array<{ rel: string, name: string, time: number }>} 候选清单。
 */
function scanCandidates(root) {
  const cached = candidateCache.get(root)
  if (cached !== undefined && Date.now() - cached.at < CANDIDATE_TTL_MS) return cached.list
  const out = []
  const walk = (dir, depth) => {
    if (out.length >= MAX_CANDIDATES || depth > MAX_SCAN_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_missing) {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_CANDIDATES) return
      const name = entry.name
      if (name.startsWith('.') || SKIP_SCAN.has(name)) continue
      const full = join(dir, name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      const lower = name.toLowerCase()
      if (!entry.isFile() || !(lower.endsWith('.project') || lower.endsWith('.dvp'))) continue
      let time = 0
      try {
        time = statSync(full).mtimeMs
      } catch (_gone) {
        time = 0
      }
      out.push({ rel: relativeTo(root, full), name, time: Math.round(time) })
    }
  }
  walk(root, 0)
  out.sort((a, b) => b.time - a.time)
  candidateCache.set(root, { at: Date.now(), list: out })
  return out
}

/**
 * 解码产物的归档目录，规则与解码工具一致：
 * 默认「解码归档\<平台>\<项目文件夹名>」；同一文件夹里有多个工程文件时用「文件夹名_文件名」。
 * @param {string} projectPath - 工程文件绝对路径。
 * @param {string} root - 工作区绝对路径。
 * @returns {{ name: string, out: string }} 目录名与绝对路径。
 */
function archiveDirOf(projectPath, root) {
  const dir = dirname(projectPath)
  const stem = basename(projectPath, extname(projectPath))
  const folder = basename(dir)
  let name = folder || stem
  try {
    const siblings = readdirSync(dir).filter(entry => /\.(smart|smartlib|dvp|project)$/i.test(entry))
    if (siblings.length > 1) name = `${folder}_${stem}`
  } catch (_missing) {
    /* 读不到目录就退回文件名 */
  }
  return { name, out: join(archiveRootOf(root), platformOf(projectPath), name) }
}

/**
 * 跑一次解码：用宿主的 shell 服务跑 python（与解码工具同一套脚本）。
 * @param {object} ctx - 插件上下文。
 * @param {string} projectPath - 工程文件绝对路径。
 * @param {string} outDir - 产物目录。
 * @returns {Promise<{ ok: boolean, text: string }>} 结果与输出。
 */
async function runDecode(ctx, projectPath, outDir, isDvp = false, root = '') {
  const shell = service(ctx, 'shell')
  if (shell === undefined || typeof shell.execute !== 'function' || typeof shell.resolve !== 'function') {
    return { ok: false, text: '宿主没有 shell 服务，这一页解不了码' }
  }
  const py = await pythonInvocation(ctx)
  if (!py.ok) return { ok: false, text: py.text }
  const midEnv = root ? `$env:PLCDECODE_MIDDLE_DIR=${psq(join(root, '_中间文件'))}; ` : ''
  const command = isDvp
    ? `$env:PYTHONIOENCODING='utf-8'; $env:PYTHONDONTWRITEBYTECODE='1'; ${midEnv}& ${py.inv} -B ${psq(DVP_DECODE)} ${psq(projectPath)} -o ${psq(outDir)}`
    : `$env:PYTHONIOENCODING='utf-8'; $env:PYTHONDONTWRITEBYTECODE='1'; ${midEnv}& ${py.inv} -B ${psq(DECODE_SCRIPT)} ${psq(projectPath)} ${psq(outDir)}`
  let spec
  try {
    spec = shell.resolve({ command, workdir: dirname(projectPath), timeoutMs: 180_000 })
  } catch (error) {
    return { ok: false, text: String((error && error.message) || error) }
  }
  const handle = await shell.execute(spec)
  const result = await handle.result()
  const stdout = result.stdout && typeof result.stdout.text === 'string' ? result.stdout.text.trim() : ''
  const stderr = result.stderr && typeof result.stderr.text === 'string' ? result.stderr.text.trim() : ''
  if (result.exitCode !== 0) {
    const detail = [stderr, stdout].filter(Boolean).join('\n')
    return { ok: false, text: `解码失败（退出码 ${result.exitCode}${result.timedOut ? '，超时' : ''}）\n${detail || '(无输出)'}` }
  }
  return { ok: true, text: stdout }
}

/** 跑一条命令拿 stdout（与解码同一套 shell 服务）。 */
async function runShell(ctx, command, workdir) {
  const shell = service(ctx, 'shell')
  if (shell === undefined || typeof shell.execute !== 'function' || typeof shell.resolve !== 'function') {
    return { ok: false, text: '宿主没有 shell 服务' }
  }
  let spec
  try {
    spec = shell.resolve({ command, workdir, timeoutMs: 180_000 })
  } catch (error) {
    return { ok: false, text: String((error && error.message) || error) }
  }
  const handle = await shell.execute(spec)
  const result = await handle.result()
  const stdout = result.stdout && typeof result.stdout.text === 'string' ? result.stdout.text : ''
  const stderr = result.stderr && typeof result.stderr.text === 'string' ? result.stderr.text.trim() : ''
  if (result.exitCode !== 0) {
    const detail = [stderr, stdout.trim()].filter(Boolean).join('\n')
    return { ok: false, text: `${detail || '无输出'}（退出码 ${result.exitCode}${result.timedOut ? '，超时' : ''}）` }
  }
  return { ok: true, text: stdout }
}

/**
 * 台达工程解码完成后，顺手把「程序速览.plc.md」生成出来：
 * 网络明细 → 文字梯形图排版器，批注取解码报告里的设备注释。
 * @param {object} ctx - 插件上下文。
 * @param {string} projectPath - .dvp 绝对路径。
 * @param {string} outDir - 解码产物目录。
 * @returns {Promise<{ ok: boolean, text: string }>} 结果。
 */
export async function buildSpeedView(ctx, projectPath, outDir, root = '') {
  const workdir = dirname(projectPath)
  const py = await pythonInvocation(ctx)
  if (!py.ok) return { ok: false, text: py.text }
  const midEnv = root ? `$env:PLCDECODE_MIDDLE_DIR=${psq(join(root, '_中间文件'))}; ` : ''
  const nets = await runShell(ctx, `$env:PYTHONIOENCODING='utf-8'; $env:PYTHONDONTWRITEBYTECODE='1'; ${midEnv}& ${py.inv} -B ${psq(DVP_TOOLS)} nets ${psq(projectPath)}`, workdir)
  if (!nets.ok) return { ok: false, text: `网络明细失败（DVP 网络明细脚本）：${nets.text}` }

  const netsFile = join(outDir, '.nets.tmp.md')
  writeFileSync(netsFile, nets.text, 'utf8')

  // 设备注释：解码报告那一节，形如「  X3 = 急停」
  const notesFile = join(outDir, '.notes.tmp.tsv')
  let notes = ''
  try {
    const report = readFileSync(join(outDir, '解码报告.md'), 'utf8')
    const rows = []
    for (const line of report.split(/\r?\n/)) {
      const m = /^\s{2}([A-Z]\d+)\s*=\s*(.+)$/.exec(line)
      if (m !== null) rows.push(`${m[1]}\t${m[2].trim()}`)
      if (rows.length > 4000) break
    }
    notes = rows.join('\n')
  } catch (_noReport) {
    notes = ''
  }
  writeFileSync(notesFile, notes, 'utf8')

  // 段名可选：工程目录里放 段名.tsv（段号<TAB>段名）就用。
  // 缺表时写一份空表、传它的路径——早先传 `""` 当占位，空参数经过 shell 会被吞掉，
  // 后面的注释参数整体前移一位，速览就只剩空批注。
  const titlesFile = join(outDir, '段名.tsv')
  let titlesTemp = ''
  let titlesArg = ''
  if (existsSync(titlesFile)) {
    titlesArg = psq(titlesFile)
  } else {
    titlesTemp = join(outDir, '.titles.tmp.tsv')
    writeFileSync(titlesTemp, '', 'utf8')
    titlesArg = psq(titlesTemp)
  }
  const outFile = join(outDir, SPEEDVIEW_NAME)
  const command = `& ${psq(process.execPath)} ${psq(DVP_SPEEDVIEW)} ${psq(netsFile)} ${psq(outFile)} ${titlesArg} ${psq(notesFile)}`
  const built = await runShell(ctx, command, workdir)
  try {
    rmSync(netsFile, { force: true })
    rmSync(notesFile, { force: true })
    if (titlesTemp !== '') rmSync(titlesTemp, { force: true })
  } catch (_cleanup) {
    /* 临时文件删不掉不影响结果 */
  }
  if (!built.ok) return { ok: false, text: `速览生成失败：${built.text}` }
  // 同一批网络明细再压一份给模型先读的速读层；失败不回滚速览。
  let quick
  try {
    quick = buildQuickRead(nets.text, notes, outDir, projectPath)
  } catch (error) {
    quick = { ok: false, text: String((error && error.message) || error) }
  }
  return { ok: true, text: built.text.trim(), quick }
}

/**
 * 雷赛 / CoDeSys 工程解码完成后，把 pous 里的 ST 源码拼成一份「程序速览.plc.md」。
 * 文件名与台达那份一致，右侧栏那一页读的是同一个文件。
 * @param {string} outDir - 解码产物目录。
 * @param {string} projectPath - 工程文件绝对路径（标题用）。
 * @returns {{ ok: boolean, text: string }} 结果。
 */
export function buildCodesysSpeedView(outDir, projectPath) {
  const pousDir = join(outDir, 'pous')
  let names = []
  try {
    names = readdirSync(pousDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.txt'))
      .map(entry => entry.name)
  } catch (_missing) {
    return { ok: false, text: '解码产物里没有 pous 目录，速览没得拼' }
  }
  if (names.length === 0) return { ok: false, text: 'pous 里没有 .txt，速览没得拼' }
  names.sort((x, y) => x.localeCompare(y, 'zh', { numeric: true }))

  const rows = []
  const blocks = []
  for (const name of names) {
    let body = ''
    let lines = 0
    try {
      body = readFileSync(join(pousDir, name), 'utf8').replace(/\r\n/g, '\n')
    } catch (_gone) {
      continue
    }
    const unit = name.slice(0, -4)
    lines = body.split('\n').length
    rows.push(`| ${rows.length + 1} | ${unit} | ${lines} |`)
    blocks.push(`### ${rows.length}. ${unit}\n\n\`\`\`st\n${body.replace(/\n+$/, '')}\n\`\`\``)
  }
  if (blocks.length === 0) return { ok: false, text: 'pous 的正文全读不到，速览没得拼' }

  const parts = [
    `# ${basename(projectPath)} 程序速览`,
    '',
    `- 块数: ${blocks.length}（正文照搬 pous 里的 ST 源码，变量声明在每块开头）`,
    '',
    '## 块清单',
    '',
    '| # | 块 | 行 |',
    '|---|---|---|',
    ...rows,
    '',
  ]

  // 对象树有就附上：它说明块挂在谁下面，速览里用得着。
  try {
    const treeText = readFileSync(join(outDir, '项目树.md'), 'utf8').replace(/\r\n/g, '\n')
    const treeBody = treeText.split('\n')
      .filter(line => !/^#\s*项目树/.test(line.trim()) && !/^来源[:：]/.test(line.trim()))
      .join('\n').trim()
    if (treeBody !== '') parts.push('## 对象树', '', '```', treeBody, '```', '')
  } catch (_noTree) {
    /* 没有对象树不影响正文 */
  }

  parts.push('## 正文', '', blocks.join('\n\n'), '')
  const target = join(outDir, SPEEDVIEW_NAME)
  writeFileSync(target, parts.join('\n'), 'utf8')
  return { ok: true, text: target }
}

/**
 * 西门子 S7-200 SMART：把解码产物里的「程序.lad」拼成同一份程序速览。
 * 2026-12-10 用户裁决：速览只限台达与雷赛，西门子暂不做——函数保留，等他要时接回去。
 * @param {string} outDir - 解码产物目录。
 * @param {string} projectPath - 工程文件绝对路径（标题用）。
 * @returns {{ ok: boolean, text: string }} 结果。
 */
export function buildSmartSpeedView(outDir, projectPath) {
  let source = ''
  try {
    source = readFileSync(join(outDir, '程序.lad'), 'utf8').replace(/\r\n/g, '\n')
  } catch (_missing) {
    return { ok: false, text: '解码产物里没有 程序.lad，先用解码工具解一次再打开' }
  }
  /** 块名 → 该块正文行 */
  const blocks = new Map()
  let current = null
  for (const line of source.split('\n')) {
    const head = /^##\s+(.+?)\s*$/.exec(line)
    if (head !== null) {
      current = head[1]
      if (!blocks.has(current)) blocks.set(current, [])
      continue
    }
    if (current === null || /^#\s/.test(line)) continue
    blocks.get(current).push(line)
  }
  const names = [...blocks.keys()]
  if (names.length === 0) return { ok: false, text: '程序.lad 里没有块，速览没得拼' }

  const rows = []
  const body = []
  for (const name of names) {
    const lines = blocks.get(name)
    const nets = lines.filter(line => /^Network\s+\d+/.test(line.trim())).length
    rows.push(`| ${rows.length + 1} | ${name} | ${nets} | ${lines.length} |`)
    const text = lines.join('\n').replace(/\n+$/, '')
    body.push(`### ${name}\n\n\`\`\`lad\n${text === '' ? '(空块)' : text}\n\`\`\``)
  }

  const parts = [
    `# ${basename(projectPath)} 程序速览`,
    '',
    `- 块数: ${names.length}（正文照搬解码产物的程序.lad：按原生 LAD 单元还原的文字梯形图，网络号＝工程编号）`,
    '',
    '## 块清单',
    '',
    '| # | 块 | 网络 | 行 |',
    '|---|---|---|---|',
    ...rows,
    '',
    '## 正文',
    '',
    body.join('\n\n'),
    '',
  ]
  const target = join(outDir, SPEEDVIEW_NAME)
  writeFileSync(target, parts.join('\n'), 'utf8')
  return { ok: true, text: target }
}

/**
 * 直出解码产物里的文件：HTML 给 iframe 看，其他给文本链接看。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleDoc(ctx, url, res) {
  const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
  if (root === undefined) {
    sendJson(res, 404, { ok: false, error: '没有可用的工作区目录' })
    return
  }
  const rel = url.searchParams.get('path') || ''
  const abs = resolve(root, rel)
  const inside = relative(root, abs)
  if (inside.startsWith('..') || isAbsolute(inside)) {
    sendJson(res, 403, { ok: false, error: '只允许读工作区内的文件' })
    return
  }
  try {
    if (!statSync(abs).isFile()) throw new Error('not file')
    const body = readFileSync(abs, 'utf8')
    const isHtml = abs.toLowerCase().endsWith('.html')
    res.writeHead(200, {
      'content-type': isHtml ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body, 'utf8'),
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch (_missing) {
    sendJson(res, 404, { ok: false, error: '文件不在了' })
  }
}

/**
 * 可解码的工程文件清单。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleCandidates(ctx, url, res) {
  const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
  if (root === undefined) {
    sendJson(res, 200, { ok: true, candidates: [], reason: '没有可用的工作区目录' })
    return
  }
  sendJson(res, 200, { ok: true, candidates: scanCandidates(root) })
}

/**
 * 本会话是否有一条刚由工具用过、且速览已就绪的工程。
 * 不扫描、不解码；只读上一段工具执行留下的通知，并复核文件仍在。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleAutoOpen(ctx, url, res) {
  const sessionId = url.searchParams.get('sessionId') || ''
  const root = workspaceOf(ctx, sessionId)
  if (root === undefined || sessionId === '') {
    sendJson(res, 200, { ok: true, item: null })
    return
  }
  const notice = speedViewNotices.get(sessionId)
  if (notice === undefined || notice.root !== root) {
    sendJson(res, 200, { ok: true, item: null })
    return
  }
  try {
    if (!statSync(join(root, notice.speedView)).isFile()) {
      speedViewNotices.delete(sessionId)
      sendJson(res, 200, { ok: true, item: null })
      return
    }
    if (statSync(join(root, notice.speedView)).mtimeMs < statSync(join(root, notice.rel)).mtimeMs) {
      speedViewNotices.delete(sessionId)
      sendJson(res, 200, { ok: true, item: null })
      return
    }
  } catch (_missing) {
    speedViewNotices.delete(sessionId)
    sendJson(res, 200, { ok: true, item: null })
    return
  }
  sendJson(res, 200, { ok: true, item: notice })
}

/**
 * 现场解码一个工程文件。
 * @param {object} ctx - 插件上下文。
 * @param {URL} url - 请求 URL。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @returns {void}
 */
function handleDecode(ctx, url, res) {
  const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
  if (root === undefined) {
    sendJson(res, 404, { ok: false, error: '没有可用的工作区目录' })
    return
  }
  const rel = url.searchParams.get('path') || ''
  const abs = url.searchParams.get('abs') || ''
  const projectPath = abs !== '' ? resolve(abs) : resolve(root, rel)
  const inside = relative(root, projectPath)
  // 速览只限台达与雷赛（2026-12-10 用户裁决）：西门子 SMART 不接进来，保持原有的工程树与正文页。
  const lowerPath = projectPath.toLowerCase()
  const isDvp = lowerPath.endsWith('.dvp')
  if (inside.startsWith('..') || isAbsolute(inside) || !(lowerPath.endsWith('.project') || isDvp)) {
    sendJson(res, 403, { ok: false, error: '只接受工作区里的 .project / .dvp' })
    return
  }
  try {
    if (!statSync(projectPath).isFile()) throw new Error('not file')
  } catch (_missing) {
    sendJson(res, 404, { ok: false, error: '工程文件不在了' })
    return
  }
  const target = archiveDirOf(projectPath, root)
  try {
    mkdirSync(target.out, { recursive: true })
  } catch (_failed) {
    /* 留给解码脚本报 */
  }
  // 已经解过、速览不比工程旧：直接用现成的，打开文件时立刻能看。
  const speedFile = join(target.out, SPEEDVIEW_NAME)
  const force = url.searchParams.get('force') === '1'
  // 自动打开页签时只允许复用现成速览；没有就退出，绝不借这条路由触发解码。
  const reuseOnly = url.searchParams.get('reuse') === '1'
  if (!force && existsSync(speedFile)) {
    try {
      if (statSync(speedFile).mtimeMs >= statSync(projectPath).mtimeMs) {
        sendJson(res, 200, {
          ok: true,
          id: target.name,
          outLabel: relativeTo(root, target.out),
          speedView: relativeTo(root, speedFile),
          reused: true,
          log: '',
        })
        return
      }
    } catch (_stale) {
      /* 读不到时间就当没解过，走解码 */
    }
  }
  if (reuseOnly) {
    sendJson(res, 200, { ok: false, error: '速览还没生成；自动打开不会触发解码', reused: false })
    return
  }
  runDecode(ctx, projectPath, target.out, isDvp, root).then(async (result) => {
    if (!result.ok) {
      sendJson(res, 500, { ok: false, error: result.text })
      return
    }
    // 解码完顺手把速览生成出来：台达走段／网络排版，雷赛把 pous 的 ST 拼成同一份文件。
    const built = isDvp
      ? await buildSpeedView(ctx, projectPath, target.out, root)
      : buildCodesysSpeedView(target.out, projectPath)
    if (!built.ok) {
      sendJson(res, 500, { ok: false, error: built.text })
      return
    }
    const speed = relativeTo(root, speedFile)
    try {
      rmSync(join(target.out, LEGACY_SPEEDVIEW_NAME), { force: true })
    } catch (_legacy) {
      /* 删不掉旧名不影响结果 */
    }
    invalidateScan(root)
    candidateCache.delete(root)
    const quick = isDvp ? built.quick : buildCodesysQuickRead(target.out, projectPath)
    const quickOk = quick !== undefined && quick.ok === true
    sendJson(res, 200, {
      ok: true,
      id: target.name,
      outLabel: relativeTo(root, target.out),
      speedView: speed,
      quickRead: quickOk ? relativeTo(root, join(target.out, QUICKREAD_NAME)) : null,
      addressIndex: quickOk ? relativeTo(root, join(target.out, ADDRESS_INDEX_NAME)) : null,
      quickReadError: quickOk ? null : (quick && quick.text) || null,
      log: result.text,
    })
  }).catch((error) => {
    sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
  })
}

/**
 * 宿主插件体：把只读路由与「选工程解码」入口挂到 webServer 上。
 * @param {object} ctx - 插件上下文。
 * @returns {void}
 */
export function apply(ctx, cfg = {}, opts = {}) {
  if (typeof cfg.archiveDir === 'string' && cfg.archiveDir.trim()) ARCHIVE_ROOT = cfg.archiveDir.trim()
  if (typeof opts.resolvePython === 'function') pythonResolver = opts.resolvePython
  /**
   * 在指定上下文上挂路由（生命周期跟着那个上下文）。
   * @param {object} scoped - 持有 webServer 的上下文。
   * @param {object} webServer - web 承载服务。
   * @returns {void}
   */
  const attach = (scoped, webServer) => {
    /**
     * 挂一条路由：本机来源、方法校验、异常转 JSON。
     * @param {string} path - 路由路径。
     * @param {(url: URL, res: object) => void} handle - 处理函数。
     * @param {string} labelText - 注销时的标签。
     * @param {string[]} [methods] - 允许的方法，缺省只 GET。
     * @returns {void}
     */
    const route = (path, handle, labelText, methods) => {
      const allowed = Array.isArray(methods) && methods.length > 0 ? methods : ['GET']
      scoped.effect(() => webServer.register({
        kind: 'exact',
        path,
        handler: (req, res) => {
          if (!isLocal(req)) {
            sendJson(res, 403, { ok: false, error: '只接受本机请求' })
            return
          }
          if (!allowed.includes(req.method)) {
            sendJson(res, 405, { ok: false, error: `只支持 ${allowed.join('/')}` })
            return
          }
          let url
          try {
            url = new URL(req.url || '/', 'http://localhost')
          } catch (_bad) {
            sendJson(res, 400, { ok: false, error: '请求地址不合法' })
            return
          }
          try {
            handle(url, res)
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
          }
        },
      }), labelText)
    }
    route(`${API_PREFIX}/projects`, (url, res) => handleProjects(ctx, url, res), 'plc-diff-view: projects route')
    route(`${API_PREFIX}/project`, (url, res) => handleProject(ctx, url, res), 'plc-diff-view: project route')
    route(`${API_PREFIX}/unit`, (url, res) => handleUnit(ctx, url, res), 'plc-diff-view: unit route')
    route(`${API_PREFIX}/candidates`, (url, res) => handleCandidates(ctx, url, res), 'plc-diff-view: candidates route')
    route(`${API_PREFIX}/auto-open`, (url, res) => handleAutoOpen(ctx, url, res), 'plc-diff-view: auto-open route')
    route(`${API_PREFIX}/doc`, (url, res) => handleDoc(ctx, url, res), 'plc-diff-view: doc route')
    route(`${API_PREFIX}/decode`, (url, res) => handleDecode(ctx, url, res), 'plc-diff-view: decode route', ['POST'])
    route(`${API_PREFIX}/probe`, (url, res) => {
      const root = workspaceOf(ctx, url.searchParams.get('sessionId') || '')
      if (root === undefined) {
        sendJson(res, 200, { ok: false, error: '没有可用的工作区目录' })
        return
      }
      try {
        mkdirSync(join(root, '_中间文件'), { recursive: true })
        writeFileSync(join(root, '_中间文件', 'plc-adopt.log'), `${new Date().toISOString()} ${url.searchParams.get('msg') || ''}\n`, { flag: 'a' })
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String((error && error.message) || error) })
      }
    }, 'plc-diff-view: probe route', ['GET'])
  }

  const direct = service(ctx, 'webServer')
  if (direct !== undefined && typeof direct.register === 'function') {
    attach(ctx, direct)
    return
  }
  // 非 web 组合里没有 webServer 也不该拦加载：等它出现再挂。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => {
      const webServer = typeof scoped.get === 'function' ? scoped.get('webServer') : scoped.webServer
      if (webServer === undefined || typeof webServer.register !== 'function') return
      attach(scoped, webServer)
    })
  }
}
