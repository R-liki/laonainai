#!/usr/bin/env python3
"""细分卧床人物/护理床静态 OBJ，保留 UV、材质分组和原始全局包围盒。"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageEnhance

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from visual_models.subdivision import loop_subdivide, normalized_normals  # noqa: E402

MESH_DIR = ROOT / "home_care_ws/src/home_care_gazebo/models/elder_bed/meshes"
SOURCE = MESH_DIR / "ElderFemale.obj"
OUTPUT = MESH_DIR / "ElderFemale_refined.obj"


def read_obj(path):
    positions, texcoords, triangles = [], [], []
    obj, material = "mesh", "default"
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if not fields:
            continue
        if fields[0] == "v":
            positions.append(tuple(map(float, fields[1:4])))
        elif fields[0] == "vt":
            texcoords.append(tuple(map(float, fields[1:3])))
        elif fields[0] == "o":
            obj = fields[1] if len(fields) > 1 else "mesh"
        elif fields[0] == "usemtl":
            material = fields[1]
        elif fields[0] == "f":
            refs = [field.split("/") for field in fields[1:]]
            ids = [int(ref[0]) - 1 for ref in refs]
            uv = [texcoords[int(ref[1]) - 1] if len(ref) > 1 and ref[1] else (0.0, 0.0) for ref in refs]
            for i in range(1, len(ids) - 1):
                triangles.append((ids[0], ids[i], ids[i + 1], (obj, material, (uv[0], uv[i], uv[i + 1]))))
    return positions, triangles


def main():
    positions, triangles = read_obj(SOURCE)
    original = np.asarray(positions)
    original_min, original_max = original.min(axis=0), original.max(axis=0)
    new_positions, _, faces = loop_subdivide(positions, triangles)
    refined = np.asarray(new_positions)
    # Loop 会轻微收缩尖角；静态模型按全局三轴恢复原始外接框，场景占位尺寸不变。
    refined = (refined - refined.min(axis=0)) / (refined.max(axis=0) - refined.min(axis=0)) * (original_max - original_min) + original_min
    new_positions = [tuple(map(float, p)) for p in refined]
    normals = normalized_normals(new_positions, faces, lambda data: (data[0], data[1]))
    uv_lines, normal_lines, face_lines = [], [], []
    uv_indices, normal_indices = {}, {}
    current_group = None

    def uv_index(uv):
        key = (round(uv[0], 8), round(uv[1], 8))
        if key not in uv_indices:
            uv_indices[key] = len(uv_indices) + 1
            uv_lines.append(f"vt {key[0]:.8g} {key[1]:.8g}\n")
        return uv_indices[key]

    def normal_index(normal):
        key = tuple(round(v, 7) for v in normal)
        if key not in normal_indices:
            normal_indices[key] = len(normal_indices) + 1
            normal_lines.append(f"vn {key[0]:.7g} {key[1]:.7g} {key[2]:.7g}\n")
        return normal_indices[key]

    for fi, (ids, bary, data) in enumerate(faces):
        obj, material, original_uv = data
        group = (obj, material)
        if group != current_group:
            face_lines.extend([f"o {obj}\n", f"usemtl {material}\n", "s 1\n"])
            current_group = group
        refs = []
        for corner, vi in enumerate(ids):
            uv = tuple(sum(original_uv[k][axis] * bary[corner][k] for k in range(3)) for axis in range(2))
            refs.append(f"{vi + 1}/{uv_index(uv)}/{normal_index(normals[fi][corner])}")
        face_lines.append("f " + " ".join(refs) + "\n")
    header = ["# Loop-subdivided visual mesh; source ElderFemale.obj; global AABB preserved\n",
              "mtllib ElderFemale.mtl\n"]
    header += [f"v {p[0]:.9g} {p[1]:.9g} {p[2]:.9g}\n" for p in new_positions]
    OUTPUT.write_text("".join(header + normal_lines + uv_lines + face_lines), encoding="utf-8", newline="\n")

    # 仅做克制的对比度/锐度恢复，不生成虚假的皮肤或布料细节。
    texture_path = MESH_DIR / "ElderFPatient_color.jpg"
    image = Image.open(texture_path).convert("RGB")
    image = ImageEnhance.Contrast(image).enhance(1.025)
    image = ImageEnhance.Sharpness(image).enhance(1.12)
    image.save(texture_path, quality=94, subsampling=0, optimize=True)
    print(f"bed mesh: {len(positions)} -> {len(new_positions)} vertices; {len(triangles)} -> {len(faces)} triangles")
    print(f"bounds preserved: min={original_min.tolist()} max={original_max.tolist()}")
    print(f"output: {OUTPUT}")


if __name__ == "__main__":
    main()
