#!/usr/bin/env node
/**
 * 冒烟测试：装载插件、核对注册面，可选对一个真实工程跑一次完整解码。
 *
 * 用法：
 *   node scripts/smoke.mjs                      # 只测装载与注册面
 *   node scripts/smoke.mjs <PLC 工程文件路径>    # 额外解码一次，核对产物落盘
 *
 * 退出码 0 表示全部通过；任一断言失败时退出码 1。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 打开探测的样例会写 openable 标记：把标记目录指到临时目录，别碰真实 DSH_HOME。
process.env.DSH_OPENCHECK_DIR = join(tmpdir(), 'plc-decode-smoke-opencheck')
const { apply, inject, name: pluginName } = await import('../index.js')

const EXPECTED_TOOLS = 43
const EXPECTED_COMMANDS = 23

let failed = 0
const pass = (m) => console.log(`  ok   ${m}`)
const fail = (m) => { failed++; console.log(`  FAIL ${m}`) }

/** 解码产物落盘检查：四格式各自的入口文件 */
const INDEX_FILES = {
  project: '00-索引.md',
  dvp: '00-索引.md',
  smart: '00-目录.md',
  smartlib: '00-目录.md',
  'omron-cxp': '00-索引.md',
  'omron-cxt': '00-索引.md',
}

/**
 * 用子进程代替 DSH 的 shell 服务：插件只依赖 resolve/execute/result 三个方法，
 * 这里把命令交给 PowerShell 执行。插件在 runPy 里钉了 PYTHONIOENCODING=utf-8，
 * python 输出是 UTF-8，所以这里也按 UTF-8 解码（2026-11-05 前是 GBK）。
 */
function createShell() {
  return {
    resolve: (spec) => spec,
    execute: async (spec) => {
      const r = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', spec.command],
        { cwd: spec.workdir || process.cwd(), timeout: spec.timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
      )
      const utf8 = new TextDecoder('utf-8')
      return {
        result: async () => ({
          exitCode: r.status ?? 1,
          timedOut: r.error?.code === 'ETIMEDOUT',
          aborted: false,
          stdout: { text: utf8.decode(r.stdout ?? Buffer.alloc(0)) },
          stderr: { text: utf8.decode(r.stderr ?? Buffer.alloc(0)) },
        }),
      }
    },
  }
}

const tools = new Map()
const commands = new Map()
const skillProviders = []
const ctx = {
  tools: { register: (t) => tools.set(t.name, t) },
  commands: { register: (c) => commands.set(c.name, c) },
  skills: { registerProvider: (factory) => skillProviders.push(factory) },
  shell: createShell(),
  sandboxPolicy: { resolve: () => undefined },
}

function checkPlugin() {
  console.log(`插件：${pluginName}`)
  if (!pluginName || pluginName !== 'dsh-plc-decode') fail(`插件名应为 dsh-plc-decode，实际 ${pluginName}`)
  else pass('插件名')
  if (!inject.includes('tools') || !inject.includes('commands')) fail(`inject 缺项：${inject.join(', ')}`)
  else pass(`inject：${inject.join(', ')}`)
}

function checkPython() {
  const r = spawnSync('python', ['--version'], { encoding: 'utf8' })
  if (r.status === 0) pass(`python 可用：${(r.stdout || r.stderr || '').trim()}`)
  else console.log('  note 未找到 python：.project / .dvp 解码需要 Python 3.9+（.smart 不受影响）')
}

/**
 * 浏览器半边：包声明、产物存在与「产物与源码一致」。
 * 产物没提交进 git 的后果是「从 GitHub 装完界面不出现」，冒烟必须挡住。
 */
function checkClient() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (pkg.exports?.['./client'] !== './view/client.js') fail('exports 缺 "./client": "./view/client.js"')
  else pass('exports 声明浏览器半边')
  const client = pkg.dsh?.client
  if (!client || client.platform !== 'web') fail('package.json 缺 dsh.client（platform: web）')
  else if (!Array.isArray(client.inject) || client.inject.length === 0) fail('dsh.client.inject 未声明侧栏 UI 包')
  else pass('dsh.client 声明：' + client.inject.join(', '))
  if (!Array.isArray(pkg.files) || !pkg.files.includes('view')) fail('files 未包含 view（界面产物不进包）')
  else pass('files 包含 view')
  const bundle = join(root, 'view', 'client.js')
  if (!existsSync(bundle)) { fail('缺 view/client.js（先跑 npm run build:client）'); return }
  if (!readFileSync(bundle, 'utf8').includes('"dsh-plc-decode"')) fail('view/client.js 外壳 id 不是 dsh-plc-decode')
  const check = spawnSync(process.execPath, [join(root, 'scripts', 'build-client.mjs'), '--check'], { encoding: 'utf8' })
  if (check.status !== 0) fail('view/client.js 与源码不一致：' + String(check.stderr || check.stdout).trim())
  else pass('view/client.js 与源码一致')
}

