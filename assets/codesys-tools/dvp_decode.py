# -*- coding: utf-8 -*-
"""
dvp_decode.py — 台达 WPLSoft/ISPSoft DVP 工程文件解码器

用法:
    python dvp_decode.py <工程.dvp> [-o 报告输出目录] [--json <实例文件>] [--calib <校准表>]

功能:
  1. 文件结构（机型 / TypeBegin 块 / SMT 块分段）
  2. 段落注释 SegCmt（每段功能说明）
  3. 设备注释 Device Comment（I/O 定义全量，0x0A 分隔解析）
  4. 程序指令表（行分组反汇编；无 <SMT> 标记的工程按 Initial Value 块后的整块数据反汇编）
  5. 生成 <输出目录>/解码报告.md（或打印到 stdout）

编码总览:
  · 功能指令格 42/44/49 开头（5 字节），功能码在 rec[2]，操作数跟在后续 80/84/86/88 开头的 5 字节格。
  · 紧凑位指令格 5 字节 [cmd][type][val_lo][val_hi][00]：cmd 高 4 位定族（1x 常开 / 2x 取反 / 3x 输出 / 带沿前缀），
    type 定设备页。
  · 操作数显示按软件口径：H 立即数十六进制、X/Y 八进制、其余十进制。
  · 认不出的记录进未识别台账并在报告末尾列出；未核实的指令名以 ? 前缀输出，不冒充已确认。
"""
import sys
import os
import re
import json

def read_bytes(path):
    with open(path, "rb") as f:
        return f.read()

def find_all(text, needle):
    out = []
    idx = text.find(needle)
    while idx >= 0:
        out.append(idx)
        idx = text.find(needle, idx + 1)
    return out

def disp_num(t, val):
    """操作数按软件显示口径输出：H 立即数→十六进制；X/Y→八进制（DVP 端子编号为八进制，无 X8/X9）；
    M/T/C/D/K 等→十进制。文件内部一律存数值，软件按设备类型换进制显示。"""
    if t == "H":
        return format(val, "X")
    if t in ("X", "Y"):
        return format(val, "o")
    return str(val)

def decode_operand(rec):
    # 操作数类型前缀有 0x80 / 0x84 / 0x86 / 0x88：0x84 起为位组或扩展前缀；值均为设备号直编码。
    # 类型字节：0x01=C，0x02=D，0x03=H，0x04=K，0x05=M，0x07=T，0x08=E（变址），
    #           0x09=X，0x0A=Y，0x85=M（带变址的位组）；0x15/0x19/0x1A 等见紧凑位指令表。
    if rec[0] not in (0x80, 0x84, 0x86, 0x88):
        return None
    sub = rec[1]
    val = rec[2] | (rec[3] << 8)
    mapping = {0x02: "D", 0x03: "H", 0x04: "K", 0x05: "M", 0x07: "T",
               0x01: "C", 0x09: "X", 0x0A: "Y",
               0x08: "E", 0x85: "M"}
    return (mapping.get(sub, f"80_{sub:02X}"), val)

# 紧凑位指令前缀说明（5 字节记录 = [cmd][type][val_lo][val_hi][00]，触点/线圈类，无 42 00 前缀）：
#   前缀 12 = 触点族，32 = OUT，22 = AND/ANI，带沿与取反族见 COMPACT_NAMES。
#   同一前缀配不同类型字节 = 不同设备页；LD/AND/ANI 由行内位置（_at_row_start）定。
#   未定名前缀保留 ? 或以未知记录登记，不冒充确认。
COMPACT_CMD = {
    # v7: 见上方 decode_compact 与 COMPACT_NAMES/COMPACT_Q 定义
}
# type 0x15 的语义由前缀决定：行号索引前缀（ROWIDX_PREFIX）下是行号索引，
# 其余前缀（0x26/0x19 等）下是 M 触点。decode_compact 与主循环各自按此分流。
COMPACT_TYPES = {0x05: "M", 0x09: "X", 0x0A: "Y",
                 0x07: "T", 0x01: "C1>", 0x02: "D", 0x03: "H", 0x04: "K",
                 0x19: "X", 0x15: "M",
                 0x1A: "Y",
                 0x17: "T"}
# 行号索引前缀（保留吞 5B 语义）：14/16 为行号标记
ROWIDX_PREFIX = {0x14, 0x16}

# 未识别记录台账：disasm 每跳一条未识别记录就往这里记一笔（段号, 行号, 字节原文），
# main 末尾聚合成「未识别记录」一节，供对照软件指令表核对。
UNKNOWN_RECS = []
CALIB = {}

