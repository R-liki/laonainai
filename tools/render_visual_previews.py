#!/usr/bin/env python3
"""从真实生成资产渲染 CPU 预览（不是 Gazebo 截图）。依赖 numpy/matplotlib/Pillow。"""
from __future__ import annotations

import math
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.colors import LightSource
from mpl_toolkits.mplot3d.art3d import Poly3DCollection
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "home_care_ws/src/home_care_gazebo"
sys.path.insert(0, str(ROOT / "tools"))
from refine_actor import parse_geometry, q  # noqa: E402

OUT = ROOT / "docs/evidence"


def material_colors(mtl_path):
    result, current = {}, None
    for line in Path(mtl_path).read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if not fields:
            continue
        if fields[0] == "newmtl":
            current = fields[1]
            result[current] = np.array([0.6, 0.6, 0.6])
        elif fields[0] == "Kd" and current:
            result[current] = np.array(list(map(float, fields[1:4])))
        elif fields[0] == "map_Kd" and current:
            image = Image.open(mtl_path.parent / fields[1]).convert("RGB").resize((1, 1))
            result[current] = result[current] * np.asarray(image)[0, 0] / 255.0
    return result


def load_obj(path, colors):
    vertices, faces, materials = [], [], []
    material = "default"
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if not fields:
            continue
        if fields[0] == "v":
            vertices.append(tuple(map(float, fields[1:4])))
        elif fields[0] == "usemtl":
            material = fields[1]
        elif fields[0] == "f":
            ids = [int(v.split("/")[0]) - 1 for v in fields[1:]]
            for i in range(1, len(ids) - 1):
                faces.append((ids[0], ids[i], ids[i + 1]))
                materials.append(material)
    return np.asarray(vertices), np.asarray(faces, dtype=int), materials


def add_mesh(ax, vertices, faces, materials, colors, transform=None):
    if transform is not None:
        vertices = vertices @ transform[:3, :3].T + transform[:3, 3]
    if not len(faces):
        return
    triangles = vertices[faces]
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    lengths = np.linalg.norm(normals, axis=1)
    normals /= np.maximum(lengths[:, None], 1e-12)
    light = np.array([-0.35, -0.45, 0.82])
    light /= np.linalg.norm(light)
    intensity = 0.48 + 0.52 * np.abs(normals @ light)
    base = np.asarray([colors.get(m, np.array([0.55, 0.58, 0.62])) for m in materials])
    rgba = np.ones((len(faces), 4))
    rgba[:, :3] = np.clip(base * intensity[:, None], 0, 1)
    collection = Poly3DCollection(triangles, facecolors=rgba, edgecolors="none", linewidths=0)
    ax.add_collection3d(collection)


def view(ax, vertices, elev=26, azim=-55, margin=0.04):
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    center = (low + high) / 2
    span = max(high - low) * 0.55 + margin
    ax.set_xlim(center[0] - span, center[0] + span)
    ax.set_ylim(center[1] - span, center[1] + span)
    ax.set_zlim(center[2] - span, center[2] + span)
    ax.set_box_aspect((1, 1, 1))
    ax.view_init(elev=elev, azim=azim)
    ax.set_axis_off()


def rpy(r, p, y):
    cr, sr, cp, sp, cy, sy = math.cos(r), math.sin(r), math.cos(p), math.sin(p), math.cos(y), math.sin(y)
    rx = np.array([[1, 0, 0], [0, cr, -sr], [0, sr, cr]])
    ry = np.array([[cp, 0, sp], [0, 1, 0], [-sp, 0, cp]])
    rz = np.array([[cy, -sy, 0], [sy, cy, 0], [0, 0, 1]])
    return rz @ ry @ rx


def origin(element):
    if element is None:
        return np.eye(4)
    xyz = list(map(float, element.get("xyz", "0 0 0").split()))
    roll, pitch, yaw = map(float, element.get("rpy", "0 0 0").split())
    result = np.eye(4)
    result[:3, :3] = rpy(roll, pitch, yaw)
    result[:3, 3] = xyz
    return result


def axis_rotation(axis, angle):
    axis = np.asarray(axis, dtype=float)
    axis /= np.linalg.norm(axis)
    x, y, z = axis
    c, s, v = math.cos(angle), math.sin(angle), 1 - math.cos(angle)
    return np.array([[x*x*v+c, x*y*v-z*s, x*z*v+y*s], [y*x*v+z*s, y*y*v+c, y*z*v-x*s], [z*x*v-y*s, z*y*v+x*s, z*z*v+c]])


def robot_parts():
    root = ET.parse(PKG / "urdf/home_robot_single_arm.urdf").getroot()
    values = {j.get("name"): float(j.find("state_interface/param").text or 0)
              for j in root.findall("ros2_control/joint") if j.find("state_interface/param") is not None}
    joints = root.findall("joint")
    children = {}
    for joint in joints:
        children.setdefault(joint.find("parent").get("link"), []).append(joint)
    parts = []

    def walk(link, matrix):
        for visual in root.findall(f"link[@name='{link}']/visual"):
            mesh = visual.find("geometry/mesh")
            if mesh is None:
                continue
            uri = mesh.get("filename")
            name, resource = uri[len("model://"):].split("/", 1)
            vertices, faces, materials = load_obj(PKG / "models" / name / resource, COLORS)
            parts.append((vertices, faces, materials, matrix @ origin(visual.find("origin"))))
        for joint in children.get(link, []):
            child_matrix = matrix @ origin(joint.find("origin"))
            kind = joint.get("type")
            if kind in {"revolute", "continuous", "prismatic"}:
                value = values.get(joint.get("name"), 0.0)
                motion = np.eye(4)
                axis = list(map(float, joint.find("axis").get("xyz").split()))
                if kind == "prismatic":
                    motion[:3, 3] = np.asarray(axis) * value
                else:
                    motion[:3, :3] = axis_rotation(axis, value)
                child_matrix = child_matrix @ motion
            walk(joint.find("child").get("link"), child_matrix)
    walk("base_footprint", np.eye(4))
    return parts


