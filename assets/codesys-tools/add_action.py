# -*- coding: utf-8 -*-
"""给 CoDeSys / LeadSysStudio .project 里已有的 PROGRAM 新增一个真正的动作（Action）对象。

背景：动作是独立记录容器对象（t=0x42），有自己的 GUID、.meta（父引用指向所属 PROGRAM）与 .object 正文。
st_edit 只改已有对象；本工具在它之上克隆一个现有动作的元数据结构，追加字符串表与 zip 条目。

命令行：
  python add_action.py 原工程.project 输出.project --parent <父程序名> --name <新动作名> --body-file 正文.txt
  python add_action.py 原工程.project 输出2.project --parent <父GUID或名> --name <动作名> --body-file - --template <模板动作名或GUID> --force
  --body-file - 从标准输入读正文；正文一行一条 ST 语句，空行忽略，原缩进保留。
  --template 指定克隆哪个现成动作；缺省自动找工程里第一个动作对象（t=0x42）。

库用法：
  from add_action import add_action
  info = add_action(src, out, parent='父程序名或GUID', name='新动作名', lines=[...], template=None)

约束与拒绝条件：输出路径必须不同于原工程；父节点必须是已有 PROGRAM（t=0x24）；同一父下不允许同名动作；新 GUID 唯一；
模板必须是单段动作对象（t=0x42）。只追加新动作，不改父程序正文、不改其它已有对象；父程序里的调用语句由调用方按需写。
写后自检新对象可被 st_edit 重新解析且正文逐行一致。是否能在 LeadSysStudio 编译通过仍由软件打开/编译确认。
"""
from __future__ import annotations

import argparse
import json
import os
import struct
import sys
import uuid
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import st_edit  # noqa: E402

PARENT_MARK_GUID = "d9b2b2cc-ea99-4c3b-aa42-1e5c49e65b84"
ZERO_GUID = "00000000-0000-0000-0000-000000000000"


class AddActionError(ValueError):
    pass


def _s(idx, strings):
    if 0 <= idx < len(strings):
        return strings[idx].decode("utf-8", "replace").strip()
    return ""


def _is_guid(s):
    if len(s) != 36 or s.count("-") != 4:
        return False
    try:
        uuid.UUID(s)
        return True
    except Exception:
        return False


def _varints(blob):
    vals, i = [], 0
    while i < len(blob):
        try:
            v, i = st_edit.read_varint(blob, i)
        except Exception:
            break
        vals.append(v)
    return vals


def scan_objects(ed):
    """扫描全部 .meta：返回 {guid: {guid,name,parent,self_ref,parent_ref,name_ref,meta}}。"""
    out = {}
    for fname, raw in ed.blobs.items():
        if not fname.endswith(".meta"):
            continue
        guid = fname[:-5].lower()
        vals = _varints(raw)
        self_pos = None
        for j, v in enumerate(vals):
            if _s(v, ed.strings).lower() == guid:
                self_pos = j
                break
        if self_pos is None:
            continue
        parent_ref = None
        for j, v in enumerate(vals):
            if _s(v, ed.strings).lower() == PARENT_MARK_GUID and j + 1 < len(vals):
                parent_ref = vals[j + 1]
                break
        if parent_ref is None and self_pos + 1 < len(vals):
            parent_ref = vals[self_pos + 1]
        pguid = _s(parent_ref, ed.strings).lower()
        parent = pguid if _is_guid(pguid) and pguid != ZERO_GUID else None
        name_ref = name = None
        for v in vals[self_pos + 1:]:
            s = _s(v, ed.strings)
            if not s or _is_guid(s) or s in ("True", "False"):
                continue
            name_ref, name = v, s
            break
        out[guid] = {"guid": guid, "name": name, "parent": parent, "self_ref": vals[self_pos],
                     "parent_ref": parent_ref, "name_ref": name_ref, "meta": raw}
    return out


def _find_one(meta_by_guid, key):
    k = str(key or "").strip()
    if not k:
        raise AddActionError("模板/父节点标识不能为空")
    kl = k.lower()
    if kl in meta_by_guid:
        return meta_by_guid[kl]
    hits = [m for m in meta_by_guid.values() if (m["name"] or "") == k]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise AddActionError("工程里找不到对象：%s" % k)
    raise AddActionError("名称%s对应多个对象，请改传 GUID" % k)


