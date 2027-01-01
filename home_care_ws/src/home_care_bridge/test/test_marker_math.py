import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_bridge.marker_math import item_pose, rotate  # noqa: E402

K = [985.0, 0, 640.0, 0, 985.0, 480.0, 0, 0, 1]
POS = (2.2, 2.27, 1.10)


def camera_quat(pitch_deg, yaw_deg):
    """光学系姿态 = Rz(yaw) Ry(pitch) Rx(-90) Rz(-90) 的四元数。"""
    def mul(a, b):
        ax, ay, az, aw = a
        bx, by, bz, bw = b
        return (aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz)
    h = lambda d: math.radians(d) / 2  # noqa: E731
    q = mul((0, 0, math.sin(h(yaw_deg)), math.cos(h(yaw_deg))), (0, math.sin(h(pitch_deg)), 0, math.cos(h(pitch_deg))))
    return mul(q, (-0.5, 0.5, -0.5, 0.5))


def project(p, q):
    v = rotate((-q[0], -q[1], -q[2], q[3]), [p[i] - POS[i] for i in range(3)])
    return (K[0] * v[0] / v[2] + K[2], K[4] * v[1] / v[2] + K[5])


def corners(x, y, yaw, size, z, q):
    c, s, h = math.cos(math.radians(yaw)), math.sin(math.radians(yaw)), size / 2
    return [project((x + c * a - s * b, y + s * a + c * b, z), q) for a, b in ((-h, h), (h, h), (h, -h), (-h, -h))]


def test_round_trip():
    q = camera_quat(40, 90)
    x, y, yaw = item_pose(corners(2.21, 2.73, 118, 0.036, 0.642, q), K, POS, q, 0.642, 0.036)
    assert abs(x - 2.21) < 1e-6 and abs(y - 2.73) < 1e-6 and abs(yaw - 118) < 1e-4


def test_wrong_size_rejected():
    q = camera_quat(40, 90)
    assert item_pose(corners(2.21, 2.73, 118, 0.06, 0.642, q), K, POS, q, 0.642, 0.036) is None
