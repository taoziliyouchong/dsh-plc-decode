# -*- coding: utf-8 -*-
"""codesys_analyze.py — CoDeSys ST 第一版静态分析（只读，复用 语义索引.json 与 pous/*.txt）。

子命令:
  trace      输出点条件追溯：从目标符号/地址反向展开写入点、条件树、引用符号与 HMI 参数
  scan-check 任务顺序与读写审计：多写、读先于写、跨任务共享、边沿/状态多处改写、外部写与程序写并存

用法:
  python codesys_analyze.py trace <已解码目录> --target <符号或地址> [--depth 3] [--no-hmi] [--format text|json]
  python codesys_analyze.py scan-check <已解码目录> [--task <任务名>] [--format text|json]
"""
import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict

# ---------- 通用 ----------

def strip_comment(s):
    out = []
    q = None
    i = 0
    while i < len(s):
        ch = s[i]
        if q:
            out.append(ch)
            if ch == q:
                q = None
        else:
            if ch in ("'", '"'):
                q = ch
                out.append(ch)
            elif ch == '/' and i + 1 < len(s) and s[i + 1] == '/':
                break
            else:
                out.append(ch)
        i += 1
    return ''.join(out)

def strip_strings(s):
    return re.sub(r"'[^']*'|\"[^\"]*\"", " ", s)

def norm(s):
    return re.sub(r'\s+', '', s).lower()

def ident_key(tok):
    t = tok.strip()
    return t.lower()

ST_KW = {
    'IF', 'THEN', 'ELSIF', 'ELSE', 'END_IF', 'CASE', 'OF', 'END_CASE', 'FOR', 'TO', 'BY', 'DO', 'END_FOR',
    'WHILE', 'END_WHILE', 'REPEAT', 'UNTIL', 'END_REPEAT', 'AND', 'OR', 'XOR', 'NOT', 'MOD', 'TRUE', 'FALSE',
    'BOOL', 'BYTE', 'WORD', 'DWORD', 'SINT', 'INT', 'DINT', 'LINT', 'USINT', 'UINT', 'UDINT', 'ULINT', 'REAL',
    'LREAL', 'TIME', 'STRING', 'ARRAY', 'STRUCT', 'VAR', 'END_VAR', 'VAR_GLOBAL', 'AT', 'PERSISTENT', 'RETAIN',
    'R_EDGE', 'F_EDGE', 'LD', 'ST', 'N', 'P', 'REF', 'POINTER', 'THIS', 'SUPER', 'EXIT', 'RETURN', 'CONTINUE',
}
REF_RE = re.compile(r'%[A-Za-z]{1,3}\d+(?:\.\d+)?|[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*(?:\[[^\]\s]+\])?(?:\.[A-Za-z_0-9]+)?')
ADDR_RE = re.compile(r'^%[A-Za-z]{1,3}\d+(?:\.\d+)?$')
TEMPORAL_RE = re.compile(r'^(DBON|TON|TOF|TP|R_TRIG|F_TRIG|CTU|CTD|CTUD|RS|SR)\b', re.I)
STATE_RE = re.compile(r'^(Step_|步骤|状态步|状态机|流程步)', re.I)

def read_text(path):
    try:
        return open(path, encoding='utf-8').read().splitlines()
    except OSError:
        return []

def load_decoded(decoded):
    idx_path = os.path.join(decoded, '语义索引.json')
    if not os.path.isfile(idx_path):
        raise SystemExit('找不到 语义索引.json，请先解码该工程: %s' % idx_path)
    data = json.load(open(idx_path, encoding='utf-8'))
    pous_dir = os.path.join(decoded, 'pous')
    syms = data.get('symbols') or []
    objs = data.get('objects') or []
    sym_by_name = {}
    addr_map = {}
    for s in syms:
        nm = str(s.get('name') or '')
        if nm and not s.get('_direct'):
            sym_by_name.setdefault(nm.lower(), s)
        ad = str(s.get('address') or '').strip().lower()
        if ad:
            addr_map.setdefault(ad, s)
    obj_by_file = {}
    kinds = {}
    for o in objs:
        fn = str(o.get('file') or '').replace('\\', '/')
        base = os.path.basename(fn)
        obj_by_file[base] = o
        kinds[str(o.get('name') or '')] = str(o.get('kind') or '')
    return data, syms, sym_by_name, addr_map, obj_by_file, kinds, pous_dir

def obj_files(decoded, obj_by_file, kinds):
    pous_dir = os.path.join(decoded, 'pous')
    out = []
    if not os.path.isdir(pous_dir):
        return out
    for fn in sorted(os.listdir(pous_dir)):
        if not fn.endswith('.txt'):
            continue
        base = fn[:-4]
        o = obj_by_file.get(fn) or obj_by_file.get(base + '.txt')
        kind = str((o or {}).get('kind') or kinds.get(base) or '')
        if kind in ('RAW', 'TASK') or base.startswith(('GVL_', 'MainTask', 'EtherCAT')):
            continue
        out.append((base, os.path.join(pous_dir, fn)))
    return out

