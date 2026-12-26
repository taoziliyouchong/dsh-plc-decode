/**
 * 触摸屏文本修改工具：按屏型拆开的三个 -edit 工具。
 *   繁易 FStudio  → fstudio-edit  （.fsprj 扫描／出表；已导出 TextLib 表换语种列）
 *   西门子 WinCC  → wincc-edit    （Screens／Others／Messages 导出表回写与自检）
 *   威纶通 EBpro  → ebpro-edit    （.lbl 文字标签库回写与结构自检）
 *
 * 脚本在 assets/hmi-i18n；只写新文件或按 inplace 留 .bak 回写，不改工程本体。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const I18N_ASSETS = join(HERE, 'hmi-i18n')
const I18N_SCRIPTS = {
  fstudio: join(I18N_ASSETS, 'fstudio_i18n.py'),
  wincc: join(I18N_ASSETS, 'wincc_i18n.py'),
  ebpro: join(I18N_ASSETS, 'ebpro_lbl_i18n.py'),
}
const I18N_TABLE = join(I18N_ASSETS, 'tw_phrases.tsv')
const I18N_PY = 'python'
const I18N_TIMEOUT_MS = 300_000

const OUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
  },
  required: ['ok', 'text'],
  additionalProperties: false,
}

function psq(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** 会话工作区根：优先 agent.session.header.cwd，取不到回落进程 cwd。 */
function sessionBaseOf(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : process.cwd()
}

async function shellResult(ctx, spec) {
  const handle = await ctx.shell.execute(spec)
  return await handle.result()
}

function i18nPolicy(ctx, agent) {
  return ctx.sandboxPolicy && agent ? ctx.sandboxPolicy.resolve({ session: agent.session }) : undefined
}

async function runShell(ctx, command, workdir, signal, exec) {
  const policy = i18nPolicy(ctx, exec?.agent)
  const spec = ctx.shell.resolve({
    command,
    workdir,
    timeoutMs: I18N_TIMEOUT_MS,
    ...(policy ? { sandboxPolicy: policy } : {}),
    ...(signal ? { signal } : {}),
  })
  const res = await shellResult(ctx, spec)
  return {
    out: String(res.stdout?.text ?? '').trim(),
    err: String(res.stderr?.text ?? '').trim(),
    exitCode: res.exitCode,
  }
}

/** 跑 assets 里的脚本（读锁重试一次；python 退出码 2 算「有产出但报了差异」，照旧返回）。 */
async function runI18nScript(ctx, script, argv, workdir, signal, exec) {
  if (!existsSync(script)) throw new Error('插件资源缺失: ' + script)
  const command = `$env:PYTHONIOENCODING='utf-8'; & ${I18N_PY} ${psq(script)} ${argv.map(psq).join(' ')}; exit $LASTEXITCODE`
  let r = await runShell(ctx, command, workdir, signal, exec)
  if (r.exitCode !== 0 && /PermissionError|WinError 5|OSError/.test(`${r.err} ${r.out}`)) {
    r = await runShell(ctx, command, workdir, signal, exec)
  }
  if (r.exitCode !== 0 && r.exitCode !== 2) {
    throw new Error(`python 退出码 ${r.exitCode}\n${r.err || r.out || '(无输出)'}`)
  }
  return { ok: r.exitCode === 0, text: `${r.out}${r.err ? `\n${r.err}` : ''}` }
}

function need(path, label) {
  const abs = resolve(String(path))
  if (!existsSync(abs)) throw new Error(`${label}不存在: ${abs}`)
  return abs
}

function fstudioProjectDir(file) {
  const abs = resolve(file)
  return abs.toLowerCase().endsWith('.fsprj') ? dirname(abs) : abs
}

function requireFstudioDir(file) {
  const proj = fstudioProjectDir(file)
  if (!existsSync(join(proj, 'HMI', 'Frame'))) {
    throw new Error('不是 FStudio 工程目录（找不到 HMI\\Frame）：' + proj)
  }
  return proj
}

