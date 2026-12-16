# -*- coding: utf-8 -*-
"""台达 DIAScreen .dpa 控件变量地址直改工具（不启动任何软件）。

  dpa_tools.py list 工程.dpa [--json]
  dpa_tools.py set 原件.dpa 输出.dpa --plan 修改.json
  dpa_tools.py check 改后.dpa --orig 原件.dpa

plan 是数组：[{"screen": 4, "element": 3, "fields": {"WriteVar": "%<地址>"}}]
screen 可写画面序号或画面名；element 从 1 起；fields 的键必须是该元件已有的
ReadVar／WriteVar 及带数字后缀的同族字段。值可写完整连接地址，或只写 %MX／%MW／
%MB 等地址由工具保留原前缀；null 或空串表示清空为 None。只改 ASCII 键值行，
其余字节不动；同步正文长度、gzip 与 CRC。输出路径必须与原件不同。
"""
import argparse, copy, gzip, io, json, os, re, struct, sys, zlib

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")
MAGIC = bytes(b ^ 0x64 for b in b"[Application]")
VARKEY = re.compile(r"^(ReadVar|WriteVar)\d*$")
LENKEY = re.compile(r"^(?:w[A-Za-z]*TextLen\d*(?:_\d+)?|.*MacroLen|MemLen|ByteLen\d+|StringLen|OffsetMemLen|UnitTextLen\d*|FTPPwdLen|PrintStringLen\d*|wCSVLogTitleLen.*|wLanguageNameLen.*)$")


class DpaError(Exception):
    pass


def gz_header_len(raw, gz):
    if raw[gz:gz+3] != b"\x1f\x8b\x08":
        raise DpaError("gzip 头不是 deflate 标准头")
    flg = raw[gz + 3]
    p = gz + 10
    if flg & 4:
        p += 2 + struct.unpack_from("<H", raw, p)[0]
    if flg & 8:
        p = raw.index(0, p) + 1
    if flg & 16:
        p = raw.index(0, p) + 1
    if flg & 2:
        p += 2
    return p - gz


def load_doc(path):
    raw = open(path, "rb").read()
    if len(raw) < 64 or raw[:2] != b"BM":
        raise DpaError("不是 .dpa：缺 BMP 缩略图头")
    thumb_end = struct.unpack_from("<I", raw, 10)[0] + struct.unpack_from("<I", raw, 34)[0]
    gz = -1
    for start in (max(0, min(thumb_end, len(raw) - 2)), 0):
        gz = raw.find(b"\x1f\x8b", start)
        if gz >= 0:
            break
    if gz < 0:
        raise DpaError("找不到 gzip 体")
    try:
        payload = gzip.decompress(raw[gz:])
    except Exception as e:
        raise DpaError("gzip 解压失败：%s" % e)
    bs = payload.find(MAGIC)
    if bs < 0:
        raise DpaError("解压正文里找不到 [Application]")
    if bs != 41:
        raise DpaError("文件头长度 %d，不是本格式的 41 字节" % bs)
    hdr = payload[:bs]
    body = bytes(b ^ 0x64 for b in payload[bs:])
    stored = struct.unpack_from("<I", hdr, 37)[0]
    if stored != len(body):
        raise DpaError("文件头正文长度 %d 与实际正文 %d 不一致" % (stored, len(body)))
    return {"path": path, "raw": raw, "gz": gz, "gz_header": raw[gz:gz + gz_header_len(raw, gz)],
            "payload": payload, "hdr": hdr, "body": body}