# ---------- 条件解析与 ST 语句扫描 ----------

def split_top(expr, kw):
    """按顶层（括号外）关键字 kw 切分，大小写不敏感，要求词边界。"""
    parts = []
    depth = 0
    q = None
    i = 0
    start = 0
    n = len(expr)
    L = len(kw)
    while i < n:
        ch = expr[i]
        if q:
            if ch == q:
                q = None
            i += 1
            continue
        if ch in ("'", '"'):
            q = ch
            i += 1
            continue
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth = max(0, depth - 1)
        elif depth == 0 and expr[i:i + L].upper() == kw:
            before = expr[i - 1] if i > 0 else ' '
            after = expr[i + L] if i + L < n else ' '
            if not (before.isalnum() or before == '_') and not (after.isalnum() or after == '_'):
                parts.append(expr[start:i].strip())
                start = i + L
                i += L
                continue
        i += 1
    if parts:
        parts.append(expr[start:].strip())
        return [p for p in parts if p]
    return None

def strip_outer_parens(expr):
    e = expr.strip()
    while e.startswith('(') and e.endswith(')'):
        depth = 0
        q = None
        ok = True
        for i, ch in enumerate(e):
            if q:
                if ch == q:
                    q = None
                continue
            if ch in ("'", '"'):
                q = ch
            elif ch == '(':
                depth += 1
            elif ch == ')':
                depth -= 1
                if depth == 0 and i != len(e) - 1:
                    ok = False
                    break
        if not ok:
            break
        e = e[1:-1].strip()
    return e

def parse_expr(expr):
    e = strip_outer_parens(expr.strip())
    parts = split_top(e, 'OR')
    if parts and len(parts) > 1:
        return {'op': 'OR', 'children': [parse_expr(p) for p in parts]}
    parts = split_top(e, 'AND')
    if parts and len(parts) > 1:
        return {'op': 'AND', 'children': [parse_expr(p) for p in parts]}
    m = re.match(r'^NOT\b\s*(.*)$', e, re.I)
    if m:
        return {'op': 'NOT', 'children': [parse_expr(m.group(1))]}
    return {'op': 'LEAF', 'text': e}

def render_expr_tree(node, lines, prefix=''):
    op = node.get('op')
    if op == 'LEAF':
        lines.append(prefix + '叶子: ' + node.get('text', ''))
        return
    lines.append(prefix + op)
    ch = node.get('children', [])
    for i, c in enumerate(ch):
        last = i == len(ch) - 1
        branch = '└─ ' if last else '├─ '
        sub = prefix + ('   ' if last else '│  ')
        if c.get('op') == 'LEAF':
            lines.append(prefix + branch + '叶子: ' + c.get('text', ''))
        else:
            lines.append(prefix + branch + c.get('op'))
            render_expr_tree(c, lines, sub + '   ')

def current_conds(stack):
    out = []
    for fr in stack:
        kind = fr['kind']
        if kind == 'IF':
            br = fr['branches'][fr['active']]
            prev = [b['cond'] for b in fr['branches'][:fr['active']] if b.get('cond')]
            if br['kind'] == 'ELSE':
                cond = 'NOT (%s)' % ' OR '.join(prev) if prev else 'ELSE'
                out.append({'kind': 'ELSE', 'cond': cond, 'line': br['line'], 'raw': ''})
            else:
                cond = br['cond']
                if prev:
                    cond = 'NOT (%s) AND (%s)' % (' OR '.join(prev), cond)
                out.append({'kind': br['kind'], 'cond': cond, 'line': br['line'], 'raw': br['cond']})
        elif kind == 'CASE':
            label = fr.get('label') or ''
            out.append({'kind': 'CASE', 'cond': fr.get('expr', '') + (' 分支 ' + label if label else ''), 'line': fr['line'], 'raw': '', 'unresolved': True})
        elif kind == 'LOOP':
            out.append({'kind': 'LOOP', 'cond': fr.get('expr', ''), 'line': fr['line'], 'raw': ''})
    return out

