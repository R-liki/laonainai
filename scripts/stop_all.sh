#!/usr/bin/env bash
# 统一停止 start_all.sh 启动的三个服务。按进程组整体停止（setsid），不留孤儿进程；
# 只碰本仓库启动的进程，不动其它程序。
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

stop_group() {
  local name="$1" sig_wait="${2:-8}"
  local f="logs/$name.pid"
  [ -f "$f" ] || { echo "$name: 无 pid 文件，跳过"; return 0; }
  local pid pgid
  pid="$(cat "$f")"
  if ! kill -0 "$pid" 2>/dev/null; then
    # 进程本身没了，但同组可能还有孤儿（例如 launch 退出后 Nav2 节点被过继给 init）
    pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
    rm -f "$f"
    echo "$name: 已不在运行"
    return 0
  fi
  pgid="$(ps -o pgid= -p "$pid" | tr -d ' ')"
  kill -INT -- "-$pgid" 2>/dev/null || true
  for _ in $(seq 1 "$sig_wait"); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  kill -0 "$pid" 2>/dev/null && { kill -TERM -- "-$pgid" 2>/dev/null || true; sleep 4; }
  kill -0 "$pid" 2>/dev/null && { kill -KILL -- "-$pgid" 2>/dev/null || true; sleep 1; }
  rm -f "$f"
  echo "$name: 已停止"
}

# ---- 可单独测试的函数(test_scripts_static.py 按本行与"结束"标记之间的内容抽出来 source; 改名要同步) ----
# 兜底扫描: 挑出该清理的残留进程, 每行一个 pid。只认两类, 不按命令行里的关键字做模式匹配
# (旧写法按命令行模式串找进程, 会把 tail -f / 编辑器打开这些文件的进程、以及命令行里带着这些字样的父 shell 一起杀掉):
#   (a) 环境里带 LAONAINAI_STACK=1 的进程(start_all.sh 注入, 子进程都继承, 例如 launch 退出后被过继给 init 的 Nav2 节点);
#   (b) 命令行里"可执行文件"精确属于本仓库的进程: ros2 launch home_care_* ...、<仓库>/home_care_ws/install/*/lib/*/*、node <仓库>/scripts/start_db.mjs。
# 自己($$)、自己的进程组、父进程链(用户 source 过 start_all.sh 时父 shell 也带标记)和 PID 1 不碰。
# PROC 可换成假的 /proc 目录供单测; ROOT 由脚本开头设置。
# /proc/<pid>/stat 去掉 "pid (comm)" 之后的第 N 个字段(1=state, 2=ppid, 3=pgrp); comm 可能带空格和括号, 所以截到最后一个 ')' 之后
stat_field() {
  sed 's/^.*) //' "$1" 2>/dev/null | cut -d' ' -f"$2"
}

collect_leftovers() {
  local proc="${PROC:-/proc}" self="$$" self_pgid ancestors pid ppid d
  self_pgid="$(stat_field "/proc/$$/stat" 3)"   # 自己的进程组: 读真实 /proc
  # 父进程链: 从自己的 ppid 一路往上(到 PID 1 / 0 或读不到为止), 最多走 64 层防环
  ancestors=" $self "
  pid="$self"
  for _ in $(seq 1 64); do
    ppid="$(stat_field "$proc/$pid/stat" 2)"
    case "$ppid" in ''|0|1) break ;; esac
    ancestors="$ancestors$ppid "
    pid="$ppid"
  done
  for d in "$proc"/[0-9]*; do
    pid="${d##*/}"
    case "$ancestors" in *" $pid "*) continue ;; esac   # 自己与父进程链
    [ "$pid" = 1 ] && continue                           # 永不碰 PID 1
    [ -n "$self_pgid" ] && [ "$(stat_field "$d/stat" 3)" = "$self_pgid" ] && continue   # 自己的进程组
    if grep -zqx "LAONAINAI_STACK=1" "$d/environ" 2>/dev/null; then echo "$pid"; continue; fi
    repo_process "$d" "$pid" "$ROOT" && echo "$pid"
  done
}

