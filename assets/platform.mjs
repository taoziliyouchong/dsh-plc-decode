/**
 * 工程文件后缀 → 归档里的平台层目录名。
 *
 * 工作区约定：解码产物统一收在「解码归档」根下，根下按平台分一层，
 * 平台层里再放工程——解码工具与右侧栏面板都从这里取层名，两处不各算各的。
 */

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
