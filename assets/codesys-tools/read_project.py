# -*- coding: utf-8 -*-
"""
read_project.py — 读取 CoDeSys V3.5 / LeadSysStudio 工程文件 (.project) 的内容。

用法:
    python read_project.py <工程文件.project> [-o 输出目录]

功能:
  1. 解包 .project (ZIP)
  2. 解码共享字符串表 __shared_data_storage_string_table__.auxiliary
     (varint 总数 + [id varint][len varint][UTF-8 字节] 记录, id 0..N 顺序)
  3. 解析每个 {GUID}.object 的内容引用, 按序恢复 POU/GVL/DUT 源码
  4. 导出: 工程内容报告.md + pous/<名称>.txt + 对象表 + 全部字符串

格式要点 (逆向自 3.5.15.40 内核工程, 已验证零剩余消费):
  * .project 是 ZIP; 内部 {GUID}.meta/.object/.auxiliary
  * 所有文件: 16 字节头 (02 20 09 28 + 12×00) + 4 字节 LE 长度 + 负载
  * 负载节点: 0x0f <varint 类型> <内容>
      - 类型 0x03: 内联 UTF-16 字符串 (如 ProjectRoot 的 IArchivable XML)
      - 类型 0x3F: 单个 2 字节 LE 字符串引用
      - 记录容器 (POU/GVL/DUT 等): 若干 section, 每个 =
          配置 varint (最后一个=记录数) + 0x0f 0x20 + 记录×N
          记录 = <A varint><补齐=9-实际A字节数><B varint><0x20>
          最后一条记录可无 0x20 (直接接下一 section 配置)
          B = 内容字符串引用 (按序)
      - 设备对象 (类型 0x18/0x4D 等): 另类结构, 回退为"提取全部引用"
"""
import io
import os
import re
import shutil
import struct
import sys
import atexit
import tempfile
import zipfile
try:
    import codesys_semantic
except Exception:
    codesys_semantic = None

if __name__ == "__main__" and hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

MAGIC = b"\x02\x20\x09\x28"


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


def load_strings(data):
    if isinstance(data, str):
        with open(data, "rb") as f:
            data = f.read()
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


def decode(b):
    return b.decode("utf-8", "replace")


def load_payload(path):
    data = open(path, "rb").read()
    ln = struct.unpack("<I", data[16:20])[0]
    return data[20:20 + ln]


def payload_bytes(data):
    """同 load_payload，但吃已读进内存的字节（解包时已缓存，不再回读磁盘）。"""
    ln = struct.unpack("<I", data[16:20])[0]
    return data[20:20 + ln]


def is_inline_string(payload):
    """类型 0x03 内联 UTF-16 字符串 (如 IArchivable XML)。"""
    if not payload or payload[0] != 0x0F:
        return None
    try:
        t, i = read_varint(payload, 1)
        if t != 0x03:
            return None
        ln, i = read_varint(payload, i)
        if i < len(payload) and payload[i] == 0x02:
            i += 1
        raw = payload[i:i + ln]
        if raw[:2] == b"\xff\xfe":
            return raw[2:].decode("utf-16-le", "replace")
        return raw.decode("utf-16-le", "replace")
    except Exception:
        return None


