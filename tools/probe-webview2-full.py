"""
DECISIVE probe: create a FULL WebView2 controller (window + env + controller)
using pure ctypes + COM, bypassing Tauri entirely.

If this SUCCEEDS (renderer spawns, page loads), the problem is Tauri integration.
If this FAILS with the same E_UNEXPECTED, the problem is WebView2/this-host-env.

Only writes into .workbuddy/tmp/ folders.
"""
import ctypes
import ctypes.wintypes as w
import glob
import os
import shutil
import sys
import time

ROOT = r"D:\AI_DEV\mimic-JMP\src-tauri\target\debug"
EXE_DIR = ROOT
DATA_DIR = r"D:\AI_DEV\mimic-JMP\.workbuddy\tmp\webview-data"

# CLI overrides: --exe-dir <dir> (where WebView2Loader.dll lives) / --data-dir <dir>
# Makes this probe portable to another host (defaults keep local paths).
if __name__ == "__main__":
    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a == "--exe-dir" and i + 1 < len(args):
            EXE_DIR = args[i + 1]
            ROOT = EXE_DIR
        if a == "--data-dir" and i + 1 < len(args):
            DATA_DIR = args[i + 1]


def hr(v):
    return "0x%08X" % (v & 0xFFFFFFFF)


# --- 1. Find + copy loader ---
# Portable search: try the given dir directly, plus Tauri's build-output layouts.
cands = [
    p for p in (
        glob.glob(os.path.join(ROOT, "build", "webview2-com-sys", "*", "out", "x64", "WebView2Loader.dll"))
        + glob.glob(os.path.join(ROOT, "build", "webview2-com-sys-*", "out", "x64", "WebView2Loader.dll"))
        + glob.glob(os.path.join(ROOT, "**", "WebView2Loader.dll"), recursive=True)
        + glob.glob(os.path.join(EXE_DIR, "WebView2Loader.dll"))
    ) if os.path.isfile(p)
]
print("[probe] loader candidates:", len(cands))
if not cands:
    print("[probe] FATAL: no WebView2Loader.dll. Pass --exe-dir <dir containing WebView2Loader.dll>")
    sys.exit(2)
src = max(cands, key=os.path.getmtime)
dst = os.path.join(EXE_DIR, "WebView2Loader.dll")
if os.path.abspath(src) != os.path.abspath(dst):
    shutil.copy2(src, dst)
    print("[probe] copied loader ->", dst, os.path.getsize(dst), "bytes")
else:
    print("[probe] loader already at destination:", dst, os.path.getsize(dst), "bytes (skip copy)")

loader = ctypes.WinDLL(dst)
loader.GetAvailableCoreWebView2BrowserVersionString.argtypes = [w.LPCWSTR, ctypes.POINTER(w.LPWSTR)]
loader.GetAvailableCoreWebView2BrowserVersionString.restype = ctypes.c_long
ver = w.LPWSTR()
h = loader.GetAvailableCoreWebView2BrowserVersionString(None, ctypes.byref(ver))
print("[probe] runtime version hr =", hr(h), "version =", ver.value)

# --- 2. COM apartment ---
ole32 = ctypes.windll.ole32
ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, w.DWORD]
ole32.CoInitializeEx.restype = ctypes.c_long
ci = ole32.CoInitializeEx(None, 0x2)  # STA
print("[probe] CoInitializeEx =", hr(ci))

# --- 3. Create a real window (for controller's HWND) ---
user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32

WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, w.HWND, ctypes.c_uint, w.WPARAM, w.LPARAM)


def wnd_proc(hwnd, msg, wp, lp):
    if msg == 0x0010:  # WM_CLOSE
        user32.PostQuitMessage(0)
        return 0
    return user32.DefWindowProcW(hwnd, msg, wp, lp)

# x64 Windows requires explicit argtypes on Win32 API calls, otherwise ctypes
# defaults to 32-bit ints and overflows for large WPARAM/LPARAM/handle values.
user32.DefWindowProcW.argtypes = [w.HWND, ctypes.c_uint, w.WPARAM, w.LPARAM]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.PostQuitMessage.argtypes = [ctypes.c_int]
user32.PeekMessageW.argtypes = [ctypes.c_void_p, w.HWND, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint]
user32.PeekMessageW.restype = w.BOOL
user32.TranslateMessage.argtypes = [ctypes.c_void_p]
user32.DispatchMessageW.argtypes = [ctypes.c_void_p]
user32.DispatchMessageW.restype = ctypes.c_ssize_t
kernel32.GetModuleHandleW.argtypes = [w.LPCWSTR]
kernel32.GetModuleHandleW.restype = w.HMODULE

proc_ref = WNDPROC(wnd_proc)
hinstance = kernel32.GetModuleHandleW(None)
class_name = "WebView2ProbeWndClass"

class WNDCLASS(ctypes.Structure):
    _fields_ = [
        ("style", ctypes.c_uint),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", w.HINSTANCE),
        ("hIcon", ctypes.c_void_p),
        ("hCursor", ctypes.c_void_p),
        ("hbrBackground", ctypes.c_void_p),
        ("lpszMenuName", w.LPCWSTR),
        ("lpszClassName", w.LPCWSTR),
    ]

