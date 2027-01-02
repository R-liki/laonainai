#!/usr/bin/env python3
"""band.launch.py 的结构单测(不需要 ROS): 用桩模块替代 launch / launch_ros, 假 context 按配置值应答, 检查节点 -p 参数的拼法。

    python3 -m pytest -q home_care_ws/src/home_care_band/test

背景: 旧写法把 LaunchConfiguration 直接拼进 arguments, address 默认空串 → argv 里出现 `-p` `address:=` 两条, rcl 解析参数覆盖规则时报
"Couldn't parse parameter override rule: '-p address:='" 退出。rcl(Humble, rcl/src/rcl/arguments.c) 只认两种写法各占一条 argv:
`-p`(或 --param)紧跟下一条 `name:=value`; 空值不合法, 所以 launch 要到执行时才知道的值只能用 OpaqueFunction 拿到后再决定传不传。
"""
import ast
import importlib.util
import re
import sys
import types
from pathlib import Path

import pytest

PKG = Path(__file__).resolve().parents[1]
LAUNCH_FILE = PKG / "launch" / "band.launch.py"
NODE_FILE = PKG / "home_care_band" / "band_node.py"
STUB_MODULES = ("launch", "launch.actions", "launch.substitutions", "launch_ros", "launch_ros.actions")

# ROS 2 Humble 各模块 __init__ 实际导出的名字(2027-01 取自 github.com/ros2/launch、ros2/launch_ros 的 humble 分支):
# 桩模块只按这份清单造, launch 文件 import 了清单之外的名字时桩加载就失败, 与真机上的 ImportError 一致。
HUMBLE_EXPORTS = {
    "launch": {"LaunchDescription", "LaunchContext", "LaunchService"},
    "launch.actions": {"AppendEnvironmentVariable", "DeclareLaunchArgument", "EmitEvent", "ExecuteLocal", "ExecuteProcess", "GroupAction",
                       "IncludeLaunchDescription", "LogInfo", "OpaqueCoroutine", "OpaqueFunction", "PopEnvironment", "PopLaunchConfigurations",
                       "PushEnvironment", "PushLaunchConfigurations", "RegisterEventHandler", "ResetEnvironment", "ResetLaunchConfigurations",
                       "SetEnvironmentVariable", "SetLaunchConfiguration", "Shutdown", "TimerAction", "UnregisterEventHandler",
                       "UnsetEnvironmentVariable", "UnsetLaunchConfiguration"},
    "launch.substitutions": {"AllSubstitution", "AndSubstitution", "AnySubstitution", "AnonName", "Command", "EqualsSubstitution", "EnvironmentVariable",
                            "FileContent", "FindExecutable", "IfElseSubstitution", "LaunchConfiguration", "LaunchLogDir", "LocalSubstitution",
                            "NotSubstitution", "NotEqualsSubstitution", "OrSubstitution", "PathJoinSubstitution", "PathSubstitution", "PythonExpression",
                            "SubstitutionFailure", "TextSubstitution", "ThisLaunchFile", "ThisLaunchFileDir"},
    "launch_ros.actions": {"ComposableNodeContainer", "LifecycleNode", "LifecycleTransition", "LoadComposableNodes", "Node", "PushRosNamespace",
                          "RosTimer", "SetParameter", "SetParametersFromFile", "SetRemap", "SetUseSimTime"},
}
# band.launch.py 允许 import 的名字(其余名字桩里只是占位, 用来对齐 Humble 的导出面)
IMPORTED = {"launch": "LaunchDescription", "launch.actions": {"DeclareLaunchArgument", "OpaqueFunction"}, "launch.substitutions": "LaunchConfiguration",
            "launch_ros.actions": "Node"}
RULE = re.compile(r"^\w+:=[^\s]+$")  # rcl 能解析的参数覆盖规则: name:=value, value 非空


class Rec:
    """桩对象的通用记录: kind + 位置参数 + 关键字参数, 便于断言。"""

    def __init__(self, kind, *items, **kwargs):
        self.kind, self.items, self.kwargs = kind, items, kwargs

    def __repr__(self):
        return f"{self.kind}{self.items}{self.kwargs if self.kwargs else ''}"


class SubstitutionFailure(Exception):
    """launch.substitutions.SubstitutionFailure 的桩: Humble 的 LaunchConfiguration.perform 对没声明的名字抛它(不是 KeyError)。"""


class LC:
    """LaunchConfiguration 的桩: perform 时按 Humble 的做法从 context.launch_configurations 取值(没声明过的名字抛 SubstitutionFailure;
    给了 default 就返回 default)。"""

    def __init__(self, variable_name, *, default=None):
        self.name = variable_name
        self.default = default

    def __eq__(self, other):
        return isinstance(other, LC) and other.name == self.name

    def __hash__(self):
        return hash(("LC", self.name))

    def perform(self, context):
        if self.name not in context.launch_configurations:
            if self.default is None:
                raise SubstitutionFailure(f"launch configuration '{self.name}' does not exist")
            return self.default
        return context.launch_configurations[self.name]

    def __repr__(self):
        return f"LC({self.name})"


