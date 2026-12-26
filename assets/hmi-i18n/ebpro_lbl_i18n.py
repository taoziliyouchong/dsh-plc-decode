#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""EasyBuilder Pro 文字标签库（.lbl）多语言处理器。

文件格式（威纶通 EasyBuilder Pro「文字标签库」导出，实测 V6.10.02）：
  文件头 20 字节：0F 01 FF FF 01 00 | 0C 00 | "CLabelObject"
  之后逐条：
    [字符串 名称] + [2 字节 状态数 n，小端]
    + n*24 个语言槽（24 种语言 × n 个状态）
    + [2 字节 结束标记，实测 01 80]
  字符串编码：FF FE FF + 1 字节字符数 + UTF-16LE 文本

  槽位下标：语言 L（1 起）的第 st 个状态 = 1 + (L-1)*n + st。
    语言 1 = 源语言（中文），语言 2 = 目标语言（英文）。
  例：n=1 → 中文在槽 1、英文在槽 2；n=2 → 中文在槽 1,2、英文在槽 3,4。

三个子命令（与同目录 wincc_i18n.py / fstudio_i18n.py 同一套用法）：
  scan   <a.lbl> [--out 清单.csv]
         逐条列出：标签名 / 状态 / 源语言 / 目标语言 / 分型（未译｜中文残留｜同中文｜已译）
  apply  <a.lbl> --dict 映射.tsv [--out 新.lbl] [--inplace] [--overwrite]
         按映射把目标语言槽写回；默认只补「未译 / 中文残留」，--overwrite 连「同中文 / 已译」一起覆盖
         默认不覆盖原文件，--inplace 才就地写（写前自动 .bak）
  check  <原.lbl> <新.lbl>
         结构自检：条目数/名称/状态数/槽数/结束标记全等，目标语言槽无空、无中文残留

映射文件（TSV，UTF-8，可带表头）：
  源文本<TAB>译文
  换行写 \n（字面两个字符）

