# -*- coding: utf-8 -*-
"""
quick_edit.py — CoDeSys V3.5（含 LeadSysStudio 保存的工程）文件修改（实验性）。

用法:
    python quick_edit.py <工程.project> [输出.project] [--strip-blank] [--check]

做两件事：
  --check       只做重建自检：把每个对象负载按解析结果重新编码，与原字节比对，
                报「逐字节一致 / 不一致」。自检不过说明编码逻辑对不上，不许改写。
  --strip-blank 删掉对象记录容器里指向纯空白字符串的记录（＝ST 源码里的空行），
                输出到新的 .project（默认同目录 <原名>_快速修改.project）。

不改共享字符串表，不动其它条目。改完用 read_project.py 重新解码即可验证结构。

⚠ 实验性：改后的工程能否被 LeadSysStudio 正常打开，需要在软件里验证；
  原工程不做任何改动，出问题直接用原件。
"""
import os
import struct
import sys
import zipfile

MAGIC = b"\x02\x20\x09\x28"
HEAD_LEN = 16


def read_varint(b, i):
    v = 0
    sh = 0
    while True:
        x = b[i]
        i += 1
        v |= (x & 0x7F) << sh
        if not (x & 0x80):
            return v, i
        sh += 7
        if sh > 70:
            raise ValueError("varint too long")


def write_varint(v):
    out = bytearray()
    while True:
        x = v & 0x7F
        v >>= 7
        if v:
            out.append(x | 0x80)
        else:
            out.append(x)
            return bytes(out)


def parse_container(payload):
    """记录容器 → (type, sections, tail)；不是记录容器或解析失败返回 None。
    section = {'cfg': [int], 'recs': [(A, B, has_term)]}
    tail = 最后一个 section 之后剩余的字节：部分是「记录数之外多出的一两条引用」，
    原样保留，重建时附回末尾，否则重建会比原文件短一截。"""
    if not payload or payload[0] != 0x0F:
        return None
    try:
        t, i = read_varint(payload, 1)
    except Exception:
        return None
    if t == 0x03:
        return None
    sections = []
    last_end = i
    try:
        while i < len(payload):
            cfg = []
            while i < len(payload):
                if payload[i] == 0x0F and i + 1 < len(payload) and payload[i + 1] == 0x20:
                    break
                v, i = read_varint(payload, i)
                cfg.append(v)
            if i >= len(payload) or not cfg:
                break
            i += 2
            n = cfg[-1]
            recs = []
            for r in range(n):
                # A 是 9 字节小端整数，不是 varint+补齐。
                # 用 varint 读时低值恰好对上（1 字节 + 8 字节补零），一旦 A 的低字节
                # 带 MSB（如 159 = 9f 00 …）就会读成 31，重建出来就对不上。
                if i + 9 > len(payload):
                    return None
                A = int.from_bytes(payload[i:i + 9], "little")
                i += 9
                B, i = read_varint(payload, i)
                has_term = False
                if i < len(payload) and payload[i] == 0x20:
                    has_term = True
                    i += 1
                elif r != n - 1:
                    return None
                recs.append((A, B, has_term))
            sections.append({"cfg": cfg, "recs": recs})
            last_end = i
    except Exception:
        return None
    if not sections:
        return None
    return t, sections, payload[last_end:]


def build_container(t, sections, tail=b""):
    out = bytearray(b"\x0f")
    out += write_varint(t)
    for sec in sections:
        cfg = list(sec["cfg"])
        cfg[-1] = len(sec["recs"])
        for v in cfg:
            out += write_varint(v)
        out += b"\x0f\x20"
        for A, B, has_term in sec["recs"]:
            out += A.to_bytes(9, "little")
            out += write_varint(B)
            if has_term:
                out += b"\x20"
    out += tail
    return bytes(out)


def load_strings(data):
    """共享字符串表：count varint + 每条 (tag varint, len varint, bytes)。截断或尾随字节直接报错。"""
    i = 0
    count, i = read_varint(data, i)
    out = []
    for _ in range(count):
        _, i = read_varint(data, i)
        slen, i = read_varint(data, i)
        if i + slen > len(data):
            raise ValueError("共享字符串表截断：第 %d 条声明 %d 字节，只剩 %d 字节" % (len(out), slen, len(data) - i))
        out.append(data[i:i + slen])
        i += slen
    if i != len(data):
        raise ValueError("共享字符串表末尾多出 %d 字节" % (len(data) - i))
    return out


def split_file(raw):
    """→ (head16, payload)；长度前缀不合法或有尾随字节返回 (None, None)。
    只有 {GUID}.object / .auxiliary 这类带 16 字节头 + 4 字节 LE 长度的文件走这里；
    共享字符串表是裸 [count varint][记录...]，没有头，别用本函数。"""
    if len(raw) < HEAD_LEN + 4:
        return None, None
    ln = struct.unpack("<I", raw[HEAD_LEN:HEAD_LEN + 4])[0]
    if HEAD_LEN + 4 + ln != len(raw):
        return None, None
    return raw[:HEAD_LEN], raw[HEAD_LEN + 4:]


def join_file(head, payload):
    return head + struct.pack("<I", len(payload)) + payload


def is_blank_string(strings, bid):
    if bid >= len(strings):
        return False
    return strings[bid].strip(b" \t\r\n\x0b\x0c") == b""


