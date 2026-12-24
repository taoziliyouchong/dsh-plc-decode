# -*- coding: utf-8 -*-
"""PLC 地址比较与排序的唯一核心实现（纯标准库，可 import、可命令行）。
CoDeSys 解码地址索引、工程修改工具都调用本模块，别处不再另写比较规则。

规则：
  CODESYS/IEC 地址按真实起始位置排：各区域（I、Q、M）各自编号；位地址 .n 是字节编号.位号，
  字节/字/双字/长字的编号是各自单位的序号（%MB2240 从字节 2240 起，%MW3000 从字节 6000 起，
  %MD100 从字节 400 起，%ML10 从字节 80 起）。同一区域内按起始位序号排，起始相同由粗到细（长字→双字→字→字节→位）。
  编号易错点：%MX 的编号是字节号，%MW 的编号是字号（起始字节=字编号×2）；
  尾号相同不等于同一位置，判断重叠必须比较换算后的起始字节/位，不能比前缀后的数字。
  台达地址按器件类型分组（X→Y→M→S→T→C→D），同类型按编号、位号排。
  不同区域/类型各自编号，只分组排列，不比较物理大小。排序稳定，同键保持输入先后。

支持：CODESYS/IEC %MW3000 %MB2240 %MX2300.0 %MD100 %ML10 %IX0.7 %QX0.7 %QW4（% 可省）；
      台达简写 D670 M550 M2300.0 T0 C1 S20 X0 Y0；大小写不敏感、全角 ％ ． 兼容。

修改工具里直接 import：
    from addr_compare import parse_address, address_sort_key, sort_address_tokens, parse_declaration_line
    rows = [parse_declaration_line(s) for s in lines]
    addressed = sorted((r for r in rows if r and r['address']), key=lambda r: address_sort_key(r['address']))
    ordered = sort_address_tokens(tokens)          # 一批地址稳定升序（解析后的 dict 列表）
    batch = batch_sort({'区1': ['%MW6000', '%MX2300.0'], '区2': ['D3000', 'D670']})

命令行：
    python addr_compare.py sort "%MW6550" "%MW6500" "%MW6000"
    python addr_compare.py sort --json "D670 D3000 M550"
    python addr_compare.py compare %MX1800.0 %MW3000
    python addr_compare.py batch --json 批1.txt 批2.txt
    python addr_compare.py batch --json "D670 D3000" "M550 M80"
batch 每个参数是一组独立批次：存在文件则先按声明行取 AT 地址（如解码后的声明文件），
无声明行按普通地址文本；非文件按普通地址文本。sort 支持多地址升序，compare 只比两个。
"""
from __future__ import annotations

import json
import os
import re
import sys

__all__ = ['AddressError', 'parse_address', 'try_parse_address', 'address_sort_key', 'compare_addresses',
           'sort_address_tokens', 'extract_addresses', 'split_address_text', 'parse_declaration_line',
           'extract_declaration_addresses', 'extract_from_file', 'batch_sort', 'format_batch', 'main']

AREA_NAME = {'I': '输入区', 'Q': '输出区', 'M': '标志/寄存器区'}
SIZE_NAME = {'X': '位', 'B': '字节', 'W': '字', 'D': '双字', 'L': '长字'}
DELTA_NAME = {'D': ('D区', '数据寄存器（字）'), 'M': ('M区', '继电器位'), 'X': ('X区', '输入继电器位'),
              'Y': ('Y区', '输出继电器位'), 'T': ('T区', '定时器'), 'C': ('C区', '计数器'), 'S': ('S区', '状态继电器')}
IEC_AREA_ORDER = {'I': 0, 'Q': 1, 'M': 2}
IEC_SIZE_BYTES = {'X': 1, 'B': 1, 'W': 2, 'D': 4, 'L': 8}
IEC_SIZE_ORDER = {'L': 0, 'D': 1, 'W': 2, 'B': 3, 'X': 4}
DELTA_TYPE_ORDER = {'X': 0, 'Y': 1, 'M': 2, 'S': 3, 'T': 4, 'C': 5, 'D': 6}
ABS_RE = re.compile(r'%[IQM][XBWDL]\d+(?:\.\d+)?', re.I)
DECL_RE = re.compile(r'^\s*([A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*)\s+(?:AT\s+(%[A-Z]{2}\d+(?:\.\d+)?)\s+)?:\s*(.*)$')
SPLIT_RE = re.compile(r'[\s,;|、]+')
_ABS_HINT = '支持示例：%MW3000、%MB2240、%MX2300.0、%MD100、%IX0.0、%QW4，或台达简写 D670、M550、M2300.0、T0、C1、S20、X0、Y0。'


class AddressError(ValueError):
    """地址写法无法识别。"""


