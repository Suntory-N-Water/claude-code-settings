#!/usr/bin/env python3
"""Pattern 4: Fine-grained progress bar with true color gradient"""

import datetime
import json
import os
import subprocess
import sys

if sys.platform == "win32":
    sys.stdout.reconfigure(encoding="utf-8")

data = json.load(sys.stdin)

BLOCKS = "░▏▎▍▌▋▊▉█"
R = "\033[0m"
DIM = "\033[2m"

JST = datetime.timezone(datetime.timedelta(hours=9))


def gradient(pct):
    if pct < 50:
        r = int(pct * 5.1)
        return f"\033[38;2;{r};200;80m"
    else:
        g = int(200 - (pct - 50) * 4)
        return f"\033[38;2;255;{max(g, 0)};60m"


def bar(pct, width=10):
    pct = min(max(pct, 0), 100)
    filled = pct * width / 100
    full = int(filled)
    frac = int((filled - full) * 8)
    b = "█" * full
    if full < width:
        b += BLOCKS[frac]
        b += "░" * (width - full - 1)
    return b


def format_reset(epoch, is_7d=False):
    """Format epoch seconds as reset time in JST."""
    if not epoch:
        return ""
    try:
        dt = datetime.datetime.fromtimestamp(int(epoch), tz=JST)
        label = dt.strftime("%H:%M")
        if is_7d:
            label = f"{dt.year}/{dt.month}/{dt.day} {label}"
        return f"  {DIM}Resets {label} (JST){R}"
    except Exception:
        return ""


def fmt(label, pct, reset_epoch=None, is_7d=False):
    p = round(pct)
    result = f"{label} {gradient(pct)}{bar(pct)} {p}%{R}"
    if reset_epoch:
        result += format_reset(reset_epoch, is_7d=is_7d)
    return result


# ---- Build output ----

model = data.get("model", {}).get("display_name", "Claude")
line1_parts = [model]

workspace = data.get("workspace") or {}
cwd = workspace.get("current_dir") or data.get("cwd", ".")

# originリモートがないリポジトリでは workspace.repo が渡されないため、ディレクトリ名で代替する
repo = (workspace.get("repo") or {}).get("name") or os.path.basename(
    os.path.abspath(workspace.get("project_dir") or cwd)
)
if repo:
    line1_parts.append(repo)

try:
    branch = subprocess.check_output(
        ["git", "-C", cwd, "branch", "--show-current"],
        stderr=subprocess.DEVNULL,
        text=True,
    ).strip()
    if branch:
        line1_parts.append(f"\033[38;2;100;180;255m{branch}{R}")
except Exception:
    pass

ctx = (data.get("context_window") or {}).get("used_percentage")
if ctx is not None:
    line1_parts.append(fmt("ctx", ctx))

line2_parts = []

rate_limits = data.get("rate_limits") or {}
for label, key, is_7d in (("5h", "five_hour", False), ("7d", "seven_day", True)):
    window = rate_limits.get(key) or {}
    used = window.get("used_percentage")
    if used is not None:
        line2_parts.append(fmt(label, used, window.get("resets_at"), is_7d=is_7d))

out = f"{DIM}│{R}".join(f" {p} " for p in line1_parts)
if line2_parts:
    out += "\n" + f"{DIM}│{R}".join(f" {p} " for p in line2_parts)

print(out, end="")