class FakeContext:
    """LaunchContext 的最小替身: 只带 launch_configurations(参数名 → 字符串值)。"""

    def __init__(self, **config):
        self.launch_configurations = dict(config)


class Declare(Rec):
    def __init__(self, name, default_value=None, choices=None, description=""):
        super().__init__("arg", name, default_value=default_value, choices=choices, description=description)
        self.name, self.default = name, default_value


class OpaqueFunction(Rec):
    """OpaqueFunction 的桩: 记住函数, 测试按 launch 的执行顺序调用它(到点才执行, 返回的 actions 才是真正要跑的)。"""

    def __init__(self, function):
        super().__init__("opaque", function)
        self.function = function


class Node(Rec):
    def __init__(self, package, executable=None, name=None, output=None, arguments=None, **kwargs):
        super().__init__("node", package, executable, name=name, output=output, arguments=list(arguments or []), **kwargs)
        self.arguments = self.kwargs["arguments"]


def resolve(value, context):
    """perform_substitutions 的最小版: 字符串原样; 替换对象 / 替换列表按 context 求值后拼成一个 argv 元素。"""
    if isinstance(value, (list, tuple)):
        return "".join(resolve(v, context) for v in value)
    if isinstance(value, str):
        return value
    return value.perform(context)


def install_stubs():
    """安装最小桩模块, 导出面 = Humble 的导出面。"""
    stubs = {name: types.ModuleType(name) for name in STUB_MODULES}
    launch, actions, subs, ros, ros_actions = (stubs[n] for n in STUB_MODULES)
    launch.LaunchDescription = lambda items: Rec("ld", *items)
    actions.DeclareLaunchArgument = Declare
    actions.OpaqueFunction = OpaqueFunction
    subs.LaunchConfiguration = LC
    subs.SubstitutionFailure = SubstitutionFailure
    ros_actions.Node = Node
    for mod, names in ((launch, HUMBLE_EXPORTS["launch"]), (actions, HUMBLE_EXPORTS["launch.actions"]), (subs, HUMBLE_EXPORTS["launch.substitutions"]),
                       (ros_actions, HUMBLE_EXPORTS["launch_ros.actions"])):
        for extra in set(dir(mod)) - set(names) - {n for n in dir(types.ModuleType) if not n.startswith("__")}:
            if not extra.startswith("__"):
                delattr(mod, extra)
        mod.__all__ = sorted(names)
        for name in names:
            if not hasattr(mod, name):
                setattr(mod, name, Rec("unused", name))
    sys.modules.update(stubs)


