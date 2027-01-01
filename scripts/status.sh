#!/usr/bin/env bash
# 查看三个服务的运行状态、端口占用、ROS 节点与后端总览。
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
set +u; source scripts/env.sh; set +e
API="${HOME_CARE_URL:-http://127.0.0.1:3000}"

show() {
  local name="$1"
  if [ -f "logs/$name.pid" ] && kill -0 "$(cat logs/$name.pid)" 2>/dev/null; then
    echo "  $name: 运行中 (pid $(cat logs/$name.pid))"
  else
    echo "  $name: 未运行"
  fi
}
echo "--- 服务:"
show db; show server; show gazebo

echo "--- 端口:"
for p in 5432 3000 11345; do
  if ss -ltn 2>/dev/null | grep -qE ":$p[[:space:]]"; then echo "  :$p 监听中"; else echo "  :$p 空闲"; fi
done

echo "--- 后端:"
if curl -sf "$API/api/health" > /dev/null 2>&1; then
  echo "  $API/api/health OK"
  curl -s "$API/api/state" | head -c 600; echo
else
  echo "  后端不可达"
fi

echo "--- ROS 节点 (--no-daemon，避免受其它 shell 启动的 daemon 影响):"
timeout 20 ros2 node list --no-daemon 2>/dev/null | sort | grep -v transform_listener | sed 's/^/  /'
[ "${PIPESTATUS[0]}" != 0 ] && echo "  (ros2 不可用或无节点)"