def append_zip_entries(raw, entries):
    """在已有 zip 尾部（中央目录前）追加条目，保留原有所有条目的字节与 zip 注释。"""
    eocd = raw.rfind(b"PK\x05\x06")
    if eocd < 0:
        raise AddActionError("zip 缺少 EOCD")
    disk, cd_disk, n_disk, n_total, cd_size, cd_off, cm_len = struct.unpack_from("<HHHHIIH", raw, eocd + 4)
    if disk or cd_disk or n_disk != n_total:
        raise AddActionError("不支持分卷 zip")
    comment = raw[eocd + 22:eocd + 22 + cm_len]
    if len(comment) != cm_len or eocd + 22 + cm_len != len(raw):
        raise AddActionError("zip 注释结构异常")
    if cd_off > len(raw) or cd_off + cd_size > len(raw):
        raise AddActionError("zip 中央目录范围异常")
    prefix = raw[:cd_off]
    old_cd = raw[cd_off:cd_off + cd_size]
    ver_made, ver_need, _flags0, _method0, tm, dt = struct.unpack_from("<HHHHHH", raw, cd_off + 4)
    local_new = bytearray()
    central_new = bytearray()
    for name, data in entries:
        nb = name.encode("ascii")
        crc = zlib.crc32(data) & 0xFFFFFFFF
        co = zlib.compressobj(6, zlib.DEFLATED, -15)
        comp = co.compress(data) + co.flush()
        off = cd_off + len(local_new)
        local_new += struct.pack("<IHHHHHIIIHH", 0x04034B50, ver_need, 0, 8, tm, dt, crc, len(comp), len(data), len(nb), 0) + nb + comp
        central_new += struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, ver_made, ver_need, 0, 8, tm, dt, crc, len(comp), len(data), len(nb), 0, 0, 0, 0, 0, off) + nb
    new_cd_off = cd_off + len(local_new)
    cd_all = old_cd + bytes(central_new)
    eocd_new = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, n_total + len(entries), n_total + len(entries), len(cd_all), new_cd_off, cm_len) + comment
    return prefix + bytes(local_new) + cd_all + eocd_new


def add_action(src, out, parent, name, lines, template=None, force=False):
    """在 src 副本基础上给已有动作模板新增一个 Action 对象写到 out，返回摘要 dict。"""
    src_abs, out_abs = os.path.abspath(src), os.path.abspath(out)
    if src_abs == out_abs:
        raise AddActionError("输出必须另存为新文件，不能直接覆盖原工程")
    if not os.path.isfile(src):
        raise AddActionError("原工程不存在：%s" % src)
    if os.path.exists(out) and not force:
        raise AddActionError("输出已存在：%s（确认覆盖请传 force/--force）" % out)
    name = str(name or "").strip()
    if not name or "\n" in name or "\r" in name:
        raise AddActionError("动作名不能为空且必须单行")
    code = [str(x).rstrip("\r\n") for x in lines]
    code = [x for x in code if x.strip()]
    if not code:
        raise AddActionError("动作正文为空")

    ed = st_edit.ProjectTextEditor(src)
    metas = scan_objects(ed)
    # 父节点：必须存在、是 PROGRAM、名称/GUID都能查到
    pm = _find_one(metas, parent)
    pguid = pm["guid"]
    try:
        pobj = ed._load(pguid)
    except Exception as e:
        raise AddActionError("父对象记录读失败：%s" % e)
    if pobj["t"] != 0x24:
        raise AddActionError("父对象 %s 不是 PROGRAM 记录容器（t=%s）" % (pm["name"], hex(pobj["t"])))
    for m in metas.values():
        if m["parent"] == pguid and (m["name"] or "") == name:
            raise AddActionError("父节点 %s 下已有同名动作/子对象：%s" % (pm["name"], name))

    # 模板动作：用户指定或自动取第一个 t==0x42 的动作
    tmpl = None
    if template:
        tm = _find_one(metas, template)
        tmpl_guid = tm["guid"]
    else:
        candidates = []
        for g, m in metas.items():
            try:
                t = ed._load(g)["t"]
            except Exception:
                continue
            if t == 0x42:
                candidates.append(g)
        if not candidates:
            raise AddActionError("工程里没有可作模板的动作对象（t=0x42），无法克隆动作元数据")
        tmpl_guid = candidates[0]
        tm = metas[tmpl_guid]
    try:
        tmpl = ed._load(tmpl_guid)
    except Exception as e:
        raise AddActionError("模板动作读取失败：%s" % e)
    if tmpl["t"] != 0x42 or len(tmpl["sections"]) != 1:
        raise AddActionError("模板对象不是单段动作（t=0x42，1 section）")
    if not tm.get("name_ref") or not tm.get("parent_ref"):
        raise AddActionError("模板 .meta 缺少名称或父引用")

    # 新 GUID，保证不与工程现有条目/字符串冲突
    while True:
        guid = str(uuid.uuid4())
        if guid not in ed.blobs and guid + ".object" not in ed.blobs and guid.encode() not in ed.strings:
            break
    new_self_idx = ed.str_id(guid)
    new_parent_idx = ed.str_id(pguid)
    new_name_idx = ed.str_id(name)

    # 克隆 .meta：替换 self、parent、name 三个字符串引用，同步总长度
    meta = tm["meta"]
    if len(meta) < 20 or struct.unpack_from("<I", meta, 16)[0] != len(meta) - 20:
        raise AddActionError("模板 .meta 长度头异常")
    for old_ref, new_ref, tag in ((tm["self_ref"], new_self_idx, "self"), (tm["parent_ref"], new_parent_idx, "parent"), (tm["name_ref"], new_name_idx, "name")):
        old_b, new_b = st_edit.write_varint(old_ref), st_edit.write_varint(new_ref)
        if meta.count(old_b) != 1:
            raise AddActionError("模板 .meta 的 %s 引用字节不唯一，拒绝猜改" % tag)
        meta = meta.replace(old_b, new_b, 1)
    meta = meta[:16] + struct.pack("<I", len(meta) - 20) + meta[20:]

    # 克隆 .object：同 t/header/tail/段配置，仅换正文记录；末条空串收尾与现行动作一致
    cfg = list(tmpl["sections"][0]["cfg"])
    empty_idx = ed.str_id("")
    recs = [(k + 2, ed.str_id(line), True) for k, line in enumerate(code)]
    recs.append((1, empty_idx, False))
    cfg[-1] = len(recs)
    payload = st_edit.build_container(tmpl["t"], [{"cfg": cfg, "recs": recs}], tmpl["tail"])
    raw_obj = st_edit.join_object(tmpl["header"], payload)

    # 只更新字符串表，追加四个新条目
    base = st_edit.patch_zip_bytes(ed.raw_zip, {ed.ST_NAME: st_edit.dump_string_table(ed.str_items)})
    final = append_zip_entries(base, [(guid + ".object", raw_obj), (guid + ".meta", meta)])
    parent_dir = os.path.dirname(out_abs)
    if parent_dir:
        os.makedirs(parent_dir, exist_ok=True)
    with open(out, "wb") as f:
        f.write(final)

    # 写后自检：新对象能被重新读取且正文逐行一致，新 .meta 能被重新扫描出正确父子名
    chk = st_edit.ProjectTextEditor(out)
    got = chk.object_sections(guid)[0]["lines"]
    # 动作容器与现行动作一致，末尾有一条空串终止记录；正文行应与输入逐行相等
    if got != code + [""]:
        raise AddActionError("写后自检失败：新动作正文解码不一致（输入%d行，回读%d条记录）" % (len(code), len(got)))
    chk_m = scan_objects(chk).get(guid)
    if not chk_m or chk_m["parent"] != pguid or chk_m["name"] != name:
        raise AddActionError("写后自检失败：新动作父引用或名称不一致")
    return {"ok": True, "output": out, "guid": guid, "parent_guid": pguid, "parent_name": pm["name"], "name": name,
            "template_guid": tmpl_guid, "template_name": tm["name"], "lines": len(code), "object_bytes": len(raw_obj), "meta_bytes": len(meta)}


