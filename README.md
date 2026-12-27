# dsh-plc-decode

<img src="assets/icon-180.png" width="96" align="right" alt="dsh-plc-decode">

**中文** | [English](README.en.md)

在 DSH 里解码 CoDeSys、台达 DVP、西门子 S7-200 SMART、欧姆龙 CX-Programmer 的 PLC 工程与常见触摸屏工程，产出可读代码、文字梯形图、语义索引与结构化表，并提供受控修改、改后体检、软件隐藏实开验证与侧栏程序速览。

**三个解码程序现在都能部分改**——都只写新文件，原件保留：

- **CoDeSys / LeadSysStudio `.project`（程序与变量）**：按格式直接改文本行、删声明、调记录、同步任务调用项、三处同步清持久变量；给已有 PROGRAM 新增动作对象（Action）；批量解析、比较、排序 PLC 地址。随包给规范 `codesys-edit-workflow` 与参考实现（`quick_edit.py`、`st_edit.py`、`add_action.py`、`persistent_clean.py`、`addr_compare.py`），改后静态体检，也能用本机 LeadSys Studio 实开验证工程并登记可打开标记。
- **台达 WPLSoft `.dvp`（设备批注、等长记录、模板或指令级新增网络）**：工具 `dvp-edit` 改 GBK 设备批注（变量名、注释），按精确命中数等长替换程序格子里的 5 字节记录（同型寄存器、位、常数换址），按本工程同构行模板新增一条网络，或用 `add-rung` 给触点＋OUT 线圈显示地址自动生成 5 字节记录并按步数插入；`address` 按软件显示格式校验 X/Y 八进制地址；改后 `check` 核对结构、逐行步数与变更范围。
- **西门子 S7-200 SMART `.smart`（变量标签、批注、LAD 程序段）**：工具 `smart-edit` 四类受控动作——写段落批注、给未命名 VW 新增变量标签、改已有 LAD 网络（插入串联常闭触点、改整数常量实参）、在 POU 末尾新增程序段（克隆已有网络，或按原生模板合成单行「串联触点 ＋ SET/RESET 线圈」rung）；写后自动解压回读、重解析并核对未改区域。

另外，台达 DIAScreen `.dpa` 的已有控件变量地址可用 `dpa-edit` 改到新文件并做地址体检；触摸屏控件“按文字自动调整大小”可用 `hmi-autoresize` 关闭；触摸屏文本也能改：`fstudio-edit`／`wincc-edit`／`ebpro-edit` 分别处理 FStudio 元件文字与文本库表、WinCC 项目文本导出表与 EBpro `.lbl` 文字标签库（见「改程序（修改侧）」）。同一插件行也承接触摸屏（HMI）工程解码：画面、控件、变量与地址，威纶通 EasyBuilder Pro 读编译产物解出画面、文字对象、报警事件与文字库，台达 DIAScreen 工程解出画面、元件、地址、文字、图片库与内嵌 SQLite 库。

**默认只读，修改受控**：解码、对比、体检都不改动原文件；程序直改、`.dpa` 地址直改与触摸屏文本回写都只用文件级读写，不启动、不关闭任何工程软件；输出默认写到新文件、原件保留（EBpro 文字标签库就地写回须显式开启并自动留 `.bak`）。规则、判据、参考实现与专用工具随包提供，改什么由你决定——改前自留备份，改完体检，软件实开验证默认走隐藏窗口（`plc-hidden-open` / `hmi-hidden-open` / `codesys-open-check`），编译与行为正确仍由人确认。无头（`--noUI`）脚本接口只用于读取诊断；未开放的改动不做承诺（见「已知边界」）。

**不打扰用户操作**：AI 与程序交互默认走隐藏窗口——软件实开验证在独立隐藏桌面打开临时副本，不切桌面、不抢焦点、不模拟键鼠、不读写剪贴板；同软件已运行时拒开，只操作自己启动的窗口与进程，只读临时副本。用户特别申明可见时才可见。入口：`plc-hidden-open`、`hmi-hidden-open`（技能 `hidden-open-workflow`）。

## 支持的工程文件

| 文件头 | 格式 | 解码方式 |
|---|---|---|
| `50 4B 03 04`（ZIP） | CoDeSys V3.5 / LeadSysStudio `.project`（含雷赛） | 自带 Python 脚本：解包 → 字符串表 → 逐对象恢复 POU ST 源码 → 语义索引 |
| `57 01 01 00` | 台达 WPLSoft / ISPSoft `.dvp` | 自带 Python 脚本：文件结构 / 段落注释 / 设备注释 / 指令表反汇编 → 语义索引 |
| `53 48 33 00`（SH3） | 西门子 S7-200 SMART `.smart` 工程 | 内嵌 Node 解码器：块 / 指令记录 / 操作数 / 用户与系统符号表 → 语义索引 |
| `44 45 4D 00`（DEM） | 西门子 S7-200 SMART `.smartlib` 库 | 内嵌 Node 解码器：库变量与注释流 |
| 文本首行 `CXProgVer:="…"` 且带 `ResourceCount:=`；或 PKWARE DCL 头（首字节 0/1、次字节 4/5/6）解出同种文本 | 欧姆龙 CX-Programmer `.cxp` / `.cxt` | 内嵌 Node 解码器：PKWARE DCL 解压 + 原生文本解析 → 报告 / 速读 / 变量表 / 指令表 / 助记符参考 / 语义索引 / 记录 |

> 雷赛（Leadshine）用 LeadSysStudio 保存的 `.project` 与 CoDeSys 同格式，走同一条解码链：ST 源码导出到 `pous/<POU>.txt`，可用 `/codesys-check` 做等价编译校验（结构体成员、数组下标、调用存在性、地址唯一、未声明符号）。

欧姆龙分支为纯 Node 实现，不依赖 Python：`.cxp` 是 PKWARE DCL（implode）压缩流，解压得到 CX-Programmer 原生文本工程（首行 `CXProgVer:="1.x"`）；`.cxt` 是未压缩的同种文本。逐梯级照录原文助记符（`@` 上升、`%` 下降前缀原样保留），变量表补注释；系统密码值不输出、解压文本副本中遮蔽。源变量表里同一地址若有多条注释记录，`变量表.tsv` 逐行照录，操作数与报告中的注释按原文顺序全部保留（不同注释用「／」分隔），报告第三节列出这些地址。不还原梯形图图形或串并联画法，不做指令语义推断，不改动原件。助记符参考表随包离线保存（`assets/omron/ref/`），解码时按现役词表核对每个助记符的词汇归属，旧 SYSWIN 表仅作兼容参考；查询可在插件安装目录下运行 `node assets/omron/instruction-ref.mjs stats | lookup <助记符...> | list [前缀]`（在其他工作目录执行时请把脚本路径换成绝对路径）。

### 触摸屏（HMI）工程

| 文件 | 品牌 | 解出 |
|---|---|---|
| `.hmismart` | 西门子 WinCC flexible SMART（Smart Line 屏） | 数据库直读：画面 / 元件 / 文本（带画面归属）/ 变量，以及元件变量绑定、事件脚本引用、报警引用、作业调度引用；本机没有 LocalDB 时退回二进制扫描，只出对象名与无归属文本；旁系 `{{GUID}}.data` 可补变量名、控件名、绑定候选、类型表 |
| `.fsprj` 或含 `HMI\Frame` 的目录 | 繁易 FStudio / Flexem | 画面 / 控件 / 控件地址（读 `HMI\System\fs2.s3db` 与 `Bin\fshmi.bin`） |
| `.nbp` | 欧姆龙 NB-Designer | 画面 / 控件 / 地址（XML 直读） |
| `.mcp` / `.mcgs` | 昆仑通态 MCGS / LSTP Studio | 画面 / 变量 / 报警 / 策略（Access 库） |
| `.emtp` / `.exob` | 威纶通 EasyBuilder Pro | 画面 / 文字对象 / 报警事件 / 文字库（`.emtp` 本体加密，读同工程的编译产物 `.exob`） |
| `.dpa` | 台达 DIAScreen | 画面 / 元件 / 状态 / 地址绑定 / 文字 / 图片库 / 内嵌 SQLite 库（容器 = BMP 缩略图 + gzip，正文是异或后的 INI） |

## 安装

前提：

- DSH 桌面端（插件运行在 DSH 内，Node 版本跟随 DSH）；
- 解码与修改 `.project` / `.dvp` 依赖 Python 3.9+（只用标准库，无需 pip 安装）：优先用插件配置 `python` 或环境变量 `PLCDECODE_PYTHON` / `DSH_PYTHON`，否则自动使用 DSH 内置运行时，再退到 `py -3` 与 `PATH` 中的 `python`；
- 解码 `.smart` / `.smartlib` 不需要 Python；
- `.hmismart` 数据库直读需要本机有 SQL Server LocalDB（WinCC flexible SMART 自带 `WINCCFLEX2022` 实例，没有时试 `MSSQLLocalDB`；都没有就退回二进制扫描）；
- 生成「画面｜文本」Excel 需要 Python 的 `openpyxl`；
- 触摸屏文本修改工具需要 Python 3.9+ 与 `openpyxl`；`.xls` 文件另需 `xlrd`／`xlwt`，WinCC `.xls` 读写可能还需本机 Excel 或 LibreOffice Kit（环境变量 `WINCC_LO_KIT`／`WINCC_LO_NODE` 指定 cli.js 与 node）；
- 要求 DSH >= 0.3.0-rc.2。

