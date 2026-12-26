/**
 * 触摸屏控件“按文字自动调整大小”关闭工具：hmi-autoresize
 *
 * 覆盖两类能改的屏工程：
 *   台达 DIAScreen .dpa        — Element 的 AutoResizeByText（1→0），gzip + XOR 正文内等长替换
 *   西门子 WinCC flexible SMART .hmismart — 屏幕项的 FitToLargest（TextBox/DateTimeField 默认 True，缺省即开，补写 false）
 *                                            与 AutoSizing=AdaptBorder（根据文本自动调整大小）改 None
 * 其余格式：威纶通 .emtp 本体加密改不了；FStudio / NB / MCGS 没有该逐控件设置。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ASSETS = join(HERE, 'hmi-autoresize')
const PS1 = join(ASSETS, 'wincc-autoresize.ps1')
const EXE = join(ASSETS, 'bin', 'wincc-autoresize.exe')
const TIMEOUT_MS = 1_800_000
const APP_XOR = Buffer.from([0x3f, 0x25, 0x14, 0x14, 0x08, 0x0d, 0x07, 0x05, 0x10, 0x0d, 0x0b, 0x0a])
const KEY_ON = Buffer.from('AutoResizeByText=1')
const KEY_OFF = Buffer.from('AutoResizeByText=0')

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()
function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
function psq(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}
function shellResult(ctx, spec) {
  return ctx.shell.execute(spec).then((handle) => handle.result())
}

/** 解析 .dpa：BMP 缩略图 + gzip（10 字节头 flags=0）+ 41 字节文件头 + XOR 0x64 正文。 */
function parseDpa(raw) {
  if (raw.length < 64 || raw[0] !== 0x42 || raw[1] !== 0x4d) throw new Error('不是 .dpa：缺 BMP 缩略图头')
  const thumbEnd = raw.readUInt32LE(10) + raw.readUInt32LE(34)
  let gz = -1
  for (const start of [Math.min(Math.max(0, thumbEnd), raw.length - 2), 0]) {
    gz = raw.indexOf(Buffer.from([0x1f, 0x8b]), start)
    if (gz >= 0) break
  }
  if (gz < 0) throw new Error('不是 .dpa：找不到 gzip 体')
  if (raw[gz + 2] !== 8 || raw[gz + 3] !== 0) throw new Error('gzip 头带额外字段，本工具仅支持标准 10 字节头')
  const payload = zlib.gunzipSync(raw.subarray(gz))
  const app = payload.indexOf(APP_XOR)
  if (app < 0) throw new Error('解压正文里找不到 [Application]')
  const body = Buffer.from(payload.subarray(app))
  for (let i = 0; i < body.length; i++) body[i] ^= 0x64
  return { raw, gz, payload, app, body, hdr: raw.subarray(gz, gz + 10) }
}

function countDpa(body) {
  let on = 0; let off = 0
  let i = 0
  const keyLen = Buffer.byteLength('AutoResizeByText=')
  while ((i = body.indexOf(Buffer.from('AutoResizeByText='), i)) >= 0) {
    const v = body[i + keyLen]
    if (v === 0x31) on++
    else if (v === 0x30) off++
    else throw new Error('AutoResizeByText 值不是 0/1')
    i += keyLen
  }
  const elems = (body.toString('latin1').match(/(?:^|\r\n)\[Element\]/g) || []).length
  return { controls: on + off, on, off, elems }
}

function scanDpa(path) {
  const raw = readFileSync(path)
  const d = parseDpa(raw)
  const c = countDpa(d.body)
  return { format: 'dpa', controls: c.controls, on: c.on }
}

function applyDpa(path, backupDir, rootDir) {
  const raw = readFileSync(path)
  const d = parseDpa(raw)
  const c = countDpa(d.body)
  if (c.controls !== c.elems) throw new Error(`Element 数(${c.elems})与 AutoResizeByText 数(${c.controls})不一致`)
  if (c.on === 0) return { format: 'dpa', controls: c.controls, changed: 0 }
  // backup
  const rel = relative(rootDir, path)
  const bak = join(backupDir, rel)
  mkdirSync(dirname(bak), { recursive: true })
  writeFileSync(bak, raw)
  // replace equal-length
  const newBody = Buffer.from(d.body)
  let pos = 0; let done = 0
  while ((pos = newBody.indexOf(KEY_ON, pos)) >= 0) {
    KEY_OFF.copy(newBody, pos)
    done++
    pos += KEY_OFF.length
  }
  if (done !== c.on) throw new Error(`替换数(${done})与开启数(${c.on})不一致`)
  const newPayload = Buffer.concat([d.payload.subarray(0, d.app), Buffer.from(newBody.map((b) => b ^ 0x64))])
  const defl = zlib.deflateRawSync(newPayload, { level: 9 })
  const footer = Buffer.alloc(8)
  footer.writeUInt32LE(crc32(newPayload), 0)
  footer.writeUInt32LE(newPayload.length, 4)
  const newRaw = Buffer.concat([raw.subarray(0, d.gz), d.hdr, defl, footer])
  // verify before write
  const d2 = parseDpa(newRaw)
  if (!d2.body.equals(newBody)) throw new Error('重编码后正文不等于预期')
  const c2 = countDpa(d2.body)
  if (c2.on !== 0 || c2.controls !== c.controls || c2.elems !== c.elems) throw new Error('重编码后复核未通过')
  if (!newRaw.subarray(0, d.gz).equals(raw.subarray(0, d.gz))) throw new Error('缩略图区被改动')
  const tmp = `${path}.tmp_autoresize`
  writeFileSync(tmp, newRaw)
  renameSync(tmp, path)
  return { format: 'dpa', controls: c.controls, changed: c.on }
}