def parse_pou(lines):
    stack = []
    stmts = []
    for ln, raw in enumerate(lines, 1):
        s = strip_comment(raw).strip()
        if not s:
            continue
        up = s.upper()
        if re.match(r'^END_IF\b', up):
            for k in range(len(stack) - 1, -1, -1):
                if stack[k]['kind'] == 'IF':
                    del stack[k:]
                    break
            continue
        if re.match(r'^IF\b', up):
            cond = re.sub(r'\s+THEN\s*$', '', s[2:].strip(), flags=re.I)
            stack.append({'kind': 'IF', 'line': ln, 'branches': [{'kind': 'IF', 'cond': cond, 'line': ln}], 'active': 0})
            continue
        if re.match(r'^ELSIF\b', up):
            cond = re.sub(r'\s+THEN\s*$', '', s[5:].strip(), flags=re.I)
            if stack and stack[-1]['kind'] == 'IF':
                stack[-1]['branches'].append({'kind': 'ELSIF', 'cond': cond, 'line': ln})
                stack[-1]['active'] = len(stack[-1]['branches']) - 1
            continue
        if re.match(r'^CASE\b', up):
            expr = re.sub(r'\s+OF\s*$', '', re.sub(r'^CASE\b', '', s, flags=re.I).strip(), flags=re.I)
            stack.append({'kind': 'CASE', 'line': ln, 'expr': expr, 'label': ''})
            continue
        if re.match(r'^END_CASE\b', up):
            for k in range(len(stack) - 1, -1, -1):
                if stack[k]['kind'] == 'CASE':
                    del stack[k:]
                    break
            continue
        if up == 'ELSE' or up.startswith('ELSE ') or up.startswith('ELSE:'):
            if stack and stack[-1]['kind'] == 'CASE':
                stack[-1]['label'] = 'ELSE'
            elif stack and stack[-1]['kind'] == 'IF':
                stack[-1]['branches'].append({'kind': 'ELSE', 'cond': '', 'line': ln})
                stack[-1]['active'] = len(stack[-1]['branches']) - 1
            continue
        mloop = re.match(r'^(FOR|WHILE|REPEAT)\b', s, re.I)
        if mloop:
            stack.append({'kind': 'LOOP', 'line': ln, 'expr': s})
            continue
        if re.match(r'^END_FOR\b|^END_WHILE\b|^END_REPEAT\b', up):
            for k in range(len(stack) - 1, -1, -1):
                if stack[k]['kind'] == 'LOOP':
                    del stack[k:]
                    break
            continue
        if re.match(r'^UNTIL\b', up):
            continue
        if stack and stack[-1]['kind'] == 'CASE' and re.match(r'^[^=;]+:\s*$', s) and ':=' not in s:
            stack[-1]['label'] = s[:-1].strip()
            continue
        conds = current_conds(stack)
        m = re.match(r'^(.*?)\s*:=\s*(.*)$', s)
        if m:
            lhs = m.group(1).strip()
            rhs = m.group(2).strip()
            stmts.append({'line': ln, 'kind': 'assign', 'lhs': lhs, 'rhs': rhs, 'raw': s, 'conds': conds})
        else:
            stmts.append({'line': ln, 'kind': 'other', 'lhs': '', 'rhs': s, 'raw': s, 'conds': conds})
    return stmts

def extract_refs(text):
    s = strip_strings(text)
    out = []
    for m in REF_RE.finditer(s):
        t = m.group(0)
        if not t:
            continue
        if t.upper() in ST_KW:
            continue
        out.append(t)
    return out

# ---------- 写入点索引 ----------

def build_model(decoded):
    data, syms, sym_by_name, addr_map, obj_by_file, kinds, pous_dir = load_decoded(decoded)
    files = obj_files(decoded, obj_by_file, kinds)
    stmts_by_obj = {}
    all_stmts = []
    for obj, path in files:
        lines = read_text(path)
        stmts = parse_pou(lines)
        stmts_by_obj[obj] = stmts
        for st in stmts:
            st['object'] = obj
            all_stmts.append(st)
    return {
        'data': data, 'syms': syms, 'sym_by_name': sym_by_name, 'addr_map': addr_map,
        'obj_by_file': obj_by_file, 'kinds': kinds, 'files': files,
        'stmts_by_obj': stmts_by_obj, 'all_stmts': all_stmts,
    }

def resolve_token(model, tok):
    if not tok:
        return None
    if tok.startswith('%'):
        return model['addr_map'].get(tok.strip().lower())
    low = tok.strip().lower()
    if low in model['sym_by_name']:
        return model['sym_by_name'][low]
    base = re.split(r'[\[\.]', tok)[0].lower()
    return model['sym_by_name'].get(base)

def writes_for_token(model, tok):
    """扫描所有赋值语句，找 LHS 与 tok 匹配的写入点。"""
    q = tok.strip()
    qn = norm(q)
    out = []
    for st in model['all_stmts']:
        if st['kind'] != 'assign':
            continue
        lhs = st['lhs']
        ln = norm(lhs)
        hit = ln == qn
        if not hit and '.' not in q and '[' not in q and not q.startswith('%'):
            hit = ln.startswith(qn + '.') or ln.startswith(qn + '[')
        if hit:
            out.append(st)
    if not out and '.' in q or '[' in q:
        base = re.split(r'[\[\.]', q)[0]
        if base != q:
            bn = norm(base)
            for st in model['all_stmts']:
                if st['kind'] == 'assign' and norm(st['lhs']) == bn:
                    out.append(st)
    return out

def sym_use_locs(sym, limit=4):
    if not sym:
        return []
    locs = []
    for key in ('writes', 'reads'):
        for x in (sym.get(key) or [])[:limit]:
            o = x.get('object')
            l = x.get('line')
            if o and l:
                item = '%s:%s' % (o, l)
                if item not in locs:
                    locs.append(item)
    return locs[:limit]

