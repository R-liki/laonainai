# 由 scripts/enter_laonainai.sh 通过 --rcfile 加载
source "$LAONAINAI_ROOT/scripts/env.sh"
cd "$LAONAINAI_ROOT"
PS1='\[\e[1;32m\][颐护]\[\e[0m\] \w \$ '
echo "颐护智伴 · 干净环境终端（$LAONAINAI_ROOT）"
echo "  bash scripts/start_all.sh   启动 数据库 → 后端 → Gazebo(headless)"
echo "  GUI=true bash scripts/start_all.sh   带界面"
echo "  bash scripts/stop_all.sh    停止"
