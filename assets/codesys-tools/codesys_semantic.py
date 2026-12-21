# -*- coding: utf-8 -*-
"""CoDeSys 解码产物的语义索引生成器：从可信 pous 源码提取对象角色、调用关系、声明/读写点。

输出（均在解码目录）：
  语义索引.json  —— AI/查询工具的单一结构化索引
  地址索引.csv   —— 带地址变量的声明、读写点与 POU#行号（由同一索引派生）
不解析 raw/ 原始串证据，不把库外部调用当成工程内调用。纯静态解析，结果行号对应 pous 文件实际行号。
"""
from __future__ import annotations
import csv, json, os, re, sys
from collections import defaultdict

INDEX_NAME = "语义索引.json"
ADDR_CSV_NAME = "地址索引.csv"
TOKEN_RE = re.compile(r"[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*")
ADDR_RE = re.compile(r"%[IQM][XBWDL]?\d+(?:\.\d+)?", re.I)
CONTROL_WORDS = {"IF", "THEN", "ELSE", "ELSIF", "END_IF", "CASE", "OF", "END_CASE", "FOR", "TO", "BY", "DO", "END_FOR",
                 "WHILE", "END_WHILE", "REPEAT", "UNTIL", "EXIT", "RETURN", "AND", "OR", "XOR", "NOT", "MOD", "TRUE", "FALSE",
                 "FUNCTION", "FUNCTION_BLOCK", "PROGRAM", "METHOD", "TYPE", "END_TYPE", "STRUCT", "END_STRUCT", "VAR", "END_VAR",
                 "ARRAY", "POINTER", "REFERENCE", "AT", "VAR_INPUT", "VAR_OUTPUT", "VAR_IN_OUT", "VAR_TEMP", "VAR_GLOBAL",
                 "VAR_STAT", "VAR_INST", "CONSTANT", "RETAIN", "PERSISTENT", "SUPER", "THIS"}

# 地址比较与排序统一走唯一核心 addr_compare.py，本文件不再另写规则。
_CORE_DIR = os.path.dirname(os.path.abspath(__file__))
if _CORE_DIR not in sys.path:
    sys.path.insert(0, _CORE_DIR)
from addr_compare import AddressError as _AddressError, address_sort_key as _core_address_sort_key


def _address_sort_key(addr):
    """核心排序键；源码里认不出的写法不参与比较，统一排最后并按原文稳定排。"""
    try:
        return (0, _core_address_sort_key(addr))
    except _AddressError:
        return (1, str(addr))


def strip_comments(line, state=None):
    """去 // 与 (* *) 注释；state 为跨行块注释的 dict。返回只含代码的字符串。"""
    if state is None:
        state = {"in_block": False}
    out, i = [], 0
    s = str(line)
    while i < len(s):
        if state["in_block"]:
            end = s.find("*)", i)
            if end < 0:
                i = len(s)
                break
            i = end + 2
            state["in_block"] = False
            continue
        if s.startswith("(*", i):
            state["in_block"] = True
            i += 2
            continue
        if s.startswith("//", i):
            break
        out.append(s[i])
        i += 1
    return "".join(out)


def _clean_comment(s):
    t = s.strip()
    t = t.replace("(*", "").replace("*)", "")
    if t.startswith("//"):
        t = t[2:].strip()
    if not t or set(t) <= set("=-*/# \t"):
        return ""
    return t


def _summary(lines):
    out = []
    started = False
    for ln in lines:
        s = ln.strip()
        if not s:
            continue
        if s.startswith("# "):
            continue
        if s.startswith("//") or s.startswith("(*"):
            c = _clean_comment(s)
            if c and not c.startswith("*****"):
                out.append(c)
                started = True
            if len(out) >= 3:
                break
        else:
            if started:
                break
            # 程序头、变量声明段不是正文；摘要取进入正文前的第一组连续注释
            if s.startswith("(") or re.match(r"^(PROGRAM|FUNCTION_BLOCK|FUNCTION|TYPE|VAR_|VAR\b|END_VAR|METHOD|PROPERTY|ACTION|STRUCT|END_TYPE)\b", s, re.I):
                continue
            if _parse_decl(ln, "", 0) is not None:
                continue
            break
    return "；".join(out)[:260]