def sym_info(sym):
    if not sym:
        return ''
    bits = [str(sym.get('type') or '').strip(), str(sym.get('address') or '').strip()]
    info = '，'.join([b for b in bits if b])
    cm = str(sym.get('comment') or '').strip()
    return (info + ('，' + cm if cm else '')).strip('，')

# ---------- trace ----------

def build_trace(model, target, depth=3, include_hmi=True, max_writes=4, max_nodes=80):
    sym = resolve_token(model, target)
    queries = [target]
    if target.startswith('%'):
        for s in model['syms']:
            if str(s.get('address') or '').strip().lower() == target.strip().lower() and s.get('name'):
                queries.append(str(s['name']))
    elif sym and sym.get('name') and '.' not in target and '[' not in target:
        queries.append(str(sym['name']))
    seen_q = []
    for q in queries:
        if q not in seen_q:
            seen_q.append(q)
    target_writes = []
    seen_loc = set()
    for q in seen_q:
        for st in writes_for_token(model, q):
            key = (st['object'], st['line'])
            if key not in seen_loc:
                seen_loc.add(key)
                target_writes.append(st)
    target_writes.sort(key=lambda x: (x['object'], x['line']))
    hmi = []
    timing = []
    unresolved = []
    state = {'nodes': 0, 'truncated': False}

    def note_unresolved(tok, loc, reason='未在语义索引找到符号'):
        item = {'token': tok, 'at': loc, 'reason': reason}
        if not any(x['token'] == tok and x['at'] == loc for x in unresolved):
            unresolved.append(item)

    def add_hmi(sym, where):
        name = str(sym.get('name') or '')
        if not any(x['name'] == name for x in hmi):
            hmi.append({'name': name, 'address': str(sym.get('address') or ''), 'comment': str(sym.get('comment') or ''), 'type': str(sym.get('type') or ''), 'where': where})

    def build_node(st, level, path, ref_tokens=None):
        if state['nodes'] >= max_nodes:
            state['truncated'] = True
            return {'object': st['object'], 'line': st['line'], 'truncated': True}
        state['nodes'] += 1
        loc = '%s:%d' % (st['object'], st['line'])
        node = {'object': st['object'], 'line': st['line'], 'lhs': st['lhs'], 'rhs': st['rhs'], 'stmt': st['raw'], 'conds': st['conds'], 'refs': []}
        text = st['rhs'] + ' ' + ' '.join(str(c.get('cond') or '') for c in st['conds'])
        toks = []
        for t in extract_refs(text):
            if t not in toks:
                toks.append(t)
        # 排除被赋值的自身
        self_keys = {norm(st['lhs'])}
        for tok in toks:
            if norm(tok) in self_keys:
                continue
            if len(node['refs']) >= 24:
                break
            sym2 = resolve_token(model, tok)
            ref = {'token': tok, 'symbol': None, 'info': '', 'where': loc, 'kind': 'leaf', 'writes': [], 'children': [], 'cycles': False}
            if sym2:
                ref['symbol'] = str(sym2.get('name') or '')
                ref['info'] = sym_info(sym2)
                if str(sym2.get('file') or '').replace('\\', '/').endswith('GVL_HMI.txt') and str(sym2.get('address') or '').strip():
                    if include_hmi:
                        add_hmi(sym2, loc)
                if TEMPORAL_RE.match(str(sym2.get('name') or '')) or TEMPORAL_RE.match(str(sym2.get('type') or '')):
                    key = 'timing:' + str(sym2.get('name'))
                    if not any(x['name'] == sym2.get('name') for x in timing):
                        timing.append({'name': str(sym2.get('name') or ''), 'type': str(sym2.get('type') or ''), 'uses': sym_use_locs(sym2), 'where': loc})
                    ref['kind'] = 'timing'
                w = writes_for_token(model, tok)
                if not w and sym2.get('writes'):
                    # 语义索引有写入但扫描没找到（如 FBD/线圈/调用输出）：用语义索引位置补节点
                    for x in sym2.get('writes', [])[:max_writes]:
                        for st2 in model['stmts_by_obj'].get(x.get('object'), []):
                            if st2['line'] == x.get('line'):
                                w.append(st2)
                                break
                ref['writes'] = [{'object': x['object'], 'line': x['line']} for x in w[:max_writes]]
                if w:
                    ref['kind'] = 'symbol-writes'
                    if level < depth:
                        basekey = str(sym2.get('name') or tok).lower()
                        if basekey in path or len(path) >= 12:
                            ref['cycles'] = True
                        else:
                            for wst in w[:max_writes]:
                                key = (wst['object'], wst['line'])
                                if key in path:
                                    ref['cycles'] = True
                                    continue
                                ref['children'].append(build_node(wst, level + 1, path | {key, basekey}))
                elif ref['kind'] == 'leaf':
                    ref['uses'] = sym_use_locs(sym2)
            else:
                if tok.upper() not in ST_KW and not re.match(r'^(AND|OR|NOT|MOD|TRUE|FALSE)$', tok.upper()):
                    note_unresolved(tok, loc)
            node['refs'].append(ref)
        return node

    writes = [build_node(st, 0, {(st['object'], st['line'])}) for st in target_writes]
    sym_info_obj = None
    if sym:
        sym_info_obj = {
            'name': str(sym.get('name') or ''), 'type': str(sym.get('type') or ''), 'address': str(sym.get('address') or ''),
            'comment': str(sym.get('comment') or ''), 'file': str(sym.get('file') or ''), 'line': sym.get('line'),
            'reads': sym.get('reads') or [], 'writes': sym.get('writes') or [],
        }
    return {
        'target': target, 'queries': seen_q, 'symbol': sym_info_obj,
        'write_count': len(target_writes), 'writes': writes,
        'hmi': hmi, 'timing': timing, 'unresolved': unresolved,
        'truncated': state['truncated'], 'depth': depth,
    }

