#!/usr/bin/env bash
# 一键启动：数据库 → 后端 → Gazebo(headless) + Nav2 + bridge → 后端切到 external 执行器。
#   bash scripts/start_all.sh                 # headless
#   GUI=true bash scripts/start_all.sh        # 需要看 Gazebo 画面
#   RVIZ=true bash scripts/start_all.sh       # 打开 RViz (地图 / 代价地图 / 路径 / 相机画面 / 老人真值位姿)
#   BUILD=true bash scripts/start_all.sh      # 重新 colcon build
# 日志在 logs/；每个服务用 setsid 单独进程组启动，stop_all.sh 按进程组整体停止，不会留孤儿进程。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
GUI="${GUI:-false}"
RVIZ="${RVIZ:-false}"
API="${HOME_CARE_URL:-http://127.0.0.1:3000}"
mkdir -p logs
# 中途失败(ERR)或被 Ctrl-C/TERM 打断时: 打印出错行号 + 相关日志尾部, 调用 stop_all.sh 清理残留进程, 再以原非零码退出。
on_err() {
  local code="${ON_ERR_CODE:-$?}"
  local line="${ON_ERR_LINE:-${BASH_LINENO[0]:-?}}"
  unset ON_ERR_CODE ON_ERR_LINE || true
  set +e
  trap - ERR INT TERM
  [ "${code:-0}" -ne 0 ] 2>/dev/null || code=1
  echo >&2
  echo "[start_all] 失败: 退出码 $code, 出错行 ${line}" >&2
  for f in logs/gazebo.log logs/server.log logs/db.log; do
    if [ -f "$f" ]; then
      echo "--- $f 末尾 15 行 ---" >&2
      tail -n 15 "$f" >&2
    fi
  done
  echo "[start_all] 清理残留进程: bash scripts/stop_all.sh" >&2
  bash scripts/stop_all.sh >&2
  exit "$code"
}
fail() {
  echo "$1" >&2
  ON_ERR_CODE="${2:-1}" ON_ERR_LINE="${BASH_LINENO[0]}" on_err
}
trap 'on_err' ERR INT TERM
# 标记: 本脚本启动的所有进程(含 launch 退出后被过继给 init 的 Nav2 节点)都带这个环境变量, stop_all.sh 据此清残留
export LAONAINAI_STACK=1

