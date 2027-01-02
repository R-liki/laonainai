#!/usr/bin/env python3
"""细分 Gazebo 官方 walk.dae，并保持骨骼、绑定姿态和动画完全兼容。

用法:
  python3 tools/refine_actor.py /usr/share/gazebo-11/media/models/walk.dae \
      home_care_ws/src/home_care_gazebo/models/elder_actor/walk.dae
  python3 tools/refine_actor.py --check 原版.dae 细分版.dae
仅使用 Python 标准库，适合 start_all.sh 在无额外 pip 依赖的 ROS 机器上运行。
"""
from __future__ import annotations

import argparse
import math
import os
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections import OrderedDict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from visual_models.subdivision import loop_subdivide, normalized_normals  # noqa: E402

NS = "http://www.collada.org/2005/11/COLLADASchema"
ET.register_namespace("", NS)


def q(tag):
    return f"{{{NS}}}{tag}"


def floats(element):
    return [float(v) for v in (element.text or "").split()]


def fmt(values, precision=9):
    return " ".join(f"{v:.{precision}g}" for v in values)


def source_array(source, value_tag="float_array"):
    array = source.find(q(value_tag))
    accessor = source.find(f"{q('technique_common')}/{q('accessor')}")
    stride = int(accessor.get("stride", "1"))
    if value_tag == "Name_array":
        values = (array.text or "").split()
        return array, accessor, values
    values = floats(array)
    return array, accessor, [tuple(values[i:i + stride]) for i in range(0, len(values), stride)]


def child_source(root, source_id):
    return root.find(f".//{q('source')}[@id='{source_id}']")


def ref(element):
    return element.get("source", "")[1:]


def parse_geometry(root):
    geometry = root.find(f".//{q('library_geometries')}/{q('geometry')}")
    mesh = geometry.find(q("mesh"))
    vertices = mesh.find(q("vertices"))
    position_source = child_source(mesh, ref(vertices.find(q("input"))))
    _, _, positions = source_array(position_source)
    triangles = []
    material_order = []
    for primitive in list(mesh.findall(q("polylist"))) + list(mesh.findall(q("triangles"))):
        material = primitive.get("material")
        if material not in material_order:
            material_order.append(material)
        inputs = {i.get("semantic"): i for i in primitive.findall(q("input"))}
        stride = max(int(i.get("offset")) for i in inputs.values()) + 1
        _, _, uvs = source_array(child_source(mesh, ref(inputs["TEXCOORD"])))
        raw = [int(v) for v in (primitive.findtext(q("p")) or "").split()]
        counts = ([3] * int(primitive.get("count")) if primitive.tag == q("triangles")
                  else [int(v) for v in primitive.findtext(q("vcount")).split()])
        cursor = 0
        for count in counts:
            corners = []
            for _ in range(count):
                values = raw[cursor:cursor + stride]
                cursor += stride
                pos = values[int(inputs["VERTEX"].get("offset"))]
                uv = values[int(inputs["TEXCOORD"].get("offset"))]
                corners.append((pos, uvs[uv]))
            for i in range(1, count - 1):
                selected = (corners[0], corners[i], corners[i + 1])
                triangles.append((selected[0][0], selected[1][0], selected[2][0],
                                  (material, tuple(c[1] for c in selected))))
    return geometry, mesh, positions, triangles, material_order


