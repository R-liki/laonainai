#!/usr/bin/env python3
"""scripts/start_all.sh 与 scripts/stop_all.sh 的静态检查 + 函数级单测(不需要 ROS / Gazebo):

- 语法(bash -n); stop_all.sh 不再出现 pgrep -f;
- collect_leftovers: 用假 /proc 目录测"匹配 / 不匹配"(自己的 pid、父 shell、同组进程、命令行里只带关键字的无关进程都不杀);
- start_all.sh: 延后秒数只从 bringup launch 文件的 NODE_DELAY_S 读(读不到兜底 22)、显示方案(无 DISPLAY 时用 xvfb / 警告 / 报错)、launch 存活判断,
  以及就绪检查里的节点名与各节点源码 / launch 文件一致。

    python3 -m pytest -q home_care_ws/src/home_care_bringup/test
"""
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]  # 仓库根(本文件在 home_care_ws/src/home_care_bringup/test/ 下)
SCRIPTS = ROOT / "scripts"
START = SCRIPTS / "start_all.sh"
STOP = SCRIPTS / "stop_all.sh"
LAUNCH = ROOT / "home_care_ws/src/home_care_bringup/launch/home_care_full.launch.py"
SRC = ROOT / "home_care_ws/src"
BASH = shutil.which("bash")
BEGIN, END = "# ---- 可单独测试的函数(", "# ---- 可单独测试的函数结束"
pytestmark = pytest.mark.skipif(BASH is None, reason="没有 bash")


def run_bash(body: str, *args: str, env: dict = None) -> subprocess.CompletedProcess:
    """跑一段 bash: stdout 是 returncode 的来源, 失败时把 stderr 带进断言信息。"""
    result = subprocess.run([BASH, "-c", body, "bash-test", *args], env=env, capture_output=True, text=True, timeout=60)
    return result


def function_block(path: Path) -> str:
    """抽出脚本里 START..END 标记之间的函数块(主流程不跑)。"""
    lines = path.read_text(encoding="utf-8").splitlines()
    begin = [i for i, line in enumerate(lines) if line.startswith(BEGIN)]
    end = [i for i, line in enumerate(lines) if line.startswith(END)]
    assert len(begin) == 1 and len(end) == 1 and begin[0] < end[0], f"{path.name}: 测试函数块的标记要各有且只有一行({BEGIN!r} / {END!r})"
    return "\n".join(lines[begin[0]:end[0]]) + "\n"


def test_bash_syntax():
    for script in (START, STOP):
        result = subprocess.run([BASH, "-n", str(script)], capture_output=True, text=True)
        assert result.returncode == 0, f"{script.name}: {result.stderr}"


def test_stop_all_has_no_pgrep_f():
    """兜底不再按命令行模式串 pgrep -f(会误杀 tail -f / 编辑器等命令行里带关键字的进程和父 shell), 改用 collect_leftovers。"""
    text = STOP.read_text(encoding="utf-8")
    assert "pgrep -f" not in text and "pgrep" not in text, "stop_all.sh 不要再用 pgrep 按命令行找进程"
    assert "collect_leftovers()" in text and "$(collect_leftovers" in text, "兜底要走 collect_leftovers 函数"
    assert "stop_group gazebo" in text and "stop_group server" in text and "stop_group db" in text


def test_start_all_does_not_pgrep_f():
    assert "pgrep -f" not in START.read_text(encoding="utf-8")


