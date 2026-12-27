# -*- coding: utf-8 -*-
"""CoDeSys V3.5 ST 工程改后体检（可扩展）。

每个检查项是一个独立函数，用 @check 注册；新增检查只写函数 + 注册，不动主流程。
内置检查适用于任意同类 CoDeSys ST 工程，不绑定具体工程的变量前缀、地址表或偏移起点。

给 --orig 时还做两件事：
  1. 目标路径不得等于原件——改动只许落在复制出来的工作副本上；
  2. 比对原件指纹——首次记下内容指纹存进工作区 _中间文件/orig-fp 目录（不写原件目录），
     以后每次核对，对不上就说明原件已被改动。

用法：
    python check_edit.py 改后.project
    python check_edit.py 改后.project --orig 原件.project
    python check_edit.py 改后.project --list            # 列出所有检查项
    python check_edit.py 改后.project --only structure  # 只跑指定项
    python check_edit.py 改后.project --skip varset     # 跳过指定项
    python check_edit.py 改后.project --extra my_checks.py  # 加载外部检查

外部检查文件里这样写：
    from check_edit import check
    @check('my-rule', '这条规则查什么')
    def my_rule(ctx, fails, notes):
        ...

退出码 0 = 全部通过，1 = 有不过项。
"""
import sys
import os
import re
import json
import hashlib
import zipfile
import argparse
import ast
import tempfile

# 中文 Windows 的控制台默认 GBK，打印 ✅／❌ 会抛 UnicodeEncodeError 把结论吞掉；
# 统一按 UTF-8 输出，编不出的字符用替代符，退出码仍按检查结果给。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        _stream.reconfigure(encoding='utf-8', errors='replace')

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import quick_edit as q  # noqa: E402

ST = '__shared_data_storage_string_table__.auxiliary'
VAR_RE = re.compile(r'^\s*([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s*(?:AT\s*%[A-Za-z]+\d+(?:\.\d+)?\s*)?:')
PS_DECL_RE = VAR_RE
# 持久实例路径：任意「命名空间.变量」形式，不绑定具体前缀
PATH_RE = re.compile(r'^([A-Za-z_]\w*)\.([^\s:.]+)$')
PS_DECL_PATH = re.compile(r'^([A-Za-z_]\w*)\.([^\s:]+)\s*:')
PS_FILE = 'persistentvarlists.auxiliary'
FP_NAME = '.orig-fp.json'

CHECKS = []  # [(id, 描述, 函数)]


def check(cid, desc):
    """注册一个检查项。函数签名 fn(ctx, fails, notes)。"""
    def deco(fn):
        CHECKS.append((cid, desc, fn))
        return fn
    return deco


class Ctx:
    """一次体检的上下文：目标工程、可选原件。"""

    def __init__(self, path, blobs, orig=None, baseline=None):
        self.path = path
        self.blobs = blobs
        self.strings = [bytes(s) for s in q.load_strings(blobs[ST])]
        self.objs = parse_objects(blobs)
        self.orig = orig
        self.baseline = baseline
        self.orig_blobs = None
        self.orig_strings = None
        self.orig_objs = None
        if orig:
            self.orig_blobs = load(orig)
            self.orig_strings = [bytes(s) for s in q.load_strings(self.orig_blobs[ST])]
            self.orig_objs = parse_objects(self.orig_blobs)


def fingerprint(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    st = os.stat(path)
    return {'sha256': h.hexdigest(), 'size': st.st_size, 'mtime': int(st.st_mtime)}


def orig_fp_path(orig):
    """原件指纹记录路径：放工作区中间目录（或系统临时目录兜底），绝不写原件所在目录。"""
    key = hashlib.sha256(os.path.normcase(os.path.abspath(orig)).encode('utf-8')).hexdigest()[:24]
    mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
    base = os.path.join(mid, 'orig-fp') if mid else os.path.join(tempfile.gettempdir(), 'plc-decode-orig-fp')
    return os.path.join(base, key + '.json')


def check_orig_untouched(orig, fails, notes):
    """原件与上次指纹比对；首次记录到中间目录。兼容只读旧版原件旁的 .orig-fp.json。"""
    cur = fingerprint(orig)
    fp_path = orig_fp_path(orig)
    stored = None
    if os.path.isfile(fp_path):
        try:
            with open(fp_path, encoding='utf-8') as f:
                stored = (json.load(f) or {}).get('sha256')
        except (ValueError, OSError):
            stored = None
    if not stored:
        legacy = os.path.join(os.path.dirname(os.path.abspath(orig)), FP_NAME)
        if os.path.isfile(legacy):
            try:
                with open(legacy, encoding='utf-8') as f:
                    entry = (json.load(f) or {}).get(os.path.abspath(orig).lower())
                if isinstance(entry, dict) and entry.get('sha256'):
                    stored = entry['sha256']
            except (ValueError, OSError):
                pass
    if stored:
        if stored != cur['sha256']:
            fails.append('原件已被改动：基线 %s…，现在 %s…（%s）' % (stored[:12], cur['sha256'][:12], orig))
        else:
            notes.append('原件未被改动（内容指纹一致）')
        return
    try:
        os.makedirs(os.path.dirname(fp_path), exist_ok=True)
        tmp = fp_path + '.tmp-%d' % os.getpid()
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'path': os.path.abspath(orig), 'sha256': cur['sha256']}, f, ensure_ascii=False)
        os.replace(tmp, fp_path)
        notes.append('原件指纹基线已记录（不写原件目录）；下次起每次体检比对')
    except OSError as e:
        notes.append('⚠ 原件指纹基线写不进（%s）：本次未核对原件是否被改动，请检查工作区权限' % e)


def load(path):
    with zipfile.ZipFile(path) as z:
        blobs = {n: z.read(n) for n in z.namelist()}
    if ST not in blobs:
        raise SystemExit('不是 CoDeSys .project：缺少共享字符串表')
    return blobs


def parse_objects(blobs):
    """→ [(名字, payload 或 None, (type, sections, tail) 或 None)]"""
    out = []
    for n in sorted(blobs):
        if not n.endswith('.object'):
            continue
        h, p = q.split_file(blobs[n])
        if p is None:
            out.append((n, None, None))
            continue
        out.append((n, p, q.parse_container(p)))
    return out


def all_texts(objs, strings):
    out = {}
    for name, payload, parsed in objs:
        if not parsed:
            continue
        seq = []
        for sec in parsed[1]:
            for A, B, term in sec['recs']:
                seq.append(strings[B].decode('utf-8', 'replace') if B < len(strings) else '')
        out[name] = seq
    return out


def ps_declared(ctx):
    """持久声明：PERSISTENT / RETAIN PERSISTENT 段里的变量名 → 所在对象集合。"""
    out = {}
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        in_ps = False
        for s in seq:
            head = s.strip()
            if head.startswith('VAR_GLOBAL') and 'PERSISTENT' in head:
                in_ps = True
                continue
            if head == 'END_VAR':
                in_ps = False
                continue
            if not in_ps:
                continue
            m = PS_DECL_RE.match(s)
            if m:
                out.setdefault(m.group(1), set()).add(name[:8])
    return out


def ps_instance_paths(ctx):
    """PersistentVars 对象里的实例路径：变量名 → 出现它的对象集合。
    只在 PERSISTENT 段内取带点的行（`命名空间.变量名: 类型;`），代码里的 `实例.成员:=` 不算。"""
    out = {}
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        in_ps = False
        for s in seq:
            head = s.strip()
            if head.startswith('VAR_GLOBAL') and 'PERSISTENT' in head:
                in_ps = True
                continue
            if head == 'END_VAR':
                in_ps = False
                continue
            if not in_ps:
                continue
            m = PS_DECL_PATH.match(head)
            if m:
                out.setdefault(m.group(2), set()).add(name[:8])
    return out


PS_ENTITY_HEADER = re.compile(r'^VAR_GLOBAL\s+(?:PERSISTENT(?:\s+RETAIN)?|RETAIN\s+PERSISTENT)$', re.I)
PS_ENTITY_LINE = re.compile(r'^[A-Za-z_]\w*\.[^\s:]+\s*:(?!\s*=)\s*[^;]+;\s*$')
PS_GEN_COMMENT = '生成持久变量的实例路径'


