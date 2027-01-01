"""geometry 的单测: 内参、射线与平面求交的数值(与独立公式对照)、左右 / 远近符号约定、地平线、无效情形、深度分支,
以及本包相机常量与真实 URDF 的一致性。不需要 ROS / numpy / 相机。"""
import math
import re
from pathlib import Path

import pytest

from home_care_vision import geometry as geo
from home_care_vision.detector import FakeDetector
from home_care_vision.geometry import (COFFEE_TABLE_Z, CameraModel, default_camera, depth_estimate, estimate_position,
                                       ground_estimate, horizon_row, intrinsics_from_fov)

REPO = Path(__file__).resolve().parents[4]
URDFS = sorted((REPO / "home_care_ws" / "src" / "home_care_gazebo" / "urdf").glob("*.urdf")) if (REPO / "home_care_ws" / "src" / "home_care_gazebo").exists() else []


def test_intrinsics_from_fov_is_pinhole_with_central_principal_point():
    fx, fy, cx, cy = intrinsics_from_fov(1280, 960, 66.0)
    assert fx == pytest.approx(640 / math.tan(math.radians(33)), rel=1e-9) and fy == fx and (cx, cy) == (640, 480)
    with pytest.raises(ValueError):
        intrinsics_from_fov(0, 960, 66)
    with pytest.raises(ValueError):
        intrinsics_from_fov(1280, 960, 180)


def test_default_camera_matches_urdf_and_whole_image_looks_down():
    cam = default_camera()  # URDF: 1280×960, hfov 66°, 高 1.10, 俯角 40°, 光心 x -0.06
    assert cam.fx == pytest.approx(985.51, abs=0.01) and cam.cx == 640 and cam.cy == 480 and cam.pitch_down_deg == 40.0
    assert cam.height_m == 1.10 and cam.x_m == -0.06 and cam.y_m == 0.0
    assert horizon_row(cam) == pytest.approx(480 - cam.fy * math.tan(math.radians(40)), abs=1e-9)  # 地平线在图像上方: 每个像素的射线都朝下
    assert horizon_row(cam) < 0


def test_principal_point_is_straight_ahead_at_independent_range(cam):
    """底边中点 = 主点像素 (640, 480): 正前方, 距离 = x_cam + 高度 / tan(俯角)(独立公式)。"""
    e = ground_estimate((639, 0, 2, 480), cam)
    assert e.valid and e.reason == "" and (e.u, e.v) == (640, 480)
    assert e.range_m == pytest.approx(-0.06 + 1.10 / math.tan(math.radians(40)), rel=1e-9) and e.x == pytest.approx(e.range_m) and e.y == pytest.approx(0, abs=1e-12)
    assert e.bearing_robot_deg == pytest.approx(0, abs=1e-9) and e.bearing_cam_deg == pytest.approx(0, abs=1e-9)
    assert e.z == 0.0 and e.slant_m == pytest.approx(1.10 / math.sin(math.radians(40)), rel=1e-9)  # 沿射线: 高度 / sin(俯角)
    assert e.point() == (e.x, e.y, e.z)


def test_left_is_positive_and_right_is_negative(cam):
    right, left = ground_estimate((899, 0, 2, 480), cam), ground_estimate((379, 0, 2, 480), cam)
    assert right.y < 0 < left.y and right.bearing_robot_deg < 0 < left.bearing_robot_deg and right.bearing_cam_deg < 0 < left.bearing_cam_deg
    assert left.bearing_robot_deg == pytest.approx(-right.bearing_robot_deg, abs=1e-9) and left.range_m == pytest.approx(right.range_m, rel=1e-9)  # 相机在中线上 → 对称
    assert abs(left.bearing_cam_deg) < abs(left.bearing_robot_deg)  # 相机在机器人原点后方 0.06 m: 目标相对光轴更"正", 相对原点更偏


