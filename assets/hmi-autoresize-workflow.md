# hmi-autoresize-workflow —— 触摸屏控件“按文字自动调整大小”关闭（规范表与检查表）

要关闭触摸屏工程里“控件随文字/字体自动调整大小”的设置时加载。工具：`hmi-autoresize`（`action=scan` 只读统计；`action=apply` 先备份原件再原地关闭并回读复核）。

## 哪些格式有、存在哪

| 格式 | 开关 | 存放与默认 | 能不能改 |
|---|---|---|---|
| 台达 DIAScreen `.dpa` | Element 的 `AutoResizeByText`（1 开 / 0 关） | gzip 正文 XOR 0x64 后每个 `[Element]` 的键；`[Application]` 的 `AutoResizeByTextMode` 是工程默认值，不动 | 能：等长替换 |
| 西门子 WinCC flexible SMART `.hmismart` | 屏幕项的 `FitToLargest`（界面名“自动调整大小”，描述“根据文本自动调整大小”）；另有 `AutoSizing` 枚举：`AdaptBorder`=根据文本自动调整大小，`StretchPicture`=伸展图形，`None`=无 | `HmiScreenItemTable.ByteBlob`（仅父对象是画面、未删除的屏幕项）。`FitToLargest` 默认 True 的类型：TextField、DateTimeField；Button、Switch、IOField、SymbolicIOField、GraphicView、GraphicIOField 默认 False；**属性缺省时取默认值，不等于关** | 能：改用本地库 |
| 威纶通 EasyBuilder Pro `.emtp` | 同名“依文字自动调整宽高” | 工程本体加密 | 改不了，报不可改 |
| 繁易 FStudio `.fsprj`、欧姆龙 NB‑Designer `.nbp`、昆仑 MCGS `.mcp` | 没有该逐控件设置 | — | 不需要改 |

## 规范表（做的时候注意什么）

| 项 | 规定 |
|---|---|
| 只动目标开关 | 不改几何位置/大小、文字、地址、脚本；不删控件，不改其它属性 |
| 西门子改哪些记录 | 只改屏幕上的控件：`HmiScreenItemTable` 关联 `HmiBasicTable`，其父对象 `ObjTypeCode = 1687591545` 且 `Deleted = 0`；跳过原型库（`$#$+PrototypeFolder+$#$`）与无几何的 Visibility/非显示属性对象 |
| 西门子字段规则 | `FitToLargest` 已存在且为真 → 改假；TextField/DateTimeField 缺该项 → 显式补 `false`；其余类型缺少即为默认关，不补。`AutoSizing` 为 `AdaptBorder` → 改 `None`；`StretchPicture` 不是文字调整，保留 |
| 两套属性编码 | 老版：16 字节头前 2 字节是 `08 TypeInfo` 的偏移，偏移 23 处 int32 是属性条数；在 `08TypeInfo` 前插入条目时同步偏移、条数，长度不够按 256 字节倍数补零。新版：`DBTM` 魔数，用 WinCC 的 .NET 8 序列化（`TransformerBlobHandling.DeScrambleBlob/ScrambleBlob`），提供 `IHmiTypeInfoBase` 代理（哈希来自 `DatabaseTypesManager.Get11HashCode`）；不载入 net48 的 `Common.Utils.Serialization.Framework`（它与 `Common.Base` 有同名 `SimpleColor` 导致类型不一致） |
| 西门子改库流程 | 复制工程到临时目录 → 附加到 LocalDB（`FOR ATTACH_REBUILD_LOG`）→ 事务内 `UPDATE HmiScreenItemTable SET ByteBlob=@b WHERE Id=@id` → 回读再跑关闭逻辑确认零待改 → `sp_detach_db`（**不能用 DROP DATABASE，它会删掉工作副本**）→ 把临时 MDF 复制回原路径 |
| 台达改法 | 保留原 gzip 10 字节头；正文从 `[Application]` 起 XOR 0x64；只把 `AutoResizeByText=1` 换 `=0`（等长）；重压缩后核对解压正文只差这些替换、Element 数不变 |
| 原件备份 | `apply` 必须传 `backupDir`；按输入根下的相对路径备份原件，源目录不堆 .bak；备份成功才允许改原件 |
| 不可改的格式 | 不拿编译产物、备份或近似件顶替；.emtp 如实报不可改 |
| 特化剥离 | 工程名、路径、控件名、GUID、数量只留在当次工作区的清单里，不写进本规范或工具默认值 |

## 检查表（改完能不能打开）

| 检查 | 做法 | 通过判据 |
|---|---|---|
| 原件备份 | 备份文件存在且哈希等于改前原件 | 逐文件一致 |
| 回读零残留 | `apply` 结束后重读工程属性，再跑一次关闭逻辑 | 待改=0、错误=0、控件数不变 |
| 其余内容未动 | 对比原件与改后：控件清单与其余属性一致，只差目标开关 | 无其它差异 |
| 官方解码 | `hmi-decode` 解码改后文件（`.hmismart` 走数据库直读） | 解码成功，画面/元件/文本/变量计数与改前一致 |
| 软件实开 | `hmi-hidden-open` 在隐藏桌面打开改后设计文件 | 返回通过；软件已运行、需要 UAC 或找不到软件时报“未完成”，不冒充通过 |
| 旧版本转换提示 | WinCC 打开低版本 `.hmismart` 会弹“前版本转换，自动保存为当前格式”确认框；隐藏实开不模拟点击 | 停在转换确认框按“未完成”记，不当作改坏；需人工确认转换后再验 |
| 失败处置 | 任一文件复核失败：该文件不交付；已改坏的从备份回滚 | 原件与清单状态可恢复 |
