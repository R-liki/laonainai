#!/usr/bin/env bash
# 一键启动：数据库 → 后端 → Gazebo(headless) + Nav2 + bridge → 后端切到 external 执行器。
#   bash scripts/start_all.sh                 # headless
#   GUI=true bash scripts/start_all.sh        # 需要看 Gazebo 画面(要 DISPLAY)
#   RVIZ=true bash scripts/start_all.sh       # 打开 RViz (地图 / 代价地图 / 路径 / 相机画面 / 老人真值位姿)(要 DISPLAY)
#   BUILD=true bash scripts/start_all.sh      # 重新 colcon build
#   FULL=true bash scripts/start_all.sh       # 一键全栈: 再带上手环数据源(假数据)与语音节点(文本注入 + 假 TTS), 见 home_care_ws/src/home_care_bringup/README.md
#   FULL=true BAND_SOURCE=bleak BAND_ADDRESS=XX:XX:XX:XX:XX:XX bash scripts/start_all.sh   # 全栈 + 真手环
#   REQUIRE_CAMERA=1 bash scripts/start_all.sh # 没有 DISPLAY 且没装 xvfb 时直接退出 1(默认只警告: 相机不出帧, 取物视觉不可用)
# 显示: 没有 DISPLAY 时 GUI / RVIZ 直接报错退出(gzclient / RViz 需要 X); headless 模式装了 xvfb-run 就自动用虚拟屏幕(相机能出帧)，
#       没装只警告。FULL=true 时等手环 / 语音节点也起来、launch 没崩才切 external(它们在 launch 22 s 后才起，桥出现 ≠ 全栈就绪)。
# 日志在 logs/；每个服务用 setsid 单独进程组启动，stop_all.sh 按进程组整体停止，不会留孤儿进程。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
GUI="${GUI:-false}"
RVIZ="${RVIZ:-false}"
FULL="${FULL:-false}"
API="${HOME_CARE_URL:-http://127.0.0.1:3000}"
XVFB_SCREEN="-screen 0 1280x1024x24"  # xvfb 虚拟屏幕尺寸(Xvfb 的默认值; 相机分辨率由相机参数决定，与它无关)
mkdir -p logs
# 标记: 本脚本启动的所有进程(含 launch 退出后被过继给 init 的 Nav2 节点)都带这个环境变量, stop_all.sh 据此清残留
export LAONAINAI_STACK=1

# ---- 可单独测试的函数(test_scripts_static.py 按本行与"结束"标记之间的内容抽出来 source; 改名要同步) ----
# 手环 / 语音节点延后启动的秒数: 唯一来源是 bringup launch 文件里的 NODE_DELAY_S; 读不到(改名 / 换写法)用 22 兜底, 宁可多等也别早判
node_delay_s() {
  local v
  v="$(grep -oE '^NODE_DELAY_S[[:space:]]*=[[:space:]]*[0-9]+([.][0-9]+)?' "$ROOT/home_care_ws/src/home_care_bringup/launch/home_care_full.launch.py" 2>/dev/null | tail -n 1 | grep -oE '[0-9]+([.][0-9]+)?$' || true)"
  v="${v%%.*}"
  echo "${v:-22}"
}

# 显示方案: 结果放进 DISPLAY_MODE(none | xvfb)。要报错时把说明打到 stderr 并返回 1。
display_plan() {
  DISPLAY_MODE=none
  if [ -n "${DISPLAY:-}" ]; then return 0; fi
  if [ "$GUI" = true ] || [ "$RVIZ" = true ]; then
    echo "GUI=true / RVIZ=true 需要图形界面，但当前没有 DISPLAY（gzclient / RViz 需要 X）。" >&2
    echo "  有桌面：在图形会话的终端里运行；远程 SSH：ssh -X 转发或 export DISPLAY=:0；或去掉 GUI / RVIZ 用 headless 模式。" >&2
    return 1
  fi
  if command -v xvfb-run > /dev/null 2>&1; then
    DISPLAY_MODE=xvfb
    echo "未检测到 DISPLAY，已用 xvfb 虚拟屏幕（相机可出帧）。"
    return 0
  fi
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!" >&2
  echo "! 警告: 没有 DISPLAY 且未安装 xvfb：相机不会出帧（取物视觉不可用）。" >&2
  echo "!        sudo apt install xvfb 或设 DISPLAY（例: export DISPLAY=:0）后重新运行。" >&2
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!" >&2
  if [ "${REQUIRE_CAMERA:-0}" = 1 ]; then
    echo "REQUIRE_CAMERA=1：要求相机能出帧，退出。" >&2
    return 1
  fi
  return 0
}

# launch 进程(logs/gazebo.pid 记的 setsid 起的进程，是组长)是否还活着: launch 一崩(例如延后启动时条件求值出错)它先退出, gzserver 等随后被带走
launch_alive() {
  local pid
  [ -f "$ROOT/logs/gazebo.pid" ] || return 1
  pid="$(cat "$ROOT/logs/gazebo.pid" 2>/dev/null)" || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$pid" 2>/dev/null)" in Z*|'') return 1 ;; esac   # 僵尸(还没被回收) = 已经退出
  return 0
}

# Gazebo 这一段失败: 打印 launch 日志尾部再退出 1(真正的原因在日志里)
fail_gazebo() {
  echo "$1 最近日志:" >&2
  tail -n 25 "$ROOT/logs/gazebo.log" >&2 2>/dev/null || true
  exit 1
}
# ---- 可单独测试的函数结束 ----

set +u; source scripts/env.sh; set -u

