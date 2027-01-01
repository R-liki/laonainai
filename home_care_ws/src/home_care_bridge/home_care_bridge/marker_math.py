"""ArUco 角点 → 物体位姿的几何(不依赖 ROS, 便于测试)。

不用 PnP 的深度: 物体顶面高度已知, 直接把角点射线与该水平面求交, 比小标记的 PnP 稳定得多。
"""
from __future__ import annotations

import math


def rotate(q, v):
    """四元数 (x,y,z,w) 旋转向量。"""
    x, y, z, w = q
    tx, ty, tz = 2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])
    return (v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx)


def pixel_on_plane(u, v, k, cam_pos, cam_quat, plane_z):
    """像素射线与 z=plane_z 平面的交点(目标坐标系); 射线不朝下则返回 None。"""
    ray = rotate(cam_quat, ((u - k[2]) / k[0], (v - k[5]) / k[4], 1.0))
    if ray[2] > -1e-3:
        return None
    t = (plane_z - cam_pos[2]) / ray[2]
    return (cam_pos[0] + t * ray[0], cam_pos[1] + t * ray[1])


def item_pose(corners, k, cam_pos, cam_quat, top_z, marker_size):
    """corners: 左上/右上/右下/左下。返回 (x, y, yaw_deg) 或 None(尺寸不符=识别错误或高度不对)。"""
    pts = [pixel_on_plane(u, v, k, cam_pos, cam_quat, top_z) for u, v in corners]
    if any(p is None for p in pts):
        return None
    side = sum(math.dist(pts[i], pts[(i + 1) % 4]) for i in range(4)) / 4
    if abs(side - marker_size) > 0.15 * marker_size:
        return None
    dx = (pts[1][0] + pts[2][0]) - (pts[0][0] + pts[3][0])
    dy = (pts[1][1] + pts[2][1]) - (pts[0][1] + pts[3][1])
    return (sum(p[0] for p in pts) / 4, sum(p[1] for p in pts) / 4, math.degrees(math.atan2(dy, dx)))
