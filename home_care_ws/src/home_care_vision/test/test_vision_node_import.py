"""vision_node(包里唯一 import rclpy 的文件)在**没有 ROS 2** 的机器上能做的检查: 语法可编译、导入时给出清楚的中文报错、
只有它 import rclpy、日志不写图像内容。有 rclpy 的机器(目标机)上导入测试会跳过, 节点运行见 README 的目标机验证步骤。

    python3 -m pytest -q home_care_ws/src/home_care_vision/test
"""
import ast
import importlib
import importlib.util
import re
import sys
from pathlib import Path

import pytest

from home_care_vision import geometry as geo  # conftest 已把包根加进 sys.path

PKG = Path(__file__).resolve().parents[1]
PY_DIR = PKG / "home_care_vision"
REPO = PKG.parents[2]
RCLPY_IMPORT = re.compile(r"^\s*(?:import|from)\s+(rclpy|sensor_msgs|std_msgs|tf2_ros)\b", re.M)


def test_vision_node_is_the_only_file_importing_ros2_modules():
    files = sorted(PY_DIR.glob("*.py"))
    assert "vision_node.py" in {f.name for f in files} and len(files) >= 6
    for f in files:
        has_ros = bool(RCLPY_IMPORT.search(f.read_text(encoding="utf-8")))
        assert has_ros == (f.name == "vision_node.py"), f"{f.name}: {'不应' if f.name != 'vision_node.py' else '必须'} import ROS 2 模块"


def test_vision_node_and_launch_file_compile():
    for path in (PY_DIR / "vision_node.py", PKG / "launch" / "vision.launch.py", PKG / "setup.py"):
        compile(path.read_text(encoding="utf-8"), str(path), "exec")


def test_importing_vision_node_without_ros2_gives_a_clear_error():
    if importlib.util.find_spec("rclpy") is not None:
        pytest.skip("本机有 rclpy: 节点能正常导入, 真正的运行要到目标机验证")
    sys.modules.pop("home_care_vision.vision_node", None)
    importlib.invalidate_caches()
    with pytest.raises(ModuleNotFoundError) as err:
        importlib.import_module("home_care_vision.vision_node")
    msg = str(err.value)
    assert "rclpy" in msg and "ROS 2" in msg and "目标机" in msg and "pytest" in msg  # 说明缺什么、去哪运行、本机能跑什么
    assert isinstance(err.value.__cause__, ModuleNotFoundError) and err.value.__cause__.name == "rclpy"
    assert "home_care_vision.vision_node" not in sys.modules
    import home_care_vision.detector  # noqa: F401  节点导入失败不影响纯逻辑模块
    assert "home_care_vision.vision_node" not in sys.modules


def test_vision_node_logs_never_contain_image_content():
    src = (PY_DIR / "vision_node.py").read_text(encoding="utf-8")
    log_lines = [line for line in src.splitlines() if "get_logger()" in line or "self._warn(" in line]
    assert len(log_lines) >= 6
    for line in log_lines:
        assert not re.search(r"msg\.data|\bframe\b|\bimg\b|\bbgr\b", line), line  # 日志只写计数 / 标签 / 编码名, 不碰像素数据


def test_vision_node_source_keeps_the_no_write_rule():
    """节点里连 open( / imwrite / 文件写入都不出现(图像不落盘); 只用内存数组与话题。"""
    src = (PY_DIR / "vision_node.py").read_text(encoding="utf-8")
    for pat in (r"\bopen\(", r"imwrite", r"\.save\(", r"base64", r"\.write\(", r"\bpathlib\b", r"\bos\.", r"\bshutil\b"):
        assert not re.search(pat, src), pat


def _assigned_dict(source: str, name: str) -> dict:
    """不导入模块, 用 AST 取出模块级字典赋值 `name = {...}` 里能字面求值的键值(不能字面求值的值记成 None)。"""
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets) and isinstance(node.value, ast.Dict):
            out = {}
            for key, value in zip(node.value.keys, node.value.values):
                try:
                    out[ast.literal_eval(key)] = ast.literal_eval(value)
                except (ValueError, SyntaxError):
                    out[ast.literal_eval(key)] = None
            return out
    raise AssertionError(f"源码里找不到 {name} = {{...}}")


def test_launch_arguments_are_all_declared_node_parameters():
    """launch 传的 -p 名字必须是节点声明过的参数(除 rclpy 自动声明的 use_sim_time), 否则会被 rclpy 拒绝 / 静默忽略。"""
    launch_args = _assigned_dict((PKG / "launch" / "vision.launch.py").read_text(encoding="utf-8"), "ARGS")
    node_params = _assigned_dict((PY_DIR / "vision_node.py").read_text(encoding="utf-8"), "DEFAULTS")
    assert {"detector", "device_id", "publish_item_pose", "fake_yaw", "use_sim_time"} <= set(launch_args) and "fake_yaw" in node_params
    assert set(launch_args) - {"use_sim_time"} <= set(node_params), set(launch_args) - set(node_params) - {"use_sim_time"}
    assert launch_args["detector"] == "fake" and launch_args["publish_item_pose"] == "false" and launch_args["device_id"] == "A01"  # 默认: 假检测器, 不碰 ITEM_POSE


def test_node_default_camera_values_match_urdf_constants():
    """节点里写死的相机默认值(内参来源 / 安装位姿)必须等于 geometry.URDF_CAMERA(它又被另一个单测与真实 URDF 核对)。"""
    defaults = _assigned_dict((PY_DIR / "vision_node.py").read_text(encoding="utf-8"), "DEFAULTS")
    for node_key, urdf_key in {"image_width": "width", "image_height": "height", "hfov_deg": "hfov_deg", "camera_x_m": "x_m",
                               "camera_height_m": "height_m", "camera_pitch_deg": "pitch_down_deg"}.items():
        assert defaults[node_key] == pytest.approx(geo.URDF_CAMERA[urdf_key]), node_key
    assert defaults["item_plane_z"] is None and defaults["publish_item_pose"] is False  # geo.COFFEE_TABLE_Z 不是字面值 → None; ITEM_POSE 默认关


def test_node_default_camera_topic_follows_urdf_camera_name():
    """话题名按 gazebo_ros_camera 插件的约定 /<camera_name>/image_raw; camera_name 取自真实 URDF, 且与 ArUco 节点订阅的一致。"""
    defaults = _assigned_dict((PY_DIR / "vision_node.py").read_text(encoding="utf-8"), "DEFAULTS")
    urdf_dir = REPO / "home_care_ws" / "src" / "home_care_gazebo" / "urdf"
    urdfs = sorted(urdf_dir.glob("*.urdf"))
    if not urdfs:
        pytest.skip("仓库里没有 home_care_gazebo 的 URDF")
    for path in urdfs:
        m = re.search(r"<camera_name>([^<]+)</camera_name>", path.read_text(encoding="utf-8"))
        assert m, path.name
        assert defaults["camera_topic"] == f"/{m.group(1)}/image_raw" and defaults["camera_info_topic"] == f"/{m.group(1)}/camera_info", path.name
    aruco = REPO / "home_care_ws" / "src" / "home_care_bridge" / "home_care_bridge" / "item_detector_node.py"
    if aruco.exists():  # 与现有 ArUco 节点订阅同一话题(它已在目标机跑通)
        assert '"/head_camera/image_raw"' in aruco.read_text(encoding="utf-8") and defaults["camera_topic"] == "/head_camera/image_raw"
