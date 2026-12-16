# -*- coding: utf-8 -*-
"""CoDeSys / LeadSys .project 文本记录的二进制直改（不启动 IDE）。

POU / GVL / action 在 .project 内是 zip 里的 record-container 对象：
每行文本是共享字符串表的一条，对象按段记录字符串下标。本库可按段整体替换文本行，
保留其它对象、meta、配置与缓存条目原样，只重写被改对象与共享字符串表。

用法（库）:
    ed = ProjectTextEditor(path)
    ed.object_sections(guid)                  # -> [{'cfg': [...], 'lines': [str, ...]}, ...]
    ed.set_section_lines(guid, si, new_lines) # 整段替换（段内原空行不保留）
    ed.save(out_path)                         # 写新文件；校验旧字符串表可逐字节重建
"""
import struct
import zipfile
import zlib

MAGIC_FIRST = b"\x02\x20\x09\x28"


class EditError(Exception):
    pass


def read_varint(b, i):
    v = 0
    sh = 0
    while True:
        x = b[i]
        i += 1
        v |= (x & 0x7F) << sh
        if not x & 0x80:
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


def load_string_table(data):
    """裸字符串表：count varint，然后每条 (tag varint, len varint, bytes)。返回 [(tag, bytes)]。"""
    i = 0
    count, i = read_varint(data, i)
    items = []
    for _ in range(count):
        tag, i = read_varint(data, i)
        ln, i = read_varint(data, i)
        if i + ln > len(data):
            raise EditError("字符串表截断")
        items.append((tag, data[i:i + ln]))
        i += ln
    if i != len(data):
        raise EditError("字符串表末尾多余字节 %d" % (len(data) - i))
    return items


def dump_string_table(items):
    out = bytearray(write_varint(len(items)))
    for tag, raw in items:
        out += write_varint(tag)
        out += write_varint(len(raw))
        out += raw
    return bytes(out)


def split_object(raw):
    if len(raw) < 20:
        raise EditError("对象太短")
    header = raw[:16]
    ln = struct.unpack_from("<I", raw, 16)[0]
    if 20 + ln != len(raw):
        raise EditError("对象长度前缀不符：声明 %d，实际 %d" % (ln, len(raw) - 20))
    return header, raw[20:]


def join_object(header, payload):
    return header + struct.pack("<I", len(payload)) + payload


def parse_container(payload):
    """返回 (t, sections, tail)；section = {'cfg': [..], 'recs': [(A, B, term)]}。"""
    if not payload or payload[0] != 0x0F:
        raise EditError("不是 record-container")
    t, i = read_varint(payload, 1)
    if t == 0x03:
        raise EditError("内联字符串对象不是 record-container")
    sections = []
    last_end = i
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
            if i + 9 > len(payload):
                raise EditError("记录截断")
            A = int.from_bytes(payload[i:i + 9], "little")
            i += 9
            B, i = read_varint(payload, i)
            term = False
            if i < len(payload) and payload[i] == 0x20:
                term = True
                i += 1
            elif r != n - 1:
                raise EditError("非末条记录缺终止符")
            recs.append((A, B, term))
        sections.append({"cfg": cfg, "recs": recs})
        last_end = i
    if not sections:
        raise EditError("没有段")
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
        for A, B, term in sec["recs"]:
            out += int(A).to_bytes(9, "little")
            out += write_varint(B)
            if term:
                out += b"\x20"
    out += tail
    return bytes(out)