# 进程的命令行是否"精确属于本仓库": 只看可执行文件(argv[0])与它紧跟的位置参数, 不看参数里有没有关键字。
#   ros2 launch home_care_* ...      argv[0] 以 ros2 结尾、argv[1] = launch、argv[2] 以 home_care_ 开头;
#                                    /usr/bin/ros2 是带 shebang 的脚本, 真机上 ps 里显示为 "python3 /opt/ros/humble/bin/ros2 launch ...", 脚本路径在 argv[1]
#   <仓库>/home_care_ws/install/*/lib/*/*   launch / ros2 run 起的本仓库节点(bridge、arm_server、band ...), 绝对路径前缀精确匹配;
#                                    它们是 python 脚本, /proc 里是 python3 <install>/..., 路径在 argv[1]
#   node <仓库>/scripts/start_db.mjs  start_all.sh 里写的是相对路径, 用进程的 cwd(readlink /proc/<pid>/cwd)拼出绝对路径再比
repo_process() {  # $1 = /proc/<pid>  $2 = pid  $3 = 仓库根
  local d="$1" pid="$2" root="$3" cwd path i n
  local -a argv=()
  # 扫描中途进程退出时 /proc 条目会消失, 这类报错静默掉(按"不匹配"处理)
  { mapfile -d '' -t argv < "$d/cmdline"; } 2>/dev/null || true
  n="${#argv[@]}"
  [ "$n" -ge 1 ] || return 1
  i=-1
  case "${argv[0]}" in
    *ros2) i=1 ;;                              # argv[0] 就是 ros2
    *python*) case "${argv[1]:-}" in *ros2) i=2 ;; esac ;;   # 经 python shebang 执行: argv[1] 是 ros2 脚本
  esac
  if [ "$i" -ge 1 ]; then
    [ "${argv[$i]:-}" = launch ] || return 1
    case "${argv[$((i + 1))]:-}" in home_care_*) return 0 ;; esac
    return 1
  fi
  path="${argv[0]}"
  # 经解释器 shebang 执行的脚本: 内核把解释器放在 argv[0], 脚本 / 可执行文件在 argv[1]。本工作区的可执行文件全是 Python
  # console_scripts(各包 setup.py 的 entry_points), launch / ros2 run 起的节点在 /proc 里是 python3 <install>/.../exe ...
  # 所以 install 路径要对 argv[1] 比(只比 argv[0] 的话这类节点永远匹配不上, 没有环境标记的残留会漏杀)
  case "$path" in *python*) [ "$n" -ge 2 ] && path="${argv[1]}" || return 1 ;; esac
  case "$path" in
    "$root"/home_care_ws/install/*/lib/*/*) return 0 ;;
    */node|node)
      [ "$n" -ge 2 ] || return 1
      cwd="$(readlink "$d/cwd" 2>/dev/null)"
      [ -n "$cwd" ] || return 1
      case "${argv[1]:-}" in /*) path="${argv[1]}" ;; *) path="$cwd/${argv[1]}" ;; esac
      [ "$path" = "$root/scripts/start_db.mjs" ] && return 0
      return 1 ;;
    *) return 1 ;;
  esac
}
# ---- 可单独测试的函数结束 ----

# 顺序：ROS launch → 后端 → 数据库
stop_group gazebo 12
stop_group server 6
stop_group db 6

# 兜底：带 LAONAINAI_STACK 标记的进程（start_all.sh 注入环境，子进程都会继承），例如 launch 退出后被过继给 init 的
# Nav2 lifecycle_manager；再加命令行可执行路径精确属于本仓库的进程（覆盖没有标记的旧残留）。只碰本仓库启动的进程。
leftovers="$(collect_leftovers | sort -u | tr '\n' ' ')"
if [ -n "${leftovers// /}" ]; then
  echo "发现残留进程，发送 TERM:$leftovers"
  kill -TERM $leftovers 2>/dev/null || true
  sleep 3
  for pid in $leftovers; do kill -0 "$pid" 2>/dev/null && { echo "  $pid 不响应 TERM，发送 KILL"; kill -KILL "$pid" 2>/dev/null || true; }; done
fi

echo "--- 端口检查:"
busy=0
for p in 5432 3000 11345; do
  if grep -qE ":${p}[[:space:]]" <<< "$(ss -ltn 2>/dev/null)"; then echo "  :$p 仍被占用"; busy=1; else echo "  :$p 空闲"; fi
done
[ "$busy" = 0 ] && echo "全部已停止。" || echo "仍有端口被占用，请用 ss -ltnp 查看。"