def render_tree(node, lines, indent='  '):
    if node.get('truncated'):
        lines.append(indent + '（后续节点超过上限，省略；可减小 --depth 或看 --format json）')
        return
    loc = '写入点 %s:%s' % (node.get('object'), node.get('line'))
    lines.append(indent + loc)
    lines.append(indent + '  语句: ' + str(node.get('stmt') or '').strip())
    conds = node.get('conds') or []
    if conds:
        lines.append(indent + '  条件树:')
        for c in conds:
            kind = c.get('kind')
            cl = c.get('line')
            if cl:
                lines.append(indent + '    [%s] 行%s' % (kind, cl))
            else:
                lines.append(indent + '    [%s]' % kind)
            if c.get('cond'):
                tree = parse_expr(c.get('cond'))
                sub = []
                render_expr_tree(tree, sub, '')
                for sl in sub:
                    lines.append(indent + '      ' + sl)
    else:
        lines.append(indent + '  条件树: （无 IF 条件包裹，语句按扫描顺序执行）')
    refs = node.get('refs') or []
    if refs:
        lines.append(indent + '  引用符号:')
        for r in refs:
            tok = r.get('token')
            if r.get('symbol'):
                line = '%s- %s（%s）' % (indent + '    ', tok, r.get('info') or '')
                if r.get('writes'):
                    line += ' → 写入点 ' + '、'.join('%s:%s' % (x['object'], x['line']) for x in r['writes'])
                if r.get('cycles'):
                    line += '（循环/已展开，停止）'
                if r.get('kind') == 'leaf' and r.get('uses'):
                    line += '（使用点 ' + '、'.join(r['uses']) + '）'
                if r.get('kind') == 'timing':
                    line += '〔状态/时序依赖实例〕'
                lines.append(line)
                for ch in r.get('children') or []:
                    render_tree(ch, lines, indent + '      ')
            else:
                lines.append('%s- %s → 未解析（未找到符号）' % (indent + '    ', tok))
    else:
        lines.append(indent + '  引用符号: 无')

def render_trace_text(res):
    lines = []
    lines.append('== CoDeSys 输出点条件追溯（第一版，只读）==')
    lines.append('目标: %s' % res['target'])
    if res.get('symbol'):
        s = res['symbol']
        lines.append('符号: %s；类型=%s；地址=%s；声明=%s:%s' % (s['name'], s['type'] or '-', s['address'] or '-', s.get('file') or '-', s.get('line')))
        if s.get('comment'):
            lines.append('注释: %s' % s['comment'])
        lines.append('语义索引: 写入 %d 处，读取 %d 处' % (len(s.get('writes') or []), len(s.get('reads') or [])))
    else:
        lines.append('符号: 未在语义索引中找到精确符号（按 LHS 文本匹配写入点）')
    lines.append('写入点: %d 处（按深度 %d 展开，节点上限 %d）' % (res['write_count'], res['depth'], 80))
    if not res['writes']:
        lines.append('未找到写入点：目标可能由库/函数实例输出、间接寻址或 HMI 直接按地址写；请检查映射或换用地址/符号名。')
    for i, w in enumerate(res['writes'], 1):
        lines.append('')
        lines.append('── 写入点 %d/%d ──' % (i, len(res['writes'])))
        render_tree(w, lines, '')
    if res['hmi']:
        lines.append('')
        lines.append('HMI／外部参数（AT 地址，按引用列出）:')
        for h in res['hmi'][:30]:
            lines.append('  - %s（%s%s）：%s [引用 %s]' % (h['name'], h['type'] or '-', '，' + h['address'] if h['address'] else '', h['comment'] or '-', h['where']))
        if len(res['hmi']) > 30:
            lines.append('  ... 其余 %d 条见 --format json' % (len(res['hmi']) - 30))
    if res['timing']:
        lines.append('')
        lines.append('状态／时序依赖实例（DBON/TON/边沿/计数等，内部逻辑未展开）:')
        for t in res['timing'][:20]:
            lines.append('  - %s（%s）：使用点 %s [引用 %s]' % (t['name'], t['type'] or '-', '、'.join(t['uses']) or '无', t['where']))
    if res['unresolved']:
        lines.append('')
        lines.append('未解析项:')
        for u in res['unresolved'][:30]:
            lines.append('  - %s @ %s：%s' % (u['token'], u['at'], u['reason']))
        if len(res['unresolved']) > 30:
            lines.append('  ... 其余 %d 条见 --format json' % (len(res['unresolved']) - 30))
    if res.get('truncated'):
        lines.append('')
        lines.append('提示: 递归超过节点上限，结果已截断；可减小 --depth 或看 JSON。')
    lines.append('')
    lines.append('边界：静态展开基于已解码 ST 与语义索引；库函数内部、间接寻址、复杂表达式未完全解析，见“未解析项”；不替代编译与软件实开。')
    return '\n'.join(lines)

