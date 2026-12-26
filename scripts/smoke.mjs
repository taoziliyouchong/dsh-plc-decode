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

import { apply, inject, name as pluginName } from '../index.js'

const EXPECTED_TOOLS = 34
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
  // 改程序六个工具必须全在：规范搬了、工具没注册等于白搬。
  const EDIT_TOOLS = ['codesys-edit-check', 'codesys-libs', 'codesys-open-check', 'dpa-edit', 'dvp-edit', 'smart-edit']
  for (const name of EDIT_TOOLS) {
    if (!tools.has(name)) fail(`缺改程序工具 ${name}`)
  }
  if (!commands.has('dvp-edit-check')) fail('缺改后命令 dvp-edit-check')

  // SMART 原生出图接线：smart-lad 切到原生模块，不再退回旧平铺脚本
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const nativeMod = join(pkgRoot, 'assets', 'smart-native-lad.mjs')
  if (!existsSync(nativeMod)) fail('缺 assets/smart-native-lad.mjs')
  else pass('assets/smart-native-lad.mjs 存在')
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

console.log('== 装载 ==')
await apply(ctx)
checkPlugin()
checkRegistrations()
console.log('== 浏览器半边 ==')
checkClient()
console.log('== 依赖 ==')
checkPython()
console.log('== 错误路径 ==')
await checkBadFile()

const fileArg = process.argv[2]
if (fileArg) {
  console.log('== 端到端解码 ==')
  await checkDecode(fileArg)
} else {
  console.log('== 端到端解码：跳过（未给工程文件路径）==')
}

console.log(failed ? `\n失败 ${failed} 项` : '\n全部通过')
process.exit(failed ? 1 : 0)
