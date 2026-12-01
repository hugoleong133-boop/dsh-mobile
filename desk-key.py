# 桌面键盘注入（SendInput）
# 用法:
#   python desk-key.py text "要输入的文字"
#   python desk-key.py key ENTER|BACKSPACE|TAB|ESC|DELETE|LEFT|RIGHT|UP|DOWN|HOME|END|PAGEUP|PAGEDOWN
import ctypes
import sys
from ctypes import wintypes

PUL = ctypes.POINTER(ctypes.c_ulong)

class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", PUL),
    ]

class _INPUTunion(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT)]

class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTunion)]

KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
INPUT_KEYBOARD = 1

VK = {
    "ENTER": 0x0D, "TAB": 0x09, "ESC": 0x1B, "BACKSPACE": 0x08, "DELETE": 0x2E,
    "LEFT": 0x25, "UP": 0x26, "RIGHT": 0x27, "DOWN": 0x28,
    "HOME": 0x24, "END": 0x23, "PAGEUP": 0x21, "PAGEDOWN": 0x22, "SPACE": 0x20,
}

user32 = ctypes.WinDLL("user32", use_last_error=True)


def _send(inp):
    user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


def send_unicode(ch):
    for flags in (KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP):
        inp = INPUT(type=INPUT_KEYBOARD,
                    u=_INPUTunion(ki=KEYBDINPUT(0, ord(ch), flags, 0, None)))
        _send(inp)


def send_key(name):
    vk = VK.get(name.upper())
    if vk is None:
        return
    for flags in (0, KEYEVENTF_KEYUP):
        inp = INPUT(type=INPUT_KEYBOARD,
                    u=_INPUTunion(ki=KEYBDINPUT(vk, 0, flags, 0, None)))
        _send(inp)


def main():
    if len(sys.argv) < 3:
        return 1
    mode = sys.argv[1]
    arg = sys.argv[2]
    if mode == "text":
        for ch in arg:
            if ch == "\n":
                send_key("ENTER")
            elif ch == "\t":
                send_key("TAB")
            else:
                send_unicode(ch)
    elif mode == "key":
        send_key(arg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