def parse_skin(root, position_count):
    controller = root.find(f".//{q('library_controllers')}/{q('controller')}")
    skin = controller.find(q("skin"))
    vertex_weights = skin.find(q("vertex_weights"))
    inputs = {i.get("semantic"): i for i in vertex_weights.findall(q("input"))}
    _, _, joint_names = source_array(child_source(skin, ref(inputs["JOINT"])), "Name_array")
    weight_source = child_source(skin, ref(inputs["WEIGHT"]))
    weight_array, _, weight_values_flat = source_array(weight_source)
    weight_values = [v[0] for v in weight_values_flat]
    counts = [int(v) for v in vertex_weights.findtext(q("vcount")).split()]
    raw = [int(v) for v in vertex_weights.findtext(q("v")).split()]
    joint_offset, weight_offset = int(inputs["JOINT"].get("offset")), int(inputs["WEIGHT"].get("offset"))
    stride = max(joint_offset, weight_offset) + 1
    result, cursor = [], 0
    for count in counts:
        weights = {}
        for _ in range(count):
            joint = raw[cursor + joint_offset]
            weight = weight_values[raw[cursor + weight_offset]]
            cursor += stride
            weights[joint] = weights.get(joint, 0.0) + weight
        result.append(weights)
    if len(result) != position_count:
        raise ValueError(f"蒙皮顶点 {len(result)} != 位置顶点 {position_count}")
    return controller, skin, vertex_weights, joint_names, weight_source, result


def cap_weights(weights):
    best = sorted(weights.items(), key=lambda item: (-item[1], item[0]))[:4]
    total = sum(w for _, w in best)
    if total <= 0:
        raise ValueError("细分后出现空骨骼权重")
    return {j: (1.0 if len(best) == 1 else w / total) for j, w in best}


def replace_mesh(mesh, positions, faces, normals, material_order):
    vertices = mesh.find(q("vertices"))
    position_source = child_source(mesh, ref(vertices.find(q("input"))))
    primitive = mesh.find(q("polylist"))
    inputs = {i.get("semantic"): i for i in primitive.findall(q("input"))}
    normal_source = child_source(mesh, ref(inputs["NORMAL"]))
    uv_source = child_source(mesh, ref(inputs["TEXCOORD"]))

    def update(source, values, stride):
        array, accessor, _ = source_array(source)
        array.text = fmt([v for row in values for v in row])
        array.set("count", str(len(values) * stride))
        accessor.set("count", str(len(values)))

    update(position_source, positions, 3)
    normal_values, uv_values = [], []
    grouped = OrderedDict((name, []) for name in material_order)
    for fi, (ids, bary, data) in enumerate(faces):
        material, original_uv = data
        refs = []
        for corner, vi in enumerate(ids):
            uv = tuple(sum(original_uv[k][axis] * bary[corner][k] for k in range(3)) for axis in range(2))
            ni, ti = len(normal_values), len(uv_values)
            normal_values.append(normals[fi][corner])
            uv_values.append(uv)
            refs.append((vi, ni, ti))
        grouped[material].append(refs)
    update(normal_source, normal_values, 3)
    update(uv_source, uv_values, 2)
    for primitive in list(mesh.findall(q("polylist"))):
        mesh.remove(primitive)
    for material, triangles in grouped.items():
        primitive = ET.Element(q("triangles"), {"material": material, "count": str(len(triangles))})
        for semantic, source, offset in (("VERTEX", position_source, "0"), ("NORMAL", normal_source, "1"), ("TEXCOORD", uv_source, "2")):
            attrib = {"semantic": semantic, "source": "#" + source.get("id"), "offset": offset}
            if semantic == "TEXCOORD":
                attrib["set"] = "0"
            ET.SubElement(primitive, q("input"), attrib)
        p = ET.SubElement(primitive, q("p"))
        p.text = " ".join(f"{vi} {ni} {ti}" for tri in triangles for vi, ni, ti in tri)
        mesh.append(primitive)


def update_skin(vertex_weights, weight_source, weights):
    weight_array = weight_source.find(q("float_array"))
    counts, references, values = [], [], []
    value_indices = {}
    for vertex in weights:
        vertex = cap_weights(vertex)
        counts.append(len(vertex))
        for joint in sorted(vertex):
            weight = vertex[joint]
            key = round(weight, 8)
            if key not in value_indices:
                value_indices[key] = len(values)
                values.append(key)
            references.extend((joint, value_indices[key]))
    vertex_weights.set("count", str(len(weights)))
    vertex_weights.find(q("vcount")).text = " ".join(map(str, counts))
    vertex_weights.find(q("v")).text = " ".join(map(str, references))
    weight_array.text = fmt(values)
    weight_array.set("count", str(len(values)))
    weight_source.find(f"{q('technique_common')}/{q('accessor')}").set("count", str(len(values)))