从 GitHub 安装：

```sh
dsh plugin --profile web add github:taoziliyouchong/dsh-plc-decode
```

装完重启 DSH。本插件没有 npm 运行时依赖。

## 使用

### 工具（模型自动调用）

| 工具 | 用途 |
|---|---|
| `plc-decode` | 统一入口：按文件头/内容识别多格式并分发解码（含欧姆龙 `.cxp`/`.cxt`），参数 `file` + 可选 `outDir`；解码后出语义索引、速读件与侧栏速览 |
| `smart-pou-structure` | 某子程序的内部结构：接口参数（L 区地址 + 类型）、盒级指令链、调用点实参 |
| `smart-lad` | 连线还原：读 `.smart` 原生 LAD 单元，按块、按原生网络号出文字梯形图（串/并联/多分支、常开/常闭/边沿、线圈、比较与盒实参）；未校验网络明示不画 |
| `smart-opcal` | 比较指令语法核对：拿同一工程导出的 STL 逐条比对解码器按语法算出的比较助记符 |
| `smart-ladder-elements` | 原生 LAD 读/写判定：某地址（可一批）在原生已校验块里的读、写与未判落点（触点／线圈／指令盒 OUT；指针型输入与对不上的库调用记未判），并附未校验块的编译记录出现线索 |
| `smart-net-trace` | 网络级轨迹：给偏移区间，按顺序列出触点 / 写元件 / 指令盒 / 常数 |
| `smart-box-pins` | 盒级引脚表：库调用盒（MBUS_CTRL、MBUS_MSG、TON、CTU、MOV_* 等）的「引脚名 = 实参」 |
| `smart-pin-dump` | 字节级定位：某地址的全部出现位置，或某偏移区间内的操作数记录 |
| `smart-var-usage` | 变量使用体检：某地址的全部引用点、共用字节的其它地址形式、写入点判定 |
| `smart-free-space` | 地址占用与空闲段：加功能前选新地址（有符号名的、预留坑都不动） |
| `smart-conflict` | 地址冲突体检：重叠冲突（真冲突 / 疑似 / 仅登记）+ 连续空间被切碎 |
| `smart-diff-project` | SMART 新旧工程对比：默认语义化摘要（块内指令增删、块增删、符号表新增/移除/改名、顺序与偏移噪音）；`full=true` 输出原块清单/调用链/I-O/符号表完整报告 |
| `smart-trace` | 西门子 S7-200 SMART 输出点条件追溯（第一版，只读，LAD 结构）：给 `.smart` 或已解码目录与地址/符号，列写入点、原生 LAD 网络拓扑、引用符号（递归展开）、HMI/外部参数符号、TON/CTU/R_TRIG 等时序指令与未解析项；支持 `format=json`；库块内部/间接寻址/未校验块不展开 |
| `smart-scan-check` | 西门子 S7-200 SMART 简化版读写审计（第一版，只读）：按主程序→CALL→子程序/中断近似执行顺序，报同周期多写、读先于写、边沿/状态/T-C 多处改写、外部（屏/触摸/HMI/通信）写与程序写同址、只写不读/只读不写；无 Task Configuration 多任务（不做跨任务共享）；支持 `format=json` |
| `codesys-diff-project` | CoDeSys 新旧工程对比：默认语义化摘要（声明按名称对齐的新增／删除／地址／类型／初值／注释变化、逻辑语句增删、纯顺序变化与噪音计数）；`full=true` 仍输出原行级完整报告 |
| `plc-trace` | CoDeSys ST 第一版输出点条件追溯（只读）：给符号或地址，列出写入点与 IF/ELSIF/ELSE 条件树、递归引用符号、HMI 外部参数、DBON/TON/边沿等状态时序实例与未解析项；支持 `format=json`，库内部／间接寻址不展开 |
| `plc-scan-check` | CoDeSys ST 第一版任务顺序与读写审计（只读）：按任务挂载与调用关系近似执行顺序，报同周期多写、读先于写、跨任务共享、边沿／状态变量多处改写、外部写与程序写同址、只写不读／只读不写，并单列 HMI 外部参数；支持 `format=json`，不替代编译与实开 |
| `hmi-decode` | 触摸屏统一入口：按文件识别 `.hmismart` / `.fsprj` / `.nbp` / `.mcp` / `.emtp` / `.exob` / `.dpa` 并解码（`.hmismart` 走数据库直读） |
| `hmi-diff-project` | 新旧 `.hmismart` 对比：起始画面、画面表、画面名、配套文件 |
| `ebpro-decode` | 威纶通 EasyBuilder Pro：从编译产物 `.exob` 解画面 / 文字对象 / 报警事件 / 文字库 |
| `fstudio-edit` | 繁易 FStudio 触摸屏文本：`scan` 扫工程元件文字；`make` 出中英对照表与文本库导入表；`retag` 把已导出 TextLib 文本库表的目标语种列换成指定语言；只读 `.fsprj`，产物为新表或新文件 |
| `wincc-edit` | 西门子 WinCC flexible/SMART 项目文本导出表：`scan` 分型出待译清单；`apply` 按映射写回目标语言列（产出可导回 `.xls`）；`check` 对照原件自检；`tw` 简转繁（台湾）。改的是 Screens／Others／Messages 导出表，不是 `.hmismart` 本体 |
| `ebpro-edit` | 威纶通 EBpro 文字标签库 `.lbl`：`scan` 列现状；`apply` 按 TSV 映射写回目标语言槽（默认只补未译／中文残留；改已译错译须 `overwrite=true`；`inplace=true` 就地写回并自动留 `.bak`）；`check` 对照原件做结构自检。只改 `.lbl`，不改 `.emtp` 本体 |
| `ladder-auto` | 自动出梯形图：直接读 `.smart` 原生 LAD 单元按真实行列与竖线生成文字梯形图（`block`、原生 `net`）；未校验网络明示不画 |
| `ladder-dvp` | 台达 `.dvp` 工程 → 文字梯形图，可只出某几行 |
| `ladder-from-stl` | 语句表（STL）→ 文字梯形图 + 每个网络的机械讲解 |
| `ladder-render` | 把网络描述（spec JSON）渲染成固定版式的文字梯形图 |
| `dvp-structure` | 台达 `.dvp` 程序结构：几段、每段起首指令、条件/输出/指令条数 |
| `dvp-nets` | 某段（或全部）的逐条指令，带序号 |
| `dvp-device-usage` | 某器件（`M100` / `D200` / `T0`）在第几段第几条指令出现 |
| `dvp-free-space` | 器件占用与连续空闲段：加功能该用哪个地址 |
| `dvp-diff` | 新旧两个 `.dvp` 差在哪：段数、指令数、首个不同指令 |
| `smart-edit` | 西门子 S7-200 SMART `.smart` 受控直改（只写新文件，不启动软件）：`comment` 写段落批注；`add-var-label` 给未命名 VW 新增一个变量标签；`edit-network` 把指定 LAD 网络空水平连线改成串联常闭触点、或改指令盒非负整数常量实参；`add-network` 克隆同 POU 已有网络到末尾，或按 `rung` 用工程原生模板合成单行串联触点＋SET/RESET 线圈；写后解压回读、重解析并核对未改区；输出已有同名文件默认拒写，须传 `overwrite=true` 才覆盖同名输出（原件永不改） |
| `codesys-edit-check` | 改后体检与静态校验：`mode=container`（默认）与基线比 zip 条目序列、压缩方式与属性并核对 `openable` 标记；`mode=full` 跑全部改后检查项（可选 `orig`/`only`/`decoded`）；`mode=static` 做等价编译静态校验（结构体/调用/地址唯一/数组越界/未声明符号，不过时非零退出） |
| `plc-context` | 按对象/块/网络/地址/符号/任务取局部上下文：内部调用插件自带 `*_context.py`，自动解析脚本绝对路径与 Python 解释器；`file` 给工程文件时归档新鲜则复用、过期自动解码，也可直接给已解码目录；不带筛选条件给索引地图，`maxLines` 限量截断，`action=check` 核对索引一致性 |

