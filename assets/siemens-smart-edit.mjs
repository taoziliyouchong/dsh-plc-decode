// 西门子 .smart 直改 —— 把已验证的文件级编辑资产注册成插件工具 smart-edit。
// 这一层只做参数校验、动作分发与结果说明；二进制写入、拒写条件、回读校验全在同目录 siemens-smart/ 的通用实现里。
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { patchSmartComment } from './siemens-smart/smart-comment-patch.mjs'
import { addVarLabel } from './siemens-smart/smart-var-label-add.mjs'
import { editSmartNetwork } from './siemens-smart/smart-network-edit.mjs'
import { addSmartNetwork } from './siemens-smart/smart-network-add.mjs'

const OUTPUT_NOTE = '只写新文件，原件保留；已做解压回读与结构校验。本工具不启动任何软件，不生成编译 STL；软件实开验证用 plc-hidden-open（隐藏窗口），编译结果以软件为准。'

/** 校验输出路径：永不等于输入原件（含目录联接/符号链接指向同一文件）；已有输出默认拒写，overwrite=true 才覆盖。 */
export function checkEditOutput(inputAbs, outputRaw, overwrite, inputLabel = '输入') {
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

function checkFile(file, label) {
  if (!file || typeof file !== 'string') throw new Error(`缺少 ${label}：.smart 文件路径`)
  const abs = resolve(file)
  if (!existsSync(abs)) throw new Error(`${label}不存在: ${file}`)
  if (!/\.smart$/i.test(abs)) throw new Error(`${label}须为 .smart 文件: ${file}`)
  return abs
}

async function runSmartEdit(args) {
  const abs = checkFile(args.file, 'file')
  if (!args.output) throw new Error(`${args.action} 需要 output：新 .smart 文件路径，原件保留不动`)
  const out = checkEditOutput(abs, args.output, args.overwrite === true, '输入')
  let result, title
  switch (args.action) {
    case 'comment': {
      if (!Number.isInteger(args.slot) || args.slot < 9) throw new Error('comment 需要 slot：解压正文中空段落批注槽的偏移（整数，至少 9）')
      if (!args.text && !args.gbkHex) throw new Error('comment 需要 text：要写入的批注文本')
      result = patchSmartComment({ input: abs, output: out, slot: args.slot, text: args.text, gbkHex: args.gbkHex })
      title = '段落批注写入完成'
      break
    }
    case 'add-var-label': {
      if (!args.address) throw new Error('add-var-label 需要 address：VW 字地址，例如 VW100')
      if (!args.label) throw new Error('add-var-label 需要 label：变量标签文本')
      result = addVarLabel({ input: abs, output: out, address: args.address, label: args.label })
      title = '变量标签新增完成'
      break
    }
    case 'edit-network': {
      if (!args.pou) throw new Error('edit-network 需要 pou：POU 名')
      if (!Number.isInteger(args.network) || args.network < 1) throw new Error('edit-network 需要 network：界面网络序号（从 1 起）')
      const nc = args.insertNcContacts ?? [], lit = args.setLiterals ?? []
      if (!Array.isArray(nc) || !Array.isArray(lit) || (!nc.length && !lit.length)) throw new Error('edit-network 至少给一个 insertNcContacts 或 setLiterals 操作')
      result = editSmartNetwork({ input: abs, output: out, pou: args.pou, network: args.network, insertNcContacts: nc, setLiterals: lit })
      title = '程序段定点修改完成'
      break
    }
    case 'add-network': {
      if (!args.pou) throw new Error('add-network 需要 pou：POU 名')
      const hasRung = args.rung !== undefined && args.rung !== null
      if (hasRung && args.fromNetwork !== undefined) throw new Error('add-network 的 fromNetwork 与 rung 二选一：克隆已有网络或按描述新建单行 rung')
      if (hasRung) {
        result = addSmartNetwork({ input: abs, output: out, pou: args.pou, rung: args.rung })
        title = '自定义单行 rung 新增完成'
      } else {
        if (!Number.isInteger(args.fromNetwork) || args.fromNetwork < 1) throw new Error('add-network 需要 fromNetwork（从 1 起的源网络序号）或 rung 描述')
        result = addSmartNetwork({ input: abs, output: out, pou: args.pou, fromNetwork: args.fromNetwork })
        title = '程序段克隆新增完成'
      }
      break
    }
    default:
      throw new Error('action 只能是 comment／add-var-label／edit-network／add-network')
  }
  return { ok: true, text: `✅ ${title}\n${JSON.stringify(result, null, 2)}\n${OUTPUT_NOTE}` }
}

export function registerSmartEdit(ctx) {
  ctx.tools.register({
    name: 'smart-edit',
    description: '受控直改西门子 S7-200 SMART .smart 二进制，只读写文件，不启动或关闭任何软件。按 action 分发：comment 在指定空段落批注槽写 GBK 批注（slot 为解压正文偏移）；add-var-label 给未命名 VW 地址新增一个变量标签（单条，GBK 4 或 8 字节，工程无原生命名 VW 时用已证实属性尾并与工程原生记录交叉核对）；edit-network 在指定 POU 的指定 LAD 网络内把空水平连线改成串联常闭触点，或把指令盒的非负整数常量实参改成 0..4294967295，被改网络按未编译 LAD 形态写回；add-network 在 POU 末尾新增未编译网络：给 fromNetwork 克隆已有网络，或给 rung 按“1..8 个串联 NO/NC 触点 + 一个 SET/RESET 线圈（置位/复位个数1）”由工程自身原生单元模板合成单行梯形图，用于启保停等测试逻辑。触点与线圈操作数按工程自身编码写入：符号文本形态填已存在符号名，地址引用形态填直接位地址（I/Q/M/V/SM/T/C）。整数常量保留原有符号性、进制与位宽，超范围时按已观察到原生宽度加宽。永远 output≠file（含别名联接），原件保留；输出已有同名文件时须 overwrite=true 才覆盖（默认拒写）；写后自动解压回读、重解析并核对未改区域。不支持改已有符号、批量新增、删除触点或指令盒、多行并联手绘、生成编译 STL；软件实开验证用 plc-hidden-open（隐藏窗口）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['comment', 'add-var-label', 'edit-network', 'add-network'], description: '编辑动作：comment 段落批注；add-var-label 新增变量标签；edit-network 修改已有网络；add-network 克隆新增或按 rung 合成单行梯形图网络' },
        file: { type: 'string', description: '输入 .smart 路径，只读，不会被改写' },
        output: { type: 'string', description: '必填：输出 .smart 路径，必须不等于 file（含别名联接）；默认不覆盖已存在文件，建议写到新文件' },
        overwrite: { type: 'boolean', description: '可选：输出路径已有文件时是否允许覆盖，默认 false（已存在则拒写并提示）；首次写新文件无需设置。设 true 也只覆盖非原件的同名输出。' },
        slot: { type: 'integer', minimum: 9, description: 'comment 必填：解压正文中空段落批注槽的偏移。工具会校验槽前 7 字节记录头与两字节空长度，不是空槽就拒写' },
        text: { type: 'string', description: 'comment 必填：批注文本（Unicode，工具内置 GBK 编码并校验往返）' },
        gbkHex: { type: 'string', description: 'comment 可选：已编码的 GBK 十六进制；通常直接用 text 即可' },
        address: { type: 'string', description: 'add-var-label 必填：VW 字地址，如 VW100；该地址须尚未命名' },
        label: { type: 'string', description: 'add-var-label 必填：变量标签文本，当前只放行 GBK 4 字节或 8 字节' },
        pou: { type: 'string', description: 'edit-network／add-network 必填：POU 名，例如主程序或某个子程序名，按文件内名称精确匹配' },
        network: { type: 'integer', minimum: 1, description: 'edit-network 必填：网络序号，从 1 起，按该 POU 内顺序' },
        insertNcContacts: {
          type: 'array',
          description: 'edit-network 可选：串联常闭触点操作列表；每项把指定坐标的空水平连线单元替换成常闭触点。工程触点若是符号文本形态，symbol 填已存在的符号名；若是地址引用形态，symbol 填直接位地址',
          items: {
            type: 'object',
            properties: {
              row: { type: 'integer', minimum: 0, maximum: 31, description: '行号，从 0 起' },
              col: { type: 'integer', minimum: 0, maximum: 31, description: '列号，从 0 起' },
              symbol: { type: 'string', description: '符号文本形态填已存在的符号名；地址引用形态填直接位地址，如 I0.0、Q0.0、M10.0、V10.0、SM0.2、T32' },
            },
            required: ['row', 'col', 'symbol'], additionalProperties: false,
          },
        },
        setLiterals: {
          type: 'array',
          description: 'edit-network 可选：改整数常量实参列表',
          items: {
            type: 'object',
            properties: {
              row: { type: 'integer', minimum: 0, maximum: 31, description: '指令盒上半单元行号，从 0 起' },
              col: { type: 'integer', minimum: 0, maximum: 31, description: '指令盒上半单元列号，从 0 起' },
              argIndex: { type: 'integer', minimum: 0, description: '实参序号，从 0 起' },
              value: { type: 'integer', minimum: 0, maximum: 4294967295, description: '新的非负整数常量值；实际可写范围由目标实参的原生编码形态决定' },
            },
            required: ['row', 'col', 'argIndex', 'value'], additionalProperties: false,
          },
        },
        fromNetwork: { type: 'integer', minimum: 1, description: 'add-network 可选：同 POU 内被克隆的已有网络序号，从 1 起；与 rung 二选一' },
        rung: {
          type: 'object',
          description: 'add-network 可选：自定义单行 rung；与 fromNetwork 二选一。工具从输入工程取原生触点、线圈模板，只替换操作数并按原格式写未编译网络',
          properties: {
            contacts: {
              type: 'array', minItems: 1, maxItems: 8, description: '从左到右串联的触点列表',
              items: { type: 'object', properties: { kind: { type: 'string', enum: ['NO', 'NC'], description: 'NO 常开；NC 常闭' }, operand: { type: 'string', minLength: 1, description: '符号文本形态填已存在符号名；地址引用形态填直接位地址' } }, required: ['kind', 'operand'], additionalProperties: false },
            },
            coil: { type: 'object', description: '串在触点后的一个 SET（置位，相当于 S）或 RESET（复位，相当于 R）线圈，置位/复位个数固定 1', properties: { kind: { type: 'string', enum: ['SET', 'RESET'] }, operand: { type: 'string', minLength: 1, description: '线圈位地址或已存在符号名，按工程编码形态' } }, required: ['kind', 'operand'], additionalProperties: false },
          },
          required: ['contacts', 'coil'], additionalProperties: false,
        },
      },
      required: ['action', 'file', 'output'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      try { return await runSmartEdit(args) } catch (error) { return { ok: false, text: '错误：' + (error instanceof Error ? error.message : String(error)) } }
    },
  })
}