def merge_decl_segments(strings, recs):
    """把同属性的声明段合并：`VAR_GLOBAL* … END_VAR` 为一个段，按段头文本归类，
    每类只留一段（用首次出现的段头），其余段的内容按原顺序接进来，多余的段头与
    END_VAR 删掉。`(* … *)` 之间的记录不参与识别（那是被注释掉的声明，原样留在尾部）。
    返回 (新记录列表, 说明)；没有可合并的返回 (原记录, None)。"""

    def txt(bid):
        return strings[bid].decode("utf-8", "replace").strip() if 0 <= bid < len(strings) else ""

    segs = []
    cur = None
    in_comment = False
    for i, (A, B, term) in enumerate(recs):
        t = txt(B)
        if in_comment:
            if "*)" in t:
                in_comment = False
            continue
        if t.startswith("(*"):
            in_comment = True
            if "*)" in t:
                in_comment = False
            continue
        if t.startswith("VAR_GLOBAL") or t == "VAR":
            if cur:
                segs.append(cur)
            cur = {"head": i, "kind": t, "end": None}
        elif t == "END_VAR" and cur:
            cur["end"] = i
            segs.append(cur)
            cur = None
    if cur is not None or len(segs) < 2:
        return recs, None
    if any(sg["end"] is None for sg in segs):
        return recs, None

    order = []
    groups = {}
    for sg in segs:
        k = sg["kind"]
        if k not in groups:
            groups[k] = []
            order.append(k)
        groups[k].append(sg)
    if all(len(groups[k]) == 1 for k in order):
        return recs, None

    out = list(recs[:segs[0]["head"]])
    for k in order:
        g = groups[k]
        out.append(recs[g[0]["head"]])
        for sg in g:
            out.extend(recs[sg["head"] + 1:sg["end"]])
        out.append(recs[g[-1]["end"]])
    out.extend(recs[segs[-1]["end"] + 1:])
    return out, f"声明段 {len(segs)} → {len(order)}"


def process(raw, strings, strip_blank, merge_decl=False):
    """→ (new_raw 或 None, 说明)"""
    head, payload = split_file(raw)
    if payload is None:
        return None, "skip: 长度前缀不合法"
    parsed = parse_container(payload)
    if parsed is None:
        return None, "skip: 不是可解析的记录容器"
    t, sections, tail = parsed

    # 先做重建自检：不删任何东西时能否逐字节还原
    rebuilt = build_container(t, sections, tail)
    if rebuilt != payload:
        return None, "ERR: 重建与原字节不一致（编码逻辑对不上，不改）"

    if not strip_blank and not merge_decl:
        return raw, "ok: 重建一致"

    notes = []
    new_sections = []
    dropped = 0
    for sec in sections:
        kept = sec["recs"]
        if merge_decl:
            kept, note = merge_decl_segments(strings, kept)
            if note:
                notes.append(note)
        if strip_blank:
            f = []
            for A, B, has_term in kept:
                if is_blank_string(strings, B):
                    dropped += 1
                    continue
                f.append((A, B, has_term))
            kept = f
        if not kept:
            # 这一段会被删空：整段原样保留。空 section（记录数 0）编辑器不认，
            # 实测这样做会让对象在 LeadSysStudio 里加载失败。
            if strip_blank:
                dropped -= len(sec["recs"])
            new_sections.append(sec)
            continue
        # section 末条记录不带终止符：后面直接接下一段的 cfg 或末尾的 tail。
        kept = list(kept)
        kept[-1] = (kept[-1][0], kept[-1][1], False)
        new_sections.append({"cfg": sec["cfg"], "recs": kept})

    msg = "；".join(notes)
    if strip_blank:
        msg = (msg + "；" if msg else "") + f"删除空白行记录 {dropped} 条"
    return join_file(head, build_container(t, new_sections, tail)), "ok: " + (msg or "无改动")


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    flags = set(a for a in sys.argv[2:] if a.startswith("--"))
    pos = [a for a in sys.argv[2:] if not a.startswith("--")]
    dst = pos[0] if pos else os.path.splitext(src)[0] + "_快速修改.project"
    check_only = "--check" in flags
    strip = "--strip-blank" in flags
    merge = "--merge-decl" in flags
    if not check_only and not strip and not merge:
        strip = True

    with zipfile.ZipFile(src) as z:
        names = z.namelist()
        blobs = {n: z.read(n) for n in names}

    st_name = "__shared_data_storage_string_table__.auxiliary"
    if st_name not in blobs:
        print("ERR: 找不到共享字符串表")
        sys.exit(2)
    # 字符串表是裸记录流：直接 [count varint][id][len][bytes]...，没有 16 字节头
    strings = load_strings(blobs[st_name])

    changed = 0
    total = 0
    errs = []
    if (strip or merge) and not check_only:
        out = {}
        for n, b in blobs.items():
            if not n.endswith(".object"):
                out[n] = b
                continue
            total += 1
            newb, note = process(b, strings, strip, merge)
            if newb is None:
                errs.append(f"{n[:8]}: {note}")
                out[n] = b
            else:
                if newb != b:
                    changed += 1
                out[n] = newb
        with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
            for n in names:
                z.writestr(n, out[n])
        print(f"输出: {dst}")
        print(f"对象 {total} 个，改写 {changed} 个；字符串表 {len(strings)} 条")
        if errs:
            print("未改动的对象：")
            for e in errs[:10]:
                print("  " + e)
    else:
        ok = bad = skip = 0
        for n, b in blobs.items():
            if not n.endswith(".object"):
                continue
            total += 1
            newb, note = process(b, strings, False, False)
            if newb is None:
                skip += 1
                if not note.startswith("skip"):
                    errs.append(f"{n[:8]}: {note}")
            else:
                ok += 1
        print(f"自检（重建不改）: 对象 {total} 个，逐字节一致 {ok}，不可解析 {skip}，不一致 {len(errs)}")
        if errs:
            for e in errs[:10]:
                print("  " + e)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    main()