def add_textures(root):
    configs = {
        "skin-mat": ("walk_skin", "materials/textures/walk_skin.png", "0.055 0.055 0.055 1", "24"),
        "sweater-green": ("walk_fabric", "materials/textures/walk_fabric.png", "0.025 0.025 0.025 1", "12"),
        "jeans-blue": ("walk_denim", "materials/textures/walk_denim.png", "0.040 0.040 0.040 1", "18"),
    }
    library = root.find(q("library_images"))
    if library is None:
        library = ET.Element(q("library_images"))
        effects = root.find(q("library_effects"))
        root.insert(list(root).index(effects), library)
    for key, (name, path, specular, shininess) in configs.items():
        image = ET.SubElement(library, q("image"), {"id": name + "_image", "name": name + "_image"})
        ET.SubElement(image, q("init_from")).text = path
        effect = root.find(f".//{q('library_effects')}/{q('effect')}[@id='{key}-effect']")
        profile = effect.find(q("profile_COMMON"))
        surface = ET.Element(q("newparam"), {"sid": name + "_surface"})
        surface_el = ET.SubElement(surface, q("surface"), {"type": "2D"})
        ET.SubElement(surface_el, q("init_from")).text = name + "_image"
        sampler = ET.Element(q("newparam"), {"sid": name + "_sampler"})
        sampler_el = ET.SubElement(sampler, q("sampler2D"))
        ET.SubElement(sampler_el, q("source")).text = name + "_surface"
        profile.insert(0, sampler)
        profile.insert(0, surface)
        diffuse = profile.find(f".//{q('diffuse')}")
        diffuse.clear()
        ET.SubElement(diffuse, q("texture"), {"texture": name + "_sampler", "texcoord": "UVTex"})
        spec = profile.find(f".//{q('specular')}/{q('color')}")
        if spec is not None:
            spec.text = specular
        shine = profile.find(f".//{q('shininess')}/{q('float')}")
        if shine is not None:
            shine.text = shininess


def refine(source, output):
    tree = ET.parse(source)
    root = tree.getroot()
    geometry, mesh, positions, triangles, material_order = parse_geometry(root)
    _, _, vertex_weights, joint_names, weight_array, weights = parse_skin(root, len(positions))
    new_positions, new_weights, faces = loop_subdivide(positions, triangles, weights)
    normals = normalized_normals(new_positions, faces, lambda data: data[0])
    replace_mesh(mesh, new_positions, faces, normals, material_order)
    update_skin(vertex_weights, weight_array, new_weights)
    add_textures(root)
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".walk-refined-", suffix=".dae", dir=output.parent)
    os.close(fd)
    try:
        tree.write(temporary, encoding="UTF-8", xml_declaration=True)
        validate(source, temporary)
        os.replace(temporary, output)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print(f"actor: {len(positions)} -> {len(new_positions)} vertices, {len(triangles)} -> {len(faces)} triangles, {len(joint_names)} joints")
    print(f"validated skin + animation + textures: {output}")


def numeric_text(element):
    return " ".join((element.text or "").split())