@check('persistent-format', '持久变量登记对象：VAR_GLOBAL PERSISTENT RETAIN 段头、END_VAR、登记语句与生成注释完整')
def check_persistent_format(ctx, fails, notes):
    """持久实例路径必须包在变量段里；缺段头时逐条登记会整片编译报错。

    不要求 auxiliary 注册缓存已经生成；这一项只核对工程内的登记源代码自身合法。
    """
    candidates = []
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        if any(PS_GEN_COMMENT in s or PS_ENTITY_LINE.match(s.strip()) for s in seq):
            candidates.append((name, seq))
    if not candidates:
        notes.append('持久登记对象：未发现生成的持久变量登记对象，跳过格式判定')
        return
    for name, seq in candidates:
        before = len(fails)
        headers = ends = entries = comments = invalid = 0
        outside = []
        state = 'before'
        for lineno, s in enumerate(seq, 1):
            text = s.strip()
            if not text or text.startswith('{attribute') or text.startswith('{'):
                continue
            if text.startswith('//'):
                if PS_GEN_COMMENT in text:
                    comments += 1
                continue
            if PS_ENTITY_HEADER.match(text):
                headers += 1
                if state != 'before':
                    fails.append('%s: 持久变量段头重复或嵌套（第%d行：%s）' % (name[:8], lineno, text))
                state = 'inside'
                continue
            if text == 'END_VAR':
                ends += 1
                if state != 'inside':
                    fails.append('%s: END_VAR 没有对应段头（第%d行）' % (name[:8], lineno))
                state = 'after'
                continue
            if PS_ENTITY_LINE.match(text):
                if state == 'inside':
                    entries += 1
                else:
                    outside.append((lineno, text))
                continue
            if state == 'inside':
                invalid += 1
                fails.append('%s: 持久变量段内有无法识别的行（第%d行：%s）' % (name[:8], lineno, text))
        if headers == 0:
            fails.append('%s: 缺变量段头 VAR_GLOBAL PERSISTENT RETAIN；登记必须包在变量段内' % name[:8])
        if headers > 1:
            fails.append('%s: 有 %d 个持久变量段头，只应有一个' % (name[:8], headers))
        if ends != 1:
            fails.append('%s: 持久变量段的 END_VAR 数量为 %d，应为 1' % (name[:8], ends))
        if outside:
            sample = '；'.join('第%d行 %s' % (n, t[:60]) for n, t in outside[:2])
            fails.append('%s: %d 条持久登记在变量段外（%s）' % (name[:8], len(outside), sample))
        if comments != entries:
            fails.append('%s: 生成注释 %d 条、段内登记 %d 条，数量不一致' % (name[:8], comments, entries))
        if len(fails) == before:
            notes.append('%s: 持久登记段完整，%d 条登记与 %d 条生成注释一一对应' % (name[:8], entries, comments))


def registry_groups(fields):
    """把注册表字段流按「路径 + 其后字段」分组。
    路径后面紧跟的仍是路径（说明它是上一组的库类型名，如 SM3_Basic.SMC3_PersistPosition_Data）
    时不成组，跳过。"""
    groups = []
    i = 0
    n = len(fields)
    while i < n:
        s = fields[i].strip()
        if PATH_RE.match(s) and i + 1 < n and not PATH_RE.match(fields[i + 1].strip()):
            j = i + 1
            grp = []
            while j < n and not PATH_RE.match(fields[j].strip()):
                grp.append(fields[j].strip())
                j += 1
            groups.append([s, grp])
            i = j
        else:
            i += 1
    return groups


def group_has_libtype(g):
    """组内有「库类型名」（含点的标识符，如 SM3_Basic.SMC3_PersistPosition_Data）→ 这条是库对象的持久数据。"""
    for f in g[1]:
        if re.match(r'^[A-Za-z_]\w*\.[A-Za-z_]\w*$', f.strip()):
            return True
    return False


def is_persistent_tombstone(path):
    """删掉的持久变量在注册表里以 Dummy__<原命名空间>.<原名> 留删除占位，不是仍存活的保持变量。"""
    m = PATH_RE.match(path.strip())
    return bool(m and m.group(1).startswith('Dummy__'))


def ps_registry_fields(ctx):
    """persistentvarlists.auxiliary 段1 的字段文本；没有该文件或解析不通返回 None。"""
    d = ctx.blobs.get(PS_FILE)
    if not d or len(d) < 24 or d[0:4] != b'\x02\x20\x09\x28':
        return None
    try:
        L1 = int.from_bytes(d[8:12], 'little')
        seg1 = d[20:20 + L1]
        n, i = q.read_varint(seg1, 0)
        fields = []
        while i < len(seg1):
            t, i = q.read_varint(seg1, i)
            ln, i = q.read_varint(seg1, i)
            fields.append(seg1[i:i + ln].decode('utf-8', 'replace'))
            i += ln
        if len(fields) != n:
            return None
        return fields
    except Exception:
        return None


# ---------------- 检查项 ----------------

@check('structure', '记录容器结构：重建一致、无空段、末条无终止符、cfg 记录数、字符串索引')
def check_structure(ctx, fails, notes):
    n_ok = n_skip = 0
    for name, payload, parsed in ctx.objs:
        if payload is None:
            # 负载长度前缀与实际字节数对不上：软件读这个对象时会直接失败，属「能不能打开」的硬伤
            fails.append('%s: 负载长度前缀与内容不符（该对象已损坏）' % name[:8])
            continue
        if not parsed:
            # 不是记录容器：设备对象、任务对象等，按各自结构另行核对
            n_skip += 1
            continue
        n_ok += 1
        t, secs, tail = parsed
        if q.build_container(t, secs, tail) != payload:
            fails.append('%s: 重建与原字节不一致' % name[:8])
        for si, sec in enumerate(secs):
            recs = sec['recs']
            if not recs:
                fails.append('%s: section %d 是空段（编辑器判 [未知]）' % (name[:8], si))
                continue
            if recs[-1][2]:
                fails.append('%s: section %d 末条带终止符' % (name[:8], si))
            if sec['cfg'] and sec['cfg'][-1] != len(recs):
                fails.append('%s: section %d cfg 记录数 %s ≠ 实际 %d'
                             % (name[:8], si, sec['cfg'][-1], len(recs)))
            for A, B, term in recs:
                if B >= len(ctx.strings):
                    fails.append('%s: 字符串索引 %d 越界（表长 %d）'
                                 % (name[:8], B, len(ctx.strings)))
                    break
    notes.append('对象：可解析 %d、跳过 %d' % (n_ok, n_skip))


@check('objpair', '对象成对：每个 .object 都有 .meta、每个 .meta 都有 .object')
def check_obj_pairs(ctx, fails, notes):
    objs = set(n[:-7] for n in ctx.blobs if n.endswith('.object'))
    metas = set(n[:-5] for n in ctx.blobs if n.endswith('.meta'))
    for x in sorted(objs - metas):
        fails.append('%s: 有 .object 没有 .meta（项目树里没有这个对象）' % x[:8])
    for x in sorted(metas - objs):
        fails.append('%s: 有 .meta 没有 .object（项目树里挂了个空对象）' % x[:8])


CURRENT_META_MARK = 1119


def meta_last_varint(payload):
    """元信息负载的最后一个 varint；读不动返回 None。"""
    i = 0
    last = None
    while i < len(payload):
        s = i
        last, i = q.read_varint(payload, i)
        if i <= s:
            return None
    return last


@check('storefmt', '新增对象是软件自己写出的：元信息末位标记为当前软件写法（需要 --orig）')
def check_store_format(ctx, fails, notes):
    if not ctx.orig:
        notes.append('未给原件（--orig），跳过「新增对象写法」比对')
        return
    orig_guids = set(n[:-7] for n in ctx.orig_blobs if n.endswith('.object'))
    added = sorted(set(n[:-7] for n in ctx.blobs if n.endswith('.object')) - orig_guids)
    if not added:
        notes.append('没有新增对象')
        return
    bad = 0
    for g in added:
        meta = ctx.blobs.get(g + '.meta')
        if meta is None:
            continue
        _, mp = q.split_file(meta)
        if mp is None:
            fails.append('%s: 元信息读不动' % g[:8])
            bad += 1
            continue
        mark = meta_last_varint(mp)
        if mark != CURRENT_META_MARK:
            bad += 1
            fails.append('%s: 元信息末位是 %s，不是本工程软件当前写法 %d —— 这个对象不是软件自己写出的，'
                         '多半是从别的工程原样搬来的对象；软件加载会报「找不到序列化器」整包打不开，'
                         '对象只能由软件脚本接口创建后保存' % (g[:8], mark, CURRENT_META_MARK))
    if bad == 0:
        notes.append('新增 %d 个对象，写法与软件一致' % len(added))


