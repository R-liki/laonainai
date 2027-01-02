# source scripts/env.sh
# 统一环境：任何终端 / 脚本在跑本项目的命令前先 source 这个文件。
# 非交互 shell 不会读 ~/.bashrc（它在开头就 return 了），所以不能依赖 .bashrc 里的配置。
# 注意：本文件不要开 set -u，ROS 的 setup 脚本会引用未定义变量。

_LNN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export LAONAINAI_ROOT="$_LNN_ROOT"

# Node 22（用户目录下的本地安装）
if [ -d "$HOME/.local/node22/bin" ]; then
  case ":$PATH:" in
    *":$HOME/.local/node22/bin:"*) ;;
    *) export PATH="$HOME/.local/node22/bin:$PATH" ;;
  esac
fi

# ROS 2 Humble：优先 HOME_CARE_ROS（RoboStack 根目录），默认 /opt/ros/humble（apt 安装）
_LNN_ROS_ROOT="${HOME_CARE_ROS:-/opt/ros/humble}"
if [ -f "$_LNN_ROS_ROOT/env.sh" ]; then
  source "$_LNN_ROS_ROOT/env.sh"
elif [ -f "$_LNN_ROS_ROOT/setup.bash" ]; then
  source "$_LNN_ROS_ROOT/setup.bash"
elif [ -f "$HOME/home_care_ros/env.sh" ]; then
  source "$HOME/home_care_ros/env.sh"
else
  echo "[env.sh] 未找到 ROS 2 Humble（HOME_CARE_ROS=$_LNN_ROS_ROOT 或 ~/home_care_ros）" >&2
fi

export TURTLEBOT3_MODEL=waffle_pi
export LIBGL_ALWAYS_SOFTWARE=1            # 虚拟机无 GPU，强制软件渲染
export ROS_LOCALHOST_ONLY=1               # 单机运行，避免虚拟网卡上的 DDS 发现问题
export GAZEBO_MODEL_DATABASE_URI=""       # 不联网拉模型库，避免启动卡住

# Gazebo 模型路径：本仓库 models/ + TurtleBot3 自带模型
_LNN_MODELS="$LAONAINAI_ROOT/home_care_ws/src/home_care_gazebo/models"
_LNN_TB3_MODELS="$_LNN_ROS_ROOT/share/turtlebot3_gazebo/models"
if [ -n "${HOME_CARE_ROS:-}" ] && [ -d "$HOME_CARE_ROS/mamba/envs/hc/share/turtlebot3_gazebo/models" ]; then
  _LNN_TB3_MODELS="$HOME_CARE_ROS/mamba/envs/hc/share/turtlebot3_gazebo/models"
fi
if [ -d "$_LNN_TB3_MODELS" ]; then
  export GAZEBO_MODEL_PATH="$_LNN_TB3_MODELS${GAZEBO_MODEL_PATH:+:$GAZEBO_MODEL_PATH}"
fi
if [ -d "$_LNN_MODELS" ]; then
  export GAZEBO_MODEL_PATH="$_LNN_MODELS${GAZEBO_MODEL_PATH:+:$GAZEBO_MODEL_PATH}"
fi
unset _LNN_MODELS _LNN_TB3_MODELS _LNN_ROS_ROOT

# 本工作区（colcon build 之后才有）
if [ -f "$LAONAINAI_ROOT/home_care_ws/install/setup.bash" ]; then
  source "$LAONAINAI_ROOT/home_care_ws/install/setup.bash"
fi

# 注意：不要在这里导出 HOME_CARE_URL —— 它是 vitest 里 HTTP/数据库测试的开关，设了就会去连后端。
# 启停脚本内部用自己的 API 变量；需要跑 HTTP 测试时显式写：HOME_CARE_URL=http://127.0.0.1:3000 npx vitest run
# 提示：命令行查看节点/话题请加 --no-daemon（如 ros2 node list --no-daemon），
#       否则可能用到别的 shell 启动的、发现环境不一致的 ros2 daemon 而看不到本项目的节点。
unset _LNN_ROOT
