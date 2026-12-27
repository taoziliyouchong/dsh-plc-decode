/**
 * PLC 工程文件解码插件（DeepSeek Harness / Cordis）
 *
 * 一个入口承载多品牌 PLC 工程文件的解码与分析：
 *   - `.project`（PK 头）→ CoDeSys / LeadSysStudio：read_project.py（ST 源码 + 报告 + 静态校验）
 *   - `.dvp`（57 01 01 00 头）→ 台达 WPLSoft / ISPSoft：dvp_decode.py（结构 / 注释 / 指令表）
 *   - `.smart`（SH3 头）→ 西门子 S7-200 SMART 工程：内嵌解码器（块 / 符号表 / 指令 + 操作数）
 *   - `.smartlib`（DEM 头）→ 西门子 SMART 库：内嵌解码器（库变量 + 注释流）
 *   - `.cxp`（PKWARE DCL 压缩流）/ `.cxt`（原生文本）→ 欧姆龙 CX-Programmer：内嵌解码器（DCL 解压 + 原生文本解析 → 报告 / 速读 / 变量表 / 指令表 / 记录）
 *   - 新旧工程对比（.project 或已解码目录）→ 逻辑变化报告（区分真实变化与保存噪音）
 *
 * 实现策略：
 *   - codesys / dvp 用插件自带的 Python 脚本（assets/codesys-tools/），只依赖标准库
 *   - smart 用内嵌 Node 解码器：块级指令、操作数流、用户 + 系统符号表
 *   - 欧姆龙用内嵌 Node 解码器：PKWARE DCL 解压 + CX-Programmer 原生文本解析
 *   - 工程版本对比用纯函数 compareDecodedDirs
 *
 * 默认只读：解码与体检都不改动工程文件。修改侧只给格式、判据与改后体检（写文件由使用者自己执行，
 * 改前自留备份）；解码产物默认写入工作区 `解码归档/<平台层>/<工程名>/`。
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, readdirSync, rmSync, statSync, renameSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import z from '@deepseek-ai/schemastery'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import { writeSmartPack, writeSourcePack } from './assets/decode-pack.mjs'
import { semanticDiff } from './assets/semantic-diff.mjs'
import { loadSmartAnalysis, smartTrace, smartScanCheck, smartSemanticSummary } from './assets/smart-analysis.mjs'
import { analyzeSmartNativeRw } from './assets/smart-native-lad.mjs'
import { registerHmi } from './hmi.js'
import { apply as applyLadder, maybeLadderHint } from './ladder.js'
import { apply as applyView, buildCodesysSpeedView, buildSmartSpeedView, buildSpeedView, notifySpeedView } from './view/index.js'
import { buildCodesysQuickRead, buildSmartQuickRead } from './assets/dvp-quickread.mjs'
import { registerSmartEdit } from './assets/siemens-smart-edit.mjs'
import { platformOf, archiveDirFor, writeSourceRecord, isArchiveFreshForSource } from './assets/platform.mjs'
import { detectOmronProject, decodeOmronProject } from './assets/omron/omron-decode.mjs'
import { applyHmiI18n } from './assets/hmi-i18n-edit.mjs'
import { applyHmiAutoresize } from './assets/hmi-autoresize-edit.mjs'

export const name = 'dsh-plc-decode'
export const inject = ['skills', 'tools', 'commands', 'shell', 'sandboxPolicy']

/** 报错尾行：插件出问题时，使用者第一眼看的就是错误文本。 */

/* ---------- 校准表：解不出的字节/功能码 → 名字（$DSH_HOME/plc-calibration.json） ---------- */
const CALIB_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plc-calibration.json')
const CALIB_CMD = 'plc-calibrate'
function readCalib() {
  try { return JSON.parse(readFileSync(CALIB_FILE, 'utf8')) }
  catch (e) {
    if (e && e.code === 'ENOENT') return {}
    try { renameSync(CALIB_FILE, CALIB_FILE + '.corrupt-' + Date.now() + '.bak') } catch { /* 挪不走也绝不拿空表覆盖 */ }
    return {}
  }
}
function writeCalib(obj) {
  const tmp = CALIB_FILE + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  try {
    mkdirSync(dirname(CALIB_FILE), { recursive: true })
    writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    renameSync(tmp, CALIB_FILE)
  } catch { /* 写不进去不影响解码；失败时旧文件保持原样 */ }
}
function calibArgs() { try { if (!existsSync(CALIB_FILE)) writeCalib({}) } catch {} ; return existsSync(CALIB_FILE) ? ['--calib', CALIB_FILE] : [] }
/** 从报告里捞出「没解出来」的字节/功能码（DVP 未识别记录表 + 未定名功能码 ??XX）。 */
function collectUnknowns(text) {
  const out = []
  const seen = new Set()
  for (const m of text.matchAll(/^\s*×(\d+)\s+([0-9a-f]{2}(?: [0-9a-f]{2})+)\s+首见/mg)) {
    if (seen.has(m[2])) continue
    seen.add(m[2]); out.push({ key: m[2], count: Number(m[1]) })
  }
  for (const m of text.matchAll(/\?\?([0-9A-F]{2})/g)) {
    const k = 'cmd:' + m[1]
    if (seen.has(k)) continue
    seen.add(k); out.push({ key: k, count: 1 })
  }
  return out
}
/** 解码后追加「要照片 + 记校准」的提示，并把待补项写进校准表。 */
function calibrationHint(format, reportText, source) {
  if (!reportText) return ''
  const un = collectUnknowns(reportText)
  if (!un.length) return ''
  const calib = readCalib()
  const known = calib[format] ?? {}
  calib.__pending = calib.__pending ?? {}
  calib.__pending[format] = calib.__pending[format] ?? {}
  for (const u of un) if (!known[u.key]) calib.__pending[format][u.key] = { count: u.count, source: source ?? '', at: new Date().toISOString() }
  writeCalib(calib)
  const list = un.slice(0, 8).map((u) => '  ×' + u.count + '  ' + u.key).join('\n')
  return '\n\n⚠ 有 ' + un.length + ' 类没解出来（已记进校准表待补）：\n' + list
    + '\n要补：在软件里对这几处截图（梯形图局部或指令表）发我，我按图对账。'
    + '\n记法：/' + CALIB_CMD + ' <格式> "<字节>" "<指令名>" [备注] —— 记下后，下次同样的字节直接出名字。'
}
function reportHint(outd, format, src) {
  try { const f = join(outd, '解码报告.md'); return existsSync(f) ? calibrationHint(format, readFileSync(f, 'utf8'), src) : '' } catch { return '' }
}

const FEEDBACK_HINT = '遇到问题：加 QQ 号 2171960697，或开 Issue https://github.com/taoziliyouchong/dsh-plc-decode/issues'

/** 插件配置（DSH 官方 Config 机制：cordis.patch.yml 里本插件行的 config 传进 apply）。
 *  2026-11-05 加：让装插件的人不改代码就能换解码产物的存放位置。 */
export const Config = z.object({
  archiveDir: z.string().default('解码归档')
    .description('解码产物归档根目录。相对路径按当前会话工作区解析，绝对路径原样使用。默认「解码归档」。'),
  ladder: z.boolean().default(false)
    .description('是否启用梯形图渲染（默认关闭）。开启后可用 ladder-auto / ladder-dvp / ladder-from-stl / ladder-render；也可用 /ladder on 随时切换。'),
  python: z.string().default('')
    .description('可选：Python 解释器路径（python.exe）。不填时依次尝试环境变量 PLCDECODE_PYTHON／DSH_PYTHON、DSH 内置运行时、py -3、PATH 中的 python。'),
  leadsysExe: z.string().default('')
    .description('可选：LeadSys Studio 可执行文件路径。不填时依次尝试环境变量 LEADSYS_STUDIO_EXE、注册表卸载项的 InstallLocation、App Paths／文件关联、Program Files 默认位置。'),
  leadsysProfile: z.string().default('')
    .description('可选：LeadSys Studio profile 名。不填时依次尝试环境变量 LEADSYS_PROFILE、安装目录 Profiles 下第一份 .profile。'),
})

/** 生效中的归档根目录；apply 时由 config.archiveDir 覆盖，未配置即默认值（与旧版行为一致）。 */
let ARCHIVE_ROOT = '解码归档'

/** 归档根目录的绝对路径：绝对路径原样用，相对路径拼会话工作区。 */
function archiveRootPath(base) {
  return isAbsolute(ARCHIVE_ROOT) ? ARCHIVE_ROOT : join(base || process.cwd(), ARCHIVE_ROOT)
}

/** ── Python 解释器发现 ──
 *  顺序：插件配置 python／环境变量 PLCDECODE_PYTHON、DSH_PYTHON → DSH 内置运行时 → py -3 → PATH 的 python。
 *  每个候选先用 -c 自检：退出码非 0 或落在 WindowsApps 占位目录都拒绝；结果按解释器配置在进程内跨会话缓存。 */
let CONFIG_PYTHON = ''
let CONFIG_LEADSYS_EXE = ''
let CONFIG_LEADSYS_PROFILE = ''
const PY_CACHE = new Map()

function pythonCandidates() {
  const list = []
  const seen = new Set()
  const add = (inv, exe, source, explicit, preArgs = []) => {
    const key = (inv + ' ' + preArgs.join(' ')).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    list.push({ inv, exe, source, explicit, preArgs })
  }
  if (CONFIG_PYTHON) add(psq(CONFIG_PYTHON), CONFIG_PYTHON, '插件配置 python', true)
  for (const k of ['PLCDECODE_PYTHON', 'DSH_PYTHON']) {
    const v = String(process.env[k] ?? '').trim()
    if (v) add(psq(v), v, `环境变量 ${k}`, true)
  }
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const rtRoot = join(dshHome, 'dsh-runtimes')
  let rtDirs = []
  try {
    rtDirs = readdirSync(rtRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
  } catch { /* 没有运行时目录 */ }
  rtDirs.sort((a, b) => (a === 'dsh-primary-runtime' ? -1 : b === 'dsh-primary-runtime' ? 1 : a.localeCompare(b)))
  for (const d of rtDirs) {
    const exe = join(rtRoot, d, 'dependencies', 'python', 'python.exe')
    if (existsSync(exe)) add(psq(exe), exe, 'DSH 内置运行时', false)
  }
  add('py', 'py -3', 'py 启动器', false, ['-3'])
  add('python', 'python', 'PATH 中的 python', false)
  return list
}

/** 自检一个候选解释器：能启动、退出码 0，且真实路径不是 WindowsApps 占位。 */
async function probePython(ctx, exec, cand) {
  if (/windowsapps/i.test(cand.exe)) return { ok: false, why: 'WindowsApps 占位解释器（不是真实 Python）' }
  const launcher = [cand.inv, ...cand.preArgs].join(' ')
  const cmd = `$env:PYTHONIOENCODING='utf-8'; & ${launcher} -c "import sys; print(sys.executable)"`
  let res
  try {
    const policy = ctx.sandboxPolicy && exec && exec.agent ? ctx.sandboxPolicy.resolve({ session: exec.agent.session }) : undefined
    res = await shellResult(ctx, ctx.shell.resolve({
      command: cmd,
      workdir: process.cwd(),
      timeoutMs: 20_000,
      ...(policy ? { sandboxPolicy: policy } : {}),
    }))
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : String(error) }
  }
  const out = String(res.stdout?.text ?? '').trim()
  const err = String(res.stderr?.text ?? '').trim()
  if (res.exitCode !== 0) {
    return { ok: false, why: `退出码 ${res.exitCode}${res.timedOut ? '（超时）' : ''}：${err || out || '(无输出)'}` }
  }
  const exe = out.split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
  if (!exe) return { ok: false, why: '自检没有输出解释器路径' }
  if (/windowsapps/i.test(exe)) return { ok: false, why: `自检得到 WindowsApps 占位路径 ${exe}` }
  return { ok: true, exe }
}

/** 本进程可用的 Python 解释器；成功与失败都按解释器配置跨会话缓存，不随新会话重复起 shell 探测。 */
async function resolvePython(ctx, exec) {
  const key = 'process-python'
  const hit = PY_CACHE.get(key)
  if (hit) {
    if (hit.ok) return hit
    throw new Error(hit.message)
  }
  const tried = []
  for (const cand of pythonCandidates()) {
    const r = await probePython(ctx, exec, cand)
    if (r.ok) {
      const ok = { ok: true, inv: [cand.inv, ...cand.preArgs].join(' '), exe: r.exe, source: cand.source }
      PY_CACHE.set(key, ok)
      return ok
    }
    tried.push(`- ${cand.source}（${cand.exe}）：${r.why}`)
    if (cand.explicit) {
      const msg = `Python 解释器不可用：${cand.source} 指定的 ${cand.exe} 自检失败（${r.why}）\n设置方法：改插件配置 python，或改环境变量 PLCDECODE_PYTHON／DSH_PYTHON 指向可用的 python.exe；去掉该设置则自动查找 DSH 内置运行时。`
      PY_CACHE.set(key, { ok: false, message: msg })
      throw new Error(msg)
    }
  }
  const msg = `Python 解释器不可用：没有找到能运行的 Python（依赖 Python 的工具需要它）\n已尝试：\n${tried.join('\n')}\n设置方法：在插件配置里填 python，或设环境变量 PLCDECODE_PYTHON 指向 python.exe。`
  PY_CACHE.set(key, { ok: false, message: msg })
  throw new Error(msg)
}
const TIMEOUT_MS = 300_000
/** 本插件自带的资源目录（smart 连线/网表脚本等） */
const ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'assets')
/** CoDeSys/DVP 解码用 Python 脚本：插件自带，只依赖标准库，不引用外部工程目录。 */
const CODESYS_TOOLS_DIR = join(ASSETS_DIR, 'codesys-tools')
/** 触摸屏 .dpa 修改侧脚本目录。 */
const HMI_TOOLS_DIR = join(ASSETS_DIR, 'diascreen-tools')
/** 台达 .dvp 修改侧脚本目录。 */
const DVP_TOOLS_DIR = join(ASSETS_DIR, 'dvp-tools')
/** 隐藏窗口实开验证脚本目录。 */
const OPEN_CHECK_TOOLS_DIR = join(ASSETS_DIR, 'open-check')

// ───────────────────────── 通用工具 ─────────────────────────

const globalDecoder = new TextDecoder('gb18030')
function gbk(buf) {
  return globalDecoder.decode(buf)
}

/** 校验输出路径：永不等于输入原件（含目录联接/符号链接指向同一文件）；已有输出默认拒写，overwrite=true 才覆盖。 */
function checkEditOutput(inputAbs, outputRaw, overwrite, inputLabel = '输入') {
  const out = resolve(String(outputRaw ?? '').trim())
  const inRp = (() => { try { return realpathSync(inputAbs) } catch { return resolve(inputAbs) } })()
  const outRp = (() => { try { return realpathSync(out) } catch { return out } })()
  if (out.toLowerCase() === resolve(inputAbs).toLowerCase() || outRp.toLowerCase() === inRp.toLowerCase()) {
    throw new Error(`输出路径不能等于${inputLabel}原件（含别名/联接指向同一文件）；工具只写新文件`)
  }
  if (existsSync(out) && !overwrite) {
    throw new Error(`输出文件已存在：${out}\n不想覆盖请换 output 文件名；确认要覆盖同名输出请传 overwrite: true（输入原件仍不会被改）。`)
  }
  return out
}

function psq(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** 实开标记目录：JS 写标记与 Python 读标记统一从同一函数取值，并经 runPy 显式传给子进程环境。 */
function openMarkDir() {
  return process.env.DSH_OPENCHECK_DIR
    || (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'open-check') : join(tmpdir(), 'dsh-opencheck'))
}

function writeOpenMarker(abs, openable) {
  try {
    const sha256 = createHash('sha256').update(readFileSync(abs)).digest('hex')
    const dir = openMarkDir()
    const marker = join(dir, sha256 + '.json')
    if (openable) {
      mkdirSync(dir, { recursive: true })
      const tmp = marker + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
      writeFileSync(tmp, JSON.stringify({
        openable: true,
        sha256,
        checkedAt: new Date().toISOString(),
        method: 'LeadSys projects.open/close on a temporary copy',
      }, null, 2), 'utf8')
      renameSync(tmp, marker)
    } else {
      rmSync(marker, { force: true })
    }
    return { ok: true, path: marker }
  } catch (error) {
    return { ok: false, path: '', error: error instanceof Error ? error.message : String(error) }
  }
}

function timestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * 会话工作区根：优先 agent.session.header.cwd（本会话真正的工作区），取不到才回落进程 cwd。
 */
function sessionBase(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : process.cwd()
}

/** 中间文件临时目录：有会话工作区时放 <工作区>\_中间文件\plc-decode，由调用方用完删除；否则落系统临时目录。 */
function midTempDir(exec, prefix) {
  const ws = exec?.agent?.session?.header?.cwd
  if (typeof ws === 'string' && ws.trim()) {
    const root = join(ws, '_中间文件', 'plc-decode')
    try {
      mkdirSync(root, { recursive: true })
      return mkdtempSync(join(root, prefix))
    } catch { /* 退回系统临时目录 */ }
  }
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 解码产物默认归档目录：<工作区>\解码归档\<项目文件夹名>\
 *  用工程所在文件夹名建目录（不用工程文件名）：不同文件夹里的同名工程文件（如各自的同名 .dvp）不会互相覆盖；
 *  同一文件夹里有多个工程文件时用「文件夹名_文件名」区分。 */
function defaultArchiveDir(file, base) {
  return archiveDirFor(file, archiveRootPath(base))
}

/** 找同源文件的旧归档（记录.json 的 fingerprint.file 同名、大小或时间不同），避免误用过期解码结论。
 *  归档根下有历史平铺目录、平台层下有新目录，两处都扫；读不到/损坏的记录跳过。 */
function findStalePeers(file, base, out, fingerprint) {
  const root = archiveRootPath(base)
  const name = basename(file)
  const scanDirs = [root, join(root, platformOf(file))]
  const hits = []
  const seen = new Set()
  // 不同工程可能都把文件叫「西门子.smart」：先看工程标识（上一级目录名里的长字母数字串）是否出现在归档目录名里；
  // 没有可识别标识时，只认目录名与上一级工程目录名互为包含关系的归档，避免把别的项目报成旧版。
  const parentName = basename(dirname(dirname(file)))
  const tokens = [parentName, basename(dirname(file))].flatMap(s => s.match(/[A-Za-z0-9]{6,}/g) || [])
  const plausible = (d) => {
    const dl = d.toLowerCase()
    if (parentName && dl.length >= 4 && (dl.includes(parentName.toLowerCase()) || parentName.toLowerCase().includes(dl))) return true
    return tokens.some(t => dl.includes(t.toLowerCase()))
  }
  for (const scanDir of scanDirs) {
    let dirs = []
    try { dirs = readdirSync(scanDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { continue }
    for (const d of dirs) {
      if (!plausible(d)) continue
      const dir = join(scanDir, d)
      if (seen.has(resolve(dir)) || resolve(dir) === resolve(out)) continue
      seen.add(resolve(dir))
      const pj = join(dir, '记录.json')
      if (!existsSync(pj)) continue
      try {
        const fp = JSON.parse(readFileSync(pj, 'utf8')).fingerprint
        if (fp && fp.file === name && (fp.size !== fingerprint.size || fp.mtime !== fingerprint.mtime)) {
          hits.push(`${dir}（${fp.size} B / ${fp.mtime}）`)
        }
      } catch { /* 损坏的记录跳过 */ }
    }
  }
  return hits
}

/** 把命令名后的原始输入按 shell 引号规则切成参数（支持带空格路径）。 */
function splitArgs(rawInput) {
  const line = String(rawInput ?? '').trim()
  const args = []
  let cur = ''
  let quote = null
  for (const ch of line) {
    if (quote !== null) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) { args.push(cur); cur = '' }
    } else {
      cur += ch
    }
  }
  if (cur.length > 0) args.push(cur)
  return args
}

/** 0.1.7 起 shell 是「先 execute 拿进程句柄、再 result() 取结果」两步，这里收成一步。 */
async function shellResult(ctx, spec) {
  const handle = await ctx.shell.execute(spec)
  return await handle.result()
}

/** 通过 ctx.shell 前台运行一个 Python 脚本（继承会话沙箱策略 + WinError 5 重试一次）。 */
async function runPy(ctx, script, args, workdir, signal, exec, toolDir = CODESYS_TOOLS_DIR) {
  let py
  try {
    py = await resolvePython(ctx, exec)
  } catch (error) {
    return { ok: false, pyError: true, text: error instanceof Error ? error.message : String(error) }
  }
  const ws = exec?.agent?.session?.header?.cwd
  const midEnv = ws ? `$env:PLCDECODE_MIDDLE_DIR=${psq(join(ws, '_中间文件'))}; ` : ''
  const markEnv = `$env:DSH_OPENCHECK_DIR=${psq(openMarkDir())}; `
  const cmd = `$env:PYTHONIOENCODING='utf-8'; $env:PYTHONDONTWRITEBYTECODE='1'; ${midEnv}${markEnv}& ${py.inv} -B ${psq(join(toolDir, script))} ${args.map(psq).join(' ')}`
  const policy = ctx.sandboxPolicy && exec && exec.agent
    ? ctx.sandboxPolicy.resolve({ session: exec.agent.session })
    : undefined
  const spec = ctx.shell.resolve({
    command: cmd,
    workdir,
    timeoutMs: TIMEOUT_MS,
    ...policy ? { sandboxPolicy: policy } : {},
    ...signal ? { signal } : {},
  })
  let res = await shellResult(ctx, spec)
  if (res.exitCode !== 0 && /PermissionError|WinError 5/.test(`${res.stderr.text} ${res.stdout.text}`)) {
    res = await shellResult(ctx, spec)
  }
  const out = res.stdout.text.trim()
  const err = res.stderr.text.trim()
  if (res.exitCode !== 0) {
    const reason = err || out || '(无输出)'
    const detail = res.timedOut ? '（超时）' : res.aborted ? '（已中止）' : ''
    const permHint = /PermissionError|WinError 5|Access is denied|拒绝访问/i.test(reason)
      ? '\n提示：疑似权限或沙箱写入受限。写到工作区内的解码与改工程需会话权限 workspace-write；若工作区在盘符根目录或非本人创建的文件夹，Windows 沙箱可能无法授予写权限，换到本人工作目录或更高权限会话再试。'
      : ''
    return { ok: false, text: `python 退出码 ${res.exitCode}${detail}（解释器：${py.exe}）\n${reason}${permHint}` }
  }
  return { ok: true, text: out }
}

/** 按绝对路径跑 Python 脚本（HMI 侧复用同一套解释器发现与中间文件约定）；成功返回 stdout，失败抛错。 */
async function runPyAbs(ctx, scriptAbs, argv, workdir, signal, exec) {
  let py
  try {
    py = await resolvePython(ctx, exec)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  const ws = exec?.agent?.session?.header?.cwd
  const midEnv = ws ? `$env:PLCDECODE_MIDDLE_DIR=${psq(join(ws, '_中间文件'))}; ` : ''
  const markEnv = `$env:DSH_OPENCHECK_DIR=${psq(openMarkDir())}; `
  const cmd = `$env:PYTHONIOENCODING='utf-8'; $env:PYTHONDONTWRITEBYTECODE='1'; ${midEnv}${markEnv}& ${py.inv} -B ${psq(scriptAbs)} ${argv.map(psq).join(' ')}`
  const policy = ctx.sandboxPolicy && exec && exec.agent ? ctx.sandboxPolicy.resolve({ session: exec.agent.session }) : undefined
  const spec = ctx.shell.resolve({
    command: cmd,
    workdir,
    timeoutMs: TIMEOUT_MS,
    ...(policy ? { sandboxPolicy: policy } : {}),
    ...(signal ? { signal } : {}),
  })
  const res = await shellResult(ctx, spec)
  const out = String(res.stdout?.text ?? '').trim()
  const err = String(res.stderr?.text ?? '').trim()
  if (res.exitCode !== 0) {
    const reason = err || out || '(无输出)'
    const permHint = /PermissionError|WinError 5|Access is denied|拒绝访问/i.test(reason)
      ? '\n提示：疑似权限或沙箱写入受限。写到工作区内的操作需会话权限 workspace-write；临时目录已优先放工作区 _中间文件，若仍失败请换到本人工作目录或更高权限会话。'
      : ''
    throw new Error(`python 退出码 ${res.exitCode}（解释器：${py.exe}）\n${reason}${permHint}`)
  }
  return out
}

/** 识别工程类型（按文件头 4 字节） */
function identify(file) {
  const raw = readFileSync(file)
  const head = raw.subarray(0, 4)
  if (head.length === 4 && head[0] === 0x50 && head[1] === 0x4B && (head[2] === 0x03 || head[2] === 0x05) && head[3] === 0x04) {
    return { kind: 'project', raw }
  }
  if (head.length === 4 && head[0] === 0x57 && head[1] === 0x01 && head[2] === 0x01 && head[3] === 0x00) {
    return { kind: 'dvp', raw }
  }
  if (head.length === 4 && head[0] === 0x53 && head[1] === 0x48 && head[2] === 0x33 && head[3] === 0x00) {
    return { kind: 'smart', raw }
  }
  if (head.length === 4 && head[0] === 0x44 && head[1] === 0x45 && head[2] === 0x4D && head[3] === 0x00) {
    return { kind: 'smartlib', raw }
  }
  if (head.length === 4 && head[0] === 0x01 && head[1] === 0x0F && head[2] === 0x00 && head[3] === 0x00) {
    return { kind: 'hmismart', raw }
  }
  const omron = detectOmronProject(raw)
  if (omron) return { kind: omron.kind, raw }
  throw new Error(
    `不是可识别的 PLC 工程文件（前 4 字节: ${[...head].map(b => b.toString(16).padStart(2, '0')).join(' ')}）: ${file}\n`
    + '支持五类: .project（CoDeSys V3.5 ZIP 容器）/ .dvp（台达）/ .smart（西门子 SMART 工程）/ .smartlib（西门子库）/ .cxp、.cxt（欧姆龙 CX-Programmer 工程）。\n'
    + '触摸屏工程（.hmismart / .fsprj）不在本插件范围——请用 HMI 解码工具。'
  )
}

// ── HMI 触摸屏工程（.hmismart / .fsprj）不在本插件范围：本插件只处理 .project / .dvp / .smart / .smartlib / .cxp / .cxt。 ──

// ───────────────────────── CodeSys / 台达（Python 脚本） ─────────────────────────

/** 校验 .project/.dvp 工程文件（按文件头），返回 { abs, dir, kind }。 */
function requireProject(proj, usage) {
  if (!proj) throw new Error(usage)
  const abs = resolve(proj)
  if (!existsSync(abs)) throw new Error(`文件不存在: ${proj}`)
  const head = readFileSync(abs).subarray(0, 4)
  const isZip = head.length === 4 && head[0] === 0x50 && head[1] === 0x4B
    && (head[2] === 0x03 || head[2] === 0x05) && head[3] === 0x04
  const isDvp = head.length === 4 && head[0] === 0x57 && head[1] === 0x01
    && head[2] === 0x01 && head[3] === 0x00
  if (!isZip && !isDvp) {
    throw new Error(
      `不是可识别的 PLC 工程文件（前 4 字节: ${[...head].map(b => b.toString(16).padStart(2, '0')).join(' ')}）: ${proj}\n`
      + '支持两种: .project（CoDeSys V3.5 ZIP 容器，雷赛 LeadSys Studio 保存产生）；\n'
      + '         .dvp（台达 WPLSoft/ISPSoft 工程，57 01 01 00 头）。\n'
      + '提示: .i6x / .coppkg / .rar 等是 IDE 安装包或设备包，不是可解码的 PLC 工程。'
    )
  }
  return { abs, dir: dirname(abs), kind: isDvp ? 'dvp' : 'project' }
}

/** 校验 .dvp 文件（台达专用，带针对性提示）。 */
function requireDvp(dvp, usage) {
  if (!dvp) throw new Error(usage)
  const abs = resolve(dvp)
  if (!existsSync(abs)) throw new Error(`文件不存在: ${dvp}`)
  const head = readFileSync(abs).subarray(0, 4)
  const isDvp = head.length === 4 && head[0] === 0x57 && head[1] === 0x01
  if (!isDvp) {
    throw new Error(
      `不是有效的台达 DVP 工程文件（缺少 WPLSoft 特征头 57 01，前 4 字节: ${[...head].map(b => b.toString(16).padStart(2, '0')).join(' ')}）: ${dvp}\n`
      + '提示: 台达触摸屏工程 (.dpa/.dcf) 与 PLC 工程 (.dvp) 不同；.dvp 由 WPLSoft/ISPSoft 保存 PLC 程序产生。'
    )
  }
  return abs
}

/** 预建输出目录（只建工程归档目录本身；extracted/pous/raw 由脚本按需创建，失败时不留空目录）。 */
function precreateOutDir(outd, _kind = 'project') {
  try { mkdirSync(outd, { recursive: true }) } catch { /* 留给 python */ }
}

/** 解码 .project/.dvp 到统一归档 `<工作区>\解码归档\<工程文件名>\`（原默认写工程旁 `导出_<时间戳>`，与工作区归档规则冲突）；
 *  调用方给了 outDir 就用它。 */
async function decodeCodesysProject(ctx, projPath, signal, exec, outDir, base) {
  const { abs, dir, kind } = requireProject(projPath, '需要一个 .project / .dvp 工程文件路径（带空格请加引号）')
  const outd = outDir || defaultArchiveDir(abs, base)
  const stBefore = statSync(abs)
  precreateOutDir(outd, kind)
  const result = kind === 'dvp'
    ? await runPy(ctx, 'dvp_decode.py', [abs, '-o', outd, ...calibArgs()], dir, signal, exec)
    : await runPy(ctx, 'read_project.py', [abs, outd], dir, signal, exec)
  // 加密 .project（不是 zip，整文件高熵）：read_project.py 报 BadZipFile。
  // 强硬解码通道：同目录常有 <工程>.precompilecache（zip），里面有全部标识符与中文名，
  // 抽出来至少能回答「有哪些变量/功能点」，并明确告诉调用方逻辑读不到。
  let degraded = false
  let out = result
  if (!out.ok && kind === 'project' && !out.pyError) {
    const fb = await runPy(ctx, 'precompile_extract.py', [abs, outd], dir, signal, exec)
    if (fb.ok) { out = fb; degraded = true }
    else throw new Error(`${out.text}\n\n（已尝试加密工程降级通道，也失败）\n${fb.text}`)
  }
  if (!out.ok) throw new Error(out.text)
  // 导航件：人看 ST（pous/）或指令表报告，AI 先读本页；失败不影响解码结果
  let packNote = ''
  if (!degraded) {
    try {
      const pk = writeSourcePack({ outd, kind, projName: basename(abs), projFile: abs })
      packNote = `索引: ${join(outd, '00-索引.md')}${pk.pous ? `（POU/对象 ${pk.pous} 个）` : ''}\n`
    } catch { /* 忽略 */ }
  }
  const tail = degraded
    ? '\n⚠ 该工程是加密保存（不是 zip）：只解出符号名与中文名，读不到逻辑与梯形图。要逻辑请让原作者在软件里「另存为非加密工程」或导出 ST。'
    : ''
  writeSourceRecord(outd, abs, stBefore)
  return { outd, kind: degraded ? 'project-加密降级' : kind, text: packNote + out.text + tail }
}

/** 解码 .dvp 为文本直出（stdout 报告，不落盘；delta-dvp-read 工具/命令形态）。 */
async function decodeDvpText(ctx, dvpPath, signal, exec) {
  const abs = requireDvp(dvpPath, '需要一个 .dvp 工程文件路径（带空格请加引号）')
  const dir = dirname(abs)
  const result = await runPy(ctx, 'dvp_decode.py', [abs, ...calibArgs()], dir, signal, exec)
  if (!result.ok) throw new Error(result.text)
  return { abs, dir, text: result.text }
}

// ─────────────── 台达 DVP 专项工具（对标 smart-*，2026-11-22 新增） ───────────────
// 统一入口 plc-decode 只给总报告；这几个是「问一件事」的专项工具。
// 后端：assets\codesys-tools\dvp_tools.py（按需加载，只读工程文件）。

function registerDvpTools(ctx) {
  /** 跑 dvp_tools.py 的一个子命令，返回 stdout 文本。 */
  async function runDvpTool(argv, signal, exec, workdir) {
    const result = await runPy(ctx, 'dvp_tools.py', argv, workdir, signal, exec)
    if (!result.ok) throw new Error(result.text)
    return result.text
  }

/** 五个专项工具共用的参数/输出外壳。 */
  function dvpToolShell(name, description, props, required, build) {
    return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: props,
      required,
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const { argv, workdir } = build(args)
      const text = await runDvpTool(argv, exec.signal, exec, workdir)
      return { ok: true, text }
    },
  }
  }

const DVP_FILE_PROP = {
  type: 'string',
  description: '.dvp 工程文件的路径（绝对路径，或相对当前工作目录）。',
}

ctx.tools.register(dvpToolShell(
  'dvp-structure',
  '列出台达 DVP 工程（.dvp）的程序结构：共几段、每段起首指令、条件/输出/指令条数、指令总数。用于「这个工程由哪些段组成、哪段最大」这类问题，比整份解码报告更聚焦。只读。',
  { file: DVP_FILE_PROP },
  ['file'],
  (args) => {
    const abs = requireDvp(String(args.file || '').trim(), '需要一个 .dvp 工程文件路径')
    return { argv: ['structure', abs], workdir: dirname(abs) }
  },
))

ctx.tools.register(dvpToolShell(
  'dvp-device-usage',
  '查台达 DVP 工程（.dvp）里某个器件的全部引用点：器件名（M100 / D200 / T0 / X14）→ 出现在第几段第几条指令，附器件类型。用于「这个继电器在哪用到」「谁在写 D200」这类问题。只读。',
  {
    file: DVP_FILE_PROP,
    device: { type: 'string', description: '器件名，形如 M100 / D200 / T0 / X14 / C1。' },
  },
  ['file', 'device'],
  (args) => {
    const abs = requireDvp(String(args.file || '').trim(), '需要一个 .dvp 工程文件路径')
    const dev = String(args.device || '').trim()
    if (!dev) throw new Error('参数 device 不能为空（形如 M100 / D200）')
    return { argv: ['usage', abs, dev], workdir: dirname(abs) }
  },
))

ctx.tools.register(dvpToolShell(
  'dvp-free-space',
  '统计台达 DVP 工程（.dvp）的器件占用与空闲：X/Y/M/S/T/C/D 各自已用几个、最大号、容量估算，并列出 M 与 D 的连续空闲段（≥8 个号的段）。用于「加功能该用哪个地址」「还有哪些空闲寄存器」这类问题。只读。',
  { file: DVP_FILE_PROP },
  ['file'],
  (args) => {
    const abs = requireDvp(String(args.file || '').trim(), '需要一个 .dvp 工程文件路径')
    return { argv: ['free', abs], workdir: dirname(abs) }
  },
))

ctx.tools.register(dvpToolShell(
  'dvp-diff',
  '对比新旧两个台达 DVP 工程（.dvp）：段数变化、每段指令数变化、首个不同指令及其位置。用于「这份改了什么」「新旧版差在哪」这类问题。只读，不改动任何工程文件。',
  {
    old: { type: 'string', description: '旧工程 .dvp 路径。' },
    new: { type: 'string', description: '新工程 .dvp 路径。' },
  },
  ['old', 'new'],
  (args) => {
    const a = requireDvp(String(args.old || '').trim(), '需要旧 .dvp 工程路径')
    const b = requireDvp(String(args.new || '').trim(), '需要新 .dvp 工程路径')
    return { argv: ['diff', a, b], workdir: dirname(a) }
  },
))

ctx.tools.register(dvpToolShell(
  'dvp-nets',
  '展开台达 DVP 工程（.dvp）的网络明细：按段列出全部指令（带序号）。传 seg 只看某一段。用于「第 N 段到底写了什么」「把这段指令逐条列出来」。只读。',
  {
    file: DVP_FILE_PROP,
    seg: { type: 'number', description: '可选：只看第几段（从 1 起）。不传则列出全部段。' },
  },
  ['file'],
  (args) => {
    const abs = requireDvp(String(args.file || '').trim(), '需要一个 .dvp 工程文件路径')
    const argv = ['nets', abs]
    if (typeof args.seg === 'number' && args.seg > 0) argv.push(String(Math.floor(args.seg)))
    return { argv, workdir: dirname(abs) }
  },
))

}

// ───────────────────────── SMART（内嵌增强版解码器） ─────────────────────────

/** 解容器：SH3（工程）或 DEM（库）→ zlib 流 → 内部文档 Buffer */
function decodeContainer(raw) {
  const magic = raw.subarray(0, 4).toString('ascii')
  if (magic === 'SH3\x00' || raw[0] === 0x53) {
    const want = raw.readUInt32LE(0x6C)
    const body = inflateSync(raw.subarray(0x70))
    return { kind: 'project', version: raw.subarray(4, 16).toString('ascii').replace(/\0/g, ''), want, data: body }
  }
  if (magic === 'DEM\x00' || raw[0] === 0x44) {
    const want = raw.readUInt32LE(0x40)
    const body = inflateSync(raw.subarray(0x44))
    return { kind: 'library', version: raw.subarray(4, 16).toString('ascii').replace(/\0/g, ''), want, data: body }
  }
  throw new Error(`不是可识别的 SMART 文件（magic: ${magic}），支持 .smart（SH3 头）/ .smartlib（DEM 头）`)
}

/** 提取所有可读串（GBK 中文 + ASCII）。
 *  ASCII 另收两个大写字母组成的引脚标签（EN/IN/PT/RW/CU/PV 等）：它们在盒模板里是独立的
 *  两字符字段，旧门槛 j-i>=3 会把它们整批漏掉，检索引脚名时查无此项。小写/符号混杂的
 *  两字节片段多是二进制数值噪声，仍不收。 */
function extractTexts(data) {
  const out = []
  const len = data.length
  for (let i = 0; i < len - 1;) {
    const b = data[i]
    if (b >= 0x81 && b <= 0xFE && data[i + 1] >= 0x40 && data[i + 1] <= 0xFE) {
      let j = i
      while (j < len - 1) {
        const a = data[j]
        if (a >= 0x81 && a <= 0xFE && data[j + 1] >= 0x40 && data[j + 1] <= 0xFE) j += 2
        else if (a >= 0x20 && a < 0x7F) j += 1
        else break
      }
      if (j - i >= 3) out.push({ off: i, text: gbk(data.subarray(i, j)) })
      i = j + 1
    } else if (b >= 0x20 && b < 0x7F) {
      let j = i
      while (j < len && data[j] >= 0x20 && data[j] < 0x7F) j += 1
      const ascii = data.subarray(i, j).toString('ascii')
      if (j - i >= 3 || (j - i === 2 && /^[A-Z]{2}$/.test(ascii))) out.push({ off: i, text: ascii })
      i = j
    } else {
      i += 1
    }
  }
  return out
}

