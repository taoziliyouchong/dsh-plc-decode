# -*- coding: utf-8 -*-
"""触摸屏（HMI）工程软件实开检查（隐藏窗口）。

WinCC flexible SMART(.hmismart)、FStudio(.fsprj)、EasyBuilder Pro(.emtp)、
NB-Designer(.nbp)、McgsPro/LSTP(.mcp/.mcgs)、DIAScreen(.dpa)：
把工程（或工程目录）复制到临时目录，在独立 Win32 桌面启动组态软件打开副本，
窗口不进入用户桌面、不抢焦点；同软件已在运行时拒开；检测主窗口与错误窗口并抓截图。
输出最后一行 JSON。
"""
import argparse
import ctypes
import json
import os
import shutil
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hidden_open as H

SPECS = {
    'hmismart': {
        'label': 'WinCC flexible SMART',
        'exts': ('.hmismart',),
        'env': ('HMISMART_EXE', 'WINCC_SMART_EXE'),
        'exe_name': 'HmiES.exe',
        'relative': (r'Siemens\SIMATIC WinCC flexible\WinCC flexible SMART V5\HmiES.exe',),
        'registry_names': ('wincc flexible', 'wincc flexible smart'),
        'relative_install': (r'HmiES.exe', r'WinCC flexible SMART V5\HmiES.exe', r'WinCC flexible SMART V4\HmiES.exe', r'WinCC flexible SMART V6\HmiES.exe', r'SIMATIC WinCC flexible\WinCC flexible SMART V5\HmiES.exe'),
        'copy': 'file',
        'markers': ('WinCC flexible SMART',),
    },
    'fstudio': {
        'label': 'FStudio',
        'exts': ('.fsprj',),
        'env': ('FSTUDIO_EXE',),
        'exe_name': 'FStudio.exe',
        'relative': (r'Flexem\FStudio 3.x\FStudio 3.x\Bin\FStudio.exe',),
        'registry_names': ('fstudio', 'flexem'),
        'relative_install': (r'FStudio.exe', r'FStudio 3.x\Bin\FStudio.exe', r'FStudio 3.x\FStudio 3.x\Bin\FStudio.exe', r'Flexem\FStudio 3.x\FStudio 3.x\Bin\FStudio.exe'),
        'copy': 'dir',
        'markers': ('FStudio',),
    },
    'ebpro': {
        'label': 'EasyBuilder Pro',
        'exts': ('.emtp',),
        'env': ('EBPRO_EXE',),
        'exe_name': 'EasyBuilder Pro.exe',
        'relative': (r'EBpro\EasyBuilder Pro.exe',),
        'registry_names': ('easybuilder pro', 'weintek'),
        'relative_install': (r'EasyBuilder Pro.exe', r'EBpro\EasyBuilder Pro.exe'),
        'copy': 'file',
        'markers': ('EasyBuilder Pro',),
    },
    'nb': {
        'label': 'NB-Designer',
        'exts': ('.nbp',),
        'env': ('NB_DESIGNER_EXE',),
        'exe_name': 'NB-Designer.exe',
        'relative': (r'OMRON\HMI\NB-Designer.exe',),
        'registry_names': ('nb-designer', 'nb designer'),
        'relative_install': (r'NB-Designer.exe', r'OMRON\HMI\NB-Designer.exe'),
        'copy': 'dir',
        'markers': ('NB-Designer', 'NB Designer'),
    },
    'mcgs': {
        'label': 'McgsPro / LSTP Studio',
        'exts': ('.mcp', '.mcgs'),
        'env': ('MCGSPRO_EXE',),
        'exe_name': 'McgsSetPro.exe',
        'registry_names': ('mcgs', 'lstp', '昆仑通态'),
        'relative': (
            r'LSTP_STUDIO_3.5\Program\McgsSetPro.exe',
            r'McgsPro\Program\McgsSetPro.exe',
        ),
        'copy': 'file',
        'markers': ('McgsPro', 'MCGS', 'LSTP'),
    },
    'diascreen': {
        'label': 'DIAScreen',
        'exts': ('.dpa',),
        'env': ('DIASCREEN_EXE',),
        'exe_name': 'DIAScreen.exe',
        'registry_names': ('diascreen',),
        'relative': (
            r'DIAScreen\DIAScreen 1.9\DIAScreen 1.9\DIAScreen.exe',
            r'DIAScreen\DIAScreen 1.8\DIAScreen 1.8\DIAScreen.exe',
        ),
        'copy': 'file',
        'markers': ('DIAScreen',),
    },
}
EXT_KIND = {ext: kind for kind, spec in SPECS.items() for ext in spec['exts']}