def parse_records(body):
    text = body.decode("latin1")
    marks = []
    for m in re.finditer(r"(?:^|\r\n)\[([A-Za-z0-9_ .]{1,48})\]", text):
        marks.append((m.group(1).strip(), m.start() + (2 if m.group(0).startswith("\r\n") else 0)))
    recs = []
    for i, (name, at) in enumerate(marks):
        end = marks[i + 1][1] if i + 1 < len(marks) else len(body)
        close = text.find("]", at)
        p = close + 1
        while p < end and body[p] in (13, 10):
            p += 1
        rec = {"name": name, "at": at, "kv": {}, "blobs": {}}
        while p < end:
            e = p
            while e < end and body[e] not in (13, 10):
                e += 1
            line = text[p:e]
            eq = line.find("=")
            if eq <= 0:
                if end - p:
                    rec["blobs"]["$tail"] = body[p:end]
                break
            key, val = line[:eq].strip(), line[eq + 1:]
            rec["kv"][key] = {"val": val, "start": p + eq + 1, "end": e}
            nx = e
            while nx < end and body[nx] in (13, 10):
                nx += 1
            if LENKEY.match(key) and val.isdigit():
                n = int(val)
                if nx + n <= end and (nx + n == end or body[nx + n] in (13, 10)):
                    if n:
                        rec["blobs"][key] = body[nx:nx + n]
                    p = nx + n
                    while p < end and body[p] in (13, 10):
                        p += 1
                    continue
            p = nx
        recs.append(rec)
    return recs


def decode_bytes(buf):
    if not buf:
        return ""
    if all(b in (9, 10, 13) or 0x20 <= b < 0x7f for b in buf):
        return buf.decode("latin1")
    if len(buf) % 2 == 0:
        ok = True
        for i in range(0, len(buf), 2):
            c = buf[i] | (buf[i + 1] << 8)
            if not (c in (0, 13, 10) or 0x20 <= c < 0xd800 or 0xe000 <= c <= 0xfffd):
                ok = False
                break
        if ok:
            try:
                return buf.decode("utf-16-le").rstrip("\x00")
            except UnicodeDecodeError:
                pass
    try:
        return buf.decode("gbk")
    except UnicodeDecodeError:
        return None


def catalog(doc):
    recs = parse_records(doc["body"])
    screens, cur_s, cur_e = [], None, None
    for idx, rec in enumerate(recs):
        if rec["name"] == "Screen":
            name = decode_bytes(rec["blobs"].get("wTextLen", b"")) or "画面%d" % (len(screens) + 1)
            cur_s = {"no": len(screens) + 1, "name": name, "elements": []}
            screens.append(cur_s)
            cur_e = None
        elif rec["name"] == "Element" and cur_s is not None:
            cur_e = {"no": len(cur_s["elements"]) + 1, "rec_idx": idx, "kv": rec["kv"], "_rec": rec}
            cur_s["elements"].append(cur_e)
        elif rec["name"] == "State" and cur_e is not None:
            cur_e.setdefault("state_indices", []).append(idx)
    for s in screens:
        for e in s["elements"]:
            e.pop("_rec", None)
            e.pop("kv", None)
            # reattach for set matching through rec_idx
    return {"screens": screens, "recs": recs}


def list_rows(doc):
    cat = catalog(doc)
    rows = []
    for s in cat["screens"]:
        for e in s["elements"]:
            kvs = cat["recs"][e["rec_idx"]]["kv"]
            fields = {k: v["val"] for k, v in kvs.items() if VARKEY.match(k)}
            desc = decode_bytes(cat["recs"][e["rec_idx"]]["blobs"].get("wDescTextLen0", b"")) or ""
            rows.append({"screen": s["no"], "screen_name": s["name"], "element": e["no"], "type": kvs.get("Type", {}).get("val", ""),
                         "subtype": kvs.get("SubType", {}).get("val", ""), "x": kvs.get("X", {}).get("val", ""),
                         "y": kvs.get("Y", {}).get("val", ""), "w": kvs.get("Width", {}).get("val", ""),
                         "h": kvs.get("Height", {}).get("val", ""), "desc": desc, "fields": fields})
    return rows


def resolve_value(old, wanted, where):
    if wanted is None or wanted == "":
        return "None"
    if not isinstance(wanted, str) or any(ord(c) < 32 or ord(c) > 126 for c in wanted):
        raise DpaError("%s 地址值必须是可见 ASCII 或 null" % where)
    if wanted == "None":
        return wanted
    if "@" not in wanted:
        if not wanted.startswith("%") or "@" not in old:
            raise DpaError("%s 只写短地址时原件该字段必须已有连接前缀，且新值以 %% 开头" % where)
        wanted = old.split("@", 1)[0] + "@" + wanted
    if "@%" not in wanted or len(wanted) > 512:
        raise DpaError("%s 地址形式不支持：%s" % (where, wanted))
    return wanted