/** POU 块清单（tag 0x0D 名记录）：不依赖块名清单，只认记录结构——
 *  `0D 00 <len u16> <GBK 名>`，名字是标识符，且名字后紧跟 ≥6 个 0（块清单记录尾部全 0；
 *  同 tag 的普通字符串记录尾部非 0）。块顺序＝记录在文件里的出现顺序＝项目树顺序。 */
const POU_NAME_RE = /^[\u4e00-\u9fa5A-Za-z_][\u4e00-\u9fa5A-Za-z0-9_]{0,39}$/
function findPous(data) {
  const marks = []
  for (let i = 0; i < data.length - 12;) {
    if (data[i] === 0x0D && data[i + 1] === 0x00) {
      const ln = data[i + 2] | (data[i + 3] << 8)
      if (ln > 0 && ln < 40 && i + 4 + ln + 6 <= data.length) {
        const nm = gbk(data.subarray(i + 4, i + 4 + ln)).trim()
        let zeros = 0
        for (let q = i + 4 + ln; q < i + 4 + ln + 6; q++) if (data[q] === 0) zeros++
        if (nm && POU_NAME_RE.test(nm) && zeros >= 6) { marks.push({ off: i, name: nm }); i += 4 + ln; continue }
      }
    }
    i += 1
  }
  return marks
}

/** 块名表（findName 用）：按容器缓冲缓存，避免每个盒都重扫全文。 */
const _pouNameCache = new WeakMap()
function pouNames(data) {
  let names = _pouNameCache.get(data)
  if (!names) {
    const seen = new Set()
    names = findPous(data).map((m) => m.name).filter((n) => (seen.has(n) ? false : seen.add(n)))
    _pouNameCache.set(data, names)
  }
  return names
}

const INST_RE = /^(MOV_W|MOV_B|MOV_DW|MUL_I|MUL_DI|INC_W|INC_DW|ADD_I|ADD_DI|SUB_I|SUB_DI|DIV_I|DIV_DI|WAND_DW|WOR_DW|WXOR_DW|SHL_DW|SHR_DW|BCD_I|I_BCD|S_ITR|INT_0|MBUS_CTRL|MBUS_MSG|READ_RTC|SET_RTC|HSC0_|HSC2_|B_I|I_B|NET_EXE|PID_EXE|TON|TOF|TONR|CTU|CTD|CTUD|ENI|DISI|HSC|BCD|LPS|LRD|LPP|SCRT|XMT|RCV|ATCH|DTCH|DIV|MOD|ABS|NEG|SWAP|FILL|ROTL|ROTR)$/

/** 元素头：01 01 <元素类型> 00 00 00 <序号 00-0F ×1-2> 03 01
 *  元素类型 0＝指令盒、1＝触点（含比较触点）、2＝写线圈。只认 0 时，触点会被"错位一格"匹配成
 *  kind=0 的记录并进前一个指令盒，比较触点就被标成上一个盒的指令名（如 MOV_W?）。
 *  序号字节不限于 02/05/06（旧版只认 02/05/06 03 01，漏掉约 85% 盒头，
 *  导致"一条记录带 30+ 操作数"的盒子流未切分）。
 *  注意：子记录/元数据块同样以 01 01 00 00 00 开头（如 01 03 01 01 02 00 00 00 01 03 01），
 *  必须校验"最小信号"——头后 48B 内出现引脚名 ASCII（IN/OUT/EN/指令名…）或操作数对，否则为元数据假头。 */
function findHeads(data) {
  const raw = []
  for (let i = 0; i < data.length - 12;) {
    if (data[i] === 0x01 && data[i + 1] === 0x01 && [0x00, 0x01, 0x02].includes(data[i + 2])
      && data[i + 3] === 0x00 && data[i + 4] === 0x00) {
      const b6 = data[i + 5]
      const tail = (b6 <= 0x0F && data[i + 6] === 0x03 && data[i + 7] === 0x01)
        || (b6 <= 0x0F && data[i + 6] <= 0x0F && data[i + 7] === 0x03 && data[i + 8] === 0x01)
      if (tail) {
        const body = data.subarray(i + 5, Math.min(i + 48, data.length))
        const hasAscii = /[\x20-\x7e]{2,}/.test(body.toString('binary'))
        let hasOp = false
        for (let j = 0; j + 4 <= body.length - 7; j++) {
          if (body[j] === 0x02 && body[j + 1] === 0x00 && [0x01, 0x02, 0x04, 0x08].includes(body[j + 2])) { hasOp = true; break }
        }
        // 网络行元数据盒：操作数计数以 "<count> 00 00 03/04" 编码（如 19 00 00 03、20 00 00 04），无 02 00 对
        const hasMeta = /.{2}[\x00-\x7f]?[\x00-\x7f]?[\x00-\x7f]?\x00\x00\x0?[34]/.test(body.toString('binary'))
        if (hasAscii || hasOp || hasMeta) { raw.push(i); i += 1; continue }
      }
    }
    i += 1
  }
  // 同一元素可能被匹配两次（真头与错位一格的头），按偏移聚簇只留最早那个。
  const heads = []
  for (const h of raw) {
    if (heads.length && h - heads[heads.length - 1] < 9) continue
    heads.push(h)
  }
  return heads
}

/** 非指令名（引脚/元数据名/噪声），findName 的 ASCII 泛匹配须排除，否则 IN1/OUT/EN/ENO 被当指令名 */
const NAME_BLACKLIST = new Set(['IN1', 'IN2', 'IN3', 'IN4', 'OUT', 'OUT1', 'OUT2', 'EN', 'ENO', 'IN', 'NOP', 'LD', 'END'])

function findName(data, off, nxt) {
  const seg = data.subarray(off, Math.min(nxt, off + 160))
  // 子程序调用盒内嵌被调块名（`E9 03 <xx> 01 00 02 09 03 00 <GBK名>` 已按字节验证：常见中文块名均命中）
  const ci = seg.indexOf(0xE9)
  if (ci >= 0 && ci + 9 < seg.length && seg[ci + 1] === 0x03 && seg[ci + 3] === 0x01
    && seg[ci + 4] === 0x00 && seg[ci + 5] === 0x02 && seg[ci + 6] === 0x09 && seg[ci + 7] === 0x03 && seg[ci + 8] === 0x00) {
    let e = ci + 9
    let cnt = 0
    while (e < seg.length && seg[e] !== 0 && cnt < 30) { e++; cnt++ }
    const nm = gbk(seg.subarray(ci + 9, e)).trim()
    if (nm && POU_NAME_RE.test(nm) && pouNames(data).includes(nm)) return nm
  }
  const m = /([A-Z][A-Z0-9_]{2,20})\x00/.exec(seg.toString('binary'))
  if (m && INST_RE.test(m[1])) return m[1]
  // 兜底：文本段里出现已知块名时取该块名，避免把注释里的中文串当指令名
  const txt = gbk(seg.subarray(0, 80))
  for (const p of pouNames(data)) if (txt.includes(p)) return p
  return '?'
}

// 区域码 0x80 = 计数器 C（编号存在 addr 字段）。旧注 '库内部' 是误读（判据见下条）：
// ① CTU 盒的"计数器号"槽里出现 0x80+编号（计数器只能落 C 区）；② 子程序 BOOL 输出参数可绑 0x80+编号 = 用户可选地址；
// ③ 库存储区引用验证在 V 区（.smartlib 内部变量也是 V/L 区）。
const AREA = {
  0x001: 'I', 0x002: 'Q', 0x010: 'V', 0x020: 'M', 0x040: 'T',
  0x200: 'SM', 0x2000: 'L', 0x080: 'C', 0x103: '未连接',
}

function fmtOperand(type, area, val) {
  if (area === 0x103) return '未连接'
  const a = AREA[area] ?? `?0x${area.toString(16)}`
  if (type === 0x01) { // bit
    if (a === 'T') return `T${val}`
    if (a === 'V') return `V${val >> 3}.${val & 7}` // V 区位布尔
    if (['I', 'Q', 'M', 'SM'].includes(a)) return `${a}${val >> 3}.${val & 7}`
    if (a === 'L') return `L${val >> 3}.${val & 7}`
    if (a === 'C') return `C${val}`
    return `?(${a},${val})`
  }
  const suf = { 0x02: 'B', 0x04: 'W', 0x08: 'D' }[type] ?? '?'
  if (a === 'V') return `V${suf}${val}`
  if (a === 'SM') return `SM${suf}${val}`
  if (a === 'L') return `L${suf}${val}`
  if (a === 'C') return `C${suf}${val}`
  return `?t${type}(${a},${val})`
}

/** 指令实例操作数（02 00 type area addr 11B 对） */
function extractOperands(data, a, b) {
  const out = []
  for (let s = a; s < b - 12;) {
    const j = data.indexOf(0x02, s)
    if (j < 0 || j + 11 > b) break
    if (data[j + 1] !== 0x00) { s = j + 1; continue }
    const t = data[j + 2]
    if ([0x01, 0x02, 0x04, 0x08].includes(t) && j + 11 <= b) {
      const area = data.readUInt32LE(j + 3)
      const val = data.readUInt32LE(j + 7)
      if (AREA[area] !== undefined) {
        out.push(fmtOperand(t, area, val))
        s = j + 3
        continue
      }
    }
    s = j + 1
  }
  return out
}

/** 符号表（用户 + 系统）行：02 00 <len> <名> 00 01 02 00 01 <d1> <d2> */
function findSymbols(data, start, end, areaMap, smByteMode) {
  const rows = []
  for (let i = start; i < end - 8;) {
    if (data[i] === 0x02 && data[i + 1] === 0x00) {
      const ln = data[i + 2] | (data[i + 3] << 8)
      if (ln > 0 && ln < 60 && i + 4 + ln + 12 <= end) {
        const nb = data.subarray(i + 4, i + 4 + ln)
        if ([...nb].every(b => b === 0 || (b >= 0x20 && b < 0x7F) || b >= 0x81)) {
          const nm = gbk(nb)
          let j = i + 4 + ln
          if (data[j] === 0) j += 1
          if (data[j] === 0x01 && data[j + 1] === 0x02 && data[j + 2] === 0x00 && data[j + 3] === 0x01) {
            const d1 = data.readUInt32LE(j + 4)
            const d2 = data.readUInt32LE(j + 8)
            if (areaMap[d1] !== undefined) {
              const a = areaMap[d1]
              if (smByteMode) {
                rows.push({ name: nm, addr: d2 < 16 ? `SM0.${d2}` : `SMB${Math.floor(d2 / 8)}.${d2 % 8}` })
              } else {
                rows.push({ name: nm, addr: a === 'T' ? `T${d2}` : `${a}${d2 >> 3}.${d2 & 7}` })
              }
              i = j + 12
              continue
            }
          }
        }
      }
    }
    i += 1
  }
  return rows
}

/** V 区（用户变量）符号行：`02 00 <len:2> <名> 00 01 02 00 <type> <area:4> <addr:4>`
 *  二进制验证：type=1 bit(→Vx.y)/2 B/4 W/8 D；area=0x10 为 V 区。
 *  中文命名的 V 区变量只有这种行格式，findSymbols 的 M/I/Q 行不覆盖。 */
function findVSymbols(data, start, end) {
  const rows = []
  for (let i = start; i < end - 24;) {
    if (data[i] === 0x02 && data[i + 1] === 0x00) {
      const ln = data.readUInt16LE(i + 2)
      if (ln > 0 && ln < 40 && data[i + 4 + ln] === 0 && data[i + 5 + ln] === 0x01 && data[i + 6 + ln] === 0x02 && data[i + 7 + ln] === 0x00) {
        const t = data[i + 8 + ln]
        if ([1, 2, 4, 8].includes(t)) {
          const area = data.readUInt32LE(i + 9 + ln)
          const val = data.readUInt32LE(i + 13 + ln)
          if (area === 0x010) {
            const nm = gbk(data.subarray(i + 4, i + 4 + ln)).trim()
            rows.push({ name: nm, addr: t === 1 ? `V${val >> 3}.${val & 7}` : `V${({ 2: 'B', 4: 'W', 8: 'D' })[t]}${val}` })
            i = i + 17 + ln
            continue
          }
        }
      }
    }
    i += 1
  }
  return rows
}

/** 未接线变量扫描：有符号名、但程序区 0 次引用的变量。
 *  回答"XX 功能为什么没生效/屏上显示不变"类问题的第一嫌疑就是它——变量表里有名字，程序里根本没有操作数引用
 *  （典型形态：调好的系数/补偿值在符号表里有名，程序里 0 引用）。
 *  判定：字节级精确匹配操作数编码 `02 00 <type> <area:4LE> <addr:4LE>`，只在程序区（符号表区之前）计数。
 *  ⚠️ 符号表条目尾部本身就是同一段字节串（名字行 `... 00 01 02 00 08 10 00 00 00 <addr> ...`），
 *  必须排除符号表区，否则每个变量都会误报"已引用"。 */
function scanVarRefs(data, symStart, symEnd, userSyms) {
  const AREA = { I: 0x001, Q: 0x002, M: 0x020, T: 0x040, SM: 0x200, V: 0x010 }
  const out = []
  for (const s of userSyms) {
    const m = /^(SM|V|M|I|Q|T)(B|W|D)?(\d+)(?:\.(\d))?$/.exec(String(s.addr ?? '').trim())
    if (!m) continue
    const ab = m[1], sz = m[2], num = Number(m[3]), bit = m[4]
    const area = AREA[ab]
    if (area === undefined || !Number.isFinite(num)) continue
    let type, val
    if (ab === 'T') { type = 1; val = num } else if (bit !== undefined) { type = 1; val = num * 8 + Number(bit) } else if (sz === 'B') { type = 2; val = num } else if (sz === 'W') { type = 4; val = num } else if (sz === 'D') { type = 8; val = num } else continue
    let prog = 0
    // pat[1]：0x00 = 直接操作数、0x01 = 指针实参（&地址）。漏掉指针会把
    // 只被 DataPtr 这类参数用到的变量误报成「未接线」。
    for (const flag of [0x00, 0x01]) {
      const pat = Buffer.alloc(11)
      pat[0] = 0x02; pat[1] = flag; pat[2] = type
      pat.writeUInt32LE(area, 3); pat.writeUInt32LE(val, 7)
      let lo = 0
      while (true) {
        const i = data.indexOf(pat, lo)
        if (i < 0) break
        if (i < symStart) prog += 1
        lo = i + 1
      }
    }
    if (prog === 0) out.push({ addr: s.addr, name: s.name })
  }
  return out
}

/** 字节级操作数/常数定位：解"某变量到底接在哪个引脚""算出来的值有没有下游读者"这类解码报告答不了的问题。
 *  操作数编码 `02 00 <type> <area:4LE> <addr:4LE>` 在文档里按盒顺序排列；相邻操作数间隔 > 0x2D 即视为换了一条记录。
 *  判据：同一盒（同一条记录）内某地址出现 ≥2 次 = 它是该盒的 OUT（写）——3 引脚盒的 OUT 在两个「对」里各出现一次；
 *  只出现 1 次判"读?"（两引脚盒 MOV_W/INC_W 的 OUT 也只出现一次，需人工确认同记录最后一位）。
 *  常数形态 `01 02 <len 02|04> 01 <u32 值>`（比较阈值/赋值立即数）。 */
const PIN_AREA = { 0x001: 'I', 0x002: 'Q', 0x010: 'V', 0x020: 'M', 0x040: 'T', 0x080: 'C', 0x200: 'SM', 0x2000: 'L' }
const PIN_TYPE = { 0x01: 'bit', 0x02: 'byte', 0x04: 'word', 0x08: 'dword' }

function pinDecodeAt(doc, p) {
  if (doc[p] !== 0x02 || doc[p + 1] !== 0x00) return null
  const t = doc[p + 2]
  const area = doc.readUInt32LE(p + 3)
  const val = doc.readUInt32LE(p + 7)
  if (!PIN_TYPE[t] || PIN_AREA[area] === undefined) return null
  const a = PIN_AREA[area]
  let name
  if (t === 0x01) name = area === 0x040 ? `T${val}` : `${a}${val >> 3}.${val & 7}`
  else if (t === 0x02) name = `${a}B${val}`
  else if (t === 0x04) name = `${a}W${val}`
  else name = `${a}D${val}`
  return { off: p, type: t, area, addr: val, name }
}

/** 指针型实参解码：`02 01 <type> <area:4LE> <addr:4LE>` = 盒的指针参数（如 MBUS_MSG 的 DataPtr）。
 *  旧扫描只认 `02 00`（直接操作数），指针这一类被整批漏掉 —— 被 `&VB160` 点着的字节
 *  在体检报告里报成「0 引用／地址干净」，据此答"没人用"是错的。 */
function pinPtrDecodeAt(doc, p) {
  if (doc[p] !== 0x02 || doc[p + 1] !== 0x01) return null
  const t = doc[p + 2]
  const area = doc.readUInt32LE(p + 3)
  const val = doc.readUInt32LE(p + 7)
  if (!PIN_TYPE[t] || PIN_AREA[area] === undefined) return null
  const a = PIN_AREA[area]
  const name = t === 0x01 ? (area === 0x040 ? `&T${val}` : `&${a}${val >> 3}.${val & 7}`)
    : t === 0x02 ? `&${a}B${val}` : t === 0x04 ? `&${a}W${val}` : `&${a}D${val}`
  const bytes = t === 0x08 ? 4 : t === 0x04 ? 2 : 1
  return { off: p, type: t, area, aName: a, addr: val, bytes, name }
}

/** 全文指针实参（含所属库调用盒；MBUS_MSG 的 DataPtr 按 Count 扩成缓冲区字节数）。
 *  返回 [{off, name, addr, bytes, aName, box}] —— 供体检／空闲段／字节级定位共用。 */
function scanPtrRefs(doc) {
  const out = []
  for (let p = 0; p < doc.length - 11; p++) {
    const r = pinPtrDecodeAt(doc, p)
    if (!r) continue
    out.push(r)
    p += 10
  }
  for (const r of out) {
    for (let i = r.off; i > Math.max(0, r.off - 0x400); i--) {
      if (doc[i] !== 0xE9 || doc[i + 1] !== 0x03) continue
      const nm = boxCallNameAt(doc, i)
      if (!nm) continue
      r.box = { off: i, name: nm }
      break
    }
    if (r.box && r.box.name === 'MBUS_MSG') {
      const lo = Math.max(0, r.off - 0x200)
      for (const a of scanBoxArgs(doc, lo, Math.min(doc.length, r.off + 0x200))) {
        if (a.pin === 6 && /^\d+$/.test(a.text)) { r.bytes = Math.max(r.bytes, Number(a.text) * 2); r.count = Number(a.text); break }
      }
    }
  }
  return out
}

/** 常数记录（8 字节，两种编码）：`01 02 <len> 01 <u32>` 与库参数里的 `01 01 04 01 <u32>`。
 *  补充第二种——旧判据只认第一种，MBUS_CTRL 的 Baud、MBUS_MSG 的 Addr 这类 4xxxx／波特率常数
 *  在解码结果里整段看不到，只能回读字节。 */
function pinConstAt(doc, p) {
  if (doc[p] !== 0x01) return null
  const ok1 = doc[p + 1] === 0x02 && [0x01, 0x02, 0x04].includes(doc[p + 2]) && doc[p + 3] === 0x01
  const ok2 = doc[p + 1] === 0x01 && [0x01, 0x02, 0x04].includes(doc[p + 2]) && doc[p + 3] === 0x01
  if (!ok1 && !ok2) return null
  const v = doc.readUInt32LE(p + 4)
  return v >= 0 && v < 100000000 ? { v, size: 8 } : null
}

/** 元素头 `01 01 XX 00 00 00 YY 03 01` 里的 XX：01＝触点／比较触点、02＝写元件、00＝指令盒。
 *  比较触点两脚都是输入，「末位＝OUT」只对指令盒成立，对触点不成立（否则两脚都被报成写）。 */
function pinElemKind(doc, off) {
  for (let p = off; p > Math.max(0, off - 0x60); p--) {
    if (doc[p] === 0x01 && doc[p + 1] === 0x01 && doc[p + 3] === 0x00 && doc[p + 4] === 0x00 &&
        doc[p + 5] === 0x00 && doc[p + 7] === 0x03 && doc[p + 8] === 0x01) return doc[p + 2]
  }
  return null
}

function pinRecords(doc, lo, hi) {
  const found = []
  for (let p = Math.max(0, lo | 0); p < Math.min(hi | 0, doc.length); p++) {
    const op = pinDecodeAt(doc, p)
    if (op) { found.push(op); p += 10; continue }
    const c = pinConstAt(doc, p)
    if (c !== null) { found.push({ off: p, name: `常数 ${c.v}` }); p += c.size - 1 }
  }
  for (const f of found) f.kind = pinElemKind(doc, f.off)
  const recs = []
  let cur = []
  for (const f of found) {
    cur.push(f)
    // 盒切分判据（字节验证）：操作数后缀是 `01 00 01 03 01` = 本盒还有下一个操作数；
    // 否则该操作数就是本盒末位（OUT 位）。常数的续接标记在其 8 字节体之后偏 9 位。
    const q = f.off + (String(f.name).startsWith('常数') ? 9 : 11)
    const cont = doc[q] === 0x01 && doc[q + 1] === 0x00 && doc[q + 2] === 0x01 && doc[q + 3] === 0x03 && doc[q + 4] === 0x01
    if (!cont) { recs.push(cur); cur = [] }
  }
  if (cur.length) recs.push(cur)
  return recs
}

function pinDumpAddr(doc, recs, target) {
  const m = /^(SM|V|M|I|Q|T)(B|W|D)?(\d+)(?:\.(\d))?$/.exec(String(target).toUpperCase())
  if (!m) throw new Error('地址形如 VW220 / VD390 / M30.0 / T33')
  const AREA = { I: 0x001, Q: 0x002, M: 0x020, T: 0x040, SM: 0x200, V: 0x010 }
  const area = AREA[m[1]]
  let type, val
  if (m[1] === 'T') { type = 0x01; val = Number(m[3]) }
  else if (m[4] !== undefined) { type = 0x01; val = Number(m[3]) * 8 + Number(m[4]) }
  else if (m[2] === 'B') { type = 0x02; val = Number(m[3]) }
  else if (m[2] === 'W') { type = 0x04; val = Number(m[3]) }
  else if (m[2] === 'D') { type = 0x08; val = Number(m[3]) }
  else throw new Error('地址要带类型，如 VW220 / VD390 / M30.0')
  const pat = Buffer.alloc(11)
  pat[0] = 0x02; pat[1] = 0x00; pat[2] = type
  pat.writeUInt32LE(area, 3); pat.writeUInt32LE(val, 7)
  const hits = []
  let i = 0
  while ((i = doc.indexOf(pat, i)) >= 0) { hits.push(i); i += 1 }
  // 注意：指针实参 `02 01` 是另一套编码，上面只数了直接操作数 ——
  // 漏掉它会把"被 &地址 点着的变量"报成"全文 0 处／没人用"（验证：MBUS_MSG 的 DataPtr=&VB160）。
  const ptrs = scanPtrRefs(doc).filter(r => r.type === type && r.area === area && r.addr === val)
  const L = []
  L.push(`## 字节级定位：${String(target).toUpperCase()} —— 直接操作数 ${hits.length} 处${ptrs.length ? `　+　指针引用 ${ptrs.length} 处` : ''}`)
  L.push('')
  if (!hits.length && !ptrs.length) { L.push('（全文没有该地址的操作数编码：不是程序里的操作数，可能只在符号表/屏侧使用）'); return L.join('\n') }
  if (hits.length) {
  const hitSet = new Set(hits)
  const owner = new Map()
  for (const r of recs) for (const f of r) if (hitSet.has(f.off)) owner.set(f.off, r)
  L.push('| 偏移 | 所在盒 | 盒内操作数序列 | 判定 |')
  L.push('|---|---|---|---|')
  for (const h of hits) {
    const r = owner.get(h)
    if (!r) { L.push(`| 0x${h.toString(16)} | 记录外（符号表/索引区） | — | 不作数 |`); continue }
    const idx = r.findIndex(f => f.off === h)
    const verdict = r.length === 1
      ? '单操作数盒（触点／引脚定义段）'
      : (r[0].kind === 0x01
        ? '读（触点／比较触点，两脚都是输入）'
        : (idx === r.length - 1 ? '**写**（末位＝OUT）' : '读（前位＝IN）'))
    L.push(`| 0x${h.toString(16)} | 0x${r[0].off.toString(16)}–0x${r[r.length - 1].off.toString(16)} | ${r.map(f => f.name).join(' \\| ')} | ${verdict} |`)
  }
  }
  if (ptrs.length) {
    L.push('### 指针引用（盒的指针型实参，不是直接操作数）')
    L.push('')
    L.push('| 偏移 | 所属盒 | 指针实参 | 覆盖字节 |')
    L.push('|---|---|---|---|')
    for (const r of ptrs) L.push(`| 0x${r.off.toString(16)} | ${r.box ? `${r.box.name}@0x${r.box.off.toString(16)}` : '（盒名未对上）'} | ${r.name} | ${r.addr}~${r.addr + r.bytes - 1}${r.count ? `（Count=${r.count}）` : '（下限）'} |`)
    L.push('')
    L.push('> 指针实参＝把这个地址交给盒用（如 MBUS_MSG 的 DataPtr＝&VB160）：盒读写从它起的缓冲区。**「直接操作数 0 处」不等于「没人用」** —— 判某地址有没有被用，要把指针一起算。')
    L.push('')
  }
  L.push('> 判据（字节验证）：元素头 XX=01 是触点／比较触点，两脚都判读；XX=00/02 是指令盒或写元件，末位＝OUT（写）、前位＝IN（读）。')
  L.push('> 3 引脚盒（MUL/SUB/DIV）在字节里被拆成两个「对」，每对都是「IN … OUT」，所以同一个 OUT 会出现两次、都判写——这是对的。')
  L.push('> 只出现在「记录外」的引用不算程序引用（符号表/索引区里每个变量都会出现一次）。')
  L.push('> ⚠ **判读/写别信上表的「单操作数盒＝触点」**：线圈与 S/R 线圈同样是单操作数、且用符号名写的元素这里根本看不到。要判"某位到底有没有被写"请用 `smart-ladder-elements`（或 `/smart-ladder <工程.smart> <地址>`），本工具只用于引脚级归属与区间原文。')
  return L.join('\n')
}

function pinDumpRange(doc, from, to) {
  const recs = pinRecords(doc, from, to)
  const L = []
  L.push(`## 区间 0x${from.toString(16)}–0x${to.toString(16)}：${recs.length} 条记录`)
  L.push('')
  for (const r of recs) L.push(`- [0x${r[0].off.toString(16)}–0x${r[r.length - 1].off.toString(16)}] ${r.map(f => f.name).join(' | ')}`)
  if (!recs.length) L.push('- （该区间没有操作数/常数记录）')
  return L.join('\n')
}

// ── 库块引脚表────────────────────────────────────────────
// 注意：解码链的最后一层：此前产物给的是「盒内操作数序列」与「盒内引脚名」两段互不相干的文本，
// 实参挂到哪个引脚要靠人回读字节；这里把「实参 → 引脚名」直接落到结果里。
// 引脚名按 S7-200 SMART 标准库引脚顺序；空串 = 该序号验证未对上名字，输出回落成「引脚#N」。
const LIB_PINS = {
  MBUS_CTRL: ['EN', 'Mode', 'Baud', 'Parity', 'Port', 'Timeout', 'Done', 'Error'],
  MBUS_MSG: ['EN', 'First', 'Slave', 'RW', 'Addr', 'Count', 'DataPtr', 'Done', '', 'Error'],
  TON: ['EN', 'IN', 'PT', 'Q'], TOF: ['EN', 'IN', 'PT', 'Q'], TONR: ['EN', 'IN', 'PT', 'Q'],
  CTU: ['EN', 'CU', 'R', 'PV', 'Q'], CTD: ['EN', 'CD', 'LD', 'PV', 'Q'],
  MOV_B: ['EN', 'IN', 'OUT'], MOV_W: ['EN', 'IN', 'OUT'], MOV_DW: ['EN', 'IN', 'OUT'], MOV_R: ['EN', 'IN', 'OUT'],
  MUL_I: ['EN', 'IN1', 'IN2', 'OUT'], MUL_DI: ['EN', 'IN1', 'IN2', 'OUT'], MUL_R: ['EN', 'IN1', 'IN2', 'OUT'],
  ADD_I: ['EN', 'IN1', 'IN2', 'OUT'], SUB_I: ['EN', 'IN1', 'IN2', 'OUT'], DIV_I: ['EN', 'IN1', 'IN2', 'OUT'],
  INC_W: ['EN', 'IN', 'OUT'], DEC_W: ['EN', 'IN', 'OUT'], INC_DW: ['EN', 'IN', 'OUT'], DEC_DW: ['EN', 'IN', 'OUT'],
  SHL_DW: ['EN', 'IN', 'N', 'OUT'], SHR_DW: ['EN', 'IN', 'N', 'OUT'],
  WAND_DW: ['EN', 'IN1', 'IN2', 'OUT'], WOR_DW: ['EN', 'IN1', 'IN2', 'OUT'],
}

/** 库调用盒的块名：盒头后的 `E9 03 <xx> 01 00 02 00|09 03 00 <名>` */
function boxCallNameAt(data, i) {
  if (data[i] !== 0xE9 || data[i + 1] !== 0x03) return ''
  if (!(data[i + 3] === 1 && data[i + 4] === 0 && data[i + 5] === 2 && (data[i + 6] === 0 || data[i + 6] === 9) && data[i + 7] === 3 && data[i + 8] === 0)) return ''
  let e = i + 9
  while (e < data.length && data[e] !== 0 && e - i < 60) e++
  return gbk(data.subarray(i + 9, e)).trim()
}

/** 记录尾部的引脚序号：`<pin> 00 0x 03 01`（位/字/指针/常数）或 `01 <pin> 00 00 00 00 03 01`（字节操作数）。
 *  判据＝MBUS_CTRL／MBUS_MSG 七个实参记录验证；判不出返回 null（不猜）。 */
function pinSeqAfter(doc, from, lim) {
  const end = Math.min(lim, from + 40, doc.length - 2)
  for (let e = Math.max(1, from); e < end; e++) {
    if (doc[e] !== 0x03 || doc[e + 1] !== 0x01) continue
    if (doc[e - 1] === 0 && doc[e - 2] === 0 && doc[e - 3] === 0 && doc[e - 4] === 0) return doc[e - 5]
    return doc[e - 3]
  }
  return null
}

/** 区间内的实参（操作数 / 指针 `02 01` / 常数）＋各自引脚序号 */
function scanBoxArgs(data, a, b) {
  const out = []
  for (let p = a; p < b - 12; p++) {
    let text = null, size = 0
    if (data[p] === 0x02 && (data[p + 1] === 0x00 || data[p + 1] === 0x01)) {
      const t = data[p + 2], area = data.readUInt32LE(p + 3), v = data.readUInt32LE(p + 7)
      if ([0x01, 0x02, 0x04, 0x08].includes(t) && AREA[area] !== undefined) {
        text = (data[p + 1] === 0x01 ? '&' : '') + fmtOperand(t, area, v); size = 11
      }
    }
    if (text === null) {
      const c = pinConstAt(data, p)
      if (c) { text = String(c.v); size = c.size }
    }
    if (text === null) continue
    out.push({ off: p, text, pin: pinSeqAfter(data, p + size, Math.min(b, p + size + 40)) })
    p += size - 1
  }
  return out
}

/** 盒级引脚表：把一段里的库调用盒逐个列出「引脚名 = 实参」。同一引脚的定义段/实例段自动去重。 */
function boxPinout(data, from, to) {
  const calls = []
  for (let i = Math.max(0, from); i < Math.min(to, data.length) - 12; i++) {
    if (data[i] !== 0xE9 || data[i + 1] !== 0x03) continue
    const nm = boxCallNameAt(data, i)
    if (nm) calls.push({ off: i, name: nm })
  }
  const L = []
  L.push(`## 盒级引脚表 0x${from.toString(16)}–0x${to.toString(16)}：${calls.length} 个库调用盒`)
  L.push('')
  for (const c of calls) {
    const table = LIB_PINS[c.name]
    const seen = new Set()
    const rows = []
    for (const a of scanBoxArgs(data, Math.max(from, c.off - 0x300), Math.min(to, c.off + 0x300))) {
      if (a.pin === null || a.pin < 1 || seen.has(a.pin)) continue
      if (table && a.pin > table.length) continue
      if (/^L6[0-3]\./.test(a.text)) continue // 库调用的 EN/ENO 暂存位，不是用户实参
      seen.add(a.pin)
      rows.push(`    - ${table && table[a.pin - 1] ? table[a.pin - 1] : '引脚#' + a.pin} = ${a.text}`)
    }
    L.push(`- \`0x${c.off.toString(16).toUpperCase()}\` **${c.name}**${table ? '' : '（无内置引脚表 → 只给引脚序号）'}`)
    L.push(...(rows.length ? rows : ['    - （盒前后各 0x300 内没有带引脚序号的实参）']))
  }
  L.push('')
  L.push('> 引脚名按 S7-200 SMART 标准库引脚顺序；表里没有的序号给「引脚#N」。')
  return L.join('\n')
}

// 强行解码：块级操作数流 + 库块接口
const OPS_TYPES = { 0x01: 'X', 0x02: 'B', 0x04: 'W', 0x08: 'D' }

function extractOpsStream(data, a, b) {
  const out = []
  for (let s = a; s < b - 11;) {
    if (data[s] === 0x02 && data[s + 1] === 0x00 && OPS_TYPES[data[s + 2]]) {
      const area = data.readUInt32LE(s + 3)
      const val = data.readUInt32LE(s + 7)
      const f = fmtOperand(data[s + 2], area, val)
      if (f && f !== '未连接') { out.push(f); s += 3; continue }
    }
    s += 1
  }
  return out
}

/** 库块/用户库块接口变量名：模式 02 00 <len u8> <名> */
function findInterface(data, a, b) {
  const rows = []
  for (let s = a; s < b - 20;) {
    if (data[s] === 0x02 && data[s + 1] === 0x00) {
      const ln = data[s + 2]
      if (ln > 0 && ln <= 24 && s + 3 + ln <= b) {
        const nm = gbk(data.subarray(s + 3, s + 3 + ln))
        if (/^[\u4e00-\u9fa5A-Za-z_][\u4e00-\u9fa5A-Za-z0-9_]{0,23}$/.test(nm)) {
          rows.push({ off: s, name: nm })
          s += 3 + ln
          continue
        }
      }
    }
    s += 1
  }
  return rows
}

/** 符号表区起始（旧版工程 hardcode 约定），新版工程用动态探测兜底 */
const SYMS_START = 0x64600
const SYS_SYMS_START = 0x65E1E
const SYMS_END = 0x6AA50

/** 符号表行允许的 area（I/Q/V/M/T/SM），其余（库接口 0x7D0 等）不是符号表 */
const SYM_AREAS = new Set([0x01, 0x02, 0x10, 0x20, 0x40, 0x200])

/** 符号表区动态探测：V2.4+ 保存的 .smart 符号表偏移不再固定 0x64600，
 *  hardcode 越界/落空会让用户表与系统表全解空（验证偏移可达 0x49A85）。
 *  返回 {start, sysStart, end}；解不出（<2 行）返回 null 由调用方回退 hardcode。 */
function findSymRange(data) {
  const rows = []
  for (let i = 0; i < data.length - 8; i++) {
    if (data[i] === 0x02 && data[i + 1] === 0x00) {
      const ln = data[i + 2] | (data[i + 3] << 8)
      if (ln > 0 && ln < 60 && i + 4 + ln + 12 <= data.length) {
        let j = i + 4 + ln
        if (data[j] === 0) j += 1
        // type 段不限于位（0x01）：V 区字/双字符号（VW/VD）该字节为 0x04/0x08，结构同为
        // `01 02 00 <type> <area:4> <addr:4>`。原判据只认 0x01，会把符号表开头几条 V 区符号
        // 排除在探测之外 —— 起点被定到第一条「位」符号，前面的 VW/VD 符号（验证：画面跳转=VW2000）整条丢失。
        if (data[j] === 0x01 && data[j + 1] === 0x02 && data[j + 2] === 0x00 && [0x01, 0x02, 0x04, 0x08].includes(data[j + 3])) {
          const d1 = data.readUInt32LE(j + 4)
          if (SYM_AREAS.has(d1)) {
            rows.push({ off: i, d1 })
            i = j + 11
          }
        }
      }
    }
  }
  if (rows.length < 2) return null
  const sysRow = rows.find(r => r.d1 === 0x200)
  return { start: rows[0].off, sysStart: (sysRow ?? rows[rows.length - 1]).off, end: rows[rows.length - 1].off + 0x400 }
}