def parse_task_call_items(payload):
    """解析任务对象 0x2A 的挂载调用列表，返回 (配置区整数, 程序名引用列表, 错误说明|None)。

    0x0F 0x29 之后：每项 = <程序名引用 varint> 0x11；
    相邻两项之间用 0x29 分隔；最后一项的 0x11 后直接是结束符 0x00。
    删除最后一项时，它前面的 0x29 分隔符必须一起删掉；只删项、把 0x29 留在
    最后一项与 0x00 之间，会变成「悬空分隔符」，计数看似对得上，LeadSys 却会
    在加载任务配置时报错（EtherCAT任务整条变红叉）。
    """
    vals, j = [], 2
    while j < len(payload) - 1 and not (payload[j] == 0x0F and payload[j + 1] == 0x29):
        try:
            v, j = q.read_varint(payload, j)
        except Exception:
            return vals, [], '配置区 varint 截断'
        vals.append(v)
    if j >= len(payload) - 1:
        return vals, [], '找不到调用列表起点 0F 29'
    k, items = j + 2, []
    if k < len(payload) and payload[k] == 0x00:
        return vals, items, None
    while True:
        if k >= len(payload):
            return vals, items, '调用列表缺少结束符 00'
        try:
            ref, nk = q.read_varint(payload, k)
        except Exception:
            return vals, items, '第 %d 项程序名引用不可读' % (len(items) + 1)
        if nk >= len(payload) or payload[nk] != 0x11:
            got = ('文件末尾' if nk >= len(payload) else '0x%02X' % payload[nk])
            return vals, items, '第 %d 项程序名引用后应为 0x11，实际为 %s（列表结构错位）' % (len(items) + 1, got)
        items.append(ref)
        if nk + 1 >= len(payload):
            return vals, items, '第 %d 项后缺少分隔符或结束符' % len(items)
        sep = payload[nk + 1]
        if sep == 0x00:
            break
        if sep != 0x29:
            return vals, items, '第 %d 项后应为分隔符 0x29 或结束符 00，实际为 0x%02X' % (len(items), sep)
        if nk + 2 >= len(payload):
            return vals, items, '第 %d 项后的 0x29 是悬空分隔符（后面没有下一项）' % len(items)
        if payload[nk + 2] == 0x00:
            return vals, items, '第 %d 项后 0x29 是悬空分隔符（分隔符后直接就是结束符 00）：删项时没把前一项的 0x29 一起删掉' % len(items)
        k = nk + 2
    return vals, items, None


@check('taskcalls', '任务对象：调用列表结构合法（0x29 分隔、末项后直接 00），且配置区末位的调用项数与实际项数一致')
def check_task_calls(ctx, fails, notes):
    bad_before = len(fails)
    seen = 0
    for name, payload, parsed in ctx.objs:
        if not payload or payload[0] != 0x0F:
            continue
        try:
            t, i = q.read_varint(payload, 1)
        except Exception:
            continue
        if t != 0x2A:
            continue
        seen += 1
        vals, items, err = parse_task_call_items(payload)
        if err:
            fails.append('%s: 任务调用列表损坏——%s' % (name[:8], err))
            continue
        for pos, ref in enumerate(items, 1):
            if ref >= len(ctx.strings):
                fails.append('%s: 任务调用列表第 %d 项引用了越界字符串下标 %d' % (name[:8], pos, ref))
                continue
            raw = ctx.strings[ref]
            text = (raw.decode('utf-8', 'replace') if isinstance(raw, (bytes, bytearray)) else str(raw)).strip()
            if not text:
                fails.append('%s: 任务调用列表第 %d 项引用了空字符串下标 %d' % (name[:8], pos, ref))
        cnt = len(items)
        if vals and vals[-1] != cnt:
            fails.append('%s: 配置区末值 %d ≠ 实际调用项 %d（增删挂载程序后没同步或列表结构错位）'
                         % (name[:8], vals[-1], cnt))
    if seen and len(fails) == bad_before:
        notes.append('任务对象 %d 个，调用列表结构、分隔/结束符与项数已逐项核对' % seen)
    elif seen:
        notes.append('任务对象 %d 个，其中 %d 处调用列表结构或项数不过' % (seen, len(fails) - bad_before))


@check('orphans', '删除残留：任务挂载的程序、声明用的自定义类型都在工程里存在')
def check_orphans(ctx, fails, notes):
    """删了一处、另一处还留着时，交叉引用会指向不存在的名字。

    ① 任务对象里的挂载程序项按字符串下标解出名字，工程里必须有同名 PROGRAM / FUNCTION_BLOCK / FUNCTION；
    ② 变量声明里用到的非基本类型若既不是本工程 TYPE／FB，也不在 IEC 基本类型表里，按外部类型列出供核对。
       不按变量名前缀或语言猜它“应该是自定义类型”，因为库类型天然不在工程源码里。
    """
    defined = set()
    types = set()
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        for line in seq:
            st = line.strip()
            m = re.match(r'^(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)', st)
            if m:
                defined.add(m.group(2).lower())
            m = re.match(r'^TYPE\s+([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)', st)
            if m:
                types.add(m.group(1).lower())

    called = []
    for name, payload, parsed in ctx.objs:
        if not payload or payload[0] != 0x0F:
            continue
        try:
            t, i = q.read_varint(payload, 1)
        except Exception:
            continue
        if t != 0x2A:
            continue
        j = i
        while j < len(payload) - 1 and not (payload[j] == 0x0F and payload[j + 1] == 0x29):
            _, j = q.read_varint(payload, j)
        if j >= len(payload) - 1:
            continue
        k = j + 2
        while k < len(payload) and payload[k] != 0:
            try:
                v, nk = q.read_varint(payload, k)
            except Exception:
                break
            if nk + 1 >= len(payload) or payload[nk] != 0x11:
                break
            if v < len(ctx.strings):
                called.append(ctx.strings[v].decode('utf-8', 'replace'))
            k = nk + 2

    missing_calls = [c for c in called if '.' not in c and c.lower() not in defined]
    for c in missing_calls[:10]:
        fails.append('任务挂载的程序在工程里不存在：%s' % c)
    notes.append('任务挂载：%d 项，缺对象 %d 项' % (len(called), len(missing_calls)))

    used_types = set()
    typ_re = re.compile(r':\s*([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)')
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        invar = False
        for line in seq:
            st = line.strip()
            if st.startswith('VAR'):
                invar = True
                continue
            if st == 'END_VAR':
                invar = False
                continue
            if not invar:
                continue
            m = typ_re.search(line)
            if not m:
                continue
            ty = m.group(1)
            up = ty.upper()
            if up in ('IF', 'THEN', 'ELSE', 'ELSIF', 'CASE', 'OF', 'FOR', 'TO', 'BY', 'WHILE', 'DO', 'REPEAT', 'UNTIL',
                      'RETURN', 'AND', 'OR', 'XOR', 'NOT', 'MOD', 'ARRAY', 'STRUCT', 'POINTER', 'REFERENCE'):
                continue
            if up not in ELEMENTARY_TYPE_BITS and up not in ('STRING', 'WSTRING'):
                used_types.add(ty.lower())
    external_types = sorted(t for t in used_types if t not in types and t not in defined)
    notes.append('类型引用：非基本类型 %d 个，其中本工程 TYPE／FB／PROGRAM %d 个、外部或库类型 %d 个%s'
                 % (len(used_types), len(used_types) - len(external_types), len(external_types),
                    ('（%s）' % '、'.join(external_types[:10])) if external_types else ''))


