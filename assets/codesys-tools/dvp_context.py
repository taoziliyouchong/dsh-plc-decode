# -*- coding: utf-8 -*-
"""台达 DVP 语义索引查询与一致性核对：只读 语义索引.json / 速读.md / 地址索引.csv。

用法：
  python dvp_context.py <解码目录> --list
  python dvp_context.py <解码目录> --network 11
  python dvp_context.py <解码目录> --address D670      # 或 --symbol D670
  python dvp_context.py <解码目录> --check             # 机器核对索引与派生件
"""
from __future__ import annotations
import argparse, csv, json, os, re, sys

ADDR_RE = re.compile(r"^[XYMSTCD]\d+$")


def load(out_dir):
    p = os.path.join(out_dir, "语义索引.json")
    if not os.path.isfile(p):
        raise SystemExit("缺少 %s；请用当前版本重新解码台达工程。" % p)
    d = json.load(open(p, encoding="utf-8"))
    if d.get("plc") != "delta-dvp":
        raise SystemExit("不是台达 DVP 语义索引：%s" % p)
    return d


def refs_text(net_map, arr):
    out = []
    for r in arr:
        n = net_map.get(r["net"])
        if not n:
            continue
        ins = next((x for x in n["instructions"] if x["index"] == r["index"]), None)
        out.append("段%d#%d %s" % (r["net"], r["index"], ins["text"] if ins else ""))
    return out


def check(out_dir, idx):
    problems = []
    nets = idx.get("networks") or []
    syms = idx.get("symbols") or []
    if not nets:
        problems.append("索引没有网络")
    net_map = {}
    total = 0
    for n in nets:
        if n.get("net") in net_map:
            problems.append("网络号重复：%s" % n.get("net"))
        net_map[n.get("net")] = n
        ins = n.get("instructions") or []
        total += len(ins)
        for k, x in enumerate(ins, 1):
            if x.get("index") != k:
                problems.append("段%s 指令序号不连续：第%s条" % (n.get("net"), k))
            if not str(x.get("text", "")).strip():
                problems.append("段%s#%s 指令为空" % (n.get("net"), k))
    # 符号引用必须在对应网络指令的写/读集合里，且反向齐全
    expected = {}
    for n in nets:
        for x in n.get("instructions", []):
            for a in x.get("writes", []):
                expected.setdefault((a, "writes"), set()).add((n["net"], x["index"]))
            for a in x.get("reads", []):
                expected.setdefault((a, "reads"), set()).add((n["net"], x["index"]))
    seen_refs = set()
    for s in syms:
        a = s.get("address")
        if not ADDR_RE.match(str(a or "")):
            problems.append("符号地址非法：%s" % a)
        for role in ("writes", "reads"):
            arr = s.get(role) or []
            for r in arr:
                seen_refs.add((a, role, r.get("net"), r.get("index")))
                n = net_map.get(r.get("net"))
                if not n or not (1 <= int(r.get("index", 0)) <= len(n.get("instructions", []))):
                    problems.append("符号 %s 的%s引用越界：段%s#%s" % (a, role, r.get("net"), r.get("index")))
                else:
                    x = n["instructions"][int(r["index"]) - 1]
                    if a not in x.get(role, []):
                        problems.append("符号 %s 的%s引用与段%s#%s指令不符" % (a, role, r.get("net"), r.get("index")))
    for (a, role), refs in expected.items():
        for net, i in refs:
            if (a, role, net, i) not in seen_refs:
                problems.append("段%s#%s 的 %s %s 未进入符号索引" % (net, i, a, role))
    # 地址索引与索引同源：每个符号一行且读写计数一致
    cp = os.path.join(out_dir, "地址索引.csv")
    if not os.path.isfile(cp):
        problems.append("缺少 地址索引.csv")
    else:
        rows = list(csv.DictReader(open(cp, encoding="utf-8-sig", newline="")))
        by = {r.get("地址"): r for r in rows}
        if len(by) != len(syms):
            problems.append("地址索引符号数(%d)与语义索引(%d)不一致" % (len(by), len(syms)))
        for s in syms:
            r = by.get(s["address"])
            if not r:
                problems.append("地址索引漏了 %s" % s["address"])
                continue
            if bool(r.get("写于")) != bool(s.get("writes")) or bool(r.get("读于")) != bool(s.get("reads")):
                problems.append("地址索引 %s 的读写角色与语义索引不符" % s["address"])
            want_role = "RW" if s.get("writes") and s.get("reads") else "W" if s.get("writes") else "R" if s.get("reads") else "?"
            if r.get("读写") != want_role:
                problems.append("地址索引 %s 读写值应为 %s 实为 %s" % (s["address"], want_role, r.get("读写")))
    qp = os.path.join(out_dir, "速读.md")
    if not os.path.isfile(qp):
        problems.append("缺少 速读.md")
    else:
        q = open(qp, encoding="utf-8").read()
        if "台达DVP语义导航" not in q or "语义索引.json" not in q:
            problems.append("速读.md 不是语义导航版本")
    ip = os.path.join(out_dir, "00-索引.md")
    if os.path.isfile(ip):
        t = open(ip, encoding="utf-8").read()
        if "每网络（块）一行，条件｜动作｜读写地址" in t:
            problems.append("00-索引.md 仍是旧速读口径")
        if "语义索引.json" not in t:
            problems.append("00-索引.md 未登记语义索引")
    print("台达DVP语义索引：%d网络 / %d条指令 / %d符号 / 已识别设备注释%d条 / 未识别记录%s；%s" % (
        len(nets), total, len(syms), idx.get("notesCount", 0), idx.get("unrecognizedRecords", "未知"), "一致" if not problems else "有%d处问题" % len(problems)))
    for x in problems[:30]:
        print("  - " + x)
    return 0 if not problems else 1


