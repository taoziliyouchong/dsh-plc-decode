# -*- coding: utf-8 -*-
"""dvp_signal_map.py — 台达 DVP 只读信号地图（第一版）。

输入 .dvp（内部调 dvp_decode.py 解码到临时目录，用完即删）或已解码目录（需带 语义索引.json / 解码报告.md）。
输出：编码器比较窗口（C 计数器 → M 位）、DBON 工位取位、公共条件位、HMI/设定候选、空闲 Y/M/D 样例与可选条件组合。
用法: python dvp_signal_map.py <工程.dvp|已解码目录> [--format text|json]
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve()

def find_decoder():
    cands = [HERE.parent.parent / 'codesys-tools' / 'dvp_decode.py', HERE.parent / 'dvp_decode.py']
    try:
        cands.append(HERE.parents[3] / 'decode' / 'assets' / 'delta-dvp' / 'dvp_decode.py')
    except IndexError:
        pass
    for c in cands:
        if c.is_file():
            return c
    return None

def read_comments_from_report(text):
    out = {}
    in_sec = False
    seen = False
    for line in text.splitlines():
        if '【设备注释' in line:
            in_sec = True
            seen = False
            continue
        if in_sec:
            if line.startswith('===='):
                if seen:
                    break
                continue
            m = re.match(r'^\s+([A-Za-z]{1,4}\d+(?:\.\d+)?)\s*=\s*(.*)$', line)
            if m:
                out[m.group(1).upper()] = m.group(2).strip()
                seen = True
            elif line.strip():
                seen = True
    return out

def decode_dvp_to_model(dvp):
    dec = find_decoder()
    if dec is None:
        raise SystemExit('找不到 dvp_decode.py（插件资源缺失）')
    _mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
    _root = os.path.join(_mid, 'dvp-signal-work') if _mid else None
    if _root:
        try:
            os.makedirs(_root, exist_ok=True)
        except OSError:
            _root = None
    tmp = tempfile.mkdtemp(prefix='dvp-signal-', dir=_root)
    try:
        outdir = os.path.join(tmp, 'out')
        jpath = os.path.join(tmp, 'insts.json')
        env = dict(os.environ)
        env['PYTHONIOENCODING'] = 'utf-8'
        r = subprocess.run([sys.executable, '-B', str(dec), str(dvp), '-o', outdir, '--json', jpath],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', env=env,
                           creationflags=(0x08000000 if os.name == 'nt' else 0))
        if r.returncode != 0:
            raise SystemExit('dvp_decode 失败：' + (r.stderr or r.stdout or '').strip()[-800:])
        rows = json.load(open(jpath, encoding='utf-8'))
        report_path = os.path.join(outdir, '解码报告.md')
        report = open(report_path, encoding='utf-8').read() if os.path.isfile(report_path) else ''
        model = {'rows': rows, 'comments': read_comments_from_report(report), 'source': 'dvp_decode（临时解码）'}
        return model
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

def parse_text_to_insts(text):
    """语义索引的 instruction.text 形式（如 'DBON M2190 | M84 | D438 |'）→ [{op,args}] 简化形式。"""
    parts = [p.strip() for p in text.replace('|', ' ').split() if p.strip()]
    if not parts:
        return []
    return [{'op': parts[0], 'args': parts[1:]}]

def load_from_decoded_dir(d):
    idx_path = os.path.join(d, '语义索引.json')
    if not os.path.isfile(idx_path):
        raise SystemExit('已解码目录缺少 语义索引.json（请用 .dvp 或重新解码）')
    data = json.load(open(idx_path, encoding='utf-8'))
    rows = []
    for net in data.get('networks') or []:
        insts = []
        for it in net.get('instructions') or []:
            insts.extend(parse_text_to_insts(str(it.get('text') or '')))
        rows.append({'seg': net.get('net', 0), 'line': net.get('net', 0), 'insts': insts})
    comments = {}
    syms = {}
    for s in data.get('symbols') or []:
        a = str(s.get('address') or '').upper()
        if a:
            syms[a] = s
            if s.get('comment'):
                comments[a] = str(s['comment'])
    rp = os.path.join(d, '解码报告.md')
    if os.path.isfile(rp):
        comments.update(read_comments_from_report(open(rp, encoding='utf-8').read()))
    return {'rows': rows, 'comments': comments, 'source': '已解码目录 语义索引.json', 'symbols': syms}

def is_compare(op):
    return bool(re.match(r'^(LD|AND|OR)(>=|<=|<>|=|>|<)|^CMP\(', op))

def build_map(model):
    rows = model.get('rows') or []
    comments = model.get('comments') or {}
    windows = []
    dbons = []
    all_tokens = []
    token_rows = {}
    for row in rows:
        insts = row.get('insts') or []
        for i, ins in enumerate(insts):
            op = str(ins.get('op') or '').upper()
            args = [str(a).upper() for a in (ins.get('args') or [])]
            all_tokens.extend(args)
            for a in args:
                token_rows.setdefault(a, [])
                if row.get('line') not in token_rows[a]:
                    token_rows[a].append(row.get('line'))
            if op == 'DBON':
                devs = [a for a in args if re.match(r'^(?:K\d+)?[MCD]\d+$', a)]
                if len(devs) >= 2:
                    src = devs[0]
                    result = next((a for a in devs[1:] if a.startswith('M')), devs[1])
                    station = next((a for a in devs if a.startswith('D')), '')
                    dbons.append({'result': result, 'source': src, 'station': station, 'seg': row.get('seg'), 'line': row.get('line'),
                                  'resultComment': comments.get(result, ''), 'stationComment': comments.get(station, '')})
                continue
            if op == 'OUT' and args and args[0].startswith('M'):
                out = args[0]
                ex = []; refs = []; counter = ''
                j = i - 1
                while j >= 0:
                    op2 = str(insts[j].get('op') or '').upper()
                    a2 = [str(a).upper() for a in (insts[j].get('args') or [])]
                    if op2 in ('MPS', 'MRD', 'MPP'):
                        if not ex and op2 == 'MPP':
                            j -= 1; continue
                        break
                    if op2 in ('ORB', 'ANB'):
                        break
                    if is_compare(op2):
                        c = next((a for a in a2 if re.match(r'^C\d+$', a)), '')
                        ds = [a for a in a2 if re.match(r'^(D\d+|K-?\d+)$', a)]
                        if c and ds:
                            counter = c
                            refs.extend([d for d in ds if d.startswith('D') and d not in refs])
                            ex.append(' '.join([op2] + a2))
                        j -= 1; continue
                    if op2 in ('LD', 'LDI', 'AND', 'ANI', 'OR', 'ORI') and a2 and a2[0] == 'M1000':
                        j -= 1; continue
                    if op2 in ('OUT', 'SET', 'RST', 'MOV', 'DMOV', 'TMR', 'DBON', 'END'):
                        break
                    if ex:
                        break
                    j -= 1
                if ex:
                    # 反转为正序（从远到近）
                    ex = list(reversed(ex))
                    windows.append({'out': out, 'comment': comments.get(out, ''), 'counter': counter,
                                    'refs': refs, 'refsComments': {d: comments.get(d, '') for d in refs},
                                    'exprs': ex, 'seg': row.get('seg'), 'line': row.get('line')})
    # 公共条件位（按注释关键词）
    cond_re = re.compile(r'自动|手动|运行|停止|急停|点动|复位|启动|调试|画面')
    conditions = []
    for a, c in comments.items():
        if not re.match(r'^[XYM]\d+(?:\.\d+)?$', a) or not cond_re.search(c):
            continue
        num = int(re.match(r'^[XYM](\d+)', a).group(1))
        if a.startswith('M') and num >= 1000:
            continue
        if len(c) > 28 or re.search(r'通讯|特殊|模块|指令|系统|机种|信号|PLSY', c):
            continue
        if a.startswith('X') and num > 44:
            continue
        if cond_re.search(c):
            conditions.append({'address': a, 'comment': c, 'rows': (token_rows.get(a) or [])[:5], 'source': '设备注释'})
    hmi_re = re.compile(r'屏|触摸|HMI|人机|配方|设定', re.I)
    hmi = []
    for a, c in comments.items():
        if hmi_re.search(c) and len(c) <= 28 and not re.search(r'通讯|特殊|模块|指令|系统|机种|信号|PLSY', c):
            hmi.append({'address': a, 'comment': c, 'used': a in all_tokens})
    for w in windows:
        for d in w['refs']:
            if d not in [x['address'] for x in hmi]:
                hmi.append({'address': d, 'comment': comments.get(d, ''), 'used': d in all_tokens, 'from': '编码器窗设定引用'})
    for db in dbons:
        if db['station'] and db['station'] not in [x['address'] for x in hmi]:
            hmi.append({'address': db['station'], 'comment': comments.get(db['station'], ''), 'used': db['station'] in all_tokens, 'from': 'DBON 工位号引用'})
    # 空闲地址：按程序操作数 + 注释 key 排除（常见范围，按机型核对）
    def used_set(prefix):
        s = set()
        for tok in all_tokens:
            m = re.match(r'^' + prefix + r'(\d+(?:\.\d+)?)$', tok)
            if m:
                s.add(m.group(1))
        for a in comments:
            m = re.match(r'^' + prefix + r'(\d+(?:\.\d+)?)$', a)
            if m:
                s.add(m.group(1))
        return s
    used_y = used_set('Y'); used_m = used_set('M'); used_d = used_set('D')
    def fmt_oct(n):
        return format(n, 'o')
    free_y = []
    for v in range(0, 0o177 + 1):
        s = fmt_oct(v)
        if s not in used_y and '.' not in s:
            free_y.append('Y' + s)
    free_m = ['M%d' % v for v in range(0, 2048) if str(v) not in used_m]
    free_d = ['D%d' % v for v in range(0, 1000) if str(v) not in used_d]
    # 建议组合
    suggestions = []
    auto = next((x for x in conditions if '自动' in x['comment'] and '画面' in x['comment']), None) or next((x for x in conditions if '自动' in x['comment']), None)
    # 通用取法：首个已识别的自动位、编码器窗、DBON 与首个空闲输出；不按特定工程/工艺词挑选
    w0 = windows[0] if windows else None
    d0 = dbons[0] if dbons else None
    y0 = free_y[0] if free_y else ''
    if w0 and d0 and auto and y0:
        suggestions.append({
            'text': '自动[%s %s] + 编码器窗[%s %s（%s：%s）] + 工位取位[%s %s（DBON %s → %s）] → 空闲输出 %s' % (
                auto['address'], auto['comment'], w0['out'], w0['comment'], w0['counter'], '/'.join(w0['refs']), d0['result'], d0['resultComment'], d0['source'], d0['station'], y0),
            'parts': {'auto': auto, 'window': w0, 'dbon': d0, 'freeOutput': y0},
        })
    summary = {
        'rows': len(rows), 'windows': len(windows), 'dbons': len(dbons), 'conditions': len(conditions),
        'hmiCandidates': len(hmi), 'freeY': len(free_y), 'freeM': len(free_m), 'freeD': len(free_d),
        'comments': len(comments), 'source': model.get('source'),
    }
    return {
        'summary': summary, 'windows': windows, 'dbons': dbons, 'conditions': conditions,
        'hmiCandidates': hmi, 'free': {'Y': free_y[:25], 'M': free_m[:20], 'D': free_d[:20]},
        'freeTotals': {'Y': len(free_y), 'M': len(free_m), 'D': len(free_d)},
        'suggestions': suggestions,
    }

def render_text(res):
    s = res['summary']
    L = []
    L.append('== 台达 DVP 信号地图（第一版，只读）==')
    L.append('来源：%s；指令行/网络 %d；注释 %d 条' % (s['source'], s['rows'], s['comments']))
    L.append('概览：编码器窗口 %d；DBON 工位取位 %d；公共条件位 %d；HMI/设定候选 %d；空闲 Y %d／M %d／D %d（常见范围计数）' % (
        s['windows'], s['dbons'], s['conditions'], s['hmiCandidates'], s['freeY'], s['freeM'], s['freeD']))
    L.append('')
    L.append('## 编码器比较窗口（C 计数器比较 → M 位）')
    if not res['windows']:
        L.append('- 未识别到 C 计数器比较窗（可能未解码出比较格或工程不含）')
    for w in res['windows'][:30]:
        refs = '、'.join('%s%s' % (d, ('（' + w['refsComments'].get(d, '') + '）') if w['refsComments'].get(d) else '') for d in w['refs'])
        L.append('- %s%s：计数器 %s，引用 %s；表达式 %s；来源 第%s段/行%s' % (w['out'], ('（' + w['comment'] + '）') if w['comment'] else '', w['counter'], refs or '无', '；'.join(w['exprs']), w.get('seg'), w.get('line')))
    if len(res['windows']) > 30:
        L.append('- ... 其余 %d 个见 --format json' % (len(res['windows']) - 30))
    L.append('')
    L.append('## 工位取位（DBON）')
    if not res['dbons']:
        L.append('- 未识别到 DBON')
    for d in res['dbons'][:30]:
        L.append('- 结果 %s%s ← 源 %s；工位号 %s%s；来源 第%s段/行%s' % (d['result'], ('（' + d['resultComment'] + '）') if d['resultComment'] else '', d['source'], d['station'], ('（' + d['stationComment'] + '）') if d['stationComment'] else '', d.get('seg'), d.get('line')))
    if len(res['dbons']) > 30:
        L.append('- ... 其余 %d 个见 --format json' % (len(res['dbons']) - 30))
    L.append('')
    L.append('## 公共条件位（按注释关键词：自动/手动/运行/停止/急停/点动/复位/启动/调试/画面）')
    if not res['conditions']:
        L.append('- 无带注释的匹配项（设备注释为空时无法推断）')
    for c in res['conditions'][:30]:
        L.append('- %s = %s（来源 %s%s）' % (c['address'], c['comment'], c.get('source', '设备注释'), ('；出现行 ' + '、'.join(str(x) for x in c.get('rows', []))) if c.get('rows') else ''))
    L.append('')
    L.append('## HMI／外部设定候选（按注释关键词与比较/DBON 设定引用筛出；需与 HMI 地址表人工核对，本工具不读 HMI 工程）')
    if not res['hmiCandidates']:
        L.append('- 无')
    for h in res['hmiCandidates'][:25]:
        L.append('- %s%s：%s%s' % (h['address'], ('（' + h['comment'] + '）') if h['comment'] else '', '程序有引用' if h['used'] else '程序未直接引用', ('；来源：' + h['from']) if h.get('from') else ''))
    if len(res['hmiCandidates']) > 25:
        L.append('- ... 其余 %d 个见 --format json' % (len(res['hmiCandidates']) - 25))
    L.append('')
    L.append('## 空闲地址样例（程序操作数与注释均未占用；按常见范围生成，实际可用范围以机型为准）')
    L.append('- Y：' + ('、'.join(res['free']['Y']) if res['free']['Y'] else '无'))
    L.append('- M：' + ('、'.join(res['free']['M']) if res['free']['M'] else '无'))
    L.append('- D：' + ('、'.join(res['free']['D']) if res['free']['D'] else '无'))
    L.append('')
    L.append('## 可选组合（按已识别条件拼链，供工艺确认）')
    if not res['suggestions']:
        L.append('- 条件不足（需要同时识别到编码器窗、DBON 工位、自动位与空闲输出）')
    for x in res['suggestions']:
        L.append('- ' + x['text'])
    L.append('')
    L.append('边界：第一版只读静态提取，比较窗口方向/按下标语义以 WPLSoft 显示为准；HMI 地址表不在 DVP 文件内，候选仅供参考；未识别指令、间接寻址与设备注释缺失时不冒充结论；不替代编译/实开与工艺确认。')
    return '\n'.join(L)

def main():
    ap = argparse.ArgumentParser(description='台达 DVP 只读信号地图（第一版）')
    ap.add_argument('path')
    ap.add_argument('--format', choices=['text', 'json'], default='text')
    a = ap.parse_args()
    p = os.path.abspath(a.path)
    if os.path.isdir(p):
        model = load_from_decoded_dir(p)
    elif os.path.isfile(p) and p.lower().endswith('.dvp'):
        model = decode_dvp_to_model(p)
    else:
        raise SystemExit('需要 .dvp 文件或已解码目录: ' + p)
    res = build_map(model)
    if a.format == 'json':
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(render_text(res))

if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if hasattr(sys.stderr, 'reconfigure'):
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    main()
