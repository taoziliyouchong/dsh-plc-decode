# -*- coding: utf-8 -*-
"""PLC 工程软件实开检查（隐藏窗口）。

WPLSoft(.dvp)、STEP 7-Micro/WIN SMART(.smart)、CX-Programmer(.cxp/.cxt)：
把工程复制到临时目录，在独立 Win32 桌面启动软件打开副本，窗口不进入用户桌面、不抢焦点、不主动影响用户当前操作；
检测主窗口与错误弹窗，抓窗口截图；同软件已在运行时拒开。只操作自己创建的桌面与临时副本，原件只读。
输出最后一行 JSON。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import winreg
from ctypes import wintypes

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        _stream.reconfigure(encoding='utf-8', errors='replace')

SPECS = {
    'dvp': {
        'label': 'WPLSoft',
        'env': ('WPLSOFT_EXE',),
        'exe_name': 'WPLSoft.exe',
        'relative': (r'Delta Industrial Automation\WPLSoft 2.50\WPLSoft.exe',),
        'registry_names': ('wplsoft',),
        'markers': ('Delta WPLSoft',),
        'exts': ('.dvp',),
    },
    'smart': {
        'label': 'STEP 7-Micro/WIN SMART',
        'env': ('MICROWIN_SMART_EXE', 'STEP7_MICROWIN_SMART_EXE'),
        'exe_name': 'MWSmart.exe',
        'relative': (r'Siemens\STEP 7-MicroWIN SMART\MWSmart.exe',),
        'registry_names': ('step 7-microwin', 'step 7-micro/win', 'microwin smart'),
        'relative_install': (r'MWSmart.exe', r'STEP 7-MicroWIN SMART\MWSmart.exe', r'Siemens\STEP 7-MicroWIN SMART\MWSmart.exe'),
        'markers': ('STEP 7-Micro/WIN SMART',),
        'exts': ('.smart',),
    },
    'omron': {
        'label': 'CX-Programmer',
        'env': ('CX_PROGRAMMER_EXE',),
        'exe_name': 'CX-P.exe',
        'relative': (r'OMRON\CX-One\CX-Programmer\CX-P.exe',),
        'registry_names': ('cx-programmer', 'cx-one'),
        'markers': ('CX-Programmer',),
        'exts': ('.cxp', '.cxt'),
    },
}
EXT_KIND = {ext: kind for kind, spec in SPECS.items() for ext in spec['exts']}
ERROR_RE = re.compile(
    r'(error|fail|failed|invalid|corrupt|cannot open|not found|unable to|warning|'
    r'错误|失败|无法|不能打开|不是有效|损坏|未找到|找不到|警告|异常|停止工作|已停止|未响应|许可证|授权|试用|激活|不兼容)',
    re.I,
)
COPY_STEM = 'verify'


class SI(ctypes.Structure):
    _fields_ = [
        ('cb', wintypes.DWORD), ('lpReserved', wintypes.LPWSTR), ('lpDesktop', wintypes.LPWSTR),
        ('lpTitle', wintypes.LPWSTR), ('dwX', wintypes.DWORD), ('dwY', wintypes.DWORD),
        ('dwXSize', wintypes.DWORD), ('dwYSize', wintypes.DWORD), ('dwXCountChars', wintypes.DWORD),
        ('dwYCountChars', wintypes.DWORD), ('dwFillAttribute', wintypes.DWORD),
        ('dwFlags', wintypes.DWORD), ('wShowWindow', wintypes.WORD), ('cbReserved2', wintypes.WORD),
        ('lpReserved2', ctypes.c_void_p), ('hStdInput', wintypes.HANDLE),
        ('hStdOutput', wintypes.HANDLE), ('hStdError', wintypes.HANDLE),
    ]


class PI(ctypes.Structure):
    _fields_ = [
        ('hProcess', wintypes.HANDLE), ('hThread', wintypes.HANDLE),
        ('dwProcessId', wintypes.DWORD), ('dwThreadId', wintypes.DWORD),
    ]


k = ctypes.WinDLL('kernel32', use_last_error=True)
u = ctypes.WinDLL('user32', use_last_error=True)
g = ctypes.WinDLL('gdi32', use_last_error=True)
WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

u.CreateDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID]
u.CreateDesktopW.restype = wintypes.HANDLE
u.CloseDesktop.argtypes = [wintypes.HANDLE]
u.EnumDesktopWindows.argtypes = [wintypes.HANDLE, WNDENUMPROC, wintypes.LPARAM]
u.EnumChildWindows.argtypes = [wintypes.HWND, WNDENUMPROC, wintypes.LPARAM]
u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
u.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
u.GetWindowTextLengthW.argtypes = [wintypes.HWND]
u.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
u.IsWindowVisible.argtypes = [wintypes.HWND]
u.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
u.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
u.PrintWindow.restype = wintypes.BOOL
u.GetWindowDC.argtypes = [wintypes.HWND]
u.GetWindowDC.restype = wintypes.HDC
u.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
u.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
k.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(SI), ctypes.POINTER(PI)]
k.CreateProcessW.restype = wintypes.BOOL
k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
k.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
k.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
k.OpenProcess.restype = wintypes.HANDLE
k.CloseHandle.argtypes = [wintypes.HANDLE]
g.CreateCompatibleDC.argtypes = [wintypes.HDC]
g.CreateCompatibleDC.restype = wintypes.HDC
g.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
g.CreateCompatibleBitmap.restype = wintypes.HBITMAP
g.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
g.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, wintypes.UINT, wintypes.UINT, ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT]
g.DeleteObject.argtypes = [wintypes.HGDIOBJ]
g.DeleteDC.argtypes = [wintypes.HDC]

try:
    from PIL import Image
except Exception:  # 截图是附加证据；PIL 缺失时仍能完成打开检测
    Image = None


def reg_query(path):
    try:
        return str(winreg.QueryValue(winreg.HKEY_CLASSES_ROOT, path) or '')
    except OSError:
        return ''


def split_exe(cmd):
    s = cmd.strip()
    if not s:
        return '', ''
    if s[0] == '"':
        j = s.find('"', 1)
        if j < 0:
            return '', ''
        return s[1:j], s[j + 1:].strip()
    parts = s.split(None, 1)
    return parts[0], (parts[1] if len(parts) > 1 else '')


def subst_args(rest, copy):
    q = '"%s"' % copy
    original = rest
    if '"%1"' in rest:
        rest = rest.replace('"%1"', q)
    elif '%1' in rest:
        rest = rest.replace('%1', q)
    if '"%L"' in rest:
        rest = rest.replace('"%L"', q)
    elif '%L' in rest:
        rest = rest.replace('%L', q)
    if '%1' not in original and '%L' not in original:
        rest = (rest + ' ' + q).strip()
    return rest


def install_roots():
    roots = []
    for key in ('ProgramFiles', 'ProgramFiles(x86)'):
        p = os.environ.get(key, '').strip()
        if p and p not in roots:
            roots.append(p)
    return roots


def reg_install_candidates(spec):
    """从卸载登记项（InstallLocation／DisplayIcon）与 App Paths 找可执行文件候选；只返回存在的路径。"""
    names = [n.lower() for n in spec.get('registry_names', ())]
    exe_name = spec.get('exe_name', '')
    rels = spec.get('relative_install') or (((exe_name,) if exe_name else ()) + tuple(spec.get('relative', ())))
    out = []

    def add(p):
        p = str(p or '').strip().strip('"')
        if p and os.path.exists(p):
            ap = os.path.abspath(p)
            if ap not in out:
                out.append(ap)

    if names:
        bases = (r'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
                 r'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')
        for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            for base in bases:
                try:
                    root = winreg.OpenKey(hive, base, 0, winreg.KEY_READ)
                except OSError:
                    continue
                try:
                    i = 0
                    while True:
                        try:
                            sub = winreg.EnumKey(root, i)
                        except OSError:
                            break
                        i += 1
                        try:
                            sk = winreg.OpenKey(hive, base + '\\' + sub)
                        except OSError:
                            continue
                        try:
                            try:
                                dn = str(winreg.QueryValueEx(sk, 'DisplayName')[0] or '')
                            except OSError:
                                dn = ''
                            if not dn or not any(nm in dn.lower() for nm in names):
                                continue
                            try:
                                loc = str(winreg.QueryValueEx(sk, 'InstallLocation')[0] or '').strip()
                            except OSError:
                                loc = ''
                            if loc:
                                for rel in rels:
                                    add(os.path.join(loc, rel))
                            try:
                                icon = str(winreg.QueryValueEx(sk, 'DisplayIcon')[0] or '').strip()
                            except OSError:
                                icon = ''
                            cand = icon.split(',')[0].strip().strip('"')
                            if cand.lower().endswith('.exe') and (not exe_name or os.path.basename(cand).lower() == exe_name.lower()):
                                add(cand)
                        finally:
                            try:
                                winreg.CloseKey(sk)
                            except OSError:
                                pass
                finally:
                    try:
                        winreg.CloseKey(root)
                    except OSError:
                        pass
    if exe_name:
        for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            for base in ('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + exe_name,
                         'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + exe_name):
                try:
                    k = winreg.OpenKey(hive, base)
                    try:
                        v = winreg.QueryValue(k, None)
                    finally:
                        winreg.CloseKey(k)
                    add(v)
                except OSError:
                    pass
    return out


def resolve_open(kind, copy, explicit_exe):
    spec = SPECS[kind]
    if explicit_exe and os.path.exists(explicit_exe):
        exe = os.path.abspath(explicit_exe)
        return exe, '"%s" "%s"' % (exe, copy)
    for env_name in spec['env']:
        p = os.environ.get(env_name, '').strip()
        if p and os.path.exists(p):
            return p, '"%s" "%s"' % (p, copy)
    ext = os.path.splitext(copy)[1].lower()
    raw = ''
    prog = reg_query(ext)
    if prog:
        raw = reg_query(prog + r'\shell\open\command')
    exe_raw, rest = split_exe(raw) if raw else ('', '')
    exe = None
    if exe_raw:
        cand = exe_raw.strip('"')
        if os.path.exists(cand):
            exe = os.path.abspath(cand)
    if not exe:
        reg = reg_install_candidates(spec)
        if reg:
            exe = reg[0]
    if not exe:
        for root in install_roots():
            for rel in spec['relative']:
                p = os.path.join(root, rel)
                if os.path.exists(p):
                    exe = os.path.abspath(p)
                    break
            if exe:
                break
    if not exe:
        exe = shutil.which(spec['exe_name']) or ''
    if not exe:
        return None, None
    args = subst_args(rest, copy) if rest else '"%s"' % copy
    return exe, '"%s" %s' % (exe, args)


def same_process_running(exe):
    name = os.path.basename(exe)
    try:
        r = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq ' + name, '/NH'], capture_output=True, text=True, timeout=10,
                           creationflags=(0x08000000 if os.name == 'nt' else 0))
        return name.lower() in (r.stdout or '').lower()
    except Exception:
        return False


def win_list(hd):
    out = []

    @WNDENUMPROC
    def cb(h, _l):
        pid = wintypes.DWORD(0)
        u.GetWindowThreadProcessId(h, ctypes.byref(pid))
        n = u.GetWindowTextLengthW(h) + 1
        b = ctypes.create_unicode_buffer(n)
        u.GetWindowTextW(h, b, n)
        c = ctypes.create_unicode_buffer(256)
        u.GetClassNameW(h, c, 256)
        r = wintypes.RECT()
        u.GetWindowRect(h, ctypes.byref(r))
        out.append({
            'hwnd': int(h), 'pid': int(pid.value), 'title': b.value, 'class': c.value,
            'visible': bool(u.IsWindowVisible(h)), 'rect': [r.left, r.top, r.right, r.bottom],
        })
        return True

    u.EnumDesktopWindows(hd, cb, 0)
    return out


def child_texts(hwnd):
    texts = []

    @WNDENUMPROC
    def cb(h, _l):
        n = u.GetWindowTextLengthW(h)
        if n > 0:
            b = ctypes.create_unicode_buffer(n + 1)
            u.GetWindowTextW(h, b, n + 1)
            txt = b.value.strip()
            if txt:
                texts.append(txt)
        return True

    try:
        u.EnumChildWindows(hwnd, cb, 0)
    except Exception:
        pass
    return texts


def rect_size(w):
    r = w['rect']
    return r[2] - r[0], r[3] - r[1]


def main_window(kind, wins):
    spec = SPECS[kind]
    for w in wins:
        if not w['visible'] or not w['title']:
            continue
        width, height = rect_size(w)
        if width < 200 or height < 100:
            continue
        if not any(m in w['title'] for m in spec['markers']):
            continue
        if COPY_STEM not in w['title']:
            continue
        return w
    return None


def error_windows(wins, main_hwnd):
    found = []
    for w in wins:
        if not w['visible'] or not w['title'] or w['hwnd'] == main_hwnd:
            continue
        width, height = rect_size(w)
        if width < 50 or height < 30:
            continue
        hay = ' '.join([w['title']] + child_texts(w['hwnd']))
        if ERROR_RE.search(hay):
            found.append({'title': w['title'], 'class': w['class'], 'text': hay[:600]})
    return found


def capture(hwnd, path):
    r = wintypes.RECT()
    u.GetWindowRect(hwnd, ctypes.byref(r))
    w, h = r.right - r.left, r.bottom - r.top
    if w <= 0 or h <= 0 or w > 8000 or h > 8000:
        return None
    if Image is None:
        return None
    hdc = u.GetWindowDC(hwnd)
    mdc = g.CreateCompatibleDC(hdc)
    bmp = g.CreateCompatibleBitmap(hdc, w, h)
    g.SelectObject(mdc, bmp)
    ok = u.PrintWindow(hwnd, mdc, 2)

    class BMI(ctypes.Structure):
        _fields_ = [
            ('biSize', wintypes.DWORD), ('biWidth', wintypes.LONG), ('biHeight', wintypes.LONG),
            ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD),
            ('biSizeImage', wintypes.DWORD), ('biXPelsPerMeter', wintypes.LONG), ('biYPelsPerMeter', wintypes.LONG),
            ('biClrUsed', wintypes.DWORD), ('biClrImportant', wintypes.DWORD),
        ]

    bmi = BMI()
    bmi.biSize = ctypes.sizeof(BMI)
    bmi.biWidth = w
    bmi.biHeight = -h
    bmi.biPlanes = 1
    bmi.biBitCount = 32
    buf = ctypes.create_string_buffer(w * h * 4)
    g.GetDIBits(mdc, bmp, 0, h, buf, ctypes.byref(bmi), 0)
    img = Image.frombuffer('RGB', (w, h), buf, 'raw', 'BGRX', 0, 1).copy()
    img.save(path)
    g.DeleteObject(bmp)
    g.DeleteDC(mdc)
    u.ReleaseDC(hwnd, hdc)
    return {'ok': bool(ok), 'width': w, 'height': h}


def cleanup_old(base, keep=20):
    try:
        entries = sorted(os.listdir(base))
        for name in entries[:-keep]:
            p = os.path.join(base, name)
            if os.path.isdir(p):
                shutil.rmtree(p, ignore_errors=True)
    except Exception:
        pass


def close_children_left(pids, main_hwnd, main_proc):
    if main_proc and k.WaitForSingleObject(main_proc, 0) != 0:
        k.TerminateProcess(main_proc, 1)
        k.WaitForSingleObject(main_proc, 3000)
    for pid in pids:
        if not pid:
            continue
        try:
            hp = k.OpenProcess(0x0001 | 0x00100000, False, int(pid))  # TERMINATE | SYNCHRONIZE
            if hp:
                if k.WaitForSingleObject(hp, 0) != 0:
                    k.TerminateProcess(hp, 1)
                k.CloseHandle(hp)
        except Exception:
            pass
    if main_hwnd and pids and main_hwnd in pids:
        pids.discard(main_hwnd)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--kind', required=True, choices=list(SPECS))
    ap.add_argument('--file', required=True)
    ap.add_argument('--exe')
    ap.add_argument('--timeout', type=float, default=45)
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
    _mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
    _root = os.path.join(_mid, 'plc-hidden-open-work') if _mid else None
    if _root:
        try:
            os.makedirs(_root, exist_ok=True)
        except OSError:
            _root = None
    work = tempfile.mkdtemp(prefix='dsh-plc-hidden-open-', dir=_root)
    copy = os.path.join(work, COPY_STEM + ext)
    shutil.copyfile(src, copy)
    exe, cmdline = resolve_open(kind, copy, a.exe)
    if not exe:
        shutil.rmtree(work, ignore_errors=True)
        res['reason'] = '找不到 %s 可执行文件；传 exe 或设环境变量 %s（已查：参数、环境变量、文件关联、注册表 InstallLocation／App Paths、Program Files、PATH）' % (spec['label'], '/'.join(spec['env']))
        print(json.dumps(res, ensure_ascii=False))
        return
    res['exe'] = exe
    if same_process_running(exe):
        shutil.rmtree(work, ignore_errors=True)
        res['reason'] = '%s 已在运行；为避免把窗口带到用户桌面，先关闭它再做隐藏检查' % spec['label']
        print(json.dumps(res, ensure_ascii=False))
        return
    mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
    base = os.path.join(mid, 'plc-hidden-open') if mid else os.path.join(tempfile.gettempdir(), 'dsh-plc-hidden-open')
    cleanup_old(base)
    shot_dir = os.path.join(base, '%s-%s-%d' % (kind, time.strftime('%Y%m%d-%H%M%S'), os.getpid()))
    os.makedirs(shot_dir, exist_ok=True)
    res['screenshotDir'] = shot_dir
    hd = None
    pi = PI()
    launched = False
    last = []
    t0 = time.time()
    try:
        desk = 'DSHOpen_%d_%d' % (os.getpid(), int(time.time() * 1000) % 100000)
        hd = u.CreateDesktopW(desk, None, None, 0, 0x000F01FF, None)
        if not hd:
            res['reason'] = '无法创建独立桌面（错误 %d）' % ctypes.get_last_error()
            print(json.dumps(res, ensure_ascii=False))
            return
        si = SI()
        si.cb = ctypes.sizeof(SI)
        si.lpDesktop = desk
        ok = k.CreateProcessW(exe, cmdline, None, None, False, 0x00000200 | 0x00000400,
                              None, os.path.dirname(exe), ctypes.byref(si), ctypes.byref(pi))
        if not ok:
            res['reason'] = '无法启动 %s（错误 %d）' % (spec['label'], ctypes.get_last_error())
            print(json.dumps(res, ensure_ascii=False))
            return
        launched = True
        res['pid'] = pi.dwProcessId
        main_w = None
        exited = None
        while time.time() - t0 < a.timeout:
            time.sleep(0.5)
            if k.WaitForSingleObject(pi.hProcess, 0) == 0:
                e = wintypes.DWORD()
                k.GetExitCodeProcess(pi.hProcess, ctypes.byref(e))
                exited = e.value & 0xFFFFFFFF
                break
            last = win_list(hd)
            main_w = main_window(kind, last)
            if main_w:
                break
        if exited is None and main_w:
            time.sleep(2.5)
            last = win_list(hd)
            main_w = main_window(kind, last)
        res['elapsedSeconds'] = round(time.time() - t0, 1)
        if exited is not None:
            res['reason'] = '软件启动后提前退出（退出码 0x%08X）' % exited
        elif not main_w:
            res['reason'] = '超时 %.0f 秒未见到工程主窗口' % a.timeout
        else:
            res['reason'] = ''
        # 收尾后统一的可视窗口与错误窗口
        res['windows'] = [
            {k0: w[k0] for k0 in ('title', 'class', 'visible', 'rect')}
            for w in last if w['visible'] and w['title']
        ]
        errs = error_windows(last, main_w['hwnd'] if main_w else None)
        res['errors'] = errs
        if not errs and main_w:
            res['ok'] = True
            res['reason'] = ''
        elif not errs and not main_w:
            res['ok'] = False
        elif errs:
            res['reason'] = '出现错误窗口：' + '；'.join(e['title'] for e in errs)
        # 截图
        shots = []
        seen = set()
        if main_w:
            candidates = [main_w]
        else:
            candidates = []
        for w in last:
            if w['visible'] and w['title'] and w['hwnd'] not in seen:
                width, height = rect_size(w)
                if width >= 50 and height >= 30:
                    candidates.append(w)
            seen.add(w['hwnd'])
        for i, w in enumerate(candidates):
            if w['hwnd'] in [s.get('hwnd') for s in shots if isinstance(s, dict)]:
                continue
            p = os.path.join(shot_dir, 'window_%d.png' % (len(shots) + 1))
            try:
                info = capture(w['hwnd'], p)
            except Exception as exc:
                info = None
                res.setdefault('captureErrors', []).append('%s: %s' % (w['title'], exc))
            if info:
                shots.append({'hwnd': w['hwnd'], 'title': w['title'], 'file': p, 'width': info['width'], 'height': info['height']})
            else:
                try:
                    if os.path.exists(p):
                        os.remove(p)
                except Exception:
                    pass
        res['screenshots'] = shots
        if main_w:
            res['mainWindow'] = {'title': main_w['title'], 'class': main_w['class'], 'rect': main_w['rect']}
    finally:
        try:
            if launched:
                win_now = win_list(hd) if hd else []
                for w in win_now:
                    if w['visible'] and w['title']:
                        u.PostMessageW(w['hwnd'], 0x0010, 0, 0)
                time.sleep(1.5)
                pids = {w['pid'] for w in (win_now or []) if w['visible']}
                if hd:
                    pids |= {w['pid'] for w in win_list(hd) if w['visible']}
                pids.discard(pi.dwProcessId)
                close_children_left(pids, 0, pi.hProcess)
                k.CloseHandle(pi.hThread)
                k.CloseHandle(pi.hProcess)
            if hd:
                u.CloseDesktop(hd)
        except Exception:
            pass
        shutil.rmtree(work, ignore_errors=True)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == '__main__':
    main()
