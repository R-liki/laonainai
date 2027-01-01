#!/usr/bin/env bash
# 一键启动：数据库 → 后端 → Gazebo(headless) + Nav2 + bridge → 后端切到 external 执行器。
#   bash scripts/start_all.sh                 # headless
#   GUI=true bash scripts/start_all.sh        # 需要看 Gazebo 画面
#   RVIZ=true bash scripts/start_all.sh       # 打开 RViz (地图 / 代价地图 / 路径 / 相机画面 / 老人真值位姿)
#   BUILD=true bash scripts/start_all.sh      # 重新 colcon build
#   FULL=true bash scripts/start_all.sh       # 一键全栈: 再带上手环数据源(假数据)与语音节点(文本注入 + 假 TTS), 见 home_care_ws/src/home_care_bringup/README.md
#   FULL=true BAND_SOURCE=bleak BAND_ADDRESS=XX:XX:XX:XX:XX:XX bash scripts/start_all.sh   # 全栈 + 真手环
# 日志在 logs/；每个服务用 setsid 单独进程组启动，stop_all.sh 按进程组整体停止，不会留孤儿进程。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
GUI="${GUI:-false}"
RVIZ="${RVIZ:-false}"
API="${HOME_CARE_URL:-http://127.0.0.1:3000}"
mkdir -p logs
# 标记: 本脚本启动的所有进程(含 launch 退出后被过继给 init 的 Nav2 节点)都带这个环境变量, stop_all.sh 据此清残留
export LAONAINAI_STACK=1

set +u; source scripts/env.sh; set -u

for p in 5432 3000 11345; do
  if ss -ltn 2>/dev/null | grep -qE ":$p[[:space:]]"; then
    echo "端口 $p 已被占用。先运行: bash scripts/stop_all.sh（若是别的程序占着，请自行处理）" >&2
    exit 1
  fi
done

[ -d node_modules ] || npm install
[ -d .next ] || npm run build
if [ "${BUILD:-false}" = true ] || [ ! -f home_care_ws/install/setup.bash ]; then
  (cd home_care_ws && colcon build --symlink-install)
  set +u; source scripts/env.sh; set -u
fi

echo "[1/4] 内嵌 PostgreSQL ..."
setsid node scripts/start_db.mjs > logs/db.log 2>&1 &
echo $! > logs/db.pid
for _ in $(seq 1 40); do grep -q PG_READY logs/db.log 2>/dev/null && break; sleep 1; done
grep -q PG_READY logs/db.log || { echo "数据库启动失败，见 logs/db.log" >&2; exit 1; }

echo "[2/4] 后端 (Next.js) ..."
setsid npx next start -H 127.0.0.1 > logs/server.log 2>&1 &
echo $! > logs/server.pid
for _ in $(seq 1 90); do curl -sf "$API/api/health" > /dev/null 2>&1 && break; sleep 1; done
curl -sf "$API/api/health" > /dev/null || { echo "后端启动失败，见 logs/server.log" >&2; exit 1; }

echo "[3/4] Gazebo + Nav2 + bridge (gui=$GUI rviz=$RVIZ full=${FULL:-false}) ..."
if [ "${FULL:-false}" = true ]; then
  # 一键全栈(联调 / 演示用): home_care_bringup = home_sim + 手环数据源 + 语音节点(参数原样透传)
  extra=()
  [ -n "${BAND_ADDRESS:-}" ] && extra+=("address:=$BAND_ADDRESS")
  setsid ros2 launch home_care_bringup home_care_full.launch.py gui:="$GUI" rviz:="$RVIZ" api_base:="$API" \
    band:="${BAND_SOURCE:-fake}" voice:="${VOICE:-true}" ${extra[@]+"${extra[@]}"} > logs/gazebo.log 2>&1 &
else
  setsid ros2 launch home_care_gazebo home_sim.launch.py gui:="$GUI" rviz:="$RVIZ" api_base:="$API" > logs/gazebo.log 2>&1 &
fi
echo $! > logs/gazebo.pid

echo "[4/4] 等待节点就绪后把后端切到 external 执行器 ..."
# --no-daemon：避免用到别的 shell 启动的、发现环境不一致的 ros2 daemon
bridge_up=0
for _ in $(seq 1 45); do
  if timeout 15 ros2 node list --no-daemon 2>/dev/null | grep -q "/home_care_bridge"; then bridge_up=1; break; fi
  sleep 2
done
if ! pgrep -x gzserver > /dev/null; then
  echo "gzserver 没有运行，launch 可能失败。最近日志:" >&2; tail -n 15 logs/gazebo.log >&2; exit 1
fi
if [ "$bridge_up" != 1 ]; then
  echo "bridge 节点在 90 s 内没有出现。最近日志:" >&2; tail -n 15 logs/gazebo.log >&2; exit 1
fi
curl -s -X POST "$API/api/robot/mode" -H 'content-type: application/json' -d '{"mode":"external"}' > /dev/null
echo
echo "完成。"
echo "  状态:  bash scripts/status.sh"
echo "  演示:  curl -s -X POST $API/api/voice -H 'content-type: application/json' -d '{\"text\":\"帮我拿遥控器\"}'"
echo "  停止:  bash scripts/stop_all.sh"
