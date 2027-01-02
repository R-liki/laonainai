"""轻量 OBJ 建模器：倒角盒、旋转体、圆柱、变换、平滑法线和盒式 UV。"""
from __future__ import annotations

from dataclasses import dataclass
from math import acos, cos, pi, sin, sqrt
from pathlib import Path

import numpy as np


@dataclass
class Face:
    indices: tuple
    material: str
    smooth: bool = False
    uv_scale: float | None = None


class Mesh:
    def __init__(self, name="mesh", uv_scale=2.0):
        self.name = name
        self.uv_scale = uv_scale
        self.vertices = []
        self.faces = []

    def vertex(self, p):
        self.vertices.append(tuple(float(v) for v in p))
        return len(self.vertices) - 1

    def face(self, indices, material, smooth=False, uv_scale=None):
        if len(set(indices)) >= 3:
            self.faces.append(Face(tuple(indices), material, smooth, uv_scale))

    def add(self, other, matrix=None, translation=(0, 0, 0)):
        offset = len(self.vertices)
        matrix = np.eye(3) if matrix is None else np.asarray(matrix, dtype=float)
        translation = np.asarray(translation, dtype=float)
        self.vertices.extend(tuple(matrix @ np.asarray(p) + translation) for p in other.vertices)
        self.faces.extend(Face(tuple(i + offset for i in f.indices), f.material, f.smooth,
                               other.uv_scale if f.uv_scale is None else f.uv_scale) for f in other.faces)
        return self

    def transformed(self, matrix=None, translation=(0, 0, 0)):
        return Mesh(self.name, self.uv_scale).add(self, matrix, translation)

    def weld(self, precision=9):
        mapping, unique, remap = {}, [], {}
        for i, p in enumerate(self.vertices):
            key = tuple(round(v, precision) for v in p)
            if key not in mapping:
                mapping[key] = len(unique)
                unique.append(key)
            remap[i] = mapping[key]
        self.vertices = unique
        kept = []
        for f in self.faces:
            ids = tuple(remap[i] for i in f.indices)
            if len(set(ids)) == len(ids):
                kept.append(Face(ids, f.material, f.smooth, f.uv_scale))
        self.faces = kept
        return self

    def bounds(self):
        a = np.asarray(self.vertices, dtype=float)
        return a.min(axis=0), a.max(axis=0)

    def write_obj(self, path, mtllib="home.mtl"):
        """写出三角化 OBJ；平滑组按材质隔离，UV 逐角点保留。"""
        path = Path(path)
        positions = np.asarray(self.vertices, dtype=float)
        normals = {}
        for fi, face in enumerate(self.faces):
            ids = face.indices
            for j in range(1, len(ids) - 1):
                tri = (ids[0], ids[j], ids[j + 1])
                a, b, c = positions[list(tri)]
                n = np.cross(b - a, c - a)
                if face.smooth:
                    for vi in tri:
                        key = (face.material, vi)
                        normals[key] = normals.get(key, np.zeros(3)) + n
        lines = [f"# Procedural visual mesh: {self.name}; physics/collision is separate\n", f"mtllib {mtllib}\n", f"o {self.name}\n"]
        lines += [f"v {p[0]:.9g} {p[1]:.9g} {p[2]:.9g}\n" for p in self.vertices]
        normal_indices, uv_indices = {}, {}
        normal_lines, uv_lines, face_lines = [], [], []
        current_material = None

        def normal_for(material, vi, fallback):
            key = (material, vi)
            n = normals.get(key, fallback)
            length = np.linalg.norm(n)
            n = n / length if length > 1e-15 else np.array([0.0, 0.0, 1.0])
            nkey = tuple(round(float(x), 8) for x in n)
            if nkey not in normal_indices:
                normal_indices[nkey] = len(normal_indices) + 1
                normal_lines.append(f"vn {nkey[0]:.8g} {nkey[1]:.8g} {nkey[2]:.8g}\n")
            return normal_indices[nkey]

        def uv_for(p, normal, scale):
            axis = int(np.argmax(np.abs(normal)))
            u, v = ((p[0], p[1]) if axis == 2 else ((p[0], p[2]) if axis == 1 else (p[1], p[2])))
            key = (round(float(u * scale), 7), round(float(v * scale), 7))
            if key not in uv_indices:
                uv_indices[key] = len(uv_indices) + 1
                uv_lines.append(f"vt {key[0]:.7g} {key[1]:.7g}\n")
            return uv_indices[key]

        for face in self.faces:
            if face.material != current_material:
                face_lines.append(f"usemtl {face.material}\n")
                face_lines.append("s 1\n" if face.smooth else "s off\n")
                current_material = face.material
            scale = self.uv_scale if face.uv_scale is None else face.uv_scale
            ids = face.indices
            for j in range(1, len(ids) - 1):
                tri = (ids[0], ids[j], ids[j + 1])
                a, b, c = positions[list(tri)]
                fallback = np.cross(b - a, c - a)
                length = np.linalg.norm(fallback)
                fallback = fallback / length if length > 1e-15 else np.array([0.0, 0.0, 1.0])
                refs = []
                for vi in tri:
                    ni = normal_for(face.material, vi, fallback)
                    ti = uv_for(positions[vi], fallback, scale)
                    refs.append(f"{vi + 1}/{ti}/{ni}")
                face_lines.append("f " + " ".join(refs) + "\n")
        path.write_text("".join(lines + normal_lines + uv_lines + face_lines), encoding="utf-8", newline="\n")