@pytest.fixture
def mod():
    """在桩模块下导入 launch 文件, 导入后把桩模块撤掉(不影响别的测试)。"""
    saved = {name: sys.modules.get(name) for name in STUB_MODULES}
    install_stubs()
    try:
        spec = importlib.util.spec_from_file_location("home_care_band_launch_under_test", LAUNCH_FILE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module._stubs = {n: sys.modules[n] for n in STUB_MODULES}
        return module
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


def declared_defaults(mod) -> dict:
    return {e.name: e.default for e in mod.generate_launch_description().items if e.kind == "arg"}


def nodes_with_argv(mod, **overrides):
    """按 launch 的执行顺序拿到 Node 与最终 argv: 先看 LaunchDescription 顶层, 再调 OpaqueFunction(它返回的才是到点执行的 action)。"""
    context = FakeContext(**{**declared_defaults(mod), **overrides})
    entities = list(mod.generate_launch_description().items)
    for e in list(entities):
        if e.kind == "opaque":
            entities += e.function(context)
    return [(e, [resolve(a, context) for a in e.arguments]) for e in entities if e.kind == "node"]


def test_declares_the_same_arguments_and_defaults_as_the_node(mod):
    """声明齐全: launch 的参数与默认值 = band_node.py 里 declare_parameter 的参数与默认值(空值不传, 靠的就是两边默认值一致)。"""
    node_text = NODE_FILE.read_text(encoding="utf-8")
    declared_in_node = {m.group(1): m.group(2).strip('"') for m in re.finditer(r'\("(\w+)",\s*("[^"]*"|[\d.]+)\)', node_text.split("declare_parameter")[0])}
    assert declared_in_node, "band_node.py 里没找到 declare_parameter 的参数表"
    assert declared_defaults(mod) == {"source": "fake", "address": "", "device_id": "A01", "rate_hz": "1.0", "stale_s": "10.0", "profile": "normal"}
    assert declared_defaults(mod) == declared_in_node


def test_default_values_omit_empty_address(mod):
    nodes = nodes_with_argv(mod)
    assert len(nodes) == 1
    node, argv = nodes[0]
    assert node.items == ("home_care_band", "band") and node.kwargs["name"] == "home_care_band"
    assert argv == ["--ros-args", "-p", "source:=fake", "-p", "device_id:=A01", "-p", "rate_hz:=1.0", "-p", "stale_s:=10.0", "-p", "profile:=normal"]
    assert not [a for a in argv if "address" in a], f"address 默认空串, 不能传 -p address:= (rcl 解析不了): {argv}"


def test_nonempty_address_is_one_rule_right_after_p_flag(mod):
    _, argv = nodes_with_argv(mod, address="AA:BB")[0]
    i = argv.index("address:=AA:BB")  # 完整规则独占一条 argv, 不是 -p address:=AA:BB 合在一条(rcl 只认 -p 后面紧跟下一条元素)
    assert argv[i - 1] == "-p" and argv.count("address:=AA:BB") == 1
    assert argv == ["--ros-args", "-p", "source:=fake", "-p", "address:=AA:BB", "-p", "device_id:=A01", "-p", "rate_hz:=1.0", "-p", "stale_s:=10.0",
                    "-p", "profile:=normal"]


@pytest.mark.parametrize("overrides", [{}, {"address": "AA:BB"}, {"source": "bleak", "address": "C4:11:00:00:00:01", "rate_hz": "2.0", "profile": "emergency"}])
def test_every_p_flag_is_followed_by_one_complete_rule(mod, overrides):
    """每个 -p 后面紧跟一条完整的 name:=value(非空), 规则条数 = 非空参数个数; -p 只出现在 --ros-args 之后。"""
    _, argv = nodes_with_argv(mod, **overrides)[0]
    assert argv[0] == "--ros-args"
    rules = [a for a in argv[1:] if a != "-p"]
    assert argv[1:] == [x for pair in zip(["-p"] * len(rules), rules) for x in pair], argv  # 严格交替: -p, 规则, -p, 规则 ...
    assert all(RULE.match(r) for r in rules), argv
    values = {**declared_defaults(mod), **overrides}
    assert sorted(r.split(":=", 1)[0] for r in rules) == sorted(name for name, v in values.items() if v != "")
    assert not [a for a in argv if a.startswith("-p") and a != "-p"], f"不要用 -p name:=value 合成一条的写法: {argv}"


def test_parameters_are_built_at_launch_time_by_opaque_function(mod):
    """机制: 顶层只有参数声明 + OpaqueFunction, Node 由它在执行时返回(执行时才知道值是不是空, 空值不传)。"""
    ld = mod.generate_launch_description()
    opaque = [e for e in ld.items if e.kind == "opaque"]
    assert not [e for e in ld.items if e.kind == "node"], "Node 不能直接写在 LaunchDescription 顶层(那里拿不到配置值, 空值没法跳过)"
    assert len(opaque) == 1 and callable(opaque[0].function)
    assert len(nodes_with_argv(mod)) == 1


def test_imports_match_humble_export_surface():
    imported = set()
    for node in ast.parse(LAUNCH_FILE.read_text(encoding="utf-8")).body:
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith(("launch", "launch_ros")):
            imported |= {(node.module, alias.name) for alias in node.names}
    assert imported
    for module, name in imported:
        assert name in HUMBLE_EXPORTS.get(module, ()), f"{module} 不导出 {name}(Humble)"
        allowed = IMPORTED.get(module, ())
        assert name in (allowed if isinstance(allowed, (set, frozenset)) else {allowed}), f"{module}.{name}: 桩没实现这个名字, 要用先在 install_stubs 里补"


def test_launch_file_parses_as_python_310():
    ast.parse(LAUNCH_FILE.read_text(encoding="utf-8"), feature_version=(3, 10))


def test_lc_stub_matches_humble_semantics(mod):
    """桩按 Humble(launch/substitutions/launch_configuration.py): LaunchConfiguration.perform 对没声明的名字抛 SubstitutionFailure
    (不是 KeyError), 给了 default 就返回 default; perform 返回的是原样的字符串, 所以 band.launch.py 的 `value != ""` 判空才成立。"""
    subs = mod._stubs["launch.substitutions"]
    with pytest.raises(subs.SubstitutionFailure):
        subs.LaunchConfiguration("nope").perform(FakeContext(source="fake"))
    assert subs.LaunchConfiguration("nope", default="x").perform(FakeContext(source="fake")) == "x"
    assert subs.LaunchConfiguration("address").perform(FakeContext(address="")) == ""