# ---- collect_leftovers: 假 /proc ----
PROC_HARNESS = r"""
set -u
ROOT="$1"; PROC="$2"; BLOCK="$3"
source "$BLOCK"
# 自己在假 /proc 里的条目: pid = $$, 父进程 900001(带标记的"父 shell"), 进程组 = 自己真实的进程组
self_pgid="$(sed 's/^.*) //' "/proc/$$/stat" | cut -d' ' -f3)"
mkdir -p "$PROC/$$"
printf '%d (bash) S 900001 %s 0 0 0\n' "$$" "$self_pgid" > "$PROC/$$/stat"
# entry <pid> <ppid> <pgid> <argv...>: 写 stat / cmdline; 环境变量取 ENVS(空格分隔), 工作目录取 CWD
entry() {
  local pid="$1" ppid="$2" pgid="$3" e
  shift 3
  mkdir -p "$PROC/$pid"
  printf '%d (proc) S %s %s 0 0 0\n' "$pid" "$ppid" "$pgid" > "$PROC/$pid/stat"
  printf '%s\0' "$@" > "$PROC/$pid/cmdline"
  if [ -n "${ENVS:-}" ]; then for e in $ENVS; do printf '%s\0' "$e"; done > "$PROC/$pid/environ"; fi
  if [ -n "${CWD:-}" ]; then ln -s "$CWD" "$PROC/$pid/cwd"; fi
}
# 其余条目: 父进程 1、自成一组
p() { local pid="$1"; shift; entry "$pid" 1 "$pid" "$@"; }
MARK=LAONAINAI_STACK=1
"""
COLLECT = r"""
PROC="$PROC" ROOT="$ROOT" collect_leftovers | sort -n | tr '\n' ' '; echo
"""


def collect(proc: Path, root: Path, block: str, entries: str) -> set:
    """在假 /proc 目录上跑 collect_leftovers, 返回它挑出来的 pid 集合。"""
    functions = proc.parent / "functions.sh"
    functions.write_text(block, encoding="utf-8")
    proc.mkdir(parents=True)
    env = {**os.environ, "PROC": str(proc), "ROOT": str(root)}
    result = run_bash(PROC_HARNESS + entries + COLLECT, str(root), str(proc), str(functions), env=env)
    assert result.returncode == 0, result.stderr
    return {int(p) for p in result.stdout.split()}


def test_collect_leftovers_matches_marked_and_repo_processes_only(tmp_path):
    block = function_block(STOP)
    repo = tmp_path / "repo"
    (repo / "scripts").mkdir(parents=True)
    entries = "\n".join([
        # 不该杀: 父 shell(带标记, 是 $$ 的父进程)、同组进程(带标记)、PID 1(带标记)
        "ENVS=$MARK p 900001 bash",
        "ENVS=$MARK entry 900002 1 $self_pgid sleep 100",
        "ENVS=$MARK p 1 systemd",
        # (a) 带标记的进程 → 杀
        "ENVS=$MARK p 900010 sleep 100",
        # (b) 命令行可执行路径精确属于本仓库 → 杀: ros2 launch home_care_*(argv[0] 以 ros2 结尾)
        "p 900011 /opt/ros/humble/bin/ros2 launch home_care_gazebo home_sim.launch.py gui:=false",
        # 经 shebang 执行时 argv[0] 是 python, 脚本路径在 argv[1](真机上 ps 看到的就是这个样子)
        "p 900012 /usr/bin/python3 /opt/ros/humble/bin/ros2 launch home_care_bringup home_care_full.launch.py",
        # 本仓库 install 下的节点(bridge / arm_server / band ...) 与 node start_db.mjs(cwd 在本仓库)
        f"p 900015 $ROOT/home_care_ws/install/home_care_bridge/lib/home_care_bridge/bridge --ros-args -r __node:=home_care_bridge",
        f"p 900016 $ROOT/home_care_ws/install/home_care_band/lib/home_care_band/band",
        f"CWD=$ROOT p 900019 node scripts/start_db.mjs",
        # 不该杀: 别的包的 ros2 launch、别的仓库的同名路径、cwd 不在本仓库的 node、ros2 run 本身(子节点按路径匹配)
        "p 900013 /opt/ros/humble/bin/ros2 launch nav2_bringup localization_launch.py",
        "p 900024 /other/repo/home_care_ws/install/home_care_bridge/lib/home_care_bridge/bridge",
        "CWD=/tmp p 900020 node scripts/start_db.mjs",
        "p 900014 /opt/ros/humble/bin/ros2 run home_care_band band",
        # 不该杀: 命令行里只是带关键字的无关进程(旧模式 pgrep -f 会全部误杀)
        f"p 900017 tail -f logs/gazebo.log $ROOT/scripts/start_db.mjs $ROOT/home_care_ws/install/home_care_bridge/lib/home_care_bridge/bridge",
        f"p 900018 vim $ROOT/home_care_ws/src/home_care_band/launch/band.launch.py",
        f"p 900022 tail -f $ROOT/scripts/start_db.mjs",
        'p 900021 bash -c "ros2 launch home_care_gazebo home_sim.launch.py"',
        f"p 900023 node $ROOT/tools/start_db.mjs",
    ])
    assert collect(tmp_path / "proc", repo, block, entries) == {900010, 900011, 900012, 900015, 900016, 900019}


