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

# ROS 2 Humble 的 launch 各模块 __init__ 实际导出的名字(2027-01 取自 github.com/ros2/launch 的 humble 分支):
# 桩模块只按这份清单造, launch 文件 import 了清单之外的名字时桩加载就失败, 与真机上的 ImportError 一致。
HUMBLE_EXPORTS = {
    "launch": {"LaunchDescription", "LaunchContext", "LaunchService"},
    "launch.actions": {"AppendEnvironmentVariable", "DeclareLaunchArgument", "EmitEvent", "ExecuteLocal", "ExecuteProcess", "GroupAction",
                       "IncludeLaunchDescription", "LogInfo", "OpaqueCoroutine", "OpaqueFunction", "PopEnvironment", "PopLaunchConfigurations",
                       "PushEnvironment", "PushLaunchConfigurations", "RegisterEventHandler", "ResetEnvironment", "ResetLaunchConfigurations",
                       "SetEnvironmentVariable", "SetLaunchConfiguration", "Shutdown", "TimerAction", "UnregisterEventHandler",
                       "UnsetEnvironmentVariable", "UnsetLaunchConfiguration"},
    "launch.conditions": {"evaluate_condition_expression", "IfCondition", "InvalidConditionExpressionError",
                          "LaunchConfigurationEquals", "LaunchConfigurationNotEquals", "UnlessCondition"},  # 没有 PythonExpression
    "launch.launch_description_sources": {"AnyLaunchDescriptionSource", "FrontendLaunchDescriptionSource", "PythonLaunchDescriptionSource"},
    "launch.substitutions": {"AllSubstitution", "AndSubstitution", "AnySubstitution", "AnonName", "Command", "EqualsSubstitution", "EnvironmentVariable",
                            "FileContent", "FindExecutable", "IfElseSubstitution", "LaunchConfiguration", "LaunchLogDir", "LocalSubstitution",
                            "NotSubstitution", "NotEqualsSubstitution", "OrSubstitution", "PathJoinSubstitution", "PathSubstitution", "PythonExpression",
                            "SubstitutionFailure", "TextSubstitution", "ThisLaunchFile", "ThisLaunchFileDir"},
    "ament_index_python.packages": {"get_package_share_directory"},
}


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
    conditions.UnlessCondition = lambda value: Rec("unless", value)
    sources.AnyLaunchDescriptionSource = lambda path: Rec("source", path)
    subs.LaunchConfiguration = LC
    subs.PythonExpression = lambda expr: Rec("expr", *expr)  # 属于 launch.substitutions, 不在 launch.conditions
    ament.packages = packages
    packages.get_package_share_directory = lambda pkg: f"/share/{pkg}"
    # 桩的导出面 = Humble 的导出面: 多出来的删掉、缺的补成占位, launch 文件 import 清单之外的名字时就 ImportError
    for mod, names in ((launch, HUMBLE_EXPORTS["launch"]), (actions, HUMBLE_EXPORTS["launch.actions"]), (conditions, HUMBLE_EXPORTS["launch.conditions"]),
                       (sources, HUMBLE_EXPORTS["launch.launch_description_sources"]), (subs, HUMBLE_EXPORTS["launch.substitutions"]),
                       (packages, HUMBLE_EXPORTS["ament_index_python.packages"])):
        for extra in set(dir(mod)) - set(names) - {n for n in dir(types.ModuleType) if not n.startswith("__")}:
            if not extra.startswith("__"):
                delattr(mod, extra)
        mod.__all__ = sorted(names)
        for name in names:
            if not hasattr(mod, name):
                setattr(mod, name, Rec("unused", name))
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


def target_text(pkg: str, filename: str) -> str:
    return (SRC / pkg / "launch" / filename).read_text(encoding="utf-8")


def dict_keys(text: str, name: str) -> dict:
    """模块级字面量字典 name = {"k": "v", ...}(band.launch.py 的 ARGS 就是靠它循环声明 + 循环读取的)。"""
    m = re.search(rf"^{name}\s*=\s*\{{([^}}]*)\}}", text, re.MULTILINE)
    return dict(re.findall(r'"(\w+)"\s*:\s*"([^"]*)"', m.group(1))) if m else {}