function renderResult(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
}

function fail(error) {
  return { ok: false, text: error instanceof Error ? error.message : String(error) }
}

/** 繁易 FStudio 触摸屏修改工具：扫描／出表／文本库表换语种列。 */
function registerFstudio(ctx) {
  ctx.tools.register({
    name: 'fstudio-edit',
    description: '繁易 FStudio／Flexem 触摸屏的文本与文本库表修改工具。action=scan 扫工程元件文本；action=make 扫工程并出中英文对照表与文本库导入表；action=retag 把已导出的 TextLib 文本库表的目标语种列换成指定语言，输出可直接导回的 xlsx。只读工程 .fsprj、只产出新表或新文件，不直接改工程本体；导入 FStudio 文本库后要逐元件勾「使用文本库」指向条目。用户说「FStudio 多语言」「繁易文本库缺译」「文本库表换语种」时调用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'make', 'retag'], description: 'scan＝扫元件文本；make＝扫描并出对照表与文本库导入表；retag＝已导出的文本库表换目标语种列' },
        file: { type: 'string', description: 'scan／make：工程目录或 .fsprj；retag 也可用它给已导出的文本库表' },
        src: { type: 'string', description: 'retag：已导出的文本库表（.xlsx）；与 file 二选一' },
        dict: { type: 'string', description: 'make／retag：词典文件（.py 或 .json）' },
        out: { type: 'string', description: 'retag：输出 xlsx 路径；缺省写在源表同目录「文本库导入表_<目标语种>.xlsx」' },
        outdir: { type: 'string', description: 'scan／make 输出目录；缺省 <工程>/多语言产出' },
        lang: { type: 'string', description: 'retag：目标语种键 pt／pt-pt／ko／ru／es／vi／th／ar 等；缺省按词典里有的语种取' },
        minStatus: { type: 'number', description: 'retag：把状态数不足的条目补到这个状态数' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      try {
        const action = String(args?.action ?? '').trim().toLowerCase()
        if (!action) throw new Error('action 必填：scan／make／retag')
        const workdir = sessionBaseOf(exec?.agent)
        const signal = exec?.signal

        if (action === 'scan' || action === 'make') {
          const file = String(args.file || '').trim()
          if (!file) throw new Error('FStudio ' + action + ' 需要 file（工程目录或 .fsprj）')
          const proj = requireFstudioDir(file)
          const outDir = args.outdir ? resolve(String(args.outdir)) : join(proj, '多语言产出')
          mkdirSync(outDir, { recursive: true })
          if (action === 'scan') {
            const jsonPath = join(outDir, '元件文本扫描.json')
            const out = await runI18nScript(ctx, I18N_SCRIPTS.fstudio, ['scan', proj, jsonPath], workdir, signal, exec)
            return { ok: out.ok, text: '扫描完成：\n' + out.text + '\n明细 JSON: ' + jsonPath }
          }
          const argv = ['make', proj, outDir]
          if (args.dict) argv.push(need(args.dict, '词典'))
          const out = await runI18nScript(ctx, I18N_SCRIPTS.fstudio, argv, workdir, signal, exec)
          return {
            ok: out.ok,
            text: 'FStudio 多语言产出：\n' + out.text
              + '\n对照表: ' + join(outDir, '元件多语言对照表.xlsx')
              + '\n导入表: ' + join(outDir, '文本库导入表.xlsx') + '（FStudio 文本库 → 导入）'
              + '\n下一步：把导入表导进文本库，再逐元件勾「使用文本库」指到条目。',
          }
        }
        if (action === 'retag') {
          const src = String(args.src || args.file || '').trim()
          if (!src) throw new Error('FStudio retag 需要 src（已导出的文本库表）')
          const abs = need(src, '源表')
          const dict = String(args.dict || '').trim()
          if (!dict) throw new Error('FStudio retag 需要 dict（.json 或 .py 词典）')
          const dpath = need(dict, '词典')
          const lang = String(args.lang || '').trim()
          const out = args.out ? resolve(String(args.out)) : join(dirname(abs), '文本库导入表_' + (lang || 'third') + '.xlsx')
          const argv = ['retag', abs, out, dpath]
          if (lang) argv.push(lang)
          if (Number.isFinite(args.minStatus) && args.minStatus >= 2) argv.push(String(Math.trunc(args.minStatus)))
          const log = await runI18nScript(ctx, I18N_SCRIPTS.fstudio, argv, workdir, signal, exec)
          return { ok: log.ok, text: log.text + '\n导入: FStudio → 文本库 → 导入 → 选这份表（列名已按目标语种 LCID 写好）。' }
        }
        throw new Error('FStudio 不认这个 action：' + action + '（可用 scan／make／retag）')
      } catch (error) {
        return fail(error)
      }
    },
  })
}