for p in 5432 3000 11345; do
  if grep -qE ":${p}[[:space:]]" <<< "$(ss -ltn 2>/dev/null)"; then
    echo "端口 $p 已被占用。先运行: bash scripts/stop_all.sh（若是别的程序占着，请自行处理）" >&2
    exit 1
  fi
done

# 显示方案要在起任何服务之前定下来: GUI / RVIZ 没有 DISPLAY 就别白等数据库 / 后端
if ! display_plan; then exit 1; fi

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

echo "[3/4] Gazebo + Nav2 + bridge (gui=$GUI rviz=$RVIZ full=$FULL) ..."
if [ "$FULL" = true ]; then
  # 一键全栈(联调 / 演示用): home_care_bringup = home_sim + 手环数据源 + 语音节点(参数原样透传)
  extra=()
  [ -n "${BAND_ADDRESS:-}" ] && extra+=("address:=$BAND_ADDRESS")
  launch_cmd=(ros2 launch home_care_bringup home_care_full.launch.py gui:="$GUI" rviz:="$RVIZ" api_base:="$API" \
    band:="${BAND_SOURCE:-fake}" voice:="${VOICE:-true}" ${extra[@]+"${extra[@]}"})
else
  launch_cmd=(ros2 launch home_care_gazebo home_sim.launch.py gui:="$GUI" rviz:="$RVIZ" api_base:="$API")
fi
if [ "$DISPLAY_MODE" = xvfb ]; then launch_cmd=(xvfb-run -a -s "$XVFB_SCREEN" "${launch_cmd[@]}"); fi
setsid "${launch_cmd[@]}" > logs/gazebo.log 2>&1 &
echo $! > logs/gazebo.pid

echo "[4/4] 等待节点就绪后把后端切到 external 执行器 ..."
# --no-daemon：避免用到别的 shell 启动的、发现环境不一致的 ros2 daemon
bridge_up=0
for _ in $(seq 1 45); do
  # 启动即崩(包没装 / world 写错 / band:= 的值不在 choices 里 ...)时 launch 很快退出: 每轮先看它还活着没, 不白等到 90 s
  launch_alive || break
  # 先把输出接住再 grep: grep -q 匹配后立刻退出, 上游吃 SIGPIPE 时管道在 pipefail 下算失败, 直接接管道会有竞态
  nodes="$(timeout 15 ros2 node list --no-daemon 2>/dev/null || true)"
  if grep -q "/home_care_bridge" <<< "$nodes"; then bridge_up=1; break; fi
  sleep 2
done
# launch 进程活着: 桥出现之后 launch 崩掉(gzserver 随之被带走)的情况在这里抓得到
launch_alive || fail_gazebo "launch 进程已经退出（bridge 查询结束后不在运行）。"
if ! pgrep -x gzserver > /dev/null; then
  fail_gazebo "gzserver 没有运行，launch 可能失败。"
fi
if [ "$bridge_up" != 1 ]; then
  fail_gazebo "bridge 节点在 90 s 内没有出现。"
fi
if [ "$FULL" = true ]; then
  delay="$(node_delay_s)"
  settle=$(( delay + 5 ))
  echo "  FULL=true: 手环 / 语音节点在 launch $delay s 后才起（桥出现 ≠ 全栈就绪），再等 $settle s 后复查 ..."
  for ((i = 0; i < settle; i++)); do launch_alive || break; sleep 1; done
  launch_alive || fail_gazebo "launch 进程在延后启动手环 / 语音节点时退出了。"
  pgrep -x gzserver > /dev/null || fail_gazebo "gzserver 在延后启动手环 / 语音节点后没有在运行。"
  # 要出现的节点: 手环节点 /home_care_band、语音节点 /home_care_voice(BAND_SOURCE=none / VOICE=false 时本来就不起, 不等它们)
  required=()
  # BAND_SOURCE 是 band:= 的值, 有 choices 校验, 不在 fake|bleak|none 里 launch 启动即报错, 这里只需认 none
  if [ "${BAND_SOURCE:-fake}" != none ]; then required+=(/home_care_band); fi
  # voice 的真假要与 launch 一致(home_care_full.launch.py 用 IfCondition, Humble 先 strip().lower(): false / 0 / False 都算不启),
  # 只按字面量 != false 比的话 VOICE=0 这类取值会死等一个本来就不起的 /home_care_voice
  case "$(tr -d '[:space:]' <<< "${VOICE:-true}" | tr '[:upper:]' '[:lower:]')" in false|0) ;; *) required+=(/home_care_voice) ;; esac
  missing=("${required[@]+"${required[@]}"}")
  for _ in $(seq 1 10); do
    if [ "${#missing[@]}" = 0 ]; then break; fi
    launch_alive || fail_gazebo "launch 进程在等手环 / 语音节点时退出了。"
    live="$(timeout 15 ros2 node list --no-daemon 2>/dev/null || true)"
    missing=()
    for n in "${required[@]+"${required[@]}"}"; do grep -qx "$n" <<< "$live" || missing+=("$n"); done
    if [ "${#missing[@]}" = 0 ]; then break; fi
    sleep 3
  done
  if [ "${#missing[@]}" != 0 ]; then fail_gazebo "手环 / 语音节点(${missing[*]})在 launch $delay s 后没有出现。"; fi
fi
curl -s -X POST "$API/api/robot/mode" -H 'content-type: application/json' -d '{"mode":"external"}' > /dev/null
echo
echo "完成。"
echo "  状态:  bash scripts/status.sh"
echo "  演示:  curl -s -X POST $API/api/voice -H 'content-type: application/json' -d '{\"text\":\"帮我拿遥控器\"}'"
echo "  停止:  bash scripts/stop_all.sh"