# ---------- scan-check ----------

def task_info(model):
    """返回 (tasks, object_task, order_key)。对象执行顺序按任务挂载程序+调用递归近似。"""
    objs = model['data'].get('objects') or []
    tasks = []
    for o in objs:
        if o.get('kind') == 'TASK':
            prog = o.get('task_programs') or []
            fn = o.get('file') or ''
            tasks.append({'name': o.get('name'), 'programs': prog, 'file': fn})
    # 对象→任务
    object_task = {}
    order = {}
    calls_by_obj = {str(o.get('name')): (o.get('calls') or []) for o in objs}
    def expand(obj, seq, task, seen):
        if obj in seen or obj not in calls_by_obj:
            return
        seen = seen | {obj}
        order.setdefault(obj, (seq, task))
        object_task.setdefault(obj, task)
        seq += 1
        for c in calls_by_obj.get(obj, []):
            tn = c.get('target_name') or c.get('name')
            if c.get('scope') == 'project' and tn and tn in calls_by_obj:
                if tn not in order:
                    seq = expand(tn, seq, task, seen)
        return seq
    seq = 0
    for t in tasks:
        for p in t['programs']:
            if p in calls_by_obj and p not in order:
                seq = expand(p, seq, t['name'], set())
            elif p not in calls_by_obj:
                order.setdefault(p, (seq, t['name']))
                object_task.setdefault(p, t['name'])
                seq += 1
    for o in objs:
        nm = str(o.get('name') or '')
        if nm and nm not in order and str(o.get('kind') or '') in ('PROGRAM', 'ACTION', 'FUNCTION', 'FUNCTION_BLOCK'):
            order[nm] = (seq, None)
            seq += 1
    return tasks, object_task, order

def is_global(sym):
    base = os.path.basename(str(sym.get('file') or '').replace('\\', '/'))
    scope = str(sym.get('scope') or '')
    return base.startswith('GVL_') or scope.startswith('GVL_')