def validate(source, refined):
    a, b = ET.parse(source).getroot(), ET.parse(refined).getroot()
    # 关节名称、绑定矩阵、bind shape matrix 必须逐项一致。
    _, _, vw_a, joints_a, _, weights_a = parse_skin(a, len(parse_geometry(a)[2]))
    geom_b, mesh_b, positions_b, parsed_triangles_b, _ = parse_geometry(b)
    _, _, vw_b, joints_b, _, weights_b = parse_skin(b, len(positions_b))
    assert joints_a == joints_b and len(joints_b) == 31, "骨骼名称/数量改变"
    bind_a = a.find(f".//{q('bind_shape_matrix')}")
    bind_b = b.find(f".//{q('bind_shape_matrix')}")
    assert numeric_text(bind_a) == numeric_text(bind_b), "bind_shape_matrix 改变"
    def bind_poses(root):
        return next(s.find(q("float_array")) for s in root.findall(f".//{q('library_controllers')}//{q('source')}") if "bind_poses" in s.get("id", ""))

    poses_a, poses_b = bind_poses(a), bind_poses(b)
    assert poses_a is not None and poses_b is not None and numeric_text(poses_a) == numeric_text(poses_b), "逆绑定矩阵改变"
    # 动画源数组和 channel target 不动，确保 31 条骨骼动画仍指向原节点。
    animations_a = a.findall(f".//{q('library_animations')}/{q('animation')}")
    animations_b = b.findall(f".//{q('library_animations')}/{q('animation')}")
    assert len(animations_a) == len(animations_b) == 31, "动画数量改变"
    for aa, bb in zip(animations_a, animations_b):
        assert aa.get("id") == bb.get("id"), "动画 ID 改变"
        assert [c.get("target") for c in aa.findall(q("channel"))] == [c.get("target") for c in bb.findall(q("channel"))], "动画目标改变"
        arrays_a = [numeric_text(x) for x in aa.findall(f".//{q('float_array')}")]
        arrays_b = [numeric_text(x) for x in bb.findall(f".//{q('float_array')}")]
        assert arrays_a == arrays_b, f"动画曲线改变: {aa.get('id')}"
    assert len(weights_b) == len(positions_b), "细分后位置与蒙皮顶点数不一致"
    for i, weights in enumerate(weights_b):
        assert 0 < len(weights) <= 4, f"顶点 {i} 骨骼影响数异常"
        assert all(0 <= j < len(joints_b) for j in weights), f"顶点 {i} 引用了不存在的骨骼"
        assert math.isclose(sum(weights.values()), 1.0, abs_tol=2e-6), f"顶点 {i} 权重未归一化"
    triangles_b = mesh_b.findall(q("triangles"))
    assert triangles_b and not mesh_b.findall(q("polylist")), "输出应全部为 triangles"
    assert len(parsed_triangles_b) == sum(int(t.get("count")) for t in triangles_b), "三角面计数不一致"
    assert all(0 <= min(t[:3]) and max(t[:3]) < len(positions_b) for t in parsed_triangles_b), "三角面位置索引越界"
    inputs_b = {i.get("semantic"): i for i in triangles_b[0].findall(q("input"))}
    _, _, normals_b = source_array(child_source(mesh_b, ref(inputs_b["NORMAL"])))
    assert all(math.isclose(sum(v * v for v in n), 1.0, abs_tol=2e-4) for n in normals_b), "存在未归一化法线"
    for image in b.findall(f".//{q('library_images')}/{q('image')}/{q('init_from')}"):
        assert (Path(refined).parent / (image.text or "")).is_file(), f"贴图缺失: {image.text}"
    for texture in b.findall(f".//{q('library_effects')}//{q('texture')}"):
        assert texture.get("texcoord") == "UVTex", "材质 UV 通道与 instance_material 不一致"
    # visual_scene 的关节层级和静态变换也必须原样保留。
    def scene_signature(root):
        result = []
        for node in root.findall(f".//{q('library_visual_scenes')}//{q('node')}"):
            transforms = [(child.tag, numeric_text(child)) for child in node
                          if child.tag in {q('matrix'), q('rotate'), q('translate'), q('scale')}]
            result.append((node.get("id"), node.get("name"), node.get("sid"), node.get("type"), transforms))
        return result
    assert scene_signature(a) == scene_signature(b), "场景节点层级或关节静态变换改变"
    assert all(math.isfinite(v) for p in positions_b for v in p), "顶点含 NaN/Inf"
    return {
        "joints": len(joints_b), "animations": len(animations_b), "vertices": len(positions_b),
        "triangles": sum(int(t.get("count")) for t in triangles_b), "max_influences": max(map(len, weights_b)),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.check:
        print(validate(args.source, args.output))
    else:
        refine(args.source, args.output)


if __name__ == "__main__":
    main()