def main(argv=None):
    for st in (sys.stdout, sys.stderr):
        try:
            st.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="给已有PROGRAM新增一个动作对象（克隆模板动作的元数据结构）")
    ap.add_argument("src", help="原.project（不改）")
    ap.add_argument("out", help="输出.project（必须不同于原工程）")
    ap.add_argument("--parent", required=True, help="父PROGRAM名称或GUID")
    ap.add_argument("--name", required=True, help="新动作名（同一父下不可重名）")
    ap.add_argument("--body-file", required=True, help="动作正文文本文件，UTF-8；- 表示标准输入；一行一条语句")
    ap.add_argument("--template", default=None, help="模板动作名或GUID；缺省取工程第一个动作对象")
    ap.add_argument("--force", action="store_true", help="输出已存在时覆盖")
    ap.add_argument("--json", action="store_true", help="输出JSON摘要")
    a = ap.parse_args(argv)
    try:
        if a.body_file == "-":
            text = sys.stdin.read()
        else:
            with open(a.body_file, "r", encoding="utf-8-sig") as f:
                text = f.read()
        info = add_action(a.src, a.out, a.parent, a.name, text.splitlines(), template=a.template, force=a.force)
        if a.json:
            print(json.dumps(info, ensure_ascii=False, indent=2))
        else:
            print("已新增动作：%s（父：%s） GUID=%s，正文%d行，模板：%s" % (info["name"], info["parent_name"], info["guid"], info["lines"], info["template_name"]))
            print("输出：%s" % info["output"])
            print("下一步：重新解码核对父节点与正文，再跑结构体检与软件只读打开；父程序里的调用语句按需写入。")
        return 0
    except (AddActionError, st_edit.EditError, OSError) as e:
        print("错误：%s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