def test_collect_leftovers_catches_nodes_run_via_python_shebang(tmp_path):
    """本工作区的可执行文件全是 Python console_scripts(各包 setup.py 的 entry_points, 没有 C++ 可执行文件):
    launch / ros2 run 起的节点在 /proc/<pid>/cmdline 里是 `python3\\0<仓库>/home_care_ws/install/<pkg>/lib/<pkg>/<exe>\\0...`
    (内核按 shebang 把解释器放在 argv[0], 可执行文件在 argv[1])。只拿 argv[0] 比 install 路径就永远匹配不上 ——
    没有环境标记的残留(手动 ros2 launch 后被 kill -9 的节点)会漏杀, stop_all.sh 却报"全部已停止"。"""
    repo = tmp_path / "repo"
    entries = "\n".join([
        # 该杀: 经 python shebang 执行的本仓库节点(argv[0] 是解释器, argv[1] 是 install 路径)
        f"p 900025 /usr/bin/python3 $ROOT/home_care_ws/install/home_care_band/lib/home_care_band/band --ros-args -p source:=fake",
        f"p 900026 python3 $ROOT/home_care_ws/install/home_care_bridge/lib/home_care_bridge/bridge --ros-args",
        f"p 900027 /usr/bin/python3.10 $ROOT/home_care_ws/install/home_care_bridge/lib/home_care_bridge/arm_server",
        f"p 900031 /usr/bin/python3 $ROOT/home_care_ws/install/home_care_voice/lib/home_care_voice/voice --ros-args",
        # 不该杀: 别的仓库的同名路径经 python 执行; python 跑的本仓库工具脚本(不是 install 节点); 只有解释器
        f"p 900028 /usr/bin/python3 /other/repo/home_care_ws/install/home_care_band/lib/home_care_band/band",
        f"p 900029 /usr/bin/python3 $ROOT/tools/sculta_models.py --check",
        "p 900030 /usr/bin/python3 -m pytest -q",
        "p 900032 /usr/bin/python3",
    ])
    assert collect(tmp_path / "proc", repo, function_block(STOP), entries) == {900025, 900026, 900027, 900031}


def test_collect_leftovers_is_empty_when_nothing_matches(tmp_path):
    assert collect(tmp_path / "proc", tmp_path / "repo", function_block(STOP), "p 900030 vim home_care_ws/src/home_care_gazebo/launch/home_sim.launch.py\n") == set()


def test_collect_leftovers_lists_marked_process_regardless_of_argv(tmp_path):
    """(a) 与命令行无关: 只看环境标记(launch 退出后被过继给 init 的 Nav2 节点靠它)。"""
    assert collect(tmp_path / "proc", tmp_path / "repo", function_block(STOP), "ENVS=$MARK CWD=/ entry 900040 1 900040 /opt/ros/humble/lib/nav2/lifecycle_manager\n") == {900040}