def find_exe(kind, explicit):
    spec = SPECS[kind]
    if explicit and os.path.exists(explicit):
        return os.path.abspath(explicit)
    for env_name in spec['env']:
        p = os.environ.get(env_name, '').strip()
        if p and os.path.exists(p):
            return p
    for ext in spec['exts']:
        prog = H.reg_query(ext)
        if prog:
            raw = H.reg_query(prog + r'\shell\open\command')
            exe_raw, _rest = H.split_exe(raw) if raw else ('', '')
            cand = exe_raw.strip('"')
            if cand and os.path.exists(cand):
                return os.path.abspath(cand)
    for p in H.reg_install_candidates(spec):
        return p
    for root in H.install_roots():
        for rel in spec['relative']:
            p = os.path.join(root, rel)
            if os.path.exists(p):
                return os.path.abspath(p)
    return shutil.which(spec['exe_name']) or ''


def is_main(kind, w, base, stem):
    if not w['visible'] or not w['title']:
        return False
    width, height = H.rect_size(w)
    if width < 500 or height < 250:
        return False
    title = w['title']
    if kind == 'diascreen':
        return 'DIAScreen' in title
    markers = SPECS[kind]['markers']
    if not any(m.lower() in title.lower() for m in markers):
        return False
    if kind == 'ebpro' and ' V' not in title:
        return False
    return (base in title) or (stem in title)