| `codesys-libs` | 只读检查库能否加载：把工程复制到临时目录，让编辑器无界面只打开／关闭临时副本，列出「不能打开库」的原文；打不开或脚本没走完时报「库检查未完成」，不判通过（编译前先知道缺哪些库） |
| `codesys-open-check` | 软件实开检查：复制到临时目录，用编辑器无界面只打开／关闭临时副本，回答「软件能不能加载」；真实打开通过时按当前文件内容 SHA-256 登记 openable=true；打不开时给出失败原文与原因分类，脚本没走完时报最后阶段与编辑器输出，并撤销同内容标记（改完必跑） |
| `plc-hidden-open` | PLC 工程软件实开验证（隐藏窗口/无界面）：把工程复制到临时目录，在独立 Win32 隐藏桌面启动软件打开副本——台达 `.dvp`→WPLSoft、西门子 `.smart`→STEP 7-Micro/WIN SMART、欧姆龙 `.cxp`/`.cxt`→CX-Programmer，窗口不进入用户桌面、不抢焦点、不控制用户桌面（不切桌面、不模拟键鼠、不读写剪贴板），同软件已在运行时拒开；雷赛 `.project`→LeadSys Studio `--noUI` 无界面打开，打不开时返回失败原文、分类与编辑器输出末尾，给 `orig` 时复跑原件区分「环境阻断」与「改动导致」。返回是否打开通过、主窗口标题、错误弹窗与窗口截图路径；只读临时副本，不改原件 |
| `hmi-hidden-open` | 触摸屏工程软件实开验证（隐藏窗口）：把工程或工程目录复制到临时目录，在独立 Win32 隐藏桌面启动对应组态软件打开临时副本——WinCC flexible SMART（.hmismart）、FStudio（.fsprj）、EasyBuilder Pro（.emtp）、NB-Designer（.nbp）、McgsPro/LSTP（.mcp/.mcgs）、DIAScreen（.dpa），窗口不进入用户桌面、不抢焦点、不控制用户桌面（不切桌面、不模拟键鼠、不读写剪贴板），同软件已在运行时拒开；返回是否打开通过、主窗口标题、错误窗口与截图路径。只读临时副本，不改原件；找不到软件或需要管理员权限（UAC）时如实报未通过，不冒充通过 |
| `dpa-edit` | 台达 DIAScreen `.dpa` 控件变量地址直改（纯二进制，不启动软件）：`list` 只读列画面／元件／现有地址字段，`set` 只改指定元件已有的读写地址字段并写到新文件（不能等于原件；同名输出已存在默认拒写，须 `overwrite=true` 才覆盖），`check` 对照原件复核容器、长度、gzip 与变动范围 |
| `hmi-autoresize` | 关闭触摸屏工程控件的“按文字/字体自动调整大小”设置（同名异名一起关）：台达 `.dpa` 把每个元件 `AutoResizeByText` 置 0；西门子 `.hmismart` 把屏幕项 `FitToLargest` 置 false（TextField／DateTimeField 缺项补写，因默认开）、`AutoSizing=AdaptBorder` 改 `None`。`scan` 只读统计，`apply` 先备份原件到 `backupDir` 再原地关闭并逐文件回读复核；威纶通 `.emtp` 加密改不了、FStudio/NB/MCGS 无该逐控件设置，会如实说明 |
| `dvp-edit` | 台达 WPLSoft `.dvp` 受控直改（实验性，不启动软件，输出新文件、原件保留；同名输出已存在默认拒写，须 `overwrite=true` 才覆盖）：`list` 只读定位头部已用格子字节数／列数／行表／Device Comment，`rows` 列出各行起始列／列数／起始步号（1 起），`address` 校验显示地址并换算内部值（X/Y 八进制，拒收 8/9；Y10↔8），`set-comment` 只改 GBK 明文设备批注，`patch-records` 按精确命中数等长换格，`add-network` 按同构行模板新增一条网络（更新行表步号与头部已用格子字节数，可在新行内换格、同时写批注），`add-rung` 用位触点（LD/LDI/AND/ANI，M/X/Y/T）或边沿触点（LDP/ANDP/LDF/ANDF）＋OUT/SET/RST 线圈（M/Y）显示地址自动生成 5 字节记录并按步数插入（步长权重：位触点/OUT=1、边沿=2、SET/RST=4；支持 `dryRun` 与批注），`check` 对照基线核对结构、逐行步数与变更范围；能否打开／编译要人用 WPLSoft 实开确认 |
| `dvp-signal-map` | 台达 DVP 只读信号地图（第一版）：从 `.dvp` 或已解码目录提取编码器比较窗口（C 计数器比较→M 位）、DBON 工位取位、公共条件位、HMI/设定候选、空闲 Y/M/D 样例与可选条件组合（如 自动＋编码器窗＋工位取位→空闲 Y）；文本带来源段/行；支持 `format=json`；不读 HMI 工程，比较方向与工艺语义需人工确认 |

主解码工具 `plc-decode` 可选参数 `reuse`：不设（默认 `false`）时照常完整重新解码；设 `true` 且默认归档里同一源路径、大小与修改时间未变的完整产物还在时直接复用。归档目录平时名字不变，仅在目录名过长（超 60 字）或目录内来源记录明确属于另一个工程路径时才加稳定后缀区分。右侧栏点解码与主工具共用同一套归档目录规则并在解码后写入来源记录，侧栏解出的产物同样可被 `reuse` 与 `plc-context` 直接复用。

**软件交互默认**：AI 与程序交互一律走隐藏且不主动影响用户操作（独立隐藏桌面／无界面），不控制用户桌面（不切桌面、不模拟键鼠、不读写剪贴板），除非用户特别申明；实开验证入口为 `plc-hidden-open`（PLC）与 `hmi-hidden-open`（触摸屏）。

### 斜杠命令（人直接执行）

| 命令 | 用途 |
|---|---|
| `/plc-decode <文件> [输出目录]` | 统一解码入口 |
| `/plc-archive` | 查看当前生效的解码归档根目录、默认落点与改配置的方法 |
| `/codesys-read <工程>` | 解码 `.project`（ST 源码 + 报告）或 `.dvp`（解码报告） |
| `/dvp-read <工程>` | 台达 DVP 结构与指令表报告 |
| `/smart-read <.smart/.smartlib> [输出目录]` | SMART 工程 / 库解码 |
| `/codesys-check <工程>` | 解码 `.project` 后做等价编译静态校验（结构体 / 调用 / 地址唯一 / 未声明符号） |
| `/codesys-verify <改后工程> [原件]` | 静态体检：记录容器结构、对象成对、任务调用项、持久变量三处、空 VAR 段、新增对象写法；给原件时再比对变量集合与新增对象是否由软件自己写出（`.dvp` 暂不支持） |
| `/dvp-edit-check <改后.dvp> <基线.dvp>` | 台达 `.dvp` 改后静态复核：对照基线检查头部已用格子字节数、行表不变量、逐行步数（新增/改动行与未变行比对）、变更范围与 Device Comment 文本；不代替 WPLSoft 实开编译 |
| `/codesys-diff <旧> <新> [--full]` | CoDeSys 新旧对比：默认语义化摘要，加 `--full` 输出原行级完整报告 |
| `/smart-diff <旧> <新> [--full]` | SMART 新旧对比：默认语义化摘要，加 `--full` 输出原完整报告 |
| `/smart-free-space <.smart>` | 地址占用与空闲段 |
| `/smart-conflict <.smart>` | 地址冲突体检 |
| `/smart-ladder <.smart> [地址]` | 原生 LAD 读/写判定 |
| `/smart-lad <.smart> [块名] [原生网络号]` | 连线还原（原生 LAD 文字梯形图） |
| `/smart-opcal <.smart> <导出.awl>` | 比较指令语法核对 |
| `/hmi-decode <.hmismart / .fsprj / .nbp / .mcp / .emtp / .exob / .dpa> [输出目录]` | 触摸屏工程解码 |
| `/hmi-diff <旧 .hmismart> <新 .hmismart>` | 触摸屏新旧对比 |
| `/ladder on\|off\|status` | 梯形图开关（默认关闭，立即生效） |
| `/ladder-auto <.smart> [块名] [原生网络号] [out.txt]` | 出 `.smart` 的原生 LAD 文字梯形图 |
| `/ladder-dvp <.dvp> [起行] [止行] [out.txt]` | 出 `.dvp` 的梯形图 |
| `/ladder-stl <stl.txt> [out.txt]` | 语句表 → 梯形图 + 讲解 |
| `/ladder-spec <spec.json> [out.txt]` | 渲染 spec JSON |
| `/plc-calibrate <格式> <字节或 cmd:XX> <名字> [备注]` | 把解不出的字节 / 功能码记进校准表，之后解码直接用这个名字 |

### 随包技能（点名加载）