def parse_record_container(payload):
    """
    解析记录容器。返回 (sections, leftover, err)。
    section = (config, [(A, B), ...]); B = 内容字符串引用。
    语法: [A varint][补齐 9-实际A字节][B varint][0x20]; 末条可无 0x20。
    """
    p = payload
    if not p or p[0] != 0x0F:
        return [], p, "not 0x0f"
    try:
        t, i = read_varint(p, 1)
    except Exception:
        return [], p, "bad type"
    if t == 0x03:
        return [], p, "leaf type"
    sections = []
    while i < len(p):
        config = []
        while i < len(p):
            if p[i] == 0x0F:
                # 0x0f 可能是段标记 (0f 20), 也可能是配置 varint 值 15 (如记录数 N=15)。
                # 判定: 后一字节是 0x20 → 段标记; 否则当作配置 varint 15 继续读。
                if i + 1 < len(p) and p[i + 1] == 0x20:
                    break
            try:
                v, i = read_varint(p, i)
            except Exception:
                return sections, p[i:], "bad config varint"
            config.append(v)
        if i >= len(p):
            break
        if i + 1 >= len(p) or p[i + 1] != 0x20:
            return sections, p[i:], f"bad section marker @{i}"
        i += 2
        n = config[-1]
        recs = []
        for r in range(n):
            if i >= len(p):
                return sections, p[i:], f"ran out rec{r}"
            a0 = i
            try:
                A, i = read_varint(p, i)
            except Exception:
                return sections, p[i:], f"bad A rec{r}"
            alen = i - a0
            pad = 9 - alen
            if pad < 0 or i + pad > len(p):
                return sections, p[i:], f"pad overflow rec{r} A={A}"
            i += pad
            try:
                B, i = read_varint(p, i)
            except Exception:
                return sections, p[i:], f"bad B rec{r}"
            if i >= len(p):
                # 末段最后一条记录可以没有 0x20 终止字节（方法 0x43 的第二段签名常如此）
                recs.append((A, B))
                break
            if p[i] == 0x20:
                i += 1
            elif r != n - 1:
                return sections, p[i:], f"no term rec{r} A={A} B={B} byte={p[i]:02x}"
            recs.append((A, B))
        sections.append((config, recs))
    if not sections:
        return [], p, "leaf type"
    return sections, b"", None


def parse_task_config(payload, strings):
    """
    任务对象 (节点类型 0x2a): 返回 (参数列表, 挂载程序名列表) 或 None。

    结构 (逆向自 3.5.15.40 内核, 已验证 MainTask):
        0f 2a <配置 varints…> 0f 29 <调用列表>
    配置区引用: 任务类型(Cyclic)、优先级(1)、周期(t#…ms)、看门狗等字符串。
    调用列表每项: <程序名引用> <17 空串> <41 'True'>，按顺序重复 = 挂载顺序。
    """
    if not payload or payload[0] != 0x0F:
        return None
    t, i = read_varint(payload, 1)
    if t != 0x2A:
        return None
    params = []
    while i < len(payload) and payload[i] != 0x0F:
        v, i = read_varint(payload, i)
        if v < len(strings):
            s = decode(strings[v]).strip()
            if s and not is_guid_text(s):
                params.append(s)
    calls = []
    if i < len(payload) and payload[i] == 0x0F:
        i += 1  # 跳过 0x0F 节点标记 (0x0F 本身会被误读成 varint 15)
    while i < len(payload):
        try:
            v, i = read_varint(payload, i)
        except Exception:
            break
        if v >= len(strings):
            continue
        s = decode(strings[v]).strip()
        if not s or is_guid_text(s):
            continue
        if s in ("True", "False", "ms"):
            continue
        if s not in calls:
            calls.append(s)
    return params, calls


ZERO_GUID = "00000000-0000-0000-0000-000000000000"
# 元信息里的“父节点”标记是平台固定 GUID，不是某个工程的 GUID；它在共享字符串表中的下标随工程变化，
# 因此使用时按内容现查，不能写死下标。
PARENT_MARK_GUID = "d9b2b2cc-ea99-4c3b-aa42-1e5c49e65b84"


