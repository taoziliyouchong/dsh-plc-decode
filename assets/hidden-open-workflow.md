# hidden-open-workflow —— 隐藏窗口实开验证

## 根本

AI 与程序交互默认走隐藏窗口，不打扰用户操作：不切桌面、不抢焦点、不模拟键鼠、不读写剪贴板。用户特别申明可见时才可见；只读临时副本，不碰正在运行的软件实例。

## 入口

- PLC 与雷赛：`plc-hidden-open`
  - `.dvp` → WPLSoft
  - `.smart` → STEP 7-Micro/WIN SMART
  - `.cxp` / `.cxt` → CX-Programmer
  - `.project` → LeadSys Studio `--noUI`
- 触摸屏：`hmi-hidden-open`
  - `.hmismart` → WinCC flexible SMART
  - `.fsprj` → FStudio
  - `.emtp` → EasyBuilder Pro
  - `.nbp` → NB-Designer
  - `.mcp` / `.mcgs` → McgsPro / LSTP Studio
  - `.dpa` → DIAScreen
- 脚本：`assets/open-check/hidden_open.py`、`assets/open-check/hmi_hidden_open.py`。

## 判据与边界

- 窗口建在独立隐藏桌面：只枚举自己的桌面窗口、只关自己启动的窗口与进程，截图用 PrintWindow 抓自己的窗口。
- 软件位置：参数 → 环境变量 → 工程文件关联 → 注册表卸载项 InstallLocation／DisplayIcon、App Paths → Program Files 默认位置 → PATH；找不到时在原因里写明已查类别（西门子 STEP 7-Micro/WIN SMART 与 WinCC flexible SMART 同此顺序）。
- 同软件已在运行时拒开；找不到软件或启动需要管理员权限（UAC）时报未通过，不弹 UAC、不冒充通过。
- `.fsprj` / `.nbp` 连工程目录一起复制；其他工程复制单文件。原件不打开、不修改。
- 中间文件：临时副本结束即删；实开截图放工作区 `_中间文件\plc-hidden-open\` 或 `_中间文件\hmi-hidden-open\`（各保留最近 20 组）。
- 实开只做打开与截图核对；编译、下载、运行由用户确认。