def _parse_decl(line, path, lineno):
    raw = line.strip()
    if not raw or raw.startswith("//"):
        return None
    code_comment = ""
    if "//" in raw:
        code, code_comment = raw.split("//", 1)
        code = code.strip()
        code_comment = code_comment.strip()
    else:
        code = raw
    if not code.endswith(";"):
        return None
    body = code[:-1].strip()
    if body.startswith("(*") or body.startswith("IF ") or body.startswith("FOR ") or body.startswith("CASE "):
        return None
    # 写法一（AT 在前）：名称 [ , 名称 ] AT %地址 : 类型 [:= 初值]
    m_at = re.match(r"^([^\s:()]+(?:\s*,\s*[^\s:()]+)*)\s+AT\s+(%[A-Za-z0-9_.]+)\s*:\s*(.+)$", body, re.I)
    if m_at:
        names_s, fixed_addr, rest = m_at.group(1), m_at.group(2).upper(), m_at.group(3).strip()
        init = ""
        mi = re.search(r":=\s*(.+)$", rest)
        if mi:
            init = mi.group(1).strip()
        typ = rest.split(":=", 1)[0].strip()
        if not typ or any(ch in typ for ch in "()"):
            return None
        out = []
        for n in [x.strip() for x in names_s.split(",")]:
            if re.match(r"^[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*$", n or ""):
                out.append({"name": n, "type": typ, "address": fixed_addr, "initial": init, "comment": code_comment, "file": path, "line": lineno})
        return out or None
    # 写法二：名称 : 类型 [AT %地址] [:= 初值]；排除函数块调用里的命名实参（形如 Master:=...）
    m = re.match(r"^([^\s:()]+(?:\s*,\s*[^\s:()]+)*)\s*:(?!=)\s*(.+)$", body)
    if not m:
        return None
    names_s, rest = m.group(1), m.group(2).strip()
    if ":=" in names_s or "=>" in names_s or not rest:
        return None
    addr = ""
    ma = re.search(r"\bAT\s+(%[A-Za-z0-9_.]+)", rest, re.I)
    if ma:
        addr = ma.group(1).upper()
    init = ""
    mi = re.search(r":=\s*(.+)$", rest)
    if mi:
        init = mi.group(1).strip()
    typ = rest
    typ = re.split(r"\s+AT\s+%", typ, flags=re.I)[0]
    typ = typ.split(":=", 1)[0].strip()
    if not typ or any(ch in typ for ch in "()"):
        return None
    out = []
    for n in [x.strip() for x in names_s.split(",")]:
        if not re.match(r"^[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*$", n or ""):
            continue
        out.append({"name": n, "type": typ, "address": addr, "initial": init, "comment": code_comment, "file": path, "line": lineno})
    return out or None


def _kind_of(lines, mode):
    if mode == "task":
        return "TASK"
    if mode == "raw-evidence":
        return "RAW"
    if mode == "action-container":
        return "ACTION"
    start = 0
    while start < len(lines) and lines[start].startswith("# "):
        start += 1
    for ln in lines[start:start + 30]:
        s = ln.strip()
        if not s or s.startswith("//") or s.startswith("(*"):
            continue
        m = re.match(r"^(PROGRAM|FUNCTION_BLOCK|FUNCTION|TYPE|VAR_GLOBAL|METHOD|PROPERTY|ACTION|INTERFACE)\b", s, re.I)
        if m:
            return m.group(1).upper()
    return "POU"