def main(argv=None):
    for st in (sys.stdout, sys.stderr):
        try:
            st.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="台达DVP解码语义索引上下文查询")
    ap.add_argument("decoded_dir")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--list", action="store_true")
    g.add_argument("--network", type=int, help="段号，从1起")
    g.add_argument("--address", "--symbol", dest="address", help="器件地址，如 D670 / M9 / Y4")
    g.add_argument("--check", action="store_true", help="核对语义索引与速读/地址索引一致性")
    a = ap.parse_args(argv)
    idx = load(a.decoded_dir)
    if a.check:
        return check(a.decoded_dir, idx)
    nets = idx["networks"]
    net_map = {n["net"]: n for n in nets}
    if a.network is not None:
        n = net_map.get(a.network)
        if not n:
            raise SystemExit("没有段 %s（可选1~%s）" % (a.network, len(nets)))
        print("# %s 段%d：%s" % (idx["project"], n["net"], n.get("title", "")))
        print("主要动作：%s" % (n.get("actions") or "-"))
        print("写：%s" % ("、".join(n.get("writes", [])) or "-"))
        print("读：%s" % ("、".join(n.get("reads", [])) or "-"))
        print("")
        for x in n["instructions"]:
            flag = "  ⚠含推断/未识别标记" if re.search(r"\?|\{\?|〔\?|【\?|^[?]", x["text"]) else ""
            print("%3d | %s%s" % (x["index"], x["text"], flag))
        return 0
    if a.address:
        key = a.address.strip().upper()
        s = next((x for x in idx["symbols"] if x["address"].upper() == key), None)
        if not s:
            raise SystemExit("索引里没有 %s；先看 速读.md 或 --list。" % key)
        print("# %s %s %s" % (idx["project"], s["address"], ("(" + s["comment"] + ")") if s.get("comment") else "（无设备注释）"))
        print("- 类型：%s；写%d处、读%d处" % (s["type"], len(s.get("writes", [])), len(s.get("reads", []))))
        for role, label in (("writes", "写"), ("reads", "读")):
            print("\n%s点：" % label)
            for line in refs_text(net_map, s.get(role, [])):
                print("  - " + line)
        return 0
    # --list / 无参数：给网络地图
    print("# %s 网络索引（%d段）" % (idx["project"], len(nets)))
    print("")
    print("| 段 | 名称/短题 | 主要动作 | 写 | 读 |")
    print("|---:|---|---|---|---|")
    for n in nets:
        f = lambda x: "、".join(x[:8]) + (" …共%d" % len(x) if len(x) > 8 else "") if x else "-"
        print("| %d | %s | %s | %s | %s |" % (n["net"], n.get("title", ""), n.get("actions", ""), f(n.get("writes", [])), f(n.get("reads", []))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
