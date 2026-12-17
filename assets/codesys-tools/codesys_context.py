# -*- coding: utf-8 -*-
"""CoDeSys 解码产物的上下文查询：只读 语义索引.json / pous / raw，按问题输出相关闭包，不整本塞入上下文。

用法：
  python codesys_context.py <解码目录> --list
  python codesys_context.py <解码目录> --object <程序名>         # 程序+它调用到的动作/子块+所用符号
  python codesys_context.py <解码目录> --symbol <变量名>
  python codesys_context.py <解码目录> --address %MW20
  python codesys_context.py <解码目录> --task MainTask
可选 --max-lines 限制输出行数（默认 500，防整工程倾倒）。输出 Markdown 到标准输出。
"""
from __future__ import annotations
import argparse, json, os, re, sys

TOKEN_RE = re.compile(r"[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*")


def load(out_dir):
    p = os.path.join(out_dir, "语义索引.json")
    if not os.path.isfile(p):
        raise SystemExit("缺少 语义索引.json；请先用当前版本重新解码该工程。")
    return json.load(open(p, encoding="utf-8"))


def lines_of(out_dir, obj):
    p = os.path.join(out_dir, obj.get("file", ""))
    if not obj.get("file") or not os.path.isfile(p):
        return []
    return open(p, encoding="utf-8-sig").read().splitlines()


def find_obj(idx, name, readable=True):
    q = name.strip().lower()
    hits = [o for o in idx["objects"] if o["name"].lower() == q]
    if readable:
        hits = [o for o in hits if o.get("mode") != "raw-evidence"] or hits
    if not hits:
        raise SystemExit("找不到对象：%s" % name)
    return hits[0]


def ref_line(out_dir, objects, ref):
    o = next((x for x in objects if x.get("name") == ref["object"]), None)
    if not o:
        return ""
    lines = lines_of(out_dir, o)
    n = int(ref["line"])
    return lines[n - 1].strip() if 1 <= n <= len(lines) else ""


def emit_object(out_dir, idx, o, depth=0, seen=None, buf=None):
    if seen is None:
        seen = set()
    if buf is None:
        buf = []
    if o["guid"] in seen:
        return buf
    seen.add(o["guid"])
    indent = "  " * depth
    kind = o.get("kind", "")
    par = o.get("parent") or "根"
    buf.append("%s### %s（%s；归属：%s）" % (indent, o["name"], kind, par))
    if o.get("summary"):
        buf.append("%s说明：%s" % (indent, o["summary"]))
    if o.get("mode") == "raw-evidence":
        buf.append("%s原始串证据，非可信ST：%s" % (indent, o.get("file")))
        return buf
    calls = [c for c in o.get("calls", []) if c.get("scope") == "project"]
    if calls:
        buf.append("%s工程内调用：%s" % (indent, "、".join(sorted(set(c["target_name"] or c["name"] for c in calls)))))
    if o.get("called_by"):
        buf.append("%s被调用：%s" % (indent, "、".join(o["called_by"])))
    buf.append("%s源码：%s" % (indent, o.get("file")))
    buf.append("")
    buf.append("```iecst")
    for n, ln in enumerate(lines_of(out_dir, o), 1):
        if n <= 4 and ln.startswith("# "):
            continue
        buf.append("L%04d | %s" % (n, ln))
    buf.append("```")
    buf.append("")
    for c in calls:
        t = next((x for x in idx["objects"] if x.get("guid") == c.get("target_guid")), None)
        if t is not None:
            emit_object(out_dir, idx, t, depth + 1, seen, buf)
    return buf


def symbols_used(out_dir, idx, closure):
    names = [o["name"] for o in closure]
    text = "\n".join("\n".join(lines_of(out_dir, o)) for o in closure)
    tokens = set(m.group(0).lower() for m in TOKEN_RE.finditer(text))
    syms = []
    for s in idx.get("symbols", []):
        if s["name"].lower() not in tokens:
            continue
        # 仅本闭包内声明的局部量或项目全局声明
        if s.get("scope") in names or not s.get("scope"):
            syms.append(s)
    return syms