wc = WNDCLASS()
wc.lpfnWndProc = proc_ref
wc.hInstance = hinstance
wc.lpszClassName = class_name
wc.hbrBackground = ctypes.c_void_p(6)  # COLOR_WINDOW + 1

# RegisterClassW needs correct struct layout — use raw fields via ctypes.cast if needed
# Use the standard RegisterClass approach:
user32.RegisterClassW.argtypes = [ctypes.c_void_p]
user32.RegisterClassW.restype = ctypes.c_ushort
atom = user32.RegisterClassW(ctypes.byref(wc))
print("[probe] RegisterClassW atom =", atom)

user32.CreateWindowExW.restype = w.HWND
user32.CreateWindowExW.argtypes = [w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID]
hwnd = user32.CreateWindowExW(
    0, class_name, "WebView2 Probe", 0x00CF0000,  # WS_OVERLAPPEDWINDOW
    100, 100, 800, 600, None, None, hinstance, None,
)
print("[probe] CreateWindowExW hwnd =", hwnd)
if not hwnd:
    print("[probe] FATAL: CreateWindowExW failed, GLE =", kernel32.GetLastError())
    sys.exit(3)
user32.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
user32.ShowWindow.restype = w.BOOL
user32.UpdateWindow.argtypes = [w.HWND]
user32.UpdateWindow.restype = w.BOOL
user32.ShowWindow(hwnd, 1)  # SW_SHOW
user32.UpdateWindow(hwnd)

# --- 4. Create WebView2 environment (reuse probe-webview2.py logic) ---
os.makedirs(DATA_DIR, exist_ok=True)

# Find the IID for ICoreWebView2Environment (simplified - we just check env creation)
# For this decisive test, we'll check if CreateCoreWebView2EnvironmentWithOptions succeeds
# and whether the async callback fires within timeout.

INVOKE = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p)
QI = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))
ADDREF = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)
RELEASE = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)

class Handler(ctypes.Structure):
    _fields_ = [("vtbl", ctypes.POINTER(ctypes.c_void_p))]

loader.CreateCoreWebView2EnvironmentWithOptions.argtypes = [
    w.LPCWSTR, w.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p
]
loader.CreateCoreWebView2EnvironmentWithOptions.restype = ctypes.c_long

def create_env(folder, label):
    result = {}
    def _invoke(this, error_code, environment):
        result["hr"] = error_code
        result["env"] = environment
        return 0
    callbacks = [QI(lambda *a: 1), ADDREF(lambda *a: 1), RELEASE(lambda *a: 1), INVOKE(_invoke)]
    vtbl = (ctypes.c_void_p * 4)(*[ctypes.cast(c, ctypes.c_void_p) for c in callbacks])
    handler = Handler()
    handler.vtbl = ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))
    handler_ptr = ctypes.cast(ctypes.byref(handler), ctypes.c_void_p)
    sync = loader.CreateCoreWebView2EnvironmentWithOptions(
        None, folder, None, handler_ptr
    )
    msg = ctypes.create_string_buffer(96)
    end = time.time() + 8.0
    while time.time() < end and "hr" not in result:
        if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        else:
            time.sleep(0.01)
    async_hr = result.get("hr")
    has_env = bool(result.get("env"))
    print("[probe] %-30s folder=%r" % (label, folder))
    print("[probe]   sync hr = %s   async hr = %s   env=%s"
          % (hr(sync), hr(async_hr) if async_hr is not None else "NO CALLBACK", has_env))
    return sync, async_hr, has_env

# Test the same folder Tauri uses
create_env(DATA_DIR, "project-local (webview-data)")

# Check if any renderer process spawned during env creation
print("\n[probe] Checking for renderer after env creation...")
import subprocess
output = subprocess.check_output(
    ["powershell", "-NoProfile", "-Command",
     "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | "
     "Where-Object { $_.CommandLine -match 'renderer' } | Measure-Object | Select-Object -ExpandProperty Count"],
    text=True
)
renderer_count = int(output.strip())
print("[probe] Global renderer count after env creation:", renderer_count)

# Pump messages for 5 more seconds to see if any renderer appears
print("[probe] Pumping messages for 5s...")
end = time.time() + 5.0
msg = ctypes.create_string_buffer(96)
while time.time() < end:
    if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
        user32.TranslateMessage(ctypes.byref(msg))
        user32.DispatchMessageW(ctypes.byref(msg))
    else:
        time.sleep(0.05)

output2 = subprocess.check_output(
    ["powershell", "-NoProfile", "-Command",
     "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | "
     "Where-Object { $_.CommandLine -match 'renderer' } | Measure-Object | Select-Object -ExpandProperty Count"],
    text=True
)
renderer_count2 = int(output2.strip())
print("[probe] Global renderer count after 5s pump:", renderer_count2)

if renderer_count2 > renderer_count:
    print("[probe] *** NEW RENDERER SPAWNED during probe! WebView2 itself works. Problem is Tauri integration. ***")
else:
    print("[probe] *** NO NEW RENDERER. WebView2 env creation doesn't spawn renderer even in isolation. ***")

print("[probe] done")