def box(size, material, bevel=0.0, segments=6, name="box", uv_scale=2.0):
    size = tuple(float(v) for v in size)
    mesh = Mesh(name, uv_scale)
    half = np.asarray(size) / 2
    if bevel <= 0:
        for axis in range(3):
            others = [i for i in range(3) if i != axis]
            for sign in (-1, 1):
                ids = []
                for u, v in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                    p = np.zeros(3)
                    p[axis] = sign * half[axis]
                    p[others[0]], p[others[1]] = u * half[others[0]], v * half[others[1]]
                    ids.append(mesh.vertex(p))
                a, b, c = (mesh.vertices[i] for i in ids[:3])
                normal = np.cross(np.asarray(b) - a, np.asarray(c) - a)
                if normal[axis] * sign < 0:
                    ids.reverse()
                mesh.face(ids, material, False)
        return mesh

    bevel = min(bevel, min(half) * 0.9)
    inner = half - bevel
    for axis in range(3):
        others = [i for i in range(3) if i != axis]
        for sign in (-1, 1):
            grid = []
            for i in range(segments + 1):
                row = []
                for j in range(segments + 1):
                    p = np.zeros(3)
                    p[axis] = sign * half[axis]
                    p[others[0]] = -half[others[0]] + size[others[0]] * i / segments
                    p[others[1]] = -half[others[1]] + size[others[1]] * j / segments
                    q = np.clip(p, -inner, inner)
                    delta = p - q
                    length = np.linalg.norm(delta)
                    rounded = q + delta * (bevel / length) if length > 1e-15 else p
                    row.append(mesh.vertex(rounded))
                grid.append(row)
            for i in range(segments):
                for j in range(segments):
                    ids = (grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1])
                    a, b, c = (mesh.vertices[k] for k in ids[:3])
                    normal = np.cross(np.asarray(b) - a, np.asarray(c) - a)
                    if normal[axis] * sign < 0:
                        ids = tuple(reversed(ids))
                    mesh.face(ids, material, True)
    return mesh.weld()


def cylinder(radius, length, material, segments=48, center=(0, 0, 0), name="cylinder", uv_scale=4.0):
    mesh = Mesh(name, uv_scale)
    cx, cy, cz = center
    bottom, top = [], []
    for z, ring in ((cz - length / 2, bottom), (cz + length / 2, top)):
        for i in range(segments):
            a = 2 * pi * i / segments
            ring.append(mesh.vertex((cx + radius * cos(a), cy + radius * sin(a), z)))
    cb, ct = mesh.vertex((cx, cy, cz - length / 2)), mesh.vertex((cx, cy, cz + length / 2))
    for i in range(segments):
        j = (i + 1) % segments
        mesh.face((bottom[i], bottom[j], top[j], top[i]), material, True)
        mesh.face((cb, bottom[j], bottom[i]), material, False)
        mesh.face((ct, top[i], top[j]), material, False)
    return mesh


def lathe(profile, material, segments=64, name="lathe", uv_scale=4.0, close=True):
    """profile 为 (radius,z) 序列；可包含 r=0 的中心点，用于杯体、轮胎等。"""
    mesh = Mesh(name, uv_scale)
    rings = []
    for radius, z in profile:
        if abs(radius) < 1e-12:
            rings.append([mesh.vertex((0, 0, z))] * segments)
        else:
            rings.append([mesh.vertex((radius * cos(2 * pi * i / segments), radius * sin(2 * pi * i / segments), z)) for i in range(segments)])
    pairs = list(zip(rings, rings[1:]))
    if close:
        pairs.append((rings[-1], rings[0]))
    for lower, upper in pairs:
        for i in range(segments):
            j = (i + 1) % segments
            ids = (lower[i], lower[j], upper[j], upper[i])
            if len(set(ids)) == 3:
                ids = tuple(dict.fromkeys(ids))
            mesh.face(ids, material, True)
    return mesh.weld()


def rotation_z(angle):
    c, s = cos(angle), sin(angle)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1.0]])


def rotation_x(angle):
    c, s = cos(angle), sin(angle)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


def rotation_y(angle):
    c, s = cos(angle), sin(angle)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def rod_between(a, b, radius, material, segments=24):
    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    direction = b - a
    length = np.linalg.norm(direction)
    unit = direction / length
    z = np.array([0.0, 0.0, 1.0])
    v = np.cross(z, unit)
    c = float(np.dot(z, unit))
    if np.linalg.norm(v) < 1e-10:
        matrix = np.eye(3) if c > 0 else rotation_x(pi)
    else:
        vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
        matrix = np.eye(3) + vx + vx @ vx * ((1 - c) / (np.linalg.norm(v) ** 2))
    return cylinder(radius, length, material, segments).transformed(matrix, (a + b) / 2)