| 技能 | 内容 |
|---|---|
| `plc-decode-workflow` | 解码总纲：先要导出件再啃字节、判定要配核对件、CoDeSys 两处易读错、新格式的通用流程；五类识别（含欧姆龙 CX-Programmer）与各格式判据及语义导航入口 |
| `smart-read-project-workflow` | `.smart` / `.smartlib` 的读取方法论：容器→块→指令→操作数→符号表、格式常量、引脚归属、读写判定、LAD 拓扑判读规则与边界 |
| `delta-dvp-workflow` | `.dvp` 的解读流程、指令编码速查、语义导航与上下文查询、已知边界 |
| `codesys-edit-workflow` | 直接改 `.project` 的方法：容器与记录容器格式、两条「先能还原才改」的判据、现成解析/重建实现、加动作对象与地址比较工具、改后体检与已知边界；含无头只读诊断、人在可见界面保存的边界 |
| `dpa-edit-workflow` | 台达 DIAScreen `.dpa` 直接改二进制控件变量地址的规则：容器与正文结构、可改字段边界、长度与 gzip 重编码、改后结构与改动范围检查 |
| `delta-dvp-edit-workflow` | 台达 WPLSoft `.dvp` 直接改文件的规则：格子图列与 5 字节格、头部已用格子字节数、行表列号与步号、GBK 设备批注、受控的等长换址／批注／模板或指令级新增网络、X-Y 八进制地址换算、改后步数与变更范围复核、人工实开编译的边界 |
| `smart-edit-workflow` | 西门子 `.smart` 直接改文件的规则：四类受控动作（段落批注、VW 变量标签、LAD 网络定点修改、克隆或按模板新增程序段）、参数、拒写条件、写后复核与边界 |
| `hmi-decode-workflow` | 触摸屏各格式的读取流程（`.hmismart` 数据库直读、`.dpa` 等） |
| `ladder-workflow` | 文字梯形图的排版规范与自动成图 |
| `hidden-open-workflow` | 隐藏窗口实开验证的入口与边界：PLC 与触摸屏工程的隐藏实开、不抢焦点、同软件已开拒开、只读临时副本 |
| `hmi-autoresize-workflow` | 关闭触摸屏控件“按文字自动调整大小”的规范表与检查表：`.dpa` 与 `.hmismart` 开关位置与默认、只动目标开关的边界、西门子属性 blob 与改库流程、改后零残留/解码/实开复核 |

## 输出位置

默认写到**工作区**的 `解码归档/<平台层>/<工程所在文件夹名>/`：根下按平台分一层（台达 DVP、雷赛 CoDeSys、西门子 SMART、欧姆龙 PLC、其他），平台层里再放工程。工程名用文件夹名而不是工程文件名，避免不同文件夹里的同名工程互相覆盖；同一文件夹里有多个工程文件时用 `文件夹名_工程名`。也可以在工具参数里用 `outDir` 指定。HMI 解码同样落在 `解码归档/<平台层>/<工程名>/HMI解码/`（平台层：西门子HMI、台达HMI、繁易HMI、威纶通HMI、欧姆龙HMI、昆仑通态HMI），FStudio 不再写工程目录；HMI 新旧差异落在 `解码归档/<平台层>/<工程名>/HMI差异_<时间戳>/`。

中间文件不进 `解码归档`：`.project` 解包临时目录用完即删；工具产生的临时副本与临时 JSON 放在工作区 `_中间文件/plc-decode/` 并在用完后删除；实开验证截图放在 `_中间文件/plc-hidden-open/` 或 `_中间文件/hmi-hidden-open/`（各保留最近 20 组）；Python 字节码不写入插件目录。

| 格式 | 主要产物 |
|---|---|
| `.project` | `00-索引.md`（先读这份）、`速读.md`（语义导航）、`语义索引.json`、`地址索引.csv`、`pous/<对象>.txt`（可读 ST 源码）、`raw/`（原始串证据）、`工程内容报告.md`、`全部字符串.txt`、`对象表.md`、`项目树.md`、`程序速览.md` |
| `.dvp` | `00-索引.md`、`速读.md`（语义导航）、`语义索引.json`、`地址索引.csv`、`解码报告.md`（结构 / 段落注释 / 设备注释 / 指令表）、`程序速览.md`、可选 `程序解读.md` |
| `.smart` / `.smartlib` | `00-目录.md`（先读这份）、`程序.lad`（原生 LAD 文字梯形图，拓扑依据）、`速读.md`（地址读写导航）、`语义索引.json`、`地址索引.csv`、`解码报告.md`、`程序速览.md`、`元素记录.tsv`（原生可读块索引流）、`地址出现.tsv`（全块出现索引，只证出现）、`库调用实参.tsv`（多行库调用盒连接实参）、`符号地址.tsv`、`分析.md`、`记录.json`、`字符串全录.txt` |
| `.cxp` / `.cxt` | `00-索引.md`（先读这份）、`速读.md`（每段每非空梯级一行）、`解码报告.md`（PLC 配置、程序结构、逐梯级助记符全文、统计核对、参考核对）、`变量表.tsv`、`指令表.tsv`、`助记符参考.tsv`、`语义索引.json`（符号、梯级指令序列与助记符级读写点）、`记录.json`、`工程文本.cxt`（解压文本，系统密码值遮蔽） |
| `.hmismart` | `HMI解码报告.md`、`00-格式说明.md`、`10-画面.tsv`、`11-元件.tsv`、`12-文本.tsv`、`13-变量.tsv`、`14-对象类型.tsv`、`15-屏上文本.tsv`、`16-地址对照.tsv`、`17-元件变量.tsv`（元件属性绑定）、`18-事件脚本引用.tsv`、`19-报警引用.tsv`、`20-调度引用.tsv`；无 LocalDB 时退回二进制扫描产物 |
| `.fsprj` | `画面.tsv`、`控件.tsv`、`控件地址.tsv`、`变量.tsv` |
| `.nbp` / `.mcp` | `解码报告.md` + 画面/控件（或变量/报警/策略）JSON |
| `.emtp` / `.exob` | `HMI解码/HMI解码报告.md` + `00-格式说明.md`、`10-画面.tsv`、`11-文字对象.tsv`、`12-报警事件.tsv`、`13-文字库.tsv`、`08-统计.json` |
| `.dpa` | `HMI解码报告.md`、`08-统计.json`、`10-画面.tsv`、`11-元件.tsv`、`12-状态.tsv`、`13-地址表.tsv`、`14-文字.tsv`、`15-变量映射.tsv`、`16-地址引用明细.tsv`、`17-内嵌库.tsv`、`18-二进制清单.tsv`、`19-口令与权限.tsv`、`20-图片/`、`21-控件地址体检.tsv`（地址格式与必填检查；系统功能与合法屏内部地址单列）、`30-宏/`、`90-全量记录.jsonl` |

### 语义导航怎么查

CoDeSys、台达 DVP、西门子 SMART 三种 PLC 解码后都会生成 `速读.md`、`语义索引.json` 与 `地址索引.csv`（CoDeSys 与台达先读 `速读.md`；西门子 SMART 查地址读写看 `速读.md`、讲串并联拓扑先读 `程序.lad`）；欧姆龙 `.cxp`/`.cxt` 出 `速读.md`、`指令表.tsv`、`助记符参考.tsv` 与 `语义索引.json`（符号、梯级指令序列与助记符级读写点；读法见「支持的工程文件」）。要查某个对象、符号、地址或网络的上下文，用随包脚本查索引与源码，不必整本读报告：

```sh
python assets/codesys-tools/codesys_context.py <解码目录> --object <对象名>   # 或 --symbol / --address / --task / --list
python assets/codesys-tools/dvp_context.py <解码目录> --network N             # 或 --address D670 / --list / --check
python assets/codesys-tools/smart_context.py <解码目录> --address <地址>       # 或 --network <块名> --net N / --symbol / --list / --check
```

- CoDeSys：`pous/` 只放可读源码（`METHOD`、`ACTION` 还原为各自容器），无法可靠还原的原始串分流到 `raw/` 仅作证据；`语义索引.json` 记录对象类型、归属、调用、被调用、声明符号与读写点，`地址索引.csv` 由同一索引派生。
- 台达 DVP：`速读.md` 每网络一行给段名、主要动作、写/读地址；完整逐条指令在 `语义索引.json`；`?名`、`?CMP(关系)` 与未识别记录仍是推断或未决。
- 西门子 SMART：`程序.lad` 是原生 LAD 文字梯形图（拓扑、串并联与触点极性看它）；`速读.md`、`语义索引.json`、`地址索引.csv` 与 `元素记录.tsv` 只做原生已校验块的地址读写定位（不表达并联结构），块号与网络号都是工程原生编号；`地址出现.tsv` 覆盖全部块（含未校验库块）只证出现，`库调用实参.tsv` 按原生引脚标签展开多行库调用盒的连接实参；判读写用 `smart-ladder-elements`（原生已校验块判定：普通输入记读、输出记写，DataPtr 等指针输入与对不上的调用记未判；未校验块不在判定范围，另附编译记录出现）；未校验的库块／多行库盒网络在 `00-目录.md` 明示；`记录.json` 仍是原始记录索引供各分析工具按字段取。
- 欧姆龙 CX-Programmer：按「速读 → 解码报告 → 指令表 / 助记符参考 / 变量表 / 语义索引 / 记录」读；`语义索引.json` 记录符号（地址/类型/注释/声明范围）、梯级指令序列与按助记符推断的读写点（非 LD/AND/OR 类按末操作数为写并标 `assumed=true`），不还原完整图形拓扑；助记符参考表只核对词汇归属，不是数值功能码或操作数语义映射。
- 工程改动后重新解码，旧索引过期；重新解码会清理 `pous/` 与 `raw/` 的旧缓存。

