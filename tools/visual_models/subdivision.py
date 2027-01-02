"""带 UV 重心坐标与可选蒙皮权重的 Loop 三角网格细分。仅标准库。"""
from __future__ import annotations

from collections import defaultdict
from math import cos, pi, sqrt


def blend_skin(weight_maps, coefficients):
    """按几何插值系数混合骨骼权重；输入为 {joint_index: weight}。"""
    out = defaultdict(float)
    for weights, coefficient in zip(weight_maps, coefficients):
        for joint, weight in weights.items():
            out[joint] += weight * coefficient
    return {j: w for j, w in out.items() if w > 1e-10}


def loop_subdivide(positions, triangles, skin_weights=None):
    """细分一次。

    triangles: [(a, b, c, user_data), ...]。返回 (positions, weights, faces)，faces 为
    [(vertex_ids, barycentric_coefficients, user_data), ...]。UV 可由重心系数插值，
    因而 UV 接缝不会把几何拓扑割裂。skin_weights 与 positions 一一对应。
    """
    n = len(positions)
    neighbors = [set() for _ in range(n)]
    incident = [[] for _ in range(n)]
    edges = {}

    def edge(a, b):
        key = (a, b) if a < b else (b, a)
        if key not in edges:
            edges[key] = {"opposites": [], "index": None}
        return edges[key]

    for a, b, c, _ in triangles:
        for u, v, opposite in ((a, b, c), (b, c, a), (c, a, b)):
            neighbors[u].update((b, c))
            incident[u].append((b, c))
            edge(u, v)["opposites"].append(opposite)

    new_positions = [None] * n
    new_weights = [None] * n if skin_weights is not None else None
    for i, p in enumerate(positions):
        boundary = []
        for a, b in incident[i]:
            for u, v in ((a, b), (b, a)):
                key = (i, u) if i < u else (u, i)
                if key in edges and len(edges[key]["opposites"]) == 1 and u in neighbors[i]:
                    if u not in boundary:
                        boundary.append(u)
        if len(boundary) == 2:
            coefficients = [(i, 0.75), (boundary[0], 0.125), (boundary[1], 0.125)]
        else:
            count = len(neighbors[i])
            beta = 3.0 / 16.0 if count == 3 else (1.0 / count) * (5.0 / 8.0 - (3.0 / 8.0 + 0.25 * cos(2 * pi / count)) ** 2)
            coefficients = [(i, 1.0 - count * beta)] + [(j, beta) for j in sorted(neighbors[i])]
        new_positions[i] = tuple(sum(positions[j][axis] * w for j, w in coefficients) for axis in range(3))
        if skin_weights is not None:
            new_weights[i] = blend_skin([skin_weights[j] for j, _ in coefficients], [w for _, w in coefficients])

    for (a, b), info in edges.items():
        info["index"] = len(new_positions)
        opposites = info["opposites"]
        if len(opposites) == 2:
            coefficients = [(a, 0.375), (b, 0.375), (opposites[0], 0.125), (opposites[1], 0.125)]
        else:
            coefficients = [(a, 0.5), (b, 0.5)]
        new_positions.append(tuple(sum(positions[j][axis] * w for j, w in coefficients) for axis in range(3)))
        if skin_weights is not None:
            new_weights.append(blend_skin([skin_weights[j] for j, _ in coefficients], [w for _, w in coefficients]))

    faces = []
    for a, b, c, data in triangles:
        ab = edges[(a, b) if a < b else (b, a)]["index"]
        bc = edges[(b, c) if b < c else (c, b)]["index"]
        ca = edges[(c, a) if c < a else (a, c)]["index"]
        # 每个新角点用原三角形三顶点的重心系数表示，供 UV 等角点属性插值。
        bary = {
            a: (1.0, 0.0, 0.0), b: (0.0, 1.0, 0.0), c: (0.0, 0.0, 1.0),
            ab: (0.5, 0.5, 0.0), bc: (0.0, 0.5, 0.5), ca: (0.5, 0.0, 0.5),
        }
        for ids in ((a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca)):
            faces.append((ids, tuple(bary[i] for i in ids), data))
    return new_positions, new_weights, faces


def normalized_normals(positions, faces, group_for_data=None):
    """按位置与材质组累计面积加权法线，返回 {face_index: [n0,n1,n2]}。"""
    groups = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0, 0.0]))
    face_normals = []
    for ids, _, data in faces:
        a, b, c = (positions[i] for i in ids)
        u = tuple(b[k] - a[k] for k in range(3))
        v = tuple(c[k] - a[k] for k in range(3))
        normal = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        face_normals.append(normal)
        group = group_for_data(data) if group_for_data else 0
        for i in ids:
            acc = groups[group][i]
            for k in range(3):
                acc[k] += normal[k]
    result = {}
    for face_index, (ids, _, data) in enumerate(faces):
        group = group_for_data(data) if group_for_data else 0
        normals = []
        for i in ids:
            x, y, z = groups[group][i]
            length = sqrt(x * x + y * y + z * z)
            if length < 1e-20:
                x, y, z = face_normals[face_index]
                length = sqrt(x * x + y * y + z * z)
            normals.append((x / length, y / length, z / length) if length > 1e-20 else (0.0, 0.0, 1.0))
        result[face_index] = normals
    return result
