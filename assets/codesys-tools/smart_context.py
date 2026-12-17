# -*- coding: utf-8 -*-
"""西门子 S7-200 SMART 语义索引查询与核对：只读 语义索引.json / 速读.md / 地址索引.csv。

用法：
  python smart_context.py <解码目录> --list
  python smart_context.py <解码目录> --network 主程序 --net 12     # 某块某网络逐条指令
  python smart_context.py <解码目录> --block <块名>                # 整块网络摘要
  python smart_context.py <解码目录> --address M19.0
  python smart_context.py <解码目录> --symbol <符号名>
  python smart_context.py <解码目录> --check
"""
from __future__ import annotations
import argparse, csv, json, os, sys


def load(out_dir):
    p = os.path.join(out_dir, "语义索引.json")
    if not os.path.isfile(p):
        raise SystemExit("缺少 %s；请用当前版本重新解码该.smart工程。" % p)
    d = json.load(open(p, encoding="utf-8"))
    if d.get("plc") != "siemens-smart":
        raise SystemExit("不是西门子S7-200 SMART语义索引：%s" % p)
    return d


def instr_text(idx, ref):
    b = next((x for x in idx.get("blocks", []) if x.get("name") == ref.get("block")), None)
    if not b:
        return ""
    n = next((x for x in b.get("nets", []) if x.get("net") == ref.get("net")), None)
    if not n:
        return ""
    x = next((y for y in n.get("instructions", []) if y.get("index") == ref.get("index")), None)
    return x.get("text", "") if x else ""


def loc(ref):
    return "%s N%s#%s" % (ref.get("block"), ref.get("net") if ref.get("net") is not None else "-", ref.get("index"))


def check(out_dir, idx):
    bad = []
    blocks = idx.get("blocks") or []
    syms = idx.get("symbols") or []
    if not blocks:
        bad.append("没有块")
    symmap = {s.get("address"): s for s in syms}
    exp_w, exp_r = {}, {}
    seen_inst = set()
    for b in blocks:
        for n in b.get("nets", []):
            title = n.get("title") or ""
            for k, x in enumerate(n.get("instructions", []), 1):
                if x.get("index") != k:
                    bad.append("%s 指令序号不连续：第%d条" % (title, k))
                if not str(x.get("text", "")).strip():
                    bad.append("%s#%d 指令为空" % (title, k))
                key = (b.get("name"), n.get("net"), k)
                if key in seen_inst:
                    bad.append("%s#%d 重复" % (title, k))
                seen_inst.add(key)
                if set(x.get("writes", [])) & set(x.get("unknown", [])):
                    bad.append("%s#%d 同一地址既判写又标未识别" % (title, k))
                for role, store in (("writes", exp_w), ("reads", exp_r)):
                    for a in x.get(role, []):
                        store.setdefault((a, role), set()).add((b.get("name"), n.get("net"), k))
    got_refs = set()
    for s in syms:
        a = s.get("address")
        for role in ("writes", "reads"):
            for r in s.get(role, []):
                k = (r.get("block"), r.get("net"), r.get("index"))
                got_refs.add((a, role, k))
                if k not in seen_inst:
                    bad.append("符号 %s 的%s引用指向不存在的指令：%s" % (a, role, loc(r)))
                else:
                    txt = instr_text(idx, r)
                    # 原文以地址或该地址的符号名出现即合理
                    if a not in txt and not (s.get("comment") and ('"%s"' % s["comment"] in txt)):
                        bad.append("符号 %s 的%s引用在指令原文找不到操作数：%s" % (a, role, loc(r)))
    for (a, role), refs in list(exp_w.items()) + list(exp_r.items()):
        for b, n, k in refs:
            if (a, role, (b, n, k)) not in got_refs:
                bad.append("%s %s#%s 的 %s %s 未进入符号索引" % (role, b, n if n is not None else "-", k, a))
    cp = os.path.join(out_dir, "地址索引.csv")
    if not os.path.isfile(cp):
        bad.append("缺少 地址索引.csv")
    else:
        rows = list(csv.DictReader(open(cp, encoding="utf-8-sig", newline="")))
        by = {r.get("地址"): r for r in rows}
        used = [s for s in syms if s.get("writes") or s.get("reads")]
        if len(by) != len(used):
            bad.append("地址索引符号数(%d)与语义索引中程序已引用符号(%d)不一致" % (len(by), len(used)))
        for s in syms:
            if not (s.get("writes") or s.get("reads")):
                continue
            r = by.get(s["address"])
            if not r:
                bad.append("地址索引漏了 %s" % s["address"])
                continue
            w, rd = bool(s.get("writes")), bool(s.get("reads"))
            want = "RW" if w and rd else "W" if w else "R" if rd else "未用"
            if r.get("读写") != want:
                bad.append("地址索引 %s 读写应为 %s 实为 %s" % (s["address"], want, r.get("读写")))
            if bool(r.get("写于")) != w or bool(r.get("读于")) != rd:
                bad.append("地址索引 %s 写于/读于与索引不一致" % s["address"])
    qp = os.path.join(out_dir, "速读.md")
    if not os.path.isfile(qp):
        bad.append("缺少 速读.md")
    elif "西门子S7-200 SMART语义导航" not in open(qp, encoding="utf-8").read():
        bad.append("速读.md 不是SMART语义导航版本")
    cat = os.path.join(out_dir, "00-目录.md")
    if os.path.isfile(cat):
        t = open(cat, encoding="utf-8").read()
        if "语义索引.json" not in t or "AI 先读 速读.md" not in t or "每网络（块）一行，条件" in t:
            bad.append("00-目录.md 读法/文件口径未更新")
    ninst = len(seen_inst)
    nunk = sum(1 for b in blocks for n in b.get("nets", []) for x in n.get("instructions", []) if x.get("unknown"))
    print("西门子SMART语义索引：%d块 / %d网络 / %d指令 / %d符号 / 含未识别操作数指令%d条；%s" % (
        len(blocks), sum(len(b.get("nets", [])) for b in blocks), ninst, len(syms), nunk, "一致" if not bad else "有%d处问题" % len(bad)))
    for x in bad[:30]:
        print("  - " + x)
    return 0 if not bad else 1


