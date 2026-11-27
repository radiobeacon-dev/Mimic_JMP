"""
Diagnostic probe for the mimic-JMP WebView2 "os error 5" failure.

Calls CreateCoreWebView2EnvironmentWithOptions with several user-data-folder
values and reports the exact async HRESULT, so we can tell whether the
ACCESS_DENIED comes from the folder Tauri forces (app_local_data_dir) or from
WebView2 itself.

Only writes into the project's own target/debug and .workbuddy/tmp folders.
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


def hr(v):
    return "0x%08X" % (v & 0xFFFFFFFF)


# --- 1. find + copy loader next to the exe ----------------------------------
cands = (
    glob.glob(os.path.join(ROOT, "build", "webview2-com-sys", "*", "out", "x64", "WebView2Loader.dll"))
    + glob.glob(os.path.join(ROOT, "build", "webview2-com-sys-*", "out", "x64", "WebView2Loader.dll"))
)
print("[probe] loader candidates:", len(cands))
if not cands:
    print("[probe] FATAL: no WebView2Loader.dll under target/debug/build")
    sys.exit(2)

src = max(cands, key=os.path.getmtime)
dst = os.path.join(EXE_DIR, "WebView2Loader.dll")
shutil.copy2(src, dst)
print("[probe] copied loader ->", dst, os.path.getsize(dst), "bytes")

loader = ctypes.WinDLL(dst)
loader.GetAvailableCoreWebView2BrowserVersionString.argtypes = [w.LPCWSTR, ctypes.POINTER(w.LPWSTR)]
loader.GetAvailableCoreWebView2BrowserVersionString.restype = ctypes.c_long
ver = w.LPWSTR()
h = loader.GetAvailableCoreWebView2BrowserVersionString(None, ctypes.byref(ver))
print("[probe] runtime version hr =", hr(h), "version =", ver.value)

# --- 2. COM apartment (WebView2 requires STA on the calling thread) ---------
ole32 = ctypes.windll.ole32
ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, w.DWORD]
ole32.CoInitializeEx.restype = ctypes.c_long
ci = ole32.CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
print("[probe] CoInitializeEx =", hr(ci))

# --- 3. callback plumbing ---------------------------------------------------
QI = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))
ADDREF = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)
RELEASE = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)
INVOKE = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p)


def _qi(this, riid, ppv):
    return 1


def _addref(this):
    return 1


def _release(this):
    return 1


class Handler(ctypes.Structure):
    _fields_ = [("vtbl", ctypes.POINTER(ctypes.c_void_p))]


loader.CreateCoreWebView2EnvironmentWithOptions.argtypes = [
    w.LPCWSTR, w.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p
]
loader.CreateCoreWebView2EnvironmentWithOptions.restype = ctypes.c_long
user32 = ctypes.windll.user32


def create_env(user_data_folder, label):
    result = {}

    def _invoke(this, error_code, environment):
        result["hr"] = error_code
        result["env"] = environment
        return 0

    callbacks = [QI(_qi), ADDREF(_addref), RELEASE(_release), INVOKE(_invoke)]
    vtbl = (ctypes.c_void_p * 4)(*[ctypes.cast(c, ctypes.c_void_p) for c in callbacks])
    handler = Handler()
    handler.vtbl = ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))
    handler_ptr = ctypes.cast(ctypes.byref(handler), ctypes.c_void_p)

    sync = loader.CreateCoreWebView2EnvironmentWithOptions(
        None, user_data_folder, None, handler_ptr
    )
    msg = ctypes.create_string_buffer(96)
    end = time.time() + 6.0
    while time.time() < end and "hr" not in result:
        if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        else:
            time.sleep(0.01)

    async_hr = result.get("hr")
    has_env = bool(result.get("env"))
    print("[probe] %-28s folder=%r" % (label, user_data_folder))
    print("[probe]   sync hr = %s   async hr = %s   env=%s"
          % (hr(sync), hr(async_hr) if async_hr is not None else "NO CALLBACK", has_env))
    if async_hr == 0x80070005:
        print("[probe]   >>> E_ACCESSDENIED (os error 5) REPRODUCED")
    return sync, async_hr


local = os.environ.get("LOCALAPPDATA", r"C:\Users\radio\AppData\Local")
tauri_dir = os.path.join(local, "com.mimicjmp.app")
project_dir = r"D:\AI_DEV\mimic-JMP\.workbuddy\tmp\wv2data"
os.makedirs(project_dir, exist_ok=True)

create_env(None, "default (no folder)")
create_env(tauri_dir, "Tauri app_local_data_dir")
create_env(project_dir, "project-local folder")
create_env(os.path.join(local, "mimic-jmp", "EBWebView"), "manual EBWebView")

print("[probe] done")