function decodeSmartFile(file, outDir, base) {
  const raw = readFileSync(file)
  const { kind, version, want, data } = decodeContainer(raw)
  const projName = gbk(data.subarray(0x30, 0x36)).replace(/\0/g, '')
  const innerVer = gbk(data.subarray(0x15, 0x2D)).split('\0')[0]
  const pou = findPous(data)
  const heads = findHeads(data)
  const records = []
  let lastNm = '?'
  for (let k = 0; k < heads.length; k++) {
    const off = heads[k]
    let nxt = heads[k + 1] ?? off + 0x1000
    for (const { off: poff } of pou) { if (poff > off) { nxt = Math.min(nxt, poff); break } }
    let nm = findName(data, off, nxt)
    // 触点/线圈本身没有指令名，按元素类型直接标出来；只有指令盒才做"就近取名"，
    // 承来的名字前置 ? 标成推测（写成 "MOV_W?" 极易被当成 MOV_W 指令本身）。
    const elemKind = data[off + 2]
    if (nm !== '?') lastNm = nm
    else if (elemKind === 0x01) nm = '触点'
    else if (elemKind === 0x02) nm = '线圈'
    else nm = lastNm === '?' ? '?' : `?${lastNm}`
    const ops = extractOperands(data, off, nxt)
    let pouName = '(文件头)'
    for (const { off: poff, name: pnm } of pou) {
      if (poff <= off) pouName = pnm
      else break
    }
    records.push({ off: `0x${off.toString(16).toUpperCase().padStart(6, '0')}`, pou: pouName, instr: nm, operands: ops })
  }
  // 符号表区定位：hardcode 范围能解出（旧版工程）则保持原行为；全空（新版工程）则动态探测
  let sym = { start: SYMS_START, sysStart: SYS_SYMS_START, end: SYMS_END }
  if (Math.min(SYMS_START, data.length) >= data.length || findSymbols(data, Math.min(SYMS_START, data.length), Math.min(SYMS_END, data.length), { 0x01: 'I', 0x02: 'Q', 0x20: 'M', 0x40: 'T', 0x200: 'SM' }, false).length === 0) {
    const dyn = findSymRange(data)
    if (dyn) sym = dyn
  }
  const blockStreams = []
  const blockIfaces = []
  for (let k = 0; k < pou.length; k++) {
    const a = pou[k].off
    const b = Math.min(k + 1 < pou.length ? pou[k + 1].off : data.length, sym.start)
    blockStreams.push({ name: pou[k].name, ops: extractOpsStream(data, a, b) })
    // 接口参数：parseIfaceParams 能解出 L 地址与类型（旧版用 findInterface，只取名字，导致
    // 子程序接口.tsv 的地址列写成 undefined、类型列全空）。解不出类型时才回退成纯名字表。
    const ifsTyped = parseIfaceParams(data, a, b).map(p => ({
      name: p.name,
      addr: fmtOperand(p.type, 0x2000, p.val),
      type: L_TYPE_NAME[p.type] ?? '',
    }))
    blockIfaces.push({
      name: pou[k].name,
      ifs: ifsTyped.length ? ifsTyped : findInterface(data, a, b).map(f => ({ name: f.name, addr: '', type: '' })),
    })
  }
  const userSyms = findSymbols(data, sym.start, sym.end, { 0x01: 'I', 0x02: 'Q', 0x20: 'M', 0x40: 'T', 0x200: 'SM' }, false)
  // 合并 V 区中文命名的用户变量符号，避免漏表
  for (const s of findVSymbols(data, sym.start, sym.end)) {
    if (!userSyms.some(u => u.addr === s.addr && u.name === s.name)) userSyms.push(s)
  }
  const sysSyms = findSymbols(data, sym.sysStart, sym.end, { 0x200: 'SM' }, true)
  // 未接线变量（供报告 2.7b 节）：有符号名但程序区 0 引用 —— "功能没接进程序"的第一判据
  const dangling = scanVarRefs(data, sym.start, sym.end, userSyms)

  const out = outDir ?? defaultArchiveDir(file, base)
  // 源文件指纹：报告是版本快照，工程一改偏移/操作数全变——写进报告与记录.json，用前可比对
  const st = statSync(file)
  const fingerprint = { file: basename(file), size: st.size, mtime: st.mtime.toISOString() }
  let staleWarn = ''
  {
    const prevJson = join(out, '记录.json')
    if (existsSync(prevJson)) {
      try {
        const prev = JSON.parse(readFileSync(prevJson, 'utf8')).fingerprint
        if (prev && (prev.size !== fingerprint.size || prev.mtime !== fingerprint.mtime)) {
          staleWarn = `⚠️ 源文件已变更：旧 ${prev.size} B / ${prev.mtime} → 新 ${fingerprint.size} B / ${fingerprint.mtime}；本目录原报告对应旧版本，已覆盖。`
        }
      } catch { /* 旧记录损坏，忽略 */ }
    }
  }
  const peerWarn = findStalePeers(file, base, out, fingerprint)
  mkdirSync(out, { recursive: true })
  // 网络行元数据（供解码报告 2.8 节）：行首 01 00 00 03 01，行内盒序列 01 01 00 00 00
  const netRows = []
  {
    let ni = 0
    while (ni < data.length - 5) {
      const p = data.indexOf(0x01, ni)
      if (p < 0 || p > data.length - 5) break
      if (data[p] === 0x01 && data[p + 1] === 0x00 && data[p + 2] === 0x00 && data[p + 3] === 0x03 && data[p + 4] === 0x01) {
        let q = p + 5
        let boxCnt = 0
        while (q < data.length - 4) {
          if (data[q] === 0x01 && data[q + 1] === 0x01 && data[q + 2] === 0x00 && data[q + 3] === 0x00 && data[q + 4] === 0x00) { boxCnt += 1; q += 5; continue }
          if (data[q] === 0x01 && data[q + 1] === 0x00 && data[q + 2] === 0x00 && data[q + 3] === 0x03 && data[q + 4] === 0x01) break
          q += 1
        }
        netRows.push({ off: p, boxes: boxCnt })
        ni = p + 5
      } else {
        ni += 1
      }
    }
  }
  // 符号属性/默认值表（供 2.9 节）：默认值 01 01 00 00 00 01 00 00 00 00 00 00 00 <val4>；属性（符号ID引用）01 01 02 00 00 00 01 03 01
  const symDefaults = []
  const symAttrs = []
  {
    const HEAD_DEFAULT = Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    const HEAD_ATTR = Buffer.from([0x01, 0x01, 0x02, 0x00, 0x00, 0x00, 0x01, 0x03, 0x01])
    let p = 0
    while (true) {
      const j = data.indexOf(HEAD_DEFAULT, p)
      if (j < 0) break
      symDefaults.push({ off: j, value: data.readUInt32LE(j + 13), idx: data[j + 22] })
      p = j + 1
    }
    p = 0
    while (true) {
      const j = data.indexOf(HEAD_ATTR, p)
      if (j < 0) break
      symAttrs.push({ off: j })
      p = j + 1
    }
  }
  const pouStructures = pou.map((p, k) => {
    const bEnd = k + 1 < pou.length ? pou[k + 1].off : data.length
    return { name: p.name, iface: parseIfaceParams(data, p.off, bEnd), calls: findCallSites(data, p.name, pou).length }
  })
  // 落盘形态：AI 件＋人看件分两路，同一批记录只落一处。
  // 仍写 解码报告.md 与 记录.json：前者现在是人看入口＋AI 索引，后者是兄弟工具（地址占用/变量使用）的输入与已解码目录的识别凭据。
  const reportText = buildSmReport(kind, version, want, projName, innerVer, pou, records, userSyms, sysSyms, blockStreams, blockIfaces, netRows, symDefaults, symAttrs, pouStructures, fingerprint, dangling)
  writeFileSync(join(out, '记录.json'), JSON.stringify({ project: projName, fingerprint, records, userSyms, sysSyms, blockStreams, blockIfaces }, null, 2), 'utf8')
  // 全文文本全录（GBK 中文 + ASCII，含注释/变量名/HMI 标签/系统说明）：支撑"程序里有没有 XX 内容/关键词"类查询
  const texts = extractTexts(data)
  writeFileSync(join(out, '字符串全录.txt'), texts.map(t => `0x${t.off.toString(16).padStart(6, '0')}\t${t.text}`).join('\n'), 'utf8')
  let pack = null
  try {
    pack = writeSmartPack({
      out, projName, fingerprint, reportText, smartPath: file,
      container: (reportText.match(/容器: (.+)/) || [])[1],
      version: innerVer,
      records, userSyms, sysSyms, blockStreams, blockIfaces,
      blockStats: pouStructures,
    })
  } catch (e) {
    // 打包失败不能让解码整个失败：退回旧报告，保证 解码报告.md/记录.json 这对识别凭据仍在
    writeFileSync(join(out, '解码报告.md'), reportText, 'utf8')
    pack = { fail: String(e.message) }
  }
  const byPou = {}
  for (const r of records) (byPou[r.pou] ??= []).push(r)
  const stats = Object.entries(byPou).map(([p, rs]) => `${p}(${rs.length})`).join(' ')
  writeSourceRecord(out, file, st)
  return {
    outdir: out,
    proceed: `${staleWarn ? staleWarn + '\n' : ''}${peerWarn.length ? `⚠️ 发现同源旧归档（与当前原件指纹不一致，结论已过期，别引用）：${peerWarn.join('；')}\n` : ''}源文件指纹: ${fingerprint.size.toLocaleString()} B / ${fingerprint.mtime}\n`
      + `目录（AI 先读这一份；够用就别再读别的文件）: ${join(out, '00-目录.md')}\n`
      + `块统计: ${stats}\n`
      + `取数方法写在目录的「怎么查」一节（按地址/按块/按网络/按子程序取命中段，不要整份读文件）\n`
      + `拓扑保真：程序.lad 已改为原生 LAD 文字梯形图（网络号＝工程编号）；单段也可用 ladder-auto / smart-lad`
      + (pack?.fail ? `\n⚠️ 分件打包失败（已退回旧版单份报告）：${pack.fail}` : ''),
  }
}

/** 单次解析 .smart（复用 decodeSmartFile 的块/指令/符号表逻辑，不写报告文件，供 smartDiff 使用） */
function parseSmartOnce(file) {
  const raw = readFileSync(file)
  const { data } = decodeContainer(raw)
  const projName = gbk(data.subarray(0x30, 0x36)).replace(/\0/g, '')
  const innerVer = gbk(data.subarray(0x15, 0x2D)).split('\0')[0]
  const pou = findPous(data)
  const heads = findHeads(data)
  const records = []
  for (let k = 0; k < heads.length; k++) {
    const off = heads[k]
    let nxt = heads[k + 1] ?? off + 0x1000
    for (const { off: poff } of pou) { if (poff > off) { nxt = Math.min(nxt, poff); break } }
    const nm = findName(data, off, nxt) // 真实名（调用盒内嵌块名优先），不做 lastNm 继承
    const ops = extractOperands(data, off, nxt)
    let pouName = '(文件头)'
    for (const { off: poff, name: pnm } of pou) { if (poff <= off) pouName = pnm; else break }
    records.push({ off: `0x${off.toString(16).toUpperCase().padStart(6, '0')}`, pou: pouName, instr: nm, operands: ops })
  }
  let sym = { start: SYMS_START, sysStart: SYS_SYMS_START, end: SYMS_END }
  if (Math.min(SYMS_START, data.length) >= data.length || findSymbols(data, Math.min(SYMS_START, data.length), Math.min(SYMS_END, data.length), { 0x01: 'I', 0x02: 'Q', 0x20: 'M', 0x40: 'T', 0x200: 'SM' }, false).length === 0) {
    const dyn = findSymRange(data)
    if (dyn) sym = dyn
  }
  const blockStreams = []
  for (let k = 0; k < pou.length; k++) {
    const a = pou[k].off
    const b = Math.min(k + 1 < pou.length ? pou[k + 1].off : data.length, sym.start)
    blockStreams.push({ name: pou[k].name, ops: extractOpsStream(data, a, b) })
  }
  const userSyms = findSymbols(data, sym.start, sym.end, { 0x01: 'I', 0x02: 'Q', 0x20: 'M', 0x40: 'T', 0x200: 'SM' }, false)
  // 合并 V 区中文命名的用户变量符号，避免漏表
  for (const s of findVSymbols(data, sym.start, sym.end)) {
    if (!userSyms.some(u => u.addr === s.addr && u.name === s.name)) userSyms.push(s)
  }
  const sysSyms = findSymbols(data, sym.sysStart, sym.end, { 0x200: 'SM' }, true)
  // 接口表（含工程内自带的库块）供原生调用盒补参数类型；引脚名与方向由原生引脚标签决定，不依赖本表。
  const blockIfaces = []
  for (let k = 0; k < pou.length; k++) {
    const a = pou[k].off
    const b = Math.min(k + 1 < pou.length ? pou[k + 1].off : data.length, sym.start)
    const ifsTyped = parseIfaceParams(data, a, b).map(p => ({ name: p.name, addr: fmtOperand(p.type, 0x2000, p.val), type: L_TYPE_NAME[p.type] ?? '' }))
    blockIfaces.push({ name: pou[k].name, ifs: ifsTyped.length ? ifsTyped : findInterface(data, a, b).map(f => ({ name: f.name, addr: '', type: '' })) })
  }
  return { projName, innerVer, records, blockStreams, userSyms, sysSyms, blockIfaces }
}

/** 新旧 SMART 工程对比（块清单/主程序调用链/I-O 引用/符号表差异），输出 markdown 报告
 *  判据：调用盒内嵌块名 + I/O 锚点判定。 */
function smartDiff(oldFile, newFile, outDir, base) {
  const o = parseSmartOnce(oldFile)
  const n = parseSmartOnce(newFile)
  const stat = (p) => { const m = new Map(); for (const r of p.records) m.set(r.pou, (m.get(r.pou) ?? 0) + 1); return m }
  const oM = stat(o), nM = stat(n)
  const chain = (p) => {
    const names = []
    for (const r of p.records) {
      if (r.pou !== '主程序') continue
      if (!r.instr || r.instr === '?' || r.instr === '') continue
      const last = names[names.length - 1]
      if (last !== r.instr) names.push(r.instr)
    }
    return names.join(' → ')
  }
  const ioOf = (p) => {
    const byBlock = new Map()
    for (const b of p.blockStreams) {
      const io = [...new Set(b.ops.filter(x => /^(I|Q)\d+\.\d+$/.test(x)))].sort()
      if (io.length) byBlock.set(b.name, io)
    }
    const all = [...new Set([...byBlock.values()].flat())].sort()
    return { byBlock, all }
  }
  const nIO = ioOf(n), oIO = ioOf(o)
  const L = []
  L.push(`# SMART 工程对比：${n.projName}（新） vs ${o.projName}（旧）`)
  L.push(`- 版本：新 ${n.innerVer}；旧 ${o.innerVer}`)
  L.push('\n## 1. 块清单差异（指令记录数）')
  L.push('| 块 | 新 | 旧 | 状态 |')
  L.push('|---|---|---|---|')
  for (const b of [...new Set([...oM.keys(), ...nM.keys()])]) {
    const x = nM.get(b) ?? 0, y = oM.get(b) ?? 0
    let st = '相同'
    if (x === 0) st = '**新工程缺失**'
    else if (y === 0) st = '新工程独有'
    else if (x < y * 0.7) st = `缩水 ${x}/${y}`
    else if (x > y * 1.3) st = `扩充 ${x}/${y}`
    L.push(`| ${b} | ${x} | ${y} | ${st} |`)
  }
  L.push('\n## 2. 主程序调用链（调用盒内嵌块名）')
  L.push(`- 新: ${chain(n) || '(未解码到)'}`)
  L.push(`- 旧: ${chain(o) || '(未解码到)'}`)
  L.push('\n## 3. I/O 引用对比（块级汇总）')
  L.push(`- 新输入: ${nIO.all.filter(x => x.startsWith('I')).join(' ') || '无'}`)
  L.push(`- 旧输入: ${oIO.all.filter(x => x.startsWith('I')).join(' ') || '无'}`)
  L.push(`- 新输出: ${nIO.all.filter(x => x.startsWith('Q')).join(' ') || '无'}`)
  L.push(`- 旧输出: ${oIO.all.filter(x => x.startsWith('Q')).join(' ') || '无'}`)
  L.push(`- 新有旧无: ${nIO.all.filter(x => !oIO.all.includes(x)).join(' ') || '无'}`)
  L.push(`- 旧有新无: ${oIO.all.filter(x => !nIO.all.includes(x)).join(' ') || '无'}`)
  L.push('\n### 新工程输出驱动分布（按块）')
  for (const [b, ios] of nIO.byBlock) L.push(`- ${b}: ${ios.join(' ')}`)
  L.push('\n### 旧工程输出驱动分布（按块）')
  for (const [b, ios] of oIO.byBlock) L.push(`- ${b}: ${ios.join(' ')}`)
  L.push('\n## 4. 符号表差异（用户表）')
  const symKeys = (p) => new Set(p.userSyms.map(s => `${s.addr}=${s.name}`))
  const nS = symKeys(n), oS = symKeys(o)
  L.push(`- 新: ${nS.size} 条；旧: ${oS.size} 条`)
  for (const s of nS) if (!oS.has(s)) L.push(`- 新增: ${s}`)
  for (const s of oS) if (!nS.has(s)) L.push(`- 移除: ${s}`)
  if (nS.size === 0 && oS.size === 0) L.push('（两工程均无用户符号表，或版本格式未支持）')
  L.push('\n## 5. 变量引用变化（引用计数对比法）')
  L.push('> 判据：**加标签/改注释/重新导出 = 引用计数不变**；某个变量引用数骤降/消失 = 代码被改动或两版不同源。')
  L.push('> 注意 "加标签" 会同步新增符号表条目（见第 4 节），但不会减少代码引用——第 4 节新增 + 本节无变化 才可判定为"仅加标签"。')
  const refCount = (p) => {
    const m = new Map()
    for (const r of p.records) for (const o of r.operands) if (/^[VM]/.test(o)) m.set(o, (m.get(o) ?? 0) + 1)
    return m
  }
  const nR = refCount(n), oR = refCount(o)
  const vars5 = [...new Set([...nR.keys(), ...oR.keys()])].sort()
  let any5 = false
  for (const v of vars5) {
    const a = nR.get(v) ?? 0, b = oR.get(v) ?? 0
    if (a === b) continue
    if (a === 0) { any5 = true; L.push(`- \`${v}\` 旧 ${b} → 新 0：**引用消失**（代码改动，非标签）`) }
    else if (b === 0) { any5 = true; L.push(`- \`${v}\` 旧 0 → 新 ${a}：**新增引用**`) }
    else if (a < b * 0.5) { any5 = true; L.push(`- \`${v}\` 旧 ${b} → 新 ${a}：骤降 **存疑**`) }
    else if (a > b * 1.5) { any5 = true; L.push(`- \`${v}\` 旧 ${b} → 新 ${a}：骤增 **存疑**`) }
  }
  if (!any5) L.push('- 无显著引用变化（仅标签/注释/导出差异的可能性大）')
  const report = L.join('\n')
  const out = outDir ?? defaultArchiveDir(newFile, base)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, '对比报告.md'), report, 'utf8')
  return { proceed: `对比报告: ${join(out, '对比报告.md')}`, report }
}

// ─────────────── SMART 子程序内部结构解析（讲解"XX 子程序怎么写"用） ───────────────

const BOX_PIN_NAMES = new Set(['EN', 'ENO', 'IN', 'IN1', 'IN2', 'IN3', 'IN4', 'OUT', 'OUT1', 'OUT2', 'N'])

/** 指令盒头：01 01 00 00 00 <1~2 字节序号> 03 01 */
function isBoxHead(data, i) {
  if (!(data[i] === 1 && data[i + 1] === 1 && data[i + 2] === 0 && data[i + 3] === 0 && data[i + 4] === 0)) return false
  const b5 = data[i + 5], b6 = data[i + 6], b7 = data[i + 7]
  if (b5 <= 0x0f && b6 === 0x03 && b7 === 0x01) return true
  return b5 <= 0x0f && b6 <= 0x0f && b7 === 0x03 && data[i + 8] === 0x01
}

/** 盒内元素按偏移顺序提取：指令名/引脚(ASCII)、名称(GBK)、操作数对。每轮必前进 + 迭代上限。 */
function scanBoxElements(data, a, b) {
  const instr = [], pins = [], names = [], ops = []
  let i = a, guard = 0
  const cap = (b - a) * 2 + 64
  while (i < b) {
    if (++guard > cap) break
    if (data[i] === 0x02 && data[i + 1] === 0x00) {
      const t = data[i + 2]
      if ([0x01, 0x02, 0x04, 0x08].includes(t) && i + 11 <= b) {
        const area = data.readUInt32LE(i + 3)
        const val = data.readUInt32LE(i + 7)
        if (AREA[area] !== undefined) { ops.push(fmtOperand(t, area, val)); i += 11; continue }
      }
      const len = data[i + 2] | (data[i + 3] << 8)
      if (len > 0 && len < 40 && i + 4 + len < b && data[i + 4 + len] === 0) {
        const nb = data.subarray(i + 4, i + 4 + len)
        let ok = true
        for (const x of nb) if (x !== 0 && x < 0x20 && x < 0x81) { ok = false; break }
        if (ok) {
          const nm = gbk(nb).trim()
          if (nm) { names.push(nm); i += 4 + len; continue }
        }
      }
    }
    const c = data[i]
    if (c >= 0x20 && c < 0x7f) {
      let j = i
      while (j < b && data[j] >= 0x20 && data[j] < 0x7f) j++
      const s = data.subarray(i, j).toString('ascii')
      if (/^[A-Z][A-Z0-9_]{1,20}$/.test(s) || /^[<>=]{1,2}[A-Z]{1,2}$/.test(s)) {
        if (BOX_PIN_NAMES.has(s)) pins.push(s)
        else instr.push(s)
      }
      i = j > i ? j : i + 1
      continue
    }
    if (c >= 0x81 && i + 1 < b) {
      let j = i
      while (j + 1 < b && data[j] >= 0x81 && data[j + 1] >= 0x40) j += 2
      if (j > i) { const s = gbk(data.subarray(i, j)); if (s) names.push(s); i = j; continue }
    }
    i += 1
  }
  return { instr, pins, names: names.filter(n => n && !n.includes('\uFFFD')), ops }
}

/** 接口参数表：`02 00 <len u16> <GBK 名>` 后 48B 内紧跟 L 区操作数 → {name, type, val}
 *  只在块末尾 0x1000 字节内解析（接口表在块尾部），并过滤空名/乱码/重复，避免把指令名当参数名。 */
function parseIfaceParams(data, a, b) {
  const res = []
  const seen = new Set()
  let i = Math.max(a, b - 0x1000), guard = 0
  const cap = (b - i) * 2 + 64
  while (i < b - 15) {
    if (++guard > cap) break
    if (data[i] === 0x02 && data[i + 1] === 0x00) {
      const len = data[i + 2] | (data[i + 3] << 8)
      if (len > 0 && len < 40 && i + 4 + len + 11 <= b && data[i + 4 + len] === 0) {
        const nb = data.subarray(i + 4, i + 4 + len)
        let ok = true
        for (const x of nb) if (x !== 0 && x < 0x20 && x < 0x81) { ok = false; break }
        if (ok) {
          const nm = gbk(nb).trim()
          if (nm && /[\p{L}\p{N}]/u.test(nm) && !nm.includes('\uFFFD') && !seen.has(nm)) {
            let hit = null
            const lim = Math.min(b, i + 4 + len + 48)
            for (let j = i + 4 + len; j + 11 <= lim; j++) {
              if (data[j] === 0x02 && data[j + 1] === 0x00 && [0x01, 0x02, 0x04, 0x08].includes(data[j + 2])) {
                const area = data.readUInt32LE(j + 3)
                const val = data.readUInt32LE(j + 7)
                if (area === 0x2000) { hit = { type: data[j + 2], val }; break }
              }
            }
            if (hit) { res.push({ name: nm, ...hit }); seen.add(nm); i += 4 + len; continue }
          }
        }
      }
    }
    i += 1
  }
  return res
}

/** 调用点：`E9 03 .. 01 00 02 00 03 00 <被调块名 GBK>` → 所属块 + 实参操作数 */
function findCallSites(data, name, pou) {
  const res = []
  for (let i = 0; i < data.length - 20; i++) {
    if (data[i] !== 0xE9 || data[i + 1] !== 0x03) continue
    if (!(data[i + 3] === 0x01 && data[i + 4] === 0x00 && data[i + 5] === 0x02 && (data[i + 6] === 0x00 || data[i + 6] === 0x09) && data[i + 7] === 0x03 && data[i + 8] === 0x00)) continue
    let e = i + 9
    while (e < data.length && data[e] !== 0 && e - i < 60) e++
    const nm = gbk(data.subarray(i + 9, e)).trim()
    if (nm !== name) continue
    let h = i
    while (h > i - 0x500 && h > 0 && !isBoxHead(data, h)) h--
    let t = i + 9
    while (t < data.length - 12 && t < i + 0x300 && !isBoxHead(data, t)) t++
    const ops = extractOperands(data, h, Math.min(t, i + 0x300))
    let owner = '(文件头)'
    for (const p of pou) { if (p.off <= h) owner = p.name; else break }
    res.push({ off: h, owner, ops })
  }
  return res
}

const L_TYPE_NAME = { 0x01: 'BOOL', 0x02: 'BYTE', 0x04: 'INT/WORD', 0x08: 'DWORD' }

/** 生成子程序内部结构报告（markdown） */
function buildPouStructureReport(file, data, pou, pouFilter) {
  const projName = gbk(data.subarray(0x30, 0x36)).replace(/\0/g, '')
  const L = []
  L.push('# S7-200 SMART 子程序内部结构')
  L.push('')
  L.push('> ✓ 网络拓扑（并联/串联/多分支）与沿触点（P/N）**从工程的原生 LAD 单元直接还原**：用工具 `smart-lad` 或 `ladder-auto`（底层 `assets/smart-native-lad.mjs`）按块、按原生网络号出文字梯形图；含多行库调用盒或版本不支持的网络明确标未校验。比较指令语法可用 `smart-opcal` 拿导出的 STL 核对，导出 STL 作交叉核对。')
  L.push('')
  L.push(`- 源文件: \`${file}\``)
  L.push(`- 项目名: ${projName || '—'}；块数: ${pou.length}`)
  L.push('')
  const targets = pouFilter ? pou.filter(p => p.name === pouFilter) : pou
  if (!targets.length) {
    L.push(`> 未找到块「${pouFilter}」；可用块名：${pou.map(p => p.name).join('、')}`)
    return L.join('\n')
  }
  for (const t of targets) {
    const idx = pou.indexOf(t)
    const a = t.off
    const b = idx + 1 < pou.length ? pou[idx + 1].off : data.length
    const heads = []
    for (let i = a; i < b - 12; i++) if (isBoxHead(data, i)) heads.push(i)
    const boxes = heads.map((h, k) => ({ off: h, ...scanBoxElements(data, h, k + 1 < heads.length ? heads[k + 1] : b) }))
    const iface = parseIfaceParams(data, a, b)
    const calls = findCallSites(data, t.name, pou)
    L.push(`## 块：${t.name}`)
    L.push('')
    L.push(`- 区间: 0x${a.toString(16).toUpperCase()} ~ 0x${b.toString(16).toUpperCase()}；盒数: ${boxes.length}`)
    L.push('')
    if (iface.length) {
      L.push('### 接口参数（L 区）')
      L.push('')
      L.push('| 参数名 | L 地址 | 类型 |')
      L.push('|---|---|---|')
      for (const p of iface) L.push(`| ${p.name} | ${fmtOperand(p.type, 0x2000, p.val)} | ${L_TYPE_NAME[p.type] ?? '?'} |`)
      L.push('')
    }
    L.push('### 内部结构（盒级，按偏移顺序）')
    L.push('')
    boxes.forEach((bx, k) => {
      const parts = []
      if (bx.instr.length) parts.push(`指令 **${bx.instr.join(' / ')}**`)
      if (bx.pins.length) parts.push(`引脚 ${bx.pins.join('/')}`)
      if (bx.ops.length) parts.push(`操作数 \`${bx.ops.join('; ')}\``)
      if (bx.names.length) parts.push(`名称 ${bx.names.join('; ')}`)
      L.push(`${k + 1}. \`0x${bx.off.toString(16).toUpperCase()}\` — ${parts.join('　·　') || '（元数据/空）'}`)
    })
    L.push('')
    if (calls.length) {
      L.push('### 调用点')
      L.push('')
      L.push('| 所属块 | 调用盒偏移 | 实参操作数 |')
      L.push('|---|---|---|')
      for (const c of calls) L.push(`| ${c.owner} | \`0x${c.off.toString(16).toUpperCase()}\` | ${c.ops.join('; ') || '—'} |`)
      L.push('')
    }
  }
  return L.join('\n')
}

function decodeSmartPouStructure(file, pouFilter) {
  const raw = readFileSync(file)
  const { data } = decodeContainer(raw)
  const pou = findPous(data)
  const report = buildPouStructureReport(file, data, pou, pouFilter)
  return { proceed: report, report }
}

function decodeSmartLib(file, outDir, base) {  const raw = readFileSync(file)
  const { version, data } = decodeContainer(raw)
  const texts = extractTexts(data)
  const vars = []
  const seen = new Set()
  for (const { text } of texts) {
    if (/^[A-Za-z_][A-Za-z0-9_]{1,24}$/.test(text) && !seen.has(text)) {
      seen.add(text)
      vars.push(text)
    }
  }
  const comments = texts.filter(t => t.text.length > 30 && /[A-Za-z]/.test(t.text)).slice(0, 200).map(t => t.text)
  const out = outDir ?? defaultArchiveDir(file, base)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, '库解码.md'), buildLibReport(version, vars, comments), 'utf8')
  writeFileSync(join(out, '字符串全录.txt'), texts.map(t => `0x${t.off.toString(6, 16)}\t${t.text}`).join('\n'), 'utf8')
  return {
    proceed: `库报告: ${join(out, '库解码.md')}\n字符串全录: ${join(out, '字符串全录.txt')}\n变量 ${vars.length} 个、注释串 ${comments.length} 条`,
  }
}

function buildSmReport(kind, version, want, projName, innerVer, pou, records, userSyms, sysSyms, blockStreams, blockIfaces, netRows = [], symDefaults = [], symAttrs = [], pouStructures = [], fingerprint = null, dangling = []) {
  const L = []
  L.push(`# S7-200 SMART「${projName || '(未命名)'}」解码报告`)
  L.push('')
  L.push(`- 容器: ${kind === 'project' ? 'SH3' : 'DEM'} + zlib → ${want.toLocaleString()} B 内部文档`)
  L.push(`- 文档版本: ${innerVer}；项目名: ${projName || '—'}；块顺序与项目树一致`)
  if (fingerprint) L.push(`- **源文件指纹**: ${fingerprint.size.toLocaleString()} B，${fingerprint.mtime}（用本报告前先核对当前源文件；不一致说明报告已过期，须重新解码）`)
  L.push('')
  L.push('## 1. 程序块清单')
  L.push('')
  L.push('| 顺序 | 块名 |')
  L.push('|---|---|')
  pou.forEach((p, k) => L.push(`| ${k + 1} | ${p.name} |`))
  L.push('')
  L.push('## 2. 指令序列（按块）')
  L.push('')
  let cur = null
  for (const r of records) {
    if (r.pou !== cur) {
      L.push('')
      L.push(`### ${r.pou}`)
      L.push('')
      L.push('| 偏移 | 指令 | 操作数 |')
      L.push('|---|---|---|')
      cur = r.pou
    }
    L.push(`| ${r.off} | ${r.instr} | ${r.operands.join('; ') || '—'} |`)
  }
  L.push('')
  L.push('## 2.5 强行解码：库块接口 + 块级操作数流')
  L.push('')
  L.push('> 库块与用户库子程序（无标准指令盒头，内部结构不可见），')
  L.push('> 接口变量与操作数以 02 00 type area addr 对形式直接存储。下表按块列出接口名与全部操作数流（指令名不可复原，逻辑靠数据流解读）。')
  L.push('')
  for (let k = 0; k < blockIfaces.length; k++) {
    const n = blockIfaces[k].name
    const ifs = blockIfaces[k].ifs
    const ops = blockStreams[k].ops
    L.push(`### ${n}`)
    L.push('')
    if (ifs.length) L.push(`- 接口变量: ${ifs.map(f => `\`${f.name}\``).join(', ')}`)
    if (ops.length) {
      const shown = ops.slice(0, 400).join(' ')
      L.push(`- 操作数流(${ops.length}): ${shown}${ops.length > 400 ? ' …（已截断，完整见记录.json）' : ''}`)
    } else {
      L.push('- 操作数流: （无）')
    }
    L.push('')
  }
  L.push('## 2.6 功能级扫描：算术/换算指令链（找"比例/速比/换算/档位"功能看这里）')
  L.push('')
  L.push('> ① 不要按中文符号名搜索——速比/换算系数常以无名 VW 变量实现（有算术链=有换算功能，无名字≠无功能）；')
  L.push('> ② 除号常被实现为"乘倒数/移位/比较分档"，档位判别 = 同一变量与多个阈值比较（典型为 MUL_x 后跟一组比较）；')
  L.push('> ③ 比例/速度类功能三条典型实现路径：算术链（乘除）、比较分档（阈值组）、定时/计数换算（INC+T 定时器 测周期）。')
  L.push('')
  const ARITH = /^(MUL_I|MUL_DI|MUL_R|DIV_I|DIV_DI|DIV_R|ADD_I|ADD_DI|ADD_R|SUB_I|SUB_DI|SUB_R|SHL_DW|SHR_DW|WAND_DW|WOR_DW|WXOR_DW|BCD_I|I_BCD|I_B|B_I|S_ITR)$/
  let arithRows = records.filter(r => ARITH.test(r.instr))
  if (arithRows.length === 0) {
    L.push('- （本工程无解码出的算术/换算指令——可能被含在库块操作数流中，见 2.5 节）')
  } else {
    L.push('| 块 | 偏移 | 指令 | 操作数 |')
    L.push('|---|---|---|---|')
    for (const r of arithRows) L.push(`| ${r.pou} | ${r.off} | ${r.instr} | ${r.operands.join('; ') || '—'} |`)
  }
  L.push('')
  // 档位判别：同一变量≥2 次参与的比较类大盒子（MOV_W 混合盒无法逐条切分时，提示按操作数流比对）
  L.push('## 2.7 信号流：变量引用分布（谁在读写谁——按引用条数排序，前 60）')
  L.push('')
  L.push('> 简单指令盒（INC/MUL/MOV 等）的操作数存于编译参数区，盒内只有模板 ID，直接读不出；')
  L.push('> 用"变量引用分布"从数据流补全——查某个变量（如速比）被哪些块的哪些指令引用，两端对照即得逻辑。')
  L.push('')
  const refs = new Map()   // 地址 -> Map("块@偏移(指令)" -> 该记录内出现次数)
  for (const r of records) {
    for (const o of r.operands) {
      // 排除 Modbus 通信区（VB4000/VB425x 等），否则前 60 全被通信变量占满
      if (/^[VM]/.test(o) && !/^VB(4?256|4?255|4?253|4?252|4000|4001|4002|4256|4255|4253|4252)\b/.test(o)) {
        if (!refs.has(o)) refs.set(o, new Map())
        const mm = refs.get(o)
        const k = `${r.pou}@${r.off}(${r.instr})`
        mm.set(k, (mm.get(k) ?? 0) + 1)
      }
    }
  }
  const named = new Set(userSyms.map(s => s.addr))
  const total = (mm) => [...mm.values()].reduce((a, b) => a + b, 0)
  // 读/写判据：同一盒内出现 ≥2 次必是 OUT（写）——3 引脚盒的 OUT 在两个「对」里各出现一次
  const isWrite = (mm) => [...mm.values()].some(c => c >= 2)
  const sorted = [...refs.entries()].sort((a, b) => {
    const na = named.has(a[0]) ? 1 : 0
    const nb = named.has(b[0]) ? 1 : 0
    if (na !== nb) return nb - na
    return total(b[1]) - total(a[1])
  }).slice(0, 60)
  L.push('| 变量 | 引用数 | 读/写 | 位置（前 6 条，×n = 同一盒内出现 n 次） |')
  L.push('|---|---|---|---|')
  if (sorted.length === 0) L.push('- （无）')
  for (const [v, mm] of sorted) {
    const pos = [...mm.entries()].slice(0, 6).map(([k, c]) => (c > 1 ? `${k}×${c}` : k)).join(' ')
    L.push(`| \`${v}\` | ${total(mm)} | ${isWrite(mm) ? '写' : '读?'} | ${pos}${mm.size > 6 ? ' …' : ''} |`)
  }
  L.push('')
  L.push('> 读/写判据（推定）：**同一盒内出现 ≥2 次 = 写**（3 引脚盒的 OUT 在两个引脚对里各出现一次）；只出现 1 次记"读?"——')
  L.push('> 两引脚盒（MOV_W／INC_W）的 OUT 也只出现一次，要按同记录最后一位人工确认（引脚级定位用 smart-pin-dump）。')
  L.push('')
  L.push('## 2.7b 未接线变量（有符号名、程序区 0 次引用）')
  L.push('')
  L.push('> 读法：这些变量在符号表里活着，但程序里没有任何操作数引用 —— 遇到「XX 功能为什么没生效 / 屏上值为什么不变」时，先查这张表。')
  L.push('> 典型成因：加功能只建了变量没画链、改版时删掉了一段逻辑、HMI 还在写一个 PLC 不读的地址。')
  L.push('> 判定法：字节级精确匹配操作数编码 `02 00 <type> <area:4> <addr:4>`，只在程序区计数（符号表区已排除，否则全表误报）。')
  L.push('')
  {
    const junk = (n) => /^Symbol_\d+$/.test(n ?? '')
    const func = dangling.filter(d => /^V/.test(d.addr) && !junk(d.name))
    const mbit = dangling.filter(d => /^M/.test(d.addr) && !junk(d.name))
    const sysCnt = dangling.length - func.length - mbit.length
    if (func.length === 0 && mbit.length === 0) {
      L.push('- （无：所有有名字的功能变量都在程序里被引用过）')
    } else {
      if (func.length) {
        L.push(`- **V 区（功能参数/窗口/结果，共 ${func.length} 个）** —— 屏上能改、程序不读，或算出来没人用，都落在这一组：`)
        L.push('')
        L.push('| 地址 | 符号名 |')
        L.push('|---|---|')
        for (const d of func) L.push(`| \`${d.addr}\` | ${d.name} |`)
        L.push('')
      }
      if (mbit.length) {
        L.push(`- **M 区（位，共 ${mbit.length} 个）**：`)
        L.push('')
        L.push('| 地址 | 符号名 |')
        L.push('|---|---|')
        for (const d of mbit) L.push(`| \`${d.addr}\` | ${d.name} |`)
        L.push('')
      }
    }
    if (sysCnt > 0) L.push(`- （另有 ${sysCnt} 个 PLC 系统位/自动生成的 \`Symbol_N\` 占位未引用，属正常，未列出）`)
  }
  L.push('')
  L.push('## 2.8 网络行结构（网络拓扑元数据：行首 01 00 00 03 01 + 盒序列 + 操作数计数）')
  L.push('')
  L.push('> 每行 = 梯形图一行：`01 00 00 03 01` 行首，盒序列 `01 01 00 00 00 <行号> <盒号> 03 01`，盒后为操作数计数 `<n> 00 00 03/04`（网络元数据盒无 02 00 操作数对）。')
  L.push('')
  L.push(`- 网络行总数: ${netRows.length}；首行 @${netRows[0] ? '0x' + netRows[0].off.toString(16) : '—'}；总盒数: ${netRows.reduce((s, r) => s + r.boxes, 0)}`)
  L.push('')
  L.push('## 2.9 符号属性/默认值表（条目头 01 01 02 00 00 00 01 03 01 = 符号ID引用；01 01 00 00 00 01 00 00 00 00 00 00 00 <值> = 默认值）')
  L.push('')
  L.push(`- 符号 ID 引用条目: ${symAttrs.length} 条（首末偏移: ${symAttrs.slice(0, 3).map(a => '0x' + a.off.toString(16).toUpperCase()).join(', ')}${symAttrs.length > 3 ? ' …' : ''}${symAttrs.length ? ' 末0x' + symAttrs[symAttrs.length - 1].off.toString(16).toUpperCase() : ''}）`)
  if (symDefaults.length === 0) {
    L.push('- 默认值条目: 0')
  } else {
    const cnt = {}
    for (const d of symDefaults) cnt[d.value] = (cnt[d.value] ?? 0) + 1
    L.push(`- 默认值条目: ${symDefaults.length} 条, 值分布: ${Object.entries(cnt).map(([v, n]) => `${v}×${n}`).join(' ; ')}`)
    L.push('')
    L.push('| 偏移 | 默认值 | 序号 |')
    L.push('|---|---|---|')
    for (const d of symDefaults.slice(0, 20)) L.push(`| 0x${d.off.toString(16).toUpperCase()} | ${d.value} (0x${d.value.toString(16).toUpperCase()}) | ${d.idx} |`)
  }
  L.push('')
  L.push('## 3. 用户符号表')
  L.push('')
  L.push('| 地址 | 符号名 |')
  L.push('|---|---|')
  for (const s of userSyms) L.push(`| \`${s.addr}\` | ${s.name} |`)
  L.push(freeSpaceReport(userSyms, records))
  if (pouStructures.length) {
    L.push('## 3.5 子程序接口速查（参数 L 地址 + 调用点数）')
    L.push('')
    L.push('> 参数 L 地址由块尾接口记录解析；调用点数 = 全工程 `E9 03 .. <块名>` 调用盒计数。逐盒内部结构用工具 `smart-pou-structure`。')
    L.push('')
    for (const ps of pouStructures) {
      const ifc = ps.iface.length
        ? ps.iface.map(p => `\`${p.name}\`=${fmtOperand(p.type, 0x2000, p.val)}(${L_TYPE_NAME[p.type] ?? '?'})`).join('、')
        : '（无参数记录）'
      L.push(`- **${ps.name}**：调用 ${ps.calls} 处　参数：${ifc}`)
    }
    L.push('')
  }
  // 3.6 静态体检：Q 点多块引用（潜在双线圈）/ 符号表 I-Q 点未引用 / 有名字但程序未用
  {
    const qMap = new Map(), iMap = new Map()
    for (const b of blockStreams ?? []) {
      for (const op of b.ops ?? []) {
        if (!/^[QI]\d+\.\d+$/.test(op)) continue
        const tgt = op[0] === 'Q' ? qMap : iMap
        if (!tgt.has(op)) tgt.set(op, new Map())
        const mm = tgt.get(op)
        mm.set(b.name, (mm.get(b.name) ?? 0) + 1)
      }
    }
    L.push('## 3.6 静态体检')
    L.push('')
    const multiQ = [...qMap.entries()].filter(([, m]) => m.size > 1)
    L.push(`- **Q 输出点多块引用（潜在双线圈）**: ${multiQ.length ? '' : '无'}`)
    for (const [q, m] of multiQ) L.push(`  - \`${q}\`: ${[...m.entries()].map(([b, n]) => `${b}×${n}`).join('、')}`)
    const named = new Map()
    for (const s of userSyms ?? []) named.set(s.addr, s.name)
    const unused = [...named.entries()].filter(([addr]) => /^[IQ]\d+\.\d+$/.test(addr) && !iMap.has(addr) && !qMap.has(addr))
    L.push(`- **符号表 I/Q 点但程序未引用**: ${unused.length ? unused.map(([a, n]) => `\`${a}\`(${n})`).join('、') : '无'}`)
    const unnamedQ = [...qMap.keys()].filter(a => !named.has(a))
    L.push(`- **Q 点无符号名**: ${unnamedQ.length ? unnamedQ.map(a => `\`${a}\``).join('、') : '无'}`)
    L.push('')
  }
  L.push(vOverlapReport(records))
  L.push('## 4. 系统符号表')
  L.push('')
  L.push('| 地址 | 符号名 |')
  L.push('|---|---|')
  for (const s of sysSyms) L.push(`| \`${s.addr}\` | ${s.name} |`)
  L.push('')
  L.push('## 5. 说明')
  L.push('')
  L.push('- 操作数格式 `02 00 <type> <area> <addr>`: type=0x01位/0x02字节/0x04字/0x08双字; area=I/Q/V/M/T/SM/L/库内部')
  L.push('- V 区位布尔显示为 `V{byte}.{bit}`（如 V101.3）；无名 V 位通常由 HMI 或库写入')
  L.push('- 计数器引用(区域码 0x80)显示为 C{n}：CTU/CTD 盒的计数器号、以及它被当位操作用的地方都落在这里；库存储区引用在 V 区，别混')
  L.push('- 库块代码受保护：工程内只有接口变量与操作数流（见 2.5 节），指令级 STL 仅在官方软件中可见')
  L.push('')
  return L.join('\n')
}