def main(argv=None):
    for st in (sys.stdout, sys.stderr):
        try:
            st.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="西门子S7-200 SMART语义索引上下文查询")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--list", action="store_true")
    g.add_argument("--network", help="块名；配 --net N 取某网络")
    g.add_argument("--block", help="块名；列整块各网络摘要")
    g.add_argument("--address", help="地址，如 M19.0 / VD210")
    g.add_argument("--symbol", help="符号名，如 MotorSpeed")
    g.add_argument("--check", action="store_true")
    ap.add_argument("--net", type=int, default=None)
    ap.add_argument("decoded_dir")
    a = ap.parse_args(argv)
    idx = load(a.decoded_dir)
    if a.check:
        return check(a.decoded_dir, idx)
    blocks = idx["blocks"]
    if a.address or a.symbol:
        key = (a.address or a.symbol).strip()
        if a.address:
            s = next((x for x in idx["symbols"] if x["address"].lower() == key.lower()), None)
        else:
            s = next((x for x in idx["symbols"] if (x.get("comment") or x.get("name", "")).lower() == key.lower()), None)
            if not s:
                s = next((x for x in idx["symbols"] if key.lower() in (x.get("comment") or "").lower()), None)
        if not s:
            raise SystemExit("索引里没有 %s" % key)
        print("# %s %s %s" % (idx["project"], s["address"], ("(%s)" % s["comment"]) if s.get("comment") else "（无符号名）"))
        print("- 类型：%s；写%d处、读%d处" % (s.get("type", ""), len(s.get("writes", [])), len(s.get("reads", []))))
        for role, label in (("writes", "写"), ("reads", "读")):
            print("\n%s点：" % label)
            for r in s.get(role, []):
                print("  - %s | %s" % (loc(r), instr_text(idx, r)))
        # 同地址若在未识别指令里出现，单独列出，不冒充读或写
        unk = [(b["name"], n, x) for b in blocks for n in b.get("nets", []) for x in n.get("instructions", []) if s["address"] in x.get("unknown", [])]
        if unk:
            print("\n未判定读写的出现（指令识别不了，不能当读或写）：")
            for bn, n, x in unk:
                print("  - %s N%s#%s | %s" % (bn, n.get("net") if n.get("net") is not None else "-", x["index"], x["text"]))
        return 0
    if a.network or a.block:
        bn = a.network or a.block
        b = next((x for x in blocks if x["name"].lower() == bn.lower()), None)
        if not b:
            raise SystemExit("没有块 %s；可用：%s" % (bn, "、".join(x["name"] for x in blocks)))
        if a.network and a.net is not None:
            n = next((x for x in b["nets"] if x["net"] == a.net), None)
            if not n:
                raise SystemExit("块 %s 没有 Network %s" % (b["name"], a.net))
            print("# %s %s" % (idx["project"], n["title"]))
            print("主要动作：%s" % n.get("actions", ""))
            print("写：%s" % ("、".join(n.get("writes", [])) or "-"))
            print("读：%s" % ("、".join(n.get("reads", [])) or "-"))
            print("")
            for x in n["instructions"]:
                flag = ""
                if x.get("unknown"):
                    flag = "  ⚠读写未判定地址:" + ",".join(x["unknown"])
                print("%3d | %s%s" % (x["index"], x["text"], flag))
            return 0
        print("# %s %s（%d个网络）" % (idx["project"], b["name"], len(b["nets"])))
        print("| 网络 | 主要动作 | 写 | 读 |")
        print("|---|---|---|---|")
        for n in b["nets"]:
            print("| %s | %s | %s | %s |" % (n.get("net") if n.get("net") is not None else "-", n.get("actions", ""), "、".join(n.get("writes", [])[:8]) or "-", "、".join(n.get("reads", [])[:8]) or "-"))
        return 0
    print("# %s 块索引（%d块）" % (idx["project"], len(blocks)))
    print("| 块 | 网络数 | 指令数 |")
    print("|---|---:|---:|")
    for b in blocks:
        print("| %s | %d | %d |" % (b["name"], len(b["nets"]), sum(len(n["instructions"]) for n in b["nets"])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
