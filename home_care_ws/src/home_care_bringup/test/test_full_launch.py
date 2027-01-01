#!/usr/bin/env python3
"""home_care_full.launch.py 的结构单测(不需要 ROS): 用桩模块替代 launch / launch_ros, 检查参数声明、透传与条件。

    python3 -m pytest -q home_care_ws/src/home_care_bringup/test
"""
import ast
import importlib.util
import re
import sys
import types
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[2]  # home_care_ws/src
PKG = SRC / "home_care_bringup"
LAUNCH_FILE = PKG / "launch" / "home_care_full.launch.py"
STUB_MODULES = ("launch", "launch.actions", "launch.conditions", "launch.launch_description_sources",
                "launch.substitutions", "ament_index_python", "ament_index_python.packages")


class Rec:
    """桩对象的通用记录: kind + 位置参数 + 关键字参数, 便于断言。"""

    def __init__(self, kind, *items, **kwargs):
        self.kind, self.items, self.kwargs = kind, items, kwargs

    def __repr__(self):
        return f"{self.kind}{self.items}{self.kwargs if self.kwargs else ''}"


class LC:
    """LaunchConfiguration 的桩: 可按名字比较。"""

    def __init__(self, name):
        self.name = name

    def __eq__(self, other):
        return isinstance(other, LC) and other.name == self.name

    def __hash__(self):
        return hash(("LC", self.name))

    def __repr__(self):
        return f"LC({self.name})"


def install_stubs() -> types.ModuleType:
    """安装最小桩模块, 返回 launch 模块(带有桩类, 供断言 isinstance)。"""
    launch = types.ModuleType("launch")
    actions = types.ModuleType("launch.actions")
    conditions = types.ModuleType("launch.conditions")
    sources = types.ModuleType("launch.launch_description_sources")
    subs = types.ModuleType("launch.substitutions")
    ament = types.ModuleType("ament_index_python")
    packages = types.ModuleType("ament_index_python.packages")

    class Declare(Rec):
        def __init__(self, name, default_value=None, choices=None, description=""):
            super().__init__("arg", name, default_value=default_value, choices=choices, description=description)
            self.name, self.default, self.choices = name, default_value, choices

    launch.LaunchDescription = lambda items: Rec("ld", *items)
    actions.DeclareLaunchArgument = Declare
    actions.GroupAction = lambda condition=None, actions=None: Rec("group", *(actions or []), condition=condition)
    actions.IncludeLaunchDescription = lambda source, launch_arguments=None: Rec("include", source, *(launch_arguments or []))
    actions.TimerAction = lambda period=0.0, actions=None: Rec("timer", period, *(actions or []))
    conditions.IfCondition = lambda value: Rec("if", value)
    conditions.PythonExpression = lambda expr: Rec("expr", *expr)
    sources.AnyLaunchDescriptionSource = lambda path: Rec("source", path)
    subs.LaunchConfiguration = LC
    ament.packages = packages
    packages.get_package_share_directory = lambda pkg: f"/share/{pkg}"
    sys.modules.update({name: m for name, m in (("launch", launch), ("launch.actions", actions), ("launch.conditions", conditions),
                                               ("launch.launch_description_sources", sources), ("launch.substitutions", subs),
                                               ("ament_index_python", ament), ("ament_index_python.packages", packages))})
    return launch