def scan_check(model, task_filter=None):
    syms = model['syms']
    tasks, object_task, order = task_info(model)
    # 每个符号写入/读取位置（去重）
    locs_w = {}
    locs_r = {}
    for s in syms:
        if s.get('_direct'):
            continue
        if not is_global(s):
            continue
        nm = s.get('name')
        if not nm:
            continue
        w = []
        for x in s.get('writes') or []:
            k = (x.get('object'), x.get('line'))
            if k not in w:
                w.append(k)
        r = []
        for x in s.get('reads') or []:
            k = (x.get('object'), x.get('line'))
            if k not in r:
                r.append(k)
        locs_w[nm] = sorted(w, key=lambda k: (k[0] or '', k[1] or 0))
        locs_r[nm] = sorted(r, key=lambda k: (k[0] or '', k[1] or 0))
    def is_external(s):
        return str(s.get('file') or '').replace('\\', '/').endswith('GVL_HMI.txt') and bool(str(s.get('address') or '').strip())
    def task_of(obj):
        return object_task.get(obj) or ''
    def key_of(obj, line):
        return (order.get(obj, (9999, ''))[0], line or 0)
    findings = {'high': [], 'mid': [], 'info': [], 'external': []}
    # C-1 同周期多写；C-4 边沿/状态多处改写；排除外部 HMI 地址与数组（按元素判断需另查）
    for s in syms:
        if s.get('_direct'):
            continue
        nm = str(s.get('name') or '')
        typ = str(s.get('type') or '')
        if is_external(s):
            continue
        w = locs_w.get(nm) or []
        if not w:
            continue
        is_arr = typ.upper().startswith('ARRAY')
        is_state = bool(STATE_RE.search(nm)) or typ.upper().startswith('ARRAY') and bool(STATE_RE.search(nm))
        is_edge = bool(TEMPORAL_RE.match(nm)) or typ.upper() in ('R_TRIG', 'F_TRIG', 'TON', 'TOF', 'CTU', 'CTD')
        if is_edge:
            # 边沿实例：找调用/使用点是否多于一处
            calls = []
            for obj, path in model['files']:
                lines = read_text(path)
                for ln, line in enumerate(lines, 1):
                    if re.search(r'\b' + re.escape(nm) + r'\s*\(', line):
                        calls.append((obj, ln))
            if len(calls) > 1:
                findings['high'].append({'cat': 'C-4 边沿/状态多处改写', 'symbol': nm, 'type': typ, 'detail': '实例在 %d 处被调用/改写' % len(calls), 'writes': calls[:8], 'reads': locs_r.get(nm, [])[:8]})
            continue
        if is_state and len(w) > 1:
            findings['high'].append({'cat': 'C-4 边沿/状态多处改写', 'symbol': nm, 'type': typ, 'detail': '状态/步变量有 %d 个写入点' % len(w), 'writes': w[:10], 'reads': locs_r.get(nm, [])[:6]})
            continue
        if is_arr:
            # 数组元素多写归入提示，不混入单符号多写
            if len(w) > 1:
                findings['info'].append({'cat': 'C-6 数组多写（按元素判断）', 'symbol': nm, 'type': typ, 'detail': '%d 个写入点（数组元素可能不同，未逐元素拆分）' % len(w), 'writes': w[:8], 'reads': []})
            continue
        if len(w) > 1:
            findings['high'].append({'cat': 'C-1 同周期多写', 'symbol': nm, 'type': typ, 'detail': '%d 个写入点（%s）' % (len(w), '、'.join(sorted({task_of(o) for o, _ in w if task_of(o)}))), 'writes': w[:10], 'reads': locs_r.get(nm, [])[:6]})
    # C-2 读先于写（按近似执行顺序；同对象内按行号）
    for s in syms:
        if s.get('_direct') or is_external(s) or not is_global(s):
            continue
        nm = str(s.get('name') or '')
        w = locs_w.get(nm) or []
        r = locs_r.get(nm) or []
        if not w or not r:
            continue
        wkeys = [key_of(o, l) for o, l in w]
        first_w = min(wkeys)
        early = []
        for o, l in r:
            k = key_of(o, l)
            if k < first_w:
                early.append((o, l, task_of(o)))
        if early:
            findings['mid'].append({'cat': 'C-2 读先于写', 'symbol': nm, 'type': str(s.get('type') or ''), 'detail': '首个写入前有 %d 个读点（按任务/对象顺序推算，可能读到上一周期值或初值）' % len(early), 'reads': early[:8], 'writes': w[:5]})
    # C-3 跨任务共享
    if len(tasks) > 1:
        for s in syms:
            if s.get('_direct') or is_external(s) or not is_global(s):
                continue
            nm = str(s.get('name') or '')
            wt = {task_of(o) for o, _ in (locs_w.get(nm) or []) if task_of(o)}
            rt = {task_of(o) for o, _ in (locs_r.get(nm) or []) if task_of(o)}
            for a in sorted(wt):
                for b in sorted(rt):
                    if a != b:
                        findings['high'].append({'cat': 'C-3 跨任务共享', 'symbol': nm, 'type': str(s.get('type') or ''), 'detail': '任务 %s 写、任务 %s 读' % (a, b), 'writes': [x for x in (locs_w.get(nm) or []) if task_of(x[0]) == a][:6], 'reads': [x for x in (locs_r.get(nm) or []) if task_of(x[0]) == b][:6]})
    # C-5 外部写与程序写同地址；外部参数单列
    for s in syms:
        if s.get('_direct'):
            continue
        if not is_external(s):
            continue
        nm = str(s.get('name') or '')
        w = locs_w.get(nm) or []
        r = locs_r.get(nm) or []
        item = {'name': nm, 'type': str(s.get('type') or ''), 'address': str(s.get('address') or ''), 'comment': str(s.get('comment') or ''), 'reads': r, 'writes': w}
        findings['external'].append(item)
        if w and r:
            findings['mid'].append({'cat': 'C-5 外部写与程序写同地址', 'symbol': nm, 'type': item['type'], 'detail': 'HMI/外部地址 %s 同时被程序写入 %d 处' % (item['address'], len(w)), 'reads': r[:6], 'writes': w[:6]})
    # C-6 只写不读/只读不写（提示）
    only_w = []
    only_r = []
    for s in syms:
        if s.get('_direct') or is_external(s) or not is_global(s):
            continue
        nm = str(s.get('name') or '')
        w = locs_w.get(nm) or []
        r = locs_r.get(nm) or []
        if w and not r:
            only_w.append(nm)
        elif r and not w:
            only_r.append(nm)
    # 任务过滤（只保留涉及该任务/对象的项）
    def in_task(item):
        if not task_filter:
            return True
        objs = {x[0] for x in (item.get('writes') or []) + (item.get('reads') or []) if isinstance(x, tuple)}
        if item.get('writes') and isinstance((item.get('writes') or [None])[0], dict):
            objs = {x.get('object') for x in item.get('writes') or [] if isinstance(x, dict)}
        return any(task_of(o) == task_filter or o == task_filter for o in objs)
    for k in ('high', 'mid'):
        findings[k] = [x for x in findings[k] if in_task(x)]
    summary = {
        'objects': len(model['files']), 'symbols': len(syms), 'tasks': [t['name'] for t in tasks],
        'high': len(findings['high']), 'mid': len(findings['mid']),
        'external_params': len(findings['external']), 'only_written': len(only_w), 'only_read': len(only_r),
        'truncated': False,
    }
    return {'summary': summary, 'findings': findings, 'only_written': sorted(only_w)[:20], 'only_read': sorted(only_r)[:20], 'task_filter': task_filter}