function walk(dir, out, exclude) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (exclude && resolve(p).toLowerCase() === exclude.toLowerCase()) continue
    if (ent.isDirectory()) walk(p, out, exclude)
    else if (ent.isFile()) out.push(p)
  }
}

function collect(input, exclude) {
  const abs = resolve(String(input))
  if (!existsSync(abs)) throw new Error('路径不存在: ' + input)
  const st = statSync(abs)
  const all = []
  if (st.isFile()) all.push(abs)
  else walk(abs, all, exclude)
  const dpa = []; const hmismart = []; const emtp = []
  for (const p of all) {
    const ext = extname(p).toLowerCase()
    if (ext === '.dpa') dpa.push(p)
    else if (ext === '.hmismart') hmismart.push(p)
    else if (ext === '.emtp') emtp.push(p)
  }
  return { root: st.isDirectory() ? abs : dirname(abs), dpa, hmismart, emtp }
}

async function runWincc(ctx, action, files, rootDir, backupDir, winccRoot, signal, exec) {
  if (!existsSync(PS1)) throw new Error('插件资源缺失: ' + PS1)
  if (!existsSync(EXE)) throw new Error('插件资源缺失: ' + EXE + '（请先构建 wincc-autoresize）')
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-hmi-autoresize-'))
  try {
    const list = join(tmp, 'files.txt')
    const out = join(tmp, 'result.tsv')
    writeFileSync(list, files.join('\r\n') + '\r\n', 'utf8')
    const argv = ['-Action', action, '-ListFile', list, '-RootDir', rootDir, '-OutFile', out]
    if (action === 'apply') argv.push('-BackupDir', backupDir)
    if (winccRoot) argv.push('-WinccRoot', winccRoot)
    const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${psq(PS1)} ${argv.map(psq).join(' ')}; exit $LASTEXITCODE`
    const policy = ctx.sandboxPolicy && exec && exec.agent ? ctx.sandboxPolicy.resolve({ session: exec.agent.session }) : undefined
    const spec = ctx.shell.resolve({
      command: cmd, workdir: rootDir, timeoutMs: TIMEOUT_MS,
      ...(policy ? { sandboxPolicy: policy } : {}),
      ...(signal ? { signal } : {}),
    })
    const res = await shellResult(ctx, spec)
    const failText = `${res.stderr?.text || ''}${res.stdout?.text || ''}`.trim()
    if (!existsSync(out)) throw new Error(`WinCC 批处理没有产出结果（退出码 ${res.exitCode}）\n${failText}`)
    const rows = []
    const lines = readFileSync(out, 'utf8').split(/\r?\n/).filter(Boolean)
    for (const ln of lines.slice(1)) {
      const p = ln.split('\t')
      rows.push({ file: p[1] || '', controls: Number(p[2]) || 0, changed: Number(p[3]) || 0, fit: Number(p[4]) || 0, auto: Number(p[5]) || 0, status: p[6] || '', error: p[7] || '' })
    }
    return { rows, exitCode: res.exitCode, log: failText }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

function summarize(action, dpaRows, hmRows, emtpCount, backupDir) {
  const lines = []
  if (action === 'scan') {
    lines.push('扫描结果（只读）')
  } else {
    lines.push('已关闭“按文字自动调整大小”并完成回读复核')
  }
  if (dpaRows.length) {
    const c = dpaRows.reduce((s, r) => s + (r.controls || 0), 0)
    const on = dpaRows.reduce((s, r) => s + (r.on ?? r.changed ?? 0), 0)
    lines.push(`- 台达 DIAScreen .dpa：${dpaRows.length} 个工程，控件 ${c} 个，${action === 'scan' ? '开着' : '关闭'} AutoResizeByText ${on} 个`)
    for (const r of dpaRows) if (r.error) lines.push(`  ! ${r.file}: ${r.error}`)
  }
  if (hmRows.length) {
    const c = hmRows.reduce((s, r) => s + r.controls, 0)
    const ch = hmRows.reduce((s, r) => s + r.changed, 0)
    const fit = hmRows.reduce((s, r) => s + r.fit, 0)
    const auto = hmRows.reduce((s, r) => s + r.auto, 0)
    lines.push(`- 西门子 WinCC flexible SMART .hmismart：${hmRows.length} 个工程，有效控件 ${c} 个，${action === 'scan' ? '开着' : '关闭'} ${ch} 个（FitToLargest ${fit}，AutoSizing 按文字 ${auto}）`)
    for (const r of hmRows) if (r.status !== 'ok') lines.push(`  ! ${basename(r.file)}: ${r.error}`)
  }
  if (emtpCount) lines.push(`- 跳过威纶通 .emtp ${emtpCount} 个：工程本体加密，同名“依文字自动调整宽高”改不了`)
  if (backupDir && action === 'apply') lines.push(`- 原件备份：${backupDir}`)
  if (action === 'apply') {
    const failed = dpaRows.some((r) => r.error) || hmRows.some((r) => r.status !== 'ok')
    lines.push(failed ? '- 复核：有失败项，见上' : '- 复核：全部通过（逐文件回读确认开关为关、控件数不变）')
  }
  return { text: lines.join('\n'), failed: (dpaRows.some((r) => r.error) || hmRows.some((r) => r.status !== 'ok')) }
}

export function applyHmiAutoresize(ctx) {
  ctx.tools.register({
    name: 'hmi-autoresize',
    description: '关闭触摸屏工程控件的“按文字/字体自动调整大小”设置（同名异名一起关）。支持台达 DIAScreen .dpa（每个元件 AutoResizeByText 置 0）与西门子 WinCC flexible SMART .hmismart（屏幕项 FitToLargest 置 false，文本框/日期时间域默认开着，缺项补写；AutoSizing=根据文本自动调整大小 改 None）。action=scan 只读统计各工程控件数与开着该设置的控件数；action=apply 先备份原件到 backupDir 再原地关闭，并逐文件回读复核。威纶通 .emtp 加密改不了、FStudio/NB/MCGS 无该逐控件设置，会如实说明。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'apply'], description: 'scan 只读统计；apply 备份并原地关闭后复核' },
        path: { type: 'string', description: '工程文件或目录（目录递归找 .dpa / .hmismart）' },
        backupDir: { type: 'string', description: 'apply 必填：改前原件备份目录（按输入根下的相对路径保留）' },
        winccRoot: { type: 'string', description: '可选：WinCC flexible SMART 安装目录；缺省按环境变量 WINCC_FLEX_SMART_ROOT 与常见安装位置查找' },
      },
      required: ['action', 'path'],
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
      const signal = exec && exec.signal ? exec.signal : undefined
      try {
        const action = String(args.action || '')
        if (action !== 'scan' && action !== 'apply') throw new Error('action 只能是 scan 或 apply')
        let backupDir = ''
        if (args.backupDir && String(args.backupDir).trim()) backupDir = resolve(String(args.backupDir))
        if (action === 'apply') {
          if (!backupDir) throw new Error('apply 需要 backupDir（改前原件备份目录）')
          mkdirSync(backupDir, { recursive: true })
        }
        const t = collect(args.path, backupDir)
        if (!t.dpa.length && !t.hmismart.length) throw new Error('没有找到可处理的 .dpa / .hmismart 工程')
        const dpaRows = []
        for (const p of t.dpa) {
          try {
            if (action === 'scan') dpaRows.push({ file: p, ...scanDpa(p) })
            else dpaRows.push({ file: p, ...applyDpa(p, backupDir, t.root) })
          } catch (e) {
            dpaRows.push({ file: p, controls: 0, on: 0, changed: 0, error: e instanceof Error ? e.message : String(e) })
          }
        }
        let hmRows = []
        if (t.hmismart.length) {
          const r = await runWincc(ctx, action, t.hmismart, t.root, backupDir, args.winccRoot, signal, exec)
          hmRows = r.rows
          if (hmRows.length !== t.hmismart.length) throw new Error(`WinCC 批处理返回 ${hmRows.length} 行，输入 ${t.hmismart.length} 个文件`)
        }
        const s = summarize(action, dpaRows, hmRows, t.emtp.length, backupDir)
        return { ok: !s.failed, text: s.text }
      } catch (e) {
        return { ok: false, text: e instanceof Error ? e.message : String(e) }
      }
    },
  })
}