def declared_names_of(pkg: str, filename: str) -> set:
    """目标 launch 文件里真正声明的参数名(不 import, 不需要 ROS):
    直接的 DeclareLaunchArgument("x")、循环声明的字典键(band.launch.py 的 ARGS)、以及"返回 DeclareLaunchArgument 的辅助函数"的调用点(voice.launch.py 的 model_arg)。
    只被 LaunchConfiguration 读取、没有声明的名字不算声明。"""
    text = target_text(pkg, filename)
    names = set(re.findall(r'DeclareLaunchArgument\(\s*"(\w+)"', text)) | set(dict_keys(text, "ARGS"))
    for helper in re.findall(r"def (\w+)\([^)\n]*\)[^\n]*:\n(?:[ \t]+[^\n]*\n)*?[ \t]+return DeclareLaunchArgument\(", text):
        names |= set(re.findall(rf"\b{helper}\(\s*\"(\w+)\"", text))
    return names


def consumed_names_of(pkg: str, filename: str) -> set:
    """目标 launch 文件里实际读取的参数名: LaunchConfiguration("x") 直接调用、传给 Node 的 names 列表(voice.launch.py)、ARGS 字典键(band.launch.py 循环读取)。"""
    text = target_text(pkg, filename)
    names = set(re.findall(r'LaunchConfiguration\(\s*"(\w+)"', text)) | set(dict_keys(text, "ARGS"))
    m = re.search(r"^\s*names\s*=\s*\[([^\]]*)\]", text, re.MULTILINE)
    if m:
        names |= set(re.findall(r'"(\w+)"', m.group(1)))
    return names


def literal_defaults(pkg: str, filename: str) -> dict:
    """目标 launch 文件里写成字面量的默认值: DeclareLaunchArgument("x", default_value="...") 与 ARGS 字典的值(随环境变的模型目录不算)。"""
    text = target_text(pkg, filename)
    defaults = {m.group(1): m.group(2) for m in re.finditer(r'DeclareLaunchArgument\(\s*"(\w+)"\s*,\s*default_value="([^"]*)"', text)}
    defaults |= dict_keys(text, "ARGS")
    return defaults


def declared_by_name(mod) -> dict:
    return {a.name: a for a in mod.generate_launch_description().items if isinstance(a, mod._Declare)}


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


def test_passthrough_arguments_are_declared_and_consumed_by_targets(mod):
    """透传的参数名必须都是目标 launch 文件里声明过、并且确实读取了的参数。
    (目标文件没声明的名字 ros2 launch 不会报错: IncludeLaunchDescription 对它照单写入 launch 配置, 没人读, 目标文件用自己的默认值, 用户传的参数被静默忽略。)"""
    targets = {"home_care_gazebo": "home_sim.launch.py", "home_care_band": "band.launch.py", "home_care_voice": "voice.launch.py"}
    ok = {}
    for pkg, filename in targets.items():
        declared, consumed = declared_names_of(pkg, filename), consumed_names_of(pkg, filename)
        assert declared and consumed, (pkg, declared, consumed)  # 正则没读出东西 = 目标文件换了写法, 别让下面的子集判断空过
        ok[pkg] = declared & consumed
    assert set(mod.SIM_ARGS) <= ok["home_care_gazebo"]
    assert {"source", *mod.BAND_ARGS} <= ok["home_care_band"]
    assert set(mod.VOICE_ARGS) <= ok["home_care_voice"]
    # 语音节点的 api_base 与桥共用同一个后端地址(声明的是同一个 LaunchConfiguration)
    assert mod.voice_arguments()["api_base"] == LC("api_base") and mod.sim_arguments()["api_base"] == LC("api_base")