def _norm(s):
    return str(s).strip().replace('％', '%').replace('．', '.').replace('，', ',').replace('；', ';')


def _stdio_utf8():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass


def parse_address(token):
    """解析一个地址 -> dict(input, canonical, area, size, kind, type_name, number, bit)；bit 无位号为 None；不合法抛 AddressError。"""
    raw = _norm(token)
    if not raw:
        raise AddressError('地址为空')
    s = re.sub(r'\s+', '', raw).upper()
    m = re.match(r'^(?:[^:]*?\bAT)?(%[A-Z]+\d+(?:\.\d+)?)(?::.*)?$', s)
    if m:
        s = m.group(1)
    # 一、CODESYS/IEC 绝对地址；二、省略 % 的 IEC 写法
    m = re.match(r'^%?([IQM])([XBWDL])(\d+)(?:\.(\d+))?$', s)
    if m:
        area, size, number = m.group(1), m.group(2), int(m.group(3))
        bit = None if m.group(4) is None else int(m.group(4))
        if size == 'X':
            if bit is None or not 0 <= bit <= 7:
                raise AddressError('位地址必须带 0~7 的位号：%s' % raw)
        elif bit is not None:
            raise AddressError('字节/字/双字/长字地址不能带位号：%s' % raw)
        return {'input': raw, 'canonical': '%%%s%s%d%s' % (area, size, number, '' if bit is None else '.%d' % bit),
                'area': area, 'size': size, 'kind': 'iec', 'number': number, 'bit': bit,
                'start_byte': number * IEC_SIZE_BYTES[size],
                'type_name': '%s·%s（%%%s%s）' % (AREA_NAME[area], SIZE_NAME[size], area, size)}
    # 三、台达简写
    m = re.match(r'^([DMXYTCS])(\d+)(?:\.(\d+))?$', s)
    if m:
        area, number = m.group(1), int(m.group(2))
        bit = None if m.group(3) is None else int(m.group(3))
        if bit is not None and area not in ('M', 'X', 'Y'):
            raise AddressError('该台达器件不支持位号：%s' % raw)
        if bit is not None and not 0 <= bit <= 7:
            raise AddressError('位号必须在 0~7：%s' % raw)
        zone, desc = DELTA_NAME[area]
        return {'input': raw, 'canonical': '%s%d%s' % (area, number, '' if bit is None else '.%d' % bit),
                'area': area, 'size': None if bit is None else 'X', 'kind': 'delta', 'number': number, 'bit': bit,
                'type_name': '台达 %s·%s' % (zone, desc)}
    raise AddressError('无法识别地址「%s」。%s' % (raw, _ABS_HINT))


def try_parse_address(token):
    if isinstance(token, dict):
        return token
    try:
        return parse_address(token)
    except AddressError:
        return None


def address_sort_key(address):
    """升序键；address 可为地址字符串或 parse_address 的 dict。
    IEC：(0, 区域序, 起始位序号, 粒度序)，起始相同由粗到细；台达：(1, 类型序, 编号, 位号键)，非位地址位号键为 -1。
    同键即同一地址（同区域同起始同粒度 / 同类型同编号同位号）。"""
    p = parse_address(address) if isinstance(address, str) else address
    if p['kind'] == 'iec':
        bit = 0 if p.get('bit') is None else p['bit']
        return (0, IEC_AREA_ORDER[p['area']], p['number'] * IEC_SIZE_BYTES[p['size']] * 8 + bit, IEC_SIZE_ORDER[p['size']])
    return (1, DELTA_TYPE_ORDER[p['area']], p['number'], -1 if p.get('bit') is None else p['bit'])


def compare_addresses(a, b):
    pa, pb = try_parse_address(a), try_parse_address(b)
    if pa is None:
        raise AddressError('无法识别地址：%r' % (a,))
    if pb is None:
        raise AddressError('无法识别地址：%r' % (b,))
    return (address_sort_key(pa) > address_sort_key(pb)) - (address_sort_key(pa) < address_sort_key(pb))


def split_address_text(value):
    """把一个文本/字符串列表拆成原始地址单元；含%地址优先，同一串混写的不带%简写在其中全部可解析时一并收下。"""
    chunks = [str(x) for x in value] if isinstance(value, (list, tuple)) else [str(value or '')]
    out = []
    for raw in chunks:
        chunk = _norm(raw)
        if not chunk:
            continue
        abs_hits = ABS_RE.findall(chunk)
        if abs_hits:
            out.extend(abs_hits)
            leftovers = [x for x in SPLIT_RE.split(ABS_RE.sub(' ', chunk)) if x]
            if leftovers and all(try_parse_address(x) is not None for x in leftovers):
                out.extend(leftovers)
            continue
        out.extend(x for x in SPLIT_RE.split(chunk) if x)
    return out