@check('persistent', '持久变量三处一致：声明 / PersistentVars 对象 / persistentvarlists.auxiliary')
def check_persistent(ctx, fails, notes):
    fields = ps_registry_fields(ctx)
    paths = ps_instance_paths(ctx)
    decl = ps_declared(ctx)
    groups = registry_groups(fields) if fields else []
    # 命名空间以 PersistentVars 里出现的为准——属性表里的 System.String 这类类型名不算条目
    ns_known = set()
    for nm, owners in paths.items():
        for g in groups:
            m = PATH_RE.match(g[0])
            if m and m.group(2) == nm:
                ns_known.add(m.group(1))
    reg_paths = []
    for g in groups:
        m = PATH_RE.match(g[0])
        if is_persistent_tombstone(g[0]):
            continue
        if m and m.group(1) in ns_known:
            reg_paths.append((m.group(1), m.group(2), group_has_libtype(g)))

    if not decl and not paths and not reg_paths:
        notes.append('持久变量：声明、PersistentVars 对象与注册表都没有条目')
        return
    if fields is None:
        if decl or paths:
            fails.append('持久变量：有持久声明或登记，但 %s 缺失或读不出来' % PS_FILE)
            fields = []
        else:
            notes.append('持久变量：没有声明或登记，%s 不参与判定' % PS_FILE)
            return

    for ns, nm, is_lib in reg_paths:
        if nm in decl:
            continue
        if is_lib:
            notes.append('注册表里的 %s.%s 是库对象的持久数据，声明里没有属正常' % (ns, nm))
        else:
            fails.append('注册表里的 %s.%s 在声明里找不到' % (ns, nm))
    for nm, owners in paths.items():
        if nm not in decl:
            fails.append('PersistentVars 里的 %s 在声明里找不到（%s）'
                         % (nm, '、'.join(sorted(owners)[:3])))

    reg_set = set(nm for _, nm, is_lib in reg_paths if not is_lib)
    pv_set = set(paths)
    # 声明成持久却没登记实例路径：编译报 C0244，运行期不保持（掉电回初值）
    missing_ps = sorted(set(decl) - pv_set)
    for nm in missing_ps[:12]:
        fails.append('声明成持久但没登记实例路径（编译 C0244、掉电不保持）：%s' % nm)
    if missing_ps:
        notes.append('持久变量：%d 个声明成持久却未登记（以上已列）' % len(missing_ps))
    if reg_set != pv_set:
        only_reg = sorted(reg_set - pv_set)[:5]
        only_pv = sorted(pv_set - reg_set)[:5]
        fails.append('注册表与 PersistentVars 变量集合不一致：仅在注册表 %d（%s）、仅在对象 %d（%s）'
                     % (len(reg_set - pv_set), '、'.join(only_reg),
                        len(pv_set - reg_set), '、'.join(only_pv)))

    # 序号从 1 连续、偏移随之递增；不绑定具体起点与步长
    k = 0
    prev_off = None
    for idx, f in enumerate(fields):
        s = f.strip()
        if not s.isdigit() or int(s) != k + 1:
            continue
        if idx + 1 >= len(fields):
            break
        nx = fields[idx + 1].strip()
        if not nx.isdigit():
            continue
        off = int(nx)
        if off <= k or (prev_off is not None and off <= prev_off):
            continue
        k += 1
        prev_off = off
    if k and k != len(reg_paths) and k + 1 != len(reg_paths):
        fails.append('注册表序号/偏移不连续：走到 %d 组，变量 %d 个' % (k, len(reg_paths)))
    elif k and k + 1 == len(reg_paths):
        notes.append('持久变量：有 1 条无序号/偏移的条目（原样保留的特殊条目）')
    notes.append('持久变量：注册表 %d 条、PersistentVars %d 条、序号连续 %d 组'
                 % (len(reg_paths), len(pv_set), k))


@check('emptyseg', '无变量的空 VAR 段（只判本次改过的对象）')
def check_empty_segments(ctx, fails, notes):
    """段头紧跟 END_VAR、中间没有变量的段——删掉，别留空壳。

    给 --orig 时只判与原件不同的对象：原件本来就带着的空段不重复报。
    """
    def is_head(s):
        s = s.strip()
        return (s == "VAR" or s.startswith("VAR_") or s.startswith("VAR ")) and "END_VAR" not in s

    untouched = set()
    if ctx.orig:
        for n, data in ctx.orig_blobs.items():
            if n.endswith('.object') and ctx.blobs.get(n) == data:
                untouched.add(n)

    n = 0
    for name, payload, parsed in ctx.objs:
        if name in untouched:
            continue
        if not parsed:
            continue
        seq = [ctx.strings[B].decode('utf-8', 'replace') if B < len(ctx.strings) else ''
               for sec in parsed[1] for A, B, term in sec['recs']]
        for i in range(len(seq) - 1):
            if is_head(seq[i]) and seq[i + 1].strip() == "END_VAR":
                n += 1
                fails.append('%s: 空 VAR 段（%s 紧跟 END_VAR）' % (name[:8], seq[i].strip()))
    if n == 0:
        notes.append('空 VAR 段：无')


# 标准 IEC/CODESYS 基本类型位宽；STRING 单独按容量计算（含结束符）。
ELEMENTARY_TYPE_BITS = {
    'BOOL': 1, 'BIT': 1,
    'BYTE': 8, 'SINT': 8, 'USINT': 8,
    'WORD': 16, 'INT': 16, 'UINT': 16,
    'DWORD': 32, 'DINT': 32, 'UDINT': 32, 'REAL': 32,
    'LWORD': 64, 'LINT': 64, 'ULINT': 64, 'LREAL': 64,
    'TIME': 32, 'TOD': 32, 'TIME_OF_DAY': 32, 'DATE': 32,
    'DT': 32, 'DATE_AND_TIME': 32,
    'LTIME': 64, 'LTOD': 64, 'LDATE': 64, 'LDT': 64,
}


def _eval_int_expr(expr, constants):
    """求值数组边界：整数、整数常量、+ - * / MOD 与括号；不可求值就报错，不猜。"""
    try:
        tree = ast.parse(expr.strip(), mode='eval')
    except SyntaxError:
        raise ValueError('整数表达式无法解析: %s' % expr)

    def ev(node):
        if isinstance(node, ast.Expression):
            return ev(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, int) and not isinstance(node.value, bool):
            return node.value
        if isinstance(node, ast.Name):
            key = node.id.upper()
            if key in constants:
                return constants[key]
            raise ValueError('常量不可求值: %s' % node.id)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            value = ev(node.operand)
            return value if isinstance(node.op, ast.UAdd) else -value
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod)):
            a, b = ev(node.left), ev(node.right)
            if isinstance(node.op, ast.Add):
                return a + b
            if isinstance(node.op, ast.Sub):
                return a - b
            if isinstance(node.op, ast.Mult):
                return a * b
            if b == 0:
                raise ValueError('常量表达式除以零')
            if isinstance(node.op, ast.Div):
                if a % b:
                    raise ValueError('常量表达式不是整数')
                return a // b
            if isinstance(node.op, ast.FloorDiv):
                return a // b
            return a % b
        raise ValueError('不支持的表达式成分: %s' % type(node).__name__)

    return ev(tree)


def collect_int_constants(texts):
    """收集 VAR_GLOBAL/VAR CONSTANT 里的整型常量，供数组边界求值。"""
    head_re = re.compile(r'^(VAR|VAR_GLOBAL)\b', re.I)
    const_decl_re = re.compile(r'^\s*([A-Za-z_]\w*)\s*:\s*[A-Za-z_][\w.]*\s*:=\s*([^;]+);')
    vals = {}
    for _ in range(3):
        changed = False
        for name, seq in texts.items():
            in_const = False
            for raw in seq:
                code = raw.split('//', 1)[0]
                st = code.strip()
                if head_re.match(st):
                    in_const = 'CONSTANT' in st.upper()
                    continue
                if st.upper() == 'END_VAR':
                    in_const = False
                    continue
                if not in_const:
                    continue
                m = const_decl_re.match(code)
                if not m:
                    continue
                key = m.group(1).upper()
                if key in vals:
                    continue
                try:
                    vals[key] = _eval_int_expr(m.group(2), vals)
                    changed = True
                except ValueError:
                    pass
        if not changed:
            break
    return vals