/** 西门子 WinCC flexible/SMART 项目文本导出表修改工具。 */
function registerWincc(ctx) {
  ctx.tools.register({
    name: 'wincc-edit',
    description: '西门子 WinCC flexible/SMART 触摸屏的项目文本导出表修改工具。action=scan 分型出待译清单；action=apply 按映射写回目标语言列，产出可导回的 .xls；action=check 对照原件自检；action=tw 简转繁（台湾）。改的是 Screens／Others／Messages 导出表，不是 .hmismart 工程本体；导回 WinCC 后必须保存工程才生效。用户说「WinCC 翻译」「项目文本回写」「Messages 翻译」时调用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'apply', 'check', 'tw'], description: 'scan＝分型出清单；apply＝按映射写回；check＝自检；tw＝简转繁（台湾）' },
        files: { type: 'array', items: { type: 'string' }, description: 'scan／apply／tw：项目文本导出表（Screens／Others／Messages 的 .xls／.xlsx），可多个' },
        dict: { type: 'string', description: 'apply：映射文件（.tsv 两列「源文本<TAB>译文」或 .json 平表）' },
        table: { type: 'string', description: 'tw：简繁词表；缺省用插件自带的 tw_phrases.tsv' },
        src: { type: 'string', description: 'check：原始导出表' },
        out: { type: 'string', description: 'check：回写后的导出表' },
        outdir: { type: 'string', description: '输出目录；缺省会话工作区「翻译_项目文本」' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      try {
        const action = String(args?.action ?? '').trim().toLowerCase()
        if (!action) throw new Error('action 必填：scan／apply／check／tw')
        const workdir = sessionBaseOf(exec?.agent)
        const signal = exec?.signal
        const files = Array.isArray(args.files) ? args.files.map((x) => String(x).trim()).filter(Boolean) : []
        const outdir = args.outdir ? resolve(String(args.outdir)) : join(workdir, '翻译_项目文本')

        if (action === 'scan' || action === 'apply' || action === 'tw') {
          if (files.length === 0) throw new Error('WinCC ' + action + ' 需要 files（项目文本导出表路径）')
          const abs = files.map((f) => need(f, '文件'))
          if (action === 'scan') {
            const out = await runI18nScript(ctx, I18N_SCRIPTS.wincc, ['scan', '--files', ...abs, '--outdir', outdir], workdir, signal, exec)
            return out
          }
          if (action === 'apply') {
            const dict = String(args.dict || '').trim()
            if (!dict) throw new Error('WinCC apply 需要 dict（.tsv 或 .json）')
            const out = await runI18nScript(ctx, I18N_SCRIPTS.wincc, ['apply', '--files', ...abs, '--dict', need(dict, '映射文件'), '--outdir', outdir], workdir, signal, exec)
            return out
          }
          const argv = ['tw', '--files', ...abs, '--outdir', outdir]
          if (args.table) argv.push('--table', need(args.table, '简繁词表'))
          const out = await runI18nScript(ctx, I18N_SCRIPTS.wincc, argv, workdir, signal, exec)
          return out
        }
        if (action === 'check') {
          const src = String(args.src || '').trim()
          const out = String(args.out || '').trim()
          if (!src || !out) throw new Error('WinCC check 需要 src 与 out')
          const log = await runI18nScript(ctx, I18N_SCRIPTS.wincc, ['check', '--src', need(src, '文件'), '--out', need(out, '文件'), '--outdir', outdir], workdir, signal, exec)
          return log
        }
        throw new Error('WinCC 不认这个 action：' + action + '（可用 scan／apply／check／tw）')
      } catch (error) {
        return fail(error)
      }
    },
  })
}