/** 地址占用与空闲段分析（加功能前的地址规划三查询）
 *  - 有符号名 → 一律不动（有名字的坑位可能是预留功能）
 *  - 无名字但程序已引用 → 也不动（如无名 VW202 在点动链在用）
 *  - 只从「无符号名 + 无程序引用 + 成组连续」的段里取
 *  type 前缀: W=VW D=VD B=VB X=位(按字节算)
 */
function freeSpaceReport(userSyms, records, ptrRefs) {
  const named = new Map()   // addr → name
  for (const s of userSyms) named.set(s.addr, s.name)
  const used = new Set()    // 程序引用过的地址（记录 operands 全扫）
  for (const r of records) for (const o of (r.operands ?? [])) used.add(o)
  // 指针实参（&地址）也是在用 —— 漏它会把 Modbus 缓冲区这类字节列进空闲段
  // （如 &VB160 作 MBUS_MSG 的 DataPtr 时覆盖 2 个字）。
  const ptrKnown = Array.isArray(ptrRefs)
  for (const r of (ptrRefs ?? [])) {
    used.add(String(r.name).replace(/^&/, ''))
    if (r.aName === 'V') for (let b = r.addr; b < r.addr + r.bytes; b++) used.add(`VB${b}`)
  }

  const parseV = (addr, pref) => {
    const m = new RegExp(`^${pref}(\\d+)$`).exec(addr)
    return m ? Number(m[1]) : null
  }
  const addrName = new Map() // 'W220' → 名字或 null
  for (const [addr, name] of named) {
    let key = null
    if (/^VW\d+$/.test(addr)) key = 'W' + addr.slice(2)
    else if (/^VD\d+$/.test(addr)) key = 'D' + addr.slice(2)
    else if (/^VB\d+$/.test(addr)) key = 'B' + addr.slice(2)
    else if (/^V\d+\.\d+$/.test(addr)) key = 'B' + Math.floor(Number(addr.slice(1).split('.')[0]) / 8)
    if (key != null && !addrName.has(key)) addrName.set(key, name)
  }

  const L = []
  L.push('')
  L.push('## 3.5 地址占用与空闲段（加功能时按此选地址）')
  L.push('')
  L.push('> 规则：**有符号名的地址一律不动**（有名字的坑位可能是预留功能，不按名字判断它没用）；**无名字但程序已引用**的也不动；只从「无符号名 + 无引用 + 成组连续」的段里取。')
  L.push('')
  L.push('### A. 有符号名（保留，勿动）')
  L.push('')
  const namedVW = [], namedVD = [], namedOther = []
  for (const [addr, name] of named) {
    if (/^VW/.test(addr)) namedVW.push(`${addr}(${name})`)
    else if (/^VD/.test(addr)) namedVD.push(`${addr}(${name})`)
    else namedOther.push(addr)
  }
  L.push(`- VW: ${namedVW.join(' ') || '—'}`)
  L.push(`- VD: ${namedVD.join(' ') || '—'}`)
  L.push(`- 其他(I/Q/M/SM/V位): ${namedOther.join(' ') || '—'}`)
  L.push('')
  L.push('### B. 程序已引用（含无名地址，勿动）')
  L.push('')
  const usedVW = [], usedVD = [], usedVB = []
  for (const o of used) {
    if (/^VW\d+$/.test(o)) usedVW.push(o)
    else if (/^VD\d+$/.test(o)) usedVD.push(o)
    else if (/^VB\d+$/.test(o)) usedVB.push(o)
  }
  L.push(`- VW: ${usedVW.slice(0, 120).join(' ') || '—'}${usedVW.length > 120 ? ` …(${usedVW.length})` : ''}`)
  L.push(`- VD: ${usedVD.slice(0, 120).join(' ') || '—'}${usedVD.length > 120 ? ` …(${usedVD.length})` : ''}`)
  L.push(`- VB: ${usedVB.slice(0, 120).join(' ') || '—'}${usedVB.length > 120 ? ` …(${usedVB.length})` : ''}`)
  L.push('')

  // 空闲段：字节级占用判断（VW/VD/VB 共享 V 区字节，独立序列扫会漏重叠——
  // 案例：VW220/VW222 占字节 220~223，VD220 与之重叠，序列独立扫却判 VD220 空闲）
  const B = (prefix) => (addr) => {
    const n = parseV(addr, prefix)
    return n == null ? null : { n, bytes: [n, n + (prefix === 'VW' ? 1 : prefix === 'VD' ? 3 : 0)] }
  }
  const byteTaken = new Set()
  const markBytes = (addr) => {
    let spec = null
    if (/^VW\d+$/.test(addr)) spec = ['VW', Number(addr.slice(2))]
    else if (/^VD\d+$/.test(addr)) spec = ['VD', Number(addr.slice(2))]
    else if (/^VB\d+$/.test(addr)) spec = ['VB', Number(addr.slice(2))]
    if (!spec) return
    const span = spec[1] + (spec[0] === 'VW' ? 1 : spec[0] === 'VD' ? 3 : 0)
    for (let b = spec[1]; b <= span; b++) byteTaken.add(b)
  }
  for (const o of used) markBytes(o)
  for (const [addr] of named) markBytes(addr)
  const freeBy = (prefix, hi) => {
    const tag = prefix.slice(1)
    const unit = prefix === 'VW' ? 2 : prefix === 'VD' ? 4 : 1
    const addrFree = (a, b) => {
      for (let x = a; x <= b; x++) if (byteTaken.has(x)) return false
      return true
    }
    const spans = []
    let s = null
    for (let i = 0; i <= hi; i += unit) {
      const b = i + unit - 1
      if (addrFree(i, b)) { if (s == null) s = i }
      else { if (s != null) { spans.push([s, i - unit]); s = null } }
    }
    if (s != null) spans.push([s, hi - ((hi - s) % unit)])
    return spans.map(([a, b]) => a === b ? `${tag}${a}` : `${tag}${a}~${tag}${b}`)
  }
  L.push('### C. 空闲段（候选坑位：无名字 + 无引用 + 字节级无重叠 + 连续≥1个单位）')
  L.push('')
  L.push('> 字节级判定：VB/VW/VD 共享 V 区字节，VB20 = VW20 低字节 = VD20 低字节；判空闲按"该地址全部字节均未被任何符号/引用占用"。注意 **同一变量 ID 的 VW/VD 天然冲突**（VW220 占 220~221、VD220 占 220~223），候选坑位务必避开已有 VW 邻居。')
  L.push('')
  const freeW = freeBy('VW', 4095), freeD = freeBy('VD', 4095), freeB = freeBy('VB', 4095)
  L.push(`- VW: ${freeW.join(' ') || '—'}`)
  L.push(`- VD: ${freeD.join(' ') || '—'}`)
  L.push(`- VB: ${freeB.join(' ') || '—'}`)
  L.push('')
  if (!ptrKnown) {
    L.push('> ⚠ 本次没扫指针实参（&地址，如 MBUS_MSG 的 DataPtr）—— 空闲段可能落在缓冲区上；选地址前拿 .smart 原文件再跑一次本工具。')
    L.push('')
  }
  return L.join('\n')
}

/** 操作数 → 地址结构（体检用）：{area, kind, base, len, bit?}。解析不了返回 null。 */
function parseOperandAddr(o) {
  let m
  if ((m = /^([IQM])([DWB])(\d+)$/.exec(o))) {
    const len = m[2] === 'D' ? 4 : m[2] === 'W' ? 2 : 1
    return { area: m[1], kind: len === 4 ? '双字' : len === 2 ? '字' : '字节', base: +m[3], len }
  }
  if ((m = /^V([DWB])(\d+)$/.exec(o))) {
    const len = m[1] === 'D' ? 4 : m[1] === 'W' ? 2 : 1
    return { area: 'V', kind: len === 4 ? '双字' : len === 2 ? '字' : '字节', base: +m[2], len }
  }
  if ((m = /^(SM|[IQM])(\d+)\.([0-7])$/.exec(o))) return { area: m[1] === 'SM' ? 'SM' : m[1], kind: '位', base: +m[2], len: 1, bit: +m[3] }
  if ((m = /^V(\d+)\.([0-7])$/.exec(o))) return { area: 'V', kind: '位', base: +m[1], len: 1, bit: +m[2] }
  if ((m = /^\?t(\d+)\((SM|[IQM]),(\d+)\)$/.exec(o))) {
    const len = Number(m[1]) === 8 ? 4 : Number(m[1]) === 4 ? 2 : 1
    return { area: m[2] === 'SM' ? 'SM' : m[2], kind: len === 4 ? '双字' : len === 2 ? '字' : '字节', base: +m[3], len }
  }
  return null
}

/** V 区地址冲突体检。
 *  两个口径：①重叠冲突——两个不同身份的变量压在同一批字节（A级=都有名字，真冲突；B级=都已引用、至少一方无名）
 *           ②连续空间不足（P级）——单看每字节都空，但连不成要放的长度；尾部余数＝永久浪费的碎片
 *  判据两个口径：旧判据只查重叠一维，会漏掉"连续区被切碎"（10 字节空段能放 2 个双字，
 *  尾部 2 字节被前后占用者夹死，成为永久浪费）。 */