## 侧栏速览

侧栏右侧加一页「PLC 程序」：扫会话工作区 `解码归档`（或 `archiveDir` 配置的归档根）下已解码的工程，按块列出网络，点哪段看哪段。它只读解码产物，不碰工程文件。

- 面板自动列工程：同一工程解过多次就有多份跑迹，面板取程序文件最新的那一份，并把用的是哪份、什么时候解的标出来。
- 按块翻：块内一个网络一段，等宽显示触点、指令盒与输出；地址后带〔符号名〕，与程序行的口径一致。
- 面板里也能挑工程文件现场解码：只在工作区内、扫得到的工程文件里选，解完立刻按块出图。
- 找不到任何解码产物时提示先解码；工作区里没有 `解码归档` 也一样。

### 梯形图（默认关闭）

梯形图工具默认关着，免得一次普通解码就多出一组工具：

- 打开：`/ladder on`（立即生效，不用重启）；关闭：`/ladder off`；看状态：`/ladder status`
- 或者在 profile 的 `cordis.patch.yml` 里给本插件那一行写 `config: { ladder: true }` 作初始状态
- 关着时梯形图工具只回一行开启提示；解码照常
- 前三次解码会在结果末尾提示「可以看梯形图」（1/3、2/3、3/3），之后不再提示；开关状态与计数存在 `$DSH_HOME/ladder-state.json`

### 改归档地址（不用改代码）

在 DSH profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）末尾给本插件那一行加 config（常用 `archiveDir`：归档根目录）：

`archiveDir` 是归档**根目录**：相对路径按当前会话工作区解析，绝对路径原样使用；默认 `解码归档`。改完重启 dsh 生效，`/plc-archive` 可随时查看当前生效值；只想改一次就在解码时传 `outDir`。该配置对 HMI 解码与侧栏扫描同样生效。

另有三个可选项：`python`（Python 解释器路径，不填按环境变量 `PLCDECODE_PYTHON`／`DSH_PYTHON` → DSH 内置运行时 → `py -3` → `PATH` 的 `python` 自动查找并自检）；`leadsysExe`（LeadSys Studio 可执行文件路径，不填按环境变量 `LEADSYS_STUDIO_EXE` → 注册表卸载项 `InstallLocation` → App Paths／文件关联 → Program Files 默认位置查找）；`leadsysProfile`（profile 名，不填按 `LEADSYS_PROFILE` → 安装目录 Profiles 下第一份 `.profile`）。

`.smart` 的 `记录.json` 同时是各分析工具（地址占用、变量使用等）的输入，也是识别「已解码目录」的凭据；解码报告头部带**源文件指纹**（文件大小 + 修改时间），工程换版本后先核对指纹再用旧报告。

## 改程序（修改侧）

**三个解码程序现在都能部分改**：CoDeSys `.project`、台达 `.dvp`、西门子 `.smart`。共同规则：

- 修改只走文件级读写，不启动、不关闭、不驱动任何工程软件；输出必须是新文件，不能等于原件。
- 写前先读当前工程确认目标；工具静态检查、解码回读通过，只证明结构自洽，**不等于软件能打开、能编译、行为正确**——这三件事最终由人在可见界面确认。
- 改前自留备份，改完体检并重新解码回读；改动范围之外的内容逐字节（或逐对象）保持。

| 解码程序 | 现在能部分改什么 | 入口 | 改完怎么验 |
|---|---|---|---|
| CoDeSys / LeadSysStudio `.project` | 文本行、声明、记录、任务调用项、持久变量；新增 Action 对象；地址批量比较排序 | 技能 `codesys-edit-workflow` ＋ `assets/codesys-tools/` 参考实现 | `/codesys-verify` 静态体检、`codesys-edit-check` 容器体检、`codesys-libs`、`codesys-open-check` 实开验证并登记可打开标记 |
| 台达 WPLSoft `.dvp` | 设备批注（变量名、注释）；5 字节程序格的等长换址（同型寄存器、位、常数）；按同构行模板新增一条网络；指令级触点＋OUT 线圈新增（`add-rung`，M/X/Y/T 触点与 M/Y 线圈） | 工具 `dvp-edit` ＋技能 `delta-dvp-edit-workflow` | `check` / `/dvp-edit-check` 核对结构、逐行步数与变更范围，软件实开验证用 `plc-hidden-open`（隐藏窗口），编译由人确认 |
| 西门子 S7-200 SMART `.smart` | 段落批注；单个 VW 变量标签；LAD 网络串联常闭触点与整数常量实参；克隆网络或用原生模板合成单行 rung 新增程序段 | 工具 `smart-edit` ＋技能 `smart-edit-workflow` | 写后自动解压回读、重解析、核对未改区；软件实开验证用 `plc-hidden-open`（隐藏窗口），编译由人确认 |

分析工具边界：CoDeSys 用 `plc-trace`／`plc-scan-check`（ST，按 Task Configuration 与调用关系静态推算）；西门子 SMART 用 `smart-trace`／`smart-scan-check`（LAD，无多任务，执行顺序按主程序→CALL→子程序/中断近似），`smart-diff-project` 默认语义摘要；库函数/库块内部、指针、间接寻址与复杂表达式不展开，结果单列“未解析项”。台达 DVP 已提供 `dvp-signal-map`（第一版，不读 HMI 工程；语义 diff／输出追溯／读写审计后续再做）；WPLSoft 编译与状态栏步数自动读取未做（实开只证明能打开，步数由 `check` 静态核对）。欧姆龙已产出 `语义索引.json`（符号、梯级指令序列与按助记符推断的读写点，标 `assumed`，不含完整图形拓扑）；A/B/C 三项分析后续再做。

### 西门子 `.smart`

工具 `smart-edit`（底层 `assets/siemens-smart/`，纯文件操作、无第三方依赖）：

- `comment`：在指定空段落批注槽写 GBK 批注（`slot` 为解压正文偏移，工具校验槽前记录头与空长度，非空槽拒写；`text` 内置 GBK 编码并校验往返，也可给 `gbkHex`）。
- `add-var-label`：给未命名的 `VW` 地址新增一个变量标签（`address`、`label`）；每次一条，标签限 GBK 4 或 8 字节；地址已有命名或标签重名时拒写。工程有原生命名 VW 记录时用其属性尾交叉核对，没有时用已证实的属性尾写符号表空占位。
- `edit-network`：在指定 POU、指定 LAD 网络内，`insertNcContacts` 把坐标（行、列从 0 起）处的空水平连线单元改成串联常闭触点（符号名或直接位地址，按工程自身编码形态；工程混用形态或无对应原生模板时拒写）；`setLiterals` 把指令盒已有非负整数常量实参改成新值（保留原有符号性、进制与位宽，超范围按原生宽度加宽，无法表示则拒写）。被改网络按未编译 LAD 形态写回，其它网络原样保留。
- `add-network`：在 POU 末尾新增未编译网络。`fromNetwork` 克隆同 POU 已有网络；`rung` 按 `{contacts:[{kind:"NO"|"NC",operand}...],coil:{kind:"SET"|"RESET",operand}}` 从输入工程取原生触点、线圈模板合成单行串联 rung（1..8 个触点后接一个置位或复位线圈）。
- 范围与边界：只处理已观察的 `SH3` 头、zlib 正文、R02.04 LAD 格式（POU version 8、block_version `0x000d`、network_version 1；已观察到 V02.04 与 V02.08 保存形态）；只写新文件；不改已有符号、不批量新增、不删除触点或指令盒、不手绘多行并联、不生成编译 STL。写后自动解压回读、重解析目标内容、核对未改区逐字节一致才报成功。

### CoDeSys / LeadSysStudio `.project`

只对 CoDeSys V3.5 系的 `.project`：删空行、改文本、删声明、调任务调用项、三处同步清持久变量、新增 Action 对象。给的是格式、判据与现成实现，不给固定按钮——改什么由当下这件事定，能不能改由两条判据定：每个对象解析后能逐字节重建，才允许改；改完能重新解码读回，才算改对。写文件由你执行，改前自留备份。

