#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""校验编译产物里确实包含「屏幕方向」功能相关的字符串。

源码里有 ≠ 编译进产物（可能被 target 排除、改了别的文件、用了旧缓存）。
构建时跑这个，缺失就退出 1，避免把缺功能的包发出去。

用法: python3 verify_binary.py <可执行文件路径>
"""
import pathlib
import sys

CHECKS = [
    "屏幕方向",
    "纵向",
    "横向",
    "窗口形状",
    "dshm.mac.orient.v1",
    "portrait",
    "landscape",
    "DSHDesktop",
]


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: verify_binary.py <binary>")
        return 2
    path = pathlib.Path(sys.argv[1])
    if not path.exists():
        print(f"找不到可执行文件: {path}")
        return 2
    data = path.read_bytes()
    print(f"文件: {path}  ({len(data)/1024/1024:.1f} MB)")

    ok = True
    for needle in CHECKS:
        n = data.count(needle.encode("utf-8"))
        flag = "OK " if n > 0 else "MISS"
        print(f"  [{flag}] {needle:22} {n}")
        if n == 0:
            ok = False

    print("RESULT:", "OK" if ok else "MISSING")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