def test_lower_pixel_is_nearer_and_plane_height_shortens_range(cam):
    near, far = ground_estimate((639, 0, 2, 960), cam), ground_estimate((639, 0, 2, 480), cam)
    assert near.range_m < far.range_m and near.slant_m < far.slant_m
    table = ground_estimate((639, 0, 2, 480), cam, COFFEE_TABLE_Z)  # 同一像素打到 0.62 m 高的桌面: 比打到地面近
    assert table.range_m == pytest.approx(-0.06 + 0.48 / math.tan(math.radians(40)), rel=1e-9) and table.z == COFFEE_TABLE_Z and table.range_m < far.range_m


def test_bigger_pitch_or_height_pushes_the_hit_point_away():
    flat = CameraModel(500, 500, 320, 240, 1.10, 10.0, 640, 480)
    steep = CameraModel(500, 500, 320, 240, 1.10, 60.0, 640, 480)
    assert horizon_row(flat) == pytest.approx(240 - 500 * math.tan(math.radians(10)), abs=1e-9) == pytest.approx(151.8, abs=0.1)
    assert ground_estimate((319, 0, 2, 240), steep).range_m < ground_estimate((319, 0, 2, 240), flat).range_m
    high = CameraModel(500, 500, 320, 240, 1.60, 40.0, 640, 480)  # 同样俯角 40°, 相机更高 → 打到地面更远
    assert ground_estimate((319, 0, 2, 240), high).range_m > ground_estimate((319, 0, 2, 240), steep).range_m


def test_bbox_bottom_center_is_clamped_to_the_image(cam):
    """框超出图像边界: 底边中点裁到 [0, W]×[0, H], 与手动裁过的框结果相同。"""
    over, clamped = ground_estimate((-50, 900, 200, 200), cam), ground_estimate((0, 0, 2, 960), cam)
    assert over.valid and (over.u, over.v) == (50, 960) and clamped.valid and (clamped.u, clamped.v) == (1, 960)
    assert over.range_m == pytest.approx(ground_estimate((49, 0, 2, 960), cam).range_m, rel=1e-9)  # u = x + w/2 = 50


def test_invalid_cases_report_a_reason(cam):
    assert ground_estimate((0, 0, 0, 10), cam).valid is False and ground_estimate((0, 0, 0, 10), cam).reason
    assert not ground_estimate((0, 0, 0, 10), cam).valid and ground_estimate((0, 0, 0, 10), cam).point() is None
    high_plane = ground_estimate((639, 0, 2, 480), cam, 1.10)
    assert high_plane.valid is False and "平面" in high_plane.reason and high_plane.range_m is None
    small = CameraModel(500, 500, 320, 240, 1.10, 10.0, 640, 480)  # 俯角只有 10°: 地平线在第 151.8 行, 它以上的框射线朝上
    above = ground_estimate((100, 0, 50, 100), small)
    assert above.valid is False and "地平线" in above.reason and above.bearing_robot_deg is None
    assert ground_estimate((100, 0, 50, 300), small).valid  # 底边在 300 行(地平线以下)就有效


def test_depth_estimate_uses_center_pixel_and_given_slant(cam):
    """有深度时不做平面假设: 用框中心 (125, 150) 的射线, 直线距离 = depth_m。"""
    d = 1.5
    e = depth_estimate((100, 100, 50, 100), cam, d)
    rx, ry, rz = (125 - cam.cx) / cam.fx, (150 - cam.cy) / cam.fy, 1.0  # 光学系射线
    p = math.radians(40)
    bx, by, bz = math.cos(p) - math.sin(p) * ry, -rx, -math.sin(p) - math.cos(p) * ry  # 机器人系射线(与模块同公式, 手算)
    t = d / math.sqrt(bx * bx + by * by + bz * bz)
    assert e.valid and e.slant_m == d and e.range_m == pytest.approx(math.hypot(cam.x_m + t * bx, t * by), rel=1e-9)
    assert e.z == pytest.approx(cam.height_m + t * bz, rel=1e-9) and e.z < cam.height_m  # 朝下的射线: 落点比相机低
    assert estimate_position((100, 100, 50, 100), cam, 0.0, d) == e and estimate_position((100, 100, 50, 100), cam, 0.0, None) == ground_estimate((100, 100, 50, 100), cam)
    assert depth_estimate((0, 0, 10, 0), cam, d).valid is False and depth_estimate((0, 0, 10, 10), cam, 0).valid is False