- 规范：随包技能 `codesys-edit-workflow`（点名加载），写清容器与记录容器格式、末条记录不带终止符、插入文本行只动字符串表与目标 section、删除对象的成对与调用项同步、持久变量三处、加动作对象与地址比较工具的用法。
- 参考实现：`assets/codesys-tools/quick_edit.py`——可 import 后写自己的改法（`read_varint` / `split_file` / `load_strings` / `parse_container` / `build_container`）；命令行 `--check` 只做重建自检（不写文件），`--strip-blank` 是「删空行」这一个改法的示例。
- 文本记录直改库：`assets/codesys-tools/st_edit.py`——`ProjectTextEditor(path)` 按段读 `.object` 文本记录（`object_sections`），用 `set_section_lines` 整段替换文本行，`save(out_path)` 写新文件并校验旧字符串表可逐字节重建；不启动 IDE，其余对象、meta、配置与缓存条目原样保留。
- 新增动作对象：`assets/codesys-tools/add_action.py`——给已有 `PROGRAM` 追加一个真正的 Action（独立记录容器，带自己的 GUID 与指回父程序的 `.meta`）；克隆现有动作的 `.meta`、`.object` 结构，新增字符串表与 zip 条目。只建动作对象，父程序里的调用语句按需另写；写后重新解码确认新动作归属与正文。
- 清持久变量：`assets/codesys-tools/persistent_clean.py`——按「命名空间.变量名」三处同步清除持久变量（删 `VAR_GLOBAL PERSISTENT*` 段里的声明、删 `PersistentVars` 的「生成注释 + 实例路径」对、把 `persistentvarlists.auxiliary` 注册表对应路径改为 `Dummy__` 删除占位）；不重排其它变量的序号、偏移或地址，只写新文件、原件保留，`check_edit.py` 的 `persistent` 项不把 `Dummy__` 占位当成存活变量。
- 地址批量解析、比较、排序：`assets/codesys-tools/addr_compare.py`，纯标准库、可 import 可命令行；IEC 按区域（I→Q→M）分组、区内按真实起始位置排，起始相同由粗到细（长字→双字→字→字节→位）；`%MX` 尾号是字节号、`%MW` 尾号是字号（起始字节＝字号×2），尾号相同不代表同一位置；台达按器件类型（X→Y→M→S→T→C→D）分组、同类型按编号与位号；跨区域／类型只分组排列，不判物理重叠。CoDeSys 解码的地址索引也走这一个核心。
- 无头只读诊断：`--noUI` 脚本接口只用于读取诊断。插件不提供无头写入工具——需要软件自己生成的新对象或要由软件保存的改动，由人在可见的 LeadSys 界面里新建／保存；其余按二进制格式直接改，再重新解码核对，最后用 `codesys-open-check` 做无界面实开确认。
- 改后体检：`/codesys-verify <改后工程> [原件]`（检查项 `structure` / `objpair` / `storefmt` / `taskcalls` / `orphans` / `persistent` / `persistent-format` / `openable` / `emptyseg` / `addrspan` / `identref` / `varset` / `indent` / `fastcmp` / `zip-format`，`--list` 看清单、`--only` / `--skip` 挑项、`--extra` 加载外部检查）；`persistent-format` 查 `PersistentVars` 登记源的段头、`END_VAR`、登记语句与生成注释是否完整；`taskcalls` 查调用列表的 `0x29` 分隔、`0x11` 项尾、`0x00` 结束符与项数；`openable` 只认编辑器对当前文件内容真实打开通过后登记的标记。`check_edit.py <工程> --decoded <解码目录> --only semantic` 再核对语义索引、`pous/` 行号、调用与读写点、`地址索引.csv` 与索引导航口径。带 `--baseline` 时同一套检查再跑一遍基线并做差集，输出「本次新增不过项」与「基线已有提示」两个清单及数量；新增为 0 且 `openable` 通过时退出码为 0（`openable` 未通过单独列出并仍算失败）。`codesys-edit-check` 默认（`mode=container`）用改前副本查 zip 条目与 `openable` 标记；传 `mode=full` 直接跑上述全部检查项（可传 `orig` 原件比对变量集合与指纹），传 `mode=static` 做等价编译静态校验（`check_project.py` 有不过项时退出码 1）。原件指纹基线存工作区 `_中间文件/orig-fp`，不写原件目录。
- 采样值规则：编码器位置、计数、速度等每周期可能跨多步变化的量，不用单等于某个具体数值去捕捉；改用区间、滞回、锁存、变化检测或硬件捕捉。`fastcmp` 扫描 ST 中涉及这类量的单等于比较并报出，静态检查通过不等于动态语义已证实，采样路径仍要人工复核。规则见随包技能 `codesys-edit-workflow`。
- 库与打开验证：`codesys-libs` 把工程复制到临时目录，让编辑器无界面只打开／关闭临时副本，抓「不能打开库」的原文，打不开或脚本没走完时报「库检查未完成」、不判通过；`codesys-open-check` 用临时副本让编辑器自己只读打开，回答「能不能加载」并登记实开标记 openable=true（按文件内容 SHA-256 绑定，打开失败撤销同内容标记），打不开时给出失败原文、原因分类、编辑器输出末尾与分类代码，给 `orig`（原件／基线）时复跑原件：原件能打开标「改动导致」，原件同样缺库打不开标「环境阻断」——手工拼对象、跨工程搬文件这类静态检查看不出的问题，只有这一步能兜住。原路径工程不交给无头进程；无头脚本只打开／关闭，不保存。
- 编辑器位置：这几个工具用本机的 LeadSys Studio；先取工具参数、插件配置 `leadsysExe`／`leadsysProfile`、环境变量 `LEADSYS_STUDIO_EXE` / `LEADSYS_PROFILE`，否则查注册表卸载项 `InstallLocation`（`CODESYS\Common\LeadSys Studio.exe`）、App Paths、`.project` 文件关联与 Program Files 默认位置；找不到时列出已检查路径，不猜路径。
- 能不能被软件打开只有软件能答：解码器过得去不等于编辑器能加载；改完必须用 `codesys-open-check` 做无界面实开验证。工程被软件保存过之后，先重新解码再谈后续，别拿改完那次的结果当现状。

### 台达 DIAScreen `.dpa` 控件地址

台达 DIAScreen `.dpa` 的修改侧只做一个动作：改 Element 记录里**已有**的变量地址字段（`ReadVar`、`WriteVar` 及带数字后缀的同族字段）。走二进制直改，不启动 DIAScreen，也不调用任何无头软件接口。

- 工具 `dpa-edit`：`list` 先读出画面序号／画面名、元件序号与现有地址字段；`set` 按 `changes`（每项 `screen`、`element`、`fields`）把新值写到 `output` 指定的新文件，`output` 不能等于原件，原始工程保留不动；`check --orig` 对照原件复核结构、记录、内嵌块与变动字段集合。
- 边界：只改地址字段值，保留原连接前缀与其它字节；长度变化时同步文件头正文长度、异或正文、gzip 与 CRC。不增删控件、不改宏／图片／内嵌库／其它字段；新增控件、改宏、删元件由人在可见的 DIAScreen 界面操作。
- 规则见随包技能 `dpa-edit-workflow`（点名加载）；内部脚本在 `assets/diascreen-tools/dpa_tools.py`。改后除了工具自带的强制检查，还应重新解码核对画面、元件与地址；能否在 DIAScreen 里打开由人打开确认。

### 台达 WPLSoft `.dvp` 设备批注、等长记录与模板新增网络

台达 WPLSoft `.dvp` 的修改侧有三个受控动作：改 `Device Comment` 的 GBK 明文设备批注；按精确命中数等长替换程序格子里的 5 字节记录；按本工程同构行模板新增一条网络。只写新文件，不启动 WPLSoft，原件保留。

- 工具 `dvp-edit`：`list` 只读定位头部已用格子字节数、列数、行表与 `Device Comment`；`rows` 列出各行起始列、列数与起始步号（行号从 1 起）；`set-comment` 按 `updates`（`{地址: 批注}`）只重建批注文本，新增或改写已有地址、空串删除，文本单行且 GBK 可编码；`patch-records` 按 `changes`（每项 `from`、`to` 为 10 位十六进制 5 字节记录，`expect` 为精确命中数）只在程序格子范围整格匹配，任一命中数不符就不写文件；`add-network` 用 `templateRow` 选一行非 END 模板行，克隆到 `insertAfterRow` 之后（默认 END 行之前），新行步数取模板行步数（相邻行表起始步之差）并同步平移其后各行步号与起始列、更新头部已用格子字节数；可用 `replacements` 只在新行内做等长换格、用 `updates` 同时写批注；`check --baseline` 对照基线汇总结构不变量、批注差异、改动区间与变动的 5 字节格。`set-comment`、`patch-records` 与 `add-network` 必须给 `output`，且不能等于原件。
- 边界：只改批注时程序区、头部、尾结构逐字节不动；等长换格不改列数、行长与行表；`add-network` 只克隆整行到插入点，不支持在已有行内插列／删列、移动或删除行、改头部其它字段；行表编码未识别的保存变体不做行级修改。格子位置参与串并联语义，不重排、不压缩空槽；比较与分支的收尾编码不凭读侧渲染互换。静态检查通过只说明结构自洽，软件能否打开用 `plc-hidden-open`（隐藏窗口）实开验证，编译、运行由人确认。
- 规则见随包技能 `delta-dvp-edit-workflow`（点名加载）；内部脚本在 `assets/dvp-tools/dvp_edit.py`。