def build_semantic(out_dir, project_path, objs):
    """objs: [{name,guid,parent_guid,mode,path}]，path 相对 out_dir。写语义索引.json 与地址索引.csv，返回索引dict。"""
    by_guid = {o["guid"].lower(): o for o in objs}
    objects = []
    symbols = []
    decl_lines_by_guid = defaultdict(set)
    for meta in objs:
        o = {"name": meta["name"], "guid": meta["guid"], "parent": by_guid.get((meta.get("parent_guid") or "").lower(), {}).get("name", ""),
             "mode": meta["mode"], "file": meta.get("path", ""), "kind": "RAW", "summary": "", "lines": 0,
             "declarations": [], "calls": [], "called_by": [], "task_programs": []}
        path = meta.get("path")
        if path and meta["mode"] != "raw-evidence":
            full = os.path.join(out_dir, path)
            try:
                lines = open(full, "r", encoding="utf-8-sig").read().splitlines()
            except OSError:
                lines = []
            o["lines"] = len(lines)
            o["kind"] = _kind_of(lines, meta["mode"])
            o["summary"] = _summary(lines)
            if meta["mode"] == "task":
                o["task_programs"] = [m.group(1).strip() for ln in lines for m in [re.match(r"^//\s*-\s*(.+)$", ln.strip())] if m]
                o["summary"] = "任务；挂载程序：" + ("、".join(o["task_programs"]) or "无")
            state = {"in_block": False}
            decl_lines = set()
            for lineno, ln in enumerate(lines, 1):
                s = ln.strip()
                if s.startswith("# ") and lineno <= 4:
                    continue
                if s.startswith("//") or s.startswith("(*") or state["in_block"]:
                    # 同行注释后面的代码可能在 (* *) 结束后继续，仍交给 strip_comments
                    if state["in_block"] or s.startswith("(*"):
                        clean = strip_comments(ln, state).strip()
                        if not clean:
                            continue
                    else:
                        continue
                decls = _parse_decl(ln, path, lineno)
                if decls:
                    decl_lines.add(lineno)
                    o["declarations"].extend([d["name"] for d in decls])
                    for d in decls:
                        d.update(scope=meta["name"], scope_guid=meta["guid"])
                        symbols.append(d)
                    state["in_block"] = False
                    continue
                state["in_block"] = False
            decl_lines_by_guid[meta["guid"]] = decl_lines
        elif meta["mode"] == "raw-evidence":
            o["summary"] = "原始串证据，非可信 ST；不参与调用、符号与地址索引"
        objects.append(o)

    # 符号表：全局优先，局部按所属对象
    global_syms = {}
    local_syms = defaultdict(dict)
    for s in symbols:
        key = s["name"].lower()
        # 全局声明对象：VAR_GLOBAL 之外的普通程序局部放各自对象
        obj = next((o for o in objects if o["guid"] == s["scope_guid"]), None)
        if obj and obj["kind"] in ("VAR_GLOBAL",):
            global_syms.setdefault(key, s)
        else:
            local_syms[s["scope_guid"]][key] = s

    def resolve(name, obj):
        k = name.lower()
        if k in local_syms.get(obj["guid"], {}):
            return local_syms[obj["guid"]][k]
        return global_syms.get(k)

    addr_owner = {}
    for s in symbols:
        if s.get("address"):
            # 同一地址若有多个视图，优先具名声明作为归属
            if s["address"] not in addr_owner or addr_owner[s["address"]]["name"] == "-":
                addr_owner[s["address"]] = s

    names = defaultdict(list)
    for o in objects:
        if o["mode"] not in ("raw-evidence",):
            names[o["name"].lower()].append(o)
    for o in objects:
        if o["mode"] == "raw-evidence":
            continue
        full = os.path.join(out_dir, o["file"])
        try:
            lines = open(full, "r", encoding="utf-8-sig").read().splitlines()
        except OSError:
            continue
        decl_names = set(d.lower() for d in o["declarations"])
        state = {"in_block": False}
        for lineno, ln in enumerate(lines, 1):
            if lineno <= 4 and ln.strip().startswith("# "):
                continue
            if lineno in decl_lines_by_guid.get(o["guid"], set()):
                continue
            clean = strip_comments(ln, state)
            txt = clean.strip()
            if not txt:
                continue
            # 调用点：只看非声明行
            if ":" not in txt[:1] and not re.match(r"^(PROGRAM|FUNCTION_BLOCK|FUNCTION|TYPE|VAR_GLOBAL|METHOD|END_VAR|VAR)", txt):
                seen_calls = set()
                for m in re.finditer(r"([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s*\(", clean):
                    cn = m.group(1)
                    if cn.upper() in CONTROL_WORDS:
                        continue
                    # 跳过声明类型 ARRAY[...] / 关键字；候选对象名或普通函数/功能块调用
                    cands = names.get(cn.lower(), [])
                    target = None
                    if cands:
                        # 同父兄弟/本程序的动作优先，其次唯一同名对象
                        pref = [c for c in cands if c["parent"] == o["name"] or c["guid"] == o.get("parent")]
                        if not pref:
                            pref = [c for c in cands if c["parent"] == o.get("parent") and o.get("parent")]
                        target = (pref or cands)[0]
                    key = (cn, target["guid"] if target else None, lineno)
                    if key in seen_calls:
                        continue
                    seen_calls.add(key)
                    o["calls"].append({"name": cn, "line": lineno, "target_guid": target["guid"] if target else None, "target_name": target["name"] if target else "", "scope": "project" if target else "external"})
                # 变量引用：写目标 = 赋值号左侧的标识符基址；其余出现算读
                write_spans = []
                for m in re.finditer(r"([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)(?:\s*\[[^\]]*\])?(?:\s*\.\s*[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)*\s*:=", clean):
                    write_spans.append((m.start(1), m.end(1)))
                for m in TOKEN_RE.finditer(clean):
                    name = m.group(0)
                    sym = resolve(name, o)
                    if sym is None:
                        continue
                    ref = {"object": o["name"], "line": lineno}
                    role = "W" if any(a <= m.start() < b for a, b in write_spans) else "R"
                    bucket = "writes" if role == "W" else "reads"
                    # 写目标也常被读取（赋值号右侧出现同名），交给后续出现点记录
                    sym.setdefault(bucket, [])
                    if ref not in sym[bucket]:
                        sym[bucket].append(ref)
                for m in ADDR_RE.finditer(clean):
                    addr = m.group(0).upper()
                    # 直址出现：若已有该地址的具名声明就记到它名下；否则生成伪符号供地址索引收录
                    ps = addr_owner.get(addr)
                    if ps is None:
                        ps = global_syms.get("__direct__" + addr)
                        if ps is None:
                            ps = {"name": "-", "type": addr[:3], "address": addr, "initial": "", "comment": "ST中直接写地址", "file": "", "line": 0, "scope": "", "scope_guid": "", "reads": [], "writes": [], "_direct": True}
                            global_syms["__direct__" + addr] = ps
                    ps.setdefault("reads", [])
                    if not any(r["object"] == o["name"] and r["line"] == lineno for r in ps["reads"]):
                        ps["reads"].append({"object": o["name"], "line": lineno})

    for o in objects:
        for c in o["calls"]:
            if c.get("target_guid"):
                t = next((x for x in objects if x["guid"] == c["target_guid"]), None)
                if t is not None and o["name"] not in t["called_by"]:
                    t["called_by"].append(o["name"])

    all_syms = []
    seen_ids = set()
    for s in list(global_syms.values()) + [v for d in local_syms.values() for v in d.values()]:
        key = id(s)
        if key in seen_ids:
            continue
        seen_ids.add(key)
        s.setdefault("reads", [])
        s.setdefault("writes", [])
        # 保持出现顺序按行号
        for k in ("reads", "writes"):
            seen, arr = set(), []
            for r in sorted(s[k], key=lambda x: (x["object"], x["line"])):
                kk = (r["object"], r["line"])
                if kk not in seen:
                    seen.add(kk)
                    arr.append(r)
            s[k] = arr
        all_syms.append(s)
    # stable order: global addressed/declarations then rest
    all_syms.sort(key=lambda s: (0 if s.get("address") else 1, s.get("file", ""), s.get("line", 0), s["name"]))
    idx = {"schema": 1, "project": os.path.basename(project_path), "objects": objects, "symbols": all_syms}
    with open(os.path.join(out_dir, INDEX_NAME), "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, indent=2)

    # 地址索引.csv：只列有地址的符号（含直接地址）
    rows = []
    for s in all_syms:
        if not s.get("address"):
            continue
        reads, writes = s.get("reads", []), s.get("writes", [])
        role = "RW" if reads and writes else ("W" if writes else ("R" if reads else "未用"))
        where = []
        if s.get("scope"):
            where.append(s["scope"])
        for r in reads + writes:
            if r["object"] not in where:
                where.append(r["object"])
        rows.append({"addr": s["address"], "name": s["name"], "type": s["address"][:3], "role": role,
                     "writes": " ".join("%s#L%d" % (r["object"], r["line"]) for r in writes),
                     "reads": " ".join("%s#L%d" % (r["object"], r["line"]) for r in reads),
                     "where": " ".join(where),
                     "note": ("仅声明，未在可读ST中直接读写；可能由屏/外部写入" if role == "未用" else "写于/读于＝对象#pous行号；赋值左值为写、其余引用为读")})
    rows.sort(key=lambda r: (_address_sort_key(r["addr"]), r["name"]))
    with open(os.path.join(out_dir, ADDR_CSV_NAME), "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["地址", "名称", "类型", "读写", "写于", "读于", "涉及单元", "备注"])
        for r in rows:
            w.writerow([r["addr"], r["name"], r["type"], r["role"], r["writes"], r["reads"], r["where"], r["note"]])
    return idx