def test_camera_model_validation_and_camera_info():
    for bad in [dict(fx=0), dict(fy=-1), dict(height_m=0), dict(pitch_down_deg=90), dict(pitch_down_deg=-1), dict(width=0), dict(height=-5)]:
        with pytest.raises(ValueError):
            CameraModel(**{**dict(fx=1, fy=1, cx=0, cy=0, height_m=1, pitch_down_deg=0), **bad})
    k = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    k[0], k[4], k[2], k[5] = 700.5, 701.5, 320, 240  # 3×3 内参矩阵(行优先): 只取 k[0], k[4], k[2], k[5]
    m = geo.camera_from_camera_info(k, 640, 480, 1.10, 40.0, -0.06)
    assert (m.fx, m.fy, m.cx, m.cy, m.width, m.height, m.x_m) == (700.5, 701.5, 320.0, 240.0, 640, 480, -0.06)


@pytest.mark.parametrize("path", URDFS, ids=[p.name for p in URDFS])
def test_package_camera_constants_match_the_real_urdf(path):
    """本包默认相机参数(来自 tools/home_layout.py 的 ROBOT["camera"])要与生成出来的 URDF 相机一致, 否则距离估计全错。"""
    text = path.read_text(encoding="utf-8")
    sensor = re.search(r"<sensor\b[^>]*type=['\"]camera['\"][^>]*>(.*?)</sensor>", text, re.S)
    joint = re.search(r"<joint name='head_camera_joint'[^>]*>(?:(?!</joint>).)*?<origin xyz='([-0-9.]+) ([-0-9.]+) ([-0-9.]+)' rpy='([-0-9.]+) ([-0-9.]+) ([-0-9.]+)'", text, re.S)
    assert sensor and joint, f"{path.name} 里找不到相机 sensor / head_camera_joint"
    w, h = int(re.search(r"<width>(\d+)</width>", sensor.group(1)).group(1)), int(re.search(r"<height>(\d+)</height>", sensor.group(1)).group(1))
    hfov_deg = math.degrees(float(re.search(r"<horizontal_fov>([\d.]+)</horizontal_fov>", sensor.group(1)).group(1)))
    assert (w, h) == (geo.URDF_CAMERA["width"], geo.URDF_CAMERA["height"]) and hfov_deg == pytest.approx(geo.URDF_CAMERA["hfov_deg"], abs=0.01)
    x, y, z, _, pitch, _ = map(float, joint.groups())
    assert x == pytest.approx(geo.URDF_CAMERA["x_m"], abs=1e-6) and y == pytest.approx(0, abs=1e-6) and z == pytest.approx(geo.URDF_CAMERA["height_m"], abs=1e-6)
    assert math.degrees(pitch) == pytest.approx(geo.URDF_CAMERA["pitch_down_deg"], abs=0.01)  # 只有俯仰, 无滚转 / 偏航(geometry 的假设)


def test_fake_script_gives_plausible_distances(cam):
    """假检测器剧本的框, 按茶几平面 / 地面估算出的距离落在剧本设计的范围(演示值, 非实测)。"""
    table = [estimate_position(d.bbox, cam, COFFEE_TABLE_Z).range_m for d in FakeDetector("table", jitter_px=0).detect(None)]
    far = [estimate_position(d.bbox, cam, COFFEE_TABLE_Z).range_m for d in FakeDetector("table_far", jitter_px=0).detect(None)]
    person = [estimate_position(d.bbox, cam, 0.0).range_m for d in FakeDetector("person", jitter_px=0).detect(None) if d.is_person()]
    assert all(0.8 <= r <= 1.0 for r in table) and all(1.1 <= r <= 1.3 for r in far) and all(0.55 <= r <= 0.75 for r in person)
    assert table[1] == pytest.approx(table[0], abs=0.05)  # 三件物品都在同一行(同一距离), 只是左右不同