def actor_parts():
    root = ET.parse(PKG / "models/elder_actor/walk.dae").getroot()
    _, _, vertices, triangles, _ = parse_geometry(root)
    bind = np.array(list(map(float, root.find(f".//{q('bind_shape_matrix')}").text.split()))).reshape(4, 4)
    palette = {"skin-mat": np.array([0.80, 0.60, 0.46]), "sweater-green": np.array([0.37, 0.50, 0.36]),
               "jeans-blue": np.array([0.24, 0.32, 0.46]), "eyes-white": np.array([0.85, 0.85, 0.85]),
               "eyes-brown": np.array([0.20, 0.08, 0.035]), "eyes-black": np.array([0.01, 0.01, 0.01])}
    return [(np.asarray(vertices), np.asarray([t[:3] for t in triangles], dtype=int), [t[3][0] for t in triangles], bind)]


def world_parts():
    root = ET.parse(PKG / "worlds/home.world").getroot()
    parts = []
    for model in root.findall(".//model"):
        if model.get("name") == "ground":
            continue  # Matplotlib 的大平面 z-sort 会遮住全屋；仅预览隐藏，world 不改。
        pose = list(map(float, (model.findtext("pose") or "0 0 0 0 0 0").split()))
        matrix = origin(ET.Element("origin", xyz=" ".join(map(str, pose[:3])), rpy=" ".join(map(str, pose[3:]))))
        for visual in model.findall(".//visual"):
            mesh = visual.find("geometry/mesh/uri")
            if mesh is None:
                continue
            name, resource = (mesh.text or "")[len("model://"):].split("/", 1)
            vertices, faces, materials = load_obj(PKG / "models" / name / resource, COLORS)
            parts.append((vertices, faces, materials, matrix @ origin(visual.find("pose"))))
    include = root.find(".//include[uri='model://elder_bed']")
    if include is not None:
        pose = list(map(float, include.findtext("pose").split()))
        matrix = origin(ET.Element("origin", xyz=" ".join(map(str, pose[:3])), rpy=" ".join(map(str, pose[3:]))))
        vertices, faces, materials = load_obj(PKG / "models/elder_bed/meshes/ElderFemale_refined.obj", BED_COLORS)
        parts.append((vertices, faces, materials, matrix))
    return parts


def draw(ax, parts, title, elev=26, azim=-55):
    all_vertices = []
    for vertices, faces, materials, transform in parts:
        add_mesh(ax, vertices, faces, materials, COLORS if materials[0] in COLORS else (BED_COLORS if materials[0] in BED_COLORS else ACTOR_COLORS), transform)
        all_vertices.append(vertices @ transform[:3, :3].T + transform[:3, 3])
    view(ax, np.concatenate(all_vertices), elev, azim)
    ax.set_title(title, fontsize=12, pad=2)


COLORS = material_colors(PKG / "models/home_visuals/meshes/home.mtl")
BED_COLORS = material_colors(PKG / "models/elder_bed/meshes/ElderFemale.mtl")
ACTOR_COLORS = {"skin-mat": np.array([0.80, 0.60, 0.46]), "sweater-green": np.array([0.37, 0.50, 0.36]),
                "jeans-blue": np.array([0.24, 0.32, 0.46]), "eyes-white": np.array([0.85, 0.85, 0.85]),
                "eyes-brown": np.array([0.20, 0.08, 0.035]), "eyes-black": np.array([0.01, 0.01, 0.01])}


def obj_part(relative):
    colors = BED_COLORS if "elder_bed" in relative else COLORS
    vertices, faces, materials = load_obj(PKG / relative, colors)
    return [(vertices, faces, materials, np.eye(4))]


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    fig = plt.figure(figsize=(15, 10), dpi=150, facecolor="#f3f3f1")
    specs = [
        (obj_part("models/home_visuals/meshes/sofa.obj"), "Sofa | bevels + cushions + seams", 24, -58),
        (obj_part("models/home_visuals/meshes/coffee_table.obj"), "Coffee table | bevels + shelf + legs", 28, -58),
        (robot_parts(), "Robot | URDF joint-tree visual binding", 22, -60),
        (obj_part("models/elder_bed/meshes/ElderFemale_refined.obj"), "Bed patient | 30,664 triangles, original AABB", 24, -58),
        (actor_parts(), "Walking actor | 62,508 triangles, 31-joint skin", 15, -65),
    ]
    for index, (parts, title, elev, azim) in enumerate(specs, 1):
        draw(fig.add_subplot(2, 3, index, projection="3d"), parts, title, elev, azim)
    draw(fig.add_subplot(2, 3, 6, projection="3d"), world_parts(), "Home layout | unchanged poses and collision boxes", 56, -58)
    fig.suptitle("laonainai visual-model refinement — CPU mesh previews", fontsize=16, y=0.98)
    fig.text(0.5, 0.012, "Rendered from generated OBJ/DAE/URDF; not a Gazebo runtime screenshot. Material maps use average colors; ground hidden only in the home overview.", ha="center", fontsize=9, color="#555555")
    fig.subplots_adjust(left=0.01, right=0.99, top=0.94, bottom=0.045, wspace=0.02, hspace=0.08)
    path = OUT / "visual_models_preview.png"
    fig.savefig(path, facecolor=fig.get_facecolor())
    plt.close(fig)
    print(path)


if __name__ == "__main__":
    main()
