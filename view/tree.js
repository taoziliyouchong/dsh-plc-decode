/**
 * 工程树：把解码件里的对象树、任务挂载清单与 POU 类型读成客户端要的分组树。
 *
 * 数据都来自解码产物（只读）：
 * - `项目树.md`：对象父子关系；
 * - `工程内容报告.md`：Task Configuration 下每个任务的「挂载程序」清单；
 * - `pous\*.txt`：文件头给 POU 类型（PROGRAM / FUNCTION_BLOCK / FUNCTION）。
 * 解码件里没有的关系不编：没有项目树就返回 undefined，客户端退回平铺。
 */
import { join } from 'node:path'
import { readText } from './lad.js'

/** 对象树文件名。 */
const TREE_NAME = '项目树.md'

/**
 * 对象名 → POU 文件名（导出时空格换成下划线）。
 * @param {string} name - 对象名。
 * @returns {string} 单元名。
 */
function unitOf(name) {
  return String(name).replace(/ /g, '_')
}

/**
 * 解析项目树.md：每行 `- 名称`，缩进两级一层。
 * @param {string} md - 文件全文。
 * @returns {object[]} 根节点数组，每项 `{ name, children }`。
 */
function parseObjectTree(md) {
  const root = { name: '', children: [] }
  const stack = [{ node: root, depth: -1 }]
  for (const line of md.split(/\r?\n/)) {
    const m = /^(\s*)- (.+)$/.exec(line)
    if (m === null) continue
    const depth = Math.floor(m[1].length / 2)
    const node = { name: m[2].trim(), children: [] }
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop()
    stack[stack.length - 1].node.children.push(node)
    stack.push({ node, depth })
  }
  return root.children
}

/**
 * POU 类型标记，照软件显示（PRG / FB / FUN）；其它对象返回空串。
 * @param {Map<string, { lines: string[] }> | undefined} pous - POU 源码表。
 * @param {string | null} unit - 单元名。
 * @returns {string} 类型标记。
 */
function pouKind(pous, unit) {
  if (unit === null || pous === undefined) return ''
  const file = pous.get(unit)
  if (file === undefined) return ''
  for (const line of file.lines.slice(0, 10)) {
    if (/^PROGRAM\b/.test(line)) return 'PRG'
    if (/^FUNCTION_BLOCK\b/.test(line)) return 'FB'
    if (/^FUNCTION\b/.test(line)) return 'FUN'
  }
  return ''
}

/**
 * 在对象树里按名字找节点（深度优先，取第一个）。
 * @param {object[]} nodes - 节点数组。
 * @param {string} name - 对象名。
 * @returns {object | undefined} 节点。
 */
function findObject(nodes, name) {
  for (const node of nodes) {
    if (node.name === name) return node
    const hit = findObject(node.children, name)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * 全局变量表对象：正文里出现 VAR_GLOBAL（GVL、持久变量清单都算）。
 * @param {Map<string, { lines: string[] }> | undefined} pous - POU 源码表。
 * @param {string | null} unit - 单元名。
 * @returns {boolean} 是否变量表。
 */
function isVarList(pous, unit) {
  if (unit === null || pous === undefined) return false
  const file = pous.get(unit)
  if (file === undefined) return false
  for (const line of file.lines.slice(0, 12)) {
    if (/^\s*VAR_GLOBAL\b/.test(line)) return true
    if (/^\s*(PROGRAM|FUNCTION_BLOCK|FUNCTION|TYPE|INTERFACE)\b/.test(line)) return false
  }
  return false
}

/**
 * 把全局变量表收成一组，与任务、文件夹同级；组放在最后一个用户容器之后。
 * @param {object[]} nodes - Application 的直接子节点。
 * @param {Map<string, { lines: string[] }> | undefined} pous - POU 源码表。
 * @returns {object[]} 收好组的子节点。
 */
function withVarGroup(nodes, pous) {
  const vars = []
  const rest = []
  for (const node of nodes) {
    if (isVarList(pous, node.unit)) vars.push(node)
    else rest.push(node)
  }
  if (vars.length === 0) return nodes
  const group = { name: '变量表', unit: null, kind: 'vars', children: vars }
  // 系统/默认对象虽然带子节点，但排在对象之后，不能当「容器组末尾」的锚点。
  const system = new Set(['Task Configuration', 'PersistentVars', '库管理器', 'PLC_PRG', 'Trace'])
  let insertAt = -1
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index].children.length > 0 && !system.has(rest[index].name)) insertAt = index
  }
  return insertAt < 0
    ? [group, ...rest]
    : [...rest.slice(0, insertAt + 1), group, ...rest.slice(insertAt + 1)]
}

/**
 * 建工程树。
 * @param {string} run - 当前解码产物目录。
 * @param {object[]} units - 单元骨架（`projectUnits` 的结果）。
 * @param {object | undefined} program - `readProgram` 结果（取 POU 类型）。
 * @returns {object[] | undefined} 根分组数组；没有项目树返回 undefined。
 */
export function projectTree(run, units, program) {
  const md = readText(join(run, TREE_NAME))
  if (md === undefined) return undefined
  const objects = parseObjectTree(md)
  const application = findObject(objects, 'Application')
  if (application === undefined) return undefined
  const device = findObject(objects, 'Device')
  const unitNames = new Set(units.map(unit => unit.name))
  const pous = program === undefined ? undefined : program.pous

  /**
   * 对象节点 → 树节点；单元名对上才可点。
   * @param {object} object - 对象树节点。
   * @returns {object} 树节点。
   */
  const toNode = (object) => {
    const unit = unitOf(object.name)
    const known = unitNames.has(unit) ? unit : null
    return {
      name: object.name,
      unit: known,
      kind: pouKind(pous, known),
      children: object.children.map(toNode),
    }
  }

  // 只画对象树：任务调用的程序本来就在对象树里各自的容器下（LeadSys 把任务做成对象），
  // 再按任务配置补一份会与对象那份重复。
  const applicationNode = {
    name: 'Application',
    unit: null,
    kind: '',
    children: withVarGroup(application.children.map(toNode), pous),
  }
  const deviceChildren = device === undefined
    ? []
    : device.children
      .filter(object => object.name !== 'Plc Logic')
      .map(toNode)
  return deviceChildren.length > 0
    ? [applicationNode, { name: 'Device', unit: null, kind: '', children: deviceChildren }]
    : [applicationNode]
}