@pytest.fixture(scope="module")
def mod():
    """在桩模块下导入 launch 文件, 导入后把桩模块撤掉(不影响别的测试)。"""
    saved = {name: sys.modules.get(name) for name in STUB_MODULES}
    install_stubs()
    try:
        spec = importlib.util.spec_from_file_location("home_care_full_launch_under_test", LAUNCH_FILE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module._Declare = sys.modules["launch.actions"].DeclareLaunchArgument  # 桩类型, 供断言
        return module
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


def declared_names_of(pkg: str, filename: str) -> set:
    """从目标 launch 文件源码里读出它声明的参数名(不 import, 不需要 ROS)。"""
    text = (SRC / pkg / "launch" / filename).read_text(encoding="utf-8")
    names = set(re.findall(r'DeclareLaunchArgument\(\s*"(\w+)"', text))
    m = re.search(r"^ARGS\s*=\s*\{([^}]*)\}", text, re.MULTILINE)
    if m:
        names |= set(re.findall(r'"(\w+)"\s*:', m.group(1)))
    m = re.search(r"^\s*names\s*=\s*\[([^\]]*)\]", text, re.MULTILINE)
    if m:
        names |= set(re.findall(r'"(\w+)"', m.group(1)))
    # 按列表循环声明的(voice: args = [DeclareLaunchArgument("asr_source", ...)])
    names |= set(re.findall(r'DeclareLaunchArgument\(\s*"(\w+)"', text))
    return names


def test_declares_every_passthrough_argument(mod):
    ld = mod.generate_launch_description()
    declared = {a.name for a in ld.items if isinstance(a, mod._Declare)}
    for name in mod.SIM_ARGS + mod.BAND_ARGS + mod.VOICE_ARGS + ("band", "voice", "asr_model", "tts_model", "kws_model"):
        assert name in declared, name


def test_defaults_and_choices(mod):
    ld = mod.generate_launch_description()
    by_name = {a.name: a for a in ld.items if isinstance(a, mod._Declare)}
    assert by_name["band"].default == "fake" and set(by_name["band"].choices) == set(mod.BAND_MODES)
    assert by_name["voice"].default == "true"
    assert by_name["api_base"].default == "http://127.0.0.1:3000"
    assert by_name["device_id"].default == "A01" and by_name["profile"].default == "normal"
    assert by_name["asr_source"].default == "none" and by_name["tts_engine"].default == "fake" and by_name["wake"].default == "none"


def test_band_source_is_derived_from_band_mode(mod):
    args = mod.band_arguments()
    assert args["source"] == LC("band") and "band" not in args
    assert set(args) == {"source", *mod.BAND_ARGS}


def test_includes_three_launch_files_with_conditions_and_delay(mod):
    ld = mod.generate_launch_description()
    includes = [a for a in ld.items if a.kind == "include"]
    timers = [a for a in ld.items if a.kind == "timer"]
    assert len(includes) == 1 and len(timers) == 2
    # Rec: kind 单独存, items[0] 起才是参数
    assert includes[0].items[0].items[0] == "/share/home_care_gazebo/launch/home_sim.launch.py"
    assert [name for name, _ in includes[0].items[1:]] == list(mod.SIM_ARGS)
    for timer in timers:
        assert timer.items[0] == mod.NODE_DELAY_S
        group = timer.items[1]
        assert group.kind == "group" and group.items[0].kind == "include"
    band_group, voice_group = (t.items[1] for t in timers)
    assert band_group.items[0].items[0].items[0] == "/share/home_care_band/launch/band.launch.py"
    assert voice_group.items[0].items[0].items[0] == "/share/home_care_voice/launch/voice.launch.py"
    assert [name for name, _ in band_group.items[0].items[1:]] == ["source", *mod.BAND_ARGS]
    assert [name for name, _ in voice_group.items[0].items[1:]] == list(mod.VOICE_ARGS)
    assert list(band_group.kwargs["condition"].items) == ["'", LC("band"), "' != 'none'"]  # band:=none 时不启动
    assert voice_group.kwargs["condition"].items[0] == LC("voice")


def test_passthrough_arguments_are_declared_by_targets(mod):
    """透传的参数名必须都是目标 launch 文件里声明过的(否则 ros2 launch 会报 unrecognized argument)。"""
    targets = {"home_care_gazebo": declared_names_of("home_care_gazebo", "home_sim.launch.py"),
               "home_care_band": declared_names_of("home_care_band", "band.launch.py"),
               "home_care_voice": declared_names_of("home_care_voice", "voice.launch.py")}
    assert targets["home_care_gazebo"] and targets["home_care_band"] and targets["home_care_voice"]
    assert set(mod.SIM_ARGS) <= targets["home_care_gazebo"]
    assert {"source", *mod.BAND_ARGS} <= targets["home_care_band"]
    assert set(mod.VOICE_ARGS) <= targets["home_care_voice"]
    # 语音节点的 api_base 与桥共用同一个后端地址(声明的是同一个 LaunchConfiguration)
    assert mod.voice_arguments()["api_base"] == LC("api_base") and mod.sim_arguments()["api_base"] == LC("api_base")


def test_launch_file_parses_as_python_310():
    ast.parse(LAUNCH_FILE.read_text(encoding="utf-8"), feature_version=(3, 10))


@pytest.mark.parametrize("rel", ["setup.py", "package.xml", "setup.cfg", "resource/home_care_bringup",
                                 "home_care_bringup/__init__.py", "launch/home_care_full.launch.py", "README.md"])
def test_package_files_exist(rel):
    assert (PKG / rel).exists(), rel