def type_layout_bits(typ, constants=None):
    """返回 (单元素位宽, 数组元素总数)。覆盖基本类型、STRING/WSTRING、多维/嵌套ARRAY。

    基本类型按 IEC/CODESYS 位宽表；STRING[n]/STRING(n) 为 (n+1)*8 位，WSTRING 为
    (n+1)*16 位，省略长度按默认 80 字符；数组边界可为整数常量表达式。
    无法确定位宽的用户类型、结构体、指针等抛出 ValueError，由检查项报出，不默认当 1 位。
    """
    constants = constants or {}
    s = typ.split(':=', 1)[0]
    s = re.sub(r'\(\*.*?\*\)', ' ', s, flags=re.S)
    s = re.sub(r'//.*', ' ', s)
    s = re.sub(r'\s+', ' ', s).strip()
    if not s:
        raise ValueError('缺少类型')
    count = 1
    while re.match(r'^ARRAY\b', s, re.I):
        m = re.match(r'^ARRAY\s*\[([^\]]+)\]\s*OF\s+(.+)$', s, re.I | re.S)
        if not m:
            raise ValueError('ARRAY 声明无法解析')
        for dim in m.group(1).split(','):
            mm = re.match(r'^\s*(.+?)\s*\.\.\s*(.+?)\s*$', dim)
            if not mm:
                raise ValueError('ARRAY 边界无法解析: %s' % dim.strip())
            lo = _eval_int_expr(mm.group(1), constants)
            hi = _eval_int_expr(mm.group(2), constants)
            if hi < lo:
                raise ValueError('ARRAY 上界小于下界: %s' % dim.strip())
            count *= hi - lo + 1
        s = m.group(2).strip()
    up = re.sub(r'\s+', '', s).upper()
    if up in ELEMENTARY_TYPE_BITS:
        return ELEMENTARY_TYPE_BITS[up], count
    m = re.match(r'^(W?STRING)(?:\[(\d+)\]|\((\d+)\))?$', up)
    if m:
        length = int(m.group(2) or m.group(3) or 80)
        char_bits = 16 if m.group(1) == 'WSTRING' else 8
        return (length + 1) * char_bits, count
    raise ValueError('不支持或无法确定位宽的类型: %s' % s)


def type_width_bits(typ, constants=None):
    base, count = type_layout_bits(typ, constants)
    return base * count


def address_span(area, num, bit, typ, constants=None):
    """返回 (地址空间 M/I/Q, 位起点, 占用位数)。

    每个元素的占位取「地址单元位宽」与「元素类型位宽」较大者；数组再乘元素数。
    %MX 起点为 字节号*8+位号，其余前缀按各自的字节/字/双字宽度换算；M/I/Q 三个空间分开。
    """
    area = area.upper()
    if len(area) != 2 or area[0] not in 'MIQ' or area[1] not in 'XBWD':
        raise ValueError('不支持的直接地址区: %%%s' % area)
    base, count = type_layout_bits(typ, constants)
    unit = {'X': 1, 'B': 8, 'W': 16, 'D': 32}[area[1]]
    if area[1] == 'X':
        lo = int(num) * 8 + int(bit or 0)
    else:
        if bit is not None:
            raise ValueError('非位地址不应带位号: %%%s%s.%s' % (area, num, bit))
        lo = int(num) * unit
    return area[0], lo, max(unit, base) * count


@check('addrspan', '地址位级交叉：带 AT 的变量按类型真实位宽算区间，逐对查重叠（多维ARRAY/STRING展开）')
def check_addr_span(ctx, fails, notes):
    """把每个带 AT 的声明换算成「地址空间 + 位起点 + 位宽」，同空间内两两比对。

    类型位宽见 type_layout_bits/address_span；M/I/Q 三个地址空间分别计算。
    一方地址范围完全覆盖另一方的（字/双字里的字节或位视图）单列为叠加并提示确认是否刻意共享；
    只有部分相交、互不包含的地址一律判为交叉，不靠变量名猜是否有意。
    无法确定位宽的类型直接判不过，避免旧版把未知类型默认 1 位而漏报重叠。
    """
    head_re = re.compile(r'^(VAR|VAR_GLOBAL|VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_TEMP)\b')
    at_re = re.compile(r'^\s*([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s+AT\s+%([A-Z]{2})(\d+)(?:\.(\d+))?\s*:\s*([^;]+)')

    texts = all_texts(ctx.objs, ctx.strings)
    constants = collect_int_constants(texts)
    spans = []
    unknown = []
    for name, seq in texts.items():
        invar = False
        inblock = False
        for line in seq:
            s = line
            out = []
            i = 0
            while i < len(s):
                if inblock:
                    j = s.find('*)', i)
                    if j < 0:
                        i = len(s)
                        break
                    i = j + 2
                    inblock = False
                    continue
                j = s.find('(*', i)
                k = s.find('//', i)
                if k >= 0 and (j < 0 or k < j):
                    out.append(s[i:k])
                    i = len(s)
                    break
                if j < 0:
                    out.append(s[i:])
                    i = len(s)
                    break
                out.append(s[i:j])
                i = j + 2
                inblock = True
            code = ''.join(out)
            st = code.strip()
            if head_re.match(st):
                invar = True
                continue
            if st.upper() == 'END_VAR':
                invar = False
                continue
            if not invar:
                continue
            m = at_re.match(code)
            if not m:
                continue
            nm, area, num, bit, typ = m.groups()
            try:
                space, lo, ln = address_span(area, int(num), bit, typ, constants)
            except ValueError as e:
                unknown.append((nm, area.upper(), int(num), typ.strip(), str(e)))
                continue
            spans.append((nm, area.upper(), int(num), space, lo, ln))

    hard = []
    alias = []
    for i, a in enumerate(spans):
        for c in spans[i + 1:]:
            if a[3] != c[3]:
                continue
            if a[4] < c[4] + c[5] and c[4] < a[4] + a[5]:
                a_contains = a[4] <= c[4] and c[4] + c[5] <= a[4] + a[5]
                c_contains = c[4] <= a[4] and a[4] + a[5] <= c[4] + c[5]
                if a_contains or c_contains:
                    if (a[0], c[0]) not in alias:
                        alias.append((a[0], c[0]))
                    continue
                hard.append('%s（%%%s%d）与 %s（%%%s%d）位区间重叠'
                            % (a[0], a[1], a[2], c[0], c[1], c[2]))
    for nm, area, num, typ, why in unknown[:20]:
        fails.append('位宽无法确定：%s（%%%s%d : %s）：%s' % (nm, area, num, typ, why))
    for h in hard[:10]:
        fails.append('地址交叉：%s' % h)
    notes.append('地址：%d 个带地址声明，位级交叉 %d 对' % (len(spans), len(hard)))
    if unknown:
        notes.append('位宽：%d 个带地址声明的类型无法确定位宽，已判不过' % len(unknown))
    if alias:
        notes.append('地址：%d 对范围叠加（一方完全覆盖另一方，可能是字与字节/位视图，请确认有意共享）：%s'
                     % (len(alias), '、'.join('%s/%s' % x for x in alias[:4])))


@check('identref', '标识符：引用不分大小写、赋值目标必须有声明')
def check_ident_refs(ctx, fails, notes):
    """三件事一起查，出一个结论。

    ① 标识符引用不分大小写——CoDeSys 忽略大小写，按大小写比对会漏掉只改了大小写的引用；
    ② 赋值目标出现、但全工程没有声明的变量——删声明时就是这里漏出来的；
    另附一份零引用声明清单供删变量前复核；设备 I/O 映射按名字引用的变量在 ST 里看不到引用，删前查映射表。
    """
    head_re = re.compile(r'^(VAR|VAR_GLOBAL|VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_TEMP)\b')
    ident_re = re.compile(r'[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*')
    at_re = re.compile(r'^\s*([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s+AT\s+%([A-Z]+)(\d+)(?:\.(\d+))?', re.I)
    KEYWORDS = set('if then else elsif end_if for to by do end_for case of end_case while '
                   'repeat until end_while exit return and or xor not mod true false '
                   'var end_var type end_type struct end_struct array program function '
                   'function_block method property var_input var_output var_in_out '
                   'var_global var_temp at retain persistent constant alias union end_union '
                   'sint usint int uint dint udint lint ulint word dword lword real lreal '
                   'bool byte string wstring'.split())

    declared = set()
    used = set()
    lhs = set()
    seen = set()
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        invar = False
        intype = False
        inblock = False
        paren_depth = 0  # 多行调用的实参表内，Name := 是形参名不是变量赋值
        for line in seq:
            s = line
            out = []
            i = 0
            while i < len(s):
                if inblock:
                    j = s.find('*)', i)
                    if j < 0:
                        i = len(s)
                        break
                    i = j + 2
                    inblock = False
                    continue
                j = s.find('(*', i)
                k = s.find('//', i)
                if k >= 0 and (j < 0 or k < j):
                    out.append(s[i:k])
                    i = len(s)
                    break
                if j < 0:
                    out.append(s[i:])
                    i = len(s)
                    break
                out.append(s[i:j])
                i = j + 2
                inblock = True
            code = ''.join(out)
            st = code.strip()
            if head_re.match(st):
                invar = True
                continue
            if st.upper() == 'END_VAR':
                invar = False
                continue
            if st.upper().startswith('TYPE '):
                intype = True
                continue
            if st.upper() == 'END_TYPE':
                intype = False
                continue
            if invar or intype:
                m = VAR_RE.match(code)
                if m:
                    declared.add(m.group(1).lower())
                continue
            for m in ident_re.finditer(code):
                seen.add(m.group(0).lower())
                before = code[m.start() - 1] if m.start() else ''
                after = code[m.end()] if m.end() < len(code) else ''
                if before == '.' or after in '.([':
                    continue
                word = m.group(0).lower()
                if word in KEYWORDS or word.startswith('end_'):
                    continue
                used.add(word)
            if paren_depth == 0:
                m = re.match(r'\s*([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s*(?::=|[SR]=)', code)
                if m:
                    lhs.add(m.group(1).lower())
            paren_depth = max(0, paren_depth + code.count('(') - code.count(')'))

    missing = sorted(u for u in lhs if u not in declared and u not in KEYWORDS)
    for u in missing[:20]:
        fails.append('未定义标识符（不分大小写）：%s' % u)
    notes.append('标识符：引用均有声明' if not missing else '标识符：%d 个用了没声明' % len(missing))

    unused = sorted(d for d in declared if d not in seen)
    notes.append('零引用声明 %d 个（ST 里没引用；设备 I/O 映射可能仍按名字引用，删前查设备对象的映射表）：%s'
                 % (len(unused), '、'.join(unused[:8]) if unused else '无'))

