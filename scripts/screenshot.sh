#!/usr/bin/env bash
# 截图: 默认抓整个屏幕(:0), 也可指定窗口标题关键字(配合 xdotool 搜索)。
#   bash scripts/screenshot.sh docs/evidence/shot_gazebo.png          # 全屏
#   bash scripts/screenshot.sh docs/evidence/shot_gazebo.png Gazebo    # 标题含 Gazebo 的窗口
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$1"; TITLE="${2:-}"
export DISPLAY="${DISPLAY:-:0}"
mkdir -p "$(dirname "$ROOT/$OUT")"
if [ -n "$TITLE" ]; then
  WID="$(xdotool search --name "$TITLE" 2>/dev/null | tail -1 || true)"
  if [ -z "$WID" ]; then echo "找不到标题含 \"$TITLE\" 的窗口，改抓全屏" >&2; else
    xdotool windowactivate --sync "$WID" 2>/dev/null || true; sleep 1
    import -window "$WID" "$ROOT/$OUT" 2>/dev/null || scrot -u "$ROOT/$OUT"
    echo "窗口截图 -> $ROOT/$OUT"; exit 0
  fi
fi
scrot -o "$ROOT/$OUT"
echo "全屏截图 -> $ROOT/$OUT"