def render_scan_text(res):
    L = []
    s = res['summary']
    L.append('== CoDeSys 任务顺序与读写审计（第一版，只读）==')
    L.append('对象 %d 个；符号 %d 个；任务：%s' % (s['objects'], s['symbols'], '、'.join(s['tasks']) or '未识别'))
    if res.get('task_filter'):
        L.append('任务过滤：%s' % res['task_filter'])
    L.append('概览：高 %d 项；中 %d 项；外部地址参数 %d 个；只写不读 %d 个；只读不写 %d 个' % (s['high'], s['mid'], s['external_params'], s['only_written'], s['only_read']))
    L.append('')
    def fmt_locs(xs):
        out = []
        for x in xs or []:
            if isinstance(x, dict):
                out.append('%s:%s' % (x.get('object'), x.get('line')))
            else:
                out.append('%s:%s' % (x[0], x[1]))
        return '、'.join(out) or '无'
    for key, title in (('high', '高'), ('mid', '中')):
        L.append('## %s（%d）' % (title, len(res['findings'][key])))
        if not res['findings'][key]:
            L.append('- 无')
        for f in res['findings'][key][:35]:
            L.append('- %s：%s（%s）— %s' % (f['cat'], f['symbol'], f.get('type') or '-', f['detail']))
            L.append('  写入：%s；读取：%s' % (fmt_locs(f.get('writes')), fmt_locs(f.get('reads'))))
        if len(res['findings'][key]) > 35:
            L.append('- ... 其余 %d 项见 --format json' % (len(res['findings'][key]) - 35))
        L.append('')
    L.append('## 提示（只写不读 / 只读不写 样例）')
    L.append('- 只写不读：%s' % ('、'.join(res['only_written']) or '无'))
    L.append('- 只读不写：%s' % ('、'.join(res['only_read']) or '无'))
    L.append('')
    ext = res['findings']['external']
    L.append('## HMI／外部地址参数（%d 个，单列，不混入同周期多写）' % len(ext))
    with_plc = [x for x in ext if x['writes']]
    L.append('- 其中同时有程序写入的：%d 个%s' % (len(with_plc), ('（' + '、'.join(x['name'] for x in with_plc[:12]) + '）') if with_plc else ''))
    for x in ext[:12]:
        L.append('  - %s（%s，%s）：%s；程序写 %d，读 %d' % (x['name'], x['type'] or '-', x['address'], x['comment'] or '-', len(x['writes']), len(x['reads'])))
    if len(ext) > 12:
        L.append('  ... 其余 %d 个见 --format json' % (len(ext) - 12))
    L.append('')
    L.append('边界：执行顺序按 Task Configuration 挂载程序与项目内调用关系静态推算，不等于硬件实际时序；任务周期/优先级/中断/通信未展开；库函数内部、指针、间接寻址、动态数组未解析；不替代编译、软件实开与现场确认。')
    return '\n'.join(L)

# ---------- CLI ----------

def main():
    ap = argparse.ArgumentParser(description='CoDeSys ST 第一版静态分析（只读）')
    sub = ap.add_subparsers(dest='cmd', required=True)
    t = sub.add_parser('trace')
    t.add_argument('decoded')
    t.add_argument('--target', required=True)
    t.add_argument('--depth', type=int, default=3)
    t.add_argument('--no-hmi', action='store_true')
    t.add_argument('--format', choices=['text', 'json'], default='text')
    sc = sub.add_parser('scan-check')
    sc.add_argument('decoded')
    sc.add_argument('--task', default=None)
    sc.add_argument('--format', choices=['text', 'json'], default='text')
    a = ap.parse_args()
    model = build_model(a.decoded)
    if a.cmd == 'trace':
        res = build_trace(model, a.target, max(0, min(a.depth, 8)), not a.no_hmi)
        print(json.dumps(res, ensure_ascii=False, indent=2) if a.format == 'json' else render_trace_text(res))
    else:
        res = scan_check(model, a.task)
        print(json.dumps(res, ensure_ascii=False, indent=2) if a.format == 'json' else render_scan_text(res))

if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if hasattr(sys.stderr, 'reconfigure'):
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    main()