def test_function_blocks_only_define_functions():
    """抽出来的块只许定义函数(没有 cd / kill / exit 之类的主流程), 否则测试 source 时就会执行。"""
    for script in (START, STOP):
        for line in function_block(script).splitlines():
            if line.strip() and not line.lstrip().startswith("#"):
                assert re.match(r"^([a-z_0-9]+\(\) \{( *#.*)?|\}|[ \t].*)$", line), f"{script.name}: {line!r}"


# ---- start_all.sh: 延后秒数 ----
def test_node_delay_s_comes_from_bringup_launch_file(tmp_path):
    """唯一来源是 bringup launch 文件里的 NODE_DELAY_S; 读不到用 22 兜底。"""
    block = function_block(START)
    real = run_bash(block + '\necho "v=$(node_delay_s)"', env={**os.environ, "ROOT": str(ROOT)})
    assert real.returncode == 0 and real.stdout.strip() == "v=22", real.stdout + real.stderr
    assert re.search(r"^NODE_DELAY_S\s*=\s*22\.0", LAUNCH.read_text(encoding="utf-8"), re.MULTILINE)  # 与 start_all.sh 的兜底值一致
    cases = (("NODE_DELAY_S = 30.5  # 注释\n", "30"), ("NODE_DELAY_S=7\n", "7"), ("NODE_DELAY_S = 22.0\nNODE_DELAY_S = 31.0\n", "31"),
             ("# NODE_DELAY_S = 99.0 (注释掉的不算)\n", "22"))
    for i, (text, expected) in enumerate(cases):
        slow = tmp_path / f"case{i}"
        (slow / "home_care_ws/src/home_care_bringup/launch").mkdir(parents=True)
        (slow / "home_care_ws/src/home_care_bringup/launch/home_care_full.launch.py").write_text(text, encoding="utf-8")
        result = run_bash(block + '\necho "v=$(node_delay_s)"', env={**os.environ, "ROOT": str(slow)})
        assert result.stdout.strip() == f"v={expected}", result.stdout + result.stderr
    missing = run_bash(block + '\necho "v=$(node_delay_s)"', env={**os.environ, "ROOT": str(tmp_path / "missing")})
    assert missing.stdout.strip() == "v=22", missing.stdout + missing.stderr


# ---- start_all.sh: 显示方案 ----
@pytest.mark.parametrize("gui,rviz,display,xvfb,require,mode,rc", [
    pytest.param("false", "false", ":0", False, "0", "none", 0, id="有 DISPLAY: 原样启动"),
    pytest.param("true", "true", ":0", False, "0", "none", 0, id="有 DISPLAY 时 GUI / RVIZ 都可以"),
    pytest.param("false", "false", "", True, "0", "xvfb", 0, id="无 DISPLAY + xvfb: 虚拟屏幕"),
    pytest.param("false", "false", "", False, "0", "none", 0, id="无 DISPLAY 无 xvfb: 只警告"),
    pytest.param("false", "false", "", False, "1", "none", 1, id="REQUIRE_CAMERA=1: 退出 1"),
    pytest.param("true", "false", "", True, "0", "none", 1, id="GUI=true 无 DISPLAY: 退出 1(有 xvfb 也不行)"),
    pytest.param("false", "true", "", True, "0", "none", 1, id="RVIZ=true 无 DISPLAY: 退出 1"),
])
def test_display_plan(tmp_path, gui, rviz, display, xvfb, require, mode, rc):
    """GUI=false 且无 DISPLAY: 有 xvfb-run 就在 xvfb 下启动, 没有只警告(REQUIRE_CAMERA=1 时退出); GUI / RVIZ 需要真 X。"""
    if xvfb:
        bindir = tmp_path / "bin"
        bindir.mkdir()
        (bindir / "xvfb-run").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        (bindir / "xvfb-run").chmod(0o755)
        path = str(bindir)
    else:
        path = str(tmp_path / "no-such-bin")
    env = {**os.environ, "PATH": path, "DISPLAY": display, "REQUIRE_CAMERA": require}
    body = function_block(START) + '\nGUI="$1"; RVIZ="$2"; display_plan; echo "rc=$? mode=$DISPLAY_MODE"'
    result = run_bash(body, gui, rviz, env=env)
    assert f"rc={rc} mode={mode}" in result.stdout, result.stdout + result.stderr
    if not display and (gui == "true" or rviz == "true"):
        assert "GUI=true / RVIZ=true 需要图形界面，但当前没有 DISPLAY" in result.stderr  # 报错时说明原因
    if mode == "xvfb":
        assert "未检测到 DISPLAY，已用 xvfb 虚拟屏幕（相机可出帧）" in result.stdout
    if not display and not xvfb and rc == 0:
        assert "没有 DISPLAY 且未安装 xvfb：相机不会出帧（取物视觉不可用）" in result.stderr and "sudo apt install xvfb" in result.stderr


