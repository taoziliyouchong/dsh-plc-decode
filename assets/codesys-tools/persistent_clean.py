# -*- coding: utf-8 -*-
"""从 CoDeSys V3.5 .project 删除指定的全局掉电保持变量（三处同步，Dummy__ 占位法）。

用法：
    python persistent_clean.py 原.project 输出.project --vars "GVL名.变量名" ["GVL名.变量名" ...]

处理三处：
  1. 声明：所有对象的 VAR_GLOBAL PERSISTENT* 段里按变量名找，必须恰好一条；
  2. PersistentVars 对象的实例路径：按“命名空间.变量名: 类型;”找，连同上一行生成注释成对删除；
  3. persistentvarlists.auxiliary：第一段的路径字段前加 Dummy__，改成软件用的删除占位。
     Dummy__ 开头的占位不被 check_edit 当作存活保持变量；字段类型编号、段2、段3原样保留。

输出必须与输入不同。调用方负责先备份原件；改后重解码并跑 check_edit.py，软件能否打开由用户实机确认。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from st_edit import ProjectTextEditor, EditError, patch_zip_bytes

AUX_NAME = "persistentvarlists.auxiliary"
PS_COMMENT = "// 生成持久变量的实例路径"


class PersistentCleanError(Exception):
    pass


def _read_varint(buf, i):
    value = 0
    shift = 0
    while True:
        if i >= len(buf):
            raise PersistentCleanError("注册表 varint 越界")
        x = buf[i]
        i += 1
        value |= (x & 0x7F) << shift
        if not (x & 0x80):
            return value, i
        shift += 7
        if shift > 63:
            raise PersistentCleanError("注册表 varint 过长")


def _put_varint(value):
    out = bytearray()
    while True:
        x = value & 0x7F
        value >>= 7
        if value:
            out.append(x | 0x80)
        else:
            out.append(x)
            return bytes(out)


def parse_registry(data):
    """解析持久注册表：返回 (字段bytes列表, 原头部常量与段2/3)。"""
    if len(data) < 20 or data[:4] != b"\x02\x20\x09\x28":
        raise PersistentCleanError("不是可识别的 persistentvarlists 辅助数据")
    magic, zero, l1, l2, l3 = struct.unpack_from("<4sIIII", data, 0)
    if zero != 0 or 20 + l1 + l2 + l3 != len(data):
        raise PersistentCleanError("持久注册表头部长度与内容不符")
    seg1 = data[20:20 + l1]
    n, i = _read_varint(seg1, 0)
    fields = []
    for k in range(n):
        typ, i = _read_varint(seg1, i)
        if typ != k:
            raise PersistentCleanError("注册表字段编号不连续，暂不支持改写")
        ln, i = _read_varint(seg1, i)
        if i + ln > len(seg1):
            raise PersistentCleanError("注册表字段越界")
        fields.append(seg1[i:i + ln])
        i += ln
    if i != len(seg1):
        raise PersistentCleanError("注册表第一段末尾有多余字节")
    return fields, (magic, zero, l2, l3, data[20 + l1:])


def tombstone_registry(data, qualified_names):
    """把每个目标路径字段前缀 Dummy__；返回 (新字节, 已改路径列表)。其它字段原样。"""
    fields, (magic, zero, l2, l3, seg23) = parse_registry(data)
    changed = []
    for q in qualified_names:
        if q.startswith("Dummy__"):
            raise PersistentCleanError("目标必须写存活变量名，不是占位名: %s" % q)
        raw = q.encode("utf-8")
        ids = [k for k, v in enumerate(fields) if v == raw]
        if len(ids) != 1:
            raise PersistentCleanError("注册表里找到 %d 条 %s，要求恰好1条" % (len(ids), q))
        k = ids[0]
        tomb = b"Dummy__" + raw
        if tomb in fields:
            raise PersistentCleanError("注册表已存在占位: %s" % q)
        fields[k] = tomb
        changed.append(q)
    seg1 = bytearray(_put_varint(len(fields)))
    for k, value in enumerate(fields):
        seg1 += _put_varint(k) + _put_varint(len(value)) + value
    newdata = struct.pack("<4sIIII", magic, zero, len(seg1), l2, l3) + bytes(seg1) + seg23
    return newdata, changed


def _name_line_re(name):
    # 名字后必须是空白或冒号，避免 Foo 命中 FooBar。
    return re.compile(r"^\s*" + re.escape(name) + r"(?=\s|:)")


def strip_declaration_lines(lines, unqualified_names):
    """从一个VAR段的行里删声明；返回 (新行列表, 已删名字集合)。"""
    pats = {n: _name_line_re(n) for n in unqualified_names}
    removed = set()
    out = []
    for line in lines:
        hit = None
        for n, pat in pats.items():
            if pat.match(line):
                hit = n
                break
        if hit is None:
            out.append(line)
        else:
            if hit in removed:
                raise PersistentCleanError("同名声明出现多次: %s" % hit)
            removed.add(hit)
    return out, removed


def strip_pv_lines(lines, qualified_names):
    """从PersistentVars对象行里删“生成注释+实例路径”对；返回 (新行列表, 已删集合)。"""
    pats = {q: re.compile(r"^\s*" + re.escape(q) + r"\s*:") for q in qualified_names}
    removed = set()
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        hit = None
        for q, pat in pats.items():
            if pat.match(line):
                hit = q
                break
        if hit is None:
            out.append(line)
            i += 1
            continue
        if i == 0 or lines[i - 1].strip() != PS_COMMENT:
            raise PersistentCleanError("实例路径缺少上一行生成注释: %s" % hit)
        if hit in removed:
            raise PersistentCleanError("实例路径出现多次: %s" % hit)
        out.pop()  # 上一行已加入 out 的生成注释
        removed.add(hit)
        i += 1
    return out, removed


def clean_project(src, dst, qualified_names):
    """三处同步清理；返回报告。输入输出不得同路径。"""
    qnames = []
    for q in qualified_names:
        m = re.match(r"^([A-Za-z_]\w*)\.([^\s:.]+)$", q)
        if not m:
            raise PersistentCleanError("--vars 要写“命名空间.变量名”: %s" % q)
        if q not in qnames:
            qnames.append(q)
    if not qnames:
        raise PersistentCleanError("没有指定要清的目标变量")
    if os.path.abspath(src) == os.path.abspath(dst):
        raise PersistentCleanError("输出必须与原件不同，原件保留")
    ed = ProjectTextEditor(src)
    if AUX_NAME not in ed.blobs:
        raise PersistentCleanError("工程缺少 %s" % AUX_NAME)
    old_aux = ed.blobs[AUX_NAME]
    new_aux, reg_changed = tombstone_registry(old_aux, qnames)

    # 枚举所有可解析的记录容器
    containers = {}
    for fn in ed.blobs:
        if not fn.endswith(".object"):
            continue
        guid = fn[:-7]
        try:
            secs = ed.object_sections(guid)
        except Exception:
            continue
        containers[guid] = [[ln for ln in sec["lines"]] for sec in secs]

    leaves = {q: q.rsplit(".", 1)[1] for q in qnames}
    decl_found = {q: [] for q in qnames}
    pv_found = {q: [] for q in qnames}

    for guid, secs in containers.items():
        for si, lines in enumerate(secs):
            in_persist = False
            for idx, line in enumerate(lines):
                st = line.strip()
                if re.match(r"^VAR(?:_GLOBAL|_INPUT|_OUTPUT|_IN_OUT|_TEMP|_STAT)?\b", st, re.I):
                    in_persist = bool(re.search(r"\bPERSISTENT\b", st, re.I))
                    continue
                if st.upper() == "END_VAR":
                    in_persist = False
                    continue
                if in_persist:
                    for q in qnames:
                        if _name_line_re(leaves[q]).match(line):
                            decl_found[q].append((guid, si, idx, st))
                for q in qnames:
                    if re.match(r"^\s*" + re.escape(q) + r"\s*:", line):
                        if idx > 0 and lines[idx - 1].strip() == PS_COMMENT:
                            pv_found[q].append((guid, si, idx, st))

    for q in qnames:
        if len(decl_found[q]) != 1:
            raise PersistentCleanError("%s 的持久声明找到 %d 条，要求恰好1条" % (q, len(decl_found[q])))
        if len(pv_found[q]) != 1:
            raise PersistentCleanError("%s 的PersistentVars实例路径找到 %d 条，要求恰好1条" % (q, len(pv_found[q])))
    # 按对象/段分组：同一段里的多个目标一次处理
    affected = sorted(set(tuple(decl_found[q][0][:2]) for q in qnames) | set(tuple(pv_found[q][0][:2]) for q in qnames))
    for guid, si in affected:
        new = containers[guid][si]
        decl_names = [leaves[q] for q in qnames if decl_found[q][0][:2] == (guid, si)]
        if decl_names:
            new, got = strip_declaration_lines(new, decl_names)
            if got != set(decl_names):
                raise PersistentCleanError("%s 的声明数量不符" % "/".join(decl_names))
        pv_names = [q for q in qnames if pv_found[q][0][:2] == (guid, si)]
        if pv_names:
            new, got = strip_pv_lines(new, pv_names)
            if got != set(pv_names):
                raise PersistentCleanError("%s 的实例路径数量不符" % "/".join(pv_names))
        ed.set_section_lines(guid, si, new)

    out_dir = os.path.dirname(os.path.abspath(dst))
    if not os.path.isdir(out_dir):
        raise PersistentCleanError("输出目录不存在: %s" % out_dir)
    tmp = dst + ".pc_tmp_" + str(os.getpid())
    try:
        ed.render(tmp)
        with open(tmp, "rb") as f:
            raw = f.read()
        final = patch_zip_bytes(raw, {AUX_NAME: new_aux})
        with open(dst, "wb") as f:
            f.write(final)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)

    # 输出自检：重新解压解析注册表，三个目标路径都已带Dummy__
    fields, _ = parse_registry(new_aux)
    for q in qnames:
        raw = q.encode("utf-8")
        if raw in fields or (b"Dummy__" + raw) not in fields:
            raise PersistentCleanError("写后注册表自检失败: %s" % q)

    return {
        "source": os.path.abspath(src),
        "output": os.path.abspath(dst),
        "variables": qnames,
        "declarations_removed": len(qnames),
        "instance_paths_removed": len(qnames),
        "registry_tombstones_written": len(reg_changed),
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="三处同步清除CoDeSys全局掉电保持变量（Dummy__占位法）")
    ap.add_argument("source", help="原.project，只读")
    ap.add_argument("output", help="写出的新.project，必须不同于原件")
    ap.add_argument("--vars", nargs="+", required=True, metavar="命名空间.变量名", help="要清除的持久变量，可多个")
    ap.add_argument("--json", action="store_true", help="输出JSON报告")
    a = ap.parse_args(argv)
    try:
        report = clean_project(a.source, a.output, a.vars)
    except (PersistentCleanError, EditError, OSError) as e:
        print("错误：%s" % e, file=sys.stderr)
        return 2
    if a.json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        print("已清除 %d 个持久变量（声明、实例路径、注册表三处同步）" % len(report["variables"]))
        for q in report["variables"]:
            print("  %s：声明已删；实例路径已删；注册表路径改为 Dummy__ 删除占位" % q)
        print("输出：%s" % report["output"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