class ProjectTextEditor:
    ST_NAME = "__shared_data_storage_string_table__.auxiliary"

    def __init__(self, path):
        self.path = path
        with open(path, "rb") as f:
            self.raw_zip = f.read()
        self.infos = []
        self.blobs = {}
        with zipfile.ZipFile(path) as z:
            for info in z.infolist():
                if info.is_dir():
                    continue
                self.infos.append(info)
                self.blobs[info.filename] = z.read(info)
        raw_table = self.blobs[self.ST_NAME]
        self.str_items = load_string_table(raw_table)
        if dump_string_table(self.str_items) != raw_table:
            raise EditError("字符串表重建与原字节不一致，停止")
        self.strings = [b for _, b in self.str_items]
        self.str_index = {}
        for i, s in enumerate(self.strings):
            self.str_index.setdefault(s, i)
        self.objects = {}
        self.modified = set()

    def str_id(self, text):
        raw = text.encode("utf-8")
        if raw in self.str_index:
            return self.str_index[raw]
        new_id = len(self.str_items)
        self.str_items.append((new_id, raw))
        self.strings.append(raw)
        self.str_index[raw] = new_id
        return new_id

    def _load(self, guid):
        if guid in self.objects:
            return self.objects[guid]
        name = guid + ".object" if not guid.endswith(".object") else guid
        raw = self.blobs[name]
        header, payload = split_object(raw)
        t, sections, tail = parse_container(payload)
        if build_container(t, sections, tail) != payload:
            raise EditError("%s 记录容器重建不一致，停止" % guid)
        obj = {"name": name, "header": header, "t": t, "sections": sections, "tail": tail}
        self.objects[guid] = obj
        return obj

    def object_sections(self, guid):
        obj = self._load(guid)
        out = []
        for sec in obj["sections"]:
            lines = []
            for A, B, term in sec["recs"]:
                if B >= len(self.strings):
                    raise EditError("%s 记录引用字符串 %d 越界" % (guid, B))
                lines.append(self.strings[B].decode("utf-8", "replace"))
            out.append({"cfg": list(sec["cfg"]), "lines": lines})
        return out

    def set_section_lines(self, guid, section_index, new_lines):
        obj = self._load(guid)
        sec = obj["sections"][section_index]
        old = sec["recs"]
        if not old:
            raise EditError("空段不支持")
        new_lines = [ln for ln in new_lines if ln.strip()]
        if not new_lines:
            raise EditError("不能把段写到空")
        last_a = old[-1][0]
        # 原非末条记录的 A 逐个沿用；多出来的行分配 max+1 起的新号；末条沿用原末条 A。
        orig_nonlast = [A for A, B, term in old[:-1]]
        next_a = max([A for A, B, term in old] + [0]) + 1
        recs = []
        for k, line in enumerate(new_lines):
            B = self.str_id(line)
            if k == len(new_lines) - 1:
                A = last_a
                term = False
            else:
                if k < len(orig_nonlast):
                    A = orig_nonlast[k]
                else:
                    A = next_a
                    next_a += 1
                term = True
            recs.append((A, B, term))
        sec["recs"] = recs
        self.modified.add(guid)

    def render(self, dst):
        # 重新生成被改对象的 payload
        replacements = {}
        for guid in self.modified:
            obj = self.objects[guid]
            payload = build_container(obj["t"], obj["sections"], obj["tail"])
            replacements[obj["name"]] = join_object(obj["header"], payload)
        if self.modified:
            replacements[self.ST_NAME] = dump_string_table(self.str_items)
        blob = patch_zip_bytes(self.raw_zip, replacements) if replacements else self.raw_zip
        with open(dst, "wb") as f:
            f.write(blob)

    def save(self, dst):
        self.render(dst)