def test_start_all_uses_xvfb_and_require_camera(tmp_path):
    text = START.read_text(encoding="utf-8")
    assert "xvfb-run -a -s" in text and '"$XVFB_SCREEN"' in text and 'XVFB_SCREEN="-screen 0 ' in text
    assert "REQUIRE_CAMERA" in text and "DISPLAY_MODE" in text
    # 显示方案要在起数据库 / 后端之前定下来(失败就不用白等它们启动)
    assert text.index("display_plan; then") < text.index("PG_READY") < text.index("setsid \"${launch_cmd[@]}\"") < text.index("/home_care_bridge")


# ---- start_all.sh: launch 存活与 FULL 就绪检查 ----
def test_launch_alive(tmp_path):
    """logs/gazebo.pid 的进程还活着 → 0; 已退出 / 没有文件 → 1(非 FULL 路径多出的那一道复查靠它)。"""
    block = function_block(START)
    root = tmp_path / "repo"
    (root / "logs").mkdir(parents=True)
    body = block + r"""
mkdir -p "$ROOT/logs"
launch_alive; echo "missing=$?"
sleep 5 & live=$!; echo "$live" > "$ROOT/logs/gazebo.pid"; launch_alive; echo "live=$?"; kill "$live"; wait "$live" 2>/dev/null
launch_alive; echo "dead=$?"
echo "not-a-pid" > "$ROOT/logs/gazebo.pid"; launch_alive; echo "garbage=$?"
"""
    result = run_bash(body, env={**os.environ, "ROOT": str(root)})
    assert result.stdout.split() == ["missing=1", "live=0", "dead=1", "garbage=1"], result.stdout + result.stderr


def test_full_readiness_check_waits_and_rechecks():
    """FULL=true: 桥出现后还要等 NODE_DELAY_S + 5 s, 再复查 launch 进程、gzserver、手环 / 语音节点; 默认路径只多一道 launch 存活复查。"""
    text = START.read_text(encoding="utf-8")
    head_marker = 'if [ "$FULL" = true ]; then\n  delay="$(node_delay_s)"\n  settle=$(( delay + 5 ))'
    assert text.count(head_marker) == 1, "找不到 FULL 就绪检查块(桥出现后再等 NODE_DELAY_S + 5 s)"
    head, full = text.split(head_marker)
    assert "node_delay_s" in head_marker
    assert "launch_alive" in full and "pgrep -x gzserver" in full and "ros2 node list --no-daemon" in full
    assert "fail_gazebo" in full  # 失败: 打印 gazebo 日志尾部并 exit 1
    assert head.rstrip().endswith("fi"), "默认路径: gzserver / bridge / launch 存活三道检查先做完, 再进 FULL 分支"
    assert "launch_alive || fail_gazebo" in head and "ros2 node list --no-daemon" in head and "pgrep -x gzserver" in head


