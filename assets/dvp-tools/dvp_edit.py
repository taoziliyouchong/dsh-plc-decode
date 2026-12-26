# -*- coding: utf-8 -*-
"""台达 WPLSoft .dvp 受控直改工具（实验性；只写新文件，不动原件）。

支持：
  info    只读：定位文件头里的已用格子字节数、格子列数、行表、Device Comment 数。
  rows    只读：列出各行起始列、列数、起始步号与步数（行号从 1 起，供 add-network 选模板/插入点）。
  comments 读写 Device Comment：GBK 明文 `地址$&批注` 行；只重建这段文字。
  patch   等长替换程序格子里的 5 字节记录，必须给精确旧/新记录与预期命中数。
  add-net 按本工程同构行模板新增一条网络：克隆一行插到指定行之后（默认 END 前），
          更新头部已用格子字节数与行表步号；可只在新行内换 5 字节格，可同时改批注。
  add-rung 指令级新增一条网络：给触点与 OUT 线圈（显示地址）自动生成 5 字节记录，
          按步数插入一行并更新行表/END/头部；支持 dry-run 与同时写批注。
  address 校验显示地址并换算内部值（X/Y 按八进制，拒收 8/9；Y10 ↔ 8）。
  check   只读静态复核：基线 vs 改后，检查格式不变量并汇总实际差异。

边界：本工具只改指定文字、等长记录或按同构模板新增行，不支持在已有行内插列/删列、
移动/删除行或改其它头部字段；不负责编译、不判断梯形图语义；
改后能否被 WPLSoft 打开用 plc-hidden-open（隐藏窗口）实开验证；编译、运行由用户确认。
"""
import argparse
import difflib
import hashlib
import json
import os
import re
import struct
import sys
from pathlib import Path

CELL = 5
COL = 60
LD_M1000 = bytes.fromhex("1205e80300")
COMMENT_HEAD = b"Function=Device Comment\n"
DATA_BEGIN = b"<DataBegin>\n"
DATA_END = b"<DataEnd>"
ADDR_RE = re.compile(r"^([A-Za-z]+)(\d+)\$&(.*)$")
ADDR_ARG_RE = re.compile(r"^[A-Za-z]{1,4}\d{1,5}$")
DISPLAY_DEV_RE = re.compile(r"^([A-Za-z]+)([0-9]+)$")
OCTAL_DEVS = {"X", "Y"}


class DvpError(Exception):
    pass


def sha(data):
    return hashlib.sha256(data).hexdigest()


def format_display_addr(dev, val):
    dev = str(dev).upper()
    return dev + (format(int(val), "o") if dev in OCTAL_DEVS else str(int(val)))


def parse_display_addr(text):
    """按软件显示地址解析：X/Y 为八进制（拒收 8/9），其余十进制；返回 (设备, 内部值, 规范显示)。"""
    s = str(text or "").strip()
    m = DISPLAY_DEV_RE.match(s)
    if not m:
        raise DvpError("地址写法不合法: %r（用显示地址，如 M0、Y0、D100）" % (text,))
    dev = m.group(1).upper()
    digits = m.group(2)
    if dev in OCTAL_DEVS:
        if any(ch in "89" for ch in digits):
            raise DvpError("非法台达 %s 地址（八进制）：%s；%s 号只能 0-7（如 Y10 对应内部值 8）" % (dev, s, dev))
        val = int(digits, 8)
    else:
        val = int(digits, 10)
    return dev, val, format_display_addr(dev, val)


def find_base(data):
    """程序格子图基址 = 第一列的 LD M1000 行首；其前 5 字节是 u32 已用格子字节数。"""
    pos = 0
    while True:
        i = data.find(LD_M1000, pos)
        if i < 0:
            break
        if i >= 5 and i + 5 <= len(data):
            n = struct.unpack_from("<I", data, i - 5)[0]
            if n >= COL and n % COL == 0 and i + n <= len(data):
                return i, n
        pos = i + 1
    raise DvpError("找不到有效的程序格子图起点（首列 LD M1000 或头部已用长度不合法）")


def parse_table(data, base, grid_bytes):
    """定位并解析行表：u32 count + count × (u32 col, u32 step)。

    不写死绝对偏移：从格子图末尾往后扫描，要求首项(0,0)、列号严格递增、
    步号严格递增、最后一项列号=已用列数（哨兵）。命中应唯一。
    """
    used_cols = grid_bytes // COL
    hits = []
    start = base + grid_bytes + 1
    stop = len(data) - 8
    for off in range(start, stop):
        count = struct.unpack_from("<I", data, off)[0]
        if count < 2 or count > 20000:
            continue
        end = off + 4 + 8 * count
        if end > len(data):
            continue
        raw = data[off + 4:end]
        if len(raw) != 8 * count:
            continue
        first_col, first_step = struct.unpack_from("<II", raw, 0)
        if first_col != 0 or first_step != 0:
            continue
        last_col, last_step = struct.unpack_from("<II", raw, len(raw) - 8)
        if last_col != used_cols:
            continue
        ok = True
        prev_c = prev_s = -1
        entries = []
        for k in range(count):
            c, s = struct.unpack_from("<II", raw, 8 * k)
            if c < 0 or c > used_cols or s < 0 or c <= prev_c or s <= prev_s:
                ok = False
                break
            entries.append((c, s))
            prev_c, prev_s = c, s
        if ok:
            # sentinel step is a capacity/top marker; preceding real rows still strictly increase
            hits.append((off, entries))
            if len(hits) > 1:
                break
    if len(hits) != 1:
        # 不同 WPLSoft 版本/机型的保存变体可能没有这套行表，或索引编码不同。
        # 不猜：返回 None；头部/格子图/设备批注仍可独立工作，但行级修改不支持。
        return None
    return hits[0]