def plan_edits(doc, changes):
    cat = catalog(doc)
    edits, expected = [], {}
    if not isinstance(changes, list) or not changes:
        raise DpaError("修改计划必须是非空数组")
    for ci, ch in enumerate(changes):
        if not isinstance(ch, dict):
            raise DpaError("第 %d 条修改不是对象" % (ci + 1))
        scr, eno = ch.get("screen"), ch.get("element")
        if scr is None or eno is None:
            raise DpaError("第 %d 条修改缺 screen 或 element" % (ci + 1))
        if isinstance(scr, int) or (isinstance(scr, str) and scr.isdigit()):
            match = [s for s in cat["screens"] if s["no"] == int(scr)]
        else:
            match = [s for s in cat["screens"] if s["name"] == scr]
        if len(match) != 1:
            raise DpaError("第 %d 条修改定位不到唯一画面：%r" % (ci + 1, scr))
        el = [e for e in match[0]["elements"] if e["no"] == int(eno)]
        if not el:
            raise DpaError("第 %d 条修改画面 %s 没有第 %s 个元件" % (ci + 1, scr, eno))
        fields = ch.get("fields") or ch.get("set")
        if not isinstance(fields, dict) or not fields:
            raise DpaError("第 %d 条修改缺 fields" % (ci + 1))
        rec = cat["recs"][el[0]["rec_idx"]]
        for key, wanted in fields.items():
            if not VARKEY.match(key):
                raise DpaError("字段 %s 不是 ReadVar／WriteVar 地址字段，本工具不改" % key)
            if key not in rec["kv"]:
                raise DpaError("画面 %s 第 %s 个元件的记录没有字段 %s；本工具只改已有字段" % (scr, eno, key))
            cell = rec["kv"][key]
            old = cell["val"]
            new = resolve_value(old, wanted, "画面 %s 元件 %s %s" % (scr, eno, key))
            if old == new:
                continue
            edits.append((cell["start"], cell["end"], new.encode("ascii"), rec["at"], old, new))
            expected[(rec["at"], key)] = (old, new)
    edits.sort(key=lambda x: x[0])
    for a, b in zip(edits, edits[1:]):
        if a[1] > b[0]:
            raise DpaError("内部错误：修改区间重叠")
    return edits, expected


def apply_edits(doc, edits):
    body = doc["body"]
    for start, end, new, _, _, _ in sorted(edits, key=lambda x: x[0], reverse=True):
        body = body[:start] + new + body[end:]
    hdr = bytearray(doc["hdr"])
    struct.pack_into("<I", hdr, 37, len(body))
    payload = bytes(hdr) + bytes(b ^ 0x64 for b in body)
    co = zlib.compressobj(9, zlib.DEFLATED, -15)
    deflated = co.compress(payload) + co.flush()
    trailer = struct.pack("<II", zlib.crc32(payload) & 0xffffffff, len(payload) & 0xffffffff)
    return doc["raw"][:doc["gz"]] + doc["gz_header"] + deflated + trailer


def diff_docs(old, new, with_expected=None):
    problems, diffs = [], []
    if old["raw"][:old["gz"]] != new["raw"][:new["gz"]]:
        problems.append("BMP 缩略图区字节改变")
    if old["gz_header"] != new["gz_header"]:
        problems.append("gzip 头参数改变")
    if old["hdr"][:37] != new["hdr"][:37] or len(old["hdr"]) != len(new["hdr"]):
        problems.append("文件头前 37 字节改变")
    if struct.unpack_from("<I", new["hdr"], 37)[0] != len(new["body"]):
        problems.append("新文件头正文长度不符")
    a, b = catalog(old), catalog(new)
    if len(a["screens"]) != len(b["screens"]):
        problems.append("画面数改变")
    if sum(len(s["elements"]) for s in a["screens"]) != sum(len(s["elements"]) for s in b["screens"]):
        problems.append("元件数改变")
    if len(a["recs"]) != len(b["recs"]):
        problems.append("节记录数改变")
    else:
        for ra, rb in zip(a["recs"], b["recs"]):
            if ra["name"] != rb["name"] or ra["blobs"] != rb["blobs"] or list(ra["kv"]) != list(rb["kv"]):
                problems.append("记录顺序／内嵌块／键集合在偏移 %d 处改变" % ra["at"])
                break
            for k in ra["kv"]:
                va, vb = ra["kv"][k]["val"], rb["kv"][k]["val"]
                if va != vb:
                    if not VARKEY.match(k):
                        problems.append("非地址字段被改：%s 的 %s" % (ra["name"], k))
                    diffs.append((ra["at"], ra["name"], k, va, vb))
    if with_expected is not None:
        actual = {(x[0], x[2]): (x[3], x[4]) for x in diffs}
        if actual != with_expected:
            problems.append("实际改动集合与计划不一致")
    return problems, diffs