def sort_address_tokens(tokens, strict=True):
    """批量解析并稳定升序。tokens 可为地址文本字符串或可迭代；strict=False 跳过不合法项。
    返回解析后的 dict 列表（保留 bit:None 供判断，size 无则为 None）。"""
    raw_list = split_address_text(tokens) if isinstance(tokens, str) else list(tokens)
    parsed = []
    for i, t in enumerate(raw_list):
        p = try_parse_address(t)
        if p is None:
            if strict:
                parse_address(t)
            continue
        parsed.append((p, i))
    parsed.sort(key=lambda pi: (address_sort_key(pi[0]), pi[1]))
    return [p for p, _ in parsed]


def extract_addresses(text, strict=False):
    """从普通文本/源码里批量提取地址：含%的绝对地址优先；无%的行只有全部片段像地址才收。"""
    out = []
    for line in str(text).splitlines():
        line = _norm(line)
        abs_hits = ABS_RE.findall(line)
        if abs_hits:
            out.extend(abs_hits)
        elif not strict and line.strip():
            parts = [x for x in SPLIT_RE.split(line.strip(' /#')) if x]
            if parts and all(try_parse_address(x) is not None for x in parts):
                out.extend(parts)
    return out


def parse_declaration_line(line):
    """解析一行变量声明，不是声明返回 None；返回 {name,address(无AT则None),type_text,raw,parsed}。只读不改文本。"""
    raw = str(line).rstrip('\r\n')
    text = raw.strip()
    if not text or text.startswith('//'):
        return None
    m = DECL_RE.match(text)
    if not m:
        return None
    name, addr, tail = m.group(1), m.group(2), m.group(3)
    return {'name': name, 'address': addr, 'type_text': tail, 'raw': raw,
            'parsed': try_parse_address(addr) if addr else None}


def extract_declaration_addresses(text):
    """从解码后的 GVL/声明文本只取带 AT 的变量地址（出现顺序）；没有声明行返回 None。"""
    found, rows = [], 0
    for line in str(text).splitlines():
        r = parse_declaration_line(line)
        if r:
            rows += 1
            if r['address']:
                found.append(r['address'])
    return found if rows else None


def extract_from_file(path):
    """文件取地址：有声明行只取声明的 AT 地址；否则先取全文里的 % 绝对地址，一个都没有才按普通地址文本拆。"""
    with open(path, 'r', encoding='utf-8-sig', errors='replace') as f:
        text = f.read()
    decl = extract_declaration_addresses(text)
    if decl is not None:
        return decl
    found = []
    for line in str(text).splitlines():
        found.extend(ABS_RE.findall(_norm(line)))
    return found if found else split_address_text(text)


def _make_batch(name, ordered):
    """由已排序的地址列表生成一批结果（含该批的展示文本）。"""
    b = {'name': str(name), 'count': len(ordered), 'ascending': [dict(p) for p in ordered],
         'smallest': ordered[0], 'largest': ordered[-1]}
    b['text'] = _format_one_batch(b)
    return b


def batch_sort(groups):
    """批量排序。groups: dict{批次名: 地址文本/文件路径字符串/列表} 或 [(名, items), ...]。
    每批内部独立稳定升序，返回 {ok,batches:[{name,count,ascending,smallest,largest}],count,smallest,largest}。
    items 是列表时逐项：存在路径的文件读其地址，否则按地址文本拆。"""
    entries = list(groups.items()) if isinstance(groups, dict) else list(groups)
    batches, flat = [], []
    for name, items in entries:
        seq = items if isinstance(items, (list, tuple)) else [items]
        toks = []
        for it in seq:
            s = str(it)
            if os.path.isfile(s):
                toks.extend(extract_from_file(s))
            else:
                toks.extend(split_address_text(s))
        ordered = sort_address_tokens(toks, strict=True)
        if not ordered:
            raise AddressError('批次「%s」没有可用地址' % name)
        batches.append(_make_batch(name, ordered))
        flat.extend(ordered)
    if not batches:
        raise AddressError('没有提供任何批次')
    flat_sorted = sorted(flat, key=address_sort_key)
    return {'ok': True, 'batches': batches, 'count': len(flat), 'smallest': flat_sorted[0], 'largest': flat_sorted[-1]}


def _size_label(p):
    return str(p['number']) if p.get('bit') is None else '%d.%d' % (p['number'], p['bit'])


def _position_label(p):
    """给人看的比较依据：IEC 给起始字节（位地址带位号），台达给器件编号。"""
    if p['kind'] == 'iec':
        if p['size'] == 'X':
            return '起始字节 %d 位 %d' % (p['number'], p['bit'])
        return '起始字节 %d' % p['start_byte']
    return '编号 %s' % _size_label(p)