def parse_comment_block(data):
    m = data.find(COMMENT_HEAD)
    if m < 0:
        raise DvpError("找不到 Function=Device Comment 段")
    s = data.find(DATA_BEGIN, m)
    if s < 0:
        raise DvpError("Device Comment 段缺少 <DataBegin>")
    s += len(DATA_BEGIN)
    e = data.find(DATA_END, s)
    if e < 0:
        raise DvpError("Device Comment 段缺少 <DataEnd>")
    raw = data[s:e]
    if not raw.endswith(b"\n"):
        raise DvpError("Device Comment 正文不是以换行结束")
    text = raw.decode("gbk")
    lines = text.splitlines()
    if "".join(x + "\n" for x in lines).encode("gbk") != raw:
        raise DvpError("Device Comment 不是规范的 LF 分行 GBK 文本，拒绝改写")
    return s, e, lines


def layout(data):
    with_edit = isinstance(data, (bytes, bytearray))
    base, grid_bytes = find_base(data)
    used_cols = grid_bytes // COL
    if base + grid_bytes > len(data):
        raise DvpError("已用格子字节数超出文件")
    table = parse_table(data, base, grid_bytes)
    table_off, entries = table if table is not None else (None, None)
    cs, ce, lines = parse_comment_block(data)
    comments = {}
    duplicates = []
    for line in lines:
        m = ADDR_RE.match(line)
        if not m:
            continue
        key = (m.group(1) + m.group(2)).upper()
        if key in comments:
            duplicates.append(key)
        comments[key] = m.group(3)
    return {
        "length": len(data), "sha256": sha(data), "base": base,
        "grid_bytes": grid_bytes, "used_cols": used_cols, "table_off": table_off,
        "table_off": table_off, "entries": entries,
        "table_count": len(entries) if entries is not None else None,
        "comment_start": cs, "comment_end": ce, "comment_lines": len(lines),
        "comments": comments, "duplicate_comments": duplicates,
    }


def cmd_info(args):
    data = Path(args.file).read_bytes()
    L = layout(data)
    print("文件:", args.file)
    print("长度:", L["length"], "SHA256:", L["sha256"])
    print("程序格子基址: %d；头部已用格子字节数: %d＝%d列×%d" % (L["base"], L["grid_bytes"], L["used_cols"], COL))
    if L["entries"] is not None:
        print("行表偏移: %d；count=%d；哨兵=(%d,%d)" % (L["table_off"], L["table_count"], *L["entries"][-1]))
    else:
        print("行表: 未识别此保存变体的行表编码（不猜、不做行级修改）；头部已用格子字节数与Device Comment仍可独立核对。")
    print("Device Comment: %d行，可识别地址%d条%s" % (
        L["comment_lines"], len(L["comments"]), "，重复地址: " + ",".join(L["duplicate_comments"]) if L["duplicate_comments"] else ""))
    print("  （只读结构信息；不代表已通过 WPLSoft 打开/编译）")


def _insert_comment(lines, addr, text):
    m = re.match(r"^([A-Z]+)(\d+)$", addr)
    pref, num = m.group(1), int(m.group(2))
    same = []
    for i, line in enumerate(lines):
        mm = ADDR_RE.match(line)
        if mm and mm.group(1).upper() == pref:
            same.append((i, int(mm.group(2))))
    if not same:
        # 器件族首次出现：放到首个字母序更大的族前，否则末尾
        for i, line in enumerate(lines):
            mm = ADDR_RE.match(line)
            if mm and mm.group(1).upper() > pref:
                lines.insert(i, addr + "$&" + text)
                return
        lines.append(addr + "$&" + text)
        return
    for i, n in same:
        if n > num:
            lines.insert(i, addr + "$&" + text)
            return
    lines.insert(same[-1][0] + 1, addr + "$&" + text)


def apply_comment_updates(data, updates):
    """在给定字节上重建设备批注段，返回 (新字节, 新增, 改写, 删除)；其余字节逐字节不动。"""
    s, e, lines = parse_comment_block(data)
    if not isinstance(updates, dict) or not updates:
        raise DvpError("updates 必须是非空对象 {地址: 批注}")
    norm = {}
    for addr, text in updates.items():
        a = parse_display_addr(addr)[2]
        if not ADDR_ARG_RE.match(a):
            raise DvpError("地址格式不合法: %r" % addr)
        if not isinstance(text, str) or "\n" in text or "\r" in text:
            raise DvpError("批注必须是单行字符串: %s" % a)
        try:
            text.encode("gbk")
        except UnicodeEncodeError as ex:
            raise DvpError("批注含 GBK 不能表示的字符（%s）: %s" % (a, ex))
        norm[a] = text.strip()
    idx = {}
    for i, line in enumerate(lines):
        m = ADDR_RE.match(line)
        if m:
            idx.setdefault((m.group(1) + m.group(2)).upper(), i)
    changed = added = removed = 0
    to_remove = []
    for a in sorted(norm, key=lambda x: (re.match(r"^([A-Z]+)(\d+)$", x).group(1), int(re.match(r"^([A-Z]+)(\d+)$", x).group(2)))):
        text = norm[a]
        if a in idx:
            if text == "":
                to_remove.append(idx[a]); removed += 1
            else:
                newline = a + "$&" + text
                if lines[idx[a]] != newline:
                    lines[idx[a]] = newline; changed += 1
        elif text != "":
            _insert_comment(lines, a, text); added += 1
            # indices shift; rebuild map for any later existing targets
            idx = {}
            for i, line in enumerate(lines):
                m = ADDR_RE.match(line)
                if m:
                    idx.setdefault((m.group(1) + m.group(2)).upper(), i)
    for i in sorted(to_remove, reverse=True):
        del lines[i]
    new_block = "".join(x + "\n" for x in lines).encode("gbk")
    new_data = data[:s] + new_block + data[e:]
    # 程序/头部/尾部结构不得变：除注释正文外应逐字节相同
    assert new_data[:s] == data[:s] and new_data[len(new_data) - (len(data) - e):] == data[e:]
    # 改写后的文件也要能通过结构解析（注释区长度已变）
    layout(new_data)
    return new_data, added, changed, removed