### 触摸屏文本表与文字标签库

- **繁易 FStudio**：工具 `fstudio-edit`（`scan`／`make`／`retag`）。`scan` 扫工程元件文字；`make` 出中英文对照表与文本库导入表；`retag` 只换已导出 TextLib 表的目标语种列、其余列原样保留，出可导回 xlsx。只读 `.fsprj`，不直接改工程本体；导入 FStudio 文本库后要逐元件勾「使用文本库」指向条目。
- **西门子 WinCC**：工具 `wincc-edit`（`scan`／`apply`／`check`／`tw`）。`apply` 按映射写目标列、产出可导回 `.xls`；`check` 自检行数、键列、忽略行、中文残留、一源一译；`tw` 简转繁（台湾）。改的是 Screens／Others／Messages 导出表，不是 `.hmismart` 本体；导回 WinCC 后须保存工程。
- **威纶通 EBpro**：工具 `ebpro-edit`（`scan`／`apply`／`check`）。`apply` 按 TSV 映射写目标语言槽（默认只补未译／中文残留；改已译错译要 `overwrite=true`；`inplace=true` 就地写回并自动留 `.bak`）；`check` 验条目数、名称、状态数、槽数、结束标记全等，源槽未动，目标槽无空无中文残留。只改 `.lbl` 文字标签库导出件，不改 `.emtp` 工程本体，厂商软件实开由人确认。
- 脚本在 `assets/hmi-i18n/`（`fstudio_i18n.py`、`wincc_i18n.py`、`ebpro_lbl_i18n.py`、`tw_phrases.tsv`）。工具只读写表与标签库，不启动工程软件；回写后的表能否被厂商软件导入并生效由人确认。

### 触摸屏控件自动调整大小

工具 `hmi-autoresize` 关掉触摸屏工程控件“按文字／字体自动调整大小”的设置：`.dpa` 把每个 Element 的 `AutoResizeByText` 置 0；`.hmismart` 把屏幕项的 `FitToLargest` 置 false（TextField／DateTimeField 缺项补写，因默认开）、`AutoSizing=AdaptBorder` 改 `None`。`scan` 只读统计，`apply` 必须先给 `backupDir` 备份原件，再把改后结果逐文件回读复核；`.emtp` 本体加密改不了，FStudio／NB／MCGS 没有该逐控件设置，会如实说明。

- 规则见随包技能 `hmi-autoresize-workflow`（点名加载）；脚本在 `assets/hmi-autoresize/wincc-autoresize.ps1`，WinCC 属性 blob 改库辅助程序在 `assets/hmi-autoresize/bin/wincc-autoresize.exe`（源码 `src/`）。
- 边界：只动目标开关，不改几何位置/大小、文字、地址、脚本，不删控件；`.hmismart` 改库需本机有 WinCC flexible SMART 与 SQL Server LocalDB，低版本转换确认框停在“未完成”不当作改坏；软件实开由 `hmi-hidden-open` 验证。

## 已知边界