def _relation_text(x, y):
    """两个已按升序排好的地址之间的大小关系说明。"""
    if compare_addresses(x, y) == 0:
        return '两者是同一地址（%s）。' % x['canonical']
    if x['kind'] == y['kind'] and x['area'] == y['area']:
        if x['kind'] == 'iec' and address_sort_key(x)[2] == address_sort_key(y)[2]:
            return '起始位置相同：%s 覆盖 %s，按由粗到细排在前。' % (x['canonical'], y['canonical'])
        return '%s < %s' % (x['canonical'], y['canonical'])
    return '%s 排在 %s 之前（不同区域/类型，只分组排序，不比物理大小）' % (x['canonical'], y['canonical'])


def _format_one_batch(b):
    """单批结果转成人眼可读文本。"""
    lines = ['【%s】共 %d 个地址，从小到大（同一区域按起始位置排，起始相同由粗到细；不同区域/器件类型分组）：' % (b['name'], b['count'])]
    for j, a in enumerate(b['ascending'], 1):
        lines.append('%d. %s ｜ %s ｜ %s' % (j, a['canonical'], a['type_name'], _position_label(a)))
    lines.append('结论：最小 %s，最大 %s。' % (b['smallest']['canonical'], b['largest']['canonical']))
    if b['count'] == 2:
        x, y = b['ascending']
        lines.append(_relation_text(x, y))
    return '\n'.join(lines)


def format_batch(result):
    """把 batch_sort 结果转成人眼可读文本。"""
    parts = [b.get('text') or _format_one_batch(b) for b in result['batches']]
    if len(result['batches']) > 1:
        parts.append('全部 %d 个地址的排序首尾：第一 %s，最后 %s（不同区域/类型只分组排列，不代表物理大小）。' % (
            result['count'], result['smallest']['canonical'], result['largest']['canonical']))
    return '\n\n'.join(parts)


def _clean_for_json(obj):
    if isinstance(obj, dict):
        return {k: _clean_for_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_clean_for_json(v) for v in obj]
    return obj


def main(argv=None):
    _stdio_utf8()
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ('-h', '--help', 'help'):
        print(__doc__)
        return 0
    cmd = args.pop(0).lower()
    as_json = '--json' in args
    args = [a for a in args if a != '--json']
    try:
        if cmd == 'sort':
            if not args:
                raise AddressError('sort 至少给一个地址')
            ordered = sort_address_tokens(' '.join(args), strict=True)
            out = {'ok': True, 'count': len(ordered), 'ascending': ordered, 'smallest': ordered[0], 'largest': ordered[-1]}
            if as_json:
                print(json.dumps(_clean_for_json(out), ensure_ascii=False, indent=2))
            else:
                for i, p in enumerate(ordered, 1):
                    print('%d. %s ｜ %s ｜ %s' % (i, p['canonical'], p['type_name'], _position_label(p)))
                if len(ordered) == 2:
                    print(_relation_text(ordered[0], ordered[1]))
            return 0
        if cmd == 'compare':
            if len(args) != 2:
                raise AddressError('compare 需要恰好两个地址')
            pa, pb = parse_address(args[0]), parse_address(args[1])
            c = compare_addresses(pa, pb)
            rel = '<' if c < 0 else ('>' if c > 0 else '=')
            if as_json:
                print(json.dumps({'ok': True, 'a': pa, 'b': pb, 'relation': rel}, ensure_ascii=False, indent=2))
            elif c == 0:
                print('两者是同一地址（%s）。' % pa['canonical'])
            elif pa['kind'] == pb['kind'] and pa['area'] == pb['area']:
                if pa['kind'] == 'iec' and address_sort_key(pa)[2] == address_sort_key(pb)[2]:
                    lo, hi = (pa, pb) if c < 0 else (pb, pa)
                    print(_relation_text(lo, hi))
                else:
                    print('%s %s %s' % (pa['canonical'], rel, pb['canonical']))
            else:
                lo, hi = (pa, pb) if c < 0 else (pb, pa)
                print(_relation_text(lo, hi))
            return 0
        if cmd == 'batch':
            if not args:
                raise AddressError('batch 至少给一组地址或一个文件')
            groups = []
            for i, a in enumerate(args, 1):
                groups.append((os.path.basename(a) if os.path.isfile(a) else '批次%d' % i, [a]))
            res = batch_sort(groups)
            print(json.dumps(_clean_for_json(res), ensure_ascii=False, indent=2) if as_json else format_batch(res))
            return 0
        raise AddressError('未知子命令：%s（可用 sort / compare / batch）' % cmd)
    except AddressError as e:
        print('错误：%s' % e, file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