@pytest.mark.parametrize("node,source_file,launch_file", [
    ("home_care_bridge", "home_care_bridge/home_care_bridge/bridge_node.py", "home_care_gazebo/launch/home_sim.launch.py"),
    ("home_care_band", "home_care_band/home_care_band/band_node.py", "home_care_band/launch/band.launch.py"),
    ("home_care_voice", "home_care_voice/home_care_voice/voice_node.py", "home_care_voice/launch/voice.launch.py"),
])
def test_readiness_node_names_match_sources(node, source_file, launch_file):
    """就绪检查写死的节点名必须与节点源码(rclpy 的名字)和 launch 里的 name= 一致, 写错了永远等不到。"""
    assert re.search(rf'super\(\).__init__\("{node}"\)', (SRC / source_file).read_text(encoding="utf-8"))
    if (SRC / launch_file).exists() and "name=" in (SRC / launch_file).read_text(encoding="utf-8"):
        assert re.search(rf'name="{node}"', (SRC / launch_file).read_text(encoding="utf-8"))
    text = START.read_text(encoding="utf-8")
    assert f"/{node}" in text


def test_full_readiness_requires_band_and_voice_unless_disabled():
    """BAND_SOURCE=none / VOICE=false 时手环 / 语音节点本来就不起, 就绪检查不能死等它们。"""
    text = START.read_text(encoding="utf-8")
    assert 'BAND_SOURCE:-fake}" != none' in text and "/home_care_band" in text
    # voice 的判断要与 launch 一致: home_care_full.launch.py 用 IfCondition(LaunchConfiguration("voice")), Humble 的
    # evaluate_condition_expression 先 strip().lower(), "false" / "0" / "False" / " false " 都算不启 —— 这里若只按字面量 != false 比,
    # VOICE=0 / VOICE=False 时会死等一个本来就不会起的 /home_care_voice
    assert 'VOICE:-true}" != false' not in text, "voice 判断不能只按字面量 false 比(launch 不区分大小写、0 也不启)"
    voice_line = next(l for l in text.splitlines() if "/home_care_voice" in l and "required" in l)
    assert "false|0" in voice_line and "tr " in voice_line, voice_line
    assert "/home_care_voice" in text


def voice_required(voice: str) -> bool:
    """按 start_all.sh 里的那一行规则算 VOICE=voice 时要不要等语音节点(把那一行抽出来跑)。"""
    text = START.read_text(encoding="utf-8")
    voice_line = next(l for l in text.splitlines() if "/home_care_voice" in l and "required" in l)
    body = 'VOICE="$1"; required=(); ' + voice_line.strip() + '; [ "${#required[@]}" -gt 0 ] && echo yes || echo no'
    result = run_bash(body, voice)
    assert result.returncode in (0, 1), result.stderr
    return result.stdout.strip() == "yes"


@pytest.mark.parametrize("voice,required", [
    ("true", True), ("false", False), ("False", False), ("FALSE", False), ("0", False), ("1", True), (" false ", False), ("", True),
])
def test_voice_readiness_matches_humble_if_condition(voice, required):
    """与 Humble IfCondition 的真值表一致(evaluate_condition_expression: strip().lower() 后 true / 1 为真, false / 0 为假):
    launch 判定不起语音节点的取值, 就绪检查都不能去等它。"""
    assert voice_required(voice) is required, voice


def test_bridge_wait_loop_fails_fast_when_launch_dies():
    """桥等待循环每轮先看 launch 进程还在不在: 启动即崩(包没装 / world 写错 / band:=参数不在 choices 里)时立刻报错,
    不用等满 45 轮(ros2 node list + sleep 2 ≈ 90 s 以上)才由循环后的复查发现。"""
    text = START.read_text(encoding="utf-8")
    start = text.index("bridge_up=0")
    end = text.index('if [ "$bridge_up" != 1 ]', start)
    loop = text[start:end]
    assert "for _ in $(seq 1 45); do" in loop and "ros2 node list --no-daemon" in loop
    body = loop[loop.index("do\n") + 3: loop.rindex("done")]
    assert "launch_alive || break" in body, "桥等待循环体里要有 'launch_alive || break'"
    assert body.index("launch_alive || break") < body.index("sleep 2"), "每轮先查 launch 存活再睡"