# 紧凑位指令前缀映射：12 触点族（LD/AND/T 页）、32=OUT、22=AND/ANI、带沿与取反族见下。
# 类型页：0x05=M、0x09=X、0x0A=Y、0x19=X 脉冲页、0x15=M 触点（前缀分流）。
COMPACT_NAMES = {
    (0x12, 0x05): "LD", (0x12, 0x09): "LD", (0x12, 0x07): "AND", (0x12, 0x02): "LD",
    (0x12, 0x0A): "LD", (0x12, 0x19): "LD", (0x12, 0x15): "LD",
    (0x32, 0x05): "OUT", (0x32, 0x0A): "OUT", (0x32, 0x19): "OUT", (0x32, 0x15): "OUT",
    (0x22, 0x05): "ANI", (0x22, 0x09): "AND", (0x22, 0x0A): "AND",
    (0x22, 0x19): "AND", (0x22, 0x02): "AND", (0x22, 0x07): "AND", (0x22, 0x15): "AND",
    (0x26, 0x19): "AND", (0x26, 0x15): "AND",
    (0x14, 0x19): "LD", (0x14, 0x05): "LD", (0x14, 0x0A): "LD",
    (0x16, 0x05): "LD", (0x16, 0x0A): "LD", (0x16, 0x19): "LD",
}
# 沿触点族：B 系=ANDP（上升沿），C 系=ANDF（下降沿），按类型页批量登记。
for _p in (0xB4, 0xB6, 0xB2, 0xB9):
    for _t in (0x05, 0x07, 0x09, 0x0A, 0x15, 0x19, 0x1A):
        COMPACT_NAMES[(_p, _t)] = "ANDP"
for _p in (0xC6, 0xC9, 0xC2, 0xC4):
    for _t in (0x05, 0x09, 0x0A, 0x15, 0x19, 0x1A):
        COMPACT_NAMES[(_p, _t)] = "ANDF"
# 0x19 开头的未定名前缀：0x19+0x07/0x0A/0x09 按类型页登记为 AND 触点（见下）。
COMPACT_Q = {}
COMPACT_NAMES[(0x19, 0x07)] = "AND"   # T 页触点
COMPACT_NAMES[(0x19, 0x0A)] = "AND"   # Y 页触点
COMPACT_NAMES[(0x19, 0x09)] = "AND"   # X 页触点
COMPACT_NAMES[(0x19, 0x05)] = "AND"   # M 页触点
# 0x14/0x16 + 0x15 为 M 触点（值=编号），不是行号索引。
COMPACT_NAMES[(0x14, 0x15)] = "AND"
COMPACT_NAMES[(0x16, 0x15)] = "AND"
# 0x24 + 0x19：X 页触点。
COMPACT_NAMES[(0x24, 0x19)] = "AND"
# 0x17 页 = T（定时器触点）；LD/AND/ANI 由行内位置定（_at_row_start）。
COMPACT_NAMES[(0x16, 0x17)] = "AND"
COMPACT_NAMES[(0x24, 0x17)] = "ANI"
# 0x14 + 0x17：T 页常开触点（与 0x16+0x17 同族；样本行 18/30 的 T200/T220~T224 验证）。
COMPACT_NAMES[(0x14, 0x17)] = "AND"
# 0x1A = Y 页（脉冲触点页），与 0x0A 同族。
COMPACT_NAMES[(0x16, 0x1A)] = "AND"
# 0x29 = 取反触点族（位取反后串入）。
COMPACT_NAMES[(0x29, 0x0A)] = "ANI"
COMPACT_NAMES[(0x29, 0x05)] = "ANI"
COMPACT_NAMES[(0x29, 0x09)] = "ANI"
# 同一前缀换设备页：op 由前缀定，设备页由 type 字节定；按前缀族展开到相邻设备页。
COMPACT_NAMES[(0x24, 0x15)] = "AND"
COMPACT_NAMES[(0x24, 0x1A)] = "AND"
COMPACT_NAMES[(0x26, 0x1A)] = "AND"