def test_defaults_match_target_launch_files(mod):
    """README 承诺"默认同 home_sim / band / voice.launch.py": 目标文件改了默认值而这里没跟上时, 经本文件启动与直接启动目标文件行为不同。"""
    for pkg, filename, defaults in (("home_care_gazebo", "home_sim.launch.py", mod.SIM_DEFAULTS), ("home_care_band", "band.launch.py", mod.BAND_DEFAULTS),
                                    ("home_care_voice", "voice.launch.py", mod.VOICE_DEFAULTS)):
        target = literal_defaults(pkg, filename)
        for name, default in defaults.items():
            assert name in target, f"{pkg}/{filename}: {name} 没有字面量默认值"
            assert target[name] == default, f"{name}: 本文件默认 {default!r} ≠ {filename} 默认 {target[name]!r}"
        # 透传的参数要么在这里重新声明默认值, 要么就是下面点名的例外(语音节点的 api_base 故意不用 voice.launch.py 的空串, 改与桥共用; 三个模型目录跟环境变量走, 见下一个用例)
        exceptions = {"home_care_gazebo": set(), "home_care_band": set(), "home_care_voice": {"api_base", "asr_model", "tts_model", "kws_model"}}
        assert set(mod.SIM_ARGS if pkg == "home_care_gazebo" else mod.BAND_ARGS if pkg == "home_care_band" else mod.VOICE_ARGS) - set(defaults) == exceptions[pkg]
    assert declared_by_name(mod)["api_base"].default == mod.SIM_DEFAULTS["api_base"] == literal_defaults("home_care_gazebo", "home_sim.launch.py")["api_base"]


def test_model_defaults_follow_HOME_CARE_VOICE_MODELS(mod, monkeypatch):
    """模型目录缺省 $HOME_CARE_VOICE_MODELS/{asr,tts,kws}(与 voice.launch.py 同一约定), 没设则空串。"""
    voice = target_text("home_care_voice", "voice.launch.py")
    assert 'os.environ.get("HOME_CARE_VOICE_MODELS"' in voice and "{models}/{kind}" in voice  # 两边读同一个环境变量、同一种拼法(看的是代码, 文档字符串里也提到它)
    names = ("asr_model", "tts_model", "kws_model")
    monkeypatch.delenv("HOME_CARE_VOICE_MODELS", raising=False)
    assert [declared_by_name(mod)[n].default for n in names] == ["", "", ""]
    monkeypatch.setenv("HOME_CARE_VOICE_MODELS", "/opt/models")
    assert [declared_by_name(mod)[n].default for n in names] == ["/opt/models/asr", "/opt/models/tts", "/opt/models/kws"]


def test_design_values_pinned(mod):
    """band 的取值(README 与 start_all.sh 的 BAND_SOURCE 都按这三个写); 延后启动的理由是桥在 home_sim.launch.py 里 20 s 后才起, 所以必须比它晚。"""
    assert set(mod.BAND_MODES) == {"fake", "bleak", "none"}
    bridge = re.search(r'TimerAction\(period=([\d.]+),\s*actions=\[Node\(package="home_care_bridge",\s*executable="bridge"', target_text("home_care_gazebo", "home_sim.launch.py"))
    assert bridge, "home_sim.launch.py 里找不到桥的 TimerAction"
    assert float(bridge.group(1)) < mod.NODE_DELAY_S, "手环 / 语音节点应在桥起来之后再启动"


def test_imports_match_humble_export_surface():
    """launch 文件 import 的名字必须是 ROS 2 Humble 的 launch 模块真实导出的(桩模块按同一份清单造, 与真机的 ImportError 一致)。"""
    imported = set()
    for node in ast.parse(LAUNCH_FILE.read_text(encoding="utf-8")).body:
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith(("launch", "ament_index_python")):
            imported |= {(node.module, alias.name) for alias in node.names}
    assert imported  # 解析到了东西
    for module, name in imported:
        assert name in HUMBLE_EXPORTS.get(module, ()), f"{module} 不导出 {name}(Humble)"


def test_launch_file_parses_as_python_310():
    ast.parse(LAUNCH_FILE.read_text(encoding="utf-8"), feature_version=(3, 10))


@pytest.mark.parametrize("rel", ["setup.py", "package.xml", "setup.cfg", "resource/home_care_bringup",
                                 "home_care_bringup/__init__.py", "launch/home_care_full.launch.py", "README.md"])
def test_package_files_exist(rel):
    assert (PKG / rel).exists(), rel