退出码：0 正常；2 结构校验失败或映射缺项（有缺项时仍会写盘，只是报出来）。
"""

import argparse
import csv
import os
import re
import shutil
import sys

HEAD_LEN = 0x14
STR_MAGIC = b"\xff\xfe\xff"
MAX_CHARS = 255
LANGS = 24
SOL = 1          # 源语言槽号
TGT = 2          # 目标语言槽号

CJK_RE = re.compile(r"[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]")


# ─────────────────────────── 解析 / 重建 ───────────────────────────

def _read_str(buf, p):
    if buf[p:p + 3] != STR_MAGIC:
        return None, p
    ln = buf[p + 3]
    q = p + 4
    r = q + ln * 2
    if r > len(buf):
        return None, p
    return buf[q:r].decode("utf-16-le"), r


def parse_lbl(path):
    """返回 (header_bytes, entries)；entry = {name, tag, slots, tail}

    文件头 20 字节：首字节随版本/条目数变化（实测 0F 与 16），第 6 字节起是 0C 00 + "CLabelObject"，
    因此只校验类名，不校验首字节。
    """
    d = open(path, "rb").read()
    if d[6:20] != b"\x0c\x00CLabelObject":
        raise SystemExit("不是 EBpro 文字标签库文件（头部没有 CLabelObject）：%s" % path)
    p = HEAD_LEN
    entries = []
    while p < len(d):
        if d[p:p + 3] != STR_MAGIC:
            raise SystemExit("解析中断：偏移 0x%X 处不是字符串标记（文件可能不是 .lbl 或已损坏）" % p)
        name, p = _read_str(d, p)
        if name is None:
            raise SystemExit("解析失败：偏移 0x%X 处名称读不出来" % p)
        tag = d[p:p + 2]
        p += 2
        slots = []
        while p + 3 <= len(d) and d[p:p + 3] == STR_MAGIC:
            t, p = _read_str(d, p)
            if t is None:
                break
            slots.append(t)
        tail = d[p:p + 2]
        p += 2
        entries.append({"name": name, "tag": tag, "slots": slots, "tail": tail})
    return d[:HEAD_LEN], entries


def build_lbl(header, entries):
    out = bytearray(header)
    for e in entries:
        nm = e["name"]
        if len(nm) > MAX_CHARS:
            raise SystemExit("标签名太长（>%d 字符）：%r" % (MAX_CHARS, nm[:40]))
        out += STR_MAGIC + bytes([len(nm)]) + nm.encode("utf-16-le")
        out += e["tag"]
        for s in e["slots"]:
            if len(s) > MAX_CHARS:
                raise SystemExit("槽文本太长（>%d 字符）：%r" % (MAX_CHARS, s[:40]))
            out += STR_MAGIC + bytes([len(s)]) + s.encode("utf-16-le")
        out += e["tail"]
    return bytes(out)


def states_of(entry):
    return int.from_bytes(entry["tag"], "little")


def slot_index(lang, st, n):
    return 1 + (lang - 1) * n + st


def classify(zh, en):
    zh = zh.strip()
    en = en.strip()
    if not zh:
        return "—"
    if not en:
        return "未译"
    if CJK_RE.search(en):
        return "中文残留"
    if en == zh:
        return "同中文"
    return "已译"


# ─────────────────────────── 子命令 ───────────────────────────

def cmd_scan(args):
    _, entries = parse_lbl(args.lbl)
    rows = []
    for e in entries:
        n = states_of(e)
        if n <= 0 or n > 8:
            rows.append([e["name"], "?", "", "", "状态数异常(%d)" % n])
            continue
        for st in range(n):
            zi, yi = slot_index(SOL, st, n), slot_index(TGT, st, n)
            zh = e["slots"][zi] if zi < len(e["slots"]) else ""
            en = e["slots"][yi] if yi < len(e["slots"]) else ""
            rows.append([e["name"], st, zh, en, classify(zh, en)])

    out = args.out or os.path.splitext(args.lbl)[0] + "_清单.csv"
    with open(out, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["标签名", "状态", "源语言", "目标语言", "分型"])
        w.writerows(rows)

    from collections import Counter
    cnt = Counter(r[4] for r in rows)
    print("条目 %d，行 %d → %s" % (len(entries), len(rows), out))
    for k in ("未译", "中文残留", "同中文", "已译", "—"):
        if cnt.get(k):
            print("  %s: %d" % (k, cnt[k]))
    return 0


def _load_dict(path):
    m = {}
    with open(path, encoding="utf-8-sig") as f:
        for line in f:
            line = line.rstrip("\r\n")
            if not line or line.startswith("#"):
                continue
            if "\t" not in line:
                continue
            k, v = line.split("\t", 1)
            k = k.strip()
            v = v.replace("\\n", "\n").strip()
            if k and v and k not in ("源文本", "中文", "source"):
                m[k] = v
    return m


def cmd_apply(args):
    header, entries = parse_lbl(args.lbl)
    mapping = _load_dict(args.dict)
    changed, missing, skipped = 0, set(), 0

    for e in entries:
        n = states_of(e)
        if n <= 0 or n > 8:
            continue
        for st in range(n):
            zi, yi = slot_index(SOL, st, n), slot_index(TGT, st, n)
            if zi >= len(e["slots"]) or yi >= len(e["slots"]):
                continue
            zh = e["slots"][zi]
            en = e["slots"][yi]
            kind = classify(zh, en)
            if kind in ("—", "已译") and not args.overwrite:
                continue
            if kind == "同中文" and not args.overwrite:
                # 同中文视作未译，继续尝试
                pass
            key = zh.strip()
            if key not in mapping:
                if kind != "已译" and CJK_RE.search(key):
                    missing.add(key)
                continue
            if e["slots"][yi] == mapping[key]:
                skipped += 1
                continue
            e["slots"][yi] = mapping[key]
            changed += 1

    out = args.out
    if args.inplace:
        out = args.lbl
        bak = args.lbl + ".bak"
        if not os.path.exists(bak):
            shutil.copy2(args.lbl, bak)
            print("原文件备份 →", bak)
    data = build_lbl(header, entries)
    open(out, "wb").write(data)
    print("写入 %s（%d 字节）" % (out, len(data)))
    print("  改动槽 %d，无变化 %d" % (changed, skipped))
    if missing:
        print("  映射里缺 %d 个源文本：" % len(missing))
        for k in sorted(missing):
            print("    -", k)
        return 2
    return 0


def cmd_check(args):
    _, old = parse_lbl(args.src)
    _, new = parse_lbl(args.dst)
    ok = True
    if len(old) != len(new):
        print("条目数不一致：%d → %d" % (len(old), len(new)))
        ok = False
    diff_slots = 0
    left = 0
    for i, (a, b) in enumerate(zip(old, new)):
        if a["name"] != b["name"] or a["tag"] != b["tag"] or a["tail"] != b["tail"] \
                or len(a["slots"]) != len(b["slots"]):
            print("结构不一致：第 %d 条 %r" % (i, a["name"]))
            ok = False
            continue
        n = states_of(b)
        if n <= 0 or n > 8:
            continue
        for st in range(n):
            zi, yi = slot_index(SOL, st, n), slot_index(TGT, st, n)
            if zi < len(a["slots"]) and a["slots"][zi] != b["slots"][zi]:
                print("源语言槽被改了：%r st%d" % (b["name"], st))
                ok = False
            if yi < len(b["slots"]) and a["slots"][yi] != b["slots"][yi]:
                diff_slots += 1
            if yi < len(b["slots"]):
                zh = b["slots"][zi] if zi < len(b["slots"]) else ""
                kind = classify(zh, b["slots"][yi])
                if kind in ("未译", "中文残留"):
                    left += 1
    print("条目 %d → %d，目标语言槽改动 %d，仍缺译 %d" % (len(old), len(new), diff_slots, left))
    if left:
        ok = False
    print("结构校验:", "通过" if ok else "未通过")
    return 0 if ok else 2


def main():
    ap = argparse.ArgumentParser(description="EasyBuilder Pro 文字标签库(.lbl)多语言处理器")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("scan", help="扫出全部标签/状态与译文现状")
    s.add_argument("lbl")
    s.add_argument("--out", help="清单 CSV 输出路径")
    s.set_defaults(fn=cmd_scan)

    a = sub.add_parser("apply", help="按映射写回目标语言槽")
    a.add_argument("lbl")
    a.add_argument("--dict", required=True, help="映射 TSV：源文本<TAB>译文")
    a.add_argument("--out", help="输出文件（默认在原文件名后加 _译文）")
    a.add_argument("--inplace", action="store_true", help="就地写回（自动 .bak）")
    a.add_argument("--overwrite", action="store_true", help="连已译/同中文一起覆盖")
    a.set_defaults(fn=cmd_apply)

    c = sub.add_parser("check", help="结构自检")
    c.add_argument("src")
    c.add_argument("dst")
    c.set_defaults(fn=cmd_check)

    args = ap.parse_args()
    if args.cmd == "apply" and not args.out and not args.inplace:
        base, ext = os.path.splitext(args.lbl)
        args.out = base + "_译文" + ext
    sys.exit(args.fn(args))


if __name__ == "__main__":
    main()