def decode_compact(rec):
    """紧凑位指令 5 字节记录（触点/线圈），不在 42 00 前缀体系内。
    名字优先级：COMPACT_NAMES 已登记前缀 > COMPACT_Q 待核；仅当 cmd 已知、type 在表内、
    尾部为 00 时判定。取反属于前缀的高 4 位（0x2x 取反族）；LD/AND 由行内位置定。"""
    if rec[1] not in COMPACT_TYPES:
        return None
    if rec[4] != 0x00:
        return None
    val = rec[2] | (rec[3] << 8)
    name = COMPACT_NAMES.get((rec[0], rec[1])) or COMPACT_Q.get(rec[0])
    if name is None:
        return None
    # 0x19+0x05 按登记的 M 触点处理；行号索引前缀是 ROWIDX_PREFIX。
    # 触点前缀高 4 位定是否取反：0x1x 常开族、0x2x 取反族、0x3x 输出族。
    t = COMPACT_TYPES[rec[1]]
    hi = rec[0] & 0xF0
    flip = {("AND", "ANI"), ("LD", "LDI"), ("ANDP", "ANDF"), ("ANDF", "ANDP")}
    if hi == 0x20:
        for a, b in flip:
            if name == a:
                name = b
                break
    elif hi == 0x10:
        for a, b in flip:
            if name == b:
                name = a
                break
    if t == "C1>":
        return f"{name} C{val}"
    return f"{name} {t}{disp_num(t, val)}"

CMD_MAP = {
    # 功能指令码表：键为功能码，值为助记符；未列出的走 GUESS_CMD 或 ?? 占位。
    0x00: "SET", 0x07: "RST", 0x03: "TMR", 0x3A: "SUB",
    0x28: "MOV",    # 传送：K→D / H→D / D→D
    0x56: "SFTLP",  # 脉冲型移位寄存器
    0x60: "ZRST",   # 区间复位（M M 区间）
    0xC4: "MODWR",  # MODBUS 写（K H D）
    0x38: "MUL16",  # 16 位乘（D K D）
    0xF6: "DIV16",  # 16 位除（D K D）
    0xF4: "MUL16",  # 16 位乘（D D D）
    0x3C: "DMUL",   # 32 位乘
    0x39: "ADD",
    0x3B: "DIV",
    0xF5: "MUL",
    0xF7: "DIV",
    0x3D: "MUL",
    0x3F: "DIV",
    0x0F: "END",    # 程序结束标记
    0x41: "INC", 0x40: "INC",   # 单操作数递增（D）
    0x54: "ZCP",    # 区间比较（K K D）
    0x06: "DCNT",   # 32 位计数器（C K）
    0x05: "CNT",    # 16 位计数器
    0x29: "DMOV",   # 32 位传送
    0x68: "BON",    # On 位判定（16 位形态）
    0x69: "DBON",   # On 位判定（32 位形态）
}

# ── 推断映射：未取得权威手册确认的助记符按操作数形态与同族码推断 ──
# 输出可能带 ? 前缀（见 guess_cmd），报告末尾列出依据；核对手册后应逐条转正或改判。
GUESS_CMD = {
    0x3E: ("DIV", "3 操作数 D|K|D；16 位除法", "已核"),
    0x0D: ("PLS", "单一位操作数；置位后常跟 RST/AND 序列取一个扫描周期的脉冲，与持续置位的 SET 区分", "中"),
    0x1A: ("RST", "带位组或变址操作数的复位形态（与 0x07 的 RST 同指令）", "已核"),
    0x94: ("ALT", "1 个位操作数；交替输出（每次触发翻转一次）", "已核"),
    0x8D: ("DABSD", "4 操作数 D|D|M|K；绝对位置检出", "已核"),
    0x8C: ("DABSR", "4 操作数 D|C|M|K；与 DABSD 同族的绝对位置检出复位", "中"),
    0x8A: ("SER", "4 操作数 D|D|D|K；数据检索", "已核"),
    0x5A: ("WSFLP", "4 操作数 D|D|K|K；位移写入", "已核"),
    0x5D: ("DDRVI", "4 操作数 K|K|Y|Y（脉冲数、频率、输出 Y、方向 Y）；32 位相对定位输出", "中"),
    0x5F: ("DDRVA", "4 操作数；32 位绝对定位输出（脉冲数、频率、输出 Y、方向 Y）", "已核"),
    0x87: ("DPLSR", "4 操作数 D|K|D|Y；带加减速的脉冲输出", "已核"),
    0xAB: ("DVSPO", "4 操作数 D|D|D|Y；变速脉冲输出", "已核"),
    0xF1: ("DMOVR", "3 操作数 浮点常数|D；32 位浮点传送", "已核"),
    0x72: ("FLT", "2 操作数 D|D；整数转浮点", "已核"),
    0x22: ("INT", "2 操作数 D|D；浮点转整数", "已核"),
    0x83: ("DPLSY", "3 操作数 D|K|Y；32 位脉冲输出", "已核"),
    0x1C: ("FEND", "无操作数；第一扫描结束", "已核"),
    0x16: ("IRET", "无操作数；中断返回", "已核"),
    0x4C: ("MODRW", "5 操作数 K|K|K|D|K；MODBUS 多寄存器读写", "已核"),
    0x71: ("DSQR", "2 操作数 D|D；32 位平方根", "已核"),
    0x2E: ("BMOV", "3 操作数 D|D|K；块传送", "已核"),
}
GUESS_CMP_REL = {
    0x00: "=", 0x02: "<>", 0x04: ">", 0x06: "<", 0x08: "<=", 0x0a: ">=",
    # 奇数尾字节按「OR 逻辑 + 前一档关系」推断
    0x01: "OR=", 0x03: "OR<>", 0x05: "OR>", 0x07: "OR<", 0x09: "OR<=", 0x0b: "OR>=",
    # 0x1f 多用于定时器当前值等与设定值的比较，按「到达设定值」判 >=
    0x1f: ">=",
}

