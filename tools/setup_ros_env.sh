#!/usr/bin/env bash
# 一键安装 ROS 2 Humble + Gazebo Classic 11 + Nav2 + ros2_control(RoboStack, 不要求 Ubuntu 22.04, 不需要 root)。
#   bash tools/setup_ros_env.sh            # 默认装到 ~/home_care_ros, 约 10 GB
#   source ~/home_care_ros/env.sh
# 无显示器机器还需要虚拟屏幕: sudo apt-get install -y xvfb libgl1-mesa-dri libgl1 libegl1
set -euo pipefail
ROOT="${HOME_CARE_ROS:-$HOME/home_care_ros}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/ws/src"
case "$(uname -m)" in x86_64) ARCH=64 ;; aarch64) ARCH=aarch64 ;; *) echo "不支持的架构"; exit 1 ;; esac
[ -x "$ROOT/micromamba" ] || { curl -fsSL "https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-linux-$ARCH" -o "$ROOT/micromamba"; chmod +x "$ROOT/micromamba"; }
export MAMBA_ROOT_PREFIX="$ROOT/mamba"
[ -d "$ROOT/mamba/envs/hc" ] || "$ROOT/micromamba" create -y -n hc -c robostack-humble -c conda-forge \
  ros-humble-ros-base ros-humble-navigation2 ros-humble-nav2-bringup ros-humble-gazebo-ros-pkgs ros-humble-gazebo-ros2-control \
  ros-humble-ros2-controllers ros-humble-robot-state-publisher ros-humble-slam-toolbox ros-humble-cv-bridge \
  opencv py-opencv colcon-common-extensions compilers cmake ninja pytest
cat > "$ROOT/env.sh" <<ENV
export MAMBA_ROOT_PREFIX="$ROOT/mamba"
eval "\$("$ROOT/micromamba" shell hook -s bash)"
micromamba activate hc
[ -f "$ROOT/ws/install/setup.bash" ] && source "$ROOT/ws/install/setup.bash"
export ROS_LOCALHOST_ONLY=1 GAZEBO_MODEL_DATABASE_URI=""
ENV
ln -sfn "$REPO/home_care_ws/src/home_care_bridge" "$ROOT/ws/src/home_care_bridge"
ln -sfn "$REPO/home_care_ws/src/home_care_gazebo" "$ROOT/ws/src/home_care_gazebo"
set +u; source "$ROOT/env.sh"; set -u
(cd "$ROOT/ws" && colcon build --symlink-install)
echo "完成。source $ROOT/env.sh 后运行: xvfb-run -a ros2 launch home_care_gazebo home_sim.launch.py"