def set_comments(src, out, updates):
    data = Path(src).read_bytes()
    if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(out)):
        raise DvpError("输出路径不能等于输入；本工具只写新文件")
    new_data, added, changed, removed = apply_comment_updates(data, updates)
    Path(out).write_bytes(new_data)
    print("输出:", out, "长度:", len(new_data), "SHA256:", sha(new_data))
    print("批注新增 %d 条，改写 %d 条，删除 %d 条；程序区/头部/尾部逐字节未动。" % (added, changed, removed))
    print("提示：批注能否在 WPLSoft 显示、保存后保留，需要用 plc-hidden-open 实开验证。")


def patch_records(src, out, changes):
    data = Path(src).read_bytes()
    if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(out)):
        raise DvpError("输出路径不能等于输入；本工具只写新文件")
    base, grid_bytes = find_base(data)
    if not isinstance(changes, list) or not changes:
        raise DvpError("changes 必须是非空数组")
    mp = {}
    expects = {}
    for k, ch in enumerate(changes):
        try:
            old = bytes.fromhex(ch["from"].replace(" ", ""))
            new = bytes.fromhex(ch["to"].replace(" ", ""))
        except Exception:
            raise DvpError("changes[%d]: from/to 必须是 10 位十六进制（5字节）" % k)
        if len(old) != CELL or len(new) != CELL:
            raise DvpError("changes[%d]: 只支持等长 5 字节记录" % k)
        if old == new:
            raise DvpError("changes[%d]: from 与 to 相同" % k)
        if old in mp:
            raise DvpError("changes[%d]: from 重复" % k)
        exp = ch.get("expect")
        if not isinstance(exp, int) or exp <= 0:
            raise DvpError("changes[%d]: expect 必须是正整数（精确命中数）" % k)
        mp[old] = new
        expects[old] = exp
    buf = bytearray(data)
    hits = {old: 0 for old in mp}
    changed_cells = []
    end = base + grid_bytes
    for off in range(base, end, CELL):
        rec = bytes(buf[off:off + CELL])
        if rec in mp:
            buf[off:off + CELL] = mp[rec]
            hits[rec] += 1
            changed_cells.append((off - base, rec.hex(), mp[rec].hex()))
    bad = [(k.hex(), hits[k], expects[k]) for k in mp if hits[k] != expects[k]]
    if bad:
        raise DvpError("命中数不符，未写文件：" + "; ".join("%s 命中%d期望%d" % x for x in bad))
    new_data = bytes(buf)
    layout(new_data)
    Path(out).write_bytes(new_data)
    print("输出:", out, "长度:", len(new_data), "SHA256:", sha(new_data))
    for old, new in mp.items():
        print("  %s -> %s：命中%d条" % (old.hex(), new.hex(), hits[old]))
    print("只改了程序格子内指定的等长记录；是否保持逻辑/可编译以 WPLSoft 实开或编译为准。")


def _row_spans(L):
    """返回 [(起始列, 列数, 起始步, 步数或 None)]，不含哨兵；最后一行是 END 行。"""
    entries = L["entries"]
    if entries is None:
        raise DvpError("该保存变体的行表编码未识别，不做行级修改")
    real = entries[:-1]
    out = []
    for i, (c, st) in enumerate(real):
        nxt_col, nxt_step = (real[i + 1] if i + 1 < len(real) else entries[-1])
        step_len = (nxt_step - st) if i + 1 < len(real) else None
        out.append((c, nxt_col - c, st, step_len))
    return out


def _is_end_row(data, L, row):
    c, n, _, _ = row
    base = L["base"]
    raw = data[base + c * 60:base + (c + n) * 60]
    cells = [raw[i:i + 5] for i in range(0, len(raw), 5)]
    return b"\x42\x00\x0f\x00\x00" in cells  # 42000f0000 = END


def cmd_rows(args):
    data = Path(args.file).read_bytes()
    L = layout(data)
    if L["entries"] is None:
        print("行表: 未识别此保存变体的行表编码（不猜、不做行级修改）。")
        return
    spans = _row_spans(L)
    print("行数: %d（含最后一行 END；行号从 1 起）" % len(spans))
    for i, (c, n, st, sl) in enumerate(spans):
        note = " END行" if i == len(spans) - 1 and _is_end_row(data, L, (c, n, st, sl)) else ""
        print("行%d: 起始列=%d 列数=%d 起始步=%d 步数=%s%s"
              % (i + 1, c, n, st, "END" if sl is None else sl, note))