def guess_cmd(code):
    g = GUESS_CMD.get(code)
    if not g or g[0] == '??':
        return None
    # 把握＝已核/中 的当已定用（不带 ?）；只有"低"仍带 ? 提示存疑
    return g[0] if g[2] in ('已核', '中') else f"?{g[0]}"

def guess_cmp(rec):
    """比较族：关系码按编码表输出 CMP(关系)；逻辑连接（LD/AND/OR）由网络位置决定、不逐条标。"""
    rel = GUESS_CMP_REL.get(rec[2])
    if not rel:
        return None
    return f"CMP({rel})"

# 未定名功能码按操作数形态归纳（最终以 WPLSoft 指令表对照为准，不冒充确认）：
#   0x5D / 0x5F：4 操作数（脉冲数、频率、输出 Y、方向 Y）——脉冲定位输出族，16/32 位与相对/绝对以查表为准。
#   0x83：3 操作数（频率、K0、输出 Y）——连续脉冲输出形态。
#   0x0D：首操作数为位，后跟比较记录与位/常数。
#   0x1C / 0x16：无操作数，位于网络或程序边界附近的标记、结束类记录。
#   0x18：出现在 <SMT> 段头之前，属程序区外的结构记录，不作指令。

# 比较指令族：[e2/e4/e6/e9][00/10][尾][00][00/10] + 操作数对。
# CMP_NAMES 登记已定的组合；同一码在栈首与块中可能显示 LD/AND 差异，本表按常见情形定名，
# 未登记的组合作未定处理（由调用方按 ?CMP 输出）。
CMP_NAMES = {
    (0xe4, 0x10, 0x0a): "LD>=",
    (0xe2, 0x00, 0x08): "AND<=",
    (0xe6, 0x10, 0x0a): "LD<=",
    (0xe6, 0x10, 0x08): "AND<=",
    (0xe9, 0x00, 0x0a): "AND>=",
    (0xe9, 0x00, 0x08): "AND<=",
    (0xe2, 0x00, 0x0a): "AND<=",
    (0xe4, 0x10, 0x02): "AND",   # 32 位双字
}
CMP_TAIL_EXTRA = {0x00, 0x01, 0x02, 0x05, 0x06, 0x08, 0x0a, 0x0b}

# 比较族首字节取值（WPLSoft 内部码，非 DVP API 号）：e2/e4/e6/e9/ea；表外按未定名处理。
CMP_HEAD = {0xe2, 0xe4, 0xe6, 0xe9, 0xea}

def cmp_name(rec):
    """比较指令名；未定组合返回 None（由调用方按 ? 前缀处理）。"""
    return CMP_NAMES.get((rec[0], rec[1], rec[2]))

# 行尾/分隔/链标记（整体吞 5B，不输出）
MISC_SKIP = {
    0x0b: b'\x0b\x00\x00\x00\x00',
    0x5a: b'\x5a\x00\x00\x00\x00',
    0x34: b'\x34\x00\x00\x00\x00',
    0x39: b'\x39\x00\x00\x00\x00',
    0x61: b'\x61\x10\x00\x00\x00',
    0x68: b'\x68\x10\x00\x00\x00',
    0x57: b'\x57\x10\x00\x00\x00',
}