/** 威纶通 EBpro 文字标签库 .lbl 修改工具。 */
function registerEbpro(ctx) {
  ctx.tools.register({
    name: 'ebpro-edit',
    description: '威纶通 EasyBuilder Pro 文字标签库（.lbl）的修改工具。action=scan 列出标签×状态与译文现状；action=apply 按 TSV 映射写回目标语言槽（默认只补未译／中文残留；改已译错译要 overwrite=true；inplace=true 就地写回并自动留 .bak）；action=check 对照原件做结构自检。当前脚本按源语言槽 1、目标语言槽 2（英文）处理。只改 .lbl 文字库导出件，不改 .emtp 工程本体；未走文本库文字与报警／事件文字不在 .lbl 内。用户说「.lbl 补英文」「文字标签库缺译」「改文本库错译」时调用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'apply', 'check'], description: 'scan＝列出现状；apply＝按映射写回目标语言槽；check＝结构自检' },
        file: { type: 'string', description: '文字标签库 .lbl 路径（apply／check 的原始件）' },
        out: { type: 'string', description: 'apply：输出 .lbl（缺省在原文件名后加 _译文）；check：回写后的 .lbl' },
        dict: { type: 'string', description: 'apply：映射文件（.tsv 两列「源文本<TAB>译文」）' },
        inplace: { type: 'boolean', description: 'apply：就地写回源文件（自动留 .bak）' },
        overwrite: { type: 'boolean', description: 'apply：连已译／同中文一起覆盖；改已有错译时必须开' },
      },
      required: ['action', 'file'],
      additionalProperties: false,
    },
    output: { schema: OUT_SCHEMA, render: renderResult },
    async execute(args, exec) {
      try {
        const action = String(args?.action ?? '').trim().toLowerCase()
        if (action !== 'scan' && action !== 'apply' && action !== 'check') {
          throw new Error('EBpro 不认这个 action：' + action + '（可用 scan／apply／check）')
        }
        const file = String(args.file || '').trim()
        if (!file) throw new Error('EBpro ' + action + ' 需要 file（.lbl 路径）')
        const abs = need(file, '文件')
        const workdir = sessionBaseOf(exec?.agent)
        const signal = exec?.signal
        let argv
        if (action === 'check') {
          if (!args.out) throw new Error('EBpro check 需要 out（回写后的 .lbl）')
          argv = [action, abs, resolve(String(args.out))]
        } else {
          argv = [action, abs]
          if (args.out) argv.push('--out', resolve(String(args.out)))
        }
        if (action === 'apply') {
          const dict = String(args.dict || '').trim()
          if (!dict) throw new Error('EBpro apply 需要 dict（映射 .tsv）')
          argv.push('--dict', need(dict, '映射文件'))
          if (args.inplace === true) argv.push('--inplace')
          if (args.overwrite === true) argv.push('--overwrite')
        }
        const log = await runI18nScript(ctx, I18N_SCRIPTS.ebpro, argv, workdir, signal, exec)
        return log
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function applyHmiI18n(ctx) {
  registerFstudio(ctx)
  registerWincc(ctx)
  registerEbpro(ctx)
}