def main():
    ap = argparse.ArgumentParser(description="台达DIAScreen .dpa控件变量地址直改与结构校验")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="列出画面与元件的变量地址字段")
    p.add_argument("file")
    p.add_argument("--json", action="store_true")
    p = sub.add_parser("set", help="按计划直改地址字段写出新文件")
    p.add_argument("file")
    p.add_argument("output")
    p.add_argument("--plan", required=True)
    p = sub.add_parser("check", help="校验改后容器、结构与改动范围")
    p.add_argument("file")
    p.add_argument("--orig", required=True)
    a = ap.parse_args()
    try:
        if a.cmd == "list":
            rows = list_rows(load_doc(a.file))
            if a.json:
                print(json.dumps(rows, ensure_ascii=False, indent=1))
            else:
                for r in rows:
                    fs = " ".join("%s=%s" % kv for kv in r["fields"].items()) or "（无地址字段）"
                    print("画面%(screen)s %(screen_name)s ｜ 元件%(element)s Type%(type)s/%(subtype)s %(x)s,%(y)s %(w)s×%(h)s ｜ %(desc)s ｜ %(fs)s" % {**r, "fs": fs})
        elif a.cmd == "set":
            src, dst = os.path.abspath(a.file), os.path.abspath(a.output)
            if os.path.normcase(src) == os.path.normcase(dst):
                raise DpaError("输出路径不能等于原件：工具只写新文件，原件保留")
            changes = json.load(open(a.plan, encoding="utf-8-sig"))
            doc = load_doc(src)
            edits, expected = plan_edits(doc, changes)
            if not edits:
                raise DpaError("计划里的值与现状相同，没有可写改动")
            blob = apply_edits(doc, edits)
            os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
            tmp = dst + ".dpa-tmp"
            with open(tmp, "wb") as f:
                f.write(blob)
            new = load_doc(tmp)
            problems, diffs = diff_docs(doc, new, expected)
            if problems:
                os.remove(tmp)
                raise DpaError("写出前自检不过：" + "；".join(problems))
            os.replace(tmp, dst)
            print("已写出：%s\n原件保持：%s\n改字段 %d 处，画面／元件／内嵌块均未增减；容器重解与回读自检通过" % (dst, src, len(diffs)))
            for at, name, k, va, vb in diffs:
                print("  [记录偏移%d] %s.%s: %s → %s" % (at, name, k, va or "（空）", vb or "（空）"))
        else:
            old, new = load_doc(os.path.abspath(a.orig)), load_doc(os.path.abspath(a.file))
            problems, diffs = diff_docs(old, new)
            if problems:
                print("❌ 校验不过：\n  " + "\n  ".join(problems))
                return 1
            print("✅ dpa结构校验通过：BMP缩略图与gzip头保持、正文长度同步、画面/元件/记录/内嵌块保持一致")
            print("变动字段 %d 处：" % len(diffs))
            for at, name, k, va, vb in diffs:
                print("  [记录偏移%d] %s.%s: %s → %s" % (at, name, k, va or "（空）", vb or "（空）"))
            return 0
    except (DpaError, OSError, ValueError, json.JSONDecodeError) as e:
        print("❌ " + str(e))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