function checkRegistrations() {
  if (tools.size !== EXPECTED_TOOLS) fail(`工具数应为 ${EXPECTED_TOOLS}，实际 ${tools.size}`)
  else pass(`工具数 ${tools.size}`)
  if (commands.size !== EXPECTED_COMMANDS) fail(`命令数应为 ${EXPECTED_COMMANDS}，实际 ${commands.size}`)
  else pass(`命令数 ${commands.size}`)

  for (const [toolName, tool] of tools) {
    if (typeof tool.execute !== 'function') fail(`工具 ${toolName} 缺 execute`)
    if (!tool.description || tool.description.length < 10) fail(`工具 ${toolName} 缺描述`)
    const schema = tool.parameters
    if (!schema || schema.type !== 'object' || typeof schema.properties !== 'object') fail(`工具 ${toolName} 参数 schema 不合法`)
  }
  // 改程序与实开验证工具必须全在：规范搬了、工具没注册等于白搬。
  const EDIT_TOOLS = ['codesys-edit-check', 'codesys-libs', 'codesys-open-check', 'plc-hidden-open', 'hmi-hidden-open', 'dpa-edit', 'dvp-edit', 'smart-edit']
  for (const name of EDIT_TOOLS) {
    if (!tools.has(name)) fail(`缺改程序工具 ${name}`)
  }
  if (!commands.has('dvp-edit-check')) fail('缺改后命令 dvp-edit-check')

  // SMART 原生出图接线：smart-lad 切到原生模块，不再退回旧平铺脚本
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const nativeMod = join(pkgRoot, 'assets', 'smart-native-lad.mjs')
  if (!existsSync(nativeMod)) fail('缺 assets/smart-native-lad.mjs')
  else pass('assets/smart-native-lad.mjs 存在')
  const hiddenOpen = join(pkgRoot, 'assets', 'open-check', 'hidden_open.py')
  if (!existsSync(hiddenOpen)) fail('缺 assets/open-check/hidden_open.py')
  else pass('assets/open-check/hidden_open.py 存在')
  const hmiHiddenOpen = join(pkgRoot, 'assets', 'open-check', 'hmi_hidden_open.py')
  if (!existsSync(hmiHiddenOpen)) fail('缺 assets/open-check/hmi_hidden_open.py')
  else pass('assets/open-check/hmi_hidden_open.py 存在')
  const hiddenWorkflow = join(pkgRoot, 'assets', 'hidden-open-workflow.md')
  if (!existsSync(hiddenWorkflow)) fail('缺 assets/hidden-open-workflow.md')
  else pass('assets/hidden-open-workflow.md 存在')
  if (!String(tools.get('smart-lad')?.description || '').includes('原生 LAD')) fail('smart-lad 描述未切到原生 LAD 口径')
  else pass('smart-lad 描述为原生 LAD 口径')

  // DVP 专项工具必须全在：一个问一件事，少了就等于退回整份报告。
  const DVP_TOOLS = ['dvp-structure', 'dvp-nets', 'dvp-device-usage', 'dvp-free-space', 'dvp-diff']
  for (const name of DVP_TOOLS) {
    if (!tools.has(name)) fail(`缺 DVP 专项工具 ${name}`)
  }
  // 触摸屏文本修改工具必须全在：三个屏型各一个入口。
  const HMI_EDIT_TOOLS = ['fstudio-edit', 'wincc-edit', 'ebpro-edit']
  for (const name of HMI_EDIT_TOOLS) {
    if (!tools.has(name)) fail(`缺 HMI 文本修改工具 ${name}`)
  }
  if (!tools.has('hmi-autoresize')) fail('缺 hmi-autoresize 工具')
  else pass('hmi-autoresize 工具存在')
  const autoresizePs1 = join(pkgRoot, 'assets', 'hmi-autoresize', 'wincc-autoresize.ps1')
  if (!existsSync(autoresizePs1)) fail('缺 assets/hmi-autoresize/wincc-autoresize.ps1')
  else pass('assets/hmi-autoresize/wincc-autoresize.ps1 存在')
  const autoresizeExe = join(pkgRoot, 'assets', 'hmi-autoresize', 'bin', 'wincc-autoresize.exe')
  if (!existsSync(autoresizeExe)) fail('缺 assets/hmi-autoresize/bin/wincc-autoresize.exe')
  else pass('assets/hmi-autoresize/bin/wincc-autoresize.exe 存在')
  const autoresizeSkill = join(pkgRoot, 'assets', 'hmi-autoresize-workflow.md')
  if (!existsSync(autoresizeSkill)) fail('缺 assets/hmi-autoresize-workflow.md')
  else pass('assets/hmi-autoresize-workflow.md 存在')
  for (const t of ['plc-trace', 'plc-scan-check', 'smart-trace', 'smart-scan-check', 'dvp-signal-map']) {
    if (!tools.has(t)) fail(`缺 ${t} 工具`)
    else pass(`${t} 工具存在`)
  }
  for (const f of ['assets/codesys-tools/codesys_analyze.py', 'assets/semantic-diff.mjs', 'assets/smart-analysis.mjs', 'assets/dvp-tools/dvp_signal_map.py']) {
    if (!existsSync(join(pkgRoot, f))) fail(`缺 ${f}`)
    else pass(`${f} 存在`)
  }
  // 欧姆龙解码模块必须可加载
  for (const rel of ['assets/omron/cxp-codec.mjs', 'assets/omron/cxt-parser.mjs', 'assets/omron/instruction-ref.mjs', 'assets/omron/omron-decode.mjs']) {
    if (!existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', rel))) fail(`缺欧姆龙模块 ${rel}`)
  }
  if (!failed) pass('各工具 execute / description / 参数 schema')

  for (const [cmdName, cmd] of commands) {
    if (typeof cmd.handler !== 'function') fail(`命令 /${cmdName} 缺 handler`)
    if (!cmd.description) fail(`命令 /${cmdName} 缺描述`)
  }
  pass('各命令 handler / description')

  if (skillProviders.length === 0) fail('未注册技能 provider')
  else pass(`技能 provider ${skillProviders.length} 个`)
}

async function checkBadFile() {
  const dir = mkdtempSync(join(tmpdir(), 'plc-decode-smoke-'))
  const bad = join(dir, 'not-a-project.smart')
  writeFileSync(bad, Buffer.from('NOPE12345678'), 'utf8')
  try {
    await tools.get('plc-decode').execute({ file: bad }, {})
    fail('坏文件应报"不是可识别的 PLC 工程文件"，实际未抛错')
  } catch (error) {
    if (/不是可识别的 PLC 工程文件/.test(String(error.message))) pass('坏文件报错路径')
    else fail(`坏文件报错内容异常：${error.message}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * 打开探测的结果路径：用假编辑器（不真起软件）写各种结果文件，
 * 核对 open-check 与 codesys-libs 在失败、脚本中途退出、打开通过三种情形下都报对。
 */
async function checkOpenProbe() {
  const dir = mkdtempSync(join(tmpdir(), 'plc-probe-smoke-'))
  const fakeProject = join(dir, 'fake.project')
  writeFileSync(fakeProject, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))
  const fakeExe = join(dir, 'LeadSys Studio.exe')
  writeFileSync(fakeExe, '')
  const savedExecute = ctx.shell.execute
  let content = ''
  let stdout = ''
  let stderr = ''
  let exitCode = 0
  let timedOut = false
  ctx.shell.execute = async (spec) => {
    const m = /--runscript="([^"]+)"/.exec(spec.command)
    const script = m ? readFileSync(m[1], 'utf8') : ''
    const rm = /RES = r'''([^']+)'''/.exec(script)
    if (rm) writeFileSync(rm[1], content, 'utf8')
    return { result: async () => ({ exitCode, timedOut, aborted: false, stdout: { text: stdout }, stderr: { text: stderr } }) }
  }
  const args = { file: fakeProject, exe: fakeExe, profile: 'smoke', timeoutSeconds: 30 }
  try {
    // 1) 中文异常（缺库）：失败原文要完整读出并归类，libs 不得判通过
    content = "START\nBEFORE_OPEN\nFAILED :: 库管理器: 不能打开库'#SM3_Basic'.(原因: 库'SM3_Basic, 4.10.0.0' 还没有被安装到系统中)\nDONE\n"
    const openBad = await tools.get('codesys-open-check').execute(args, {})
    const libsBad = await tools.get('codesys-libs').execute(args, {})
    if (openBad.ok !== false || !openBad.text.includes('SM3_Basic') || !openBad.text.includes('分类：库缺失')) fail('缺库样例：open-check 没保留中文原因或分类不对')
    else pass('缺库样例：open-check 保留失败原文并归类')
    if (libsBad.ok !== false || libsBad.text.includes('库全部能加载')) fail('缺库样例：codesys-libs 在打开失败时仍判通过')
    else pass('缺库样例：codesys-libs 不判通过（报库检查未完成）')
    // 2) 脚本中途退出：没写 OPENED / FAILED，要报脚本未完成并带最后阶段与编辑器输出
    content = 'START\nBEFORE_OPEN\n'
    stderr = 'smoke stack trace'
    exitCode = 7
    const openMid = await tools.get('codesys-open-check').execute(args, {})
    if (openMid.ok !== false || !openMid.text.includes('脚本未完成') || !openMid.text.includes('BEFORE_OPEN') || !openMid.text.includes('smoke stack trace')) fail('未完成样例：open-check 没报脚本未完成/阶段/输出')
    else pass('未完成样例：open-check 报脚本未完成并带阶段与输出')
    // 3) 打开通过：openable=true，libs 也判通过
    content = 'START\nBEFORE_OPEN\nOPENED\nAFTER_OPEN\nDONE\n'
    stderr = ''
    exitCode = 0
    const openOk = await tools.get('codesys-open-check').execute(args, {})
    const libsOk = await tools.get('codesys-libs').execute(args, {})
    if (openOk.ok !== true || openOk.openable !== true) fail('通过样例：open-check 未返回 openable=true')
    else pass('通过样例：open-check 返回 openable=true')
    if (libsOk.ok !== true) fail('通过样例：codesys-libs 未判通过')
    else pass('通过样例：codesys-libs 判通过')
  } finally {
    ctx.shell.execute = savedExecute
    rmSync(dir, { recursive: true, force: true })
  }
}

async function checkDecode(fileArg) {
  if (!existsSync(fileArg)) { fail(`工程文件不存在：${fileArg}`); return }
  const outDir = mkdtempSync(join(tmpdir(), 'plc-decode-out-'))
  const started = Date.now()
  try {
    const value = await tools.get('plc-decode').execute({ file: fileArg, outDir }, {})
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    const kind = /类型: ([\w-]+)/.exec(value?.text ?? '')?.[1]
      ?? (fileArg.toLowerCase().endsWith('.smartlib') ? 'smartlib' : fileArg.toLowerCase().endsWith('.smart') ? 'smart' : fileArg.toLowerCase().endsWith('.dvp') ? 'dvp' : 'project')
    const index = join(outDir, INDEX_FILES[kind] ?? '00-索引.md')
    if (existsSync(index)) pass(`解码 ${fileArg}（${kind}，${seconds}s），产物入口 ${INDEX_FILES[kind]}`)
    else fail(`解码完成但缺产物入口：${index}\n${value?.text ?? ''}`)
    if (kind === 'smart') {
      const ladPath = join(outDir, '程序.lad')
      const tsvPath = join(outDir, '元素记录.tsv')
      const lad = existsSync(ladPath) ? readFileSync(ladPath, 'utf8') : ''
      const tsv = existsSync(tsvPath) ? readFileSync(tsvPath, 'utf8') : ''
      const tsvLines = tsv.split(/\r?\n/).filter((l) => l.trim() !== '')
      if (tsvLines[0] !== '块\t网络\t指令\t操作数') fail('SMART 元素记录.tsv 表头不是 块/网络/指令/操作数')
      const idxLines = Math.max(0, tsvLines.length - 1)
      if (idxLines > 0) {
        if (!lad.includes('## ') || !lad.includes('Network ')) fail('SMART 有索引流但 程序.lad 缺块/网络标题')
        for (const f of ['速读.md', '地址索引.csv', '程序速览.md']) {
          if (!existsSync(join(outDir, f))) fail('SMART 解码后缺派生产物：' + f)
        }
        if (!lad.includes('## ') || !lad.includes('Network ')) fail('SMART 有索引流但 程序.lad 缺块/网络标题')
        const chk = spawnSync('python', ['-B', join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'codesys-tools', 'smart_context.py'), outDir, '--check'], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' } })
        if (chk.status !== 0) fail('smart_context.py --check 未通过：' + (chk.stderr || chk.stdout || '').slice(0, 500))
        else pass(`SMART 原生 程序.lad 与语义索引一致（索引项 ${idxLines}，smart_context --check 通过）`)
      } else pass('SMART 本工程未出原生索引流（未校验形态已明示），跳过索引一致性核对')
    }
  } catch (error) {
    fail(`解码失败：${error.message}`)
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

async function checkContracts() {
  console.log('== 新增契约 ==')
  const chkTool = tools.get('codesys-edit-check')
  const modes = chkTool?.parameters?.properties?.mode?.enum || []
  if (!['container', 'full', 'static'].every((m) => modes.includes(m))) fail('codesys-edit-check 缺 mode 三档参数')
  else if (!chkTool.parameters.properties.orig || !chkTool.parameters.properties.only) fail('codesys-edit-check 缺 orig / only 参数')
  else if (JSON.stringify(chkTool.parameters.required) !== JSON.stringify(['file'])) fail('codesys-edit-check required 应只含 file（baseline 按 mode 校验）')
  else pass('codesys-edit-check mode / orig / only 参数契约')
  if (chkTool?.parameters?.properties?.decoded?.type !== 'string') fail('codesys-edit-check 缺 decoded 参数')
  const ctxTool = tools.get('plc-context')
  if (!ctxTool) fail('缺 plc-context 工具')
  else if (JSON.stringify(ctxTool.parameters?.required || []) !== JSON.stringify(['file'])) fail('plc-context required 应只含 file')
  else pass('plc-context 工具注册与参数契约')
  const decTool = tools.get('plc-decode')
  if (decTool?.parameters?.properties?.reuse?.type !== 'boolean' || (decTool.parameters.required || []).includes('reuse')) fail('plc-decode 的 reuse 应为可省布尔参数')
  else pass('plc-decode reuse 可省参数契约')
  for (const name of ['smart-edit', 'dvp-edit', 'dpa-edit']) {
    const t = tools.get(name)
    if (!t?.parameters?.properties?.overwrite || t.parameters.properties.overwrite.type !== 'boolean') fail(`${name} 缺 overwrite 布尔参数`)
    else if ((t.parameters.required || []).includes('overwrite')) fail(`${name} 的 overwrite 不应为必填（默认可省）`)
    else pass(`${name} overwrite 可省参数契约`)
  }

  const skillMap = new Map()
  for (const factory of skillProviders) {
    const provider = await factory()
    for (const s of await provider.list()) skillMap.set(s.name, s)
  }
  for (const name of ['plc-decode-workflow', 'codesys-edit-workflow']) {
    if (skillMap.get(name)?.invocation?.modelInvocable !== true) fail(`${name} 应允许模型按需加载（modelInvocable=true）`)
    else pass(`${name} modelInvocable=true`)
  }
  const staticPy = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'codesys-tools', 'check_project.py'), 'utf8')
  if (!staticPy.includes('sys.exit(1 if (struct_field_issues')) fail('静态检查脚本缺非零退出码')
  else pass('静态检查脚本不过时退出码非 0')
}

console.log('== 装载 ==')
await apply(ctx)
checkPlugin()
checkRegistrations()
await checkContracts()
console.log('== 浏览器半边 ==')
checkClient()
console.log('== 依赖 ==')
checkPython()
console.log('== 错误路径 ==')
await checkBadFile()
console.log('== 打开探测结果路径 ==')
await checkOpenProbe()
rmSync(process.env.DSH_OPENCHECK_DIR, { recursive: true, force: true })

const fileArg = process.argv[2]
if (fileArg) {
  console.log('== 端到端解码 ==')
  await checkDecode(fileArg)
} else {
  console.log('== 端到端解码：跳过（未给工程文件路径）==')
}

console.log(failed ? `\n失败 ${failed} 项` : '\n全部通过')
process.exit(failed ? 1 : 0)