@check('varset', '变量集合与原件比对（需要 --orig）')
def check_varset(ctx, fails, notes):
    if not ctx.orig:
        notes.append('变量集合：未给 --orig，跳过')
        return
    if len(ctx.orig_blobs) != len(ctx.blobs):
        added = set(n[:-7] for n in ctx.blobs if n.endswith('.object')) - set(n[:-7] for n in ctx.orig_blobs if n.endswith('.object'))
        removed = set(n[:-7] for n in ctx.orig_blobs if n.endswith('.object')) - set(n[:-7] for n in ctx.blobs if n.endswith('.object'))
        notes.append('条目数不同：原件 %d、改后 %d（新增对象 %d、减少对象 %d）'
                     % (len(ctx.orig_blobs), len(ctx.blobs), len(added), len(removed)))

    def names(objs, strings):
        out = {}
        for name, payload, parsed in objs:
            if not parsed:
                continue
            ids = set()
            for sec in parsed[1]:
                for A, B, term in sec['recs']:
                    if B >= len(strings):
                        continue
                    m = VAR_RE.match(strings[B].decode('utf-8', 'replace'))
                    if m:
                        ids.add(m.group(1))
            out[name] = ids
        return out

    vo = names(ctx.orig_objs, ctx.orig_strings)
    vn = names(ctx.objs, ctx.strings)
    for k in vo:
        gone = vo[k] - vn.get(k, set())
        if gone:
            fails.append('%s: 少了 %d 个变量（%s）'
                         % (k[:8], len(gone), '、'.join(sorted(gone)[:5])))
    notes.append('变量集合：与原件逐对象比对完成')


@check('indent', '代码风格：一行只写一条语句；IF/FOR/CASE 块内语句要缩进（嵌套分层）')
def check_indent(ctx, fails, notes):
    """只报两类硬问题，不做纯排版挑剔：
    ① 一行里分号后面还跟着代码——多语句挤一行，改的时候最容易看错层次；
    ② 块内语句缩进不比块头深——嵌套没分层（END_/ELSIF/ELSE 除外）。
    声明区（VAR…END_VAR）与 PROGRAM/FUNCTION_BLOCK 等头行跳过；tab 按 4 列换算。
    """
    head = re.compile(r'^(IF|FOR|WHILE|REPEAT|CASE)\b', re.I)
    close = re.compile(r'^(END_IF|END_FOR|END_CASE|END_WHILE|END_REPEAT)\b', re.I)
    decl_start = re.compile(r'^(VAR|VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_GLOBAL|VAR_TEMP)\b', re.I)
    decl_end = re.compile(r'^END_VAR\b', re.I)
    skip_line = re.compile(r'^(PROGRAM|FUNCTION_BLOCK|FUNCTION|TYPE|STRUCT|END_STRUCT|END_TYPE|METHOD|PROPERTY|INTERFACE)\b', re.I)
    multi = re.compile(r';\s*[^\s;/)].*$')
    bad_multi, bad_indent = [], []
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        stack = []
        in_decl = False
        for line in seq:
            s = line.rstrip()
            body = s.lstrip()
            if not body or body.startswith('//') or body.startswith('(*'):
                continue
            up = body.split('//')[0].strip().upper()
            ind = len(s.expandtabs(4)) - len(body)
            if decl_start.match(up):
                in_decl = True
                continue
            if decl_end.match(up):
                in_decl = False
                continue
            if in_decl or skip_line.match(up):
                continue
            code = body.split('//')[0]
            if multi.search(code):
                bad_multi.append('%s: %s' % (name[:8], body[:60]))
            if close.match(up):
                if stack:
                    stack.pop()
                continue
            if head.match(code):
                stack.append(ind)
                continue
            if up.startswith('ELSIF') or up.startswith('ELSE'):
                continue
            if stack and ind <= stack[-1]:
                bad_indent.append('%s: %s' % (name[:8], body[:60]))
    for b in bad_multi[:10]:
        fails.append('一行多语句：%s' % b)
    for b in bad_indent[:10]:
        fails.append('嵌套未缩进：%s' % b)
    notes.append('缩进检查：多语句 %d 处、嵌套未缩进 %d 处' % (len(bad_multi), len(bad_indent)))


@check('fastcmp', '编码器位置、计数器、轴速度等采样值：不用等于某个具体值来捕捉，改用区间、锁存、变化检测或硬件捕捉')
def check_fast_compare(ctx, fails, notes):
    """扫描 ST 代码里的相等比较（=，不含赋值 :=、=>、<=、>=、<>）。
    高速计数、编码器位置、速度、模拟量等每周期都可能跨多步变化的量，拿等于某个值去捕捉会漏。
    只报证据明确的：一侧是单等于，操作数涉及计数器当前值、轴位置或速度反馈等库字段，或名字带位置、速度、计数、编码器等语义的量。
    两个快变量之间的 <> 用于“与上次采样比是否变化”是允许的，不报。
    无法静态追踪的别名、数组映象、库函数输出，仍靠人工复核，不把本项通过当成语义证明。
    """
    # 库反馈字段：计数器/轴/过程量的当前值。按通用字段名识别，不绑定某个工程的实例名。
    field_re = re.compile(
        r'\.\s*(diValue|fValue|fFrequency|fSetPosition|fActPos|fActualPosition|'
        r'diActPos|diActPosition|fActVelocity|fActVelocity|of_轴位置|of_轴速度)\b', re.I)
    name_re = re.compile(
        r'(位置|编码器|计数|速度|频率|转速|实际值|反馈值|position|encod|counter|velocity|speed|freq|feedback)', re.I)
    # 单等于：左右不能是 < > ! : = 的一侧；右侧不能是 >（=> 具名输出）
    eq_re = re.compile(r'(?<![<>=:!])=(?![=>])')
    hits = []
    for name, seq in all_texts(ctx.objs, ctx.strings).items():
        in_block = False
        for lno, raw in enumerate(seq, 1):
            s = raw
            out = []
            i = 0
            while i < len(s):
                if in_block:
                    j = s.find('*)', i)
                    if j < 0:
                        i = len(s)
                        break
                    i = j + 2
                    in_block = False
                    continue
                j = s.find('(*', i)
                k = s.find('//', i)
                if k >= 0 and (j < 0 or k < j):
                    out.append(s[i:k])
                    break
                if j < 0:
                    out.append(s[i:])
                    break
                out.append(s[i:j])
                i = j + 2
                in_block = True
            code = ''.join(out).strip()
            if not code:
                continue
            for m in eq_re.finditer(code):
                left = code[:m.start()].strip()
                right = code[m.end():].strip()
                # 取比较两侧最近的逻辑边界片段即可，不尝试完整表达式求值
                lfrag = re.split(r'\b(?:AND|OR|THEN|IF|ELSIF|WHILE|UNTIL|NOT)\b', left, flags=re.I)[-1].strip()
                # 赋值号右侧的相等比较：左操作数从最后一个 := 之后算，赋值目标名不参与判定
                if ':=' in lfrag:
                    lfrag = lfrag.rsplit(':=', 1)[1].strip()
                rfrag = re.split(r'\b(?:AND|OR|THEN|IF|ELSIF|WHILE|UNTIL|EXIT|RETURN)\b', right, flags=re.I)[0].strip()
                both = lfrag + ' = ' + rfrag
                if field_re.search(both) or name_re.search(both):
                    hits.append('%s:%d: %s' % (name[:8], lno, code[:96]))
    for h in hits[:12]:
        fails.append('编码器位置、计数、速度等采样值用了相等比较（改用区间/锁存，或与上次采样做<>变化检测）：%s' % h)
    notes.append('采样值相等比较：命中 %d 处%s'
                 % (len(hits), '' if len(hits) <= 12 else '（只列前12处）'))
    notes.append('本项是静态提示，不证明所有变化过程都已正确捕捉；别名赋值与库输出请人工复核')