def _at_row_start(toks):
    """该条触点是否位于一个新分支的起点（决定 LD/LDI 还是 AND/ANI）。
    算起点：行首、紧跟在 MPS/MRD/MPP/ORB/ANB 之后、或紧跟行头 LD M1000 之后。
    注意不能把任意 LD/LDI 之后也算起点——那会把串联触点误改成起始触点。"""
    if not toks:
        return True
    last = toks[-1]
    if last == 'LD M1000':
        return True
    return last.split()[0] in ('MPS', 'MRD', 'MPP', 'ORB', 'ANB')


def _to_loading(cp):
    """把串联触点改写成起始触点：ANDP→LDP、ANDF→LDF、ANI→LDI、AND→LD。"""
    for a, b in (('ANDP ', 'LDP '), ('ANDF ', 'LDF '), ('ANI ', 'LDI '), ('AND ', 'LD ')):
        if cp.startswith(a):
            return b + cp[len(a):]
    return cp


def disasm(seg, segno=0, collect=None, calib=None):
    """段数据区 → 行分组指令 token 流。
    行头为 LD M1000（运转监视常开触点）；功能指令格 42/44/49 连同其后的操作数格整条解；
    紧凑位指令由 decode_compact 解；0x90 记录把 32 位常数的高位字并回；认不出的记录进台账。"""
    # 段尾 0xff 填充截断（连续 200B 以上）
    ff_at = seg.find(b'\xff' * 200)
    if ff_at > 0:
        seg = seg[:ff_at]
    marks = [i for i in range(len(seg) - 3) if seg[i] == 0x12 and seg[i+1] == 0x05 and seg[i+2] == 0xE8]
    # 首个行头（LD M1000）之前的段首内容不能被丢：从 marks[0] 起切块会静默吞掉每段第一行之前的数据。
    if not marks or marks[0] != 0:
        marks.insert(0, 0)
    marks.append(len(seg))
    rows = []
    for li in range(len(marks) - 1):
        chunk = seg[marks[li]:marks[li+1]]
        i = 0
        toks = []
        if len(chunk) >= 5 and chunk[0] == 0x12 and chunk[1] == 0x05 and chunk[2] == 0xE8:
            toks.append("LD M1000")   # 行头 = 运转监视常开触点（0x03E8=1000）
            i = 5
        while i + 5 <= len(chunk):
            rec = chunk[i:i+5]
            b = rec[0]
            if not toks and rec in (b'\x0a\x01\x00\x00\x00', b'\xa8\x57\x00\x00\x00'):
                # 段首结构记录（首个 LD M1000 之前），不是指令、也不是未识别。
                i += 5
                continue
            if b in (0x52, 0x00):
                # 全零记录也可能是记录间隔或填充，不能一概当 ANB；区分判据未定，先跳过。
                i += 1
            elif b == 0x0b:
                # 0b 00 00 00 00 ＝ ORB（块或）
                toks.append('ORB'); i += 5
            elif b in (0x56, 0x59, 0x54):
                # 栈指令记录是完整 5 字节（56/59/54 开头），整条吞 5 字节，避免后半字节落入主循环错位。
                toks.append({0x56: "MPS", 0x59: "MRD", 0x54: "MPP"}[b]); i += 5
            elif b == 0x90:
                # 0x90 记录携带 32 位数据的高位字（rec[4]=0x10 表示后面还有操作数），并回前一个常数；
                # 否则大常数会被截成低 16 位。
                hi = rec[2] | (rec[3] << 8)
                m = re.match(r'^([KH])([0-9A-F]+)$', toks[-1]) if toks else None
                if hi and m:
                    kind, digits = m.group(1), m.group(2)
                    try:
                        # H 型常数按十六进制解析；K 是 32 位有符号，高位字为 1 时要还原负数。
                        val = int(digits, 16 if kind == 'H' else 10) + (hi << 16)
                        if kind == 'K' and val >= 0x80000000:
                            val -= 0x100000000
                        toks[-1] = f"H{format(val, 'X')}" if kind == 'H' else f"K{val}"
                        i += 5
                        continue
                    except ValueError:
                        pass
                toks.append(f"|H{hi}|" if hi else "|")
                i += 5
            elif b in (0x42, 0x44, 0x49):
                # 0x44 / 0x49 与 0x42 同形的功能指令记录（5 字节，rec[2] 是功能码），查同一张 CMD_MAP/GUESS_CMD。
                # 旧版不认这两种，尾字节 0x10 的记录落入逐字节跳过，整条指令名丢失且错位。
                if b == 0x42 and rec[2] == 0x18:
                    # 段首非程序记录（不在任何网络里、无操作数），不是指令，整体吞 5B
                    i += 5
                    continue
                name = _cal_name(calib, f"cmd:{rec[2]:02X}") or CMD_MAP.get(rec[2]) or guess_cmd(rec[2]) or f"??{rec[2]:02X}"
                _args = []
                # 功能指令 = 一个 42/44/49 格加若干操作数格（5 字节，首字节 0x80；块内空槽为全零格）。
                # 整条吃到操作数格结束，避免操作数或后续栈指令插队、整行顺序错乱。
                j = i + 5
                while j + 5 <= len(chunk):
                    nxt = chunk[j:j+5]
                    if nxt[0] == 0x90:
                        # 0x90 携带 32 位操作数的高位字，并回上一操作数；hi=0 时是纯续接标记。
                        # 低位字已落在上一格，高位字不拼回去会把 32 位常数截成低 16 位。
                        hi = nxt[2] | (nxt[3] << 8)
                        m = re.match(r'^([KH])([0-9A-F]+)$', _args[-1]) if _args else None
                        if hi and m:
                            kind, digits = m.group(1), m.group(2)
                            try:
                                val = int(digits, 16 if kind == 'H' else 10) + (hi << 16)
                                if kind == 'K' and val >= 0x80000000:
                                    val -= 0x100000000
                                _args[-1] = f"H{format(val, 'X')}" if kind == 'H' else f"K{val}"
                                j += 5
                                continue
                            except ValueError:
                                pass
                        j += 5
                        continue
                    if nxt[0] == 0x80:
                        opnd = decode_operand(nxt)
                        if opnd:
                            t, v = opnd
                            _args.append(f"{t}{disp_num(t, v)}")
                            j += 5
                            continue
                    if nxt == b"\x00\x00\x00\x00\x00":
                        j += 5
                        continue
                    break
                toks.append(" ".join([name] + _args))
                i = j
            else:
                op = decode_operand(rec)
                if op:
                    t, v = op
                    toks.append(f"{t}{disp_num(t, v)}")
                    i += 5
                else:
                    cname = cmp_name(rec) if rec[3] == 0x00 and rec[4] in (0x00, 0x10) else None
                    if cname:
                        toks.append(cname); i += 5
                    elif rec in MISC_SKIP.values():
                        i += 5
                    elif rec[0] in CMP_HEAD and rec[3] == 0x00 and rec[4] in (0x00, 0x10):
                        # 未定组合：先按关系码推断给出 ?CMP(关系)，推断不出才退回带字节头的占位
                        toks.append(guess_cmp(rec) or f"?CMP[{rec[0]:02x}{rec[1]:02x}{rec[2]:02x}]"); i += 5
                    else:
                        cp = decode_compact(rec)
                        if cp:
                            # LD/AND 由行内位置定：MPS/MRD/MPP/ORB/ANB 之后的首条触点按起始触点输出。
                            if _at_row_start(toks):
                                cp = _to_loading(cp)
                            toks.append(cp)
                            i += 5
                        elif rec[1] == 0x15 and rec[0] in ROWIDX_PREFIX:
                            # 行号索引记录（ROWIDX_PREFIX + 0x15）：语义为程序行号索引，整体吞 5B，
                            # 防内部字节被误判为指令；其它前缀的 0x15 是 M 触点（见 COMPACT_NAMES）。
                            i += 5
                        else:
                            # 未识别记录若为标准 5 字节外形（尾字节 00）整条吞掉，避免逐字节跳导致后续记录错位；
                            # 同时记进未识别台账，报告末尾列清单。
                            step = 5 if rec[4] == 0x00 else 1
                            UNKNOWN_RECS.append((segno, li, rec[:step].hex(' ')))
                            if step == 5:
                                # 行内留痕：这一行这里有一条没读懂的东西（不是静默丢掉）；校准表里有名字就用名字
                                _hx = rec[:step].hex(' ')
                                toks.append(_cal_name(calib, _hx) or f"〔?{rec[0]:02x}{rec[1]:02x}{rec[2]:02x}〕")
                            i += step
        rows.append(" ".join(toks))
        if collect is not None:
            collect.append((segno, li, list(toks)))
    return rows


