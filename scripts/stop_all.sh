#!/usr/bin/env bash
# 统一停止 start_all.sh 启动的三个服务。按进程组整体停止（setsid），不留孤儿进程；
# 只碰本仓库启动的进程，不动其它程序。
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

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

# 顺序：ROS launch → 后端 → 数据库
stop_group gazebo 12
stop_group server 6
stop_group db 6

# 兜底：带 LAONAINAI_STACK 标记的进程（start_all.sh 注入环境，子进程都会继承），例如 launch 退出后被过继给 init 的
# Nav2 lifecycle_manager；再加按命令行的旧模式（覆盖没有标记的旧残留）。只碰本仓库启动的进程。
leftovers="$(pgrep -f "ros2 launch home_care_gazebo|home_care_bridge/lib/home_care_bridge/|scripts/start_db.mjs" || true)"
for d in /proc/[0-9]*; do
  pid="${d#/proc/}"; [ "$pid" = "$$" ] && continue
  grep -zqx "LAONAINAI_STACK=1" "$d/environ" 2>/dev/null && leftovers="$leftovers $pid"
done
leftovers="$(echo $leftovers | tr ' ' '\n' | sort -u | tr '\n' ' ')"
if [ -n "${leftovers// /}" ]; then
  echo "发现残留进程，发送 TERM:$leftovers"
  kill -TERM $leftovers 2>/dev/null || true
  sleep 3
  for pid in $leftovers; do kill -0 "$pid" 2>/dev/null && { echo "  $pid 不响应 TERM，发送 KILL"; kill -KILL "$pid" 2>/dev/null || true; }; done
fi

echo "--- 端口检查:"
busy=0
for p in 5432 3000 11345; do
  if ss -ltn 2>/dev/null | grep -qE ":$p[[:space:]]"; then echo "  :$p 仍被占用"; busy=1; else echo "  :$p 空闲"; fi
done
[ "$busy" = 0 ] && echo "全部已停止。" || echo "仍有端口被占用，请用 ss -ltnp 查看。"