@check('zip-format', 'zip 容器格式：条目名序列、压缩方式与条目属性要与基线一致；写回方式改变是 IDE 打开断言的常见原因')
def check_zip_format(ctx, fails, notes):
    """改工程文件时最容易踩的坑：重写 zip 时改变了容器写法。

    重写 zip 时若把条目改成 stored 或换压缩级别，压缩方式与条目属性随之改变，IDE 打开
    可能在反序列化时断言失败（BinaryWriter/ActiveSerializ…）。即使某条压缩后并不比原文
    小，也沿用原压缩方式。
    判据：重写时逐条沿用基线的 compress_type、flag_bits、external_attr 与 extra；
    最省事的做法是「读出原条目 ZipInfo → 只换字节 → writestr 原样写回」，不重建 ZipInfo。
    """
    def infos(path):
        with zipfile.ZipFile(path) as z:
            return [(i.filename, i.compress_type, i.flag_bits, len(i.extra or b''),
                     i.external_attr, i.file_size, i.compress_size) for i in z.infolist()]

    cur = infos(ctx.path)
    notes.append('zip 容器：%d 个条目（压缩方式：%s）'
                 % (len(cur), '、'.join('%s=%d' % (k, sum(1 for x in cur if x[1] == k))
                                        for k in sorted({x[1] for x in cur}))))

    if not ctx.baseline:
        fails.append('没有基线可比：改过工程要传 --baseline <改前副本>，否则无法确认容器写法与原来一致')
        return
    base = infos(ctx.baseline)
    bnames = [x[0] for x in base]
    cnames = [x[0] for x in cur]
    added = [n for n in cnames if n not in bnames]
    removed = [n for n in bnames if n not in cnames]
    if added or removed:
        fails.append('条目集合与基线不同：多 %d 条、少 %d 条（%s%s）'
                     % (len(added), len(removed),
                        ('新增 ' + '、'.join(added[:2])) if added else '',
                        ('；缺少 ' + '、'.join(removed[:2])) if removed else ''))
        return
    # 对象源码(.object/.meta)的相对顺序必须稳定；IDE 自己保存时会重排尾部编译缓存 .auxiliary，
    # 那是缓存不是工程内容，只记提示，不判不过。字符串表虽也是 .auxiliary，却承载对象字符串索引，
    # 不参与“缓存可重排”的豁免（它按名比较字节，下面仍会列出变化）。
    def stable_names(names):
        return [n for n in names if n.endswith('.object') or n.endswith('.meta')]
    if stable_names(bnames) != stable_names(cnames):
        fails.append('对象条目(.object/.meta)的顺序与基线不同：这不是缓存重排，需按基线顺序写回')
        return
    if bnames != cnames:
        notes.append('辅助缓存条目顺序与基线不同（IDE保存可重排，不影响对象顺序）')
    bad_ct = [n for n, ct, *_ in cur if dict((x[0], x[1]) for x in base).get(n) != ct]
    if bad_ct:
        fails.append('与基线压缩方式不一致：%d 条（如 %s）——重写时沿用原条目 compress_type'
                     % (len(bad_ct), '、'.join(bad_ct[:3])))
    bad_attr = []
    bmap = {x[0]: x for x in base}
    for n, ct, flag, extralen, attr, fs, cs in cur:
        b = bmap[n]
        if (flag, extralen, attr) != (b[2], b[3], b[4]):
            bad_attr.append(n)
    if bad_attr:
        fails.append('与基线条目属性不一致（flag/extra/external_attr）：%d 条（如 %s）'
                     % (len(bad_attr), '、'.join(bad_attr[:3])))
    if not bad_ct and not bad_attr:
        notes.append('与基线：%d 个条目名、压缩方式与条目属性全部一致' % len(cur))
    bb = load(ctx.baseline)
    changed = [n for n in cnames if n in bb and ctx.blobs.get(n) != bb[n]]
    notes.append('与基线字节不同的条目 %d 个：%s'
                 % (len(changed), '、'.join(changed[:8]) if changed else '无'))


@check('openable', '软件实开标记：必须由编辑器真实打开当前内容通过并登记 openable=true；缺失、false 或不匹配即不过')
def check_openable(ctx, fails, notes):
    """软件自己打开通过的硬标记，静态结构通过不能代替。

    通过标记由 codesys-open-check 在真实打开成功后写入：按被检文件的 SHA-256 命名，
    内容含 openable:true。文件内容一变哈希就变，旧标记自动失效；打开失败会撤掉同内容标记。
    失败时先查清真实报错并修复，再把通用判据同时补进规范与检查表。
    """
    with open(ctx.path, 'rb') as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    base = os.environ.get('DSH_OPENCHECK_DIR')
    if not base:
        home = os.environ.get('DSH_HOME')
        base = os.path.join(home, 'open-check') if home else os.path.join(tempfile.gettempdir(), 'dsh-opencheck')
    marker = os.path.join(base, digest + '.json')
    if not os.path.isfile(marker):
        fails.append('尚无软件实开通过标记（openable 不为 true）：先运行 codesys-open-check 实开当前改后工程；打不开就查原因修好再重检')
        return
    try:
        with open(marker, encoding='utf-8-sig') as f:
            flag = json.load(f)
    except Exception as e:
        fails.append('软件实开标记读不了：%s' % e)
        return
    if flag.get('openable') is not True:
        fails.append('软件实开标记 openable 不为 true：未通过真实打开检查')
        return
    if str(flag.get('sha256', '')).lower() != digest:
        fails.append('软件实开标记与当前工程内容不匹配：该标记不能给当前内容作保')
        return
    notes.append('软件实开标记：openable=true（%s）' % (flag.get('checkedAt') or '已登记'))