def error_windows(wins, main_hwnd):
    found = []
    for w in wins:
        if not w['visible'] or not w['title'] or w['hwnd'] == main_hwnd:
            continue
        width, height = H.rect_size(w)
        if width < 50 or height < 30:
            continue
        hay = ' '.join([w['title']] + H.child_texts(w['hwnd']))
        if H.ERROR_RE.search(hay):
            found.append({'title': w['title'], 'class': w['class'], 'text': hay[:600]})
    return found


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--kind', required=True, choices=list(SPECS))
    ap.add_argument('--file', required=True)
    ap.add_argument('--exe')
    ap.add_argument('--timeout', type=float, default=60)
    a = ap.parse_args()
    src = os.path.abspath(a.file)
    kind = a.kind
    spec = SPECS[kind]
    res = {'ok': False, 'kind': kind, 'software': spec['label'], 'file': src}
    if not os.path.isfile(src):
        res['reason'] = '文件不存在'
        print(json.dumps(res, ensure_ascii=False))
        return
    ext = os.path.splitext(src)[1].lower()
    if EXT_KIND.get(ext) != kind:
        res['reason'] = '扩展名与检查类型不符: %s' % ext
        print(json.dumps(res, ensure_ascii=False))
        return
    exe = find_exe(kind, a.exe)
    if not exe:
        res['reason'] = '找不到 %s 可执行文件；传 exe 或设环境变量 %s（已查：参数、环境变量、文件关联、注册表 InstallLocation／App Paths、Program Files、PATH）' % (spec['label'], '/'.join(spec['env']))
        print(json.dumps(res, ensure_ascii=False))
        return
    res['exe'] = exe
    if H.same_process_running(exe):
        res['reason'] = '%s 已在运行；为避免影响当前桌面与已打开实例，先关闭它再做隐藏检查' % spec['label']
        print(json.dumps(res, ensure_ascii=False))
        return
    _mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
    _root = os.path.join(_mid, 'hmi-hidden-open-work') if _mid else None
    if _root:
        try:
            os.makedirs(_root, exist_ok=True)
        except OSError:
            _root = None
    work = tempfile.mkdtemp(prefix='dsh-hmi-hidden-open-', dir=_root)
    target = ''
    try:
        if spec['copy'] == 'dir':
            src_dir = os.path.dirname(src)
            proj_dir = os.path.join(work, 'project')
            shutil.copytree(src_dir, proj_dir, symlinks=False,
                            ignore=shutil.ignore_patterns('Backups', '*.bak'))
            target = os.path.join(proj_dir, os.path.basename(src))
        else:
            target = os.path.join(work, os.path.basename(src))
            shutil.copyfile(src, target)
    except Exception as exc:
        shutil.rmtree(work, ignore_errors=True)
        res['reason'] = '复制临时副本失败: %s' % exc
        print(json.dumps(res, ensure_ascii=False))
        return
    base = os.path.basename(src)
    stem = os.path.splitext(base)[0]
    mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
    shot_base = os.path.join(mid, 'hmi-hidden-open') if mid else os.path.join(tempfile.gettempdir(), 'dsh-hmi-hidden-open')
    H.cleanup_old(shot_base)
    shot_dir = os.path.join(shot_base, '%s-%s-%d' % (kind, time.strftime('%Y%m%d-%H%M%S'), os.getpid()))
    os.makedirs(shot_dir, exist_ok=True)
    res['screenshotDir'] = shot_dir
    hd = None
    pi = H.PI()
    launched = False
    last = []
    t0 = time.time()
    try:
        desk = 'DSHHmi_%d_%d' % (os.getpid(), int(time.time() * 1000) % 100000)
        hd = H.u.CreateDesktopW(desk, None, None, 0, 0x000F01FF, None)
        if not hd:
            res['reason'] = '无法创建独立桌面（错误 %d）' % ctypes.get_last_error()
            print(json.dumps(res, ensure_ascii=False))
            return
        si = H.SI()
        si.cb = ctypes.sizeof(si)
        si.lpDesktop = desk
        cmd = '"%s" "%s"' % (exe, target)
        ok = H.k.CreateProcessW(exe, cmd, None, None, False, 0x00000200 | 0x00000400,
                                None, os.path.dirname(exe), ctypes.byref(si), ctypes.byref(pi))
        if not ok:
            err = ctypes.get_last_error()
            if err == 740:
                res['reason'] = '启动需要管理员权限（用户账户控制）；隐藏桌面无法静默启动，不弹 UAC，也不判通过'
            else:
                res['reason'] = '无法启动 %s（错误 %d）' % (spec['label'], err)
            print(json.dumps(res, ensure_ascii=False))
            return
        launched = True
        res['pid'] = pi.dwProcessId
        main_w = None
        exited = None
        while time.time() - t0 < a.timeout:
            time.sleep(0.5)
            if H.k.WaitForSingleObject(pi.hProcess, 0) == 0:
                e = ctypes.c_uint32()
                H.k.GetExitCodeProcess(pi.hProcess, ctypes.byref(e))
                exited = e.value
                break
            last = H.win_list(hd)
            for w in last:
                if is_main(kind, w, base, stem):
                    main_w = w
                    break
            if main_w:
                break
        if exited is None and main_w:
            time.sleep(2.5)
            last = H.win_list(hd)
            main_w = next((w for w in last if is_main(kind, w, base, stem)), None)
        res['elapsedSeconds'] = round(time.time() - t0, 1)
        if exited is not None:
            res['reason'] = '软件启动后提前退出（退出码 0x%08X）' % exited
        elif not main_w:
            res['reason'] = '超时 %.0f 秒未见到工程主窗口' % a.timeout
        else:
            res['reason'] = ''
        res['windows'] = [
            {k0: w[k0] for k0 in ('title', 'class', 'visible', 'rect')}
            for w in last if w['visible'] and w['title']
        ]
        errs = error_windows(last, main_w['hwnd'] if main_w else None)
        res['errors'] = errs
        if errs:
            res['reason'] = '出现错误窗口：' + '；'.join(e['title'] for e in errs)
            res['ok'] = False
        elif main_w:
            res['ok'] = True
        if main_w:
            res['mainWindow'] = {'title': main_w['title'], 'class': main_w['class'], 'rect': main_w['rect']}
        candidates = []
        if main_w:
            candidates.append(main_w)
        seen = {w['hwnd'] for w in candidates}
        for w in last:
            if w['visible'] and w['title'] and w['hwnd'] not in seen:
                width, height = H.rect_size(w)
                if width >= 50 and height >= 30:
                    candidates.append(w)
                    seen.add(w['hwnd'])
        shots = []
        for i, w in enumerate(candidates):
            p = os.path.join(shot_dir, 'window_%d.png' % (i + 1))
            try:
                info = H.capture(w['hwnd'], p)
            except Exception as exc:
                info = None
                res.setdefault('captureErrors', []).append('%s: %s' % (w['title'], exc))
            if info:
                shots.append({'title': w['title'], 'file': p, 'width': info['width'], 'height': info['height']})
        res['screenshots'] = shots
    finally:
        try:
            if launched:
                win_now = H.win_list(hd) if hd else []
                for w in win_now:
                    if w['visible'] and w['title']:
                        H.u.PostMessageW(w['hwnd'], 0x0010, 0, 0)
                time.sleep(1.5)
                pids = {w['pid'] for w in (win_now or []) if w['visible']}
                if hd:
                    pids |= {w['pid'] for w in H.win_list(hd) if w['visible']}
                pids.discard(pi.dwProcessId)
                for pid in pids:
                    if not pid:
                        continue
                    hp = H.k.OpenProcess(0x0001 | 0x00100000, False, int(pid))
                    if hp:
                        if H.k.WaitForSingleObject(hp, 0) != 0:
                            H.k.TerminateProcess(hp, 1)
                        H.k.CloseHandle(hp)
                if H.k.WaitForSingleObject(pi.hProcess, 0) != 0:
                    H.k.TerminateProcess(pi.hProcess, 1)
                    H.k.WaitForSingleObject(pi.hProcess, 3000)
                H.k.CloseHandle(pi.hThread)
                H.k.CloseHandle(pi.hProcess)
            if hd:
                H.u.CloseDesktop(hd)
        except Exception:
            pass
        shutil.rmtree(work, ignore_errors=True)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == '__main__':
    main()
