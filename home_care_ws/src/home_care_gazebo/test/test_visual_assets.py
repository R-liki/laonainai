#!/usr/bin/env python3
"""视觉网格回归：无需 ROS/Gazebo；老人 DAE 存在时额外验证真实蒙皮与动画绑定。"""
import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
AUDIT = ROOT / "tools/check_visual_assets.py"
ACTOR_SOURCE = Path("/usr/share/gazebo-11/media/models/walk.dae")
ACTOR_REFINED = ROOT / "home_care_ws/src/home_care_gazebo/models/elder_actor/walk.dae"


def test_home_visual_assets_and_robot_geometry():
    result = subprocess.run([sys.executable, str(AUDIT)], cwd=ROOT, text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(not ACTOR_SOURCE.is_file() or not ACTOR_REFINED.is_file(), reason="Ubuntu start_all.sh 生成老人 DAE 后执行")
def test_actor_skin_and_animation_binding():
    spec = importlib.util.spec_from_file_location("refine_actor", ROOT / "tools/refine_actor.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    stats = module.validate(ACTOR_SOURCE, ACTOR_REFINED)
    assert stats["joints"] == 31
    assert stats["animations"] == 31
    assert stats["triangles"] > 15000
    assert stats["max_influences"] <= 4
