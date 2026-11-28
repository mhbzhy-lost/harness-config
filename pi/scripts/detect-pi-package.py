#!/usr/bin/env python3
"""探测本机 Pi 包（供 init-pi.sh 版本对齐与 pi-docs 软链复用）。

用法: detect-pi-package.py [PI_PACKAGE_DIR 覆盖目录] [优先匹配的锁定包名]
输出: 找到时打印三行 pkg_root / pkg_name / pkg_version；未找到时无输出（退出码 0）。
探测顺序: 覆盖目录 → which pi realpath 向上找 → npm root -g → Homebrew/ usr/local 全局目录；
非覆盖候选中优先匹配锁定包名，兼容 @earendil-works 与 @mariozechner 两个历史包名。
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

override = sys.argv[1].strip() if len(sys.argv) > 1 else ""
locked = sys.argv[2].strip() if len(sys.argv) > 2 else "@earendil-works/pi-coding-agent"
VALID_NAMES = {"@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"}


def read_pkg(path: Path):
    pkg = path / "package.json"
    if not pkg.is_file():
        return None
    try:
        data = json.loads(pkg.read_text(encoding="utf-8"))
    except Exception:
        return None
    name = data.get("name")
    version = data.get("version")
    if name in VALID_NAMES and isinstance(version, str) and version.strip():
        return name, version
    return None


def ordered_names():
    if locked in VALID_NAMES:
        return [locked] + sorted(VALID_NAMES - {locked})
    return sorted(VALID_NAMES)


def find_from_bin():
    pi_bin = shutil.which("pi")
    if not pi_bin:
        return None
    real = Path(os.path.realpath(pi_bin))
    for parent in real.parents:
        if read_pkg(parent):
            return parent
    return None


def candidates():
    if override:
        yield Path(override).expanduser()
        return
    from_bin = find_from_bin()
    if from_bin:
        yield from_bin
    bases = []
    npm = shutil.which("npm")
    if npm:
        try:
            res = subprocess.run([npm, "root", "-g"], text=True, capture_output=True, timeout=3, check=False)
            if res.returncode == 0 and res.stdout.strip():
                bases.append(Path(res.stdout.strip()))
        except Exception:
            pass
    bases += [Path("/opt/homebrew/lib/node_modules"), Path("/usr/local/lib/node_modules")]
    for base in bases:
        for name in ordered_names():
            yield base / name


for cand in candidates():
    info = read_pkg(cand)
    if info:
        print(os.path.realpath(cand))
        print(info[0])
        print(info[1])
        sys.exit(0)