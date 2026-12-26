# -*- coding: utf-8 -*-
"""台达 WPLSoft .dvp 受控直改工具（实验性；只写新文件，不动原件）。

支持：
  info    只读：定位文件头里的已用格子字节数、格子列数、行表、Device Comment 数。
  comments 读写 Device Comment：GBK 明文 `地址$&批注` 行；只重建这段文字。
  patch   等长替换程序格子里的 5 字节记录，必须给精确旧/新记录与预期命中数。
  check   只读静态复核：基线 vs 改后，检查格式不变量并汇总实际差异。

边界：本工具只改指定文字或等长记录，不负责编译、不判断梯形图语义；
改后能否被 WPLSoft 打开用 plc-hidden-open（隐藏窗口）实开验证；编译、运行由用户确认。
"""
import argparse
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


class DvpError(Exception):
    pass


def sha(data):
    return hashlib.sha256(data).hexdigest()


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


def set_comments(src, out, updates):
    data = Path(src).read_bytes()
    if os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(out)):
        raise DvpError("输出路径不能等于输入；本工具只写新文件")
    s, e, lines = parse_comment_block(data)
    if not isinstance(updates, dict) or not updates:
        raise DvpError("updates 必须是非空对象 {地址: 批注}")
    norm = {}
    for addr, text in updates.items():
        a = addr.strip().upper()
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


def main():
    p = argparse.ArgumentParser(description="Delta WPLSoft .dvp 受控直改（实验性）")
    sub = p.add_subparsers(dest="cmd", required=True)
    q = sub.add_parser("info"); q.add_argument("file"); q.set_defaults(fn=cmd_info)
    q = sub.add_parser("comments"); q.add_argument("file"); q.add_argument("--updates-json", required=True); q.add_argument("--output", required=True); q.set_defaults(fn=lambda a: set_comments(a.file, a.output, json.loads(Path(a.updates_json).read_text(encoding="utf-8"))))
    q = sub.add_parser("patch"); q.add_argument("file"); q.add_argument("--changes-json", required=True); q.add_argument("--output", required=True); q.set_defaults(fn=lambda a: patch_records(a.file, a.output, json.loads(Path(a.changes_json).read_text(encoding="utf-8"))))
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