def is_guid_text(s):
    """形如 8-4-4-4-12 的 GUID 文本（不限于本工程里出现过的）。"""
    return bool(re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", s.strip()))


def guid_ref(ref, strings):
    """
    ref 指向 GUID 字符串时返回小写 GUID, 否则 None。

    @param ref: 字符串表下标
    @param strings: 共享字符串表
    @returns: GUID 小写字符串或 None
    """
    if not (0 <= ref < len(strings)):
        return None
    s = decode(strings[ref]).strip().lower()
    return s if (is_guid_text(s) and s != ZERO_GUID) else None


def parse_meta(meta, self_guid_lower, strings):
    """
    解析 .meta 负载 -> (对象名, 父GUID小写|None, 父ref)。

    结构规律:
      * 普通 POU (PROGRAM/FB/DUT/GVL/文件夹) 结构:
         meta 记录流里先出现自身 GUID 引用，随后是父节点引用、名称与时间戳等字段；
         父节点前可能出现平台固定的“父节点”标记 GUID。
         - 有有效父 GUID = 挂在那个父节点下
         - 没有父标记 = 按 self 后的第一个引用作父；仍不是有效 GUID 则视为无父
      * 方法/动作: 0f 19 <self> <父(FB/PROGRAM)> <name> ... (父在第 2 位)
      * 设备对象: 0f 01 <self> <父(Device/从站/TaskConfig)> <name> ...
    """
    refs = []
    i = 0
    while i < len(meta):
        try:
            v, i = read_varint(meta, i)
        except Exception:
            break
        refs.append(v)
    # self 定位: 匹配自身 GUID
    self_pos = None
    for j, v in enumerate(refs):
        if v < len(strings):
            s = decode(strings[v]).strip().lower()
            if s == self_guid_lower:
                self_pos = j
                break
    # 父: “父节点”标记优先。标记可能是引用到系统 GUID 字符串的下标，也可能直接是 GUID 字符串；
    # 该下标由本工程字符串表决定，现查不写死。标记后必须是有效 GUID。
    parent_ref = None
    marker_refs = {i for i, b in enumerate(strings) if decode(b).strip().lower() == PARENT_MARK_GUID}
    for j, v in enumerate(refs):
        marked = v in marker_refs or guid_ref(v, strings) == PARENT_MARK_GUID
        if not marked or j + 1 >= len(refs):
            continue
        if guid_ref(refs[j + 1], strings) is not None:
            parent_ref = refs[j + 1]
        break
    if parent_ref is None and self_pos is not None and self_pos + 1 < len(refs):
        parent_ref = refs[self_pos + 1]
    # 对象名: self 后第一个有意义字符串（跳过空串、GUID、布尔常量与表外下标）
    name = None
    if self_pos is not None:
        for v in refs[self_pos + 1:]:
            if v >= len(strings):
                continue
            s = decode(strings[v]).strip()
            if not s or is_guid_text(s):
                continue
            if s in ("True", "False"):
                continue
            name = s
            break
    pg = None
    if parent_ref is not None and parent_ref < len(strings):
        s = decode(strings[parent_ref]).strip().lower()
        pg = s if (is_guid_text(s) and s != ZERO_GUID) else None
    return name, pg, parent_ref


def all_refs(payload, limit):
    """回退: 提取负载中所有 < limit 的 varint 引用。limit 一般为调用方字符串表长度。"""
    out = []
    i = 0
    while i < len(payload):
        try:
            v, i = read_varint(payload, i)
        except Exception:
            break
        if v < limit:
            out.append(v)
    return out


def extract(project_path, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    # 解包件是中间文件：旧版留在归档里的 extracted/ 重解时清掉，新版放 _中间文件（无该配置时系统临时目录）并在结束时删除。
    legacy_dir = os.path.join(out_dir, "extracted")
    if os.path.isdir(legacy_dir):
        shutil.rmtree(legacy_dir, ignore_errors=True)
    mid = os.environ.get("PLCDECODE_MIDDLE_DIR")
    if mid:
        try:
            os.makedirs(mid, exist_ok=True)
        except OSError:
            mid = None
    try:
        extract_dir = tempfile.mkdtemp(prefix="plc-read-", dir=mid if mid else None)
    except OSError:
        extract_dir = tempfile.mkdtemp(prefix="plc-read-")
    atexit.register(shutil.rmtree, extract_dir, True)

    # 解包时把每个条目留在内存：后面 meta / object 解析直接从 cache 取，
    # 省掉每个对象再开一次磁盘（91 对象 × 2 类文件）。解包件只作解析过程用，结束即删。
    cache = {}
    made_dirs = set()
    with zipfile.ZipFile(project_path) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            data = z.read(info)
            parts = [p for p in info.filename.replace("\\", "/").split("/") if p]
            if not parts:
                continue
            dest = os.path.join(extract_dir, *parts)
            parent = os.path.dirname(dest)
            if parent and parent not in made_dirs:
                os.makedirs(parent, exist_ok=True)
                made_dirs.add(parent)
            with open(dest, "wb") as f:
                f.write(data)
            cache[parts[-1]] = data
    print("[1] 解包完成（临时目录，用完即删）")

    strings = load_strings(cache["__shared_data_storage_string_table__.auxiliary"])
    with open(os.path.join(out_dir, "全部字符串.txt"), "w", encoding="utf-8") as f:
        for n, s in enumerate(strings):
            f.write(f"[{n}]\t{decode(s)}\n")
    print(f"[2] 字符串表: {len(strings)} 条")

    # GUID -> 字符串索引
    guid_idx = {}
    for n, s in enumerate(strings):
        t = decode(s).strip().lower()
        if is_guid_text(t):
            guid_idx.setdefault(t, n)

    objs = []
    for fn in sorted(os.listdir(extract_dir)):
        if fn.endswith(".object"):
            objs.append((fn[:-7], fn[:-7].lower()))
    objs.sort(key=lambda x: guid_idx.get(x[1], 10 ** 9))

    # meta 解析: 对象名 + 父节点 (解构项目树)
    meta_map = {}  # guid_lower -> (name, parent_guid|None, parent_ref)
    for fn in os.listdir(extract_dir):
        if fn.endswith(".meta"):
            guid = fn[:-5]
            try:
                data = cache.get(fn)
                if data is None:
                    data = open(os.path.join(extract_dir, fn), "rb").read()
                plen = struct.unpack("<I", data[16:20])[0]
                meta = data[20:20 + plen]
                meta_map[guid.lower()] = parse_meta(meta, guid.lower(), strings)
            except Exception:
                meta_map.setdefault(guid.lower(), (None, None, None))

    pous_dir = os.path.join(out_dir, "pous")
    raw_dir = os.path.join(out_dir, "raw")
    # 同 extracted：工程删过对象后，旧对象的 .txt 会留在 pous 里，索引与对象表就会比实际多。
    if os.path.isdir(pous_dir):
        shutil.rmtree(pous_dir)
    os.makedirs(pous_dir, exist_ok=True)
    if os.path.isdir(raw_dir):
        shutil.rmtree(raw_dir)
    os.makedirs(raw_dir, exist_ok=True)
    index_objects = []
    obj_lines = []
    report = []
    report.append("# 工程内容报告")
    report.append("")
    report.append(f"来源: `{project_path}`")
    report.append("")

    for name, guid in objs:
        idx = guid_idx.get(guid)
        # 通用名称推导: 对象自身 GUID 字符串在字符串表中的下一条
        # 非空且非 GUID 的字符串通常即对象名称 (每个工程都适用)。
        derived = None
        if idx is not None:
            for j in range(idx + 1, min(idx + 6, len(strings))):
                cand = decode(strings[j]).strip()
                if cand and not is_guid_text(cand):
                    derived = cand
                    break
        # 对象名以对象自己的 .meta 为准；meta 缺失时才从本工程字符串表推导，不查任何工程名表
        meta_name = meta_map.get(guid, (None, None, None))[0]
        label = meta_name or derived or name[:8]
        obj_path = os.path.join(extract_dir, name + ".object")
        raw_obj = cache.get(name + ".object")
        payload = payload_bytes(raw_obj) if raw_obj is not None else load_payload(obj_path)
        xml = is_inline_string(payload)
        sections, left, err = parse_record_container(payload)

        if err is None and sections:
            # 记录容器: 每 section 的 B 引用 = 内容; 含 PROGRAM/FB/TYPE/VAR_GLOBAL
            # 关键字的 section 视为"声明头", 排到最前。
            sec_texts = []
            for cfg, recs in sections:
                # 同一 section 内同一字符串 id 会被多次引用 (如各块的 END_IF / 重复赋值行),
                # 必须按原序全量保留, 不能去重。
                tlist = []
                for A, B in recs:
                    if B is not None and B < len(strings):
                        tlist.append(B)
                sec_texts.append(tlist)
            tval = read_varint(payload, 1)[0] if payload and payload[0] == 0x0F else 0
            HEADER_RE = re.compile(r"^\s*(PROGRAM|FUNCTION_BLOCK|FUNCTION|TYPE|VAR_GLOBAL|METHOD|PROPERTY|ACTION)\b")
            header = [t for t in sec_texts if any(
                HEADER_RE.match(decode(strings[i])) for i in t)]
            body = [t for t in sec_texts if t not in header]
            content_ids = []
            for grp in header + body:  # 声明头在前, 实现体在后
                for cid in grp:
                    content_ids.append(cid)
            mode = "method-container" if tval == 0x43 else ("action-container" if tval == 0x42 else "record-container")
        else:
            task = parse_task_config(payload, strings)
            if task is not None:
                # 任务对象: 输出参数 + 挂载程序
                mode = "task"
                tparams, tcalls = task
                lines = []
                lines.append("// 任务参数: " + (" | ".join(tparams) if tparams else "(无)"))
                lines.append("// 挂载程序:")
                if tcalls:
                    lines += [f"//   - {c}" for c in tcalls]
                else:
                    lines.append("//   (无)")
                content_ids = []
            else:
                # 回退: 全部引用
                content_ids = []
                for r in all_refs(payload, len(strings)):
                    if r < len(strings) and r not in content_ids:
                        content_ids.append(r)
                mode = "raw-evidence"

        # 内容文本:
        #  record-container 模式: B 引用按原序全量输出 —— CoDeSys 共享字符串表中
        #    相同文本共用同一 id, 同一对象内多处引用同一 id 是常态 (如各块的 END_IF),
        #    按 id/内容去重会丢行, 导致源码缺闭合语句。
        #  task 模式: lines 已在任务分支构造。
        #  fallback 模式: 保留按 id+内容去重 (该模式本就是"提取全部引用", 去重防膨胀)。
        #  ACTION / METHOD 容器同样是按序的记录引用，同一行文本（如 END_IF、);）会重复出现；
        #  去重会吃掉分支体内的赋值和闭合语句，必须与 record-container 一样全量按原序保留。
        if mode in ("record-container", "action-container", "method-container"):
            lines = [decode(strings[cid]) for cid in content_ids]
        elif mode == "task":
            pass
        else:
            lines = []
            seen = set()
            for cid in content_ids:
                s = decode(strings[cid])
                if s.strip() and s not in seen:
                    seen.add(s)
                    lines.append(s)

        # 纯空白行不进产物：共享字符串表里有大量只有空白/制表符的分隔记录，
        # 落到 pous/<对象>.txt 就是成片空行。空行没有语义，删掉不影响阅读与粘回软件；
        # 注释行（// … 或 (* … *)）不是空白行，原样保留。
        lines = [ln for ln in lines if ln.strip()]

        m_parent = meta_map.get(guid, (None, None, None))[1] or ""
        obj_lines.append((name, label, m_parent, idx, len(payload), mode,
                          len(content_ids), xml is not None, err or ""))

        if xml:
            xml_path = os.path.join(out_dir, f"{re.sub(r'[^\\w一-鿿-]+', '_', label)}.xml")
            with open(xml_path, "w", encoding="utf-8") as f:
                f.write(xml)
            lines.append(f"[XML 已导出: {os.path.basename(xml_path)}]")

        safe = re.sub(r"[^\w一-鿿-]+", "_", label) or name[:8]
        relpath = ""
        if lines:
            if mode == "raw-evidence":
                # 原始串不是可信 ST：分流到 raw/，只作证据，不混入可读程序 pous/
                relpath = f"raw/{safe}.txt"
                with open(os.path.join(raw_dir, safe + ".txt"), "w", encoding="utf-8") as f:
                    f.write(f"# {label}\n# GUID: {name}\n# 模式: raw-evidence（原始串证据，非可信ST）\n")
                    f.write("\n".join(lines))
            else:
                relpath = f"pous/{safe}.txt"
                with open(os.path.join(pous_dir, safe + ".txt"), "w", encoding="utf-8") as f:
                    f.write(f"# {label}\n# GUID: {name}\n# 模式: {mode}\n")
                    f.write("\n".join(lines))
        index_objects.append({"name": label, "guid": name, "parent_guid": m_parent or None, "mode": mode, "path": relpath})

        report.append(f"## {label}  (`{name[:8]}`…, {mode}, {len(content_ids)} 串)")
        report.append("")
        if lines:
            report.append("```")
            report.append("\n".join(lines[:400]))
            if len(lines) > 400:
                report.append(f"... (共 {len(lines)} 行, 已截断)")
            report.append("```")
        report.append("")

    # 对象表 (含父节点列)
    label_of = {}
    for o in obj_lines:
        label_of[o[0].lower()] = o[1]
    with open(os.path.join(out_dir, "对象表.md"), "w", encoding="utf-8") as f:
        f.write("| 对象 | 名称 | 父对象 | 字符串idx | 负载字节 | 模式 | 内容串 | XML | 错误 |\n")
        f.write("|---|---|---|---|---|---|---|---|---|\n")
        for name, label, m_parent, idx, plen, mode, cn, isxml, err in obj_lines:
            plabel = label_of.get(m_parent, m_parent[:8]) if m_parent else ""
            f.write(f"| `{name[:8]}` | {label} | {plabel} | {idx} | {plen} | {mode} | {cn} | {isxml} | {err or ''} |\n")

    # 项目树
    tree_lines = ["# 项目树", "", f"来源: `{project_path}`", ""]
    tree_visited = set()
    # 子节点顺序照软件显示：
    #   Application 下「文件夹/任务」在前、普通对象在后，各自按名称不区分大小写升序；
    #   库管理器、任务配置、PLC_PRG、持久变量、跟踪这类系统与默认对象排在最后；
    #   其余各层按名称不区分大小写升序（软件里同一层程序也是这个名字序）。
    SYSTEM_TAIL = {"库管理器", "Task Configuration", "PLC_PRG", "PersistentVars", "Trace"}
    child_count = {}
    for _g, (_n, _p, _r) in meta_map.items():
        if _p:
            child_count[_p] = child_count.get(_p, 0) + 1

    def name_key(g):
        return label_of.get(g, "").casefold()

    def parent_of(g):
        return meta_map.get(g, (None, None, None))[1]

    def app_key(g):
        name = label_of.get(g, "")
        if name in SYSTEM_TAIL:
            return (2, name.casefold())
        return (0 if child_count.get(g, 0) > 0 else 1, name.casefold())

    def ordered_children(g):
        kids = [c for c in label_of if parent_of(c) == g]
        if label_of.get(g) == "Application":
            return sorted(kids, key=app_key)
        return sorted(kids, key=name_key)

    def tree_render(g, indent):
        if g in tree_visited:
            return
        tree_visited.add(g)
        tree_lines.append("  " * indent + "- " + (label_of.get(g, g[:8])))
        for c in ordered_children(g):
            tree_render(c, indent + 1)
    # 根节点从 meta 的父子关系得出：没有父或父不在本工程的对象都是表层根，不写死任何 GUID
    roots = [g for g in label_of if parent_of(g) is None or parent_of(g) not in label_of]
    for root in sorted(roots, key=name_key):
        tree_render(root, 0)
    # 仍有未挂入的（例如父节点成环）按孤立项列出，不猜它属于哪棵树
    for g in sorted(label_of):
        if g not in tree_visited:
            pg = meta_map.get(g, (None, None, None))[1]
            tree_lines.append("- {} (父: {})".format(
                label_of.get(g, g[:8]), label_of.get(pg, pg or "根")))
    with open(os.path.join(out_dir, "项目树.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(tree_lines))

    with open(os.path.join(out_dir, "工程内容报告.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(report))

    if codesys_semantic is not None:
        try:
            idx = codesys_semantic.build_semantic(out_dir, project_path, index_objects)
            print(f"[4] 语义索引: {codesys_semantic.INDEX_NAME}（{len(idx['objects'])} 对象 / {len(idx['symbols'])} 符号）；地址索引.csv")
        except Exception as e:
            print(f"[4] 语义索引生成失败: {type(e).__name__}: {e}")

    print(f"[3] 导出 {len(objs)} 个对象完成 → {out_dir}")
    print(f"    对象表: 对象表.md, 报告: 工程内容报告.md, 全部字符串: 全部字符串.txt")
    shutil.rmtree(extract_dir, ignore_errors=True)


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="读取 CoDeSys V3.5 / LeadSysStudio 工程文件 (.project) 的内容")
    ap.add_argument("project", help="工程文件 .project")
    ap.add_argument("legacy_out", nargs="?", default=None, help="旧用法的输出目录（位置参数），与 -o 二选一")
    ap.add_argument("-o", "--out", default=None, help="输出目录；缺省写到工程旁边的 工程导出/")
    a = ap.parse_args()
    if a.out and a.legacy_out:
        raise SystemExit("输出目录二选一：-o/--out 或旧的位置参数，不要同时给")
    outd = a.out or a.legacy_out or os.path.join(
        os.path.dirname(os.path.abspath(a.project)), "工程导出")
    if a.out:
        try:
            os.makedirs(outd, exist_ok=True)
        except OSError as e:
            raise SystemExit("输出目录创建失败：%s（%s）" % (outd, e))
    extract(a.project, outd)