function vBytesOf(p) {
  if (p.bits != null) return [p.base]                     // 位：占它所在的那一字节
  const out = []
  for (let k = 0; k < p.len; k++) out.push(p.base + k)
  return out
}
function conflictIdentity(raw, p, named) {
  if (named.has(raw)) return 'sym:' + named.get(raw)
  if (/^V[WBD]?\d+/.test(raw) || /^\?t\d+\(V,/.test(raw)) return 'base:' + p.base
  return 'raw:' + raw
}
function conflictReport(userSyms, records, ptrRefs, needDoubles, vBytesTotal) {
  const named = new Map()
  for (const s of userSyms) named.set(s.addr, s.name)
  const refs = new Map()
  const touch = (raw, at) => {
    const p = parseOperandAddr(raw)
    if (!p) return
    if (!refs.has(raw)) refs.set(raw, { p, at: [] })
    refs.get(raw).at.push(at)
  }
  for (const r of records) {
    const at = `${r.pou}@${r.off}${r.instr && r.instr !== '?' ? '[' + r.instr + ']' : ''}`
    for (const o of (r.operands ?? [])) if (o) touch(String(o), at)
  }
  for (const [addr] of named) if (!refs.has(addr) && parseOperandAddr(addr)) refs.set(addr, { p: parseOperandAddr(addr), at: ['(仅符号表)'] })
  for (const r of (ptrRefs ?? [])) {
    const nm = 'VB' + r.addr
    if (!refs.has(nm)) refs.set(nm, { p: { area: 'V', kind: '字节', base: r.addr, len: Math.max(1, r.bytes || 1) }, at: ['(指针 ' + (r.name ?? '&VB') + ')'] })
  }

  const list = []
  for (const [raw, v] of refs) list.push({ raw, p: v.p, at: v.at, id: conflictIdentity(raw, v.p, named), named: named.has(raw) })

  const L = []
  /* ① 字节占用图（V 区） */
  const occ = new Array(vBytesTotal).fill(null)
  for (const x of list) {
    if (x.p.area !== 'V') continue
    for (const b of vBytesOf(x.p)) if (b >= 0 && b < vBytesTotal && !occ[b]) occ[b] = x.raw
  }
  const usedCnt = occ.filter(Boolean).length
  const free = []
  let s = -1
  for (let i = 1; i < vBytesTotal; i++) {
    if (!occ[i]) { if (s < 0) s = i }
    else { if (s >= 0) { free.push([s, i - 1]); s = -1 } }
  }
  if (s >= 0) free.push([s, vBytesTotal - 1])

  L.push(`## P 级·碎片告警（连续空闲区被切碎，字节用不上）`)
  L.push('')
  L.push('> 判据：一段连续空闲的字节数不是 4 的整数倍 → 多出来的字节放不下任何双字，永久浪费。')
  L.push('')
  L.push(`V 区已占 ${usedCnt} / ${vBytesTotal} 字节（${(usedCnt / vBytesTotal * 100).toFixed(1)}%）`)
  L.push('')
  const tails = free.filter(([lo, hi]) => (hi - lo + 1) >= 4 && (hi - lo + 1) % 4 !== 0)
  const smalls = free.filter(([lo, hi]) => (hi - lo + 1) < 4)
  if (!tails.length) L.push('- （无：所有可放双字的连续段都正好是 4 的整数倍）')
  for (const [lo, hi] of tails) {
    const len = hi - lo + 1, tail = len % 4
    L.push(`- ⚠ ${lo}~${hi}（${len} 字节）→ 可放 ${Math.floor(len / 4)} 个双字，尾部 ${hi - tail + 1}~${hi} 这 ${tail} 字节放不下双字`)
    L.push(`  被夹在：前 ${occ[lo - 1] || '—'} ／ 后 ${occ[hi + 1] || '—'}`)
  }
  if (smalls.length) {
    const tot = smalls.reduce((a, f) => a + f[1] - f[0] + 1, 0)
    L.push('')
    L.push(`- 另有 ${smalls.length} 段不足 4 字节的零碎空闲，合计 ${tot} 字节，全部放不下双字：${smalls.map(f => `${f[0]}~${f[1]}`).join(' ')}`)
  }

  /* ② 候选推荐 */
  if (needDoubles > 0) {
    L.push('')
    L.push(`## 候选推荐：要放 ${needDoubles} 个双字（${needDoubles * 4} 字节连续）`)
    L.push('')
    const cands = []
    for (const [lo, hi] of free) { let p = lo; while (p + 3 <= hi) { cands.push({ addr: 'VD' + p, from: p, seg: [lo, hi] }); p += 4 } }
    cands.sort((a, b) => (a.seg[1] - a.seg[0]) - (b.seg[1] - b.seg[0]) || a.from - b.from)
    let best = null
    for (let i = 0; i + needDoubles - 1 < cands.length; i++) {
      let ok = true
      for (let k = 1; k < needDoubles; k++) if (cands[i + k].from !== cands[i].from + 4 * k) { ok = false; break }
      if (!ok) continue
      const len = cands[i].seg[1] - cands[i].seg[0] + 1
      if (!best || len < best.len) best = { idx: i, len, seg: cands[i].seg }
    }
    if (best) {
      const addrs = Array.from({ length: needDoubles }, (_, k) => cands[best.idx + k].addr)
      L.push(`- **首选**：${addrs.join(' ')}　（落在空闲段 ${best.seg[0]}~${best.seg[1]}，${best.len} 字节）`)
    } else L.push(`- 找不到连续的 ${needDoubles} 个双字位置`)
    L.push('')
    L.push(`- 其他可选（按所在空闲段从小到大）：${cands.slice(0, 40).map(c => c.addr).join(' ') || '—'}`)
    L.push('')
    L.push('> ⚠ 候选只保证地址空着，**不保证语义合适**（离相关变量远近、是否落在通讯打包区、屏上是否已用）；低地址（如 VD2）在 S7-200 有特殊用途，选中后要人工确认。')
  }

  /* ③ 重叠冲突 A/B/C —— 统一到「位号」空间比较，并对同处去重
   *  踩坑：第一版对「位 vs 字节」按字节区间比，把同一字节里的不同位判成重叠（假冲突数百条）。
   *  正解：位 = [base*8+bit, base*8+bit]，字节区 = [min*8, (max+1)*8-1]，只有位号区间真交叠才算。 */
  const spanOf = p => {
    if (p.bits != null) { const b = p.base * 8 + p.bit; return [b, b] }
    const bs = []
    for (let k = 0; k < p.len; k++) bs.push(p.base + k)
    const lo = Math.min(...bs), hi = Math.max(...bs)
    return [lo * 8, (hi + 1) * 8 - 1]
  }
  const spanText = p => (p.bits != null ? `${p.base}.${p.bit}` : `${p.base}~${p.base + p.len - 1}`)
  const bySpan = new Map()
  for (const x of list) {
    const [lo, hi] = spanOf(x.p)
    const k = `${x.p.area}|${lo}|${hi}`
    if (!bySpan.has(k)) bySpan.set(k, [])
    bySpan.get(k).push(x)
  }
  const seen = new Set()
  const hits = []
  const arr = [...bySpan.entries()]
  for (let i = 0; i < arr.length; i++) {
    for (let j = i + 1; j < arr.length; j++) {
      const [ka, ga] = arr[i], [kb, gb] = arr[j]
      if (ka.split('|')[0] !== kb.split('|')[0]) continue
      const a0 = Number(ka.split('|')[1]), a1 = Number(ka.split('|')[2])
      const b0 = Number(kb.split('|')[1]), b1 = Number(kb.split('|')[2])
      if (a0 > b1 || b0 > a1) continue                     // 位号区间无交叠
      const S = spanText(ga[0].p), T = spanText(gb[0].p)
      if (S === T) continue                                // 同一处（同址不同写法）不算
      const key = S < T ? S + '|' + T : T + '|' + S
      if (seen.has(key)) continue
      seen.add(key)
      hits.push({ A: ga[0], B: gb[0], S, T })
    }
  }
  const isUsed = x => x.at.some(s => s !== '(仅符号表)')
  const lvl = h => (h.A.named && h.B.named) ? 0 : (isUsed(h.A) && isUsed(h.B) ? 1 : 2)
  hits.sort((x, y) => lvl(x) - lvl(y) || x.A.p.base - y.A.p.base)
  const NAMES = ['A 级·真冲突（两个有名字的变量重叠）', 'B 级·疑似（都已引用、至少一方无名）', 'C 级·仅符号表登记（多半是符号表没清理）']
  L.push('')
  L.push('## 重叠冲突（同一批字节被两个不同身份的东西占用）')
  for (const lv of [0, 1, 2]) {
    const grp = hits.filter(h => lvl(h) === lv)
    L.push('')
    L.push(`### ${NAMES[lv]}（${grp.length} 条）`)
    L.push('')
    if (!grp.length) { L.push('- （无）'); continue }
    const show = grp.slice(0, 30)
    for (const h of show) {
      const nm = x => x.named ? `${x.raw}(${named.get(x.raw)})` : x.raw
      L.push(`- ${nm(h.A)} × ${nm(h.B)}　〔字节 ${h.S} 对 ${h.T}〕`)
      L.push(`  - ${h.A.raw}: ${h.A.at.slice(0, 3).join(' ')}${h.A.at.length > 3 ? ` …(${h.A.at.length} 处)` : ''}`)
      L.push(`  - ${h.B.raw}: ${h.B.at.slice(0, 3).join(' ')}${h.B.at.length > 3 ? ` …(${h.B.at.length} 处)` : ''}`)
    }
    if (grp.length > show.length) L.push(`- …另有 ${grp.length - show.length} 条同级的，未列`)
  }
  return L.join('\n')
}

/** 变量使用体检：某变量的全部引用点 + 与它共用同一批字节的其它地址形式。
 *  用途：回答"某变量这样用有没有问题"——位/字节/字/双字共用同一批 V 区字节时互相改写。 */
function varUsageReport(records, userSyms, target, elemRows, ptrRefs) {
  const t = parseOperandAddr(target)
  const L = []
  L.push('')
  L.push(`## 变量使用体检：${target}`)
  L.push('')
  if (!t) {
    L.push(`> 无法解析地址「${target}」。支持形式：VD20 / VW220 / VB5 / V20.0 / M10.0 / MB10 / I1.3 / Q0.1。`)
    return L.join('\n')
  }
  L.push(`- 类型：${t.kind}${t.kind === '位' ? `（第 ${t.bit} 位）` : `（${t.len} 字节）`}；占用 ${t.area} 区字节 ${t.base}${t.len > 1 ? `~${t.base + t.len - 1}` : ''}`)
  const nm = (userSyms ?? []).find(s => s.addr === target)
  L.push(`- 符号名：${nm ? nm.name : '无（不在用户符号表——属内部/临时地址）'}`)
  L.push('')
  // 指针实参（&地址）。不扫它，"VB160 和 VW160 冲突没"这类问题会答成"没人用"。
  const pAll = Array.isArray(ptrRefs) ? ptrRefs : null
  const pOver = pAll ? pAll.filter(r => r.aName === t.area && !(r.addr > t.base + t.len - 1 || r.addr + r.bytes - 1 < t.base)) : []
  const hits = records.filter(r => (r.operands ?? []).includes(target))
  const wr = writeReport(records, userSyms, target)
  const boxes = sortedBoxes(records)
  const eRows = Array.isArray(elemRows) ? elemRows.filter(r => r.addr === target) : null
  const eW = eRows ? eRows.filter(r => r.kind === 2) : null
  const eR = eRows ? eRows.filter(r => r.kind === 1) : null
  L.push(`### ① 引用点（${hits.length} 条）${eRows ? '　·　读/写按元素级判定' : wr.length ? '　·　含写入点，见 ①b' : ''}`)
  L.push('')
  if (eRows) {
    const pts = eRows.slice().sort((a, b) => (b.kind - a.kind) || (a.off - b.off)).map(r => `0x${r.off.toString(16).padStart(6, '0')}${r.kind === 1 ? '(读)' : '(写)'}${r.sym ? '*' : ''}`)
    L.push(`- 元素级判定（权威）：**写 ${eW.length} 处 / 读 ${eR.length} 处**　→　${pts.join(' ') || '—'}`)
    if (!eW.length) {
      // 注意：元素级只覆盖触点/线圈/S-R，盒的 OUT（如 MUL_I 的 OUT）不在其中 ——
      // 直接写"程序没有任何一条指令写它"是假否定（验证：VW160 被 MUL_I 写，却报"没有人写它"）。
      const bw = hits.filter(h => writeVerdict(h, target, boxes).write).map(h => `${h.off}${h.instr ? `（${h.instr}）` : ''}`)
      if (bw.length) L.push(`- 触点/线圈层面 0 处写 —— 但**盒操作数层面有写点**：${bw.join('、')}（见 ① 表的盒指令）；别按"没人写它"处理。`)
      else L.push(`- **程序没有任何一条指令写它**（只被读）——"会不会被自动复位"这类问题到此收口，不必再看触点条件。`)
    }
    L.push('')
  }
  if (!hits.length) {
    if (pOver.length) L.push('> 程序区 0 处**直接操作数**引用 —— 但这批字节被盒的指针实参点着（见 ①c），**不能当没用过**。')
    else L.push('> 程序区 0 次引用 —— 这个地址建了但程序没读没写（典型：变量表里留的坑位，或功能被改版删掉）。')
  } else {
    L.push('| 块 | 偏移 | 指令（盒内实名，可能为空） | 同盒其它操作数 |')
    L.push('|---|---|---|---|')
    for (const h of hits) {
      const others = (h.operands ?? []).filter(o => o !== target)
      let tag = ''
      if (eRows) {
        const hh = parseInt(String(h.off ?? '').replace(/^0x/i, ''), 16)
        const er = eRows.find(r => Math.abs(r.off - hh) <= 0x40)
        tag = er ? (er.kind === 2 ? '（**写**·元素级）' : '（读·元素级）') : ''
      } else {
        const v = writeVerdict(h, target, boxes)
        tag = v.mark === '读' ? '' : v.mark.startsWith('疑') ? '（疑似写?）' : '（**写**·盒启发式）'
      }
      L.push(`| ${h.pou}${tag} | \`${h.off}\` | ${h.instr || '—'} | ${others.join('; ') || '—'} |`)
    }
    L.push('')
    L.push('> 读表提醒：`SHL_DW`／库块等的"引脚续记录"（同一盒的 IN/OUT 段）有时会单列成一行、同盒其它操作数为空 —— 那是同一盒的第二段，不是新的引用点；偏移紧挨上一条即可判定。')
    if (!eRows) L.push('> 本表读/写用的是**盒启发式**（同盒重复／网点二次出现／指令名），只作参考；要定死读还是写，用 `smart-ladder-elements` 的元素级判定（给的是 .smart 文件时自带）。')
  }
  L.push('')
  if (eRows) {
    if (eW.length) {
      L.push(`### ①b 写入点（${eW.length} 处，元素级判定）`)
      L.push('')
      L.push('| 偏移 | 写法 | 含它的盒（块/盒内名称） |')
      L.push('|---|---|---|')
      for (const r of eW.slice().sort((a, b) => a.off - b.off)) {
        const h = hits.map(x => ({ x, hh: parseInt(String(x.off ?? '').replace(/^0x/i, ''), 16) }))
          .filter(o => Number.isFinite(o.hh) && Math.abs(o.hh - r.off) <= 0x40).sort((a, b) => Math.abs(a.hh - r.off) - Math.abs(b.hh - r.off))[0]
        const own = h ? `${h.x.pou} / ${(h.x.operands ?? []).filter(o => o !== target).join('; ').slice(0, 50) || (h.x.instr || '—')}` : '（同地址的盒没对上——按元素偏移回看该段）'
        L.push(`| \`0x${r.off.toString(16).padStart(6, '0')}\` | ${r.sym ? `S-R 线圈「${r.sym}」` : '线圈 / 指令盒 OUT'} | ${own} |`)
      }
      L.push('')
      L.push('> 复位链看条件：同一网络行里该地址第一次出现之前的操作数就是"成立条件"（触点/比较），元素偏移最大的那处通常是最终写入点。')
    } else {
      L.push('### ①b 写入点（0 处）')
      L.push('')
      L.push('> 元素级扫描：全程序没有任何一条指令写它（含用符号名写的 S/R 线圈）。**"会不会被复位"这类问题到此收口。**')
      L.push('')
    }
  } else if (wr.length) for (const l of wr) L.push(l.replace('### 写入点', '### ①b 写入点'))
  if (pOver.length) {
    L.push(`### ①c 指针引用（${pOver.length} 处）—— 盒的指针型实参点着这批字节`)
    L.push('')
    L.push('| 指针实参 | 所属盒 | 覆盖字节 |')
    L.push('|---|---|---|')
    for (const r of pOver) L.push(`| \`${r.name}\` | ${r.box ? `${r.box.name}@0x${r.box.off.toString(16)}` : '（盒名未对上）'} | ${r.addr}~${r.addr + r.bytes - 1}${r.count ? `（Count=${r.count}）` : '（下限）'} |`)
    L.push('')
    L.push('> 指针＝把这个地址交给盒用（如 MBUS_MSG 的 DataPtr＝&VB160）：盒会读写从它起的缓冲区，覆盖字节按盒参数推算，推不出时只算到指针类型的下限。**「直接操作数 0 处」不等于「没人用」**。')
    L.push('')
  } else if (pAll === null) {
    L.push('> ⚠ 本次没做指针扫描（已解码目录模式拿不到原始字节）—— `&地址` 这类引用要拿 .smart 原文件跑。')
    L.push('')
  }
  const overlap = new Map()
  for (const r of records) {
    for (const o of (r.operands ?? [])) {
      if (o === target) continue
      const p = parseOperandAddr(o)
      if (!p || p.area !== t.area) continue
      if (p.base > t.base + t.len - 1 || p.base + p.len - 1 < t.base) continue
      // 修正：目标本身是位时，同字节的"其它位"互不影响（Q1.0 与 Q1.7 不冲突），只列真正包含它的字节/字/双字
      if (t.kind === '位' && p.kind === '位') continue
      if (!overlap.has(o)) overlap.set(o, new Set())
      overlap.get(o).add(`${r.pou}@${r.off}`)
    }
  }
  L.push(`### ② 与 ${target} 共用同一批字节的其它地址形式（重叠体检）`)
  L.push('')
  if (!overlap.size) {
    if (pOver.length) L.push(`> 直接操作数无重叠，但这批字节被指针实参点着（见 ①c）—— 缓冲区覆盖范围更大，别当干净地址用。`)
    else L.push(`> 无。${target} 占的字节没有被别的形式（位/字节/字/双字）访问过 —— 单看地址是干净的。`)
  } else {
    L.push('| 地址形式 | 类型 | 占用字节 | 引用点 |')
    L.push('|---|---|---|---|')
    for (const [o, set] of overlap) {
      const p = parseOperandAddr(o)
      const pts = [...set]
      L.push(`| \`${o}\` | ${p.kind} | ${p.base}${p.len > 1 ? `~${p.base + p.len - 1}` : ''} | ${pts.slice(0, 6).join(' ')}${pts.length > 6 ? ` …共${pts.length}处` : ''} |`)
    }
    L.push('')
    L.push('> 判读：**写其中一个会改掉另一个的内容**（如 VD20 整体左移会把 V23.0 一起移走；反过来写 V23.0 会改掉 VD20 的第 24 位）。两者本来就是同一条移位链/同一个位组 → 正常；分属两处互不相干的功能 → 冲突。')
  }
  L.push('')
  return L.join('\n')
}

/** 写点判据：
 *  .smart 的盒记录里，"写一个位"有两种写法——① 同一盒内该地址出现两次（线圈/SET/RST 的旧值＋新值）；
 *  ② 单操作数盒（触点段）之后紧邻的盒里该地址再出现（LD … / = 同一网络行）。
 *  两者都命中才敢下结论；指令名是承前继承（带 ? 后缀）时不可信，一律降级为"疑"。
 *  用途：回答"谁把这个地址写 0／什么时候复位"——光有引用点分布答不了这个问题。 */
const WRITE_INST = new Set(['MOV_W', 'MOV_B', 'MOV_DW', 'MOV', 'SET', 'RST', 'FILL', 'SWAP',
  'MUL_I', 'MUL_DI', 'DIV_I', 'DIV_DI', 'ADD_I', 'ADD_DI', 'SUB_I', 'SUB_DI', 'INC_W', 'INC_DW', 'DEC_W', 'DEC_DW',
  'WAND_DW', 'WOR_DW', 'WXOR_DW', 'SHL_DW', 'SHR_DW', 'ROTL', 'ROTR', 'BCD_I', 'I_BCD', 'B_I', 'I_B',
  'TON', 'TOF', 'TONR', 'CTU', 'CTD', 'CTUD', 'S_ITR', 'ENI', 'DISI'])

/** 盒记录按偏移升序（写点判据要按程序顺序找"下一盒"）。 */
function sortedBoxes(records) {
  return (records ?? []).slice().sort((a, b) =>
    parseInt(String(a.off ?? '').replace(/^0x/i, ''), 16) - parseInt(String(b.off ?? '').replace(/^0x/i, ''), 16))
}

function writeVerdict(rec, target, boxes) {
  const ops = rec.operands ?? []
  const idxs = ops.map((o, i) => (o === target ? i : -1)).filter((i) => i >= 0)
  if (!idxs.length) return { mark: '—', why: '' }
  const instr = String(rec.instr ?? '')
  const inherited = instr.endsWith('?')
  const base = instr.replace(/\?$/, '')
  if (idxs.length >= 2) {
    const w = Math.max(...idxs)
    return { mark: `**写**（同盒第 ${w + 1} 位＝新值）`, why: '同一盒内出现两次：线圈／SET／RST 的旧值＋新值', write: true }
  }
  if (!inherited && WRITE_INST.has(base)) {
    return { mark: `写?（${base}）`, why: '指令名可信且属写出类指令，但这个地址是否吃掉写入结果未辨引脚，按"疑"计', write: true }
  }
  const cur = parseInt(String(rec.off ?? '').replace(/^0x/i, ''), 16)
  if (Number.isFinite(cur) && Array.isArray(boxes)) {
    // 本盒是单操作数（纯触点段）时往下找：下一个含该地址的盒 —— 线圈会这样，但条件链也会，故只标疑似
    const nb = boxes.find((b) => parseInt(String(b.off ?? '').replace(/^0x/i, ''), 16) > cur && (b.operands ?? []).includes(target))
    if (nb) {
      return { mark: '疑似写?（网点二次出现）', why: `下一盒 ${nb.off} 又出现该地址 —— 但条件链/跳转也会这样，判不了是不是写入`, write: false }
    }
  }
  return { mark: '读', why: inherited ? '承前继承的指令名不可信，且无写出证据' : '盒内无写出证据', write: false }
}

/** 写入点报告：某地址"谁在写、写它的那行为什么成立"。返回附加行数组（空＝无写点）。
 *  只把"同盒两处出现"或"指令名可信的写出类指令"写成结论；邻接二次出现只标疑似——它同时符合"使能链成对跳转"，证不死。 */
function writeReport(records, userSyms, target) {
  const hits = (records ?? []).filter((r) => (r.operands ?? []).includes(target))
  if (!hits.length) return []
  const boxes = sortedBoxes(records)
  const C = []
  for (const h of hits) {
    const v = writeVerdict(h, target, boxes)
    if (!v.write) continue
    C.push(h)
  }
  if (!C.length) return []
  const out = []
  out.push(`### 写入点（${C.length} 处）`)
  out.push('')
  out.push('| 块 | 偏移 | 盒内名称 | 判定 | 依据 |')
  out.push('|---|---|---|---|---|')
  for (const h of C) {
    const v = writeVerdict(h, target, boxes)
    const others = (h.operands ?? []).filter((o) => o !== target)
    const nm = String(h.instr ?? '')
    const nmShow = others.length ? `${nm || '—'}｜同盒: ${others.join('; ').slice(0, 60)}` : (nm || '—')
    out.push(`| ${h.pou} | \`${h.off}\` | ${nmShow} | ${v.mark.replace(/</g, '&lt;')} | ${v.why} |`)
  }
  out.push('')
  const order = []
  for (const h of C) if (!order.includes(h.pou)) order.push(h.pou)
  const susp = hits.filter((h) => !C.includes(h) && writeVerdict(h, target, boxes).mark.startsWith('疑'))
  out.push(`> 判读顺序：写在 **${order.join(' → ')}**。`)
  out.push('> 复位链看条件：同一网络行里该地址第一次出现之前的操作数是"成立条件"（触点/比较），最后一次出现是写入那一刻。')
  out.push('> 标「写?」的别当结论用——指令名可信但没辨出哪个引脚吃写入；要钉死用 `smart-pin-dump` 看该偏移的字节记录。')
  if (susp.length) out.push(`> 另有 ${susp.length} 处**疑似写**（${susp.map((h) => `${h.pou}@${h.off}`).slice(0, 8).join('、')}${susp.length > 8 ? ' …' : ''}）：该地址在网点里出现两次，但成对跳转/使能链也长这样，证不死。`)
  out.push('')
  return out
}

/** ── 梯形图元素级读/写判定（判据经字节级验证）
 *  元素描述串 `01 01 XX 00 00 00 YY 03 01`：XX=01 触点（读）、XX=02 写（线圈/带 OUT 的指令盒/S-R 线圈）；
 *  YY=01 后接地址操作数、YY=02 后接符号名记录 —— 带符号名写的元素（S/R 复位置位线圈最常见）存的是名字不是地址，
 *  只按地址扫会漏判成"程序从没写过"。本判定两者都解并回查符号表映射成地址。
 *  这是"某位到底有没有被写"的唯一权威判据；var-usage 的盒启发式只作参考。 */
const ELEM_AREA = { 1: 'I', 2: 'Q', 0x10: 'V', 0x20: 'M', 0x40: 'T', 0x80: 'C', 0x200: 'SM', 0x2000: 'L' }
const ELEM_TYPE = { 1: true, 2: true, 4: true, 8: true }

function elemAddrName(t, area, v) {
  const a = ELEM_AREA[area]
  if (t === 1) return area === 0x40 ? 'T' + v : `${a}${v >> 3}.${v & 7}`
  return `${a}${{ 2: 'B', 4: 'W', 8: 'D' }[t]}${v}`
}

function elemSymMap(data) {
  const m = new Map()
  for (let i = 0; i < data.length - 24; i++) {
    if (data[i] !== 2 || data[i + 1] !== 0) continue
    const ln = data.readUInt16LE(i + 2)
    if (!(ln > 0 && ln < 40)) continue
    if (!(data[i + 4 + ln] === 0 && data[i + 5 + ln] === 1 && data[i + 6 + ln] === 2 && data[i + 7 + ln] === 0)) continue
    const t = data[i + 8 + ln]
    if (!ELEM_TYPE[t]) continue
    const area = data.readUInt32LE(i + 9 + ln), v = data.readUInt32LE(i + 13 + ln)
    if (ELEM_AREA[area] === undefined) continue
    const nm = gbk(data.subarray(i + 4, i + 4 + ln)).replace(/\0+$/, '')
    if (nm && !m.has(nm)) m.set(nm, elemAddrName(t, area, v))
    i += 17 + ln
  }
  return m
}

function ladderElems(data, A, B, symMap) {
  const out = []
  for (let p = A; p < B - 30;) {
    if (data[p] === 1 && data[p + 1] === 1 && data[p + 3] === 0 && data[p + 4] === 0 && data[p + 5] === 0 &&
        data[p + 7] === 3 && data[p + 8] === 1) {
      const kind = data[p + 2]
      if (data[p + 6] === 1 && data[p + 18] === 2 && data[p + 19] === 0) {
        const t = data[p + 20], area = data.readUInt32LE(p + 21)
        if (ELEM_TYPE[t] && ELEM_AREA[area] !== undefined) {
          const nm = elemAddrName(t, area, data.readUInt32LE(p + 25))
          out.push({ off: p, kind, name: nm, addr: nm })
          p += 29
          continue
        }
      } else if (data[p + 6] === 2 && data[p + 18] === 1 && data[p + 19] === 0 && data[p + 20] === 1 && data[p + 21] === 0) {
        const l = data[p + 22]
        if (l > 0 && l < 60) {
          const nm = gbk(data.subarray(p + 23, p + 23 + l)).replace(/\0+$/, '')
          if (/^[\u4e00-\u9fffA-Za-z_0-9]+$/.test(nm)) {
            const addr = symMap.get(nm)
            out.push({ off: p, kind, name: addr ? `${nm} (${addr})` : nm, addr, sym: nm })
            p += 23 + l
            continue
          }
        }
      }
    }
    p++
  }
  return out
}

function elemTag(r) {
  if (r.kind === 1) return '触点（读）'
  if (r.kind !== 2) return `kind=${r.kind}`
  return r.sym ? '写（S-R 复位/置位线圈，用符号名写的）' : '写（线圈/指令盒 OUT/S-R）'
}

/** 元素级读/写判定报告。want 可以是逗号分隔的一批地址——批量就是本函数存在的理由：
 *  "这 12 个按钮位到底有没有被写"以前要 12 次调用 + 手工汇总。 */
function ladderElementsReport(data, want) {
  const wants = String(want).split(/[,，\s]+/).filter(Boolean).map(s => s.toUpperCase())
  const all = ladderElems(data, 0x900, data.length, elemSymMap(data))
  const L = []
  if (wants.length > 1) {
    L.push(`## 批量读/写判定（${wants.length} 个地址）`)
    L.push('')
    L.push('| 地址 | 写 | 读 | 落点（写在前） |')
    L.push('|---|---|---|---|')
    for (const w of wants) {
      const rows = all.filter(r => r.addr === w)
      const wc = rows.filter(r => r.kind === 2).length
      const rc = rows.filter(r => r.kind === 1).length
      const pts = rows.slice().sort((a, b) => (b.kind - a.kind) || (a.off - b.off)).map(r => `0x${r.off.toString(16).padStart(6, '0')}${r.sym ? '*' : ''}`)
      L.push(`| \`${w}\` | ${wc ? `**${wc}**` : '0'} | ${rc} | ${pts.slice(0, 8).join(' ') || '—'}${pts.length > 8 ? ` …共${pts.length}处` : ''} |`)
    }
    L.push('')
    const zero = wants.filter(w => !all.some(r => r.addr === w && r.kind === 2))
    if (zero.length) L.push(`> **程序从没写过**（只被读）：${zero.join('、')}`)
    const hasW = wants.filter(w => all.some(r => r.addr === w && r.kind === 2))
    if (hasW.length) L.push(`> 有写入的：${hasW.join('、')}——逐处明细见下。`)
    L.push('')
  }
  for (const w of wants) {
    const rows = all.filter(r => r.addr === w)
    L.push(`## ${w} —— 程序区落点 ${rows.length} 处（不含符号表/记录外）`)
    for (const r of rows) L.push(`  0x${r.off.toString(16).padStart(6, '0')}  ${elemTag(r)}${r.sym ? '  ' + r.name : ''}`)
    if (rows.length && !rows.some(r => r.kind === 2)) L.push('  → 全程序没有任何一条指令写它（只被读）')
    else if (rows.some(r => r.kind === 2 && r.sym)) L.push('  ⚠ 含"用符号名写"的元素（S/R 线圈等）——这类只按地址扫会漏判成"从没写过"')
    L.push('')
  }
  L.push('> 判据：元素 = 描述串 9B `01 01 XX 00 00 00 YY 03 01` + 实例 9B + 操作数（YY=01 地址／YY=02 符号名记录）；XX=01 触点、XX=02 写。带 `*` 的落点是符号名写的元素回查出的地址。')
  L.push('> S/R 的个数（如 R M28.0, 2）与 P/N 边沿触点在网络元数据里，本工具不解；串并联拓扑同样不解，别按元素顺序推 AND/OR。')
  return L.join('\n')
}

/** 原生 LAD 读写判定：覆盖块以 analyzeSmartNativeRw 为准；未校验块只给「编译记录出现」线索，不冒充读写结论。
 *  旧「元素描述串」扫描看不到线圈与指令盒 OUT，曾把被 MOV/线圈写的地址报成「程序从没写过」，这里不再采用。 */
function smartNativeRwReport(abs, want) {
  const wants = String(want).split(/[,，\s]+/).filter(Boolean).map(s => s.toUpperCase())
  let allBlocks = []
  let records = []
  let interfaces = []
  try { const parsed = parseSmartOnce(abs); records = parsed.records || []; interfaces = parsed.blockIfaces || []; allBlocks = [...new Set(records.map(r => r.pou).filter(b => b && b !== '(文件头)'))] } catch {}
  const native = analyzeSmartNativeRw(abs, { interfaces })
  if (!native.ok) return `原生 LAD 读写判定不可用（${native.reason}）；未退回旧元素扫描，免得把线圈/指令盒的写误报成没写。`
  const covered = new Set(native.blocks || [])
  const missing = allBlocks.filter(b => !covered.has(b))
  const occOf = (w) => native.occurrences.filter(o => o.writes.includes(w) || o.reads.includes(w) || o.unknown.includes(w))
  const recOf = (w) => {
    const m = new Map()
    for (const r of records) if ((r.operands || []).includes(w)) m.set(r.pou, (m.get(r.pou) || 0) + 1)
    return m
  }
  const L = []
  L.push(`## 原生 LAD 读写判定（${basename(abs)}）`)
  L.push(`- 已校验覆盖：${native.blocks.length} 块（${native.blocks.join('、')}）`)
  L.push(`- 未校验块（不在读写判定范围）：${missing.length ? missing.join('、') : '无'}`)
  L.push('- 依据：原生 LAD 单元的触点、线圈、指令盒实参；只有能确定 OUT 的指令盒才判写。多行库调用盒按原生引脚标签与方向判定（输出记写、普通输入记读、DataPtr 等指针输入与引脚/实参数目对不上的调用记「未判」）。')
  L.push('')
  if (wants.length > 1) {
    L.push(`| 地址 | 写 | 读 | 未判 | 写落点 | 读落点 |`)
    L.push('|---|---|---|---|---|---|')
    for (const w of wants) {
      const rows = occOf(w)
      const wr = rows.filter(r => r.writes.includes(w)), rd = rows.filter(r => r.reads.includes(w)), uk = rows.filter(r => r.unknown.includes(w))
      const pos = (arr) => [...new Set(arr.map(r => `${r.block} N${r.net}`))].slice(0, 4).join('、') || '—'
      L.push(`| \`${w}\` | ${wr.length ? `**${wr.length}**` : 0} | ${rd.length} | ${uk.length} | ${pos(wr)} | ${pos(rd)} |`)
    }
    L.push('')
  }
  for (const w of wants) {
    const rows = occOf(w)
    const wr = rows.filter(r => r.writes.includes(w)), rd = rows.filter(r => r.reads.includes(w)), uk = rows.filter(r => r.unknown.includes(w))
    const recBlocks = recOf(w)
    L.push(`### ${w} —— 原生已校验块：写 ${wr.length} / 读 ${rd.length} / 未判 ${uk.length}`)
    for (const r of rows) {
      const role = r.writes.includes(w) ? '写' : r.reads.includes(w) ? '读' : '未判'
      L.push(`  ${role}  ${r.block} N${r.net}  ${r.token}`)
    }
    if (!rows.length) L.push('  （原生已校验块里没有出现该地址）')
    if (!wr.length) {
      if (missing.length) L.push(`  → 原生已校验块中未见写。**不能据此说全程序没写过**：未校验块 ${missing.join('、')} 不在判定范围，另见下方编译记录出现。`)
      else L.push('  → 原生已校验块覆盖工程全部块，其中未见写操作。')
    }
    if (uk.length) L.push(`  → 另有 ${uk.length} 处「未判」（指针型输入如 DataPtr、引脚与实参数目对不上的库调用或未知指令），这些实参的读写语义不当成没写；库调用各引脚的实际连接值见 库调用实参.tsv。`)
    L.push(`  → 编译记录出现块（全部 ${allBlocks.length} 块，只证出现不判读写）：${recBlocks.size ? [...recBlocks.entries()].map(([b, n]) => `${b}(${n}条)`).join('、') : '全无'}`)
    L.push('')
  }
  L.push('> 边界：本判定只覆盖原生 LAD 已校验块；未校验的库块内部代码不在结论内，多行库调用盒的连接实参已按原生引脚标签展开（引脚与实参数目对不上的调用只列实参不判方向）。要查某地址是否只在某个块出现，读归档里的 地址出现.tsv（编译侧全块出现索引）；查库调用实际接线读 库调用实参.tsv。')
  return L.join('\n')
}

function ladderElementsRange(data, A, B) {
  const rows = ladderElems(data, A, B, elemSymMap(data))
  const L = rows.map(r => `0x${r.off.toString(16).padStart(6, '0')}  ${r.kind === 1 ? '触点' : r.kind === 2 ? '写  ' : 'kind=' + r.kind}  ${r.name}`)
  L.push(``, `元素 ${rows.length} 个（区间 0x${A.toString(16)}-0x${B.toString(16)}）`)
  return L.join('\n')
}

/** V 区字节重叠体检：扫全工程操作数，找出"同一批字节被两种以上地址形式访问"的组。
 *  典型隐患：一个 VD 被整体移位，其内部某个位（如 V23.0 = VD20 的 bit24）又被单独当标志读写。
 *  过滤：只扫 V 区、跳过 ≥4000 的 Modbus/库缓冲；只保留含"位"的组（纯 VB/VW/VD 之间的打包重叠属正常，不列）。 */
function vOverlapReport(records) {
  const forms = new Map()
  for (const r of records ?? []) {
    for (const o of (r.operands ?? [])) {
      const p = parseOperandAddr(o)
      if (!p || p.area !== 'V' || p.base >= 4000) continue
      if (!forms.has(o)) forms.set(o, new Set())
      forms.get(o).add(`${r.pou}@${r.off}`)
    }
  }
  const seen = new Set()
  const groups = []
  for (const o of forms.keys()) {
    if (seen.has(o)) continue
    const grp = new Set([o])
    for (let grew = true; grew;) {
      grew = false
      for (const o2 of forms.keys()) {
        if (grp.has(o2)) continue
        const q = parseOperandAddr(o2)
        for (const m of grp) {
          const p2 = parseOperandAddr(m)
          if (!(q.base > p2.base + p2.len - 1 || q.base + q.len - 1 < p2.base)) { grp.add(o2); grew = true; break }
        }
      }
    }
    for (const g of grp) seen.add(g)
    if (grp.size < 2) continue
    const arr = [...grp].sort((a, b) => parseOperandAddr(b).len - parseOperandAddr(a).len)
    // 修正：只保留"位 + 更大单位"的真重叠；纯位组（同字节不同位，如 V50.0/V50.2）互不影响，不列
    if (!(arr.some(a => parseOperandAddr(a).kind === '位') && arr.some(a => parseOperandAddr(a).len > 1))) continue
    groups.push(arr)
  }
  const L = []
  L.push('## 3.7 字节重叠体检（V 区，自动扫描）')
  L.push('')
  if (!groups.length) {
    L.push('> 未发现"位与字/双字共用同一批字节"的情况。')
    L.push('')
    return L.join('\n')
  }
  L.push('> 判定：同一批 V 区字节被两种以上地址形式访问（典型：一个 VD 被整体移位，其内部某位又被单独当标志用）。**写其中一个会改掉另一个的内容**——属同一条移位链/位组即正常，分属两处独立功能就是冲突。逐变量细查用工具 `smart-var-usage`。纯 VB/VW/VD 之间的打包重叠（含 ≥4000 的 Modbus 缓冲）不列。')
  L.push('')
  L.push('| 重叠组 | 各形式的类型与引用点 |')
  L.push('|---|---|')
  const ordered = groups.sort((a, b) => parseOperandAddr(a[a.length - 1]).base - parseOperandAddr(b[b.length - 1]).base)
  for (const g of ordered) {
    const cells = g.map(o => {
      const p = parseOperandAddr(o)
      const pts = [...(forms.get(o) ?? [])]
      return `\`${o}\`（${p.kind}）：${pts.slice(0, 3).join(' ')}${pts.length > 3 ? ` …共${pts.length}处` : ''}`
    })
    L.push(`| ${g.map(o => `\`${o}\``).join(' / ')} | ${cells.join('<br>')} |`)
  }
  L.push('')
  return L.join('\n')
}

function buildLibReport(version, vars, comments) {  const L = []
  L.push('# SMART 库文件解码报告')
  L.push('')
  L.push(`- 库版本串: ${version}`)
  L.push('')
  L.push('## 1. 库块变量/引脚名')
  L.push('')
  vars.forEach((v, k) => L.push(`${k + 1}. ${v}`))
  L.push('')
  L.push('## 2. 源码注释流（英文，片段）')
  L.push('')
  comments.forEach(c => L.push(`> ${c.replace(/\n/g, ' ')}`))
  L.push('')
  return L.join('\n')
}

// ───────────────────────── 工程版本对比 ─────────────────────────

const md5 = (p) => createHash('md5').update(readFileSync(p)).digest('hex')

function listFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort()
}

function readLines(p) {
  return readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
}

function modeOf(filePath) {
  const head = readFileSync(filePath, 'utf8').slice(0, 300)
  const m = head.match(/# 模式:\s*([\w-]+)/)
  return m ? m[1] : 'unknown'
}

function isProjectFile(p) {
  return /\.project$/i.test(p) && existsSync(p)
}
function isDecodedDir(p) {
  return existsSync(p) && existsSync(join(p, 'pous'))
}

/** 归一化输入：.project → 解码目录；已解码目录 → 原样。 */
function resolveInput(p) {
  const abs = resolve(p)
  if (isProjectFile(abs)) return { kind: 'project', path: abs }
  if (isDecodedDir(abs)) return { kind: 'decoded', path: abs }
  if (existsSync(abs)) return { kind: 'invalid', reason: `既不是 .project 文件，也没有 pous\\ 子目录（不是已解码目录）: ${p}` }
  return { kind: 'invalid', reason: `路径不存在: ${p}` }
}

/** 解码 .project 到 `<工作区>\解码归档\<工程名>\导出_对比_<ts>`（diff 专用；原写工程旁）。 */
async function decodeForDiff(ctx, proj, signal, base, exec) {
  const dir = dirname(proj)
  const outd = join(defaultArchiveDir(proj, base), `导出_对比_${timestamp()}`)
  precreateOutDir(outd)
  const result = await runPy(ctx, 'read_project.py', [proj, outd], dir, signal, exec)
  if (!result.ok) throw new Error(result.text)
  return outd
}

/** 找两个文本的差异区段（逐行对齐，连续差异合并，±ctx 上下文）。 */
function diffRegions(oldLines, newLines, ctx = 3) {
  const max = Math.max(oldLines.length, newLines.length)
  const bad = []
  for (let i = 0; i < max; i++) {
    const a = i < oldLines.length ? oldLines[i] : null
    const b = i < newLines.length ? newLines[i] : null
    if (a !== b) bad.push(i)
  }
  const regions = []
  let i = 0
  while (i < bad.length) {
    let j = i
    while (j + 1 < bad.length && bad[j + 1] === bad[j] + 1) j++
    regions.push({ first: bad[i], last: bad[j] })
    i = j + 1
  }
  const merged = []
  for (const r of regions) {
    const last = merged.at(-1)
    if (last && r.first - last.last <= 2 * ctx + 1) last.last = r.last
    else merged.push({ ...r })
  }
  return merged.map((r) => ({
    first: r.first,
    last: r.last,
    oldLines: oldLines.slice(Math.max(0, r.first - ctx), Math.min(oldLines.length, r.last + 1 + ctx)),
    newLines: newLines.slice(Math.max(0, r.first - ctx), Math.min(newLines.length, r.last + 1 + ctx)),
  }))
}

/** 仅空白差异判定 */
function whitespaceOnly(oldLines, newLines) {
  const stripAll = (arr) => arr.map((l) => l.replace(/\s+/g, '')).join('\n')
  if (stripAll(oldLines) === stripAll(newLines)) return true
  const nonEmpty = (arr) => arr.map((l) => l.trim()).filter((l) => l.length > 0).join('\n')
  return nonEmpty(oldLines) === nonEmpty(newLines)
}

const CODE_LIKE = /(:=|IF\b|AND\b|OR\b|THEN\b|END_IF|FOR\b|CASE\b|WHILE\b|REPEAT\b|PROGRAM|FUNCTION_BLOCK|FUNCTION\b|VAR_|END_VAR|END_CASE)/

const strContent = (d) => d.replace(/^\[\d+\]\s*/, '')

/** 对比两个已解码目录，返回 markdown 报告（纯函数）。 */
export function compareDecodedDirs(oldDir, newDir, opts = {}) {
  const L = []
  const push = (s = '') => L.push(s)
  const { labelOld = oldDir, labelNew = newDir, maxStrSamples = 15 } = opts

  const oldPous = join(oldDir, 'pous')
  const newPous = join(newDir, 'pous')
  const oldFiles = listFiles(oldPous)
  const newFiles = listFiles(newPous)
  const oldH = Object.fromEntries(oldFiles.map((f) => [f, md5(join(oldPous, f))]))
  const newH = Object.fromEntries(newFiles.map((f) => [f, md5(join(newPous, f))]))

  const changed = [], added = [], removed = []
  for (const f of newFiles) {
    if (oldH[f] !== undefined) {
      if (oldH[f] !== newH[f]) changed.push(f)
    } else added.push(f)
  }
  for (const f of oldFiles) if (newH[f] === undefined) removed.push(f)

  const realChanges = []
  const whitespaceOnlyFiles = []
  const noiseFiles = []

  for (const f of changed) {
    const op = join(oldPous, f)
    const np = join(newPous, f)
    const mode = modeOf(np) || modeOf(op)
    const oldLines = readLines(op)
    const newLines = readLines(np)
    if (mode === 'record-container') {
      if (whitespaceOnly(oldLines, newLines)) {
        whitespaceOnlyFiles.push(f)
      } else {
        realChanges.push({ file: f, regions: diffRegions(oldLines, newLines) })
      }
    } else {
      const regions = diffRegions(oldLines, newLines)
      noiseFiles.push({ file: f, mode, nRegions: regions.length, first: regions[0]?.first ?? -1, last: regions.at(-1)?.last ?? -1 })
    }
  }

  const strDiff = (() => {
    const op = join(oldDir, '全部字符串.txt')
    const np = join(newDir, '全部字符串.txt')
    if (!existsSync(op) || !existsSync(np)) return null
    const o = readLines(op)
    const n = readLines(np)
    const diffs = []
    const max = Math.max(o.length, n.length)
    for (let i = 0; i < max; i++) {
      const a = i < o.length ? o[i] : '<EOF>'
      const b = i < n.length ? n[i] : '<EOF>'
      if (a !== b) diffs.push({ i, old: a, new: b })
    }
    const oldResidue = diffs.filter((d) => CODE_LIKE.test(strContent(d.old)) && !CODE_LIKE.test(strContent(d.new)))
    const newText = diffs.filter((d) => CODE_LIKE.test(strContent(d.new)) && !CODE_LIKE.test(strContent(d.old)))
    const bothCode = diffs.filter((d) => CODE_LIKE.test(strContent(d.old)) && CODE_LIKE.test(strContent(d.new)))
    return {
      total: diffs.length,
      oldResidue,
      newText,
      bothCode,
      samples: diffs.slice(0, maxStrSamples),
    }
  })()

  const auxDiff = (name) => {
    const op = join(oldDir, name)
    const np = join(newDir, name)
    if (!existsSync(op) || !existsSync(np)) return null
    const o = readLines(op)
    const n = readLines(np)
    const max = Math.max(o.length, n.length)
    let cnt = 0
    const samples = []
    for (let i = 0; i < max; i++) {
      const a = i < o.length ? o[i] : ''
      const b = i < n.length ? n[i] : ''
      if (a !== b) {
        cnt++
        if (samples.length < 8) samples.push({ i, old: a, new: b })
      }
    }
    return { cnt, samples }
  }

  push('# 工程版本对比报告')
  push()
  push(`- 旧：${labelOld}`)
  push(`- 新：${labelNew}`)
  push(`- 生成：${new Date().toLocaleString('zh-CN')}`)
  push()

  push('## 1. POU 清单')
  push()
  push('| 项 | 数量 |')
  push('|---|---|')
  push(`| 旧工程对象文件 | ${oldFiles.length} |`)
  push(`| 新工程对象文件 | ${newFiles.length} |`)
  push(`| 内容变化 | ${changed.length} |`)
  push(`| 新增 | ${added.length} |`)
  push(`| 删除 | ${removed.length} |`)
  push()
  if (added.length) push(`- 新增文件：${added.join('、')}`)
  if (removed.length) push(`- 删除文件：${removed.join('、')}`)
  push()

  push('## 2. 真实逻辑变化（record-container 源码非空白差异）')
  push()
  if (realChanges.length === 0) {
    push('**未发现真实逻辑变化** —— record-container 源码（GVL/A0x/P0x/FB 等）新旧一致，或仅有空白差异。')
  } else {
    for (const rc of realChanges) {
      push(`### ${rc.file}（${rc.regions.length} 个差异区段）`)
      push()
      for (const [k, rg] of rc.regions.entries()) {
        push(`<details><summary>区段 ${k + 1}（旧行 ${rg.first + 1}–${rg.last + 1}）</summary>`)
        push()
        push('```diff')
        const ctx = Math.max(rg.oldLines.length, rg.newLines.length)
        for (let i = 0; i < ctx; i++) {
          const a = rg.oldLines[i] ?? ''
          const b = rg.newLines[i] ?? ''
          if (a === b) push(` ${a}`)
          else {
            if (a !== '') push(`-${a}`)
            if (b !== '') push(`+${b}`)
          }
        }
        push('```')
        push()
        push('</details>')
      }
    }
  }
  push()

  push('## 3. 仅空白差异（无语义变化）')
  push()
  push(whitespaceOnlyFiles.length ? `- ${whitespaceOnlyFiles.join('、')}` : '- 无')
  push()

  push('## 4. 噪音差异（fallback/task 模式，多为字符串表重建或解码索引漂移，建议人工复核）')
  push()
  if (noiseFiles.length === 0) {
    push('- 无')
  } else {
    for (const nf of noiseFiles) {
      push(`- ${nf.file}（${nf.mode}，${nf.nRegions} 区段，行 ${nf.first + 1}–${nf.last + 1}）`)
    }
  }
  push()

  push('## 5. 字符串表（全部字符串.txt，同索引对比）')
  push()
  if (strDiff === null) {
    push('- 两侧缺少 全部字符串.txt，跳过')
  } else {
    push(`- 差异条目：${strDiff.total} 条`)
    push(`- 分类：旧工程残留串（旧侧代码样）${strDiff.oldResidue.length} 条；新增文本串（新侧代码样）${strDiff.newText.length} 条；双向代码串修改 ${strDiff.bothCode.length} 条`)
    push(`- 结论指引：新增文本串与双向修改 → 说明有源码文本改动，需与第 2 节对照确认；仅旧残留串 → 多为历史编辑残留被清理，纯保存噪音。`)
    if (strDiff.newText.length) {
      push()
      push(`新增文本串（前 ${Math.min(8, strDiff.newText.length)} 条）：`)
      push()
      push('```')
      for (const d of strDiff.newText.slice(0, 8)) push(`[${d.i}] ${strContent(d.new)}`)
      push('```')
    }
    if (strDiff.samples.length) {
      push()
      push('差异样例（前若干条）：')
      push()
      push('```diff')
      for (const d of strDiff.samples) {
        push(`[${d.i}]`)
        if (d.old !== '<EOF>') push(`- ${strContent(d.old)}`)
        if (d.new !== '<EOF>') push(`+ ${strContent(d.new)}`)
      }
      push('```')
    }
  }
  push()

  push('## 6. 对象表 / 项目树')
  push()
  for (const fn of ['对象表.md', '项目树.md']) {
    const d = auxDiff(fn)
    push(`- ${fn}：${d === null ? '（缺失，跳过）' : d.cnt === 0 ? '无差异' : `${d.cnt} 行差异`}`)
    if (d && d.cnt > 0) {
      for (const s of d.samples) {
        push(`  - 行 ${s.i + 1} OLD: ${s.old || '(空)'}`)
        push(`    NEW: ${s.new || '(空)'}`)
      }
    }
  }
  push()

  const conclusion = []
  if (realChanges.length === 0 && added.length === 0 && removed.length === 0) {
    conclusion.push('**结论：程序逻辑无变化。** 差异仅来自字符串表重建 / 空白 / 解码噪音，相关文档可保持有效。')
  } else {
    conclusion.push(`**结论：发现 ${realChanges.length} 个源码对象有真实逻辑变化${added.length ? `、${added.length} 个新增对象` : ''}${removed.length ? `、${removed.length} 个删除对象` : ''}，请按第 2 节逐项核对。`)
  }
  if (noiseFiles.length) conclusion.push(`提示：${noiseFiles.length} 个 fallback/task 文件有差异，多为解码噪音，如涉及 Modbus/设备配置建议人工复核。`)
  push(conclusion.join('\n'))
  push()

  return L.join('\n')
}

/** diff 工具核心动作：归一化两个输入并产报告。 */
async function runDiff(ctx, oldP, newP, signal, base, exec, full = false) {
  const ro = resolveInput(oldP)
  const rn = resolveInput(newP)
  if (ro.kind === 'invalid') throw new Error(`old 无效：${ro.reason}`)
  if (rn.kind === 'invalid') throw new Error(`new 无效：${rn.reason}`)
  const decodedOld = ro.kind === 'project' ? await decodeForDiff(ctx, ro.path, signal, base, exec) : ro.path
  const decodedNew = rn.kind === 'project' ? await decodeForDiff(ctx, rn.path, signal, base, exec) : rn.path
  const notes = []
  if (ro.kind === 'project') notes.push(`旧工程已解码到：${decodedOld}`)
  if (rn.kind === 'project') notes.push(`新工程已解码到：${decodedNew}`)
  const labels = {
    labelOld: ro.kind === 'project' ? `${ro.path}（本次解码）` : ro.path,
    labelNew: rn.kind === 'project' ? `${rn.path}（本次解码）` : rn.path,
  }
  const report = full ? compareDecodedDirs(decodedOld, decodedNew, labels) : semanticDiff(decodedOld, decodedNew, labels)
  return { notes, report }
}

/** 只读分析入口：.project 先解码到归档，已解码目录直接用。 */
async function resolveAnalyzeDir(ctx, fileArg, exec) {
  const raw = String(fileArg ?? '').trim()
  if (!raw) throw new Error('需要工程文件（.project）或已解码目录（含 pous\\）')
  const abs = resolve(raw)
  if (isProjectFile(abs)) {
    const r = await decodeCodesysProject(ctx, abs, exec && exec.signal, exec, undefined, sessionBase(exec && exec.agent))
    return r.outd
  }
  if (isDecodedDir(abs)) return abs
  if (!existsSync(abs)) throw new Error(`路径不存在: ${raw}`)
  throw new Error(`需要 .project 或已解码目录（含 pous\\）: ${raw}`)
}

/** SMART 只读分析入口：.smart 先解码到归档，已解码目录（含 语义索引.json）直接用。 */
async function resolveSmartAnalysisDir(fileArg, exec) {
  const raw = String(fileArg ?? '').trim()
  if (!raw) throw new Error('需要 .smart 文件或已解码目录（含 语义索引.json）')
  const abs = resolve(raw)
  if (existsSync(abs) && existsSync(join(abs, '语义索引.json'))) return abs
  if (existsSync(abs) && /\.smart$/i.test(abs)) {
    const r = decodeSmartFile(abs, undefined, sessionBase(exec && exec.agent))
    return r.outdir
  }
  if (!existsSync(abs)) throw new Error(`路径不存在: ${raw}`)
  throw new Error(`需要 .smart 或已解码目录（含 语义索引.json）: ${raw}`)
}

// ───────────────────────── 应用注册 ─────────────────────────

/** 随包技能：读取方法论与改法规范。模型不主动调，用户要时点名加载。 */
const SKILLS = [
  {
    name: 'plc-decode-workflow',
    description: '多品牌 PLC 工程统一解码方法论：五类识别（CoDeSys .project／台达 .dvp／西门子 .smart/.smartlib／欧姆龙 .cxp/.cxt）→ 分发解码 → 输出约定，含各格式判据与产物读法；软件实开默认隐藏（plc-hidden-open）。触摸屏工程见 hmi-decode-workflow。',
    file: 'plc-decode-workflow.md',
    modelInvocable: true,
  },
  {
    name: 'smart-read-project-workflow',
    description: '西门子 S7-200 SMART 工程/.smartlib 读取方法论：容器→块→指令→操作数→符号表，含已定死的格式常量、读写判定与边界。读 .smart 工程前加载。',
    file: 'smart-read-project-workflow.md',
  },
  {
    name: 'delta-dvp-workflow',
    description: '台达 DVP 工程解码与编程辅助：读 .dvp→解码报告→按段/器件/指令理解程序，含指令编码速查与已知边界。读 .dvp 工程前加载。',
    file: 'delta-dvp-workflow.md',
  },
  {
    name: 'codesys-edit-workflow',
    description: '直接改 CoDeSys/LeadSysStudio .project 的方法：容器与记录容器结构（A 是 9 字节小端整数、B 是字符串表索引、cfg 末项是记录数、section 之后的 tail 要留住）、先能逐字节重建才允许改的两条判据、现成 parse/build 实现与复验方式、已知边界。要动工程文件内容（删空行、删声明、改文本、调记录、加对象）时加载。',
    file: 'codesys-edit-workflow.md',
    modelInvocable: true,
  },
  {
    name: 'dpa-edit-workflow',
    description: '台达 DIAScreen .dpa 直接改二进制控件变量地址的规则：容器与正文结构、可改字段边界、长度与gzip重编码、改后结构与改动范围检查。要改 dpa 控件地址或核对写回结果时加载。',
    file: 'dpa-edit-workflow.md',
  },
  {
    name: 'delta-dvp-edit-workflow',
    description: '台达 WPLSoft .dvp 直接改文件的规则：格子图列/5字节格、头部已用格子字节数、行表列号与步号、GBK设备批注、能改的等长换址与不能凭读侧渲染乱改的比较/分支收尾编码；改完静态复核，软件实开验证用 plc-hidden-open（隐藏窗口）。要改 .dvp 内容或核对写回时加载。',
    file: 'delta-dvp-edit-workflow.md',
  },
  {
    name: 'smart-edit-workflow',
    description: '直接改西门子 S7-200 SMART .smart 的规则：按动作选段落批注、变量标签新增、LAD 网络定点修改或同 POU 克隆新增；参数只认文件、输出、POU 名、网络序号、坐标与字段值，写入走插件文件级工具，不启动软件、不生成编译 STL，软件实开验证用 plc-hidden-open（隐藏窗口）。要改 .smart 内容或核对写入范围时加载。',
    file: 'smart-edit-workflow.md',
  },
  {
    name: 'hidden-open-workflow',
    description: 'AI 与程序交互默认走隐藏窗口、不打扰用户操作：PLC 与触摸屏工程的隐藏实开验证入口与边界。接触摸屏/PLC 实开验证或要改软件交互方式时加载。',
    file: 'hidden-open-workflow.md',
  },
  {
    name: 'hmi-autoresize-workflow',
    description: '关掉触摸屏工程控件“按文字/字体自动调整大小”的规范表与检查表：各屏型开关的存放与默认、只动目标开关的边界、西门子属性 blob 与改库流程、改后零残留/解码/软件实开复核。要关触摸屏控件自动调整大小或核对改动时加载。',
    file: 'hmi-autoresize-workflow.md',
  },
]

/* ---------- 速读件接进读取路径 ---------- */
/**
 * 速读.md 是给 AI 先读的压缩表；索引里不写这一行，AI 按索引只会去读报告/源码，速读生成等于白做。
 * 写进 CoDeSys/DVP 的 00-索引.md「读法」段与 SMART 的 00-目录.md「怎么查」段；速读没生成成功就不写。
 */
function markQuickReadEntry(outd) {
  if (!outd || !existsSync(join(outd, '速读.md'))) return
  const entry = '- **AI 先读 速读.md**：每网络（块）一行的地址读写导航（动作计数、写地址、读地址）；只做读写定位，拓扑、分支与触点极性看程序.lad或原生文字梯形图；地址总表在 地址索引.csv。\n'
  for (const [name, mark] of [
    ['00-索引.md', '## 读法\n'],
    ['00-目录.md', '## 怎么查（按问题挑一条，别整份读文件）\n'],
  ]) {
    const p = join(outd, name)
    if (!existsSync(p)) continue
    const txt = readFileSync(p, 'utf8')
    if (txt.includes('**AI 先读 速读.md**')) continue
    const at = txt.indexOf(mark)
    if (at < 0) continue
    const cut = at + mark.length
    writeFileSync(p, txt.slice(0, cut) + '\n' + entry + txt.slice(cut).replace(/^\n+/, '\n'), 'utf8')
  }
}

