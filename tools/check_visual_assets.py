#!/usr/bin/env python3
"""视觉资产只读审计：网格/材质/UV/包围盒/标记/物理结构/老人蒙皮。"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "home_care_ws/src/home_care_gazebo"
sys.path.insert(0, str(ROOT / "tools"))
import home_layout as L  # noqa: E402


def read_obj(path):
    positions, texcoords, normals, faces, materials = [], [], [], [], set()
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if not fields:
            continue
        if fields[0] == "v":
            positions.append(tuple(map(float, fields[1:4])))
        elif fields[0] == "vt":
            texcoords.append(fields[1:3])
        elif fields[0] == "vn":
            normals.append(tuple(map(float, fields[1:4])))
        elif fields[0] == "usemtl":
            materials.add(fields[1])
        elif fields[0] == "f":
            refs = []
            for value in fields[1:]:
                parts = value.split("/")
                refs.append((int(parts[0]), int(parts[1]) if len(parts) > 1 and parts[1] else 0,
                             int(parts[2]) if len(parts) > 2 and parts[2] else 0))
            faces.append(refs)
    return np.asarray(positions, dtype=float), texcoords, normals, faces, materials


def audit_obj(path, errors, prefix):
    positions, uvs, normals, faces, materials = read_obj(path)
    if not len(positions) or not faces:
        errors.append(f"{prefix}: 空网格")
        return positions, 0
    if not np.isfinite(positions).all():
        errors.append(f"{prefix}: 顶点包含 NaN/Inf")
    triangles = 0
    for face in faces:
        for ref in face:
            if not (1 <= ref[0] <= len(positions) and 1 <= ref[1] <= len(uvs) and 1 <= ref[2] <= len(normals)):
                errors.append(f"{prefix}: 存在越界 v/vt/vn 索引")
                break
        for i in range(1, len(face) - 1):
            a, b, c = positions[[face[0][0] - 1, face[i][0] - 1, face[i + 1][0] - 1]]
            if np.linalg.norm(np.cross(b - a, c - a)) < 1e-14:
                errors.append(f"{prefix}: 存在零面积三角面")
                break
            triangles += 1
    for normal in normals:
        if not math.isclose(math.sqrt(sum(v * v for v in normal)), 1.0, abs_tol=2e-4):
            errors.append(f"{prefix}: 存在未归一化法线")
            break
    mtllib = MESHES / "home.mtl" if "home_visuals" in str(path) else path.parent / "ElderFemale.mtl"
    mtl_materials, maps = set(), []
    current = None
    for line in mtllib.read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if not fields:
            continue
        if fields[0] == "newmtl":
            current = fields[1]
            mtl_materials.add(current)
        elif fields[0] == "map_Kd":
            maps.append(fields[1])
    if not materials <= mtl_materials:
        errors.append(f"{prefix}: 未定义材质 {materials - mtl_materials}")
    for name in maps:
        if not (mtllib.parent / name).is_file():
            errors.append(f"{prefix}: 贴图缺失 {name}")
    return positions, triangles


def strip_physics_irrelevant(root, world=False):
    for parent in list(root.iter()):
        for child in list(parent):
            if child.tag == "visual" or (world and child.tag in {"scene", "light"}):
                parent.remove(child)
    if not world:
        for gazebo in list(root.iter("gazebo")):
            for material in list(gazebo.findall("material")):
                gazebo.remove(material)
        for parent in list(root.iter()):
            for child in list(parent):
                if child.tag == "gazebo" and len(child) == 0:
                    parent.remove(child)
    for element in root.iter():
        if element.text is not None and not element.text.strip():
            element.text = None
        if element.tail is not None and not element.tail.strip():
            element.tail = None
    return ET.tostring(root, encoding="utf-8")


def urdf_visual_bounds(root):
    """返回每个 link 的视觉整体 AABB，用来验证网格替换没有错位。"""
    result = {}
    for link in root.findall("link"):
        bounds = []
        for visual in link.findall("visual"):
            origin = visual.find("origin")
            xyz = np.array(list(map(float, (origin.get("xyz", "0 0 0") if origin is not None else "0 0 0").split())))
            geometry = visual.find("geometry")
            box, cylinder, mesh = geometry.find("box"), geometry.find("cylinder"), geometry.find("mesh")
            if box is not None:
                half = np.array(list(map(float, box.get("size").split()))) / 2
                low, high = -half, half
            elif cylinder is not None:
                radius, length = float(cylinder.get("radius")), float(cylinder.get("length"))
                low, high = np.array([-radius, -radius, -length / 2]), np.array([radius, radius, length / 2])
            elif mesh is not None:
                name, resource = mesh.get("filename")[len("model://"):].split("/", 1)
                positions, _ = read_obj(PKG / "models" / name / resource, [], allow_plane=False)
                low, high = positions.min(axis=0), positions.max(axis=0)
            else:
                continue
            bounds.append((low + xyz, high + xyz))
        if bounds:
            result[link.get("name")] = (np.min([b[0] for b in bounds], axis=0), np.max([b[1] for b in bounds], axis=0))
    return result


def compare_baseline(errors, baseline_ref):
    targets = [
        ("home_care_ws/src/home_care_gazebo/worlds/home.world", True),
        ("home_care_ws/src/home_care_gazebo/urdf/home_robot_base_only.urdf", False),
        ("home_care_ws/src/home_care_gazebo/urdf/home_robot_single_arm.urdf", False),
    ]
    for relative, world in targets:
        result = subprocess.run(["git", "-C", str(ROOT), "show", f"{baseline_ref}:{relative}"], capture_output=True, text=True)
        if result.returncode:
            errors.append(f"无法读取基线 {baseline_ref}:{relative}: {result.stderr.strip()}")
            continue
        before_root = ET.fromstring(result.stdout)
        after_root = ET.parse(ROOT / relative).getroot()
        before = strip_physics_irrelevant(before_root, world)
        after = strip_physics_irrelevant(after_root, world)
        if before != after:
            errors.append(f"{relative}: 碰撞/关节/位姿/传感器结构与基线不同")
        if not world:
            bounds_a, bounds_b = urdf_visual_bounds(before_root), urdf_visual_bounds(after_root)
            if bounds_a.keys() != bounds_b.keys():
                errors.append(f"{relative}: 带视觉的 link 集合改变")
            for name in bounds_a.keys() & bounds_b.keys():
                for axis in range(3):
                    for bound in range(2):
                        if abs(bounds_a[name][bound][axis] - bounds_b[name][bound][axis]) > 2e-5:
                            errors.append(f"{relative}: {name} 视觉包围盒/绑定原点改变 axis={axis} bound={bound}")


def audit(baseline_ref=None, require_actor=False, actor_source=None):
    errors, stats = [], {}
    manifest_path = MESHES / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    total_triangles = 0
    for name, entry in manifest.items():
        path = MESHES / f"{name}.obj"
        if not path.is_file():
            errors.append(f"缺少视觉网格 {name}.obj")
            continue
        positions, triangles = audit_obj(path, errors, name)
        total_triangles += triangles
        if len(positions):
            size = positions.max(axis=0) - positions.min(axis=0)
            if not np.allclose(size, entry["expected_size"], atol=2e-5, rtol=0):
                errors.append(f"{name}: 包围盒 {size.tolist()} != 原尺寸 {entry['expected_size']}")
    stats["home_meshes"] = len(manifest)
    stats["home_triangles"] = total_triangles

    # world / URDF 中所有 model:// 视觉 URI 必须能解析到真实文件。
    for relative in ("worlds/home.world", "urdf/home_robot_base_only.urdf", "urdf/home_robot_single_arm.urdf"):
        root = ET.parse(PKG / relative).getroot()
        for uri in root.findall(".//mesh/uri") + root.findall(".//mesh/filename"):
            value = uri.text or ""
            if value.startswith("model://"):
                model_name, resource = value[len("model://"):].split("/", 1)
                if not (PKG / "models" / model_name / resource).is_file():
                    errors.append(f"{relative}: URI 无法解析 {value}")

    # ArUco 黑格数量、命名和真实位姿仍由唯一真源决定。
    world = ET.parse(PKG / "worlds/home.world").getroot()
    for item in L.ITEMS:
        if not item["enabled"]:
            continue
        model = world.find(f".//model[@name='{item['id']}']")
        if model is None:
            errors.append(f"world 缺少物品 {item['id']}")
            continue
        expected = {"m00"}
        bits = L.ARUCO_4X4[item["marker_id"]]
        expected = {f"m{r}{c}" for r in range(6) for c in range(6)
                    if not (0 < r < 5 and 0 < c < 5 and bits[r - 1][c - 1] == "1")}
        actual = {v.get("name") for v in model.findall(".//visual") if (v.get("name") or "").startswith("m")}
        if actual != expected:
            errors.append(f"{item['id']}: ArUco 黑格集合改变")

    bed_source = PKG / "models/elder_bed/meshes/ElderFemale.obj"
    bed_refined = PKG / "models/elder_bed/meshes/ElderFemale_refined.obj"
    source_positions, _, _, source_faces, _ = read_obj(bed_source)
    refined_positions, bed_triangles = audit_obj(bed_refined, errors, "elder_bed_refined")
    source_triangles = sum(len(f) - 2 for f in source_faces)
    if bed_triangles != source_triangles * 4:
        errors.append(f"卧床人物细分面数 {bed_triangles} != 原面数×4 {source_triangles * 4}")
    if not np.allclose(refined_positions.min(axis=0), source_positions.min(axis=0), atol=1e-7) or not np.allclose(refined_positions.max(axis=0), source_positions.max(axis=0), atol=1e-7):
        errors.append("卧床人物细分后全局包围盒改变")
    stats["bed_triangles"] = bed_triangles

    actor_source = Path(actor_source) if actor_source else Path("/usr/share/gazebo-11/media/models/walk.dae")
    actor_output = PKG / "models/elder_actor/walk.dae"
    if actor_source.is_file() and actor_output.is_file():
        from refine_actor import validate
        stats["actor"] = validate(actor_source, actor_output)
    elif require_actor:
        errors.append("老人官方源文件或生成后的 walk.dae 不存在")
    else:
        stats["actor"] = "未生成（CI 可跳过；Ubuntu start_all.sh 强制生成并校验）"

    if baseline_ref:
        compare_baseline(errors, baseline_ref)
    return errors, stats


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline-ref", help="可选：与 Git 基线比较碰撞/关节/位姿/传感器结构")
    parser.add_argument("--require-actor", action="store_true")
    parser.add_argument("--actor-source", help="可选：官方原始 walk.dae 路径（默认 Ubuntu Gazebo 11 系统路径）")
    args = parser.parse_args()
    errors, stats = audit(args.baseline_ref, args.require_actor, args.actor_source)
    for error in errors:
        print(f"[FAIL] {error}")
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    print(f"结果: {'全部通过' if not errors else f'{len(errors)} 项失败'}")
    return 1 if errors else 0


MESHES = PKG / "models/home_visuals/meshes"

if __name__ == "__main__":
    raise SystemExit(main())