# 读取 HOME_CARE_API_TOKEN：优先环境变量，其次仓库根目录 .env（与 Next.js 读取 .env 一致），支持 export 前缀/引号/行尾注释。
load_api_token() {
  [ -n "${HOME_CARE_API_TOKEN:-}" ] && return 0
  [ -f "$ROOT/.env" ] || return 0
  local line v
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?HOME_CARE_API_TOKEN[[:space:]]*=' "$ROOT/.env" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  v="${line#*=}"
  v="${v%$'\r'}"
  v="${v#"${v%%[![:space:]]*}"}"
  case "$v" in
    \"*) v="${v#\"}"; v="${v%%\"*}" ;;
    \'*) v="${v#\'}"; v="${v%%\'*}" ;;
    *) v="${v%%#*}"; v="${v%"${v##*[![:space:]]}"}" ;;
  esac
  HOME_CARE_API_TOKEN="$v"
}
load_api_token
# 非空时导出给子进程: Python 桥接(api_client.py)只读环境变量 HOME_CARE_API_TOKEN, 只写进 .env 时也必须生效
[ -n "${HOME_CARE_API_TOKEN:-}" ] && export HOME_CARE_API_TOKEN
# HOME_CARE_API_TOKEN 非空时所有受保护接口都附带 x-api-key；为空则保持无令牌请求不变。
curl_auth=()
[ -n "${HOME_CARE_API_TOKEN:-}" ] && curl_auth=(-H "x-api-key: $HOME_CARE_API_TOKEN")

set +u; source scripts/env.sh; set -u
python3 -c 'import numpy; from PIL import Image' 2>/dev/null || fail "缺少模型生成依赖，请安装: sudo apt install python3-numpy python3-pil"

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
grep -q PG_READY logs/db.log || fail "数据库启动失败，见 logs/db.log"

echo "[2/4] 后端 (Next.js) ..."
setsid npx next start -H 127.0.0.1 > logs/server.log 2>&1 &
echo $! > logs/server.pid
for _ in $(seq 1 90); do curl -sf "${curl_auth[@]+"${curl_auth[@]}"}" "$API/api/health" > /dev/null 2>&1 && break; sleep 1; done
curl -sf "${curl_auth[@]+"${curl_auth[@]}"}" "$API/api/health" > /dev/null || fail "后端启动失败，见 logs/server.log"

# 可动老人: 保留官方 31 骨骼/动画，启动时做一次 Loop 细分并同步插值蒙皮权重。
# walk.dae 是生成物(.gitignore 忽略)，源码与 install share 均生成；贴图和生成器随仓库分发。
gazebo_dae="/usr/share/gazebo-11/media/models/walk.dae"
actor_source_dir="home_care_ws/src/home_care_gazebo/models/elder_actor"
actor_model_dirs=("$actor_source_dir")
gazebo_prefix="$(ros2 pkg prefix home_care_gazebo 2>/dev/null || true)"
if [ -n "$gazebo_prefix" ] && [ -d "$gazebo_prefix/share/home_care_gazebo/models" ]; then
  actor_model_dirs+=("$gazebo_prefix/share/home_care_gazebo/models/elder_actor")
fi
[ -f "$gazebo_dae" ] || fail "缺少 Gazebo 官方骨骼动画 $gazebo_dae (请确认已安装 gazebo11)"
for d in "${actor_model_dirs[@]}"; do
  mkdir -p "$d"
  if [ "$d" != "$actor_source_dir" ]; then
    cp "$actor_source_dir/model.config" "$actor_source_dir/model.sdf" "$d/"
    mkdir -p "$d/materials"
    cp -a "$actor_source_dir/materials/." "$d/materials/"
  fi
  if [ ! -f "$d/walk.dae" ] || ! grep -q 'walk_skin_image' "$d/walk.dae" \
      || [ "$gazebo_dae" -nt "$d/walk.dae" ] || [ tools/refine_actor.py -nt "$d/walk.dae" ] \
      || [ tools/visual_models/subdivision.py -nt "$d/walk.dae" ]; then
    python3 tools/refine_actor.py "$gazebo_dae" "$d/walk.dae" || fail "老人网格细分/骨骼绑定校验失败: $d/walk.dae"
    echo "已生成精细骨骼动画: $d/walk.dae"
  else
    python3 tools/refine_actor.py --check "$gazebo_dae" "$d/walk.dae" > /dev/null || fail "已有老人骨骼动画校验失败: $d/walk.dae (删除后可重新生成)"
  fi
done

echo "[3/4] Gazebo + Nav2 + bridge (gui=$GUI rviz=$RVIZ) ..."
setsid ros2 launch home_care_gazebo home_sim.launch.py gui:="$GUI" rviz:="$RVIZ" api_base:="$API" > logs/gazebo.log 2>&1 &
echo $! > logs/gazebo.pid

echo "[4/4] 等待节点就绪后把后端切到 external 执行器 ..."
# --no-daemon：避免用到别的 shell 启动的、发现环境不一致的 ros2 daemon
bridge_up=0
for _ in $(seq 1 45); do
  if timeout 15 ros2 node list --no-daemon 2>/dev/null | grep -q "/home_care_bridge"; then bridge_up=1; break; fi
  sleep 2
done
if ! pgrep -x gzserver > /dev/null; then
  fail "gzserver 没有运行，launch 可能失败。"
fi
if [ "$bridge_up" != 1 ]; then
  fail "bridge 节点在 90 s 内没有出现。"
fi
mode_resp="$(curl -fsS -X POST "$API/api/robot/mode" -H 'content-type: application/json' "${curl_auth[@]+"${curl_auth[@]}"}" -d '{"mode":"external"}' 2>&1)" || {
  fail "切换 external 执行器失败 (HTTP 错误): $mode_resp
  提示: 若后端设置了 HOME_CARE_API_TOKEN，请确保本 shell 或 .env 中令牌一致。"
}
mode_flat="$(printf '%s' "$mode_resp" | tr -d '[:space:]')"
case "$mode_flat" in
  *'"ok":true'*) ;;
  *) fail "切换 external 执行器失败: $mode_resp" ;;
esac
state_resp="$(curl -fsS "${curl_auth[@]+"${curl_auth[@]}"}" "$API/api/state" 2>&1)" || {
  fail "读取 /api/state 失败: $state_resp"
}
state_flat="$(printf '%s' "$state_resp" | tr -d '[:space:]')"
case "$state_flat" in
  *'"navMode":"external"'*) ;;
  *) fail "后端 navMode 未切换到 external: $state_resp" ;;
esac
echo "执行器模式响应: $mode_resp"
# 启动成功: 撤掉失败清理 trap, 之后退出不再停服务
trap - ERR INT TERM
echo
echo "完成。"
echo "  状态:  bash scripts/status.sh"
demo_auth=""
[ -n "${HOME_CARE_API_TOKEN:-}" ] && demo_auth=" -H 'x-api-key: <HOME_CARE_API_TOKEN>'"
echo "  演示:  curl -s -X POST $API/api/voice -H 'content-type: application/json' -d '{\"text\":\"帮我拿遥控器\"}'"
echo "  停止:  bash scripts/stop_all.sh"