- 改 `.project`：只覆盖 CoDeSys V3.5 系（含 LeadSysStudio 保存的工程）的直接改二进制；台达 `.dvp` 走 `.dvp` 修改侧，西门子 `.smart` 走 `smart-edit`。改 `A` 值、`cfg` 里除记录数以外的项、`type` 都未验证；共享字符串表不要删条目（索引一动全工程错位）；工程根对象（ProjectRoot）里的用户与密码哈希别动。`add_action.py` 只新增动作对象，不改父程序正文，父程序中的调用语句需另写。
- 改 `.smart`：只覆盖已观察的 `SH3` 头、zlib 正文、R02.04 LAD 网络（V02.04／V02.08 保存形态）；只开放 `comment`、`add-var-label`、`edit-network`、`add-network` 四类动作；不能改已有符号、批量新增、写更长或其它数据类型的变量标签、删除触点或指令盒、多行并联手绘、生成编译 STL；自定义 `rung` 只合成单行串联的常开/常闭触点加一个 SET 或 RESET 线圈，多行并联、定时器/计数器/功能盒、普通输出线圈不在范围内。符号名与地址引用两种形态按工程自身编码写入，不混写；实际打开或编译结果由人确认。
- 改 `.dvp`：只覆盖已识别的格子图与 `Device Comment` 结构；受控动作是设备批注、等长换格、按同构行模板新增网络（克隆整行，不能改已有行内部）。行表编码未识别的保存变体不做行级修改。改后静态检查不代替 WPLSoft 实开、编译或运行验证。
- 改 `.dpa`：只改已有控件的读写地址字段；不负责新增／删除控件、改宏或改内嵌块。`dpa-decode` 的控件地址体检按读写字段格式与元件类型职责判缺地址或格式不合法（系统功能动作名如登录、改口令不算地址错误；手册范围内的屏内部地址如 `- 改 `.dpa`：只改已有控件的读写地址字段；不负责新增／删除控件、改宏或改内嵌块。`dpa-decode` 的控件地址体检按读写字段格式与元件类型职责判缺地址或格式不合法 族、`$M`／`$EML` 族、间接寻址与 `EM` 扩展内存为合法内部寄存器，单列不计错误），结论是静态提示，最终以 DIAScreen 实际编译／打开为准。
- 改触摸屏文本：覆盖 FStudio 元件文字与文本库表、WinCC 项目文本导出表（Screens／Others／Messages）、EBpro `.lbl` 文字标签库；不直接改工程本体。`.xls` 表读写依赖本机 Excel 或 LibreOffice Kit（环境变量 `WINCC_LO_KIT`／`WINCC_LO_NODE`），`fstudio-edit` 的 `.xls` 另需 `xlrd`／`xlwt`。
- 关自动调整大小：只覆盖台达 `.dpa` 与西门子 `.hmismart`；`.emtp` 本体加密不可改，FStudio／NB／MCGS 无该逐控件设置。`apply` 会原地改工程，必须先给 `backupDir`；改后能否在厂商软件打开仍需人工确认（或用 `hmi-hidden-open` 看隐藏实开结果）。
- 欧姆龙 `.cxp`/`.cxt`：只做解压、原生文本解析与归档，不还原梯形图图形或串并联画法，不做指令语义推断；助记符参考表只用于核对词汇归属，不含数值功能码映射、操作数规则或语义。
- 触摸屏工程：`.hmismart` 是 SQL Server 数据库文件，画面 / 元件 / 文本的归属链从表里 join 出来；本机没有 LocalDB 时退回二进制扫描，只能出对象名与无归属文本，拿不到画面归属。旁系 `{{GUID}}.data`（ES2RT 序列化流）仍可补变量名、控件名与绑定候选。繁易工程若没建变量，控件地址只在 `Bin\fshmi.bin` 的动作表里；昆仑通态工程需本机有 `.mcp` 样本才能验证。
- 威纶通 EasyBuilder Pro：`.emtp` 本体压缩加密，只能读同工程的编译产物 `.exob`，表里反映的是**编译当时**的工程（工程改过要先重新编译）；编译产物只带源语言，没有译文。画面归属由对象流分段推定，表里的 x/y/w/h 是文字框度量，不是画面坐标。
- 台达 DIAScreen：元件 `Type` / `SubType` 是控件类型码，没有对照表，按地址与文字判用途；图片是元素贴图，不是整屏截图（整屏外观要按元件坐标拼，不在解码范围）。解码通过只证明容器、记录与地址表可读，不代表 DIAScreen 能编译或下载；编译报存储类错误时先用已知可用的备份做环境对照，不据此判定文件损坏。
- 库块调用区（如 MBUS_MSG 的 Slave / RW / Addr / Count / DataPtr）的引脚级实参解不出，工具会明确说明，不猜。
- 加密或特殊压缩的工程可能解不出；解码器会报错而不是给出半真结果。
- `.smart` 的串/并联拓扑由指令记录还原，比较指令按语法算、可用导出的 STL 逐条核对；库调用区（无标准盒头）的引脚级实参不在覆盖范围内。
- 指令名带 `?`（如 `?DRVI`）是推断名，报告末尾有推断对照表；`??xx` 是未定名，保持原样。未识别记录列入报告台账，不当作已确认指令。
- `.project` 的 `raw/` 只放原始串证据（`raw-evidence`），不可作为可信 ST 源码；`METHOD`、`ACTION` 是所属程序或功能块的子对象，归属看父引用。

## 开发与自检

```sh
npm run check                 # 语法检查
npm run smoke                 # 装载插件 + 核对注册面（工具 37 个 / 命令 23 个）
npm run smoke -- <工程文件>    # 额外对一个真实工程跑端到端解码，核对产物落盘
npm run build:client          # 改过 view/entry.jsx 后重新打包侧栏界面
npm run check:client          # 核对 view/client.js 与源码一致
npm pack --dry-run            # 看包里内容（node_modules、publish/ 不应进包）
```

## 目录结构

```
index.js                    插件入口：工具与命令注册、多格式分发、SMART 与欧姆龙解码器、速读与语义索引接线
hmi.js                      触摸屏解码模块（工具/命令/技能注册，由 index.js 调用）
ladder.js                   梯形图模块（默认关闭，/ladder on；由 index.js 调用）
assets/decode-pack.mjs      解码产物落盘（索引/目录/表格/记录；SMART 程序.lad 写原生文字图、元素记录写派生索引流，另出地址出现与库调用实参表）
assets/smart-native-lad.mjs 原生 LAD 单元拓扑还原与文字梯形图（smart-lad、ladder-auto 与解码落盘共用）
assets/smart-lad.mjs        旧平铺指令解析脚本（仅作兼容参考与 pack-ladder 批量旧路，不作拓扑依据）
assets/smart-opcal.mjs      比较指令语法核对脚本（由 smart-opcal 工具调用）
assets/smart-read-project-workflow.md  .smart/.smartlib 读取方法论（技能正文）
assets/plc-decode-workflow.md 解码总纲（技能正文）
assets/hidden-open-workflow.md  隐藏窗口实开验证规范（技能正文）
assets/delta-dvp-workflow.md 台达 DVP 读取与编程辅助（技能正文）
assets/smart-net-trace.mjs  网络轨迹脚本（由 smart-net-trace 工具调用）
assets/dvp-quickread.mjs    三格式语义导航生成器（DVP / SMART / CoDeSys 的速读、语义索引与地址索引）
assets/omron/               欧姆龙 CX-Programmer 解码：cxp-codec.mjs（DCL 解压）、cxt-parser.mjs（原生文本解析）、omron-decode.mjs（识别、归档与报告）、instruction-ref.mjs（助记符参考查询；ref/ 离线词表）
assets/hmi-i18n-edit.mjs    fstudio-edit / wincc-edit / ebpro-edit 工具注册（参数校验、动作分发、结果说明）
assets/hmi-i18n/            触摸屏文本表与文字标签库回写脚本（fstudio_i18n.py、wincc_i18n.py、ebpro_lbl_i18n.py、tw_phrases.tsv）
assets/hmi-autoresize-edit.mjs  hmi-autoresize 工具注册（参数校验、动作分发、结果说明）
assets/hmi-autoresize/      触摸屏自动调整大小关闭脚本（wincc-autoresize.ps1）、WinCC 属性改库辅助程序（bin/）与源码（src/）
assets/hmi-autoresize-workflow.md  触摸屏自动调整大小关闭规范（技能正文）
assets/siemens-smart-edit.mjs  smart-edit 工具注册（参数校验、动作分发、结果说明）
assets/siemens-smart/        .smart 直改的底层实现：smart-comment-patch.mjs、smart-var-label-add.mjs、smart-network-edit.mjs、smart-network-add.mjs、smart-lad-codec.mjs（原生 LAD 单元编解码）
assets/smart-edit-workflow.md  .smart 直改规范（技能正文）
assets/codesys-tools/       CoDeSys / DVP 解码与修改 Python 脚本（只用标准库）
assets/codesys-tools/read_project.py    .project 解码入口（导出可读源码、raw 证据并生成语义索引）
assets/codesys-tools/codesys_semantic.py  CoDeSys 语义索引与地址索引生成器
assets/codesys-tools/codesys_context.py   CoDeSys 语义上下文查询（对象/符号/地址/任务）
assets/codesys-tools/dvp_context.py       台达 DVP 语义上下文查询与一致性核对
assets/codesys-tools/smart_context.py     西门子 SMART 语义上下文查询与一致性核对
assets/codesys-tools/check_project.py  解码后的静态语义校验（`/codesys-check` 用）
assets/codesys-tools/check_edit.py     改后体检（记录结构/对象成对/任务调用/持久变量/地址交叉/语义索引；`--decoded` 核对解码产物）
assets/codesys-tools/quick_edit.py     .project 改动的参考实现（解析/重建/删空行示例）
assets/codesys-tools/st_edit.py        .project 文本记录二进制直改库（按段替换文本行、校验字符串表可重建）
assets/codesys-tools/add_action.py     给已有 PROGRAM 新增 Action 对象（克隆结构、写新文件）
assets/codesys-tools/persistent_clean.py  三处同步清除持久变量（声明、实例路径成对删，注册表改 Dummy__ 占位）
assets/codesys-tools/addr_compare.py   PLC 地址批量解析、比较、排序（可 import 可命令行）
assets/codesys-tools/test_check_edit.py  位宽、MX/MW 编号口径、持久占位与采样值相等检查的回归测试
assets/codesys-tools/test_persistent_clean.py  persistent_clean 注册表占位与删除边界回归测试
assets/codesys-edit-workflow.md  改程序的规范（技能正文）
assets/dpa-edit-workflow.md  台达 .dpa 控件地址直改规则（技能正文）
assets/diascreen-tools/dpa_tools.py  台达 .dpa 控件地址 list／set／check 实现（由 dpa-edit 调用）
assets/delta-dvp-edit-workflow.md  台达 .dvp 直接改文件的规则（技能正文）
assets/dvp-tools/dvp_edit.py  台达 .dvp 批注／等长换格／模板新增网络／静态复核实现（由 dvp-edit 与 /dvp-edit-check 调用）
assets/open-check/hidden_open.py  隐藏窗口实开验证脚本（由 plc-hidden-open 调用）
assets/open-check/hmi_hidden_open.py  触摸屏隐藏窗口实开验证脚本（由 hmi-hidden-open 调用）
assets/hmismart-db.mjs      .hmismart 数据库直读（附加 LocalDB 查表，出画面/元件/文本/变量/绑定/脚本/报警/调度）
assets/hmismart-db.ps1      上一条的 PowerShell 半部（复制 + 附加 + 导出 TSV）
assets/hmismart-decode.mjs  .hmismart 二进制扫描兜底（结构表 + .data 名字/绑定/类型表）
assets/hmismart-report.mjs  .hmismart 可读报告（画面/变量/连接）
assets/hmismart-screen-xlsx.py  「画面｜文本」两列 Excel（读 12-文本.tsv）
assets/hmi-auto-decode.mjs  触摸屏工程批量入口：判类型 → 调对应解码器 → 出屏幕文本.xlsx
assets/hmismart-diff.mjs    .hmismart 新旧对比
assets/fstudio-tables.py    繁易画面 / 控件 / 控件地址表
assets/hmi-decode-workflow.md  触摸屏解读流程（技能正文）
assets/nb-decode.mjs        欧姆龙 NB-Designer 解码器
assets/mcgs-decode.mjs      昆仑通态 MCGS / LSTP 解码器
assets/ebpro-decode.mjs     威纶通 EasyBuilder Pro 解码器（读 .exob）
assets/dpa-decode.mjs       台达 DIAScreen 解码器（读 .dpa；含控件读写地址体检）
assets/ladder-render.mjs    文字梯形图渲染器（由 ladder-render 调用）
assets/stl-to-ladder.mjs    STL → 梯形图（由 ladder-from-stl 调用）
assets/smart-ladder-auto.mjs .smart 自动出图（调 smart-native-lad.mjs，由 ladder-auto 调用）
assets/pack-ladder.mjs       .smart 全块打包成一份文字梯形图（批量出图用）
assets/dvp-ladder.mjs       .dvp 自动出图（由 ladder-dvp 调用）
assets/platform.mjs         工程后缀 → 归档平台层目录名
assets/dvp-speedview.mjs    速览里的台达指令序列排版
assets/dvp-wplview.mjs      WPLSoft 指令表视图排版
view/index.js               侧栏速览：宿主路由（工程清单 / 单元正文 / 现场解码）
view/scan.js                扫工作区里已解码的工程与跑迹
view/lad.js                 程序正文解析（程序.lad 与 pous/*.txt）
view/tree.js                工程树：对象层级与任务挂载
view/entry.jsx              侧栏界面源码（打包成 view/client.js）
view/client.js              侧栏界面产物（必须提交，从 GitHub 装不跑构建）
scripts/build-client.mjs    打包侧栏界面
scripts/smoke.mjs           冒烟测试
```

## 反馈

插件有问题，按这个顺序：

1. 开 Issue：https://github.com/taoziliyouchong/dsh-plc-decode/issues —— 能留痕、能搜历史，别人也可能已经遇过；
2. 急着问或不想开 Issue，QQ 号：**2171960697**（加好友请注明装的是哪个插件）。

反馈时带上：DSH 版本、插件版本、报错原文、截图。少一样多半要再问一轮。

## 许可

MIT