def add_network(src, out, template_row, insert_after_row=None, replacements=None, updates=None):
    """按同构行模板新增一条网络：克隆一行在插入点前插入一列块，更新头部已用格子字节数与行表。

    - template_row 1 起，必须是非 END 行；新行逐字节复制模板行（可先用 replacements 在新行内换 5 字节格）。
    - insert_after_row 1 起；默认插在 END 行之前（即最后业务行之后）。
    - 新行步数=模板行步数（模板起始步与下一行起始步之差）；其后各行步号同加该差值；哨兵步号是容量标记不改。
    """
    data = Path(src).read_bytes()
    if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(out)):
        raise DvpError("输出路径不能等于输入；本工具只写新文件")
    L = layout(data)
    entries = L["entries"]
    if entries is None:
        raise DvpError("该保存变体的行表编码未识别：不做行级增改（不能用 add-network）")
    spans = _row_spans(L)
    nrows = len(spans)
    end_idx = nrows - 1
    if not _is_end_row(data, L, spans[end_idx]):
        raise DvpError("最后一行不是 END 行（找不到 END 记录）：不猜插入点，拒绝新增")
    if not isinstance(template_row, int) or template_row < 1 or template_row > nrows:
        raise DvpError("template_row 必须是 1..%d 的整数" % nrows)
    t_idx = template_row - 1
    if t_idx == end_idx:
        raise DvpError("template_row 不能是 END 行")
    if insert_after_row is None:
        insert_after_row = end_idx  # 1 起行号：END 行的前一行
    if not isinstance(insert_after_row, int) or insert_after_row < 1 or insert_after_row > end_idx:
        raise DvpError("insert_after_row 必须是 1..%d 的整数（不能插到 END 行之后）" % end_idx)
    insert_idx = insert_after_row  # 行号 → entries 下标（插入点之后那一行）
    tcol, tlen, tstep, tstep_len = spans[t_idx]
    if not tstep_len or tstep_len <= 0:
        raise DvpError("模板行步数无法从行表得出（需要下一真实行的起始步）")
    delta = tstep_len
    k = tlen
    base = L["base"]
    grid_bytes = L["grid_bytes"]
    pcol = entries[insert_idx][0]
    insert_step = entries[insert_idx][1]
    raw = bytearray(data[base + tcol * 60:base + (tcol + k) * 60])
    if replacements:
        if not isinstance(replacements, list) or not replacements:
            raise DvpError("replacements 必须是非空数组")
        mp = {}
        for j, ch in enumerate(replacements):
            try:
                old = bytes.fromhex(ch["from"].replace(" ", ""))
                new = bytes.fromhex(ch["to"].replace(" ", ""))
            except Exception:
                raise DvpError("replacements[%d]: from/to 必须是 10 位十六进制（5字节）" % j)
            if len(old) != CELL or len(new) != CELL or old == new:
                raise DvpError("replacements[%d]: 需要不同的等长 5 字节旧/新记录" % j)
            if old in mp:
                raise DvpError("replacements[%d]: from 重复" % j)
            exp = ch.get("expect")
            if not isinstance(exp, int) or exp <= 0:
                raise DvpError("replacements[%d]: expect 必须是正整数（模板行内精确命中数）" % j)
            mp[old] = (new, exp)
        hits = {old: 0 for old in mp}
        for off in range(0, len(raw), CELL):
            rec = bytes(raw[off:off + CELL])
            if rec in mp:
                raw[off:off + CELL] = mp[rec][0]
                hits[rec] += 1
        bad = [(o.hex(), hits[o], mp[o][1]) for o in mp if hits[o] != mp[o][1]]
        if bad:
            raise DvpError("新行内换格命中数不符，未写文件：" + "; ".join("%s 命中%d期望%d" % x for x in bad))
    new_entries = []
    for i, (c, st) in enumerate(entries):
        if i < insert_idx:
            new_entries.append((c, st))
        elif i == insert_idx:
            new_entries.append((pcol, insert_step))
            new_entries.append((c + k, st + delta))
        elif i == len(entries) - 1:  # 哨兵：列号随格子平移，步号是容量标记不改
            new_entries.append((c + k, st))
        else:
            new_entries.append((c + k, st + delta))
    old_grid = data[base:base + grid_bytes]
    ins_cut = pcol * 60
    new_grid = old_grid[:ins_cut] + bytes(raw) + old_grid[ins_cut:]
    new_grid_bytes = len(new_grid)
    table_bytes = struct.pack("<I", len(new_entries)) + b"".join(struct.pack("<II", c, s) for c, s in new_entries)
    tail_off = L["table_off"] + 4 + 8 * len(entries)
    new_data = (data[:base - 5] + struct.pack("<I", new_grid_bytes) + data[base - 1:base]
                + new_grid + data[base + grid_bytes:L["table_off"]] + table_bytes + data[tail_off:])
    L2 = layout(new_data)
    if L2["entries"] != new_entries or L2["grid_bytes"] != new_grid_bytes:
        raise DvpError("内部校验失败：重建后的行表/头部不一致，未写文件")
    added = changed = removed = 0
    if updates:
        new_data, added, changed, removed = apply_comment_updates(new_data, updates)
    Path(out).write_bytes(new_data)
    print("输出:", out, "长度:", len(new_data), "SHA256:", sha(new_data))
    print("新增网络：模板=行%d（起始列%d，%d列，步数%d）" % (template_row, tcol, k, delta))
    print("插入位置：第%d行之后（新行起始列=%d，起始步=%d）" % (insert_after_row, pcol, insert_step))
    print("行表：%d行 → %d行；已用格子字节数 %d → %d（%d列 → %d列）"
          % (nrows, nrows + 1, grid_bytes, new_grid_bytes, grid_bytes // COL, new_grid_bytes // COL))
    print("END 行起始列 %d → %d；END 起始步 %d → %d；哨兵步号（容量标记）不变"
          % (entries[-2][0], entries[-2][0] + k, entries[-2][1], entries[-2][1] + delta))
    if replacements:
        print("新行内换格：%d 条" % len(replacements))
    if updates:
        print("同时改批注：新增 %d 条，改写 %d 条，删除 %d 条" % (added, changed, removed))
    print("提示：步号由本工程行表相邻步号差推出；改后必须跑 check，再用 WPLSoft 实开/编译确认。")


CONTACT_ENC = {
    # 设备: (常开前缀, 常开类型, 常闭前缀, 常闭类型)；前缀/类型来自样本与本工程解码表
    "M": (0x16, 0x15, 0x22, 0x05),
    "Y": (0x16, 0x1A, 0x22, 0x0A),
    "X": (0x16, 0x19, 0x22, 0x09),
    "T": (0x16, 0x17, 0x24, 0x17),
}
COIL_ENC = {"M": (0x32, 0x05), "Y": (0x32, 0x0A)}
EDGE_ENC = {
    # 设备: (上升沿前缀, 类型, 下降沿前缀, 类型)；样本 X6/X5/X7 与 M 边沿验证
    "M": (0xB4, 0x15, 0xC6, 0x15),
    "X": (0xB4, 0x19, 0xC6, 0x19),
    "Y": (0xB4, 0x1A, 0xC6, 0x1A),
    "T": (0xB2, 0x07, 0xC6, 0x07),
}
SET_HEADER = bytes.fromhex("420000d000")
RST_HEADER = bytes.fromhex("4200070000")
CONTACT_OPS = ("LD", "LDI", "AND", "ANI", "LDP", "ANDP", "LDF", "ANDF")
COIL_OPS = ("OUT", "SET", "RST")


def _bit_record(prefix, typ, val):
    if not (0 <= val <= 0xFFFF):
        raise DvpError("位设备编号超出 0..65535: %d" % val)
    return bytes([prefix, typ, val & 0xFF, (val >> 8) & 0xFF, 0x00])


def _parse_rung_spec(spec):
    """接受 'LD M0; AND M1; OUT Y0' 字符串或 {contacts:[{op,addr}], coil:{op,addr}}。"""
    items = []
    if isinstance(spec, str):
        text = spec.replace("\r", ";").replace("\n", ";").replace("，", ";").replace(",", ";")
        parts = [p.strip() for p in re.split(r"[;；]", text) if p.strip()]
        for p in parts:
            toks = p.split()
            if len(toks) != 2:
                raise DvpError("逻辑项写法不对: %r（每项如 'AND M1'，多项用分号隔开）" % p)
            items.append((toks[0].upper(), toks[1]))
    elif isinstance(spec, dict):
        contacts = spec.get("contacts") or []
        coil = spec.get("coil")
        if not isinstance(contacts, list) or not contacts:
            raise DvpError("contacts 必须是非空数组")
        for j, c in enumerate(contacts):
            if isinstance(c, str):
                toks = c.split()
                if len(toks) != 2:
                    raise DvpError("contacts[%d] 写法不对: %r" % (j, c))
                items.append((toks[0].upper(), toks[1]))
            elif isinstance(c, dict):
                items.append((str(c.get("op") or c.get("kind") or "").upper(), str(c.get("addr") or c.get("address") or "")))
            else:
                raise DvpError("contacts[%d] 必须是 {op,addr} 或字符串" % j)
        if not isinstance(coil, dict):
            raise DvpError("coil 必须是 {op,addr}（如 {\"op\":\"OUT\",\"addr\":\"Y10\"}）")
        items.append((str(coil.get("op") or coil.get("kind") or "").upper(), str(coil.get("addr") or coil.get("address") or "")))
    else:
        raise DvpError("rung 必须是字符串或 {contacts, coil}")
    if not items:
        raise DvpError("rung 不能为空")
    return items


def build_rung_records(rung):
    """解析 rung 并生成 5 字节记录、步数权重与回读（add_rung 与单测共用；不读文件）。"""
    items = _parse_rung_spec(rung)
    coil_op, coil_addr = items[-1]
    contacts = items[:-1]
    if coil_op not in COIL_OPS:
        raise DvpError("add-rung 第一版线圈只支持 OUT/SET/RST（M/Y）；其它线圈或功能指令请用 add-network 克隆同构行模板")
    if not contacts:
        raise DvpError("add-rung 至少需要一个触点")
    if contacts[0][1].upper() == "M1000" and contacts[0][0] in ("LD", "LDI"):
        contacts = contacts[1:]
    if not contacts:
        raise DvpError("去掉行头 LD M1000 后没有触点")
    recs = [LD_M1000]
    shown = ["LD M1000"]
    details = []
    contact_steps = 0
    for i, (op, addr) in enumerate(contacts):
        if op in ("OR", "ORI", "ORB", "ANB"):
            raise DvpError("add-rung 不生成 OR/ORB 并联分支：DVP 的并联由格子图列/格位置编码，线性记录列表不能可靠表达；请用 add-network 克隆工程里同构的并联行模板")
        if op not in CONTACT_OPS:
            raise DvpError("第%d个触点指令不支持: %r（第一版支持位触点 LD/LDI/AND/ANI/LDP/ANDP/LDF/ANDF 与 OUT/SET/RST 线圈；比较触点/定时器/指令盒/并联分支请用 add-network 克隆同构行模板）" % (i + 1, op))
        if i > 0 and op in ("LD", "LDI", "LDP", "LDF"):
            raise DvpError("只有第一个触点可用 LD/LDI/LDP/LDF，后面串接触点请用 AND/ANI/ANDP/ANDF: %r" % (op,))
        dev, val, canon = parse_display_addr(addr)
        if dev not in CONTACT_ENC:
            raise DvpError("第%d个触点设备不支持: %s（第一版支持 M/X/Y/T）" % (i + 1, dev))
        if op in ("LDP", "ANDP", "LDF", "ANDF"):
            rise = op in ("LDP", "ANDP")
            if dev not in EDGE_ENC:
                raise DvpError("第%d个边沿触点设备不支持: %s（支持 M/X/Y/T）" % (i + 1, dev))
            rp, rt, fp, ft = EDGE_ENC[dev]
            recs.append(_bit_record(rp if rise else fp, rt if rise else ft, val))
            shown_op = ("LDP" if rise else "LDF") if i == 0 else ("ANDP" if rise else "ANDF")
            contact_steps += 2
        else:
            no_pre, no_ty, nc_pre, nc_ty = CONTACT_ENC[dev]
            nc = op in ("LDI", "ANI")
            recs.append(_bit_record(nc_pre if nc else no_pre, nc_ty if nc else no_ty, val))
            shown_op = ("LDI" if nc else "LD") if i == 0 else ("ANI" if nc else "AND")
            contact_steps += 1
        shown.append("%s %s" % (shown_op, canon))
        details.append("%s %s（%s 内部值 %d）" % (shown_op, canon, dev, val))
    dev, val, canon = parse_display_addr(coil_addr)
    if dev not in COIL_ENC:
        raise DvpError("线圈设备不支持: %s（add-rung 第一版 OUT/SET/RST 只支持 M/Y）" % dev)
    if coil_op == "OUT":
        pre, ty = COIL_ENC[dev]
        recs.append(_bit_record(pre, ty, val))
        coil_steps = 1
    else:
        recs.append(SET_HEADER if coil_op == "SET" else RST_HEADER)
        recs.append(bytes([0x80, 0x05 if dev == "M" else 0x0A, val & 0xFF, (val >> 8) & 0xFF, 0x00]))
        coil_steps = 4
    shown.append("%s %s" % (coil_op, canon))
    details.append("%s %s（%s 内部值 %d）" % (coil_op, canon, dev, val))
    steps = 1 + contact_steps + coil_steps
    return {
        "records": recs, "shown": shown, "details": details, "steps": steps, "cells": len(recs),
        "coil_op": coil_op, "contact_steps": contact_steps, "coil_steps": coil_steps,
    }


def add_rung(src, out, rung, insert_after_row=None, updates=None, dry_run=False):
    """指令级新增一条网络：位触点＋线圈 → 自动生成 5 字节记录并按步长插入一行。

    支持触点 LD/LDI/AND/ANI（1 步）与 LDP/ANDP/LDF/ANDF 边沿（2 步），设备 M/X/Y/T；
    线圈 OUT（1 步）与 SET/RST（4 步，功能格头+位操作数），设备 M/Y；行头固定 LD M1000（1 步）。
    并联/ORB 由格子图列/格位置编码，不在本动作生成；比较/定时器/指令盒也不支持，明确报错并指向 add-network。
    """
    data = Path(src).read_bytes()
    if not dry_run:
        if not out:
            raise DvpError("非 dry-run 必须给 --output")
        if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(out)):
            raise DvpError("输出路径不能等于输入；本工具只写新文件")
    built = build_rung_records(rung)
    recs = built["records"]; shown = built["shown"]; details = built["details"]
    steps = built["steps"]; cells_n = built["cells"]
    coil_op = built["coil_op"]; contact_steps = built["contact_steps"]; coil_steps = built["coil_steps"]
    L = layout(data)
    entries = L["entries"]
    if entries is None:
        raise DvpError("该保存变体的行表编码未识别：不做行级增改（不能用 add-rung）")
    spans = _row_spans(L)
    nrows = len(spans)
    end_idx = nrows - 1
    if not _is_end_row(data, L, spans[end_idx]):
        raise DvpError("最后一行不是 END 行（找不到 END 记录）：不猜插入点，拒绝新增")
    if insert_after_row is None:
        insert_after_row = end_idx
    if not isinstance(insert_after_row, int) or insert_after_row < 1 or insert_after_row > end_idx:
        raise DvpError("insert_after_row 必须是 1..%d 的整数（不能插到 END 行之后）" % end_idx)
    insert_idx = insert_after_row
    cells_per_col = COL // CELL
    k = max(1, (cells_n + cells_per_col - 1) // cells_per_col)
    row_raw = b"".join(recs) + b"\x00\x00\x00\x00\x00" * (k * cells_per_col - cells_n)
    pcol = entries[insert_idx][0]
    insert_step = entries[insert_idx][1]
    new_entries = []
    for i, (c, st) in enumerate(entries):
        if i < insert_idx:
            new_entries.append((c, st))
        elif i == insert_idx:
            new_entries.append((pcol, insert_step))
            new_entries.append((c + k, st + steps))
        elif i == len(entries) - 1:  # 哨兵：列号随格子平移，步号是容量标记不改
            new_entries.append((c + k, st))
        else:
            new_entries.append((c + k, st + steps))
    base = L["base"]
    grid_bytes = L["grid_bytes"]
    old_grid = data[base:base + grid_bytes]
    ins_cut = pcol * COL
    new_grid = old_grid[:ins_cut] + row_raw + old_grid[ins_cut:]
    new_grid_bytes = len(new_grid)
    table_bytes = struct.pack("<I", len(new_entries)) + b"".join(struct.pack("<II", c, s) for c, s in new_entries)
    tail_off = L["table_off"] + 4 + 8 * len(entries)
    new_data = (data[:base - 5] + struct.pack("<I", new_grid_bytes) + data[base - 1:base]
                + new_grid + data[base + grid_bytes:L["table_off"]] + table_bytes + data[tail_off:])
    L2 = layout(new_data)
    if L2["entries"] != new_entries or L2["grid_bytes"] != new_grid_bytes:
        raise DvpError("内部校验失败：重建后的行表/头部不一致，未写文件")
    print("新增网络（指令级）：步数=%d（行头 LD M1000 1 步 + 触点 %d 步 + 线圈 %s %d 步；占 %d 格记录）" % (steps, contact_steps, coil_op, coil_steps, cells_n))
    print("逻辑回读:", " → ".join(shown))
    print("地址解析:", "；".join(details))
    print("5 字节记录:", " | ".join(r.hex(" ") for r in recs))
    if dry_run:
        print("dry-run：未写文件（去掉 --dry-run 并给 --output 才落盘）")
        return
    added = changed = removed = 0
    if updates:
        new_data, added, changed, removed = apply_comment_updates(new_data, updates)
    Path(out).write_bytes(new_data)
    print("输出:", out, "长度:", len(new_data), "SHA256:", sha(new_data))
    print("插入位置：第%d行之后（新行起始列=%d，起始步=%d，占%d列格子）" % (insert_after_row, pcol, insert_step, k))
    print("行表：%d行 → %d行；已用格子字节数 %d → %d（%d列 → %d列）"
          % (nrows, nrows + 1, grid_bytes, new_grid_bytes, grid_bytes // COL, new_grid_bytes // COL))
    print("END 行起始列 %d → %d；END 起始步 %d → %d；哨兵步号不变"
          % (entries[-2][0], entries[-2][0] + k, entries[-2][1], entries[-2][1] + steps))
    if updates:
        print("同时改批注：新增 %d 条，改写 %d 条，删除 %d 条" % (added, changed, removed))
    print("提示：步长权重按已确认样本（位触点/OUT=1，边沿触点=2，SET/RST=4）；改后必须跑 check（步数/变更范围），再用 WPLSoft 实开/编译确认。")


def _diff_spans(a, b, limit=12):
    n = min(len(a), len(b))
    spans = []
    i = 0
    while i < n and len(spans) < limit:
        if a[i] == b[i]:
            i += 1; continue
        j = i + 1
        while j < n and a[j] != b[j]:
            j += 1
        spans.append([i, j])
        i = j
    head_equal = a[:n] == b[:n]
    return spans, head_equal


def _load_dvp_decoder():
    here = Path(__file__).resolve()
    cands = [here.parent.parent / "codesys-tools"]
    try:
        cands.append(here.parents[3] / "decode" / "assets" / "delta-dvp")
    except IndexError:
        pass
    for c in cands:
        if (c / "dvp_decode.py").is_file():
            try:
                if str(c) not in sys.path:
                    sys.path.insert(0, str(c))
                import dvp_decode as DD
                return DD
            except Exception:
                return None
    return None


def _row_tokens(DD, data, L, c, n):
    raw = data[L["base"] + c * COL:L["base"] + (c + n) * COL]
    collect = []
    DD.disasm(raw, 0, collect, {})
    toks = []
    for _sg, _li, ts in collect:
        toks.extend(ts)
    return toks


def _token_weight(tok):
    """已确认步长权重的指令返回步数；未确认返回 None（该行不做步数核对，避免误报）。"""
    name = tok.split()[0]
    if name in ("LD", "LDI", "AND", "ANI", "OR", "ORI", "ORB", "MPS", "MRD", "MPP", "OUT", "END", "LDP", "LDF", "ANDP", "ANDF"):
        return 1
    if name in ("SET", "RST"):
        return 2
    if name == "MOV":
        return 3
    if name == "TMR":
        return 4
    if name == "ZRST":
        return 4
    return None


def _row_signature(data, L, row):
    c, n, _st, _sl = row
    raw = data[L["base"] + c * COL:L["base"] + (c + n) * COL]
    filler = (b"\x52\x00\x00\x00\x00", b"\x00\x00\x00\x00\x00")
    return tuple(raw[j:j + CELL].hex(" ") for j in range(0, len(raw), CELL) if raw[j:j + CELL] not in filler)


def cmd_check(args):
    base_data = Path(args.baseline).read_bytes()
    mod_data = Path(args.file).read_bytes()
    A, B = layout(base_data), layout(mod_data)
    problems = []
    if B["used_cols"] * COL != B["grid_bytes"]:
        problems.append("已用格子字节数与列数不一致")
    e = B["entries"]
    if e is not None:
        if e[0] != (0, 0) or e[-1][0] != B["used_cols"]:
            problems.append("行表首项/哨兵不符合 0 起点、哨兵列=已用列数")
        if not all(e[i][0] < e[i + 1][0] for i in range(len(e) - 1)):
            problems.append("行表列号不是严格递增")
        if not all(e[i][1] < e[i + 1][1] for i in range(len(e) - 1)):
            problems.append("行表步号不是严格递增")
    if B["duplicate_comments"]:
        problems.append("Device Comment 有重复地址: " + ",".join(B["duplicate_comments"]))
    print("基线:", args.baseline, A["length"], A["sha256"])
    print("改后:", args.file, B["length"], B["sha256"])
    print("格式:", "通过" if not problems else "不通过：" + "；".join(problems))
    def fmt_layout(x):
        if x["entries"] is None:
            return "base=%d cols=%d grid=%d table=未识别此变体" % (x["base"], x["used_cols"], x["grid_bytes"])
        return "base=%d cols=%d grid=%d table_off=%d count=%d" % (x["base"], x["used_cols"], x["grid_bytes"], x["table_off"], x["table_count"])
    print("基线 layout:", fmt_layout(A))
    print("改后 layout:", fmt_layout(B))
    print("步数与变更范围核对（按行记录签名）:")
    NEW_WEIGHTS = {"LD": 1, "LDI": 1, "AND": 1, "ANI": 1, "OUT": 1, "LDP": 2, "LDF": 2, "ANDP": 2, "ANDF": 2, "SET": 4, "RST": 4}
    if A["entries"] is None or B["entries"] is None:
        print("  跳过：行表编码未识别")
    else:
        DD = _load_dvp_decoder()
        rowsA = list(_row_spans(A))
        rowsB = list(_row_spans(B))
        sigA = [_row_signature(base_data, A, r) for r in rowsA]
        sigB = [_row_signature(mod_data, B, r) for r in rowsB]
        sm = difflib.SequenceMatcher(None, sigA, sigB, autojunk=False)
        bad_steps = []
        checked = skipped = 0
        def check_new_row(rn):
            nonlocal checked, skipped
            r = rowsB[rn]
            if r[3] is None or _is_end_row(mod_data, B, r):
                return
            toks = _row_tokens(DD, mod_data, B, r[0], r[1]) if DD else []
            if toks and all(t.split()[0] in NEW_WEIGHTS for t in toks):
                checked += 1
                exp = sum(NEW_WEIGHTS[t.split()[0]] for t in toks)
                if exp != r[3]:
                    bad_steps.append((rn + 1, r[3], exp))
            else:
                skipped += 1
        moved = 0
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                for k in range(i2 - i1):
                    ra, rb = rowsA[i1 + k], rowsB[j1 + k]
                    if ra[3] is not None and rb[3] is not None and ra[3] != rb[3]:
                        bad_steps.append((j1 + k + 1, rb[3], ra[3]))
                checked += i2 - i1
                continue
            if tag == "insert":
                for rn in range(j1, j2):
                    check_new_row(rn)
                    r = rowsB[rn]
                    print("  新增行：改后行%d（步数 %s，%d 条记录）" % (rn + 1, r[3] if r[3] is not None else "END", len(sigB[rn])))
                moved += j2 - j1
            elif tag == "delete":
                for rn in range(i1, i2):
                    print("  删除行：旧行%d（%d 条记录）" % (rn + 1, len(sigA[rn])))
                moved += i2 - i1
            else:
                print("  改动行：旧行%d..%d → 改后行%d..%d" % (i1 + 1, i2, j1 + 1, j2))
                for rn in range(j1, min(j2, j1 + 4)):
                    check_new_row(rn)
                    print("    改后行%d：%d 条记录" % (rn + 1, len(sigB[rn])))
                moved += max(i2 - i1, j2 - j1)
        if moved == 0:
            print("  行记录无增删改（批注/步号等见上）")
        else:
            print("  合计变化行 %d 行；其余行按记录签名一致" % moved)
        print("  步数核对：已核对%d行（内容未变行比对基线步长；新增/改动且为已确认步长权重指令的行按权重算），跳过%d行（含未核实步长权重的指令），不符%d行" % (checked, skipped, len(bad_steps)))
        for rn, got, exp in bad_steps[:20]:
            print("  行%d: 行表步数=%d，应为=%d（差 %+d）" % (rn, got, exp, got - exp))
        if bad_steps:
            problems.append("行步数不符 %d 行（例：行%d 表%d 应%d）" % (len(bad_steps), bad_steps[0][0], bad_steps[0][1], bad_steps[0][2]))
    # 差异定位：程序前缀按字节直接比，整体长度变化可能是文本批注或插列
    spans, eq = ([], False) if len(base_data) != len(mod_data) else _diff_spans(base_data, mod_data)
    print("总长度变化:", len(mod_data) - len(base_data), "字节")
    if len(base_data) == len(mod_data):
        print("逐字节不同区间数:", "∞" if not eq and len(spans) >= 12 else len(spans))
        for s0, s1 in spans:
            zone = "头部/格子图/尾结构/文本" if s1 <= A["comment_start"] or s0 >= A["comment_end"] else "Device Comment文本区"
            print("  [%d,%d) %d字节 zone=%s" % (s0, s1, s1 - s0, zone))
    # 注释差异
    ca, cb = A["comments"], B["comments"]
    added = sorted(set(cb) - set(ca)); removed = sorted(set(ca) - set(cb))
    changed = sorted(k for k in set(ca) & set(cb) if ca[k] != cb[k])
    print("批注差异: 新增%d 改写%d 删除%d" % (len(added), len(changed), len(removed)))
    for k in changed[:20]:
        print("  ~ %s: %s -> %s" % (k, ca[k], cb[k]))
    for k in added[:30]:
        print("  + %s: %s" % (k, cb[k]))
    for k in removed[:20]:
        print("  - %s: %s" % (k, ca[k]))
    # 只改了批注？剥掉两边的 Device Comment 正文后应完全相同
    skel_a = base_data[:A["comment_start"]] + base_data[A["comment_end"]:]
    skel_b = mod_data[:B["comment_start"]] + mod_data[B["comment_end"]:]
    only_comments = skel_a == skel_b
    print("是否只改批注、二进制其余部分逐字节相同:", "是" if only_comments else "否")
    # 程序格子记录级差异（仅等长时逐个5字节格对照，便于核对换址）
    if len(base_data) == len(mod_data) and A["base"] == B["base"] and A["used_cols"] == B["used_cols"]:
        changes = []
        for k in range(A["used_cols"] * COL // CELL):
            off = A["base"] + k * CELL
            ra, rb = base_data[off:off + CELL], mod_data[off:off + CELL]
            if ra != rb:
                changes.append((k // (COL // CELL), k % (COL // CELL), ra.hex(), rb.hex()))
        print("程序格子内不同5字节记录数:", len(changes))
        for col, cell, a, b in changes[:30]:
            print("  列%d格%d: %s -> %s" % (col, cell, a, b))
        if len(changes) > 30:
            print("  ... 其余%d条省略" % (len(changes) - 30))
    if problems:
        raise SystemExit(1)
    if B["entries"] is None:
        print("静态检查通过（仅已识别部分：头部/格子长度/批注；该保存变体的行表编码未识别，不等于完整结构自检）；不等于 WPLSoft 可打开或可编译。")
    else:
        print("静态检查通过（仅结构；不等于 WPLSoft 可打开或可编译）。")


def cmd_address(args):
    dev, val, canon = parse_display_addr(args.address)
    kind = "八进制（%s 号不含 8/9）" % dev if dev in OCTAL_DEVS else "十进制"
    print("输入: %s" % args.address)
    print("规范显示: %s；设备: %s；内部值: %d；进制: %s" % (canon, dev, val, kind))


def cmd_add_rung(args):
    if args.rung and args.rung_json:
        raise DvpError("--rung 与 --rung-json 只能给一个")
    if args.rung_json:
        spec = json.loads(Path(args.rung_json).read_text(encoding="utf-8"))
    elif args.rung:
        spec = args.rung
    else:
        raise DvpError("必须给 --rung 'LD M0; AND M1; OUT Y0' 或 --rung-json <json>")
    updates = json.loads(Path(args.updates_json).read_text(encoding="utf-8")) if args.updates_json else None
    add_rung(args.file, args.output, spec, args.insert_after_row, updates, args.dry_run)


def main():
    p = argparse.ArgumentParser(description="Delta WPLSoft .dvp 受控直改（实验性）")
    sub = p.add_subparsers(dest="cmd", required=True)
    q = sub.add_parser("info"); q.add_argument("file"); q.set_defaults(fn=cmd_info)
    q = sub.add_parser("rows"); q.add_argument("file"); q.set_defaults(fn=cmd_rows)
    q = sub.add_parser("comments"); q.add_argument("file"); q.add_argument("--updates-json", required=True); q.add_argument("--output", required=True); q.set_defaults(fn=lambda a: set_comments(a.file, a.output, json.loads(Path(a.updates_json).read_text(encoding="utf-8"))))
    q = sub.add_parser("patch"); q.add_argument("file"); q.add_argument("--changes-json", required=True); q.add_argument("--output", required=True); q.set_defaults(fn=lambda a: patch_records(a.file, a.output, json.loads(Path(a.changes_json).read_text(encoding="utf-8"))))
    q = sub.add_parser("add-network"); q.add_argument("file"); q.add_argument("--output", required=True); q.add_argument("--template-row", type=int, required=True); q.add_argument("--insert-after-row", type=int, default=None); q.add_argument("--replacements-json", default=None); q.add_argument("--updates-json", default=None); q.set_defaults(fn=lambda a: add_network(a.file, a.output, a.template_row, a.insert_after_row, json.loads(Path(a.replacements_json).read_text(encoding="utf-8")) if a.replacements_json else None, json.loads(Path(a.updates_json).read_text(encoding="utf-8")) if a.updates_json else None))
    q = sub.add_parser("address"); q.add_argument("address"); q.set_defaults(fn=cmd_address)
    q = sub.add_parser("add-rung"); q.add_argument("file"); q.add_argument("--output", default=None); q.add_argument("--rung", default=None); q.add_argument("--rung-json", default=None); q.add_argument("--insert-after-row", type=int, default=None); q.add_argument("--updates-json", default=None); q.add_argument("--dry-run", action="store_true"); q.set_defaults(fn=cmd_add_rung)
    q = sub.add_parser("check"); q.add_argument("file"); q.add_argument("--baseline", required=True); q.set_defaults(fn=cmd_check)
    a = p.parse_args()
    try:
        a.fn(a)
    except DvpError as ex:
        print("错误:", ex, file=sys.stderr)
        raise SystemExit(2)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    main()
