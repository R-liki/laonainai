"""pytest 公共设置: 把包根目录加进 sys.path(ament_python 的 Python 包就在 ROS 包目录下), 共享的相机 / 策略夹具。

    python3 -m pytest -q home_care_ws/src/home_care_vision/test     # 不需要 ROS / numpy / torch / 相机
"""
import sys
from pathlib import Path

import pytest

PKG_ROOT = Path(__file__).resolve().parents[1]
if str(PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(PKG_ROOT))

from home_care_vision.geometry import default_camera  # noqa: E402
from home_care_vision.privacy import ImagePolicy  # noqa: E402


@pytest.fixture
def cam():
    """URDF 里头部相机的模型(1280×960, hfov 66°, 高 1.10 m, 俯角 40°, 光心 x = -0.06)。"""
    return default_camera()


@pytest.fixture
def policy():
    return ImagePolicy()