export function apply(ctx, config = {}) {
  registerDvpTools(ctx)
  registerSmartEdit(ctx)
  // 2026-11-05：读插件配置的归档根目录（config.archiveDir）。不配置时保持旧行为不变。
  const cfg = config && typeof config === 'object' ? config : {}
  if (typeof cfg.archiveDir === 'string' && cfg.archiveDir.trim()) ARCHIVE_ROOT = cfg.archiveDir.trim()
  if (typeof cfg.python === 'string' && cfg.python.trim()) CONFIG_PYTHON = cfg.python.trim()
  if (typeof cfg.leadsysExe === 'string' && cfg.leadsysExe.trim()) CONFIG_LEADSYS_EXE = cfg.leadsysExe.trim()
  if (typeof cfg.leadsysProfile === 'string' && cfg.leadsysProfile.trim()) CONFIG_LEADSYS_PROFILE = cfg.leadsysProfile.trim()

  // 触摸屏（HMI）工程解码：画面/控件/变量/地址，与 PLC 侧共用同一插件行（hmi.js）。
  registerHmi(ctx, { archiveRootPath: (base) => archiveRootPath(base), runPyAbs })
  applyHmiI18n(ctx)
  applyHmiAutoresize(ctx)

  // 梯形图渲染/自动成图（ladder.js）：默认关闭，/ladder on 打开。
  applyLadder(ctx, cfg, { runPyAbs })

  // 右侧栏程序速览（view/）：把解码产物读成块与网络，供界面按块翻程序。只读。
  applyView(ctx, cfg, { resolvePython })

  // ── 工具一：统一入口（多格式自动识别分发）──
  ctx.tools.register({
    name: 'plc-decode',
    description: 'PLC 工程文件统一解码入口：自动识别五类并分发解码——.project(CoDeSys/LeadSysStudio，含雷赛 ZIP)、.dvp(台达 WPLSoft/ISPSoft)、.smart(西门子 S7-200 SMART 工程)、.smartlib(西门子 SMART 库)、.cxp/.cxt(欧姆龙 CX-Programmer 工程；.cxp 为 PKWARE DCL 压缩流，解压为 CXProgVer 文本工程)。提供任一 PLC 工程文件、要求读取/理解/核对其中程序时调用。触摸屏工程（.hmismart/.fsprj）不在本插件范围，用 HMI 解码工具。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'PLC 工程文件路径（.project/.dvp/.smart/.smartlib/.cxp/.cxt，绝对路径或相对当前工作目录）。' },
        outDir: { type: 'string', description: '可选：输出目录；缺省写到「<归档根>\\<工程所在文件夹名>\\」（归档根默认「解码归档」，可用插件配置 archiveDir 改，见 /plc-archive；各格式一致，不写工程目录）。' },
        reuse: { type: 'boolean', description: '可选：默认归档里已有同一源文件（路径、大小、修改时间一致）的完整解码产物时直接复用、不重新解码；默认 false 照常重新解码。仅对 .project/.dvp/.smart 且不指定 outDir 时生效。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const file = typeof args.file === 'string' ? args.file.trim() : ''
      if (!file) throw new Error('参数 file 不能为空')
      const abs = resolve(file)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${file}`)
      const outDir = typeof args.outDir === 'string' && args.outDir.trim() ? resolve(args.outDir.trim()) : undefined
      const { kind } = identify(abs)
      const ctxToolHint = kind === 'project' || kind === 'dvp' || kind === 'smart'
        ? '\n按对象/块/网络/地址/符号取局部上下文可用工具 plc-context（内部走插件自带上下文脚本，不必手拼脚本路径）'
        : ''
      if (args.reuse === true && !outDir && (kind === 'project' || kind === 'dvp' || kind === 'smart')) {
        const candDir = defaultArchiveDir(abs, sessionBase(exec?.agent))
        if (isArchiveFreshForSource(abs, candDir)) {
          try { notifySpeedView(exec?.agent, abs) } catch { /* 速览通知失败不影响返回 */ }
          const quick = join(candDir, '速读.md')
          const nextRead = existsSync(quick) ? quick : join(candDir, kind === 'smart' ? '00-目录.md' : '00-索引.md')
          const ladNote = kind === 'smart' ? `\n拓扑正文: ${join(candDir, '程序.lad')}` : ''
          const speedFile = join(candDir, '程序速览.md')
          const speedNoteReuse = existsSync(speedFile) ? `\n速览: ${speedFile}` : ''
          return { ok: true, text: `已复用现有解码产物（reuse=true 且源文件大小与修改时间未变，未重新解码）\n类型: ${kind}\n输出目录: ${candDir}\n下一步: 先读 ${nextRead}${ladNote}${speedNoteReuse}${ctxToolHint}` }
        }
      }
      if (kind === 'project' || kind === 'dvp') {
        const result = await decodeCodesysProject(ctx, abs, exec.signal, exec, outDir, sessionBase(exec?.agent))
        const tail = String(result.kind).includes('加密') ? '00-目录.md' : '00-索引.md'
        let speedNote = ''
        let quickOk = false
        const nextOf = () => quickOk
          ? `下一步: 先读 ${join(result.outd, '速读.md')}（每网络一行；要细节再回 ${tail}）`
          : `下一步: 先读 ${join(result.outd, tail)}`
        if (kind === 'dvp') {
          const built = await buildSpeedView(ctx, abs, result.outd)
          speedNote = built.ok
            ? `\n速览: ${join(result.outd, '程序速览.md')}`
            : `\n速览生成失败: ${built.text}`
          if (built.ok) {
            if (built.quick !== undefined && built.quick.ok === true) {
              quickOk = true
              markQuickReadEntry(result.outd)
              speedNote += `\n速读: ${join(result.outd, '速读.md')}\n地址索引: ${join(result.outd, '地址索引.csv')}`
            } else {
              speedNote += `\n速读生成失败: ${(built.quick && built.quick.text) || '未知原因'}`
            }
            notifySpeedView(exec?.agent, abs)
          }
        } else {
          const built = buildCodesysSpeedView(result.outd, abs)
          const quick = buildCodesysQuickRead(result.outd, abs)
          speedNote = built.ok
            ? `\n速览: ${join(result.outd, '程序速览.md')}`
            : `\n速览生成失败: ${built.text}`
          if (quick.ok) { quickOk = true; markQuickReadEntry(result.outd) }
          speedNote += quick.ok
            ? `\n速读: ${join(result.outd, '速读.md')}\n地址索引: ${join(result.outd, '地址索引.csv')}`
            : `\n速读生成失败: ${quick.text}`
          if (built.ok) notifySpeedView(exec?.agent, abs)
        }
        return { ok: true, text: `已解码完成（类型: ${result.kind}）\n输出目录: ${result.outd}\n${result.text}\n${nextOf()}` + speedNote + maybeLadderHint() + reportHint(result.outd, result.kind === 'dvp' ? 'dvp' : 'codesys', abs) + ctxToolHint }
      }
      if (kind === 'hmismart') {
        throw new Error(
          '这是触摸屏（HMI）工程，不在本插件的范围：\n'
          + '· .hmismart（西门子 WinCC flexible SMART）请用 HMI 解码工具\n'
          + '· .fsprj 或含 HMI\\Frame 的 FStudio 工程目录请用触摸屏工程工具\n'
          + '本插件（plc-decode）只处理 PLC 工程：.project / .dvp / .smart / .smartlib / .cxp / .cxt。'
        )
      }
      if (kind === 'omron-cxp' || kind === 'omron-cxt') {
        const outd = outDir || defaultArchiveDir(abs, sessionBase(exec?.agent))
        const r = decodeOmronProject(abs, outd)
        const plc = r.model.resources[0]?.plc?.config
        const lines = [
          `已解码完成（类型: ${r.kind}）`,
          `输出目录: ${r.outDir}`,
          `格式: ${r.kind === 'omron-cxp' ? '欧姆龙 CX-Programmer .cxp（PKWARE DCL 压缩）→ CX-Programmer 文本工程' : '欧姆龙 CX-Programmer .cxt（原生文本工程）'}`,
          `机型: ${plc?.device ?? '?'}（CPU ${plc?.cpu ?? '?'}）`,
          `规模: ${r.stats.programs} 个程序 / ${r.stats.sections} 个段 / ${r.stats.nonEmptyRungs} 个非空梯级 / ${r.stats.instructions} 条指令；全局变量 ${r.stats.globalVariables}、局部变量 ${r.stats.localVariables}`,
          `参考核对: 现役助记符词表命中 ${r.reference.modernMatchedDistinct}/${r.reference.distinct} 种（${r.reference.modernMatchedUses}/${r.reference.uses} 条）；旧 SYSWIN 表 ${r.reference.legacyMatchedDistinct}/${r.reference.distinct} 种（仅作旧表参考）`,
          `源文件指纹: ${r.fingerprint.size.toLocaleString('en-US')} B / ${r.fingerprint.mtime} / SHA-256 ${r.fingerprint.sha256}`,
          r.staleWarn,
          `下一步: 先读 ${join(r.outDir, '速读.md')}；完整助记符在 ${join(r.outDir, '解码报告.md')}；变量看 ${join(r.outDir, '变量表.tsv')}；机器检索用 ${join(r.outDir, '指令表.tsv')}。`,
        ].filter(Boolean)
        return { ok: true, text: lines.join('\n') }
      }
      const result = kind === 'smart' ? decodeSmartFile(abs, outDir, sessionBase(exec?.agent)) : decodeSmartLib(abs, outDir, sessionBase(exec?.agent))
      let quickNote = ''
      if (kind === 'smart') {
        const speed = buildSmartSpeedView(result.outdir, abs)
        const quick = buildSmartQuickRead(result.outdir, abs)
        if (quick.ok) markQuickReadEntry(result.outdir)
        quickNote = quick.ok
          ? `\n下一步: 拓扑读 ${join(result.outdir, '程序.lad')}，地址读写查 ${join(result.outdir, '速读.md')}（总览见 00-目录.md）`
          : ''
        quickNote += speed.ok
          ? `\n速览: ${join(result.outdir, '程序速览.md')}`
          : `\n速览生成失败: ${speed.text}`
        quickNote += quick.ok
          ? `\n速读: ${join(result.outdir, '速读.md')}\n地址索引: ${join(result.outdir, '地址索引.csv')}`
          : `\n速读生成失败: ${quick.text}`
      }
      return { ok: true, text: `已解码完成（类型: ${kind}）:\n${result.proceed}` + quickNote + maybeLadderHint() + reportHint(result.outdir ?? outDir ?? join(sessionBase(exec?.agent), '解码归档'), 'smart', abs) + ctxToolHint }
    },
  })

  // ── 工具二：SMART 子程序内部结构解析（讲解「XX 子程序怎么写」用）──
  // ── 工具四·B：SMART 子程序内部结构解析（讲解"XX 子程序怎么写"用）──
  ctx.tools.register({
    name: 'smart-pou-structure',
    description: '解析西门子 S7-200 SMART 工程(.smart)中某个子程序的内部结构：接口参数（L 区地址+类型）、盒级指令链（指令名/引脚/操作数/符号名，按偏移顺序）、调用点及实参。用户问"XX 子程序是怎么写的/内部怎么实现/帮我讲解子程序"时调用。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 文件路径（绝对路径或相对工作目录）。' },
        pou: { type: 'string', description: '可选：块名；缺省输出全部块的结构（较长，建议指定块名）。' },
        outDir: { type: 'string', description: '可选：报告另存目录；缺省只在返回文本里给报告，不落盘。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const file = typeof args.file === 'string' ? args.file.trim() : ''
      if (!file) throw new Error('参数 file 不能为空')
      const abs = resolve(file)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${file}`)
      const pouFilter = typeof args.pou === 'string' && args.pou.trim() ? args.pou.trim() : undefined
      const { report } = decodeSmartPouStructure(abs, pouFilter)
      const outDir = typeof args.outDir === 'string' && args.outDir.trim() ? resolve(args.outDir.trim()) : undefined
      if (outDir) {
        mkdirSync(outDir, { recursive: true })
        const name = pouFilter ? `${pouFilter}_内部结构.md` : '全部子程序_内部结构.md'
        writeFileSync(join(outDir, name), report, 'utf8')
        return { ok: true, text: `${report}\n\n---\n报告已存: ${join(outDir, name)}` }
      }
      return { ok: true, text: report }
    },
  })

  // ── 工具五：新旧工程对比（.project / 已解码目录）──
  ctx.tools.register({
    name: 'codesys-diff-project',
    description: '对比新旧两个 CoDeSys/LeadSysStudio 工程（各自可为 .project 或已解码目录）。默认输出语义化摘要：按声明名对齐（新增/删除/地址/类型/初值/注释变化）、逻辑语句增删（去空白/注释后）、纯顺序变化与噪音计数，一屏读完；full=true 时输出原行级完整报告。',
    parameters: {
      type: 'object',
      properties: {
        old: {
          type: 'string',
          description: '旧工程：.project 文件路径，或已解码目录路径（含 pous\\ 与 全部字符串.txt）。',
        },
        new: {
          type: 'string',
          description: '新工程：.project 文件路径，或已解码目录路径。',
        },
        full: {
          type: 'boolean',
          description: '可选：true 输出原行级完整对比报告（默认只给语义摘要）',
        },
      },
      required: ['old', 'new'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const oldP = String(args.old ?? '').trim()
      const newP = String(args.new ?? '').trim()
      if (!oldP || !newP) throw new Error('参数 old / new 不能为空')
      const { notes, report } = await runDiff(ctx, oldP, newP, exec.signal, sessionBase(exec?.agent), exec, args.full === true)
      return { ok: true, text: notes.length ? `${notes.join('\n')}\n\n${report}` : report }
    },
  })

  // ── 工具：CoDeSys ST 第一版分析（输出追溯 / 任务顺序读写审计，只读）──
  ctx.tools.register({
    name: 'plc-trace',
    description: 'CoDeSys/LeadSysStudio 输出点条件追溯（ST 第一版，只读）：给工程（.project 或已解码目录）和目标符号/地址，反查写入点与 IF/ELSIF/ELSE 条件树、引用符号（递归展开）、HMI/外部参数（AT 地址）、状态/时序依赖实例与未解析项；支持 format=json。静态分析边界：库函数内部、间接寻址、复杂语法不展开，结果标明未解析。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '工程文件 .project 或已解码目录（含 pous\\ 与 语义索引.json）' },
        target: { type: 'string', description: '目标符号名（如 DO_吸盒1）或地址（如 %MX1.1）；也支持位/成员写法（如 DO_扩展输出1.6）' },
        depth: { type: 'integer', minimum: 0, maximum: 8, description: '可选：引用符号递归展开深度，默认 3' },
        includeHmi: { type: 'boolean', description: '可选：是否把 HMI/外部 AT 地址参数单列，默认 true' },
        format: { type: 'string', enum: ['text', 'json'], description: '可选：输出格式，默认 text' },
      },
      required: ['file', 'target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      try {
        const dir = await resolveAnalyzeDir(ctx, args.file, exec)
        const argv = ['trace', dir, '--target', String(args.target ?? '').trim(), '--format', args.format === 'json' ? 'json' : 'text']
        if (Number.isInteger(args.depth)) argv.push('--depth', String(args.depth))
        if (args.includeHmi === false) argv.push('--no-hmi')
        if (!String(args.target ?? '').trim()) throw new Error('target 不能为空：给符号名或地址')
        const r = await runPy(ctx, 'codesys_analyze.py', argv, dirname(dir), exec && exec.signal, exec)
        return { ok: r.ok, text: r.text }
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })
  ctx.tools.register({
    name: 'plc-scan-check',
    description: 'CoDeSys/LeadSysStudio 任务顺序与读写审计（ST 第一版，只读）：按 Task Configuration 挂载程序与调用关系近似执行顺序，检查同周期多写、读先于写、跨任务共享、边沿/状态变量多处改写、外部写与程序写同地址，以及只写不读/只读不写与 HMI 外部参数单列；支持 format=json。执行顺序为静态推算，不替代编译/实开；库内部、指针、间接寻址不展开。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '工程文件 .project 或已解码目录（含 pous\\ 与 语义索引.json）' },
        task: { type: 'string', description: '可选：只看涉及该任务（或对象）的发现' },
        format: { type: 'string', enum: ['text', 'json'], description: '可选：输出格式，默认 text' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      try {
        const dir = await resolveAnalyzeDir(ctx, args.file, exec)
        const argv = ['scan-check', dir, '--format', args.format === 'json' ? 'json' : 'text']
        if (args.task) argv.push('--task', String(args.task).trim())
        const r = await runPy(ctx, 'codesys_analyze.py', argv, dirname(dir), exec && exec.signal, exec)
        return { ok: r.ok, text: r.text }
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  // ── 统一上下文查询（内部调包内 *_context.py，解析脚本绝对路径与解释器，避免技能相对路径踩空）──
  ctx.tools.register({
    name: 'plc-context',
    description: '从已解码语义索引按对象/块/网络/地址/符号/任务取局部上下文（内部调用插件自带 codesys_context.py / dvp_context.py / smart_context.py，不要求拼脚本路径）。file 给 .project/.dvp/.smart 工程文件（归档产物新鲜则复用，缺失或过期自动解码）或已解码目录；不带筛选条件默认返回该工程的对象/段/块索引地图；action=check 做索引一致性核对（CoDeSys 需直接给 .project 文件，跑 semantic 检查）。只读，不改工程原件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.project / .dvp / .smart 工程文件路径，或已解码目录（含 语义索引.json）。' },
        action: { type: 'string', enum: ['query', 'list', 'check'], description: '可选：query 按筛选条件取上下文（默认，未给条件时给索引地图）；list 列对象/段/块清单；check 核对语义索引一致性（CoDeSys 需给 .project 文件路径）。' },
        object: { type: 'string', description: '可选（CoDeSys）：程序/动作/功能块对象名，取其及工程内调用闭包；与 symbol/address/task 互斥。' },
        block: { type: 'string', description: '可选（SMART）：块名；只给 block 列整块各网络摘要，配 net 取该网络指令正文；与 address/symbol 互斥。' },
        net: { type: 'integer', minimum: 1, description: '可选（SMART）：网络号，须与 block 一起传（取该块指定网络）。' },
        segment: { type: 'integer', minimum: 1, description: '可选（DVP）：段号（从 1 起）；与 address/symbol 互斥。' },
        address: { type: 'string', description: '可选：地址（如 %MW20、M19.0、D670）；与 object/block/segment/task 等其它筛选条件互斥。' },
        symbol: { type: 'string', description: '可选：符号名（CoDeSys/DVP/SMART 均支持，DVP 内按地址器件查）；与其它筛选条件互斥。' },
        task: { type: 'string', description: '可选（CoDeSys）：任务名，看挂载程序及职责；与 object/symbol/address 互斥。' },
        maxLines: { type: 'integer', minimum: 20, maximum: 5000, description: '可选：返回结果最多行数（默认 500，超出截断并注明省略行数）。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const sig = exec && exec.signal ? exec.signal : undefined
      const action = args.action ? String(args.action) : 'query'
      const maxLines = Number.isInteger(args.maxLines) ? Math.max(20, Math.min(5000, args.maxLines)) : 500
      try {
        const raw = String(args.file ?? '').trim()
        if (!raw) throw new Error('file 不能为空：给 .project/.dvp/.smart 工程文件或已解码目录')
        const abs = resolve(raw)
        if (!existsSync(abs)) throw new Error(`路径不存在: ${raw}`)

        let platform = ''
        let dir = ''
        let projAbs = null
        let reused = false
        if (statSync(abs).isDirectory()) {
          const idxPath = join(abs, '语义索引.json')
          if (!existsSync(idxPath)) throw new Error(`目录缺少 语义索引.json（请先解码）：${abs}`)
          const idx = JSON.parse(readFileSync(idxPath, 'utf8'))
          if (Array.isArray(idx.objects)) platform = 'codesys'
          else if (Array.isArray(idx.networks)) platform = 'dvp'
          else if (Array.isArray(idx.blocks)) platform = 'smart'
          else throw new Error(`无法从 ${idxPath} 识别平台类型（需含 objects/networks/blocks 之一）`)
          dir = abs
        } else {
          const { kind } = identify(abs)
          if (kind === 'project' || kind === 'dvp' || kind === 'smart') {
            platform = kind === 'project' ? 'codesys' : kind
          } else {
            throw new Error(`不支持该工程类型的上下文查询: ${kind}（仅支持 .project / .dvp / .smart）`)
          }
          if (/\.project$/i.test(abs)) projAbs = abs
          const base = sessionBase(exec?.agent)
          const cand = defaultArchiveDir(abs, base)
          const fresh = isArchiveFreshForSource(abs, cand)
          if (fresh) {
            dir = cand
            reused = true
          } else if (platform === 'smart') {
            const r = decodeSmartFile(abs, undefined, base)
            dir = r.outdir
          } else {
            const r = await decodeCodesysProject(ctx, abs, sig, exec, undefined, base)
            if (!r || !r.outd) throw new Error('解码未返回输出目录')
            dir = r.outd
          }
        }

        const capText = (text) => {
          const lines = String(text ?? '').split(/\r?\n/)
          if (lines.length <= maxLines) return text
          return lines.slice(0, maxLines).join('\n') + `\n…（已显示前 ${maxLines} 行，省略 ${lines.length - maxLines} 行；请缩小查询范围或调大 maxLines）`
        }
        const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0 ? v.trim() : ''
        const object = nonEmpty(args.object), block = nonEmpty(args.block)
        const address = nonEmpty(args.address), symbol = nonEmpty(args.symbol), task = nonEmpty(args.task)
        const seg = Number.isInteger(args.segment) ? args.segment : null
        const net = Number.isInteger(args.net) ? args.net : null

        if (action === 'check' && platform === 'codesys') {
          if (!projAbs) throw new Error('CoDeSys 的 action=check 需要直接给 .project 工程文件路径（内部核对 semantic 索引一致性）；传目录时请改用 query/list')
          const r = await runPy(ctx, 'check_edit.py', [projAbs, '--decoded', dir, '--only', 'semantic'], dirname(dir), sig, exec)
          return { ok: r.ok, text: r.ok ? capText(r.text) : r.text }
        }

        let script = 'codesys_context.py'
        const sel = []
        if (platform === 'codesys') {
          const picks = []
          if (object) picks.push(['--object', object])
          if (symbol) picks.push(['--symbol', symbol])
          if (address) picks.push(['--address', address])
          if (task) picks.push(['--task', task])
          if (picks.length > 1) throw new Error('CoDeSys 查询一次只给一个筛选条件（object / symbol / address / task 四选一）')
          if (action === 'list') sel.push('--list')
          else if (picks[0]) sel.push(...picks[0])
          sel.push('--max-lines', String(maxLines))
        } else if (platform === 'dvp') {
          script = 'dvp_context.py'
          const addrQ = address || symbol
          const count = (seg !== null ? 1 : 0) + (addrQ ? 1 : 0)
          if (count > 1) throw new Error('DVP 查询一次只给一个筛选条件（segment 或 address/symbol）')
          if (action === 'list') sel.push('--list')
          else if (action === 'check') sel.push('--check')
          else if (seg !== null) sel.push('--network', String(seg))
          else if (addrQ) sel.push('--address', addrQ)
        } else {
          script = 'smart_context.py'
          if (net !== null && !block) throw new Error('SMART 的 net（网络号）需与 block（块名）一起传')
          const picks = []
          if (address) picks.push(['--address', address])
          if (symbol) picks.push(['--symbol', symbol])
          if (block && net !== null) picks.push(['--network', block, '--net', String(net)])
          else if (block) picks.push(['--block', block])
          if (picks.length > 1) throw new Error('SMART 查询一次只给一个筛选条件（block[/net]、address、symbol 选一）')
          if (action === 'list') sel.push('--list')
          else if (action === 'check') sel.push('--check')
          else if (picks[0]) sel.push(...picks[0])
        }

        const argv = [dir, ...sel]
        const r = await runPy(ctx, script, argv, dirname(dir), sig, exec)
        if (!r.ok) return { ok: false, text: r.text }
        const platName = platform === 'codesys' ? 'CoDeSys' : platform === 'dvp' ? '台达DVP' : 'SMART'
        return { ok: true, text: `【${platName} 上下文｜${dir}${reused ? '（复用新鲜解码产物）' : ''}】\n` + capText(r.text) }
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  // ── 工具六：SMART 新旧工程对比 ──
  ctx.tools.register({
    name: 'smart-diff-project',
    description: '对比新旧两个西门子 S7-200 SMART 工程(.smart)。默认语义化摘要：块内指令增删（去偏移，按指令+操作数多重集）、块增删、符号表新增/移除/改名、顺序与偏移噪音计数；full=true 时输出原块清单/调用链/I-O/符号表完整报告。只读。',
    parameters: {
      type: 'object',
      properties: {
        old: { type: 'string', description: '旧工程 .smart 文件路径（绝对路径或相对工作目录）。' },
        new: { type: 'string', description: '新工程 .smart 文件路径。' },
        outDir: { type: 'string', description: '可选：输出目录；缺省写到「<归档根>\\<新工程所在文件夹名>\\」（归档根默认「解码归档」，可用插件配置 archiveDir 改）。' },
        full: { type: 'boolean', description: '可选：true 输出原完整对比报告（默认只给语义摘要）' },
      },
      required: ['old', 'new'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const oldP = String(args.old ?? '').trim()
      const newP = String(args.new ?? '').trim()
      if (!oldP || !newP) throw new Error('参数 old / new 不能为空')
      for (const q of [oldP, newP]) {
        const ab = resolve(q)
        if (!existsSync(ab)) throw new Error(`文件不存在: ${q}`)
      }
      const oldAbs = resolve(oldP); const newAbs = resolve(newP)
      if (args.full === true) {
        const outDir = typeof args.outDir === 'string' && args.outDir.trim() ? resolve(args.outDir.trim()) : undefined
        const { proceed, report } = smartDiff(oldAbs, newAbs, outDir, sessionBase(exec?.agent))
        return { ok: true, text: `${proceed}\n\n${report}` }
      }
      const o = parseSmartOnce(oldAbs); const n = parseSmartOnce(newAbs)
      const report = smartSemanticSummary(o, n, { labelOld: oldAbs, labelNew: newAbs })
      return { ok: true, text: report }
    },
  })

  ctx.tools.register({
    name: 'smart-trace',
    description: '西门子 S7-200 SMART 输出点条件追溯（第一版，只读，LAD 结构）：给 .smart 或已解码目录与目标地址/符号，列出写入点、原生 LAD 网络拓扑、引用符号（按写入点递归展开）、HMI/外部参数符号、TON/CTU/R_TRIG 等状态时序指令与未解析项；支持 format=json。静态分析：库块内部、间接寻址与未校验块不展开。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件或已解码目录（含 语义索引.json 与 程序.lad）' },
        target: { type: 'string', description: '目标地址（如 Q0.1、M2.1、VW100）或符号表中的符号名' },
        depth: { type: 'integer', minimum: 0, maximum: 8, description: '可选：引用符号递归展开深度，默认 3' },
        format: { type: 'string', enum: ['text', 'json'], description: '可选：输出格式，默认 text' },
      },
      required: ['file', 'target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      try {
        const dir = await resolveSmartAnalysisDir(args.file, exec)
        const model = loadSmartAnalysis(dir)
        const target = String(args.target ?? '').trim()
        if (!target) throw new Error('target 不能为空：给地址或符号名')
        const depth = Number.isInteger(args.depth) ? args.depth : 3
        const fmt = args.format === 'json' ? 'json' : 'text'
        const res = smartTrace(model, target, Math.max(0, Math.min(depth, 8)), fmt)
        return { ok: true, text: fmt === 'json' ? JSON.stringify(res, null, 2) : res }
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  ctx.tools.register({
    name: 'smart-scan-check',
    description: '西门子 S7-200 SMART 简化版读写审计（第一版，只读）：按主程序→CALL→子程序/中断近似执行顺序，报同周期多写、读先于写、边沿/状态/T-C 多处改写、外部（屏/触摸/HMI/通信）写与程序写同址、只写不读/只读不写；无 Task Configuration 多任务（不做跨任务共享）；支持 format=json。静态近似，不替代编译与实开。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件或已解码目录（含 语义索引.json）' },
        format: { type: 'string', enum: ['text', 'json'], description: '可选：输出格式，默认 text' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      try {
        const dir = await resolveSmartAnalysisDir(args.file, exec)
        const model = loadSmartAnalysis(dir)
        const fmt = args.format === 'json' ? 'json' : 'text'
        const res = smartScanCheck(model, fmt)
        return { ok: true, text: fmt === 'json' ? JSON.stringify(res, null, 2) : res }
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  // ── 工具七：SMART 地址空闲分析（加功能前的地址规划）──
  ctx.tools.register({
    name: 'smart-free-space',
    description: '西门子 S7-200 SMART 工程地址占用与空闲段分析：输出 ①有符号名清单（含"备用"类预留坑，一律勿动）②程序已引用清单 ③真正空闲段（无名字+无引用+连续）。用于"在已有工程上加功能、按工程习惯规划新地址"类任务。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径（绝对或相对工作目录）；或已解码目录路径（含 解码报告.md 与 记录.json）。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const isDir = existsSync(join(abs, '记录.json')) && existsSync(join(abs, '解码报告.md'))
      let records, userSyms, ptrRefs = null
      if (isDir) {
        const j = JSON.parse(readFileSync(join(abs, '记录.json'), 'utf8'))
        records = j.records ?? []
        userSyms = [...(j.userSyms ?? [])]
      } else {
        const o = parseSmartOnce(abs)
        records = o.records
        userSyms = o.userSyms
        try { const { data } = decodeContainer(readFileSync(abs)); ptrRefs = scanPtrRefs(data) } catch { ptrRefs = null }
      }
      return { ok: true, text: `地址占用与空闲段分析（${isDir ? '已解码目录' : basename(abs)}）:\n${freeSpaceReport(userSyms, records, ptrRefs)}` }
    },
  })

  // ── 工具：地址冲突体检（重叠 + 连续空间不足）──
  ctx.tools.register({
    name: 'smart-conflict',
    description: '西门子 S7-200 SMART 地址冲突体检（两个口径）：①**重叠冲突**——两个不同身份的变量压在同一批字节（A级=双方都有符号名，真冲突；B级=双方都已引用、至少一方无名，疑似；C级=仅符号表登记）；②**连续空间不足（碎片）**——某个连续空闲区长度不是 4 的整数倍时，尾部那几字节放不下双字、永久浪费（旧检测只有重叠一维，会漏掉这种）。还可给 needDoubles 参数直接推荐候选地址。用于"某地址能不能用/还有哪些地址有冲突/加变量该放哪"类问题。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径（绝对或相对工作目录）；或已解码目录（含 记录.json 与 解码报告.md）。' },
        needDoubles: { type: 'number', description: '可选：要放几个双字（VD）。给了就额外输出候选地址推荐，优先选所在空闲段最小的（碎渣最少）。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const isDir = existsSync(join(abs, '记录.json')) && existsSync(join(abs, '解码报告.md'))
      let records, userSyms, ptrRefs = null
      if (isDir) {
        const j = JSON.parse(readFileSync(join(abs, '记录.json'), 'utf8'))
        records = j.records ?? []
        userSyms = [...(j.userSyms ?? [])]
      } else {
        const o = parseSmartOnce(abs)
        records = o.records
        userSyms = o.userSyms
        try { const { data } = decodeContainer(readFileSync(abs)); ptrRefs = scanPtrRefs(data) } catch { ptrRefs = null }
      }
      const need = Number(args.needDoubles ?? 0) || 0
      const body = conflictReport(userSyms, records, ptrRefs, need, 4096)
      return { ok: true, text: `地址冲突体检（${isDir ? '已解码目录' : basename(abs)}）:\n${body}` }
    },
  })

  // ── 工具八：变量使用体检（查某变量用在哪、和谁共用字节）──
  ctx.tools.register({
    name: 'smart-var-usage',
    description: '西门子 S7-200 SMART 变量使用体检：给一个地址（VD20/VW220/VB5/V20.0/M10.0），输出 ①它的全部引用点（块+偏移+同盒其它操作数+盒内实名指令）②与它共用同一批字节的其它地址形式（位/字节/字/双字重叠体检）③符号名 ④**写入点判定**（谁在写这个地址：线圈/SET/RST 由"同盒出现两次"或"网点二次出现"定死，指令名可信的写出类指令标"写?"，并给出块内判读顺序与复位链看条件的方法）。用于回答"某变量这样用有没有问题/都在哪用到/**谁在写它、什么时候复位**"。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径，或已解码目录（含 记录.json 与 解码报告.md）。' },
        target: { type: 'string', description: '要体检的地址，如 VD20、VW220、V20.0、M10.0。' },
      },
      required: ['file', 'target'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const p = String(args.file ?? '').trim()
      const target = String(args.target ?? '').trim().toUpperCase()
      if (!p) throw new Error('参数 file 不能为空')
      if (!target) throw new Error('参数 target 不能为空（如 VD20）')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const isDir = existsSync(join(abs, '记录.json')) && existsSync(join(abs, '解码报告.md'))
      let records, userSyms, elemRows, ptrRefs = null
      if (isDir) {
        const j = JSON.parse(readFileSync(join(abs, '记录.json'), 'utf8'))
        records = j.records ?? []
        userSyms = [...(j.userSyms ?? [])]
      } else {
        const o = parseSmartOnce(abs)
        records = o.records
        userSyms = o.userSyms
        try {
          const { data } = decodeContainer(readFileSync(abs))
          elemRows = ladderElems(data, 0x900, data.length, elemSymMap(data))
          ptrRefs = scanPtrRefs(data) // 指针实参（&地址）单独一套编码，不扫它会把被指针点着的地址报成"0 引用"
        } catch { elemRows = null }
      }
      return { ok: true, text: `变量使用体检（${isDir ? '已解码目录' : basename(abs)}）:\n${varUsageReport(records, userSyms, target, elemRows, ptrRefs)}` }
    },
  })

  // ── 工具九：字节级引脚/操作数定位──
  ctx.tools.register({
    name: 'smart-pin-dump',
    description: '西门子 S7-200 SMART 字节级定位：① 给地址（VW220／VD390／M30.0）→ 列出它在工程文件里的全部字节出现位置与每处所在记录的操作数序列；② 给偏移区间（十六进制）→ 按记录列出该区间的操作数流与常数原文。用于回答"算出来的值有没有下游读者""两个盒为什么写同一个地址"这类引脚级问题。**判"某位到底有没有被写"别用本工具**——它按操作数间隔切盒，线圈会被报成"单操作数盒（触点）"，且用符号名写的元素（S/R 线圈等）看不到；判读/写请用 smart-ladder-elements。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径。' },
        addr: { type: 'string', description: '要定位的地址，如 VW220、VD390、M30.0（与 from/to 二选一）。' },
        from: { type: 'string', description: '区间起点，十六进制偏移，如 C3F0。' },
        to: { type: 'string', description: '区间终点，十六进制偏移，如 C560。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const { data } = decodeContainer(readFileSync(abs))
      const addr = String(args.addr ?? '').trim()
      if (addr) {
        const recs = pinRecords(data, 0, data.length)
        return { ok: true, text: `字节级定位（${basename(abs)}）:\n${pinDumpAddr(data, recs, addr)}` }
      }
      const from = parseInt(String(args.from ?? '').replace(/^0x/i, ''), 16)
      const to = parseInt(String(args.to ?? '').replace(/^0x/i, ''), 16)
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('需要 addr，或给出有效的 from/to（十六进制）')
      return { ok: true, text: `字节级区间导出（${basename(abs)}）:\n${pinDumpRange(data, from, to)}` }
    },
  })

  // ── 工具十一：盒级引脚表──
  ctx.tools.register({
    name: 'smart-box-pins',
    description: '西门子 S7-200 SMART 盒级引脚表：按偏移区间（或整块）列出每个库调用盒（MBUS_CTRL／MBUS_MSG／TON／CTU／MOV_* 等）的「引脚名 = 实参」，把实参直接对到引脚上，不必再回读字节。由调用盒名 + 引脚序号 + 标准库引脚表解出；引脚序号判不出就跳过、超表就回落成「引脚#N」。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径。' },
        from: { type: 'string', description: '区间起点，十六进制偏移（如 5DC8）。' },
        to: { type: 'string', description: '区间终点，十六进制偏移（如 9000）。' },
      },
      required: ['file', 'from', 'to'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const { data } = decodeContainer(readFileSync(abs))
      const from = parseInt(String(args.from ?? '').replace(/^0x/i, ''), 16)
      const to = parseInt(String(args.to ?? '').replace(/^0x/i, ''), 16)
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('需要有效的 from/to（十六进制）')
      return { ok: true, text: `盒级引脚表（${basename(abs)}）:\n${boxPinout(data, from, to)}` }
    },
  })

  // ── 工具十：梯形图元素级读/写判定（判定函数已提到模块级，供 var-usage 共用）──
  ctx.tools.register({
    name: 'smart-ladder-elements',
    description: '西门子 S7-200 SMART 原生 LAD 读/写判定：给一个地址或一批地址（逗号分隔）→ 列出每处在哪个块/网络、是读（触点、能确定 IN 的指令盒）还是写（线圈、能确定 OUT 的指令盒）；多行库调用盒与未知指令记「未判」。只把原生已校验块纳入读写结论，未校验库块另附编译记录出现块作线索。用于回答"这些位到底有没有被写""谁把它置位/复位"；不再用旧的元素串扫描（它看不到线圈与 MOV 的写，会误报从没写过）。给 from/to 时按偏移顺序列出该段全部元素。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径。' },
        addr: { type: 'string', description: '要判的地址，如 M28.2、VW220、M30.0；**一批地址用逗号分隔**（如 M29.0,M29.1,M29.2），批量会先出一张"每个地址几处写/几处读"的表（与 from/to 二选一）。' },
        from: { type: 'string', description: '区间起点，十六进制偏移（如 1E59）。' },
        to: { type: 'string', description: '区间终点，十六进制偏移（如 5DC8）。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const { data } = decodeContainer(readFileSync(abs))
      const addr = String(args.addr ?? '').trim().toUpperCase()
      if (addr) return { ok: true, text: smartNativeRwReport(abs, addr) }
      const from = parseInt(String(args.from ?? '').replace(/^0x/i, ''), 16)
      const to = parseInt(String(args.to ?? '').replace(/^0x/i, ''), 16)
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('需要 addr，或给出有效的 from/to（十六进制）')
      return { ok: true, text: `梯形图元素序列（${basename(abs)}）:\n${ladderElementsRange(data, from, to)}` }
    },
  })

  // ── 工具十一：网络级轨迹（触点／写元件／指令盒合到同一偏移轴；走 assets/smart-net-trace.mjs）──
  ctx.tools.register({
    name: 'smart-net-trace',
    description: '西门子 S7-200 SMART 网络级轨迹：给偏移区间，按偏移顺序把这一段里的「触点（读）／写元件（线圈、带 OUT 的盒、S-R）／指令盒（指令名 + 引脚名 + 操作数 + 常数）／常数」合成一条可读轨迹。**要看串/并联与边沿请用 `smart-lad`（那条已解出、可出 LD/A/O/LPS/LRD/LPP）**；本工具只给元件先后与端点号，别按先后推 AND/OR。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径。' },
        from: { type: 'string', description: '区间起点，十六进制偏移（如 5DC8）。' },
        to: { type: 'string', description: '区间终点，十六进制偏移（如 9000）。' },
        raw: { type: 'boolean', description: 'true 时连每个指令盒窗口的原始 hex 一起打印（核对引脚归属时用）。' },
      },
      required: ['file', 'from', 'to'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const from = String(args.from ?? '').replace(/^0x/i, '')
      const to = String(args.to ?? '').replace(/^0x/i, '')
      if (!/^[0-9a-fA-F]+$/.test(from) || !/^[0-9a-fA-F]+$/.test(to)) throw new Error('需要有效的 from/to（十六进制偏移）')
      const script = join(ASSETS_DIR, 'smart-net-trace.mjs')
      if (!existsSync(script)) throw new Error(`插件资源缺失: ${script}`)
      const policy = ctx.sandboxPolicy && exec && exec.agent
        ? ctx.sandboxPolicy.resolve({ session: exec.agent.session })
        : undefined
      const spec = ctx.shell.resolve({
        command: `& ${psq(process.execPath)} ${psq(script)} ${psq(abs)} ${from} ${to}${args.raw ? ' --raw' : ''}`,
        workdir: dirname(abs),
        timeoutMs: TIMEOUT_MS,
        ...policy ? { sandboxPolicy: policy } : {},
        ...exec && exec.signal ? { signal: exec.signal } : {},
      })
      const res = await shellResult(ctx, spec)
      const out = String(res.stdout?.text ?? '').trim()
      const err = String(res.stderr?.text ?? '').trim()
      if (res.exitCode !== 0) throw new Error(`网络轨迹脚本退出码 ${res.exitCode}\n${err || out || '(无输出)'}`)
      return { ok: true, text: `网络级轨迹（${basename(abs)} 0x${from}-0x${to}）:\n${out}` }
    },
  })

  // ── 工具十二：从 .smart 的原生 LAD 单元还原文字梯形图（串联/并联/多分支的真实位置，不摊平编译序列）──
  ctx.tools.register({
    name: 'smart-lad',
    description: '西门子 S7-200 SMART 梯形图连线还原：直接读 .smart 的原生 LAD 单元（行列位置、常开/常闭/上升沿/下降沿、=/S/R 线圈、竖线标记与指令盒实参），按块、按原生网络号（从 1 起，与工程编号一致）输出文字梯形图——串联、并联、多分支按真实连接画出。用它回答“这段怎么串并联、哪几条是并联支路、边沿在哪、定时器与输出怎么连带”。不支持的版本/块或含多行库调用盒的网络明确报未校验，不拿平铺指令序列冒充拓扑；只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径。' },
        block: { type: 'string', description: '可选：块名；不填则输出全部块。' },
        net: { type: 'string', description: '可选：只看该块的第 N 个网络（配合 block 用）。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const p = String(args.file ?? '').trim()
      if (!p) throw new Error('参数 file 不能为空')
      const abs = resolve(p)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      const script = join(ASSETS_DIR, 'smart-native-lad.mjs')
      if (!existsSync(script)) throw new Error(`插件资源缺失: ${script}`)
      const block = String(args.block ?? '').trim()
      const net = String(args.net ?? '').trim()
      const policy = ctx.sandboxPolicy && exec && exec.agent
        ? ctx.sandboxPolicy.resolve({ session: exec.agent.session })
        : undefined
      const spec = ctx.shell.resolve({
        command: `& ${psq(process.execPath)} ${psq(script)} ${psq(abs)}${block ? ' ' + psq(block) : ''}${net ? ' --net=' + psq(net) : ''}`,
        workdir: dirname(abs),
        timeoutMs: TIMEOUT_MS,
        ...policy ? { sandboxPolicy: policy } : {},
        ...exec && exec.signal ? { signal: exec.signal } : {},
      })
      const res = await shellResult(ctx, spec)
      const out = String(res.stdout?.text ?? '').trim()
      const err = String(res.stderr?.text ?? '').trim()
      if (res.exitCode !== 0) throw new Error(`原生 LAD 连线还原失败（退出码 ${res.exitCode}）：${err || out || '(无输出)'}\n该块/网络拓扑未校验，不退回旧平铺序列。`)
      return { ok: true, text: `原生 LAD 文字梯形图（${basename(abs)}${block ? ' · ' + block : ''}）:\n${out}` }
    },
  })

  // ── 工具十三：比较指令语法核对（拿 STL 导出验解码器的操作码语法，不靠手抄对照表）──
  ctx.tools.register({
    name: 'smart-opcal',
    description: '西门子 S7-200 SMART 比较指令语法核对：拿同一工程导出的 STL（.awl/.txt）逐条比对解码器按语法算出的比较助记符，报「对上多少条、哪一条对不上」。解码器的比较操作码来自语法（连续三块、每块 6 个关系 × 3 个栈操作），不存手抄对照表；需要复核语法或换工程/换版本时跑它。只读，不改动工程文件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.smart 工程文件路径。' },
        awl: { type: 'string', description: '同一工程导出的 STL 文件路径（.awl 或 .txt）。' },
      },
      required: ['file', 'awl'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const p = String(args.file ?? '').trim()
      const a = String(args.awl ?? '').trim()
      if (!p || !a) throw new Error('参数 file 与 awl 都不能为空')
      const abs = resolve(p)
      const absAwl = resolve(a)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${p}`)
      if (!existsSync(absAwl)) throw new Error(`文件不存在: ${a}`)
      const script = join(ASSETS_DIR, 'smart-opcal.mjs')
      if (!existsSync(script)) throw new Error(`插件资源缺失: ${script}`)
      const policy = ctx.sandboxPolicy && exec && exec.agent
        ? ctx.sandboxPolicy.resolve({ session: exec.agent.session })
        : undefined
      const spec = ctx.shell.resolve({
        command: `& ${psq(process.execPath)} ${psq(script)} ${psq(abs)} ${psq(absAwl)}`,
        workdir: dirname(abs),
        timeoutMs: TIMEOUT_MS,
        ...policy ? { sandboxPolicy: policy } : {},
        ...exec && exec.signal ? { signal: exec.signal } : {},
      })
      const res = await shellResult(ctx, spec)
      const out = String(res.stdout?.text ?? '').trim()
      const err = String(res.stderr?.text ?? '').trim()
      if (res.exitCode !== 0 && !out) throw new Error(`语法核对脚本退出码 ${res.exitCode}\n${err || '(无输出)'}`)
      return { ok: true, text: `比较指令语法核对（${basename(abs)}）：\n${out}` }
    },
  })

let EDITOR_AUTO_CACHE = null

/** 从注册表找 LeadSys Studio 的安装位置：卸载登记项 InstallLocation、App Paths、.project 文件关联；读不到返回空。 */
function registryEditorCandidates() {
  if (process.platform !== 'win32') return { uninstall: [], appPaths: [], assoc: [] }
  const script = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$u = @(Get-ItemProperty 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*','Registry::HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*','Registry::HKEY_CURRENT_USER\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { $_.DisplayName -match 'LeadSys' } | ForEach-Object { @{ name = $_.DisplayName; location = $_.InstallLocation; icon = $_.DisplayIcon } })
$ap = @()
foreach ($k in 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\LeadSys Studio.exe','Registry::HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\LeadSys Studio.exe','Registry::HKEY_CURRENT_USER\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\LeadSys Studio.exe') { $v = (Get-ItemProperty -Path $k).'(default)'; if ($v) { $ap += $v } }
$assoc = @()
foreach ($k in 'Registry::HKEY_CLASSES_ROOT\.project','Registry::HKEY_CURRENT_USER\SOFTWARE\Classes\.project','Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Classes\.project') { $ext = (Get-ItemProperty -Path $k).'(default)'; if ($ext) { foreach ($c in "Registry::HKEY_CLASSES_ROOT\$ext\shell\open\command", "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Classes\$ext\shell\open\command", "Registry::HKEY_CURRENT_USER\SOFTWARE\Classes\$ext\shell\open\command") { $v = (Get-ItemProperty -Path $c).'(default)'; if ($v) { $assoc += $v } } } }
@{ uninstall = $u; appPaths = $ap; assoc = $assoc } | ConvertTo-Json -Depth 4 -Compress
`
  try {
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    const data = JSON.parse(String(raw).trim() || '{}')
    const arr = (v) => (Array.isArray(v) ? v : (v ? [v] : []))
    return { uninstall: arr(data.uninstall), appPaths: arr(data.appPaths), assoc: arr(data.assoc) }
  } catch {
    return { uninstall: [], appPaths: [], assoc: [] }
  }
}

/** 从命令行（App Paths 或文件关联 command）里取 exe 路径。 */
function exeFromCommand(cmd) {
  const s = String(cmd ?? '').trim()
  const m = s.match(/^"([^"]+\.exe)"/i) || s.match(/^([^\s"]+\.exe)/i) || s.match(/([A-Za-z]:\\[^"]*?\.exe)/i)
  return m ? m[1] : ''
}

/** 编辑器可执行文件：参数 → 插件配置 → 环境变量 → 注册表（InstallLocation／App Paths／文件关联）→ Program Files 默认。返回 {exe, checked}。 */
function findEditorChecked(explicit) {
  const direct = []
  if (explicit) direct.push({ path: String(explicit), source: '参数 exe' })
  if (CONFIG_LEADSYS_EXE) direct.push({ path: CONFIG_LEADSYS_EXE, source: '插件配置 leadsysExe' })
  if (process.env.LEADSYS_STUDIO_EXE) direct.push({ path: process.env.LEADSYS_STUDIO_EXE, source: '环境变量 LEADSYS_STUDIO_EXE' })
  const checked = []
  const push = (p, source) => {
    if (!p) return
    const key = p.toLowerCase()
    if (checked.some(c => c.path.toLowerCase() === key)) return
    checked.push({ path: p, source })
  }
  for (const c of direct) push(c.path, c.source)
  for (const c of direct) {
    if (c.path && existsSync(c.path)) return { exe: c.path, checked }
  }
  // 慢查找（注册表 + 默认目录）只做一次并缓存；显式参数/配置/环境变量仍每次先试。
  if (!EDITOR_AUTO_CACHE) {
    const auto = []
    const add = (p, source) => { if (p && !auto.some(a => a.path.toLowerCase() === p.toLowerCase())) auto.push({ path: p, source }) }
    const reg = registryEditorCandidates()
    for (const u of reg.uninstall) {
      const loc = String(u.location || '').trim()
      if (loc) {
        add(join(loc, 'CODESYS', 'Common', 'LeadSys Studio.exe'), `注册表 InstallLocation ${loc}`)
        add(join(loc, 'Common', 'LeadSys Studio.exe'), `注册表 InstallLocation ${loc}`)
        add(join(loc, 'LeadSys Studio.exe'), `注册表 InstallLocation ${loc}`)
      }
      const icon = String(u.icon || '').split(',')[0].replace(/^"|"$/g, '').trim()
      if (/\.exe$/i.test(icon) && basename(icon).toLowerCase() === 'leadsys studio.exe') add(icon, `注册表卸载项 ${u.name || 'LeadSys Studio'}`)
    }
    for (const v of reg.appPaths) {
      const p = exeFromCommand(v) || String(v || '').trim()
      add(p, '注册表 App Paths')
    }
    for (const v of reg.assoc) {
      const p = exeFromCommand(v)
      if (p && /LeadSys Studio/i.test(p)) add(p, '注册表 .project 文件关联')
    }
    for (const root of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']]) {
      if (root) add(join(root, 'Leadshine', 'CODESYS', 'Common', 'LeadSys Studio.exe'), 'Program Files 默认位置')
    }
    EDITOR_AUTO_CACHE = auto
  }
  for (const c of EDITOR_AUTO_CACHE) push(c.path, c.source)
  for (const c of EDITOR_AUTO_CACHE) {
    if (existsSync(c.path)) return { exe: c.path, checked }
  }
  return { exe: null, checked }
}

/** 编辑器可执行文件的候选位置：参数 → 插件配置 → 环境变量 → 注册表 → 本机安装目录。 */
function findEditor(explicit) {
  return findEditorChecked(explicit).exe
}

/** 没找到编辑器时的说明：附已检查路径与设置方法。 */
function describeEditorMissing(checked) {
  const list = checked.map(c => `- ${c.path}（${c.source}）`).join('\n')
  return '没找到 LeadSys Studio：给它传 exe 参数，或设环境变量 LEADSYS_STUDIO_EXE／插件配置 leadsysExe。'
    + (list ? `\n已检查：\n${list}` : '')
}

/** 编辑器 profile 名：参数 → 插件配置 → 环境变量 → 安装目录 Profiles 里第一份 .profile。 */
function findProfile(exe, explicit) {
  if (explicit) return explicit
  if (CONFIG_LEADSYS_PROFILE) return CONFIG_LEADSYS_PROFILE
  if (process.env.LEADSYS_PROFILE) return process.env.LEADSYS_PROFILE
  const base = join(dirname(exe), '..', 'Profiles')
  try {
    const f = readdirSync(base).find(n => n.toLowerCase().endsWith('.profile'))
    if (f) return f.replace(/\.profile$/i, '')
  } catch {
    /* 没有 Profiles 目录就交给调用方传 profile */
  }
  return null
}


/** 实开探测脚本的阶段标记（按写入顺序）：没有 OPENED 也没有 FAILED = 脚本没走完。 */
const PROBE_STAGES = ['START', 'BEFORE_OPEN', 'OPENED', 'AFTER_OPEN', 'DONE']

/**
 * 无头打开探测脚本：结果文件按 UTF-8 字节写，异常转成可读文本再写，失败原因不会因为编码写丢。
 * 只做 projects.open / close；原工程不交给无头进程，调用方传的是临时副本。
 */
const OPEN_SCRIPT = (probe, resFile) => `# -*- coding: utf-8 -*-
RES = r'''${resFile}'''
PROBE = r'''${probe}'''


def text(x):
    try:
        if isinstance(x, unicode):
            return x
        if isinstance(x, str):
            try:
                return x.decode('utf-8')
            except BaseException:
                return x.decode('gb18030', 'replace')
        return unicode(x)
    except BaseException:
        return repr(x)


def w(msg):
    try:
        u = msg if isinstance(msg, unicode) else text(msg)
        f = open(RES, 'ab')
        f.write(u.encode('utf-8', 'replace') + '\\n')
        f.close()
    except BaseException:
        try:
            f = open(RES, 'ab')
            f.write(repr(msg).encode('utf-8', 'replace') + '\\n')
            f.close()
        except BaseException:
            pass


w('START')
w('BEFORE_OPEN')
try:
    pr = projects.open(PROBE)
    w('OPENED')
    try:
        pr.close()
    except BaseException, ce:
        w('CLOSE_FAILED :: ' + text(ce))
    w('AFTER_OPEN')
except BaseException, e:
    w('FAILED :: ' + text(e))
    w('FAILED_REPR :: ' + repr(e))
w('DONE')
system.exit(0)
`

/** 读探测结果文件：阶段标记、失败原文与是否拿到独立打开结果。 */
function readOpenProbe(resFile) {
  const raw = existsSync(resFile) ? readFileSync(resFile, 'utf8').trim() : ''
  const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const pick = (tag) => {
    const line = lines.find(l => l === tag || l.startsWith(tag + ' '))
    return line ? line.slice(tag.length).replace(/^\s*::\s*/, '').trim() : ''
  }
  const stages = lines.filter(l => PROBE_STAGES.includes(l))
  const failed = pick('FAILED')
  return {
    raw,
    lines,
    opened: lines.includes('OPENED') && !failed,
    failed,
    failedRepr: pick('FAILED_REPR'),
    closeFailed: pick('CLOSE_FAILED'),
    lastStage: stages.length ? stages[stages.length - 1] : '无',
  }
}

/** 把打开失败的文本归类：库缺失 / profile 不对 / 文件损坏或不可读 / 文件被占用 / 超时 / 未归类。 */
function classifyOpenFailure(text, res) {
  if (/不能打开库|还没有被安装到系统中|占位符库[^\n]*不能被解析|加载一个或多个库失败|库[^\n]*(未安装|没有安装|缺失)|library[^\n]*(not found|not installed)/i.test(text)) return '库缺失'
  if (/profile/i.test(text)) return 'profile 不对'
  if (/占用|正在使用|in use|being used|locked|被锁/i.test(text)) return '文件被占用'
  if (/损坏|corrupt|invalid|无法打开|读取失败|cannot open/i.test(text)) return '文件损坏或不可读'
  if (res && res.timedOut) return '超时'
  return '未归类'
}

const OPEN_CLASS_SLUG = {
  '库缺失': 'library-missing',
  'profile 不对': 'profile',
  '文件被占用': 'file-locked',
  '文件损坏或不可读': 'corrupt',
  '超时': 'timeout',
  '未归类': 'unclassified',
}

/** 探测失败时的文字：失败原文 + 原因分类 + 编辑器输出末尾 20 行；脚本没走完时再给最后阶段与退出码。 */
function describeOpenProbe(probe, res) {
  const log = [String(res?.stdout?.text ?? ''), String(res?.stderr?.text ?? '')].filter(Boolean).join('\n')
  const head = probe.failed
    ? probe.failed
    : `脚本未完成（没有 OPENED 也没有 FAILED）：最后阶段 ${probe.lastStage}，退出码 ${res?.exitCode ?? '未知'}${res?.timedOut ? '，超时' : ''}`
  const parts = [head, `分类：${classifyOpenFailure(head + '\n' + probe.failedRepr + '\n' + log, res)}`]
  const tail = log.trim().split(/\r?\n/).filter(Boolean).slice(-20).join('\n')
  if (tail) parts.push(`编辑器输出（末尾）：\n${tail}`)
  return parts.join('\n')
}

/** 复制临时副本、跑无头打开脚本、读结果；临时目录用完即删。 */
async function runOpenProbe(ctx, exec, { abs, exe, profile, timeoutMs, tmpPrefix, scriptName }) {
  const tmp = midTempDir(exec, tmpPrefix)
  try {
    const copy = join(tmp, 'probe.project')
    cpSync(abs, copy)
    const resFile = join(tmp, 'result.txt')
    const outFile = join(tmp, 'editor-stdout.txt')
    const errFile = join(tmp, 'editor-stderr.txt')
    const scriptFile = join(tmp, scriptName)
    writeFileSync(scriptFile, OPEN_SCRIPT(copy, resFile), 'utf8')
    // --noUI 下编辑器要求 profile 与脚本路径带着引号传进去；PowerShell 直接 & 调用会把内层引号吃掉，
    // 用 Start-Process -ArgumentList 才留得住。
    // 不重定向就看不到编辑器 stderr（缺库等真因都在那里）：写到临时文件，读入返回日志。
    const cmd = `$p = Start-Process -FilePath ${psq(exe)} -ArgumentList ${psq('--profile="' + profile + '"')},'--noUI',${psq('--runscript="' + scriptFile + '"')} -Wait -PassThru -WorkingDirectory ${psq(dirname(exe))} -RedirectStandardOutput ${psq(outFile)} -RedirectStandardError ${psq(errFile)}; exit $p.ExitCode`
    const policy = ctx.sandboxPolicy && exec && exec.agent ? ctx.sandboxPolicy.resolve({ session: exec.agent.session }) : undefined
    const spec = ctx.shell.resolve({
      command: cmd,
      workdir: dirname(exe),
      timeoutMs,
      ...(policy ? { sandboxPolicy: policy } : {}),
      ...(exec && exec.signal ? { signal: exec.signal } : {}),
    })
    const res = await shellResult(ctx, spec)
    const readText = (f) => { try { return existsSync(f) ? readFileSync(f, 'utf8') : '' } catch { return '' } }
    const fileOut = readText(outFile)
    const fileErr = readText(errFile)
    const out = fileOut || String(res.stdout?.text ?? '')
    const err = fileErr || String(res.stderr?.text ?? '')
    const log = [out, err].filter(Boolean).join('\n')
    const result = readOpenProbe(resFile)
    return { ...result, res: { ...res, stdout: { text: out }, stderr: { text: err } }, log }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响结论 */
    }
  }
}

/** 统一实开流程（codesys-open-check 与 plc-hidden-open 共用）：探测 + 失败归因。
 *  给了 orig（原件/基线）且当前打不开时，用同一方式复跑原件：
 *  原件能打开 → 改动导致；原件同样因缺库打不开 → 环境阻断。openable 判定始终按当前文件真实结果。 */
async function openProjectCheck(ctx, exec, { abs, exe, profile, timeoutMs, tmpPrefix, scriptName, orig }) {
  const probe = await runOpenProbe(ctx, exec, { abs, exe, profile, timeoutMs, tmpPrefix, scriptName })
  const probeHead = probe.failed
    || `脚本未完成（没有 OPENED 也没有 FAILED）：最后阶段 ${probe.lastStage}，退出码 ${probe.res?.exitCode ?? '未知'}`
  const classificationZh = probe.opened
    ? '打开通过'
    : classifyOpenFailure(probeHead + '\n' + probe.failedRepr + '\n' + probe.log, probe.res)
  const classification = probe.opened ? 'opened' : (OPEN_CLASS_SLUG[classificationZh] || 'unclassified')
  let blockedReason = ''
  let baseline = null
  if (!probe.opened && orig) {
    const origAbs = resolve(orig)
    if (existsSync(origAbs)) {
      baseline = await runOpenProbe(ctx, exec, { abs: origAbs, exe, profile, timeoutMs, tmpPrefix: tmpPrefix + 'orig-', scriptName })
      if (baseline.opened) {
        blockedReason = '改动导致（原件能打开，改后打不开）'
      } else {
        const bHead = baseline.failed
          || `脚本未完成（没有 OPENED 也没有 FAILED）：最后阶段 ${baseline.lastStage}，退出码 ${baseline.res?.exitCode ?? '未知'}`
        const bZh = classifyOpenFailure(bHead + '\n' + baseline.failedRepr + '\n' + baseline.log, baseline.res)
        if (bZh === classificationZh) {
          blockedReason = bZh === '库缺失'
            ? '环境阻断（原件同样因缺库打不开，不是本次改动造成）'
            : `环境阻断（原件同样打不开：${bZh}）`
        } else {
          blockedReason = `原件同样打不开（${bZh}），与当前分类不同，不能归为改动导致`
        }
      }
    } else {
      blockedReason = `原件不存在，未做归因复跑：${orig}`
    }
  }
  return { opened: probe.opened, probe, baseline, log: probe.log, classification, classificationZh, blockedReason }
}


  // ── 工具：台达 DIAScreen .dpa 控件变量地址直改（纯二进制，不启动任何软件）──
  ctx.tools.register({
    name: 'dpa-edit',
    description: '直接改台达 DIAScreen .dpa 的控件变量地址字段（ReadVar／WriteVar 及带数字后缀的同族字段），不启动 DIAScreen 或任何无头进程。action=list 只读列画面、元件与现有地址字段；action=set 按 changes 定位画面序号或画面名加元件序号（从1起），只改元件已有的地址字段为指定地址或清空为 None，保留原连接前缀与其它字节，写出新文件且输出不能等于原件，自动校验容器、长度、gzip 与改动范围；action=check 对照原件复核结构及变动字段。只改地址，不改宏、增删控件或改内嵌块。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set', 'check'], description: 'list 只读列表；set 写新文件；check 只读校验' },
        file: { type: 'string', description: '工程 .dpa 路径（set 时是原件，check 时是改后文件）' },
        output: { type: 'string', description: 'set 必填：写出路径，必须不等于原件（含别名联接）；默认不覆盖已存在文件，原始工程保留不动' },
        overwrite: { type: 'boolean', description: '可选：输出路径已有文件时是否允许覆盖，默认 false（已存在则拒写并提示）；首次写新文件无需设置。设 true 也只覆盖非原件的同名输出。' },
        changes: {
          type: 'array',
          description: 'set 必填：修改计划；每项 {screen:画面序号或画面名, element:元件序号从1起, fields:{WriteVar:"%<地址>"}}；值可写短地址保留原前缀，或完整连接地址；null 或空串表示清空为 None',
          items: {
            type: 'object',
            properties: {
              screen: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
              element: { type: 'integer' },
              fields: { type: 'object', additionalProperties: true },
            },
            required: ['screen', 'element', 'fields'],
            additionalProperties: false,
          },
        },
        orig: { type: 'string', description: 'check 必填：改前原件路径' },
      },
      required: ['action', 'file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const sig = exec && exec.signal ? exec.signal : undefined
      try {
        const abs = resolve(args.file)
        if (!existsSync(abs) || !/\.dpa$/i.test(abs)) throw new Error(`不是可读的 .dpa 文件: ${args.file}`)
        if (args.action === 'list') {
      const r = await runPy(ctx, 'dpa_tools.py', ['list', abs], dirname(abs), sig, exec, HMI_TOOLS_DIR)
          return { ok: r.ok, text: r.text }
        }
        if (args.action === 'check') {
          if (!args.orig) throw new Error('check 需要 orig：改前原件路径')
          const orig = resolve(args.orig)
          if (!existsSync(orig)) throw new Error(`原件不存在: ${args.orig}`)
      const r = await runPy(ctx, 'dpa_tools.py', ['check', abs, '--orig', orig], dirname(abs), sig, exec, HMI_TOOLS_DIR)
          return { ok: r.ok, text: r.text }
        }
        if (args.action !== 'set') throw new Error('action 只能是 list／set／check')
        if (!args.output) throw new Error('set 需要 output：新文件路径，原件保留不动')
        const out = checkEditOutput(abs, args.output, args.overwrite === true, '原件')
        if (!Array.isArray(args.changes) || args.changes.length === 0) throw new Error('set 需要非空 changes 数组')
        const tmp = midTempDir(exec, 'dsh-dpa-edit-')
        try {
          const plan = join(tmp, 'plan.json')
          writeFileSync(plan, JSON.stringify(args.changes), 'utf8')
          const r = await runPy(ctx, 'dpa_tools.py', ['set', abs, out, '--plan', plan], dirname(abs), sig, exec, HMI_TOOLS_DIR)
          return { ok: r.ok, text: r.text + (r.ok ? '\n只改控件地址字段；未改宏、未增删控件。' : '') }
        } finally {
          try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录不影响结果 */ }
        }
      } catch (error) {
        return { ok: false, text: (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  // ── 工具：改后体检与等价编译静态校验（mode 选择范围，默认容器体检保持原行为）──
  ctx.tools.register({
    name: 'codesys-edit-check',
    description: '改后体检与静态校验：mode=container（默认）核 zip 条目序列/压缩方式/条目属性与 openable 实开标记；mode=full 跑全部静态改后检查项（结构、对象成对、任务调用、持久变量、地址交叉、标识符、变量集合等）；mode=static 对 .project 或已解码目录做等价编译静态校验（结构体成员、调用存在性、地址唯一、数组越界、未声明符号）。openable 项须先由 codesys-open-check 对当前文件实开通过。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '改后的 .project 路径（mode=static 时也接受含 pous 的已解码目录）。' },
        baseline: { type: 'string', description: '改前副本（基线）路径。mode=container 必填；mode=full 可选，给了自动做本次新增/基线已有差集。' },
        mode: { type: 'string', enum: ['container', 'full', 'static'], description: '可选：检查范围，默认 container。' },
        orig: { type: 'string', description: '可选：仅 mode=full 用，原件 .project 路径；给了才比对原件指纹、变量集合与新增对象写法。' },
        only: { type: 'string', description: '可选：逗号分隔的检查项名（如 persistent,addrspan 或 semantic），覆盖当前 mode 的检查范围。' },
        decoded: { type: 'string', description: '可选：已解码产物目录路径；传给脚本 --decoded 供 semantic 检查项核对索引（常配 only=semantic 使用）。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const sig = exec && exec.signal ? exec.signal : undefined
      const mode = args.mode ? String(args.mode) : 'container'
      try {
        if (mode === 'static') {
          const raw = String(args.file ?? '').trim()
          const abs = resolve(raw)
          if (!existsSync(abs)) throw new Error(`路径不存在: ${raw}`)
          let pousDir = ''
          let tmp = ''
          try {
            if (statSync(abs).isDirectory()) {
              pousDir = existsSync(join(abs, 'pous')) ? join(abs, 'pous') : abs
            } else {
              if (!/\.project$/i.test(abs)) throw new Error('mode=static 只支持 .project 文件或已解码目录')
              const ws = exec?.agent?.session?.header?.cwd
              const baseDir = ws ? join(ws, '_中间文件') : tmpdir()
              mkdirSync(baseDir, { recursive: true })
              tmp = mkdtempSync(join(baseDir, 'plc-st-check-'))
              const dec = await runPy(ctx, 'read_project.py', [abs, tmp], dirname(abs), sig, exec)
              if (!dec.ok) return { ok: false, text: '静态校验前的解码失败：\n' + dec.text }
              pousDir = join(tmp, 'pous')
              if (!existsSync(pousDir)) return { ok: false, text: '静态校验前的解码未产出 pous 目录：\n' + dec.text }
            }
            const r = await runPy(ctx, 'check_project.py', [pousDir], dirname(abs), sig, exec)
            return { ok: r.ok, text: r.text }
          } finally {
            if (tmp) { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结论 */ } }
          }
        }
        if (mode !== 'container' && mode !== 'full') throw new Error(`不支持的 mode: ${mode}（可选 container / full / static）`)
        const { abs, dir, kind } = requireProject(args.file, '用法: codesys-edit-check{file=<改后工程>, baseline=<改前副本>, mode?}')
        if (kind === 'dvp') throw new Error('仅支持 .project（CoDeSys V3.5）工程')
        const base = typeof args.baseline === 'string' && args.baseline.trim() ? resolve(args.baseline.trim()) : ''
        if (mode === 'container' && !base) throw new Error('mode=container 需要 baseline（改前副本路径）')
        if (base && !existsSync(base)) throw new Error(`基线不存在: ${args.baseline}`)
        const orig = typeof args.orig === 'string' && args.orig.trim() ? resolve(args.orig.trim()) : ''
        if (orig && !existsSync(orig)) throw new Error(`原件不存在: ${args.orig}`)
        const only = typeof args.only === 'string' ? args.only.trim() : ''
        if (only && !/^[A-Za-z0-9_,\-\s]+$/.test(only)) throw new Error('only 只接受检查项名（字母、数字、连字符与逗号）')
        const argv = [abs]
        if (base) argv.push('--baseline', base)
        if (orig) argv.push('--orig', orig)
        const onlyList = only || (mode === 'container' ? 'zip-format,openable' : '')
        if (onlyList) argv.push('--only', onlyList)
        const decodedDir = typeof args.decoded === 'string' && args.decoded.trim() ? resolve(args.decoded.trim()) : ''
        if (decodedDir && !existsSync(decodedDir)) throw new Error(`已解码目录不存在: ${args.decoded}`)
        if (decodedDir) argv.push('--decoded', decodedDir)
        const r = await runPy(ctx, 'check_edit.py', argv, dir, sig, exec)
        return { ok: r.ok, text: r.text }
      } catch (error) {
        return { ok: false, text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  // ── 工具：库管理器缺库检查（跑 IDE，解析「不能打开库」）──
  ctx.tools.register({
    name: 'codesys-libs',
    description: '只读检查工程引用的库能否加载：把工程复制到临时目录，用 LeadSys 无界面只打开／关闭临时副本。先看独立打开结果，再看「不能打开库 #名称（原因）」列表；打不开、超时或脚本没走完都报「库检查未完成」，不判通过。原工程不交给无头进程，脚本不含保存或写入；此工具只用于读取诊断。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '工程 .project 路径' },
        exe: { type: 'string', description: '可选：LeadSys Studio 可执行文件路径' },
        profile: { type: 'string', description: '可选：编辑器 profile 名' },
        timeoutSeconds: { type: 'number', description: '可选：超时秒数，默认 180' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const { abs, kind } = requireProject(args.file, '用法: codesys-libs{file=<工程.project>}')
      if (kind === 'dvp') throw new Error('仅支持 .project（CoDeSys V3.5）工程')
      const { exe, checked } = findEditorChecked(args.exe)
      if (!exe) return { ok: false, text: describeEditorMissing(checked) }
      const profile = findProfile(exe, args.profile)
      if (!profile) return { ok: false, text: '没认出编辑器 profile：传 profile 参数或设 LEADSYS_PROFILE。' }
      const timeout = Math.max(30, Math.min(600, Number(args.timeoutSeconds) || 180)) * 1000
      try {
        const probe = await runOpenProbe(ctx, exec, { abs, exe, profile, timeoutMs: timeout, tmpPrefix: 'dsh-libs-', scriptName: 'libs.py' })
        const hay = [probe.failed, probe.failedRepr, probe.log].filter(Boolean).join('\n')
        const missMap = new Map()
        const re = /不能打开库'#([^']+)'\.?\(原因[:：]\s*([^)）]+)[)）]/g
        let m
        while ((m = re.exec(hay)) !== null) {
          if (!missMap.has(m[1])) missMap.set(m[1], m[2].trim())
        }
        const rows = [...missMap.entries()].map(([lib, why]) => `- ${lib}：${why}`)
        if (!probe.opened) {
          return {
            ok: false,
            text: `❌ 库检查未完成：打不开工程（${basename(abs)}）\n${describeOpenProbe(probe, probe.res)}`
              + (rows.length ? `\n缺失库：\n${rows.join('\n')}` : '')
              + '\n处理：打开失败就不判定库是否齐全；先按原因修好打开，再重查。',
          }
        }
        if (missMap.size > 0) {
          return {
            ok: false,
            text: `❌ ${missMap.size} 个库加载失败（${basename(abs)}）：\n${rows.join('\n')}\n\n处理：缺库就装对应版本的库；不再用的库在库管理器里删掉引用，别留着它让编译一直红。`,
          }
        }
        return { ok: true, text: `✅ 库全部能加载（打开通过）：${basename(abs)}` }
      } catch (error) {
        return { ok: false, text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  // ── 工具：用软件自己验证能不能打开 ──
  ctx.tools.register({
    name: 'codesys-open-check',
    description: '软件实开检查（可打开标记）：复制到临时目录，用 LeadSys 无界面只打开／关闭临时副本。真实打开成功时返回 openable=true 并按文件内容哈希写通过标记，check_edit.py 的 openable 项才判过；打不开返回 openable=false、失败原文、原因分类与编辑器输出末尾（含缺库等真因），并撤掉同内容标记，须先查因修复再重检。给 orig（原件／基线）时复跑原件：原件能打开标「改动导致」，原件同样缺库打不开标「环境阻断」。脚本不含保存，原路径工程不交给无头进程。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '要验证的 .project 路径' },
        exe: { type: 'string', description: '可选：LeadSys Studio 可执行文件路径' },
        profile: { type: 'string', description: '可选：编辑器 profile 名（如安装目录 Profiles 下 .profile 文件的文件名）' },
        timeoutSeconds: { type: 'number', description: '可选：等待打开的超时秒数，默认 240' },
        orig: { type: 'string', description: '可选：原件／基线 .project 路径；失败时复跑它区分「环境阻断」与「改动导致」' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          openable: { type: 'boolean' },
          classification: { type: 'string' },
          blockedReason: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['ok', 'openable', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const { abs } = requireProject(args.file, '用法: codesys-open-check{file=<工程.project>}')
      const { exe, checked } = findEditorChecked(args.exe)
      if (!exe) {
        return {
          ok: false,
          openable: false,
          text: describeEditorMissing(checked),
        }
      }
      const profile = findProfile(exe, args.profile)
      if (!profile) {
        return {
          ok: false,
          openable: false,
          text: `没认出编辑器 profile：传 profile 参数，或设环境变量 LEADSYS_PROFILE（在 ${join(dirname(exe), '..', 'Profiles')} 里找 .profile 文件的文件名）。`,
        }
      }
      const timeout = Math.max(30, Math.min(900, Number(args.timeoutSeconds) || 240)) * 1000
      try {
        const r = await openProjectCheck(ctx, exec, { abs, exe, profile, timeoutMs: timeout, tmpPrefix: 'dsh-open-check-', scriptName: 'open_check.py', orig: args.orig })
        if (r.opened) {
          const mk = writeOpenMarker(abs, true)
          const markLine = mk.ok
            ? '标记：openable=true（已按当前文件内容登记，check_edit.py 的 openable 项可判过）'
            : `标记写入失败：${mk.error}（实开本身通过，但未登记标记；体检的 openable 项仍不过，请检查标记目录写权限）`
          return { ok: mk.ok, openable: true, classification: 'opened', text: `✅ 软件自己打开通过：${basename(abs)}\n编辑器：${exe}\nprofile：${profile}\n${markLine}` }
        }
        writeOpenMarker(abs, false)
        const reason = r.blockedReason ? `\n归因：${r.blockedReason}` : ''
        return {
          ok: false,
          openable: false,
          classification: r.classification,
          ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}),
          text: `❌ 软件打不开：${basename(abs)}\n编辑器：${exe}\nprofile：${profile}\n${describeOpenProbe(r.probe, r.probe.res)}\n分类代码：${r.classification}${reason}\n标记：openable=false（同内容旧标记已撤；先查因修复，再重新做本检查）`,
        }
      } catch (error) {
        try { writeOpenMarker(abs, false) } catch { /* 保留原始异常 */ }
        return { ok: false, openable: false, text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  // ── 工具：四款 PLC 软件实开检查（隐藏窗口：台达/西门子/欧姆龙；雷赛走无界面）──
  ctx.tools.register({
    name: 'plc-hidden-open',
    description: 'PLC 工程软件实开验证（隐藏窗口/无界面）：把工程复制到临时目录，在独立 Win32 隐藏桌面启动软件打开副本——台达 .dvp→WPLSoft、西门子 .smart→STEP 7-Micro/WIN SMART、欧姆龙 .cxp/.cxt→CX-Programmer，窗口不进入用户桌面、不抢焦点、不控制用户桌面（不切桌面、不模拟键鼠、不读写剪贴板），同软件已在运行时拒开；雷赛 .project→LeadSys Studio --noUI 无界面打开，打不开时返回失败原文、分类与编辑器输出末尾，给 orig 时复跑原件区分「环境阻断」与「改动导致」。返回是否打开通过、主窗口标题、错误弹窗与窗口截图路径（供 AI 核对界面/梯形图）；只读临时副本，不改原件。AI 做改后软件实开验证时用本工具，不要用可见窗口启动软件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '要验证的 PLC 工程：.dvp / .smart / .cxp / .cxt / .project。' },
        exe: { type: 'string', description: '可选：软件可执行文件路径；默认从环境变量、文件关联与本机常见安装位置查找。' },
        profile: { type: 'string', description: '可选：仅雷赛 .project 用，LeadSys 的 profile 名。' },
        timeoutSeconds: { type: 'number', description: '可选：等待打开的超时秒数；默认 45（.project 默认 240）。' },
        orig: { type: 'string', description: '可选：仅雷赛 .project 用，原件／基线路径；失败时复跑它区分「环境阻断」与「改动导致」' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, classification: { type: 'string' }, blockedReason: { type: 'string' }, text: { type: 'string' } },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const input = String(args.file ?? '').trim()
      if (!input) throw new Error('参数 file 不能为空')
      const abs = resolve(input)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${input}`)
      const lower = abs.toLowerCase()
      if (lower.endsWith('.project')) {
        const { exe, checked } = findEditorChecked(args.exe)
        if (!exe) return { ok: false, text: describeEditorMissing(checked) }
        const profile = findProfile(exe, args.profile)
        if (!profile) return { ok: false, text: `没认出编辑器 profile：传 profile 参数，或设环境变量 LEADSYS_PROFILE（在 ${join(dirname(exe), '..', 'Profiles')} 里找 .profile 文件的文件名）。` }
        const timeout = Math.max(30, Math.min(900, Number(args.timeoutSeconds) || 240)) * 1000
        try {
          const r = await openProjectCheck(ctx, exec, { abs, exe, profile, timeoutMs: timeout, tmpPrefix: 'dsh-plc-hidden-open-', scriptName: 'open_check.py', orig: args.orig })
          if (r.opened) {
            const mk = writeOpenMarker(abs, true)
            const markLine = mk.ok ? '标记：openable=true' : `标记写入失败：${mk.error}（实开本身通过，但未登记标记，后续体检 openable 项不过）`
            return { ok: mk.ok, classification: 'opened', text: `✅ 隐藏窗口实开通过：${basename(abs)}（LeadSys Studio）\n方式：LeadSys Studio --noUI 无界面打开临时副本，不创建可见窗口\n编辑器：${exe}\nprofile：${profile}\n${markLine}` }
          }
          writeOpenMarker(abs, false)
          const reason = r.blockedReason ? `\n归因：${r.blockedReason}` : ''
          return {
            ok: false,
            classification: r.classification,
            ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}),
            text: `❌ 隐藏窗口实开未通过：${basename(abs)}（LeadSys Studio）\n编辑器：${exe}\nprofile：${profile}\n${describeOpenProbe(r.probe, r.probe.res)}\n分类代码：${r.classification}${reason}\n标记：openable=false`,
          }
        } catch (error) {
          try { writeOpenMarker(abs, false) } catch { /* 保留原始异常 */ }
          return { ok: false, text: (error instanceof Error ? error.message : String(error)) }
        }
      }
      if (!/\.(dvp|smart|cxp|cxt)$/i.test(abs)) {
        throw new Error('只支持 .dvp / .smart / .cxp / .cxt / .project')
      }
      const kind = lower.endsWith('.dvp') ? 'dvp' : lower.endsWith('.smart') ? 'smart' : 'omron'
      const timeout = Math.max(10, Math.min(300, Number(args.timeoutSeconds) || 45))
      const argv = ['--kind', kind, '--file', abs]
      if (typeof args.exe === 'string' && args.exe.trim()) argv.push('--exe', args.exe.trim())
      argv.push('--timeout', String(timeout))
      let r
      try {
        r = await runPy(ctx, 'hidden_open.py', argv, dirname(abs), exec && exec.signal, exec, OPEN_CHECK_TOOLS_DIR)
      } catch (error) {
        return { ok: false, text: '隐藏实开脚本未运行：' + (error instanceof Error ? error.message : String(error)) }
      }
      if (!r.ok) return { ok: false, text: '❌ 隐藏窗口实开脚本失败：' + r.text }
      const raw = String(r.text || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
      let data
      try {
        data = JSON.parse(raw)
      } catch {
        return { ok: false, text: '隐藏实开结果不是可解析的 JSON：\n' + raw.slice(0, 2000) }
      }
      const lines = []
      if (data.ok) {
        lines.push(`✅ 隐藏窗口实开通过：${basename(abs)}（${data.software}）`)
        lines.push('方式：独立隐藏桌面，不抢焦点、不打断当前操作，软件窗口没有出现在用户桌面')
        if (data.mainWindow && data.mainWindow.title) lines.push(`主窗口：${data.mainWindow.title}`)
      } else {
        lines.push(`❌ 隐藏窗口实开未通过：${basename(abs)}（${data.software}）`)
        lines.push(`原因：${data.reason || '未知'}`)
      }
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        lines.push('错误窗口：')
        for (const e of data.errors) {
          lines.push(`- ${e.title}${e.text ? '：' + String(e.text).replace(/\s+/g, ' ').slice(0, 300) : ''}`)
        }
      }
      const shots = Array.isArray(data.screenshots) ? data.screenshots : []
      if (shots.length) {
        lines.push('窗口截图（临时目录，核对后删）：')
        for (const s of shots) lines.push(`- ${s.title}：${s.file}`)
      } else {
        lines.push('窗口截图：未生成')
      }
      if (data.elapsedSeconds !== undefined) lines.push(`耗时：${data.elapsedSeconds} 秒`)
      return { ok: Boolean(data.ok), text: lines.join('\n') }
    },
  })

  // ── 工具：触摸屏软件实开检查（隐藏窗口）──
  ctx.tools.register({
    name: 'hmi-hidden-open',
    description: '触摸屏工程软件实开验证（隐藏窗口）：把工程或工程目录复制到临时目录，在独立 Win32 隐藏桌面启动对应组态软件打开临时副本——WinCC flexible SMART(.hmismart)、FStudio(.fsprj)、EasyBuilder Pro(.emtp)、NB-Designer(.nbp)、McgsPro/LSTP(.mcp/.mcgs)、DIAScreen(.dpa)，窗口不进入用户桌面、不抢焦点、不控制用户桌面（不切桌面、不模拟键鼠、不读写剪贴板），同软件已在运行时拒开；返回是否打开通过、主窗口标题、错误窗口与截图路径。只读临时副本，不改原件；找不到软件或需要管理员权限（UAC）时如实报未通过，不冒充通过。AI 做改后触摸屏软件实开验证时用本工具，不要用可见窗口启动软件。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '要验证的触摸屏工程：.hmismart / .fsprj / .emtp / .nbp / .mcp / .mcgs / .dpa。' },
        exe: { type: 'string', description: '可选：组态软件可执行文件路径；默认从环境变量、文件关联与本机常见安装位置查找。' },
        timeoutSeconds: { type: 'number', description: '可选：等待打开的超时秒数，默认 60。' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const input = String(args.file ?? '').trim()
      if (!input) throw new Error('参数 file 不能为空')
      const abs = resolve(input)
      if (!existsSync(abs)) throw new Error(`文件不存在: ${input}`)
      const lower = abs.toLowerCase()
      const kind = lower.endsWith('.hmismart') ? 'hmismart'
        : lower.endsWith('.fsprj') ? 'fstudio'
          : lower.endsWith('.emtp') ? 'ebpro'
            : lower.endsWith('.nbp') ? 'nb'
              : (lower.endsWith('.mcp') || lower.endsWith('.mcgs')) ? 'mcgs'
                : lower.endsWith('.dpa') ? 'diascreen' : ''
      if (!kind) {
        throw new Error('只支持触摸屏工程 .hmismart / .fsprj / .emtp / .nbp / .mcp / .mcgs / .dpa；.exob 是编译产物，不能实开')
      }
      const timeout = Math.max(10, Math.min(300, Number(args.timeoutSeconds) || 60))
      const argv = ['--kind', kind, '--file', abs]
      if (typeof args.exe === 'string' && args.exe.trim()) argv.push('--exe', args.exe.trim())
      argv.push('--timeout', String(timeout))
      let r
      try {
        r = await runPy(ctx, 'hmi_hidden_open.py', argv, dirname(abs), exec && exec.signal, exec, OPEN_CHECK_TOOLS_DIR)
      } catch (error) {
        return { ok: false, text: '隐藏实开脚本未运行：' + (error instanceof Error ? error.message : String(error)) }
      }
      if (!r.ok) return { ok: false, text: '❌ 隐藏窗口实开脚本失败：' + r.text }
      const raw = String(r.text || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
      let data
      try {
        data = JSON.parse(raw)
      } catch {
        return { ok: false, text: '隐藏实开结果不是可解析的 JSON：\n' + raw.slice(0, 2000) }
      }
      const lines = []
      if (data.ok) {
        lines.push(`✅ 隐藏窗口实开通过：${basename(abs)}（${data.software}）`)
        lines.push('方式：独立隐藏桌面，不抢焦点、不打断当前操作，软件窗口没有出现在用户桌面')
        if (data.mainWindow && data.mainWindow.title) lines.push(`主窗口：${data.mainWindow.title}`)
      } else {
        lines.push(`❌ 隐藏窗口实开未通过：${basename(abs)}（${data.software}）`)
        lines.push(`原因：${data.reason || '未知'}`)
      }
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        lines.push('错误窗口：')
        for (const e of data.errors) {
          lines.push(`- ${e.title}${e.text ? '：' + String(e.text).replace(/\s+/g, ' ').slice(0, 300) : ''}`)
        }
      }
      const shots = Array.isArray(data.screenshots) ? data.screenshots : []
      if (shots.length) {
        lines.push('窗口截图（临时目录，核对后删）：')
        for (const s of shots) lines.push(`- ${s.title}：${s.file}`)
      } else {
        lines.push('窗口截图：未生成')
      }
      if (data.elapsedSeconds !== undefined) lines.push(`耗时：${data.elapsedSeconds} 秒`)
      return { ok: Boolean(data.ok), text: lines.join('\n') }
    },
  })

  // ── 台达 WPLSoft .dvp：受控直改（只写新文件；静态检查不代替软件实开编译）──
  const runDvpEdit = async (args, exec) => {
    const sig = exec && exec.signal ? exec.signal : undefined
    const action = args.action
    if (action === 'address') {
      if (!args.address || !String(args.address).trim()) throw new Error('address 需要 address 参数：显示地址，如 Y10、M0')
      const r = await runPy(ctx, 'dvp_edit.py', ['address', String(args.address).trim()], process.cwd(), sig, exec, DVP_TOOLS_DIR)
      return { ok: r.ok, text: r.text }
    }
    if (!args.file) throw new Error(`${action} 需要 file：目标 .dvp 路径`)
    const abs = resolve(args.file)
    if (!existsSync(abs) || !/\.dvp$/i.test(abs)) throw new Error(`不是可读的 .dvp 文件: ${args.file}`)
    if (action === 'list') {
      const r = await runPy(ctx, 'dvp_edit.py', ['info', abs], dirname(abs), sig, exec, DVP_TOOLS_DIR)
      return { ok: r.ok, text: r.text + (r.ok ? '\n只读结构信息；WPLSoft 能否打开/编译不由本工具判定。' : '') }
    }
    if (action === 'rows') {
      const r = await runPy(ctx, 'dvp_edit.py', ['rows', abs], dirname(abs), sig, exec, DVP_TOOLS_DIR)
      return { ok: r.ok, text: r.text }
    }
    if (action === 'check') {
      if (!args.baseline) throw new Error('check 需要 baseline：改动前的基线 .dvp 路径')
      const base = resolve(args.baseline)
      if (!existsSync(base) || !/\.dvp$/i.test(base)) throw new Error(`基线不存在或不是 .dvp: ${args.baseline}`)
      const r = await runPy(ctx, 'dvp_edit.py', ['check', abs, '--baseline', base], dirname(abs), sig, exec, DVP_TOOLS_DIR)
      return { ok: r.ok, text: r.text }
    }
    if (action === 'add-network') {
      if (!args.output) throw new Error('add-network 需要 output：新文件路径，原件保留不动')
      const out = checkEditOutput(abs, args.output, args.overwrite === true, '输入')
      if (!Number.isInteger(args.templateRow) || args.templateRow < 1) {
        throw new Error('add-network 需要 templateRow：模板行号（1 起，先用 action=rows 查看各行起始列/步号）')
      }
      if (args.insertAfterRow !== undefined && (!Number.isInteger(args.insertAfterRow) || args.insertAfterRow < 1)) {
        throw new Error('insertAfterRow 必须是 1 起行号（插在该行之后；默认插在 END 行之前）')
      }
      const tmp = midTempDir(exec, 'dsh-dvp-add-')
      try {
        const argv = ['add-network', abs, '--template-row', String(args.templateRow), '--output', out]
        if (args.insertAfterRow !== undefined) argv.push('--insert-after-row', String(args.insertAfterRow))
        if (args.replacements !== undefined) {
          if (!Array.isArray(args.replacements) || args.replacements.length === 0) throw new Error('replacements 必须是非空数组')
          const f = join(tmp, 'replacements.json')
          writeFileSync(f, JSON.stringify(args.replacements), 'utf8')
          argv.push('--replacements-json', f)
        }
        if (args.updates !== undefined) {
          if (!args.updates || typeof args.updates !== 'object' || Array.isArray(args.updates) || Object.keys(args.updates).length === 0) {
            throw new Error('updates 必须是非空对象 {地址: 批注}')
          }
          const f = join(tmp, 'comments.json')
          writeFileSync(f, JSON.stringify(args.updates), 'utf8')
          argv.push('--updates-json', f)
        }
        const r = await runPy(ctx, 'dvp_edit.py', argv, dirname(abs), sig, exec, DVP_TOOLS_DIR)
        return { ok: r.ok, text: r.text + (r.ok ? '\n改后请跑 action=check（baseline=原件）并用 plc-hidden-open 实开；编译/运行以 WPLSoft 为准。' : '') }
      } finally {
        try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
      }
    }
    if (action === 'add-rung') {
      if (args.rung === undefined || args.rung === null || String(args.rung).trim() === '') {
        throw new Error('add-rung 需要 rung：指令序列，如 "LD M1000; AND M0; AND M1; OUT Y0"（支持 M/X/Y/T 位触点 LD/LDI/AND/ANI/LDP/ANDP/LDF/ANDF 与 OUT/SET/RST 线圈 M/Y；并联/ORB、比较触点、定时器/指令盒请走 add-network 克隆同构行模板）')
      }
      if (typeof args.rung !== 'string') throw new Error('rung 必须是字符串，如 "LD M1000; AND M0; OUT Y0"')
      const dryRun = args.dryRun === true
      let out = ''
      if (!dryRun) {
        if (!args.output) throw new Error('add-rung 非 dry-run 需要 output：新文件路径，原件保留不动')
        out = checkEditOutput(abs, args.output, args.overwrite === true, '输入')
      }
      if (args.insertAfterRow !== undefined && (!Number.isInteger(args.insertAfterRow) || args.insertAfterRow < 1)) {
        throw new Error('insertAfterRow 必须是 1 起行号（插在该行之后；默认插在 END 行之前）')
      }
      const tmp = midTempDir(exec, 'dsh-dvp-rung-')
      try {
        const argv = ['add-rung', abs, '--rung', String(args.rung)]
        if (dryRun) argv.push('--dry-run')
        else argv.push('--output', out)
        if (args.insertAfterRow !== undefined) argv.push('--insert-after-row', String(args.insertAfterRow))
        if (args.updates !== undefined) {
          if (!args.updates || typeof args.updates !== 'object' || Array.isArray(args.updates) || Object.keys(args.updates).length === 0) {
            throw new Error('updates 必须是非空对象 {地址: 批注}')
          }
          const f = join(tmp, 'comments.json')
          writeFileSync(f, JSON.stringify(args.updates), 'utf8')
          argv.push('--updates-json', f)
        }
        const r = await runPy(ctx, 'dvp_edit.py', argv, dirname(abs), sig, exec, DVP_TOOLS_DIR)
        return { ok: r.ok, text: r.text + (r.ok && !dryRun ? '\n改后请跑 action=check（baseline=原件）并用 plc-hidden-open 实开；编译/运行以 WPLSoft 为准。' : '') }
      } finally {
        try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
      }
    }
    if (action !== 'set-comment' && action !== 'patch-records') throw new Error('action 只能是 list／rows／set-comment／patch-records／add-network／add-rung／address／check')
    if (!args.output) throw new Error(`${action} 需要 output：新文件路径，原件保留不动`)
    const out = checkEditOutput(abs, args.output, args.overwrite === true, '输入')
    const tmp = midTempDir(exec, 'dsh-dvp-edit-')
    try {
      if (action === 'set-comment') {
        if (!args.updates || typeof args.updates !== 'object' || Array.isArray(args.updates) || Object.keys(args.updates).length === 0) {
          throw new Error('set-comment 需要非空 updates：{地址: 批注}')
        }
        const f = join(tmp, 'updates.json')
        writeFileSync(f, JSON.stringify(args.updates), 'utf8')
        const r = await runPy(ctx, 'dvp_edit.py', ['comments', abs, '--updates-json', f, '--output', out], dirname(abs), sig, exec, DVP_TOOLS_DIR)
        return { ok: r.ok, text: r.text + (r.ok ? '\n只改 Device Comment 文本；程序区、头部、尾结构不改。软件实开前请保留无批注原件。' : '') }
      }
      if (!Array.isArray(args.changes) || args.changes.length === 0) throw new Error('patch-records 需要非空 changes 数组')
      const f = join(tmp, 'changes.json')
      writeFileSync(f, JSON.stringify(args.changes), 'utf8')
        const r = await runPy(ctx, 'dvp_edit.py', ['patch', abs, '--changes-json', f, '--output', out], dirname(abs), sig, exec, DVP_TOOLS_DIR)
      return { ok: r.ok, text: r.text + (r.ok ? '\n仅精确等长记录替换；改后软件实开验证用 plc-hidden-open（隐藏窗口），可编译性以软件为准。' : '') }
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
    }
  }

  ctx.tools.register({
    name: 'dvp-signal-map',
    description: '台达 DVP 只读信号地图（第一版）：从 .dvp 或已解码目录（语义索引）提取编码器比较窗口（C 计数器比较→M 位）、DBON 工位取位、公共条件位、HMI/设定候选、空闲 Y/M/D 样例与可选条件组合（如 自动＋编码器窗＋工位取位→空闲 Y）；支持 format=json。不读 HMI 工程，比较方向与工艺语义需人工确认。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '.dvp 工程文件或已解码目录（含 语义索引.json）' },
        format: { type: 'string', enum: ['text', 'json'], description: '可选：输出格式，默认 text' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      try {
        const raw = String(args.file ?? '').trim()
        if (!raw) throw new Error('file 不能为空：.dvp 或已解码目录')
        const abs = resolve(raw)
        if (!existsSync(abs)) throw new Error(`路径不存在: ${raw}`)
        const argv = [abs]
        if (args.format === 'json') argv.push('--format', 'json')
        const r = await runPy(ctx, 'dvp_signal_map.py', argv, existsSync(abs) && statSync(abs).isDirectory() ? abs : dirname(abs), exec && exec.signal, exec, DVP_TOOLS_DIR)
        return { ok: r.ok, text: r.text }
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  ctx.tools.register({
    name: 'dvp-edit',
    description: '台达 WPLSoft .dvp 受控直改（实验性，不启动软件）。action=list 只读定位头部已用格子字节数/列数/行表/Device Comment；rows 列出各行起始列、列数与起始步号（1 起）；address 校验显示地址并换算内部值（X/Y 八进制，拒收 8/9；Y10↔8）；set-comment 只改 GBK 明文设备批注 [地址$&批注] 并输出新文件；patch-records 只按精确 5 字节十六进制旧/新记录等长换格，命中数不符就拒写；add-network 按同构行模板新增一条网络：克隆 templateRow 行插到 insertAfterRow 之后（默认 END 前），同步更新行表步号与头部已用格子字节数，可只在新增行内换格、可同时写批注；add-rung 指令级新增一条网络：位触点（LD/LDI/AND/ANI，M/X/Y/T）或边沿触点（LDP/ANDP/LDF/ANDF）＋OUT/SET/RST 线圈（M/Y）直接给显示地址，自动生成 5 字节记录并按步数插入，支持 dryRun 与批注；check 对照基线做静态结构检查、逐行步数与变更范围核对。不支持在已有行内插列/删列、移动或删除行、改头部其它字段。永远 output≠file（含别名联接），原件保留；输出已有同名文件时须 overwrite=true 才覆盖（默认拒写）；不等同 WPLSoft 可打开/编译/运行；软件实开验证用 plc-hidden-open（隐藏窗口）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'rows', 'address', 'set-comment', 'patch-records', 'add-network', 'add-rung', 'check'], description: '操作类型' },
        file: { type: 'string', description: '目标 .dvp 路径（address 动作可不填；其余动作必填）' },
        address: { type: 'string', description: 'address：显示地址，如 Y10、M0、D100；X/Y 按八进制校验' },
        output: { type: 'string', description: 'set-comment／patch-records／add-network 必填；add-rung 非 dryRun 必填：输出的新 .dvp，必须不等于 file（含别名联接）；默认不覆盖已存在文件' },
        overwrite: { type: 'boolean', description: '可选：输出路径已有文件时是否允许覆盖，默认 false（已存在则拒写并提示）；首次写新文件无需设置。设 true 也只覆盖非原件的同名输出。' },
        updates: { type: 'object', additionalProperties: { type: 'string' }, description: 'set-comment／add-network／add-rung：{地址: 批注文本}，如 {"D100":"延时设定"}；文本单行且 GBK 可编码，空串删除已有地址批注' },
        changes: {
          type: 'array',
          description: 'patch-records：等长 5 字节记录替换列表；from/to 为10位hex，expect 为调用方核对后的精确命中数',
          items: {
            type: 'object',
            properties: { from: { type: 'string' }, to: { type: 'string' }, expect: { type: 'integer', minimum: 1 } },
            required: ['from', 'to', 'expect'],
            additionalProperties: false,
          },
        },
        baseline: { type: 'string', description: 'check 必填：改动前基线 .dvp 路径（只读）' },
        rung: { type: 'string', description: 'add-rung：指令序列，如 "LD M1000; AND M0; AND M1; OUT Y0"；支持 LD/LDI/AND/ANI 触点与 LDP/ANDP/LDF/ANDF 边沿触点（M/X/Y/T），以及 OUT/SET/RST 线圈（M/Y）；OR/ORB 并联、比较触点、定时器与指令盒不支持，请走 add-network 克隆同构行模板' },
        dryRun: { type: 'boolean', description: 'add-rung 可选：true 只打印将生成的记录/步数/回读，不写文件' },
        templateRow: { type: 'integer', minimum: 1, description: 'add-network 必填：模板行号（1 起，先用 action=rows 查看本工程各行）；该行必须是非 END 行，新增行逐字节复制它' },
        insertAfterRow: { type: 'integer', minimum: 1, description: 'add-network 可选：插在第几行之后（1 起）；缺省插在 END 行之前（即最后业务行之后）' },
        replacements: {
          type: 'array',
          description: 'add-network 可选：只在新增行内做的等长 5 字节换格（模板行原件不动）；from/to 10位hex，expect 为新增行内精确命中数',
          items: {
            type: 'object',
            properties: { from: { type: 'string' }, to: { type: 'string' }, expect: { type: 'integer', minimum: 1 } },
            required: ['from', 'to', 'expect'],
            additionalProperties: false,
          },
        },
      },
        required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      try {
        return await runDvpEdit(args, exec)
      } catch (error) {
        return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  })

  ctx.commands.register({
    name: 'dvp-edit-check',
    description: '台达 .dvp 改后静态复核：对照基线检查头部已用格子字节数、行表不变量、Device Comment文本并汇总差异。用法 /dvp-edit-check <改后.dvp> <基线.dvp>；不代替 WPLSoft 实开编译',
    input: { hint: '<改后.dvp> <基线.dvp>' },
    handler: async ({ rawInput, signal }) => {
      const parts = splitArgs(rawInput)
      try {
        if (parts.length < 2) throw new Error('用法: /dvp-edit-check <改后.dvp> <基线.dvp>')
        const r = await runDvpEdit({ action: 'check', file: parts[0], baseline: parts[1] }, { signal })
        return { kind: r.ok ? 'success' : 'error', text: r.text }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  ctx.commands.register({
    name: 'smart-lad',
    description: 'S7-200 SMART 连线还原：按原生 LAD 单元出文字梯形图（串/并联/多分支/边沿/比较/指令盒）',
    input: { hint: '<工程.smart> [块名] [原生网络号]' },
    handler: async ({ rawInput }) => {
      try {
        const [file, block, net] = splitArgs(rawInput)
        if (!file) throw new Error('用法: /smart-lad <工程.smart> [块名] [原生网络号]')
        const abs = resolve(file)
        if (!existsSync(abs)) throw new Error(`文件不存在: ${file}`)
        const script = join(ASSETS_DIR, 'smart-native-lad.mjs')
        if (!existsSync(script)) throw new Error(`插件资源缺失: ${script}`)
        const spec = ctx.shell.resolve({
          command: `& ${psq(process.execPath)} ${psq(script)} ${psq(abs)}${block ? ' ' + psq(block) : ''}${net ? ' --net=' + psq(net) : ''}`,
          workdir: dirname(abs),
          timeoutMs: TIMEOUT_MS,
        })
        const res = await shellResult(ctx, spec)
        const out = String(res.stdout?.text ?? '').trim()
        const err = String(res.stderr?.text ?? '').trim()
        if (res.exitCode !== 0) throw new Error(err || out || '脚本失败')
        return out
      } catch (e) {
        return `连线还原失败: ${e.message}`
      }
    },
  })

  ctx.commands.register({
    name: 'smart-opcal',
    description: 'S7-200 SMART 比较指令语法核对：拿导出的 STL 验证解码器的比较操作码语法（报对上几条、哪条不符）',
    input: { hint: '<工程.smart> <导出.awl>' },
    handler: async ({ rawInput }) => {
      try {
        const [file, awl] = splitArgs(rawInput)
        if (!file || !awl) throw new Error('用法: /smart-opcal <工程.smart> <导出.awl>')
        const abs = resolve(file)
        const absAwl = resolve(awl)
        if (!existsSync(abs)) throw new Error(`文件不存在: ${file}`)
        if (!existsSync(absAwl)) throw new Error(`文件不存在: ${awl}`)
        const script = join(ASSETS_DIR, 'smart-opcal.mjs')
        if (!existsSync(script)) throw new Error(`插件资源缺失: ${script}`)
        const spec = ctx.shell.resolve({
          command: `& ${psq(process.execPath)} ${psq(script)} ${psq(abs)} ${psq(absAwl)}`,
          workdir: dirname(abs),
          timeoutMs: TIMEOUT_MS,
        })
        const res = await shellResult(ctx, spec)
        const out = String(res.stdout?.text ?? '').trim()
        const err = String(res.stderr?.text ?? '').trim()
        return out || err || '语法核对脚本无输出'
      } catch (e) {
        return `语法核对失败: ${e.message}`
      }
    },
  })

  ctx.commands.register({
    name: 'smart-ladder',
    description: 'S7-200 SMART 原生 LAD 读/写判定（某地址的读写落点 + 未校验范围）',
    input: { hint: '<工程.smart> <地址，如 M28.2｜起hex 止hex>' },
    handler: async ({ rawInput }) => {
      try {
        const [file, a2, a3] = splitArgs(rawInput)
        if (!file) throw new Error('用法: /smart-ladder <工程.smart> <地址 | 起hex 止hex>')
        const abs = resolve(file)
        if (!existsSync(abs)) throw new Error(`文件不存在: ${file}`)
        const { data } = decodeContainer(readFileSync(abs))
        if (a2 && !/^[0-9a-fA-F]{3,8}$/.test(a2)) {
          return { kind: 'success', text: smartNativeRwReport(abs, a2.toUpperCase()) }
        }
        const from = parseInt(String(a2 || '').replace(/^0x/i, ''), 16)
        const to = parseInt(String(a3 || '').replace(/^0x/i, ''), 16)
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('第二个参数应是地址，或给出"起hex 止hex"')
        return { kind: 'success', text: `梯形图元素序列（${basename(abs)}）:\n${ladderElementsRange(data, from, to)}` }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  // ── 命令 ──
  ctx.commands.register({
    name: 'plc-archive',
    description: '查看解码归档地址：当前生效的根目录、默认落点、怎么改配置',
    input: { hint: '（无参数）' },
    handler: async () => ({
      kind: 'success',
      text: [
        `当前生效的归档根目录: ${ARCHIVE_ROOT}`,
        `解析方式: ${isAbsolute(ARCHIVE_ROOT) ? '绝对路径，原样使用' : `相对路径，按会话工作区解析（本进程 cwd = ${process.cwd()}）`}`,
        '默认落点: <归档根>\\<工程文件所在文件夹名>\\（同一文件夹里有多个工程文件时用 <文件夹名>_<文件名>）',
        '',
        '改配置（改完重启 dsh 生效）：在 DSH profile 的 cordis.patch.yml 里给本插件那行加 config，只写 archiveDir（归档根目录）。',
        '',
        '只改这一次、不写配置：解码时传 outDir 参数（工具参数或 /plc-decode 的第二个参数）。',
      ].join('\n'),
    }),
  })

  ctx.commands.register({
    name: 'plc-decode',
    description: 'PLC 工程统一解码入口（自动识别 .project/.dvp/.smart/.smartlib/.cxp/.cxt）',
    input: { hint: '<工程文件路径> [输出目录]' },
    handler: async ({ rawInput, signal, agent }) => {
      try {
        const parts = splitArgs(rawInput)
        const file = parts[0]
        const outDir = parts[1] ? resolve(parts[1]) : undefined
        if (!file) return ({ kind: 'error', text: '用法: /plc-decode <工程文件路径> [输出目录]' })
        const abs = resolve(file)
        if (!existsSync(abs)) return ({ kind: 'error', text: `文件不存在: ${file}` })
        const { kind } = identify(abs)
        if (kind === 'project' || kind === 'dvp') {
          // 注意：原来把 dirname(abs) 当 signal 传（实参错位），且返回值取的是 smart 专用的 proceed → 显示 undefined
        const r = await decodeCodesysProject(ctx, abs, signal, { agent, signal }, outDir, sessionBase(agent))
          return ({ kind: 'success', text: `已解码完成（类型: ${kind}）\n输出目录: ${r.outd}\n${r.text}` })
        }
        if (kind === 'omron-cxp' || kind === 'omron-cxt') {
          const outd = outDir || defaultArchiveDir(abs, sessionBase(agent))
          const r = decodeOmronProject(abs, outd)
          return ({
            kind: 'success',
            text: `已解码完成（类型: ${r.kind}）\n输出目录: ${r.outDir}\n${r.stats.programs} 个程序 / ${r.stats.sections} 个段 / ${r.stats.nonEmptyRungs} 个非空梯级 / ${r.stats.instructions} 条指令；全局变量 ${r.stats.globalVariables}、局部变量 ${r.stats.localVariables}\n参考核对: 现役助记符词表命中 ${r.reference.modernMatchedDistinct}/${r.reference.distinct} 种；旧 SYSWIN 表 ${r.reference.legacyMatchedDistinct}/${r.reference.distinct} 种（仅作旧表参考）\n下一步: 先读 ${join(r.outDir, '速读.md')}`,
          })
        }
        const result = kind === 'smart' ? decodeSmartFile(abs, outDir, sessionBase(agent)) : decodeSmartLib(abs, outDir, sessionBase(agent))
        return ({ kind: 'success', text: `已解码完成（类型: ${kind}）:\n${result.proceed}` })
      } catch (error) {
        return ({ kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT })
      }
    },
  })

  ctx.commands.register({
    name: 'codesys-read',
    description: '解码 .project / .dvp 工程（.project→ST 源码与报告；.dvp→解码报告）',
    input: { hint: '<工程.project/.dvp 路径>' },
    handler: async ({ rawInput, signal, agent }) => {
      const [proj] = splitArgs(rawInput)
      try {
        const { outd, kind, text } = await decodeCodesysProject(ctx, proj, signal, { agent, signal }, undefined, sessionBase(agent))
        const tail = kind === 'dvp'
          ? `解码报告在 ${outd}\\解码报告.md`
          : `源码在 ${outd}\\pous\\ 下（看程序读它），索引在 ${outd}\\00-索引.md`
        return { kind: 'success', text: `已解码完成，输出目录:\n${outd}\n\n${text}\n\n${tail}` }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  ctx.commands.register({
    name: 'dvp-read',
    description: '解码台达 DVP 工程为结构与指令表报告',
    input: { hint: '<工程.dvp 路径>' },
    handler: async ({ rawInput, signal, agent }) => {
      const [dvp] = splitArgs(rawInput)
      try {
        const { text } = await decodeDvpText(ctx, dvp, signal, { agent, signal })
        return { kind: 'success', text }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  ctx.commands.register({
    name: 'codesys-check',
    description: '解码 .project 工程后做等价编译静态校验（结构体/调用/地址唯一/未声明符号；.dvp 暂不支持校验）',
    input: { hint: '<工程.project 路径>' },
    handler: async ({ rawInput, signal, agent }) => {
      const [proj] = splitArgs(rawInput)
      try {
        const { abs, dir, kind } = requireProject(proj, '用法: /codesys-check <工程.project 路径>')
        if (kind === 'dvp') throw new Error('校验仅支持 .project（CoDeSys V3.5）工程；.dvp 请用 /codesys-read 解码。')
        const outd = join(defaultArchiveDir(abs, sessionBase(agent)), `导出_校验_${timestamp()}`)
        precreateOutDir(outd)
        const read = await runPy(ctx, 'read_project.py', [abs, outd], dir, signal, { agent, signal })
        if (!read.ok) throw new Error(read.text)
        const check = await runPy(ctx, 'check_project.py', [join(outd, 'pous')], dir, signal, { agent, signal })
        if (!check.ok) throw new Error(check.text)
        return { kind: 'success', text: `校验完成（源码目录 ${outd}）:\n\n${check.text}` }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  ctx.commands.register({
    name: 'codesys-verify',
    description: '改后记录与容器体检（17 项检查；结构体/调用的等价编译静态校验用 /codesys-check 或工具 codesys-edit-check 的 mode=static）：查记录容器结构、对象成对、任务调用项、持久变量三处一致、空 VAR 段、新增对象写法；给第二个参数（原件）时再比对变量集合与新增对象是否由软件自己写出（.dvp 暂不支持）',
    input: { hint: '<改后.project 路径> [原件.project 路径]' },
    handler: async ({ rawInput, signal, agent }) => {
      const parts = splitArgs(rawInput)
      try {
        const { abs, dir, kind } = requireProject(parts[0], '用法: /codesys-verify <改后.project 路径> [原件.project 路径]')
        if (kind === 'dvp') throw new Error('体检仅支持 .project（CoDeSys V3.5）工程；.dvp 请用 /dvp-read 解码。')
        const args = [abs]
        if (parts[1]) {
          const orig = resolve(parts[1])
          if (!existsSync(orig)) throw new Error(`原件不存在: ${parts[1]}`)
          args.push('--orig', orig)
        }
        const check = await runPy(ctx, 'check_edit.py', args, dir, signal, { agent, signal })
        if (!check.ok) throw new Error(check.text)
        return { kind: 'success', text: `改后体检（${basename(abs)}）：\n\n${check.text}` }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  ctx.commands.register({
    name: 'smart-conflict',
    description: '地址冲突体检：重叠冲突（A/B/C 级）+ 连续空间被切碎（P 级碎片），可给「要放几个双字」出候选地址',
    input: { hint: '<.smart 路径> [要放的双字个数]' },
    handler: async ({ rawInput, agent }) => {
      try {
        const parts = splitArgs(rawInput)
        const file = parts[0]
        if (!file) return ({ kind: 'error', text: '用法: /smart-conflict <.smart 路径> [要放的双字个数]' })
        const abs = resolve(file)
        if (!existsSync(abs)) return ({ kind: 'error', text: `文件不存在: ${file}` })
        const o = parseSmartOnce(abs)
        let ptrRefs = null
        try { const { data } = decodeContainer(readFileSync(abs)); ptrRefs = scanPtrRefs(data) } catch { ptrRefs = null }
        const need = Number(parts[1] ?? 0) || 0
        return ({ kind: 'success', text: conflictReport(o.userSyms, o.records, ptrRefs, need, 4096) })
      } catch (error) {
        return ({ kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT })
      }
    },
  })

  ctx.commands.register({
    name: 'smart-read',
    description: '解码 .smart 工程 / .smartlib 库文件（默认输出到工作区 解码归档\\<工程名>\\，可用 <路径> <输出目录> 指定）',
    input: { hint: '<.smart/.smartlib 路径> [输出目录]' },
    handler: async ({ rawInput, agent }) => {
      try {
        const parts = splitArgs(rawInput)
        const file = parts[0]
        const outDir = parts[1] ? resolve(parts[1]) : undefined
        if (!file) return ({ kind: 'error', text: '用法: /smart-read <.smart/.smartlib 路径> [输出目录]' })
        const abs = resolve(file)
        if (!existsSync(abs)) return ({ kind: 'error', text: `文件不存在: ${file}` })
        const raw = readFileSync(abs)
        const result = raw[0] === 0x44 ? decodeSmartLib(abs, outDir, sessionBase(agent)) : decodeSmartFile(abs, outDir, sessionBase(agent))
        return ({ kind: 'success', text: result.proceed })
      } catch (error) {
        return ({ kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT })
      }
    },
  })

  ctx.commands.register({
    name: 'codesys-diff',
    description: '对比新旧两个 CoDeSys 工程（.project 或已解码目录）：默认语义化摘要；加 --full 输出原行级完整报告',
    input: { hint: '<旧工程 .project 或解码目录> <新工程 .project 或解码目录> [--full]' },
    handler: async ({ rawInput, signal, agent }) => {
      const parts = splitArgs(rawInput)
      const full = parts.includes('--full')
      const rest = parts.filter((x) => x !== '--full')
      const [oldP, newP] = rest
      try {
        if (!oldP || !newP) throw new Error('用法: /codesys-diff <旧工程或目录> <新工程或目录> [--full]（带空格路径请加引号）')
        const { notes, report } = await runDiff(ctx, oldP, newP, signal, sessionBase(agent), { agent, signal }, full)
        return { kind: 'success', text: notes.length ? `${notes.join('\n')}\n\n${report}` : report }
      } catch (error) {
        return { kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT }
      }
    },
  })

  ctx.commands.register({
    name: 'smart-diff',
    description: '对比新旧两个 SMART 工程：默认语义化摘要；加 --full 输出原块清单/调用链/I-O/符号表完整报告',
    input: { hint: '<旧.smart 路径> <新.smart 路径> [输出目录] [--full]' },
    handler: async ({ rawInput, agent }) => {
      try {
        const rawParts = splitArgs(rawInput)
        const full = rawParts.includes('--full')
        const parts = rawParts.filter((x) => x !== '--full')
        if (parts.length < 2) return ({ kind: 'error', text: '用法: /smart-diff <旧.smart 路径> <新.smart 路径> [输出目录]（带空格路径请加引号）' })
        for (const q of parts.slice(0, 2)) {
          if (!existsSync(resolve(q))) return ({ kind: 'error', text: `文件不存在: ${q}` })
        }
        const oldAbs = resolve(parts[0]); const newAbs = resolve(parts[1])
        if (full) {
          const outDir = parts[2] ? resolve(parts[2]) : undefined
          const { proceed, report } = smartDiff(oldAbs, newAbs, outDir, sessionBase(agent))
          return { kind: 'success', text: `${proceed}\n\n${report}` }
        }
        const o = parseSmartOnce(oldAbs); const n = parseSmartOnce(newAbs)
        return { kind: 'success', text: smartSemanticSummary(o, n, { labelOld: oldAbs, labelNew: newAbs }) }
      } catch (error) {
        return ({ kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT })
      }
    },
  })

  ctx.commands.register({
    name: 'smart-free-space',
    description: 'SMART 工程地址占用与空闲段分析（加功能前选新地址用：有符号名的勿动、备用坑勿动、只取无名字无引用连续空闲段）',
    input: { hint: '<.smart 路径 或 已解码目录>' },
    handler: async ({ rawInput }) => {
      try {
        const [p] = splitArgs(rawInput)
        if (!p) return ({ kind: 'error', text: '用法: /smart-free-space <.smart 路径 或 已解码目录>' })
        const abs = resolve(p)
        if (!existsSync(abs)) return ({ kind: 'error', text: `文件不存在: ${p}` })
        const isDir = existsSync(join(abs, '记录.json')) && existsSync(join(abs, '解码报告.md'))
        let records, userSyms
        if (isDir) {
          const j = JSON.parse(readFileSync(join(abs, '记录.json'), 'utf8'))
          records = j.records ?? []
          userSyms = [...(j.userSyms ?? [])]
        } else {
          const o = parseSmartOnce(abs)
          records = o.records
          userSyms = o.userSyms
        }
        return ({ kind: 'success', text: `地址占用与空闲段分析（${isDir ? '已解码目录' : basename(abs)}）:\n${freeSpaceReport(userSyms, records)}` })
      } catch (error) {
        return ({ kind: 'error', text: (error instanceof Error ? error.message : String(error)) + '\n\n' + FEEDBACK_HINT })
      }
    },
  })

  ctx.commands.register({
    name: 'plc-calibrate',
    description: '记录解不出的字节/功能码对应的名字（校准表）：解完后下次同样的字节直接出名字。参数：格式（dvp/smart/codesys）、字节或 cmd:XX、名字，可选备注。',
    input: { hint: '<格式> <字节或 cmd:XX> <名字> [备注]' },
    handler: async ({ rawInput }) => {
      const parts = splitArgs(rawInput)
      if (parts.length < 3) return { kind: 'error', text: '用法：/plc-calibrate <格式> <字节或 cmd:XX> <名字> [备注]' }
      const [format, key, name, ...note] = parts
      const calib = readCalib()
      calib[format] = calib[format] ?? {}
      calib[format][key] = { name, note: note.join(' '), at: new Date().toISOString() }
      if (calib.__pending && calib.__pending[format]) delete calib.__pending[format][key]
      writeCalib(calib)
      return { kind: 'success', text: '已记入校准表：' + format + ' ' + key + ' → ' + name + '（下次解码生效）' }
    },
  })

  // ── 技能：两篇读取方法论（bundled 来源，rank 与官方 bundled 技能一致）──
  ctx.skills.registerProvider(() => ({
    name: 'plc-decode',
    list: () => Promise.resolve(SKILLS.map(s => ({
      name: s.name,
      description: s.description,
      invocation: { modelInvocable: s.modelInvocable === true, userInvocable: true },
      provider: 'plc-decode',
      source: 'bundled',
      resourceBase: { kind: 'directory', path: new URL('./assets/', import.meta.url).pathname },
      rank: BUNDLED_SKILL_RANK,
      locator: new URL(`./assets/${s.file}`, import.meta.url),
    }))),
    async get(candidate) {
      const s = SKILLS.find(x => x.name === candidate.name) ?? SKILLS[0]
      return { ...candidate, content: readFileSync(new URL(`./assets/${s.file}`, import.meta.url), 'utf8') }
    },
  }))
}

// 内部导出（诊断/CLI 验证用，不参与工具的 ctx 注册）：与工具相同的解码入口
export const _decodeSmartFile = decodeSmartFile
export const _parseSmartOnce = parseSmartOnce
export const _smartDiff = smartDiff
export const _decodeSmartPouStructure = decodeSmartPouStructure
export const _conflictReport = conflictReport
export const _identify = identify
export const _defaultArchiveDir = defaultArchiveDir
export const _isArchiveFreshForSource = isArchiveFreshForSource