def load_extra(path):
    """加载外部检查文件；文件里 `from check_edit import check` 即可注册。"""
    import importlib.util
    spec = importlib.util.spec_from_file_location('_extra_checks', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

@check('semantic', '解码产物语义索引：对象/行号/调用与called_by/符号读写点/地址索引/00-索引口径一致（需要 --decoded）')
def check_semantic_index(ctx, fails, notes):
    decoded = getattr(ctx, 'decoded', None)
    if not decoded:
        return
    idx_path = os.path.join(decoded, '语义索引.json')
    if not os.path.isfile(idx_path):
        fails.append('语义索引：解码目录缺少 语义索引.json（旧产物请重新解码）')
        return
    try:
        idx = json.load(open(idx_path, encoding='utf-8'))
    except Exception as e:
        fails.append('语义索引：JSON 读不了：%s' % e)
        return
    objs = idx.get('objects') or []
    by_guid = {o.get('guid'): o for o in objs}
    if not objs:
        fails.append('语义索引：没有对象')
    problems = []
    for o in objs:
        rel = o.get('file') or ''
        mode = o.get('mode')
        if mode == 'raw-evidence':
            if not rel.startswith('raw/'):
                problems.append('%s 原始串未分流到 raw/' % o.get('name'))
            p = os.path.join(decoded, rel)
            if rel and not os.path.isfile(p):
                problems.append('%s 原始串文件不存在' % o.get('name'))
            continue
        if not rel.startswith('pous/'):
            problems.append('%s 可信源码不在 pous/' % o.get('name'))
            continue
        p = os.path.join(decoded, rel)
        if not os.path.isfile(p):
            problems.append('%s 源码文件不存在：%s' % (o.get('name'), rel))
            continue
        actual = len(open(p, 'r', encoding='utf-8-sig').read().splitlines())
        if actual != o.get('lines'):
            problems.append('%s 行数不一致：索引%s 实际%s' % (o.get('name'), o.get('lines'), actual))
        for c in o.get('calls', []):
            if not (1 <= int(c.get('line', 0)) <= actual):
                problems.append('%s 调用 %s 行号越界' % (o.get('name'), c.get('name')))
            if c.get('scope') == 'project' and c.get('target_guid') not in by_guid:
                problems.append('%s 调用目标不存在：%s' % (o.get('name'), c.get('target_name')))
        for caller in o.get('called_by', []):
            cs = [x for x in objs if x.get('name') == caller]
            if not cs or not any(any(c.get('target_guid') == o.get('guid') for c in x.get('calls', [])) for x in cs):
                problems.append('%s called_by %s 无对应调用点' % (o.get('name'), caller))
    # 符号读写点必须落在存在的对象和行号内
    for s in idx.get('symbols', []):
        for role in ('reads', 'writes'):
            for r in s.get(role, []):
                o = next((x for x in objs if x.get('name') == r.get('object')), None)
                if o is None or o.get('mode') == 'raw-evidence':
                    problems.append('符号 %s 的读写点指向不存在或原始串对象：%s' % (s.get('name'), r.get('object')))
                elif not (1 <= int(r.get('line', 0)) <= int(o.get('lines') or 0)):
                    problems.append('符号 %s 在 %s 的行号越界' % (s.get('name'), r.get('object')))
    # 地址索引必须与索引同源：带地址的声明符号都应出现
    csv_path = os.path.join(decoded, '地址索引.csv')
    if not os.path.isfile(csv_path):
        problems.append('缺少 地址索引.csv')
    else:
        import csv as _csv
        rows = list(_csv.DictReader(open(csv_path, encoding='utf-8-sig', newline='')))
        names = set((r.get('地址', ''), r.get('名称', '')) for r in rows)
        for s in idx.get('symbols', []):
            if s.get('address') and (s['address'], s.get('name')) not in names:
                problems.append('地址索引漏了 %s %s' % (s['address'], s.get('name')))
        if len(rows) < sum(1 for s in idx.get('symbols', []) if s.get('address')):
            problems.append('地址索引行数少于带地址符号数')
    # 索引文案与产物一致
    for fn in ('00-索引.md', '速读.md'):
        p = os.path.join(decoded, fn)
        if os.path.isfile(p):
            txt = open(p, encoding='utf-8').read()
            if fn == '00-索引.md' and '每网络（块）一行，条件｜动作｜读写地址' in txt:
                problems.append('00-索引.md 仍是旧速读口径')
            if fn == '速读.md' and '语义导航' not in txt:
                problems.append('速读.md 不是语义导航版本')
    fails.extend('语义索引：' + x for x in problems[:20])
    if len(problems) > 20:
        fails.append('语义索引：…还有%d项' % (len(problems) - 20))
    notes.append('语义索引：%d对象（可读%d、原始串%d），%d符号；%s'
                 % (len(objs), sum(1 for o in objs if o.get('mode') != 'raw-evidence'), sum(1 for o in objs if o.get('mode') == 'raw-evidence'), len(idx.get('symbols', [])), '一致' if not problems else '有%d处问题' % len(problems)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('proj')
    ap.add_argument('--orig', default=None, help='原件，给了就比对变量集合、查原件是否被改动')
    ap.add_argument('--baseline', default=None, help='基线工程（就地改前后对比用）：查条目序列、压缩方式、字节变化；不查原件指纹、允许与目标同路径的历史副本')
    ap.add_argument('--only', default=None, help='只跑这些检查项（逗号分隔）')
    ap.add_argument('--skip', default=None, help='跳过这些检查项（逗号分隔）')
    ap.add_argument('--extra', default=None, help='额外的检查文件')
    ap.add_argument('--decoded', default=None, help='已解码产物目录：核对语义索引、pous行号、调用/读写点、地址索引与00-索引口径')
    ap.add_argument('--list', action='store_true', help='列出所有检查项')
    a = ap.parse_args()

    if a.extra:
        load_extra(a.extra)
    if a.list:
        for cid, desc, fn in CHECKS:
            print('%-12s %s' % (cid, desc))
        return 0

    only = set(x.strip() for x in a.only.split(',')) if a.only else None
    skip = set(x.strip() for x in a.skip.split(',')) if a.skip else set()

    fails, notes = [], []
    if a.orig:
        if os.path.abspath(a.proj) == os.path.abspath(a.orig):
            print('❌ 目标文件就是原件：改动必须落在复制出来的工作副本上')
            return 1
        check_orig_untouched(a.orig, fails, notes)
        if any('原件已被改动' in f for f in fails):
            for n in notes:
                print('  ' + n)
            print('❌ 不过 %d 项：' % len(fails))
            for f in fails:
                print('   - ' + f)
            return 1

    ctx = Ctx(a.proj, load(a.proj), a.orig, a.baseline)
    ctx.decoded = a.decoded
    per_check = []
    for cid, desc, fn in CHECKS:
        if only is not None and cid not in only:
            continue
        if cid in skip:
            continue
        before = len(fails)
        fn(ctx, fails, notes)
        per_check.append((cid, fails[before:]))

    for n in notes:
        print('  ' + n)

    # 带 --baseline 时按对象与提示文本做差集：同一套检查再跑一遍基线，分出「本次新增」与「基线已有」。
    diffed = False
    if a.baseline and fails:
        try:
            base_ctx = Ctx(a.baseline, load(a.baseline), a.orig, a.baseline)
            base_fails = []
            for cid, desc, fn in CHECKS:
                if only is not None and cid not in only:
                    continue
                if cid in skip or cid in ('openable', 'semantic'):
                    continue
                fn(base_ctx, base_fails, [])
            base_count = {}
            for f in base_fails:
                base_count[f] = base_count.get(f, 0) + 1
            old_fails, new_fails = [], []
            for cid, fs in per_check:
                if cid == 'openable':
                    continue
                for f in fs:
                    if base_count.get(f, 0) > 0:
                        base_count[f] -= 1
                        old_fails.append((cid, f))
                    else:
                        new_fails.append((cid, f))
            openable_fails = [f for cid, fs in per_check if cid == 'openable' for f in fs]
            print('基线对比（%s）：本次新增不过 %d 项；基线已有 %d 项'
                  % (os.path.basename(a.baseline), len(new_fails), len(base_fails)))
            if old_fails:
                groups = {}
                for cid, f in old_fails:
                    groups.setdefault(cid, []).append(f)
                print('基线已有提示（不计本次失败，按检查项归并）：')
                for cid, desc, fn in CHECKS:
                    if cid not in groups:
                        continue
                    items = groups[cid]
                    sample = items[0] if len(items[0]) <= 80 else items[0][:80] + '…'
                    print('   - %s：%d 项（如 %s）' % (cid, len(items), sample))
            if new_fails:
                print('❌ 本次新增不过 %d 项：' % len(new_fails))
                for cid, f in new_fails[:40]:
                    print('   - [%s] %s' % (cid, f))
                if len(new_fails) > 40:
                    print('   …还有 %d 项' % (len(new_fails) - 40))
            if openable_fails:
                print('❌ openable 未通过 %d 项：' % len(openable_fails))
                for f in openable_fails[:10]:
                    print('   - ' + f)
            diffed = True
            if not new_fails and not openable_fails:
                print('✅ 本次改动未新增不过项' + ('' if openable_fails else '，openable 已通过'))
                return 0
            return 1
        except Exception as ex:
            print('  note 基线复跑失败，未做新增/已有差集：%s: %s' % (type(ex).__name__, ex))
    if diffed:
        return 1
    if not fails:
        print('✅ 全部通过')
        return 0
    print('❌ 不过 %d 项：' % len(fails))
    for f in fails[:40]:
        print('   - ' + f)
    if len(fails) > 40:
        print('   …还有 %d 项' % (len(fails) - 40))
    return 1


if __name__ == '__main__':
    sys.exit(main())
