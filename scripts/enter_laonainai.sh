#!/usr/bin/env bash
# 打开一个"干净环境"的交互终端：不继承当前 shell 的 ROS / Gazebo 变量，只加载 scripts/env.sh。
# 做法仿照 ~/env_profiles/enter_*.sh，但不改动那个目录。
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec env -i \
  HOME="$HOME" USER="$USER" LOGNAME="$USER" \
  TERM="${TERM:-xterm-256color}" COLORTERM="${COLORTERM:-truecolor}" \
  DISPLAY="${DISPLAY:-:0}" XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-}" \
  LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8 \
  PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  LAONAINAI_ROOT="$ROOT" \
  bash --noprofile --rcfile "$ROOT/scripts/rc_interactive.sh" -i