def main(argv=None):
    for st in (sys.stdout, sys.stderr):
        try:
            st.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="从CoDeSys语义索引取对象/符号/地址的上下文闭包")
    ap.add_argument("decoded_dir")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--object", "--pou", dest="object", help="程序/动作/功能块名（取它及其工程内调用闭包）")
    g.add_argument("--symbol", help="变量名（声明、地址、全部读写点及源码行）")
    g.add_argument("--address", help="直接地址，如 %%MW20")
    g.add_argument("--task", help="任务名（看挂载程序及职责）")
    g.add_argument("--list", action="store_true", help="列可读对象及原始串证据")
    ap.add_argument("--max-lines", type=int, default=500)
    a = ap.parse_args(argv)
    out_dir = a.decoded_dir
    idx = load(out_dir)
    objs = idx["objects"]
    out = []
    if a.list or not any((a.object, a.symbol, a.address, a.task)):
        out += ["# 对象清单（%s）" % idx.get("project", ""), "", "| 对象 | 类型 | 归属 | 模式 | 文件 |", "|---|---|---|---|---|"]
        for o in objs:
            out.append("| %s | %s | %s | %s | %s |" % (o["name"], o.get("kind", ""), o.get("parent", ""), o.get("mode", ""), o.get("file", "")))
    elif a.object:
        o = find_obj(idx, a.object)
        out += ["# 上下文闭包：%s" % o["name"], ""]
        closure = []
        # 先收集闭包再做符号关联
        seen = set()
        def collect(x):
            if x["guid"] in seen: return
            seen.add(x["guid"]); closure.append(x)
            for c in x.get("calls", []):
                if c.get("scope") == "project":
                    t = next((z for z in objs if z.get("guid") == c.get("target_guid")), None)
                    if t is not None: collect(t)
        collect(o)
        out += emit_object(out_dir, idx, o, seen=set())
        syms = symbols_used(out_dir, idx, closure)
        out += ["## 闭包涉及符号", "", "| 符号 | 类型 | 地址 | 声明对象 | 写点 | 读点 |", "|---|---|---|---|---|---|"]
        fmt = lambda arr: " ".join("%s#L%d" % (r["object"], r["line"]) for r in arr[:8]) + (" …" if len(arr) > 8 else "")
        for s in syms[:60]:
            out.append("| %s | %s | %s | %s | %s | %s |" % (s["name"], s.get("type", ""), s.get("address", "") or "", s.get("scope", ""), fmt(s.get("writes", [])), fmt(s.get("reads", []))))
        if len(syms) > 60: out.append("| …共%d个 | | | | | |" % len(syms))
    elif a.symbol or a.address:
        if a.symbol:
            key = a.symbol.strip().lower()
            syms = [s for s in idx["symbols"] if s["name"].lower() == key]
            title = "符号：%s" % a.symbol
        else:
            key = a.address.strip().upper()
            syms = [s for s in idx["symbols"] if (s.get("address") or "").upper() == key]
            title = "地址：%s" % a.address
        out += ["# " + title, ""]
        if not syms:
            out.append("索引里没有找到该符号/地址。可先 --list 或核对拼写。")
        for s in syms:
            out += ["## %s" % s["name"], "", "- 类型：%s；地址：%s；声明：%s#L%s；初值：%s" % (s.get("type", ""), s.get("address", "") or "无固定地址", s.get("file") or s.get("scope", ""), s.get("line", ""), s.get("initial", "") or "无")]
            if s.get("comment"):
                out.append("- 注释：%s" % s["comment"])
            for role, label in (("writes", "写"), ("reads", "读")):
                refs = s.get(role, [])
                out.append("- %s点（%d）：" % (label, len(refs)))
                for r in refs[:40]:
                    out.append("  - `%s.txt#L%d`：`%s`" % (r["object"], r["line"], ref_line(out_dir, objs, r)[:220]))
                if len(refs) > 40: out.append("  - …共%d处" % len(refs))
            out.append("")
    elif a.task:
        t = find_obj(idx, a.task, readable=True)
        out += ["# 任务：%s" % t["name"], "", "- 挂载：%s" % ("、".join(t.get("task_programs", [])) or "无"), "- 摘要：%s" % t.get("summary", ""), ""]
        for p in t.get("task_programs", []):
            # 挂载项可能是 命名空间.程序名；先按全名、再取末段
            hit = next((o for o in objs if o["name"].lower() == p.lower()), None) or next((o for o in objs if o["name"].lower() == p.split(".")[-1].lower()), None)
            if hit:
                out.append("- **%s**（%s）：%s" % (hit["name"], hit.get("kind", ""), hit.get("summary", "")[:180]))
            else:
                out.append("- %s（对象表中未找到同名对象，可能为库内或设备任务）" % p)
        out.append("")
    text = "\n".join(out)
    lines_all = text.splitlines()
    if len(lines_all) > a.max_lines:
        lines_all = lines_all[:a.max_lines] + ["…（已到 --max-lines=%d，仅显示前部；请缩小查询对象/符号）" % a.max_lines]
    print("\n".join(lines_all))
    return 0


if __name__ == "__main__":
    sys.exit(main())