def patch_zip_bytes(raw, replacements):
    """只替换指定条目：未改条目的本地头、压缩数据、中央目录字段原样拷贝。

    保留条目顺序、时间戳、external_attr、create_system、压缩方式与注释；
    被改条目沿用原本地头其余字段（清 data-descriptor 标志），重算 CRC／长度／偏移。
    """
    eocd = raw.rfind(b"PK\x05\x06")
    if eocd < 0:
        raise EditError("找不到 EOCD")
    total, cd_size, cd_off = struct.unpack_from("<HII", raw, eocd + 10)
    if total == 0xFFFF or cd_off == 0xFFFFFFFF or cd_size == 0xFFFFFFFF:
        raise EditError("不支持 ZIP64")
    pos = cd_off
    entries = []
    for _ in range(total):
        if raw[pos:pos + 4] != b"PK\x01\x02":
            raise EditError("中央目录签名不符")
        fn_len, ex_len, cm_len = struct.unpack_from("<HHH", raw, pos + 28)
        name = raw[pos + 46:pos + 46 + fn_len]
        rec = bytearray(raw[pos:pos + 46 + fn_len + ex_len + cm_len])
        entries.append({"name": name, "rec": rec, "off": struct.unpack_from("<I", rec, 42)[0]})
        pos += 46 + fn_len + ex_len + cm_len
    if pos != cd_off + cd_size:
        raise EditError("中央目录长度不符")
    # 按本地头偏移排序读取原始本地记录，记录每条结束位置（含 data descriptor）
    by_off = sorted(entries, key=lambda e: e["off"])
    for k, e in enumerate(by_off):
        off = e["off"]
        if raw[off:off + 4] != b"PK\x03\x04":
            raise EditError("本地头签名不符")
        fn_len, ex_len = struct.unpack_from("<HH", raw, off + 26)
        flags = struct.unpack_from("<H", raw, off + 6)[0]
        csize = struct.unpack_from("<I", e["rec"], 20)[0]
        data_start = off + 30 + fn_len + ex_len
        end = data_start + csize
        if flags & 0x8:
            # data descriptor 有/无签名两种；按下一条目起点反推
            next_off = by_off[k + 1]["off"] if k + 1 < len(by_off) else cd_off
            if next_off < end or next_off - end not in (12, 16):
                raise EditError("data descriptor 长度无法确定: %r" % e["name"])
            end = next_off
        e["local"] = raw[off:end]
        e["flags"] = flags
        e["method"] = struct.unpack_from("<H", e["rec"], 10)[0]
        e["local_name_len"] = fn_len
        e["local_extra_len"] = ex_len
    out = bytearray()
    new_off = {}
    for e in by_off:
        name_s = e["name"].decode("utf-8", "replace")
        new_off[name_s] = len(out)
        if name_s not in replacements:
            out += e["local"]
            continue
        data = replacements[name_s]
        if e["method"] != 8:
            raise EditError("被改条目不是 deflate: %s" % name_s)
        if e["flags"] & 0x8:
            raise EditError("被改条目带 data descriptor，未实现: %s" % name_s)
        co = zlib.compressobj(9, zlib.DEFLATED, -15)
        comp = co.compress(data) + co.flush()
        loc = bytearray(e["local"])
        struct.pack_into("<I", loc, 14, zlib.crc32(data) & 0xFFFFFFFF)
        struct.pack_into("<I", loc, 18, len(comp))
        struct.pack_into("<I", loc, 22, len(data))
        # 长度不变时只换数据区
        assert len(loc) == 30 + e["local_name_len"] + e["local_extra_len"] + struct.unpack_from("<I", e["rec"], 20)[0]
        out += loc[:30 + e["local_name_len"] + e["local_extra_len"]] + comp
    new_cd_off = len(out)
    for e in entries:
        name_s = e["name"].decode("utf-8", "replace")
        rec = bytearray(e["rec"])
        struct.pack_into("<I", rec, 42, new_off[name_s])
        if name_s in replacements:
            data = replacements[name_s]
            co = zlib.compressobj(9, zlib.DEFLATED, -15)
            comp = co.compress(data) + co.flush()
            struct.pack_into("<I", rec, 16, zlib.crc32(data) & 0xFFFFFFFF)
            struct.pack_into("<I", rec, 20, len(comp))
            struct.pack_into("<I", rec, 24, len(data))
        out += rec
    new_cd_size = len(out) - new_cd_off
    tail = bytearray(raw[eocd:])
    struct.pack_into("<I", tail, 12, new_cd_size)
    struct.pack_into("<I", tail, 16, new_cd_off)
    out += tail
    return bytes(out)