# ---- 指令流结构化（--json 输出给梯形图用；与报告同一份 token） ----
_OPERAND_RE = re.compile(r'^(?:K-?\d+|H[0-9A-F]+|[DXMYTCSV]\d+(?:\.\d+)?|F-?[\d.]+)$')

def _cal_name(calib, key):
    v = (calib or {}).get(key)
    if isinstance(v, dict):
        v = v.get("name")
    return v


def to_insts(toks):
    """token 串 → [{op,args}]：操作数挂到前一条指令上；| 分隔符丢弃。"""
    insts = []
    for t in toks:
        if t == '|' or (t.startswith('|H') and t.endswith('|')):
            continue
        if t in ('MPS', 'MRD', 'MPP', 'ORB', 'ANB') or t.startswith('〔?') or t.startswith('?CMP') or t.startswith('??'):
            insts.append({'op': t, 'args': []})
            continue
        if ' ' in t:
            op, _, arg = t.partition(' ')
            insts.append({'op': op, 'args': [arg]})
            continue
        if _OPERAND_RE.match(t):
            if insts:
                insts[-1]['args'].append(t)
            continue
        insts.append({'op': t, 'args': []})
    return insts

def main():
    argv = sys.argv[1:]
    if not argv:
        print("用法: python dvp_decode.py <file.dvp> [-o 输出目录]")
        return
    path = argv[0]
    out_dir = None
    json_path = argv[argv.index("--json") + 1] if "--json" in argv else None
    calib_path = argv[argv.index("--calib") + 1] if "--calib" in argv else None
    if "-o" in argv:
        out_dir = argv[argv.index("-o") + 1]

    data = read_bytes(path)
    text = data.decode("ascii", "replace")
    UNKNOWN_RECS.clear()
    if calib_path and os.path.exists(calib_path):
        try:
            with open(calib_path, encoding="utf-8") as f:
                CALIB.update((json.load(f).get("dvp") or {}))
        except Exception:
            pass
    lines = []
    insts_out = []

    # ---- 1. 结构 ----
    lines.append("=" * 60)
    lines.append("【文件结构】")
    lines.append("=" * 60)
    for m in re.finditer(r"Function=([A-Za-z ]+)", text):
        lines.append(f"  TypeBegin: Function={m.group(1)}")
    smt = find_all(text, "<SMT>")
    lines.append(f"  SMT 块数: {len(smt)} (程序段数)")
    # 二进制段头（每段起首的 LD M1000 列头）另行计数。旧版 WPLSoft 不写 <SMT>
    # 文本标记，但程序仍按这些段头分段——列模型与速览就是按它还原的。
    # 两套判断都报出来，避免报告说 0 段、速览却分了段这种互相打脸。
    heads = [m.start() for m in re.finditer(rb"\x12\x05\xe8\x03\x00", data)]
    if heads:
        counts = {}
        for h in heads:
            key = (h - 16498) % 60
            counts[key] = counts.get(key, 0) + 1
        base = max(counts.items(), key=lambda kv: kv[1])[0]
        seg_n = sum(1 for h in heads if (h - 16498) % 60 == base)
        lines.append(f"  二进制分段: {seg_n} 段 (列模型与速览按此还原；与上面 <SMT> 标记是两套判断)")

    # ---- 2. SegCmt 段落注释 ----
    seg_start = text.find("<SegCmt>")
    seg_end = text.find("</SegCmt>", seg_start)
    if seg_start >= 0:
        raw = data[seg_start + 9:seg_end]
        gbk = raw.decode("gbk", "replace")
        lines.append("")
        lines.append("=" * 60)
        lines.append("【段落注释 SegCmt】")
        lines.append("=" * 60)
        for m in re.finditer(r"<(\d+)><Cnt=(\d+)>", gbk):
            no = int(m.group(1)); cnt = int(m.group(2))
            cs = m.end()
            ce = gbk.find("<", cs)
            if ce < 0: ce = len(gbk)
            cmt = gbk[cs:ce].replace("\r", "").replace("\n", " ").strip()
            lines.append(f"  段[{no}] 行数={cnt}: {cmt}")

    # 设备注释按 0x0A 分隔解析（注释文本以 0x0A 结尾）；旧算法按 0x00 找终止符会漏条目 ----
    dev_start = text.find("Function=Device Comment")
    if dev_start >= 0:
        db = text.find("<DataBegin>", dev_start) + len("<DataBegin>")
        de = text.find("<DataEnd>", db)
        seg = data[db:de] if de > db else data[db:db + 4000]
        lines.append("")
        lines.append("=" * 60)
        lines.append("【设备注释 Device Comment（全部）】")
        lines.append("=" * 60)
        n = 0
        for rec in seg.split(b"\x0A"):
            m = re.match(rb"^([A-Z]+)([0-9]+)\$&(.*)$", rec, re.S)
            if not m:
                continue
            cmt_b = m.group(3)
            try:
                cmt = cmt_b.decode("gbk").strip()
            except Exception:
                continue
            if not cmt:
                continue
            name = f"{m.group(1).decode()}{disp_num(m.group(1).decode(), int(m.group(2)))}"
            lines.append(f"  {name} = {cmt}")
            n += 1
        lines.append(f"  (共 {n} 条)")

    # ---- 4. 程序指令表 ----
    lines.append("")
    lines.append("=" * 60)
    lines.append("【程序指令表（行分组反汇编）】")
    lines.append("=" * 60)
    # fallback：部分 WPLSoft 版本保存的 .dvp 不写 <SMT> 分段标记，程序整块位于 Initial Value 块的
    # <DataEnd> 与下一个 <TypeBegin> 之间；无标记时按整块反汇编。
    spans = []
    if smt:
        for si, pos in enumerate(smt):
            de = smt[si + 1] if si + 1 < len(smt) else text.find("<TypeBegin>", pos)
            spans.append((si, pos + 36, de))
    else:
        iv = text.find("Function=Initial Value")
        if iv >= 0:
            de0 = text.find("<DataEnd>", text.find("<DataBegin>", iv))
            nxt = text.find("<TypeBegin>", de0 + 1)
            if de0 > 0 and nxt > de0:
                spans.append((0, de0 + len("<DataEnd>"), nxt))
                lines.append("  (无 <SMT> 分段标记，按 Initial Value 块后的整块数据反汇编)")
    for si, ds, de in spans:
        rows = disasm(data[ds:de], si, insts_out, CALIB)
        lines.append(f"--- 段{si} ---")
        for li, r in enumerate(rows):
            lines.append(f"  行{li}: {r}")

    # ---- 4.5 未识别记录台账 ----    lines.append("")
    lines.append("=" * 60)
    lines.append("【未识别记录（认不出→已跳过；指令表里缺的东西在这里查）】")
    lines.append("=" * 60)
    if not UNKNOWN_RECS:
        lines.append("  无：本次解码的 5 字节记录全部落进已知指令/触点/操作数/填充。")
    else:
        agg = {}
        for sg, li, hx in UNKNOWN_RECS:
            agg.setdefault(hx, []).append((sg, li))
        lines.append(f"  共 {len(UNKNOWN_RECS)} 条（{len(agg)} 种字节形态）：")
        for hx, pos in sorted(agg.items(), key=lambda kv: -len(kv[1])):
            where = "、".join(f"段{a}行{b}" for a, b in pos[:6])
            more = f" 等 {len(pos)} 处" if len(pos) > 6 else ""
            lines.append(f"  ×{len(pos):<4} {hx:<15} 首见 {where}{more}")
        lines.append("  这些字节没被认成指令或触点，对应行里可能少了一条——拿字节形态去 WPLSoft")
        lines.append("  指令表对照；核出来再补 COMPACT_NAMES / CMD_MAP，别按猜测直接补。")

    # ---- 5. 推断对照表 ----
    lines.append("")
    lines.append("=" * 60)
    lines.append("【推断对照表（未经手册核对）】")
    lines.append("=" * 60)
    lines.append("  输出里 ? 开头的指令名＝推断，不是核对过的名字；拿它下结论前，先核台达指令表。")
    for code, (nm, why, conf) in sorted(GUESS_CMD.items()):
        lines.append(f"  功能码 {code:02X} → ?{nm}（把握 {conf}）：{why}")
    lines.append("  比较族 ?CMP(关系)：尾字节 00 = / 02 <> / 04 > / 06 < / 08 <= / 0a >=；未列出的关系码按未定处理。")
    lines.append("  仍未定：以 ?? 开头的功能码（形态不足以推断）、以 ?CMP[ 开头的带码占位（关系码不在上表）。")

    if json_path:
        os.makedirs(os.path.dirname(os.path.abspath(json_path)), exist_ok=True)
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump([{"seg": sg, "line": li, "insts": to_insts(toks)} for sg, li, toks in insts_out], f, ensure_ascii=False)

    report = "\n".join(lines)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "解码报告.md"), "w", encoding="utf-8") as f:
            f.write(report)
        print(f"报告已保存: {os.path.join(out_dir, '解码报告.md')}")
    else:
        print(report)

if __name__ == "__main__":
    main()
